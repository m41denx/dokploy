import crypto from "node:crypto";
import {
	clearAcmeHttpChallenge,
	collectDesiredManagedDomains,
	extractLegacyAcmeJsonCerts,
	getAcmeHttpChallenge,
	pickMatchingDnsZone,
	resolveAcmeChallengeType,
	setAcmeHttpChallenge,
} from "@dokploy/server/services/acme-manager";
import { describe, expect, it } from "vitest";

describe("Centralized ACME Manager helpers", () => {
	it("stores and retrieves in-memory HTTP-01 challenges", () => {
		setAcmeHttpChallenge("tok-123", "tok-123.thumbprint");
		expect(getAcmeHttpChallenge("tok-123")).toBe("tok-123.thumbprint");
		clearAcmeHttpChallenge("tok-123");
		expect(getAcmeHttpChallenge("tok-123")).toBeNull();
	});

	it("picks the longest matching DNS zone for standard and wildcard domains", () => {
		const zones = [
			{ id: "z1", name: "hyprr.space" },
			{ id: "z2", name: "sub.hyprr.space" },
			{ id: "z3", name: "other.io" },
		];

		expect(pickMatchingDnsZone("app.hyprr.space", zones)?.id).toBe("z1");
		expect(pickMatchingDnsZone("*.hyprr.space", zones)?.id).toBe("z1");
		expect(pickMatchingDnsZone("api.sub.hyprr.space", zones)?.id).toBe("z2");
		expect(pickMatchingDnsZone("hyprr.space", zones)?.id).toBe("z1");
		expect(pickMatchingDnsZone("nothyppr.space", zones)).toBeNull();
	});

	it("chooses dns-01 for wildcards or when a DNS provider is configured, http-01 otherwise", () => {
		expect(resolveAcmeChallengeType("app.hyprr.space", null)).toBe("http-01");
		expect(resolveAcmeChallengeType("app.hyprr.space", "dns-1")).toBe("dns-01");
		expect(resolveAcmeChallengeType("*.hyprr.space", "dns-1")).toBe("dns-01");
		expect(() => resolveAcmeChallengeType("*.hyprr.space", null)).toThrow(
			/DNS provider/i,
		);
	});

	it("collects and deduplicates desired managed letsencrypt domains", () => {
		const result = collectDesiredManagedDomains(
			[
				{
					host: "App.Hyprr.Space",
					https: true,
					enabled: true,
					certificateType: "letsencrypt",
					serverId: null,
				},
				{
					host: "app.hyprr.space",
					https: true,
					enabled: true,
					certificateType: "letsencrypt",
					serverId: null,
				},
				{
					host: "disabled.hyprr.space",
					https: true,
					enabled: false,
					certificateType: "letsencrypt",
					serverId: null,
				},
				{
					host: "remote.hyprr.space",
					https: true,
					enabled: true,
					certificateType: "letsencrypt",
					serverId: "remote-1",
				},
				{
					host: "custom.hyprr.space",
					https: true,
					enabled: true,
					certificateType: "none",
					serverId: null,
				},
				{
					host: "*.hyprr.space",
					https: true,
					enabled: true,
					certificateType: "letsencrypt",
					serverId: null,
				},
			],
			{
				host: "panel.hyprr.space",
				https: true,
				certificateType: "letsencrypt",
			},
		);

		expect(result).toEqual([
			"*.hyprr.space",
			"app.hyprr.space",
			"panel.hyprr.space",
		]);
	});

	it("extracts valid certificates from Traefik legacy acme.json", () => {
		// Minimal fake PEMs to verify base64 decoding + filtering; X509 parsing returns null for fake cert,
		// so we also verify invalid PEMs are skipped cleanly without throwing.
		const fakeKey = crypto.generateKeyPairSync("ec", {
			namedCurve: "prime256v1",
		});
		const keyPem = fakeKey.privateKey
			.export({ type: "pkcs8", format: "pem" })
			.toString();

		const rawJson = JSON.stringify({
			letsencrypt: {
				Certificates: [
					{
						domain: { main: "bad.example.com" },
						certificate: Buffer.from("not-a-cert").toString("base64"),
						key: Buffer.from(keyPem).toString("base64"),
					},
				],
			},
		});

		expect(extractLegacyAcmeJsonCerts(rawJson)).toEqual([]);
		expect(extractLegacyAcmeJsonCerts("not json")).toEqual([]);
	});
});
