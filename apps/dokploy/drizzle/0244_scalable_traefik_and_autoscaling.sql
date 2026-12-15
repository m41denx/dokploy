-- Fork migration: managed Traefik Swarm service + stateless HTTP provider + centralized ACME + Swarm service autoscaling.
-- Every statement is guarded so re-runs are idempotent.
DO $$ BEGIN
	CREATE TYPE "public"."managedCertificateChallengeType" AS ENUM('http-01', 'dns-01', 'imported');
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
	CREATE TYPE "public"."managedCertificateStatus" AS ENUM('pending', 'active', 'error');
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "managed_certificate" (
	"certificateId" text PRIMARY KEY NOT NULL,
	"domain" text NOT NULL,
	"certPem" text,
	"keyPem" text,
	"challengeType" "managedCertificateChallengeType" DEFAULT 'http-01' NOT NULL,
	"dnsProviderId" text,
	"status" "managedCertificateStatus" DEFAULT 'pending' NOT NULL,
	"lastError" text,
	"issuedAt" timestamp,
	"expiresAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "managed_certificate_domain_unique" UNIQUE("domain")
);
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "managed_certificate" ADD CONSTRAINT "managed_certificate_dnsProviderId_dns_provider_dnsProviderId_fk" FOREIGN KEY ("dnsProviderId") REFERENCES "public"."dns_provider"("dnsProviderId") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
ALTER TABLE "webServerSettings" ADD COLUMN IF NOT EXISTS "traefikClusterConfig" jsonb DEFAULT '{"enabled":false,"mode":"replicated","replicas":1,"publishMode":"ingress","placementConstraints":[],"acmeEmail":null,"acmeStaging":false,"acmeDnsProviderId":null}'::jsonb;--> statement-breakpoint
ALTER TABLE "webServerSettings" ADD COLUMN IF NOT EXISTS "traefikHttpProviderToken" text;--> statement-breakpoint
ALTER TABLE "webServerSettings" ADD COLUMN IF NOT EXISTS "traefikAcmeAccountKey" text;--> statement-breakpoint
ALTER TABLE "application" ADD COLUMN IF NOT EXISTS "autoscaleConfig" json;
