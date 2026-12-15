import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import path from "node:path";
import { paths } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import {
	applications,
	compose as composeTable,
	DEFAULT_TRAEFIK_CLUSTER_CONFIG,
	domains as domainsTable,
	type ManagedCertificate,
	managedCertificates,
	webServerSettings as webServerSettingsTable,
} from "@dokploy/server/db/schema";
import {
	createDnsProviderRecord,
	deleteDnsProviderRecord,
	findDnsProviderById,
	listDnsProviderZones,
} from "@dokploy/server/services/dns-provider";
import { getWebServerSettings } from "@dokploy/server/services/web-server-settings";
import type { DnsZone } from "@dokploy/server/utils/dns/types";
import acme from "acme-client";
import { eq } from "drizzle-orm";

const RENEWAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const RECONCILE_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const DNS_PROPAGATION_TIMEOUT_MS = 120_000;
const DNS_PROPAGATION_POLL_MS = 4_000;

// In-memory HTTP-01 challenge map served by Dokploy's HTTP server at
// `/.well-known/acme-challenge/:token`.
const activeHttpChallenges = new Map<string, string>();

export const setAcmeHttpChallenge = (
	token: string,
	keyAuthorization: string,
) => {
	activeHttpChallenges.set(token, keyAuthorization);
};

export const getAcmeHttpChallenge = (token: string): string | null => {
	return activeHttpChallenges.get(token) ?? null;
};

export const clearAcmeHttpChallenge = (token: string) => {
	activeHttpChallenges.delete(token);
};

export const pickMatchingDnsZone = (
	domain: string,
	zones: DnsZone[],
): DnsZone | null => {
	const cleanDomain = domain
		.trim()
		.toLowerCase()
		.replace(/^\*\./, "")
		.replace(/\.$/, "");

	let best: DnsZone | null = null;
	for (const zone of zones) {
		const zoneName = zone.name.trim().toLowerCase().replace(/\.$/, "");
		if (cleanDomain === zoneName || cleanDomain.endsWith(`.${zoneName}`)) {
			if (!best || zoneName.length > best.name.length) {
				best = zone;
			}
		}
	}
	return best;
};

export const resolveAcmeChallengeType = (
	domain: string,
	dnsProviderId: string | null | undefined,
): "http-01" | "dns-01" => {
	const isWildcard = domain.trim().startsWith("*.");
	if (isWildcard) {
		if (!dnsProviderId) {
			throw new Error(
				`Wildcard domain "${domain}" requires a DNS provider (Settings -> DNS) configured for DNS-01 challenges.`,
			);
		}
		return "dns-01";
	}
	return dnsProviderId ? "dns-01" : "http-01";
};

export interface DomainCandidate {
	host: string;
	https: boolean;
	enabled: boolean;
	certificateType: "letsencrypt" | "none" | "custom";
	serverId: string | null;
}

export const collectDesiredManagedDomains = (
	domainRows: DomainCandidate[],
	panelSettings: {
		host?: string | null;
		https?: boolean | null;
		certificateType?: string | null;
	} | null,
): string[] => {
	const set = new Set<string>();
	for (const row of domainRows) {
		if (
			row.enabled &&
			row.https &&
			row.certificateType === "letsencrypt" &&
			!row.serverId &&
			row.host.trim()
		) {
			set.add(row.host.trim().toLowerCase());
		}
	}
	if (
		panelSettings?.host?.trim() &&
		panelSettings.https &&
		panelSettings.certificateType === "letsencrypt"
	) {
		set.add(panelSettings.host.trim().toLowerCase());
	}
	return [...set].sort();
};

export interface ExtractedLegacyCert {
	domain: string;
	certPem: string;
	keyPem: string;
	expiresAt: Date;
}

const parseCertExpiry = (certPem: string): Date | null => {
	try {
		const x509 = new crypto.X509Certificate(certPem);
		const expiresAt = new Date(x509.validTo);
		return Number.isNaN(expiresAt.getTime()) ? null : expiresAt;
	} catch {
		return null;
	}
};

