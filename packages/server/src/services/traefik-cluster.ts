import crypto from "node:crypto";
import { db } from "@dokploy/server/db";
import {
	DEFAULT_TRAEFIK_CLUSTER_CONFIG,
	type TraefikClusterConfig,
	webServerSettings as webServerSettingsTable,
} from "@dokploy/server/db/schema";
import {
	importLegacyAcmeJson,
	reconcileManagedCertificates,
} from "@dokploy/server/services/acme-manager";
import {
	getDockerResourceType,
	readEnvironmentVariableList,
	readPorts,
} from "@dokploy/server/services/settings";
import { getWebServerSettings } from "@dokploy/server/services/web-server-settings";
import {
	initializeTraefikService,
	PREVIOUS_TRAEFIK_CONTAINER,
	queueTraefikRecreate,
	resolveRoutineTraefikImage,
	TRAEFIK_IMAGE,
} from "@dokploy/server/setup/traefik-setup";
import { getRemoteDocker } from "@dokploy/server/utils/servers/remote-docker";
import { eq } from "drizzle-orm";

export interface TraefikSwarmTaskStatus {
	id: string;
	node: string;
	state: string;
	desiredState: string;
	error: string | null;
}

export interface TraefikClusterStatus {
	resourceType: "service" | "standalone" | "unknown";
	config: TraefikClusterConfig;
	service: {
		image: string;
		mode: "replicated" | "global";
		desiredReplicas: number;
		runningReplicas: number;
		publishMode: "ingress" | "host";
		constraints: string[];
		tasks: TraefikSwarmTaskStatus[];
	} | null;
}

export const getEffectiveTraefikClusterConfig = async (): Promise<{
	settingsId: string | null;
	config: TraefikClusterConfig;
	httpProviderToken: string | null;
}> => {
	const settings = await getWebServerSettings();
	return {
		settingsId: settings?.id ?? null,
		config: {
			...DEFAULT_TRAEFIK_CLUSTER_CONFIG,
			...(settings?.traefikClusterConfig ?? {}),
			acmeEmail:
				settings?.traefikClusterConfig?.acmeEmail ??
				settings?.letsEncryptEmail ??
				null,
		},
		httpProviderToken: settings?.traefikHttpProviderToken ?? null,
	};
};

export const ensureTraefikHttpProviderToken = async (): Promise<string> => {
	const settings = await getWebServerSettings();
	if (settings?.traefikHttpProviderToken) {
		return settings.traefikHttpProviderToken;
	}
	const token = crypto.randomBytes(32).toString("hex");
	if (settings) {
		await db
			.update(webServerSettingsTable)
			.set({ traefikHttpProviderToken: token })
			.where(eq(webServerSettingsTable.id, settings.id));
	}
	return token;
};

export const getTraefikClusterStatus =
	async (): Promise<TraefikClusterStatus> => {
		const [{ config }, resourceType] = await Promise.all([
			getEffectiveTraefikClusterConfig(),
			getDockerResourceType("dokploy-traefik"),
		]);

		if (resourceType !== "service") {
			return {
				resourceType,
				config,
				service: null,
			};
		}

		try {
			const docker = await getRemoteDocker();
			const serviceInspect = await docker
				.getService("dokploy-traefik")
				.inspect();

			const [tasks, nodes] = await Promise.all([
				docker.listTasks({
					filters: { service: ["dokploy-traefik"] },
				}),
				docker.listNodes().catch(() => []),
			]);

			const nodeNameById = new Map<string, string>();
			for (const node of nodes as Array<{
				ID?: string;
				Description?: { Hostname?: string };
			}>) {
				if (node.ID) {
					nodeNameById.set(node.ID, node.Description?.Hostname ?? node.ID);
				}
			}

			const activeTasks: TraefikSwarmTaskStatus[] = (
				tasks as Array<{
					ID?: string;
					NodeID?: string;
					DesiredState?: string;
					Status?: { State?: string; Err?: string };
				}>
			)
				.filter(
					(t) => t.DesiredState === "running" || t.Status?.State === "running",
				)
				.map((t) => ({
					id: (t.ID ?? "").slice(0, 12),
					node:
						(t.NodeID && nodeNameById.get(t.NodeID)) ||
						t.NodeID ||
						"unassigned",
					state: t.Status?.State ?? "unknown",
					desiredState: t.DesiredState ?? "unknown",
					error: t.Status?.Err || null,
				}));

			const isGlobal = Boolean(serviceInspect.Spec?.Mode?.Global);
			const desiredReplicas = isGlobal
				? activeTasks.filter((t) => t.desiredState === "running").length
				: (serviceInspect.Spec?.Mode?.Replicated?.Replicas ?? 1);
			const runningReplicas = activeTasks.filter(
				(t) => t.state === "running",
			).length;

			const ports = (serviceInspect.Spec?.EndpointSpec?.Ports ?? []) as Array<{
				PublishMode?: string;
			}>;
			const publishMode: "ingress" | "host" = ports.some(
				(p) => p.PublishMode === "host",
			)
				? "host"
				: "ingress";

			const constraints =
				(serviceInspect.Spec?.TaskTemplate?.Placement?.Constraints as
					| string[]
					| undefined) ?? [];

			return {
				resourceType: "service",
				config,
				service: {
					image:
						serviceInspect.Spec?.TaskTemplate?.ContainerSpec?.Image ??
						TRAEFIK_IMAGE,
					mode: isGlobal ? "global" : "replicated",
					desiredReplicas,
					runningReplicas,
					publishMode,
					constraints,
					tasks: activeTasks,
				},
			};
		} catch {
			return {
				resourceType,
				config,
				service: null,
			};
		}
	};

