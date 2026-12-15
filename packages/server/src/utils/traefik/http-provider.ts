import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { paths } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import {
	compose as composeTable,
	domains as domainsTable,
	managedCertificates,
} from "@dokploy/server/db/schema";
import { eq } from "drizzle-orm";
import { parse } from "yaml";
import { wildcardHostRegexp } from "../hostname-validation";
import { getRemoteDocker } from "../servers/remote-docker";
import type {
	FileConfig,
	HttpMiddleware,
	HttpRouter,
	HttpService,
} from "./file-types";

export const ACME_HTTP01_ROUTER_NAME = "dokploy-acme-http01";
export const ACME_HTTP01_SERVICE_NAME = "dokploy-acme-service";
// Max signed 32-bit int minus a small margin so ACME HTTP-01 always beats
// redirect-to-https and any user-defined routers on entrypoint `web`.
const ACME_HTTP01_PRIORITY = 2_147_483_640;

export interface ManagedCertPem {
	domain: string;
	certPem: string;
	keyPem: string;
}

export interface ComposeDomainEntry {
	composeAppName: string;
	composeType: "docker-compose" | "stack";
	resolvedHost?: string;
	domain: {
		host: string;
		port: number | null;
		https: boolean;
		path: string | null;
		stripPath: boolean;
		internalPath: string | null;
		customEntrypoint: string | null;
		certificateType: "letsencrypt" | "none" | "custom";
		customCertResolver: string | null;
		uniqueConfigKey: number;
		serviceName: string | null;
		middlewares: string[] | null;
		publishToCloudflare: boolean;
	};
}

export interface BuildHttpProviderOptions {
	dynamicDir: string;
	certificatesDir: string;
	dokployServiceUrl: string;
	stripManagedCertResolvers?: boolean;
	managedCertificates?: ManagedCertPem[];
	composeDomains?: ComposeDomainEntry[];
}

export const verifyHttpProviderToken = (
	authHeader: string | undefined,
	expectedToken: string | null | undefined,
): boolean => {
	if (!authHeader || !expectedToken) {
		return false;
	}
	const match = authHeader.match(/^Bearer\s+(.+)$/i);
	if (!match?.[1]) {
		return false;
	}
	const provided = Buffer.from(match[1].trim(), "utf8");
	const expected = Buffer.from(expectedToken, "utf8");
	if (provided.length !== expected.length) {
		return false;
	}
	return crypto.timingSafeEqual(provided, expected);
};

const normalizeMiddlewareName = (name: string): string => {
	// Within the HTTP provider, middlewares defined in dynamic YAML files live in
	// the `http` provider rather than `file`. Stripping `@file` resolves them
	// within the same provider without breaking other providers like `@docker`.
	if (name.endsWith("@file")) {
		return name.slice(0, -"@file".length);
	}
	return name;
};

export const normalizeDynamicConfigForHttpProvider = (
	config: FileConfig,
	options: { stripManagedCertResolvers?: boolean } = {},
): FileConfig => {
	const result: FileConfig = structuredClone(config);

	if (result.http?.routers) {
		for (const router of Object.values(result.http.routers)) {
			if (!router) continue;
			if (Array.isArray(router.middlewares)) {
				router.middlewares = router.middlewares.map(normalizeMiddlewareName);
			}
			if (
				options.stripManagedCertResolvers &&
				router.tls &&
				typeof router.tls === "object" &&
				"certResolver" in router.tls &&
				router.tls.certResolver === "letsencrypt"
			) {
				const { certResolver: _removed, ...restTls } = router.tls;
				router.tls = restTls;
			}
		}
	}

	if (result.tcp?.routers) {
		for (const router of Object.values(result.tcp.routers)) {
			if (!router) continue;
			if (
				options.stripManagedCertResolvers &&
				router.tls &&
				typeof router.tls === "object" &&
				"certResolver" in router.tls &&
				router.tls.certResolver === "letsencrypt"
			) {
				const { certResolver: _removed, ...restTls } = router.tls;
				router.tls = restTls;
			}
		}
	}

	return result;
};

const isPemContent = (value: string): boolean => value.includes("-----BEGIN ");

const readConfinedCertFile = (
	filePath: string,
	certificatesDir: string,
): string | null => {
	if (isPemContent(filePath)) {
		return filePath;
	}
	const base = path.resolve(certificatesDir);
	const resolved = path.resolve(filePath);
	if (!resolved.startsWith(`${base}${path.sep}`)) {
		return null;
	}
	try {
		if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
			return null;
		}
		return fs.readFileSync(resolved, "utf8");
	} catch {
		return null;
	}
};