export const extractLegacyAcmeJsonCerts = (
	rawJson: string,
): ExtractedLegacyCert[] => {
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(rawJson) as Record<string, unknown>;
	} catch {
		return [];
	}
	if (!parsed || typeof parsed !== "object") {
		return [];
	}

	const now = Date.now();
	const results: ExtractedLegacyCert[] = [];
	const seen = new Set<string>();

	for (const resolverEntry of Object.values(parsed)) {
		if (!resolverEntry || typeof resolverEntry !== "object") continue;
		const certs = (resolverEntry as { Certificates?: unknown }).Certificates;
		if (!Array.isArray(certs)) continue;

		for (const item of certs) {
			if (!item || typeof item !== "object") continue;
			const certObj = item as {
				domain?: { main?: string };
				certificate?: string;
				key?: string;
			};
			const mainDomain = certObj.domain?.main?.trim().toLowerCase();
			if (!mainDomain || !certObj.certificate || !certObj.key) continue;
			if (seen.has(mainDomain)) continue;

			const certPem = Buffer.from(certObj.certificate, "base64").toString(
				"utf8",
			);
			const keyPem = Buffer.from(certObj.key, "base64").toString("utf8");
			const expiresAt = parseCertExpiry(certPem);
			if (!expiresAt || expiresAt.getTime() <= now) continue;

			seen.add(mainDomain);
			results.push({
				domain: mainDomain,
				certPem,
				keyPem,
				expiresAt,
			});
		}
	}

	return results;
};

export const importLegacyAcmeJson = async (): Promise<number> => {
	const { DYNAMIC_TRAEFIK_PATH } = paths(false);
	const acmeJsonPath = path.join(DYNAMIC_TRAEFIK_PATH, "acme.json");
	if (!fs.existsSync(acmeJsonPath)) {
		return 0;
	}

	const raw = fs.readFileSync(acmeJsonPath, "utf8");
	const extracted = extractLegacyAcmeJsonCerts(raw);
	let imported = 0;

	for (const cert of extracted) {
		const existing = await db.query.managedCertificates.findFirst({
			where: eq(managedCertificates.domain, cert.domain),
		});
		if (
			existing?.status === "active" &&
			existing.expiresAt &&
			existing.expiresAt.getTime() >= cert.expiresAt.getTime()
		) {
			continue;
		}
		await db
			.insert(managedCertificates)
			.values({
				domain: cert.domain,
				certPem: cert.certPem,
				keyPem: cert.keyPem,
				challengeType: "imported",
				status: "active",
				lastError: null,
				issuedAt: new Date(),
				expiresAt: cert.expiresAt,
				updatedAt: new Date(),
			})
			.onConflictDoUpdate({
				target: managedCertificates.domain,
				set: {
					certPem: cert.certPem,
					keyPem: cert.keyPem,
					challengeType: "imported",
					status: "active",
					lastError: null,
					expiresAt: cert.expiresAt,
					updatedAt: new Date(),
				},
			});
		imported += 1;
	}

	return imported;
};

const getOrCreateAcmeAccountKey = async (): Promise<string> => {
	const settings = await getWebServerSettings();
	if (settings?.traefikAcmeAccountKey) {
		return settings.traefikAcmeAccountKey;
	}
	const keyBuf = await acme.crypto.createPrivateKey();
	const keyPem = keyBuf.toString("utf8");
	if (settings) {
		await db
			.update(webServerSettingsTable)
			.set({ traefikAcmeAccountKey: keyPem })
			.where(eq(webServerSettingsTable.id, settings.id));
	}
	return keyPem;
};

const waitForDnsTxtRecord = async (
	fqdn: string,
	expectedValue: string,
): Promise<void> => {
	const deadline = Date.now() + DNS_PROPAGATION_TIMEOUT_MS;
	while (Date.now() < deadline) {
		try {
			const records = await dns.resolveTxt(fqdn);
			const flattened = records.map((chunks) => chunks.join(""));
			if (flattened.includes(expectedValue)) {
				return;
			}
		} catch {
			// NXDOMAIN / SERVFAIL while propagating
		}
		await new Promise((resolve) =>
			setTimeout(resolve, DNS_PROPAGATION_POLL_MS),
		);
	}
};

