import dns from "node:dns/promises";
import { db } from "@dokploy/server/db";
import { type AutoscaleConfig, applications } from "@dokploy/server/db/schema";
import {
	NODE_STATS_PORT,
	NODE_STATS_SERVICE_NAME,
} from "@dokploy/server/setup/node-stats-setup";
import { getRemoteDocker } from "@dokploy/server/utils/servers/remote-docker";
import { eq, isNotNull } from "drizzle-orm";

const AUTOSCALE_POLL_INTERVAL_MS = 15_000;
const HPA_TOLERANCE = 0.1; // 10% deadband like Kubernetes HPA
const STATS_FETCH_TIMEOUT_MS = 5_000;

export interface DockerStatsSample {
	cpu_stats?: {
		cpu_usage?: {
			total_usage?: number;
			percpu_usage?: number[];
		};
		system_cpu_usage?: number;
		online_cpus?: number;
	};
	precpu_stats?: {
		cpu_usage?: {
			total_usage?: number;
		};
		system_cpu_usage?: number;
	};
	memory_stats?: {
		usage?: number;
		limit?: number;
		stats?: {
			inactive_file?: number;
			cache?: number;
		};
	};
}

export interface ContainerResourceLimits {
	cpuLimitCores?: number | null;
	memoryLimitBytes?: number | null;
}

export interface ComputedContainerMetrics {
	cpuPercent: number | null;
	memoryPercent: number | null;
}

export const calculateContainerMetrics = (
	sample: DockerStatsSample,
	limits: ContainerResourceLimits = {},
): ComputedContainerMetrics => {
	let cpuPercent: number | null = null;
	const totalUsage = sample.cpu_stats?.cpu_usage?.total_usage;
	const preTotalUsage = sample.precpu_stats?.cpu_usage?.total_usage;
	const systemUsage = sample.cpu_stats?.system_cpu_usage;
	const preSystemUsage = sample.precpu_stats?.system_cpu_usage;

	if (
		typeof totalUsage === "number" &&
		typeof preTotalUsage === "number" &&
		typeof systemUsage === "number" &&
		typeof preSystemUsage === "number"
	) {
		const cpuDelta = totalUsage - preTotalUsage;
		const systemDelta = systemUsage - preSystemUsage;
		if (cpuDelta >= 0 && systemDelta > 0) {
			const onlineCpus =
				sample.cpu_stats?.online_cpus ||
				sample.cpu_stats?.cpu_usage?.percpu_usage?.length ||
				1;
			const coresUsed = (cpuDelta / systemDelta) * onlineCpus;
			const denominatorCores =
				limits.cpuLimitCores && limits.cpuLimitCores > 0
					? limits.cpuLimitCores
					: 1;
			cpuPercent = Math.max(0, (coresUsed / denominatorCores) * 100);
		}
	}

	let memoryPercent: number | null = null;
	const usage = sample.memory_stats?.usage;
	if (typeof usage === "number" && usage >= 0) {
		const cache =
			sample.memory_stats?.stats?.inactive_file ??
			sample.memory_stats?.stats?.cache ??
			0;
		const workingSetBytes = Math.max(0, usage - cache);
		const denominatorBytes =
			limits.memoryLimitBytes && limits.memoryLimitBytes > 0
				? limits.memoryLimitBytes
				: (sample.memory_stats?.limit ?? 0);
		if (denominatorBytes > 0) {
			memoryPercent = Math.max(0, (workingSetBytes / denominatorBytes) * 100);
		}
	}

	return { cpuPercent, memoryPercent };
};

export interface AutoscaleRuntimeState {
	lastScaleUpAt: number;
	lastScaleDownAt: number;
	lowUtilizationSince: number | null;
}

export const createInitialAutoscaleState = (): AutoscaleRuntimeState => ({
	lastScaleUpAt: 0,
	lastScaleDownAt: 0,
	lowUtilizationSince: null,
});

export interface AutoscaleEvaluationInput {
	config: AutoscaleConfig;
	currentReplicas: number;
	avgCpuPercent: number | null;
	avgMemoryPercent: number | null;
	nowMs: number;
	state: AutoscaleRuntimeState;
}