export const convertTraefikToSwarmService = async (
	input?: Partial<TraefikClusterConfig>,
): Promise<TraefikClusterStatus> => {
	const docker = await getRemoteDocker();
	// Verify Docker Swarm is active on a manager before touching the running container
	const info = (await docker.info()) as {
		Swarm?: { LocalNodeState?: string; ControlAvailable?: boolean };
	};
	if (
		info.Swarm?.LocalNodeState !== "active" ||
		!info.Swarm?.ControlAvailable
	) {
		throw new Error(
			"Docker Swarm is not active on this manager node. Initialize Swarm first before converting Traefik to a Swarm service.",
		);
	}

	const { settingsId, config: currentConfig } =
		await getEffectiveTraefikClusterConfig();
	const token = await ensureTraefikHttpProviderToken();

	// Import existing Let's Encrypt certs from legacy acme.json so active HTTPS
	// domains keep valid certificates immediately on cutover.
	const importedCount = await importLegacyAcmeJson().catch((err) => {
		console.warn("[traefik-cluster] Legacy acme.json import skipped:", err);
		return 0;
	});
	if (importedCount > 0) {
		console.log(
			`[traefik-cluster] Imported ${importedCount} certificate(s) from acme.json`,
		);
	}

	const nextConfig: TraefikClusterConfig = {
		...currentConfig,
		...input,
		enabled: true,
	};

	if (settingsId) {
		await db
			.update(webServerSettingsTable)
			.set({ traefikClusterConfig: nextConfig })
			.where(eq(webServerSettingsTable.id, settingsId));
	}

	await queueTraefikRecreate(undefined, async () => {
		const resourceType = await getDockerResourceType("dokploy-traefik");
		let env: string[] = [];
		let additionalPorts: {
			targetPort: number;
			publishedPort: number;
			protocol?: string;
		}[] = [];
		let image = TRAEFIK_IMAGE;

		if (resourceType === "standalone" || resourceType === "service") {
			env = await readEnvironmentVariableList("dokploy-traefik").catch(
				() => [],
			);
			additionalPorts = await readPorts("dokploy-traefik").catch(() => []);
			image = await resolveRoutineTraefikImage().catch(() => TRAEFIK_IMAGE);
		}

		if (resourceType === "standalone") {
			for (const name of ["dokploy-traefik", PREVIOUS_TRAEFIK_CONTAINER]) {
				const container = docker.getContainer(name);
				await container.stop().catch(() => {});
				await container.remove({ force: true }).catch(() => {});
			}
		}

		await initializeTraefikService({
			env,
			additionalPorts,
			image,
			clusterConfig: nextConfig,
			httpProviderToken: token,
		});
	});

	// Kick off ACME reconciliation in background for any domains without certs yet
	void reconcileManagedCertificates().catch((err) => {
		console.error("[traefik-cluster] Post-convert ACME reconcile failed:", err);
	});

	return getTraefikClusterStatus();
};

export const updateTraefikClusterConfig = async (
	input: Partial<TraefikClusterConfig>,
): Promise<TraefikClusterStatus> => {
	const { settingsId, config: currentConfig } =
		await getEffectiveTraefikClusterConfig();

	const nextConfig: TraefikClusterConfig = {
		...currentConfig,
		...input,
	};

	if (settingsId) {
		await db
			.update(webServerSettingsTable)
			.set({ traefikClusterConfig: nextConfig })
			.where(eq(webServerSettingsTable.id, settingsId));
	}

	const resourceType = await getDockerResourceType("dokploy-traefik");
	if (resourceType === "service" && nextConfig.enabled) {
		const token = await ensureTraefikHttpProviderToken();
		await queueTraefikRecreate(undefined, async () => {
			const [env, additionalPorts] = await Promise.all([
				readEnvironmentVariableList("dokploy-traefik").catch(() => []),
				readPorts("dokploy-traefik").catch(() => []),
			]);
			await initializeTraefikService({
				env,
				additionalPorts,
				clusterConfig: nextConfig,
				httpProviderToken: token,
			});
		});
	}

	if (nextConfig.enabled) {
		void reconcileManagedCertificates().catch((err) => {
			console.error(
				"[traefik-cluster] Post-update ACME reconcile failed:",
				err,
			);
		});
	}

	return getTraefikClusterStatus();
};