export const issueOrRenewManagedCertificate = async (
	rawDomain: string,
): Promise<ManagedCertificate> => {
	const domain = rawDomain.trim().toLowerCase();
	const settings = await getWebServerSettings();
	const clusterConfig = {
		...DEFAULT_TRAEFIK_CLUSTER_CONFIG,
		...(settings?.traefikClusterConfig ?? {}),
	};

	const email = clusterConfig.acmeEmail || settings?.letsEncryptEmail || null;
	if (!email) {
		throw new Error(
			"Configure an ACME / Let's Encrypt email in Traefik Cluster settings before issuing certificates.",
		);
	}

	const challengeType = resolveAcmeChallengeType(
		domain,
		clusterConfig.acmeDnsProviderId,
	);

	// Record pending row up front
	await db
		.insert(managedCertificates)
		.values({
			domain,
			challengeType,
			dnsProviderId:
				challengeType === "dns-01" ? clusterConfig.acmeDnsProviderId : null,
			status: "pending",
			lastError: null,
			updatedAt: new Date(),
		})
		.onConflictDoUpdate({
			target: managedCertificates.domain,
			set: {
				challengeType,
				dnsProviderId:
					challengeType === "dns-01" ? clusterConfig.acmeDnsProviderId : null,
				updatedAt: new Date(),
			},
		});

	const createdDnsRecords: {
		providerId: string;
		zoneId: string;
		recordId: string;
	}[] = [];

	try {
		const accountKey = await getOrCreateAcmeAccountKey();
		const directoryUrl = clusterConfig.acmeStaging
			? acme.directory.letsencrypt.staging
			: acme.directory.letsencrypt.production;

		const client = new acme.Client({
			directoryUrl,
			accountKey,
		});

		const [keyBuf, csr] = await acme.crypto.createCsr({
			commonName: domain,
			altNames: [domain],
		});

		const certPem = await client.auto({
			csr,
			email,
			termsOfServiceAgreed: true,
			challengePriority: [challengeType],
			skipChallengeVerification: challengeType === "dns-01",
			challengeCreateFn: async (authz, challenge, keyAuthorization) => {
				if (challenge.type === "http-01") {
					setAcmeHttpChallenge(challenge.token, keyAuthorization);
					return;
				}
				if (challenge.type === "dns-01") {
					if (!clusterConfig.acmeDnsProviderId) {
						throw new Error("No DNS provider configured for DNS-01 challenge");
					}
					const provider = await findDnsProviderById(
						clusterConfig.acmeDnsProviderId,
					);
					const zones = await listDnsProviderZones(provider.config);
					const zone = pickMatchingDnsZone(authz.identifier.value, zones);
					if (!zone) {
						throw new Error(
							`No matching DNS zone found in provider "${provider.name}" for "${authz.identifier.value}"`,
						);
					}
					const recordName = `_acme-challenge.${authz.identifier.value.replace(/^\*\./, "")}`;
					const created = await createDnsProviderRecord(provider.config, {
						zoneId: zone.id,
						type: "TXT",
						name: recordName,
						content: keyAuthorization,
						ttl: 60,
					});
					createdDnsRecords.push({
						providerId: provider.dnsProviderId,
						zoneId: zone.id,
						recordId: created.id,
					});
					await waitForDnsTxtRecord(recordName, keyAuthorization);
				}
			},
			challengeRemoveFn: async (_authz, challenge) => {
				if (challenge.type === "http-01") {
					clearAcmeHttpChallenge(challenge.token);
					return;
				}
				if (challenge.type === "dns-01") {
					while (createdDnsRecords.length > 0) {
						const rec = createdDnsRecords.pop();
						if (!rec) break;
						try {
							const provider = await findDnsProviderById(rec.providerId);
							await deleteDnsProviderRecord(
								provider.config,
								rec.zoneId,
								rec.recordId,
							);
						} catch (cleanupErr) {
							console.warn(
								"[acme-manager] Failed to delete TXT challenge record:",
								cleanupErr,
							);
						}
					}
				}
			},
		});

		const keyPem = keyBuf.toString("utf8");
		const expiresAt =
			parseCertExpiry(certPem) ??
			new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);

		const [saved] = await db
			.update(managedCertificates)
			.set({
				certPem,
				keyPem,
				status: "active",
				lastError: null,
				issuedAt: new Date(),
				expiresAt,
				updatedAt: new Date(),
			})
			.where(eq(managedCertificates.domain, domain))
			.returning();

		if (!saved) {
			throw new Error(`Failed to persist certificate for ${domain}`);
		}
		return saved;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		await db
			.update(managedCertificates)
			.set({
				status: "error",
				lastError: message.slice(0, 1000),
				updatedAt: new Date(),
			})
			.where(eq(managedCertificates.domain, domain));
		throw error;
	}
};