export interface AutoscaleDecision {
	action: "scale-up" | "scale-down" | "hold";
	targetReplicas: number;
	reason: string;
	nextState: AutoscaleRuntimeState;
}

const clamp = (value: number, min: number, max: number) =>
	Math.max(min, Math.min(max, value));

export const evaluateAutoscaleDecision = (
	input: AutoscaleEvaluationInput,
): AutoscaleDecision => {
	const { config, currentReplicas, avgCpuPercent, avgMemoryPercent, nowMs } =
		input;
	const nextState: AutoscaleRuntimeState = { ...input.state };

	if (!config.enabled) {
		nextState.lowUtilizationSince = null;
		return {
			action: "hold",
			targetReplicas: currentReplicas,
			reason: "Autoscaling disabled",
			nextState,
		};
	}

	// Enforce hard min/max bounds immediately if service drifted outside range
	if (currentReplicas < config.minReplicas) {
		nextState.lastScaleUpAt = nowMs;
		nextState.lowUtilizationSince = null;
		return {
			action: "scale-up",
			targetReplicas: config.minReplicas,
			reason: `Below minimum replicas (${currentReplicas} < ${config.minReplicas})`,
			nextState,
		};
	}
	if (currentReplicas > config.maxReplicas) {
		nextState.lastScaleDownAt = nowMs;
		nextState.lowUtilizationSince = null;
		return {
			action: "scale-down",
			targetReplicas: config.maxReplicas,
			reason: `Above maximum replicas (${currentReplicas} > ${config.maxReplicas})`,
			nextState,
		};
	}

	const ratios: {
		metric: string;
		ratio: number;
		current: number;
		target: number;
	}[] = [];
	if (config.targetCpuPercent && avgCpuPercent !== null) {
		ratios.push({
			metric: "CPU",
			ratio: avgCpuPercent / config.targetCpuPercent,
			current: avgCpuPercent,
			target: config.targetCpuPercent,
		});
	}
	if (config.targetMemoryPercent && avgMemoryPercent !== null) {
		ratios.push({
			metric: "Memory",
			ratio: avgMemoryPercent / config.targetMemoryPercent,
			current: avgMemoryPercent,
			target: config.targetMemoryPercent,
		});
	}

	if (ratios.length === 0) {
		nextState.lowUtilizationSince = null;
		return {
			action: "hold",
			targetReplicas: currentReplicas,
			reason: "Waiting for container metrics",
			nextState,
		};
	}

	const dominant = ratios.reduce((a, b) => (b.ratio > a.ratio ? b : a));

	// Tolerance deadband around 1.0 prevents flapping on minor fluctuations
	if (Math.abs(dominant.ratio - 1) <= HPA_TOLERANCE) {
		nextState.lowUtilizationSince = null;
		return {
			action: "hold",
			targetReplicas: currentReplicas,
			reason: `${dominant.metric} within target band (${dominant.current.toFixed(1)}% / ${dominant.target}%)`,
			nextState,
		};
	}

	const rawDesired = clamp(
		Math.ceil(Math.max(1, currentReplicas) * dominant.ratio),
		config.minReplicas,
		config.maxReplicas,
	);

	if (rawDesired > currentReplicas) {
		nextState.lowUtilizationSince = null;
		const cooldownMs = config.scaleUpCooldownSeconds * 1000;
		if (nowMs - input.state.lastScaleUpAt < cooldownMs) {
			const remaining = Math.ceil(
				(cooldownMs - (nowMs - input.state.lastScaleUpAt)) / 1000,
			);
			return {
				action: "hold",
				targetReplicas: currentReplicas,
				reason: `Scale-up cooldown active (${remaining}s remaining)`,
				nextState,
			};
		}
		nextState.lastScaleUpAt = nowMs;
		return {
			action: "scale-up",
			targetReplicas: rawDesired,
			reason: `${dominant.metric} ${dominant.current.toFixed(1)}% > ${dominant.target}% target`,
			nextState,
		};
	}

	if (rawDesired < currentReplicas) {
		const stabilizationMs = config.scaleDownCooldownSeconds * 1000;
		if (nextState.lowUtilizationSince === null) {
			nextState.lowUtilizationSince = nowMs;
			return {
				action: "hold",
				targetReplicas: currentReplicas,
				reason: `Low utilization detected; stabilizing for ${config.scaleDownCooldownSeconds}s`,
				nextState,
			};
		}

		const sustainedMs = nowMs - nextState.lowUtilizationSince;
		const sinceLastScaleUp = nowMs - input.state.lastScaleUpAt;
		const sinceLastScaleDown = nowMs - input.state.lastScaleDownAt;

		if (
			sustainedMs < stabilizationMs ||
			sinceLastScaleUp < stabilizationMs ||
			sinceLastScaleDown < stabilizationMs
		) {
			const remaining = Math.ceil(
				Math.max(
					stabilizationMs - sustainedMs,
					stabilizationMs - sinceLastScaleUp,
					stabilizationMs - sinceLastScaleDown,
				) / 1000,
			);
			return {
				action: "hold",
				targetReplicas: currentReplicas,
				reason: `Scale-down stabilizing (${remaining}s remaining)`,
				nextState,
			};
		}

		// Step down gradually (at most half the gap, minimum 1) to protect bursty traffic
		const step = Math.max(1, Math.ceil((currentReplicas - rawDesired) / 2));
		const nextReplicas = Math.max(config.minReplicas, currentReplicas - step);
		nextState.lastScaleDownAt = nowMs;
		nextState.lowUtilizationSince = null;
		return {
			action: "scale-down",
			targetReplicas: nextReplicas,
			reason: `${dominant.metric} ${dominant.current.toFixed(1)}% < ${dominant.target}% target`,
			nextState,
		};
	}

	nextState.lowUtilizationSince = null;
	return {
		action: "hold",
		targetReplicas: currentReplicas,
		reason: `${dominant.metric} ${dominant.current.toFixed(1)}% at optimal replicas (${currentReplicas})`,
		nextState,
	};
};

