import {
	buildTraefikClusterArgs,
	buildTraefikSwarmServiceSpec,
} from "@dokploy/server/setup/traefik-setup";
import { describe, expect, it } from "vitest";

describe("Managed Traefik Swarm Service spec", () => {
	it("builds stateless Traefik v3 CLI args with HTTP provider and ping healthcheck", () => {
		const args = buildTraefikClusterArgs({
			httpProviderUrl: "http://dokploy:3000/api/traefik/config",
			httpProviderToken: "secret-token-123",
			enableDashboard: true,
		});

		expect(args).toContain(
			"--providers.http.endpoint=http://dokploy:3000/api/traefik/config",
		);
		expect(args).toContain("--providers.http.pollinterval=3s");
		expect(args).toContain(
			"--providers.http.headers.Authorization=Bearer secret-token-123",
		);
		expect(args).toContain("--ping=true");
		expect(args).toContain("--api.dashboard=true");
		expect(args).toContain("--entrypoints.traefik.address=:8080");
	});

	it("builds a zero-mount Swarm service with ingress mesh (NodePort on all nodes) and arbitrary placement", () => {
		const spec = buildTraefikSwarmServiceSpec({
			imageName: "traefik:v3.7.16",
			env: ["TZ=UTC"],
			additionalPorts: [
				{ targetPort: 8443, publishedPort: 8443, protocol: "tcp" },
			],
			clusterConfig: {
				enabled: true,
				mode: "replicated",
				replicas: 3,
				publishMode: "ingress",
				placementConstraints: [],
				acmeEmail: "ops@hyprr.space",
				acmeStaging: false,
				acmeDnsProviderId: null,
			},
			httpProviderToken: "tok-abc",
			dokployServiceUrl: "http://dokploy:3000",
		});

		expect(spec.Name).toBe("dokploy-traefik");
		expect(spec.Mode).toEqual({ Replicated: { Replicas: 3 } });
		expect(spec.TaskTemplate?.Placement?.Constraints).toEqual([]);
		const containerSpec =
			spec.TaskTemplate && "ContainerSpec" in spec.TaskTemplate
				? spec.TaskTemplate.ContainerSpec
				: undefined;
		expect(containerSpec?.Mounts).toEqual([]);
		expect(containerSpec?.Args).toContain(
			"--providers.http.endpoint=http://dokploy:3000/api/traefik/config",
		);
		expect(spec.UpdateConfig).toMatchObject({
			Parallelism: 1,
			Order: "start-first",
			FailureAction: "rollback",
		});
		expect(spec.EndpointSpec?.Ports).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					TargetPort: 80,
					PublishedPort: 80,
					PublishMode: "ingress",
					Protocol: "tcp",
				}),
				expect.objectContaining({
					TargetPort: 443,
					PublishedPort: 443,
					PublishMode: "ingress",
					Protocol: "tcp",
				}),
				expect.objectContaining({
					TargetPort: 8443,
					PublishedPort: 8443,
					PublishMode: "ingress",
					Protocol: "tcp",
				}),
			]),
		);
	});

	it("supports global mode, router-node placement constraints, and host publish mode", () => {
		const spec = buildTraefikSwarmServiceSpec({
			imageName: "traefik:v3.7.16",
			additionalPorts: [],
			clusterConfig: {
				enabled: true,
				mode: "global",
				replicas: 1,
				publishMode: "host",
				placementConstraints: ["node.labels.role==router"],
				acmeEmail: null,
				acmeStaging: false,
				acmeDnsProviderId: null,
			},
			httpProviderToken: "tok-xyz",
			dokployServiceUrl: "http://dokploy:3000",
		});

		expect(spec.Mode).toEqual({ Global: {} });
		expect(spec.TaskTemplate?.Placement?.Constraints).toEqual([
			"node.labels.role==router",
		]);
		expect(
			spec.EndpointSpec?.Ports?.every((p) => p.PublishMode === "host"),
		).toBe(true);
	});
});