let reconcileInFlight = false;

export const reconcileManagedCertificates = async (): Promise<{
	checked: number;
	renewed: number;
	failed: number;
}> => {
	if (reconcileInFlight) {
		return { checked: 0, renewed: 0, failed: 0 };
	}
	reconcileInFlight = true;
	try {
		const settings = await getWebServerSettings();
		const clusterConfig = {
			...DEFAULT_TRAEFIK_CLUSTER_CONFIG,
			...(settings?.traefikClusterConfig ?? {}),
		};
		if (!clusterConfig.enabled) {
			return { checked: 0, renewed: 0, failed: 0 };
		}

		const [appDomains, composeDomains] = await Promise.all([
			db
				.select({
					host: domainsTable.host,
					https: domainsTable.https,
					enabled: domainsTable.enabled,
					certificateType: domainsTable.certificateType,
					serverId: applications.serverId,
				})
				.from(domainsTable)
				.innerJoin(
					applications,
					eq(domainsTable.applicationId, applications.applicationId),
				),
			db
				.select({
					host: domainsTable.host,
					https: domainsTable.https,
					enabled: domainsTable.enabled,
					certificateType: domainsTable.certificateType,
					serverId: composeTable.serverId,
				})
				.from(domainsTable)
				.innerJoin(
					composeTable,
					eq(domainsTable.composeId, composeTable.composeId),
				),
		]);

		const desired = collectDesiredManagedDomains(
			[...appDomains, ...composeDomains],
			settings ?? null,
		);
		const existingRows = await db.query.managedCertificates.findMany();
		const existingByDomain = new Map(
			existingRows.map((row) => [row.domain.toLowerCase(), row]),
		);

		let renewed = 0;
		let failed = 0;
		const now = Date.now();

		for (const domain of desired) {
			const existing = existingByDomain.get(domain);
			const needsRenewal =
				existing?.status !== "active" ||
				!existing.certPem ||
				!existing.expiresAt ||
				existing.expiresAt.getTime() - now <= RENEWAL_WINDOW_MS;

			if (!needsRenewal) continue;

			try {
				await issueOrRenewManagedCertificate(domain);
				renewed += 1;
			} catch (error) {
				failed += 1;
				console.error(
					`[acme-manager] Certificate issuance failed for ${domain}:`,
					error instanceof Error ? error.message : String(error),
				);
			}
		}

		return { checked: desired.length, renewed, failed };
	} finally {
		reconcileInFlight = false;
	}
};

export const listManagedCertificates = async () => {
	const rows = await db.query.managedCertificates.findMany({
		orderBy: (table, { asc }) => [asc(table.domain)],
	});
	return rows.map(({ certPem: _cert, keyPem: _key, ...safe }) => safe);
};

export const startAcmeReconciler = (): (() => void) => {
	const initialTimer = setTimeout(() => {
		void reconcileManagedCertificates().catch((error) => {
			console.error("[acme-manager] Initial reconcile failed:", error);
		});
	}, 10_000);

	const interval = setInterval(() => {
		void reconcileManagedCertificates().catch((error) => {
			console.error("[acme-manager] Scheduled reconcile failed:", error);
		});
	}, RECONCILE_INTERVAL_MS);

	return () => {
		clearTimeout(initialTimer);
		clearInterval(interval);
	};
};