export interface ApplicationAutoscaleLiveStatus {
	applicationId: string;
	appName: string;
	currentReplicas: number;
	avgCpuPercent: number | null;
	avgMemoryPercent: number | null;
	sampledContainers: number;
	metricsSource: "cluster-agent" | "local-socket";
	lastDecision: string;
	lastAction: "scale-up" | "scale-down" | "hold";
	lastEvaluatedAt: string;
	lastScaleAt: string | null;
	lastError: string | null;
}

const runtimeStates = new Map<string, AutoscaleRuntimeState>();
const liveStatuses = new Map<string, ApplicationAutoscaleLiveStatus>();

export const getApplicationAutoscaleLiveStatus = (
	applicationId: string,
): ApplicationAutoscaleLiveStatus | null => {
	return liveStatuses.get(applicationId) ?? null;
};

interface RawContainerListItem {
	Id: string;
	Labels?: Record<string, string>;
}

const fetchJsonWithTimeout = async <T>(url: string): Promise<T> => {
	const res = await fetch(url, {
		signal: AbortSignal.timeout(STATS_FETCH_TIMEOUT_MS),
	});
	if (!res.ok) {
		throw new Error(`HTTP ${res.status} from ${url}`);
	}
	return (await res.json()) as T;
};

const collectMetricsFromNodeAgent = async (
	nodeIp: string,
	targetServiceNames: Set<string>,
	limitsByService: Map<string, ContainerResourceLimits>,
): Promise<Map<string, ComputedContainerMetrics[]>> => {
	const base = `http://${nodeIp}:${NODE_STATS_PORT}`;
	const filters = encodeURIComponent(
		JSON.stringify({
			status: ["running"],
			label: ["com.docker.swarm.service.name"],
		}),
	);
	const containers = await fetchJsonWithTimeout<RawContainerListItem[]>(
		`${base}/containers/json?filters=${filters}`,
	);
	const matching = containers.filter((c) => {
		const svc = c.Labels?.["com.docker.swarm.service.name"];
		return svc && targetServiceNames.has(svc);
	});

	const perService = new Map<string, ComputedContainerMetrics[]>();
	await Promise.all(
		matching.map(async (container) => {
			const serviceName = container.Labels?.["com.docker.swarm.service.name"];
			if (!serviceName) return;
			try {
				const stats = await fetchJsonWithTimeout<DockerStatsSample>(
					`${base}/containers/${container.Id}/stats?stream=false&one-shot=false`,
				);
				const computed = calculateContainerMetrics(
					stats,
					limitsByService.get(serviceName) ?? {},
				);
				const list = perService.get(serviceName) ?? [];
				list.push(computed);
				perService.set(serviceName, list);
			} catch {
				// Ignore transient container-exit errors during rolling updates
			}
		}),
	);
	return perService;
};