const collectYamlFiles = (dir: string): string[] => {
	if (!fs.existsSync(dir)) {
		return [];
	}
	const files: string[] = [];
	const walk = (current: string) => {
		for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (
				entry.isFile() &&
				(entry.name.endsWith(".yml") || entry.name.endsWith(".yaml"))
			) {
				files.push(full);
			}
		}
	};
	walk(dir);
	return files.sort();
};

const mergeRecordSection = <T>(
	target: Record<string, T> | undefined,
	source: Record<string, T> | undefined,
): Record<string, T> | undefined => {
	if (!source) return target;
	return { ...(target ?? {}), ...source };
};

export const buildComposeDomainDynamicConfig = (
	entries: ComposeDomainEntry[],
	options: { stripManagedCertResolvers?: boolean } = {
		stripManagedCertResolvers: true,
	},
): FileConfig => {
	const routers: Record<string, HttpRouter> = {};
	const services: Record<string, HttpService> = {};
	const middlewares: Record<string, HttpMiddleware> = {};

	for (const entry of entries) {
		const { composeAppName, composeType, domain } = entry;
		if (!domain.serviceName || !domain.port) {
			continue;
		}

		const serviceKey = `${composeAppName}-${domain.uniqueConfigKey}-service`;
		const targetHost =
			entry.resolvedHost ??
			(composeType === "stack"
				? `${composeAppName}_${domain.serviceName}`
				: domain.serviceName);

		services[serviceKey] = {
			loadBalancer: {
				servers: [{ url: `http://${targetHost}:${domain.port}` }],
				passHostHeader: true,
			},
		};

		const hostRule = domain.host.startsWith("*.")
			? `HostRegexp(\`${wildcardHostRegexp(domain.host)}\`)`
			: `Host(\`${domain.host}\`)`;
		const pathRule =
			domain.path && domain.path !== "/"
				? ` && PathPrefix(\`${domain.path}\`)`
				: "";
		const rule = `${hostRule}${pathRule}`;

		const entrypointsToBuild = domain.customEntrypoint
			? [domain.customEntrypoint]
			: domain.https
				? ["web", "websecure"]
				: ["web"];

		if (domain.stripPath && domain.path && domain.path !== "/") {
			middlewares[`stripprefix-${composeAppName}-${domain.uniqueConfigKey}`] = {
				stripPrefix: { prefixes: [domain.path] },
			};
		}

		if (
			domain.internalPath &&
			domain.internalPath !== "/" &&
			domain.internalPath.startsWith("/")
		) {
			middlewares[`addprefix-${composeAppName}-${domain.uniqueConfigKey}`] = {
				addPrefix: { prefix: domain.internalPath },
			};
		}

		for (const ep of entrypointsToBuild) {
			const routerKey = `${composeAppName}-${domain.uniqueConfigKey}-${ep}`;
			const isRedirectRouter =
				ep === "web" &&
				domain.https &&
				!domain.customEntrypoint &&
				!domain.publishToCloudflare;

			const routerMiddlewares: string[] = [];
			if (isRedirectRouter) {
				routerMiddlewares.push("redirect-to-https");
			} else {
				if (domain.stripPath && domain.path && domain.path !== "/") {
					routerMiddlewares.push(
						`stripprefix-${composeAppName}-${domain.uniqueConfigKey}`,
					);
				}
				if (
					domain.internalPath &&
					domain.internalPath !== "/" &&
					domain.internalPath.startsWith("/")
				) {
					routerMiddlewares.push(
						`addprefix-${composeAppName}-${domain.uniqueConfigKey}`,
					);
				}
				if (domain.middlewares?.length) {
					routerMiddlewares.push(
						...domain.middlewares.map(normalizeMiddlewareName),
					);
				}
			}

			const router: HttpRouter = {
				rule,
				service: serviceKey,
				entryPoints: [ep],
				...(routerMiddlewares.length > 0
					? { middlewares: routerMiddlewares }
					: {}),
			};

			if (ep === "websecure" || (domain.customEntrypoint && domain.https)) {
				if (domain.certificateType === "letsencrypt") {
					router.tls = options.stripManagedCertResolvers
						? {}
						: { certResolver: "letsencrypt" };
				} else if (
					domain.certificateType === "custom" &&
					domain.customCertResolver
				) {
					router.tls = { certResolver: domain.customCertResolver };
				} else if (domain.https) {
					router.tls = {};
				}
			}

			routers[routerKey] = router;
		}
	}

	const result: FileConfig = {};
	if (
		Object.keys(routers).length > 0 ||
		Object.keys(services).length > 0 ||
		Object.keys(middlewares).length > 0
	) {
		result.http = {
			...(Object.keys(routers).length > 0 ? { routers } : {}),
			...(Object.keys(services).length > 0 ? { services } : {}),
			...(Object.keys(middlewares).length > 0 ? { middlewares } : {}),
		};
	}
	return result;
};

