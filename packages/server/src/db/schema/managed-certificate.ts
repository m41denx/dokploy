import { pgEnum, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { nanoid } from "nanoid";
import { dnsProvider } from "./dns-provider";
import { encryptedText } from "./utils";

export const managedCertificateChallengeType = pgEnum(
	"managedCertificateChallengeType",
	["http-01", "dns-01", "imported"],
);

export const managedCertificateStatus = pgEnum("managedCertificateStatus", [
	"pending",
	"active",
	"error",
]);

export const managedCertificates = pgTable("managed_certificate", {
	certificateId: text("certificateId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	domain: text("domain").notNull().unique(),
	certPem: text("certPem"),
	keyPem: encryptedText("keyPem"),
	challengeType: managedCertificateChallengeType("challengeType")
		.notNull()
		.default("http-01"),
	dnsProviderId: text("dnsProviderId").references(
		() => dnsProvider.dnsProviderId,
		{ onDelete: "set null" },
	),
	status: managedCertificateStatus("status").notNull().default("pending"),
	lastError: text("lastError"),
	issuedAt: timestamp("issuedAt"),
	expiresAt: timestamp("expiresAt"),
	createdAt: timestamp("createdAt").notNull().defaultNow(),
	updatedAt: timestamp("updatedAt").notNull().defaultNow(),
});

export type ManagedCertificate = typeof managedCertificates.$inferSelect;
export type NewManagedCertificate = typeof managedCertificates.$inferInsert;