const collectMetricsFromLocalDocker = async (
	targetServiceNames: Set<string>,
	limitsByService: Map<string, ContainerResourceLimits>,
): Promise<Map<string, ComputedContainerMetrics[]>> => {
	const docker = await getRemoteDocker();
	const containers = await docker.listContainers({
		filters: {
			status: ["running"],
			label: ["com.docker.swarm.service.name"],
		},
	});
	const matching = containers.filter((c) => {
		const svc = c.Labels?.["com.docker.swarm.service.name"];
		return svc && targetServiceNames.has(svc);
	});

	const perService = new Map<string, ComputedContainerMetrics[]>();
	await Promise.all(
		matching.map(async (container) => {
			const serviceName = container.Labels?.["com.docker.swarm.service.name"];
			if (!serviceName) return;
			try {
				const stats = (await docker
					.getContainer(container.Id)
					.stats({ stream: false })) as unknown as DockerStatsSample;
				const computed = calculateContainerMetrics(
					stats,
					limitsByService.get(serviceName) ?? {},
				);
				const list = perService.get(serviceName) ?? [];
				list.push(computed);
				perService.set(serviceName, list);
			} catch {
				// Ignore transient container-exit errors
			}
		}),
	);
	return perService;
};

export const collectClusterServiceMetrics = async (
	targetServiceNames: Set<string>,
	limitsByService: Map<string, ContainerResourceLimits>,
): Promise<{
	source: "cluster-agent" | "local-socket";
	metrics: Map<string, ComputedContainerMetrics[]>;
}> => {
	let agentIps: string[] = [];
	try {
		agentIps = await dns.resolve4(`tasks.${NODE_STATS_SERVICE_NAME}`);
	} catch {
		agentIps = [];
	}

	if (agentIps.length > 0) {
		const merged = new Map<string, ComputedContainerMetrics[]>();
		const results = await Promise.allSettled(
			agentIps.map((ip) =>
				collectMetricsFromNodeAgent(ip, targetServiceNames, limitsByService),
			),
		);
		let anySucceeded = false;
		for (const res of results) {
			if (res.status !== "fulfilled") continue;
			anySucceeded = true;
			for (const [svc, samples] of res.value.entries()) {
				const existing = merged.get(svc) ?? [];
				existing.push(...samples);
				merged.set(svc, existing);
			}
		}
		if (anySucceeded) {
			return { source: "cluster-agent", metrics: merged };
		}
	}

	const localMetrics = await collectMetricsFromLocalDocker(
		targetServiceNames,
		limitsByService,
	);
	return { source: "local-socket", metrics: localMetrics };
};

const scaleSwarmServiceReplicas = async (
	appName: string,
	targetReplicas: number,
): Promise<void> => {
	const docker = await getRemoteDocker();
	const service = docker.getService(appName);
	const inspect = await service.inspect();
	const currentSpec = inspect.Spec;
	if (!currentSpec?.Mode?.Replicated) {
		throw new Error(
			`Service "${appName}" is not in replicated Swarm mode and cannot be autoscaled`,
		);
	}
	await service.update({
		version: Number.parseInt(inspect.Version.Index, 10),
		...currentSpec,
		Mode: {
			Replicated: {
				Replicas: targetReplicas,
			},
		},
	});
};

const averageNumbers = (values: (number | null)[]): number | null => {
	const valid = values.filter(
		(v): v is number => typeof v === "number" && Number.isFinite(v),
	);
	if (valid.length === 0) return null;
	return valid.reduce((sum, v) => sum + v, 0) / valid.length;
};

let tickInFlight = false;

