import type { CreateServiceOptions } from "dockerode";
import { getRemoteDocker } from "../utils/servers/remote-docker";

export const NODE_STATS_SERVICE_NAME = "dokploy-node-stats";
export const NODE_STATS_IMAGE = "tecnativa/docker-socket-proxy:latest";
export const NODE_STATS_PORT = 2375;

export interface NodeStatsAgentStatus {
	installed: boolean;
	swarmActive: boolean;
	totalNodes: number;
	runningTasks: number;
	desiredTasks: number;
	image: string | null;
}

export const buildNodeStatsServiceSpec = (
	imageName = NODE_STATS_IMAGE,
): CreateServiceOptions => ({
	Name: NODE_STATS_SERVICE_NAME,
	TaskTemplate: {
		ContainerSpec: {
			Image: imageName,
			Env: [
				"CONTAINERS=1",
				"POST=0",
				"AUTH=0",
				"BUILD=0",
				"COMMIT=0",
				"CONFIGS=0",
				"DISTRIBUTION=0",
				"EVENTS=0",
				"EXEC=0",
				"GRPC=0",
				"IMAGES=0",
				"INFO=0",
				"NETWORKS=0",
				"NODES=0",
				"PLUGINS=0",
				"SECRETS=0",
				"SERVICES=0",
				"SESSION=0",
				"SWARM=0",
				"SYSTEM=0",
				"TASKS=0",
				"VOLUMES=0",
			],
			Mounts: [
				{
					Type: "bind",
					Source: "/var/run/docker.sock",
					Target: "/var/run/docker.sock",
					ReadOnly: true,
				},
			],
		},
		Networks: [{ Target: "dokploy-network" }],
		Resources: {
			Limits: {
				MemoryBytes: 64 * 1024 * 1024, // 64 MiB cap
			},
		},
	},
	Mode: {
		Global: {},
	},
});

export const setupNodeStatsAgent = async (): Promise<NodeStatsAgentStatus> => {
	const docker = await getRemoteDocker();
	const info = (await docker.info()) as {
		Swarm?: { LocalNodeState?: string; ControlAvailable?: boolean };
	};
	if (
		info.Swarm?.LocalNodeState !== "active" ||
		!info.Swarm?.ControlAvailable
	) {
		throw new Error(
			"Docker Swarm is not active on this manager node. Initialize Swarm before deploying the node stats agent.",
		);
	}

	const spec = buildNodeStatsServiceSpec();
	const service = docker.getService(NODE_STATS_SERVICE_NAME);
	const inspect = await service.inspect().catch(() => null);

	if (inspect) {
		await service.update({
			version: Number.parseInt(inspect.Version.Index, 10),
			...spec,
			TaskTemplate: {
				...spec.TaskTemplate,
				ForceUpdate: (inspect.Spec?.TaskTemplate?.ForceUpdate ?? 0) + 1,
			},
		});
	} else {
		await docker.createService(spec);
	}

	return getNodeStatsAgentStatus();
};

export const removeNodeStatsAgent = async (): Promise<void> => {
	const docker = await getRemoteDocker();
	const service = docker.getService(NODE_STATS_SERVICE_NAME);
	await service.remove().catch((error: { statusCode?: number }) => {
		if (error?.statusCode !== 404) {
			throw error;
		}
	});
};

export const getNodeStatsAgentStatus =
	async (): Promise<NodeStatsAgentStatus> => {
		try {
			const docker = await getRemoteDocker();
			const info = (await docker.info()) as {
				Swarm?: {
					LocalNodeState?: string;
					ControlAvailable?: boolean;
					Nodes?: number;
				};
			};
			const swarmActive = Boolean(
				info.Swarm?.LocalNodeState === "active" && info.Swarm?.ControlAvailable,
			);
			const totalNodes = info.Swarm?.Nodes ?? 1;

			if (!swarmActive) {
				return {
					installed: false,
					swarmActive: false,
					totalNodes,
					runningTasks: 0,
					desiredTasks: 0,
					image: null,
				};
			}

			const serviceInspect = await docker
				.getService(NODE_STATS_SERVICE_NAME)
				.inspect()
				.catch(() => null);

			if (!serviceInspect) {
				return {
					installed: false,
					swarmActive: true,
					totalNodes,
					runningTasks: 0,
					desiredTasks: 0,
					image: null,
				};
			}

			const tasks = (await docker
				.listTasks({
					filters: { service: [NODE_STATS_SERVICE_NAME] },
				})
				.catch(() => [])) as Array<{
				DesiredState?: string;
				Status?: { State?: string };
			}>;

			const desiredTasks = tasks.filter(
				(t) => t.DesiredState === "running",
			).length;
			const runningTasks = tasks.filter(
				(t) => t.Status?.State === "running",
			).length;

			return {
				installed: true,
				swarmActive: true,
				totalNodes,
				runningTasks,
				desiredTasks,
				image:
					serviceInspect.Spec?.TaskTemplate?.ContainerSpec?.Image ??
					NODE_STATS_IMAGE,
			};
		} catch {
			return {
				installed: false,
				swarmActive: false,
				totalNodes: 1,
				runningTasks: 0,
				desiredTasks: 0,
				image: null,
			};
		}
	};
