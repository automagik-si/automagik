CREATE TABLE "workload_issuer" (
  "id" text NOT NULL PRIMARY KEY,
  "issuer" text NOT NULL UNIQUE,
  "jwksJson" text NOT NULL,
  "allowedTenantsJson" text NOT NULL,
  "allowedResourcesJson" text NOT NULL,
  "allowedWifAudiencesJson" text NOT NULL DEFAULT '[]',
  "allowedScopesJson" text NOT NULL DEFAULT '[]',
  "allowWag" integer NOT NULL DEFAULT 1 CHECK ("allowWag" IN (0, 1)),
  "allowIdJag" integer NOT NULL DEFAULT 0 CHECK ("allowIdJag" IN (0, 1)),
  "allowWifRs256" integer NOT NULL DEFAULT 0 CHECK ("allowWifRs256" IN (0, 1)),
  "enabled" integer NOT NULL DEFAULT 1 CHECK ("enabled" IN (0, 1)),
  "createdAt" integer NOT NULL,
  "updatedAt" integer NOT NULL
);

CREATE TABLE "workload_jti_replay" (
  "issuer" text NOT NULL,
  "jti" text NOT NULL,
  "expiresAt" integer NOT NULL,
  "consumedAt" integer NOT NULL,
  PRIMARY KEY ("issuer", "jti")
);
CREATE INDEX "workload_jti_replay_expiry" ON "workload_jti_replay" ("expiresAt");

CREATE TABLE "workload_rate_limit" (
  "bucketKey" text NOT NULL PRIMARY KEY,
  "count" integer NOT NULL,
  "expiresAt" integer NOT NULL
);
CREATE INDEX "workload_rate_limit_expiry" ON "workload_rate_limit" ("expiresAt");
