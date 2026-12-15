import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	buildComposeDomainDynamicConfig,
	buildHttpProviderConfigFromDir,
	normalizeDynamicConfigForHttpProvider,
	verifyHttpProviderToken,
} from "@dokploy/server/utils/traefik/http-provider";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("Traefik HTTP Provider", () => {
	let tmpDir: string;
	let dynamicDir: string;
	let certsDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dokploy-http-provider-"));
		dynamicDir = path.join(tmpDir, "dynamic");
		certsDir = path.join(tmpDir, "certificates");
		fs.mkdirSync(dynamicDir, { recursive: true });
		fs.mkdirSync(certsDir, { recursive: true });
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("verifies bearer tokens in constant time", () => {
		const secret = "a".repeat(64);
		expect(verifyHttpProviderToken(`Bearer ${secret}`, secret)).toBe(true);
		expect(verifyHttpProviderToken(`bearer ${secret}`, secret)).toBe(true);
		expect(verifyHttpProviderToken(`Bearer ${"b".repeat(64)}`, secret)).toBe(
			false,
		);
		expect(verifyHttpProviderToken("Bearer short", secret)).toBe(false);
		expect(verifyHttpProviderToken(undefined, secret)).toBe(false);
		expect(verifyHttpProviderToken(`Bearer ${secret}`, null)).toBe(false);
	});

	it("normalizes @file middleware refs and letsencrypt certResolver for stateless Traefik", () => {
		const normalized = normalizeDynamicConfigForHttpProvider(
			{
				http: {
					routers: {
						"app-web": {
							rule: "Host(`app.example.com`)",
							entryPoints: ["web"],
							middlewares: ["redirect-to-https@file", "custom@docker", "auth"],
							service: "app-svc",
						},
						"app-websecure": {
							rule: "Host(`app.example.com`)",
							entryPoints: ["websecure"],
							middlewares: ["compress@file"],
							service: "app-svc",
							tls: { certResolver: "letsencrypt" },
						},
					},
					services: {
						"app-svc": {
							loadBalancer: {
								servers: [{ url: "http://app:3000" }],
							},
						},
					},
				},
			},
			{ stripManagedCertResolvers: true },
		);

		expect(normalized.http?.routers?.["app-web"]?.middlewares).toEqual([
			"redirect-to-https",
			"custom@docker",
			"auth",
		]);
		expect(normalized.http?.routers?.["app-websecure"]?.middlewares).toEqual([
			"compress",
		]);
		expect(normalized.http?.routers?.["app-websecure"]?.tls).toEqual({});
	});

	it("merges dynamic YAML files, inlines confined custom certs, injects ACME HTTP-01 route, and appends managed certs", () => {
		const certSubDir = path.join(certsDir, "my-cert");
		fs.mkdirSync(certSubDir, { recursive: true });
		const crtPath = path.join(certSubDir, "chain.crt");
		const keyPath = path.join(certSubDir, "privkey.key");
		fs.writeFileSync(
			crtPath,
			"-----BEGIN CERTIFICATE-----\nCUSTOM_CERT\n-----END CERTIFICATE-----\n",
		);
		fs.writeFileSync(
			keyPath,
			"-----BEGIN PRIVATE KEY-----\nCUSTOM_KEY\n-----END PRIVATE KEY-----\n",
		);

		fs.writeFileSync(
			path.join(dynamicDir, "middlewares.yml"),
			[
				"http:",
				"  middlewares:",
				"    redirect-to-https:",
				"      redirectScheme:",
				"        scheme: https",
				"        permanent: true",
			].join("\n"),
		);

		fs.writeFileSync(
			path.join(dynamicDir, "app-demo.yml"),
			[
				"http:",
				"  routers:",
				"    app-demo-router-1:",
				"      rule: Host(`demo.example.com`)",
				"      entryPoints:",
				"        - websecure",
				"      service: app-demo-svc-1",
				"      tls:",
				"        certResolver: letsencrypt",
				"  services:",
				"    app-demo-svc-1:",
				"      loadBalancer:",
				"        servers:",
				"          - url: http://app-demo:3000",
			].join("\n"),
		);

		fs.writeFileSync(
			path.join(dynamicDir, "my-cert.yml"),
			[
				"tls:",
				"  certificates:",
				`    - certFile: ${crtPath}`,
				`      keyFile: ${keyPath}`,
				"    - certFile: /etc/passwd",
				"      keyFile: /etc/shadow",
			].join("\n"),
		);

		// acme.json must be ignored
		fs.writeFileSync(path.join(dynamicDir, "acme.json"), '{"bad":true}');

		const result = buildHttpProviderConfigFromDir({
			dynamicDir,
			certificatesDir: certsDir,
			dokployServiceUrl: "http://dokploy:3000",
			stripManagedCertResolvers: true,
			managedCertificates: [
				{
					domain: "demo.example.com",
					certPem:
						"-----BEGIN CERTIFICATE-----\nMANAGED_CERT\n-----END CERTIFICATE-----",
					keyPem:
						"-----BEGIN PRIVATE KEY-----\nMANAGED_KEY\n-----END PRIVATE KEY-----",
				},
			],
		});

		// Merged routers + injected ACME HTTP-01 router
		expect(result.http?.routers?.["app-demo-router-1"]?.tls).toEqual({});
		expect(result.http?.routers?.["dokploy-acme-http01"]).toMatchObject({
			rule: "PathPrefix(`/.well-known/acme-challenge/`)",
			entryPoints: ["web"],
			service: "dokploy-acme-service",
		});
		expect(result.http?.services?.["dokploy-acme-service"]).toEqual({
			loadBalancer: {
				servers: [{ url: "http://dokploy:3000" }],
				passHostHeader: true,
			},
		});

		// Inlined custom cert (path traversal /etc/passwd excluded!) + managed cert
		expect(result.tls?.certificates).toHaveLength(2);
		expect(result.tls?.certificates?.[0]?.certFile).toContain("CUSTOM_CERT");
		expect(result.tls?.certificates?.[0]?.keyFile).toContain("CUSTOM_KEY");
		expect(result.tls?.certificates?.[1]?.certFile).toContain("MANAGED_CERT");
	});

	it("synthesizes Traefik HTTP routers and services for Swarm stack compose domains", () => {
		const composeConfig = buildComposeDomainDynamicConfig([
			{
				composeAppName: "my-stack",
				composeType: "stack",
				domain: {
					host: "api.example.com",
					port: 8080,
					https: true,
					path: "/v1",
					stripPath: true,
					internalPath: null,
					customEntrypoint: null,
					certificateType: "letsencrypt",
					customCertResolver: null,
					uniqueConfigKey: 42,
					serviceName: "backend",
					middlewares: ["rate-limit@file"],
					publishToCloudflare: false,
				},
			},
		]);

		const webRouter = composeConfig.http?.routers?.["my-stack-42-web"];
		const websecureRouter =
			composeConfig.http?.routers?.["my-stack-42-websecure"];
		const svc = composeConfig.http?.services?.["my-stack-42-service"];

		expect(webRouter?.middlewares).toEqual(["redirect-to-https"]);
		expect(websecureRouter?.rule).toBe(
			"Host(`api.example.com`) && PathPrefix(`/v1`)",
		);
		expect(websecureRouter?.middlewares).toEqual([
			"stripprefix-my-stack-42",
			"rate-limit",
		]);
		expect(websecureRouter?.tls).toEqual({});
		expect(svc).toEqual({
			loadBalancer: {
				servers: [{ url: "http://my-stack_backend:8080" }],
				passHostHeader: true,
			},
		});
		expect(
			composeConfig.http?.middlewares?.["stripprefix-my-stack-42"],
		).toEqual({
			stripPrefix: { prefixes: ["/v1"] },
		});
	});
});