export const runAutoscalerTick = async (): Promise<void> => {
	if (tickInFlight) return;
	tickInFlight = true;
	try {
		const rows = await db.query.applications.findMany({
			where: isNotNull(applications.autoscaleConfig),
			columns: {
				applicationId: true,
				appName: true,
				replicas: true,
				cpuLimit: true,
				memoryLimit: true,
				serverId: true,
				applicationStatus: true,
				autoscaleConfig: true,
			},
		});

		const enabledApps = rows.filter(
			(app) => !app.serverId && app.autoscaleConfig?.enabled,
		);
		if (enabledApps.length === 0) {
			return;
		}

		const targetNames = new Set(enabledApps.map((a) => a.appName));
		const limitsByService = new Map<string, ContainerResourceLimits>();
		for (const app of enabledApps) {
			limitsByService.set(app.appName, {
				cpuLimitCores: app.cpuLimit ? Number(app.cpuLimit) / 1e9 : null,
				memoryLimitBytes: app.memoryLimit ? Number(app.memoryLimit) : null,
			});
		}

		const { source, metrics } = await collectClusterServiceMetrics(
			targetNames,
			limitsByService,
		);
		const docker = await getRemoteDocker();
		const nowMs = Date.now();

		for (const app of enabledApps) {
			const config = app.autoscaleConfig!;
			const prevState =
				runtimeStates.get(app.applicationId) ?? createInitialAutoscaleState();
			const samples = metrics.get(app.appName) ?? [];
			const avgCpuPercent = averageNumbers(samples.map((s) => s.cpuPercent));
			const avgMemoryPercent = averageNumbers(
				samples.map((s) => s.memoryPercent),
			);

			try {
				const inspect = await docker
					.getService(app.appName)
					.inspect()
					.catch(() => null);
				if (!inspect?.Spec?.Mode?.Replicated) {
					continue;
				}
				const currentReplicas =
					inspect.Spec.Mode.Replicated.Replicas ?? app.replicas ?? 1;

				const decision = evaluateAutoscaleDecision({
					config,
					currentReplicas,
					avgCpuPercent,
					avgMemoryPercent,
					nowMs,
					state: prevState,
				});
				runtimeStates.set(app.applicationId, decision.nextState);

				let appliedReplicas = currentReplicas;
				let lastScaleAt =
					liveStatuses.get(app.applicationId)?.lastScaleAt ?? null;

				if (
					(decision.action === "scale-up" ||
						decision.action === "scale-down") &&
					decision.targetReplicas !== currentReplicas
				) {
					await scaleSwarmServiceReplicas(app.appName, decision.targetReplicas);
					await db
						.update(applications)
						.set({ replicas: decision.targetReplicas })
						.where(eq(applications.applicationId, app.applicationId));
					appliedReplicas = decision.targetReplicas;
					lastScaleAt = new Date(nowMs).toISOString();
					console.log(
						`[autoscaler] ${app.appName}: ${decision.action} ${currentReplicas} -> ${decision.targetReplicas} (${decision.reason})`,
					);
				}

				liveStatuses.set(app.applicationId, {
					applicationId: app.applicationId,
					appName: app.appName,
					currentReplicas: appliedReplicas,
					avgCpuPercent,
					avgMemoryPercent,
					sampledContainers: samples.length,
					metricsSource: source,
					lastDecision: decision.reason,
					lastAction: decision.action,
					lastEvaluatedAt: new Date(nowMs).toISOString(),
					lastScaleAt,
					lastError: null,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const prev = liveStatuses.get(app.applicationId);
				liveStatuses.set(app.applicationId, {
					applicationId: app.applicationId,
					appName: app.appName,
					currentReplicas: prev?.currentReplicas ?? app.replicas ?? 1,
					avgCpuPercent,
					avgMemoryPercent,
					sampledContainers: samples.length,
					metricsSource: source,
					lastDecision: prev?.lastDecision ?? "Evaluation error",
					lastAction: "hold",
					lastEvaluatedAt: new Date(nowMs).toISOString(),
					lastScaleAt: prev?.lastScaleAt ?? null,
					lastError: message,
				});
			}
		}
	} finally {
		tickInFlight = false;
	}
};

export const startAutoscalerLoop = (): (() => void) => {
	const timer = setInterval(() => {
		void runAutoscalerTick().catch((error) => {
			console.error("[autoscaler] Tick failed:", error);
		});
	}, AUTOSCALE_POLL_INTERVAL_MS);

	return () => {
		clearInterval(timer);
	};
};
