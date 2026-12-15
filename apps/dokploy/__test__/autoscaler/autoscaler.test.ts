import type { AutoscaleConfig } from "@dokploy/server/db/schema";
import {
	calculateContainerMetrics,
	createInitialAutoscaleState,
	evaluateAutoscaleDecision,
} from "@dokploy/server/services/autoscaler";
import { describe, expect, it } from "vitest";

const baseConfig: AutoscaleConfig = {
	enabled: true,
	minReplicas: 1,
	maxReplicas: 6,
	targetCpuPercent: 70,
	targetMemoryPercent: 80,
	scaleUpCooldownSeconds: 60,
	scaleDownCooldownSeconds: 300,
};

describe("Swarm Autoscaler metrics & HPA math", () => {
	it("computes CPU % against cpuLimit (or 1 vCPU) and Memory % using working set (excluding cache)", () => {
		const sample = {
			cpu_stats: {
				cpu_usage: { total_usage: 2_500_000_000 },
				system_cpu_usage: 14_000_000_000,
				online_cpus: 4,
			},
			precpu_stats: {
				cpu_usage: { total_usage: 2_000_000_000 },
				system_cpu_usage: 10_000_000_000,
			},
			memory_stats: {
				usage: 600 * 1024 * 1024,
				limit: 1024 * 1024 * 1024,
				stats: { inactive_file: 100 * 1024 * 1024 },
			},
		};
		// cpuDelta = 0.5e9, systemDelta = 4e9, online_cpus = 4 => coresUsed = (0.5/4)*4 = 0.5 cores
		// With cpuLimit = 0.5 cores => 100% of limit
		const limited = calculateContainerMetrics(sample, {
			cpuLimitCores: 0.5,
			memoryLimitBytes: 1000 * 1024 * 1024,
		});
		expect(limited.cpuPercent).toBeCloseTo(100, 1);
		// workingSet = 500 MiB / 1000 MiB = 50%
		expect(limited.memoryPercent).toBeCloseTo(50, 1);

		// Without cpuLimit => 0.5 cores = 50% of 1 vCPU
		const unlimited = calculateContainerMetrics(sample, {});
		expect(unlimited.cpuPercent).toBeCloseTo(50, 1);
	});

	it("scales up proportionally when CPU or Memory exceeds target beyond 10% tolerance", () => {
		const state = createInitialAutoscaleState();
		const now = 1_000_000;

		const decision = evaluateAutoscaleDecision({
			config: baseConfig,
			currentReplicas: 2,
			avgCpuPercent: 105, // ratio = 105 / 70 = 1.5 -> ceil(2 * 1.5) = 3
			avgMemoryPercent: 40,
			nowMs: now,
			state,
		});

		expect(decision.action).toBe("scale-up");
		expect(decision.targetReplicas).toBe(3);
	});

	it("scales up on memory pressure even when CPU is low, clamped to maxReplicas", () => {
		const state = createInitialAutoscaleState();
		const decision = evaluateAutoscaleDecision({
			config: baseConfig,
			currentReplicas: 4,
			avgCpuPercent: 10,
			avgMemoryPercent: 150, // ratio = 1.875 -> ceil(7.5) = 8 -> clamped to 6
			nowMs: 1_000_000,
			state,
		});

		expect(decision.action).toBe("scale-up");
		expect(decision.targetReplicas).toBe(6);
	});

	it("holds steady inside the 10% tolerance deadband to avoid flapping", () => {
		const state = createInitialAutoscaleState();
		const decision = evaluateAutoscaleDecision({
			config: baseConfig,
			currentReplicas: 2,
			avgCpuPercent: 75, // 75 / 70 = 1.071 (within +/- 10%)
			avgMemoryPercent: 76, // 76 / 80 = 0.95 (within +/- 10%)
			nowMs: 1_000_000,
			state,
		});

		expect(decision.action).toBe("hold");
		expect(decision.targetReplicas).toBe(2);
	});

	it("enforces scale-up cooldown between consecutive scale-up events", () => {
		const state = createInitialAutoscaleState();
		state.lastScaleUpAt = 1_000_000;

		const tooSoon = evaluateAutoscaleDecision({
			config: baseConfig,
			currentReplicas: 2,
			avgCpuPercent: 140,
			avgMemoryPercent: 20,
			nowMs: 1_030_000, // 30s < 60s cooldown
			state,
		});
		expect(tooSoon.action).toBe("hold");

		const ready = evaluateAutoscaleDecision({
			config: baseConfig,
			currentReplicas: 2,
			avgCpuPercent: 140,
			avgMemoryPercent: 20,
			nowMs: 1_061_000, // 61s >= 60s cooldown
			state,
		});
		expect(ready.action).toBe("scale-up");
		expect(ready.targetReplicas).toBe(4);
	});

	it("waits for sustained low utilization across scaleDownCooldownSeconds before scaling down", () => {
		const state = createInitialAutoscaleState();

		// First low-load tick starts the stabilization timer
		const first = evaluateAutoscaleDecision({
			config: baseConfig,
			currentReplicas: 4,
			avgCpuPercent: 15,
			avgMemoryPercent: 20,
			nowMs: 1_000_000,
			state,
		});
		expect(first.action).toBe("hold");
		expect(first.nextState.lowUtilizationSince).toBe(1_000_000);

		// Halfway through stabilization window -> still hold
		const mid = evaluateAutoscaleDecision({
			config: baseConfig,
			currentReplicas: 4,
			avgCpuPercent: 15,
			avgMemoryPercent: 20,
			nowMs: 1_150_000,
			state: first.nextState,
		});
		expect(mid.action).toBe("hold");

		// Past 300s stabilization -> scale down
		const after = evaluateAutoscaleDecision({
			config: baseConfig,
			currentReplicas: 4,
			avgCpuPercent: 15,
			avgMemoryPercent: 20,
			nowMs: 1_301_000,
			state: mid.nextState,
		});
		expect(after.action).toBe("scale-down");
		expect(after.targetReplicas).toBeLessThan(4);
		expect(after.targetReplicas).toBeGreaterThanOrEqual(baseConfig.minReplicas);
	});

	it("immediately enforces minReplicas floor if currentReplicas is below minReplicas", () => {
		const state = createInitialAutoscaleState();
		const decision = evaluateAutoscaleDecision({
			config: { ...baseConfig, minReplicas: 3 },
			currentReplicas: 1,
			avgCpuPercent: 5,
			avgMemoryPercent: 5,
			nowMs: 1_000_000,
			state,
		});
		expect(decision.action).toBe("scale-up");
		expect(decision.targetReplicas).toBe(3);
	});
});