export const buildHttpProviderConfigFromDir = (
	options: BuildHttpProviderOptions,
): FileConfig => {
	const merged: FileConfig = {
		http: {
			routers: {},
			services: {},
			middlewares: {},
		},
	};
	const certificates: NonNullable<
		NonNullable<FileConfig["tls"]>["certificates"]
	> = [];

	for (const filePath of collectYamlFiles(options.dynamicDir)) {
		let parsed: FileConfig | null = null;
		try {
			const raw = fs.readFileSync(filePath, "utf8");
			parsed = parse(raw) as FileConfig | null;
		} catch (error) {
			console.error(
				`[traefik-http-provider] Skipping invalid YAML ${filePath}:`,
				error instanceof Error ? error.message : String(error),
			);
			continue;
		}
		if (!parsed || typeof parsed !== "object") continue;

		const normalized = normalizeDynamicConfigForHttpProvider(parsed, {
			stripManagedCertResolvers: options.stripManagedCertResolvers ?? true,
		});

		if (normalized.http) {
			merged.http = {
				...merged.http,
				routers: mergeRecordSection(
					merged.http?.routers,
					normalized.http.routers,
				),
				services: mergeRecordSection(
					merged.http?.services,
					normalized.http.services,
				),
				middlewares: mergeRecordSection(
					merged.http?.middlewares,
					normalized.http.middlewares,
				),
			};
		}

		if (normalized.tcp) {
			merged.tcp = {
				...merged.tcp,
				routers: mergeRecordSection(
					merged.tcp?.routers,
					normalized.tcp.routers,
				),
				services: mergeRecordSection(
					merged.tcp?.services,
					normalized.tcp.services,
				),
			};
		}

		if (normalized.udp) {
			merged.udp = {
				...merged.udp,
				routers: mergeRecordSection(
					merged.udp?.routers,
					normalized.udp.routers,
				),
				services: mergeRecordSection(
					merged.udp?.services,
					normalized.udp.services,
				),
			};
		}

		if (normalized.tls) {
			if (Array.isArray(normalized.tls.certificates)) {
				for (const cert of normalized.tls.certificates) {
					if (!cert.certFile || !cert.keyFile) continue;
					const certPem = readConfinedCertFile(
						cert.certFile,
						options.certificatesDir,
					);
					const keyPem = readConfinedCertFile(
						cert.keyFile,
						options.certificatesDir,
					);
					if (certPem && keyPem) {
						certificates.push({
							...cert,
							certFile: certPem,
							keyFile: keyPem,
						});
					}
				}
			}
			if (normalized.tls.options) {
				merged.tls = {
					...merged.tls,
					options: {
						...(merged.tls?.options ?? {}),
						...normalized.tls.options,
					},
				};
			}
			if (normalized.tls.stores) {
				merged.tls = {
					...merged.tls,
					stores: {
						...(merged.tls?.stores ?? {}),
						...normalized.tls.stores,
					},
				};
			}
		}
	}

	// Merge synthesized Compose domains (so stateless Traefik replicas without
	// docker.sock can still route Docker Compose / Swarm stack services).
	if (options.composeDomains?.length) {
		const composeDynamic = buildComposeDomainDynamicConfig(
			options.composeDomains,
			{ stripManagedCertResolvers: options.stripManagedCertResolvers ?? true },
		);
		if (composeDynamic.http) {
			merged.http = {
				...merged.http,
				routers: mergeRecordSection(
					merged.http?.routers,
					composeDynamic.http.routers,
				),
				services: mergeRecordSection(
					merged.http?.services,
					composeDynamic.http.services,
				),
				middlewares: mergeRecordSection(
					merged.http?.middlewares,
					composeDynamic.http.middlewares,
				),
			};
		}
	}

	// Always inject high-priority HTTP-01 challenge router so Let's Encrypt
	// validations succeed regardless of which Traefik replica handles port 80.
	merged.http = merged.http ?? {};
	merged.http.routers = merged.http.routers ?? {};
	merged.http.services = merged.http.services ?? {};
	merged.http.routers[ACME_HTTP01_ROUTER_NAME] = {
		rule: "PathPrefix(`/.well-known/acme-challenge/`)",
		entryPoints: ["web"],
		service: ACME_HTTP01_SERVICE_NAME,
		priority: ACME_HTTP01_PRIORITY,
	};
	merged.http.services[ACME_HTTP01_SERVICE_NAME] = {
		loadBalancer: {
			servers: [{ url: options.dokployServiceUrl }],
			passHostHeader: true,
		},
	};

	// Append centralized ACME certificates inline (Traefik types.FileOrContent).
	if (options.managedCertificates?.length) {
		for (const cert of options.managedCertificates) {
			if (!cert.certPem || !cert.keyPem) continue;
			certificates.push({
				certFile: cert.certPem,
				keyFile: cert.keyPem,
			});
		}
	}

	if (certificates.length > 0) {
		merged.tls = {
			...merged.tls,
			certificates,
		};
	}

	// Clean empty maps so Traefik doesn't complain about empty sections
	if (
		merged.http?.middlewares &&
		Object.keys(merged.http.middlewares).length === 0
	) {
		delete merged.http.middlewares;
	}

	return merged;
};

const resolveLocalComposeContainerIps = async (): Promise<
	Map<string, string>
> => {
	const map = new Map<string, string>();
	try {
		const docker = await getRemoteDocker();
		const containers = await docker.listContainers({
			filters: { status: ["running"] },
		});
		for (const container of containers) {
			const project = container.Labels?.["com.docker.compose.project"];
			const service = container.Labels?.["com.docker.compose.service"];
			const ip =
				container.NetworkSettings?.Networks?.["dokploy-network"]?.IPAddress;
			if (project && service && ip) {
				map.set(`${project}:${service}`, ip);
			}
		}
	} catch {
		// Best-effort: fallback to service DNS name when Docker isn't reachable.
	}
	return map;
};

export const buildLiveTraefikHttpProviderPayload = async (): Promise<{
	json: string;
	etag: string;
}> => {
	const { DYNAMIC_TRAEFIK_PATH, CERTIFICATES_PATH } = paths(false);
	const port = process.env.PORT || "3000";
	const dokployServiceUrl = `http://dokploy:${port}`;

	const [activeCerts, composeRows] = await Promise.all([
		db.query.managedCertificates.findMany({
			where: eq(managedCertificates.status, "active"),
		}),
		db
			.select({
				domain: domainsTable,
				composeAppName: composeTable.appName,
				composeType: composeTable.composeType,
				serverId: composeTable.serverId,
			})
			.from(domainsTable)
			.innerJoin(
				composeTable,
				eq(domainsTable.composeId, composeTable.composeId),
			)
			.where(eq(domainsTable.enabled, true)),
	]);

	const localComposeRows = composeRows.filter((row) => !row.serverId);
	const needsContainerIps = localComposeRows.some(
		(row) => row.composeType === "docker-compose",
	);
	const containerIps = needsContainerIps
		? await resolveLocalComposeContainerIps()
		: new Map<string, string>();

	const composeDomains: ComposeDomainEntry[] = localComposeRows.map((row) => ({
		composeAppName: row.composeAppName,
		composeType: row.composeType,
		resolvedHost:
			row.composeType === "docker-compose" && row.domain.serviceName
				? containerIps.get(`${row.composeAppName}:${row.domain.serviceName}`)
				: undefined,
		domain: {
			host: row.domain.host,
			port: row.domain.port,
			https: row.domain.https,
			path: row.domain.path,
			stripPath: row.domain.stripPath,
			internalPath: row.domain.internalPath,
			customEntrypoint: row.domain.customEntrypoint,
			certificateType: row.domain.certificateType,
			customCertResolver: row.domain.customCertResolver,
			uniqueConfigKey: row.domain.uniqueConfigKey,
			serviceName: row.domain.serviceName,
			middlewares: row.domain.middlewares,
			publishToCloudflare: row.domain.publishToCloudflare,
		},
	}));

	const config = buildHttpProviderConfigFromDir({
		dynamicDir: DYNAMIC_TRAEFIK_PATH,
		certificatesDir: CERTIFICATES_PATH,
		dokployServiceUrl,
		stripManagedCertResolvers: true,
		managedCertificates: activeCerts
			.filter((c): c is typeof c & { certPem: string; keyPem: string } =>
				Boolean(c.certPem && c.keyPem),
			)
			.map((c) => ({
				domain: c.domain,
				certPem: c.certPem,
				keyPem: c.keyPem,
			})),
		composeDomains,
	});

	const json = JSON.stringify(config);
	const etag = `"${crypto.createHash("sha256").update(json).digest("hex").slice(0, 16)}"`;
	return { json, etag };
};
