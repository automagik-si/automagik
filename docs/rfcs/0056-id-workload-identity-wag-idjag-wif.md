RFC 0056: Explicit Amendment to RFC 0032: Workload Identity, OAuth WAG, ID-JAG &
RS256 Cloud WIF Federation
================================================================================

| Field | Value |
|---|---|
| Status | Accepted (owner directive, 2026-12-11) |
| Milestone | none (independent Worker deployment) |
| Lanes | none: `apps/id/` deploys on its own and no release carries it |
| Created | 2026-12-11 |

## Summary

This amendment replaces [RFC 0032](0032-automagik-id.md)'s planned workload identity extension.
Automagik ID will exchange signed OAuth Workload Authorization Grants (WAG) and Identity
Assertion JWT Authorization Grants (ID-JAG) for short-lived, audience-bound tokens. An
explicitly authorized workload can also obtain an RS256 assertion for cloud workload identity
federation (WIF). Product authorization and the existing human sign-in contract stay in
RFC 0032.

## Motivation

Workloads and delegated applications need an identity they can present without keeping static
service keys or using a person's browser session. The recipient needs to know who issued the
assertion, which tenant and subject it represents, which service it can reach, and when it
expires. A cloud STS can then issue its own temporary credentials under its own trust policy.

## Decided

1. **Plane A issues identity and workload assertions only.** RFC 0032 Decided 2 and 6 still
   apply. Human sign-in is Passkey-first. Optional Google sign-in uses its CASA-free Google
   Cloud project and only the non-sensitive `openid profile email` scopes. High-privilege
   human approvals require a live Passkey ceremony with `amr: ["webauthn"]`.
2. **Plane B owns connections.** A separate-origin Connections Vault can be linked from the
   ID interface through `WORKSPACE_CONNECTIONS_URL`, which the Worker already exposes via
   `/api/id/config` when configured. The vault owns `grant_ref`, third-party OAuth consent
   and callbacks, and encrypted cloud or workspace credentials. Plane A never requests
   `cloud-platform` or Workspace API scopes, handles their consent callbacks, or stores
   third-party cloud refresh tokens, API keys or external integration credentials in ID's D1.
3. **Signing keys and token classes are separate.** Better Auth's D1-managed Ed25519 keys
   continue signing human ID tokens and human JWT access tokens (`alg: "EdDSA"`, `typ: "at+jwt"`
   on access tokens). Better Auth sessions and `@better-auth/oauth-provider` issuance stay as
   they are. The workload exchange signs all three new token classes with dedicated RS256 keys.
4. **Trust is registered and narrow.** Only operator-registered issuers can exchange assertions.
   Product roles, tenant membership and entitlements remain the receiving product's decision.
   The cloud provider's trust policy determines what an exchanged cloud credential can do.
5. **Delivery is accelerated and activation is gated.** The implementation and production
   activation are separate deliveries. This PR records the amendment.

## Design

### Signing keys and discovery

- `WORKLOAD_SIGNING_KEY` is a Worker secret containing one active RSA private JWK with
  `kty: "RSA"`, a modulus of at least 2048 bits, `alg: "RS256"`, `use: "sig"` and a unique
  `kid` beginning with `wif-`. Validate and import the key before enabling the grant.
- `WORKLOAD_VERIFY_KEYS` is an optional Worker variable or secret containing a public-only
  JWKS of rotation keys. Reject the entire optional JWKS if any entry is malformed or
  contains `d`, `p`, `q`, `dp`, `dq`, `qi` or `oth`. A rejected set contributes no keys.
  Each key meets the active key's public constraints and has a distinct `kid`. Prepublish
  the replacement public key, wait for verifier caches, then switch the active secret while
  retaining the old public key. Deduplicate identical public keys by `kid` and reject a
  grace set that conflicts with the active key. Retire the old key after old tokens expire
  and caches converge.
- With a valid active key, `GET /api/auth/jwks` adds the active and grace RSA public keys to
  Better Auth's active and grace EdDSA public keys. Project RSA keys onto exactly `kty`, `n`,
  `e`, `kid`, `alg: "RS256"` and `use: "sig"`. The active private JWK is used only to sign
  and derive its public key. An entry that fails public-key validation is never published.
- The existing discovery routes are:
  - `GET /.well-known/openid-configuration`
  - `GET /api/auth/.well-known/openid-configuration`
  - `GET /.well-known/oauth-authorization-server/api/auth`

  With a valid active key, advertise `RS256` alongside `EdDSA` in the signing algorithm lists
  for issued JWTs, including `id_token_signing_alg_values_supported` for OIDC WIF discovery.
  Add `urn:ietf:params:oauth:grant-type:jwt-bearer` to `grant_types_supported` on all three
  routes. Keep the issuer, `jwks_uri`, existing grants, and human claims metadata. The
  advertised RSA key is for workload and WIF verification. Human ID tokens remain EdDSA.
- If `WORKLOAD_SIGNING_KEY` is absent or malformed, the JWT bearer grant returns HTTP 400
  `unsupported_grant_type`. JWKS and discovery responses stay byte-identical to their
  pre-amendment responses, including when grace keys are configured.

## Contracts introduced

### Token endpoint

`apps/id/src/index.ts` intercepts `POST /api/auth/oauth2/token` only for the
`application/x-www-form-urlencoded` media type and the exact decoded
`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`. Other grant types continue through
Better Auth with their original requests, including authorization code, refresh token and
the existing device-code grant. The exchange uses the RFC 7523 authorization grant with
Automagik ID's WAG and ID-JAG profiles. The linked drafts describe the underlying grant
formats. This endpoint uses the audience, claims and response rules below.

- Bound the raw form to 16 KiB and the decoded `assertion` to 8192 bytes. Enforce the raw
  limit as bytes are read, including when `Content-Length` is missing. An oversized exchange
  body returns 413. Malformed forms, duplicate grant parameters and missing required fields
  return 400 `invalid_request`. If the bounded read cannot identify an exchange grant,
  let Better Auth handle the original request. That path cannot issue a JWT bearer grant.
- `assertion` is a compact JWS signed by an enabled issuer in `workload_issuer`. Resolve
  the exact issuer and verify with its registered public `kid` and matching algorithm
  (`EdDSA` with Ed25519 or `RS256` with RSA of at least 2048 bits). Reject `alg: none`,
  `HS*` and unconfigured keys. The assertion cannot supply a key or a key URL.
- `resource` is required and occurs once. It must match the output class's allowlist verbatim
  under the rules below. If the assertion includes `resource`, it must be a string identical
  to the decoded form value byte for byte. No audience normalization or wildcard matching.
- `scope` is optional and space-separated. Every requested scope must be in
  `allowedScopesJson`. `offline_access` always returns HTTP 400 `invalid_scope`. Omitted
  scope grants no scopes. Tokens have no refresh grant.

### Incoming assertions

Apply these rules to both protected header types before consuming a replay receipt:

| Field | Rule |
|---|---|
| `typ` | Exactly `oauth-wag+jwt` or `oauth-id-jag+jwt`. |
| `iss` | Exact value of the enabled `workload_issuer.issuer` row. |
| `aud` | A single string equal to `${origin}/api/auth/oauth2/token`. Arrays are refused. |
| `tenant_id` | Required. Match `^[a-z0-9][a-z0-9_-]{0,63}$` and `allowedTenantsJson`. |
| `jti` | Required. Match `^[A-Za-z0-9_-]{16,128}$`. Consume once per issuer across both types. |
| `iat`, `exp` | Required integer Unix seconds. `exp > iat` and `exp - iat <= 300`. |
| Clock skew | Require `iat <= now + 30`, `exp > now - 30`. Optional integer `nbf <= now + 30`. |

Here and in emitted claims, `origin` is the origin of the configured `BETTER_AUTH_URL`.
A signed tenant must be explicitly allowlisted for that issuer. An invalid signature, claim,
issuer, or class authorization returns HTTP 400 `invalid_grant`.

- **WAG (`oauth-wag+jwt`).** Requires `allowWag = 1`. The incoming `sub` is a workload name
  matching `^[a-z0-9][a-z0-9._-]{0,63}$`. Emit
  `workload:${tenant_id}:${workload_name}`, with the tenant and workload segments validated
  independently. The signed `token_class` is optional and defaults to `wag`. Class `wif`
  additionally requires `allowWifRs256 = 1`.
- **ID-JAG / Cross-App Access (`oauth-id-jag+jwt`).** Requires `allowIdJag = 1`. The signed
  `sub` must match an existing, non-deleted `"user"("id")` row in D1 before signing. A
  missing row returns HTTP 400 `invalid_grant`. The required `act` object has a `sub`
  string matching `^[a-z0-9][a-z0-9._:/-]{0,127}$`, identifying the acting application or
  agent. Optional signed `client_id` and `azp`, when present, each name an allowlisted
  client from the reviewed OAuth clients, backed by an enabled `oauthClient.clientId` in D1.
  The output class is `id_jag`. An ID-JAG assertion requesting `wif` is refused.

For `wag` and `id_jag`, `resource` must be an HTTPS API resource URI under RFC 8707,
present in `allowedResourcesJson` and absent from `allowedWifAudiencesJson`. For `wif`,
`resource` must be an external cloud WIF STS audience present in `allowedWifAudiencesJson`
and absent from `allowedResourcesJson`. WIF audiences must also be outside the
`id.automagik.si` origin and distinct from every `managedResources` identifier. Examples are
`sts.amazonaws.com` for AWS IAM OIDC / STS, `api://AzureADTokenExchange` for Azure Entra WIF,
a Google Cloud WIF audience under `https://iam.googleapis.com/`, and an exact audience
registered with a standard OIDC STS. Each federation policy binds issuer, audience and
canonical workload subject. Where a provider cannot also check the source issuer claim,
the operator must assign a single source issuer to each federated subject and audience.
[Provider references](#links) describe the recipient-side trust settings.

### Response and emitted JWT

HTTP 200 returns JSON with `access_token`, `token_type: "Bearer"`, `expires_in`,
`issued_token_type` and `scope` only when scope was granted. Set `issued_token_type` to
`urn:ietf:params:oauth:token-type:access_token` for WAG and ID-JAG, and
`urn:ietf:params:oauth:token-type:jwt` for the WIF assertion the caller takes to its STS.
Set `Cache-Control: no-store` and `Pragma: no-cache`. The response never includes
`refresh_token`.

At issuance set `iat = nbf = now` in whole Unix seconds and
`expires_in = min(300, assertion.exp - now, configured TTL in seconds)`. The TTL cap
defaults to 300 seconds. Set `exp = iat + expires_in`. If the remaining lifetime is zero
or negative, return HTTP 400 `invalid_grant`. Clock skew never extends token life.

The protected header always has `alg: "RS256"` and the active `wif-`-prefixed `kid`.
`typ` is `oauth-wag+jwt` for `wag`, `oauth-id-jag+jwt` for `id_jag`, and `JWT` exclusively
for `wif` to its allowlisted external audience. Claims are built from verified values:

| Claim | Value |
|---|---|
| `iss` | `${origin}/api/auth`, equal to the discovery `issuer`. |
| `sub` | Canonical `workload:${tenant_id}:${workload_name}` for WAG and WIF. |
| `sub` (ID-JAG) | Verified `user.id`. |
| `aud` | Exact form `resource` string. |
| `iat`, `nbf`, `exp` | Issuance and expiry as defined above. |
| `jti` | Fresh random 128-bit value encoded as unpadded base64url. |
| `https://id.automagik.si/tenant_id` | Verified `tenant_id`. |
| `https://id.automagik.si/token_class` | `wag`, `id_jag`, or `wif`. |
| `https://id.automagik.si/workload_issuer` | Exact registered `workload_issuer.issuer`. |
| `https://id.automagik.si/workload_id` | Verified workload name for WAG and WIF only. |
| `act` | ID-JAG only, `{ sub: actorSub }` from the verified assertion. |
| `scope` | Granted scope string when nonempty. |

Tokens never carry `amr`, `auth_time` or `https://id.automagik.si/sign_in_method` and
can never substitute for Passkey step-up. A human `at+jwt` verifier enforcing
`algorithms: ["EdDSA"]` and `typ: "at+jwt"` rejects these tokens at verification even
if it misses a claim check. Workload recipients validate signature, token type and class,
issuer, audience, expiry and tenant before applying their own subject and actor policies.
Policy also binds the registered source issuer to the subject and tenant it may represent.

### D1 registry and replay receipts

Add `apps/id/migrations/0011_workload_identity.sql` after
`0010_google_enterprise_domain.sql`. Existing `user`, `session`, `enterprise_domain` and
`admission_ticket` behavior stays in place. The new registry is independent of the
admission-ticket issuer, keys and replay store. The CLI and Worker enforce the registry
bounds when writing or reading issuer records.

```sql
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
```

- `issuer` is an HTTPS issuer URL of at most 256 characters with no credentials, query or
  fragment. Store and compare the exact string.
- `jwksJson` holds 1 to 8 public-only Ed25519/EdDSA or RSA/RS256 (2048-bit minimum) keys with
  distinct key IDs. A private field invalidates the row. Keys are taken from D1 exclusively.
- `allowedTenantsJson` is a nonempty JSON array of up to 64 validated tenant IDs, with no
  wildcards. `allowedResourcesJson` is a JSON array of up to 64 RFC 8707 API resources for
  WAG and ID-JAG only. `allowedWifAudiencesJson` is a JSON array of up to 32 external cloud
  WIF STS audiences only and is empty by default. The lists must be strictly disjoint.
  The CLI rejects overlapping lists at registration, and the Worker fails closed when it
  reads a row with any overlap.
  `allowedScopesJson` is a JSON array of allowed scopes and never contains `offline_access`.
- `expiresAt` is `assertion.exp + 30` in Unix seconds, and `consumedAt` is the current Unix
  second. The Worker inserts the receipt atomically after validation and before signing:

```sql
INSERT INTO workload_jti_replay (issuer, jti, expiresAt, consumedAt)
VALUES (?1, ?2, ?3, ?4)
ON CONFLICT(issuer, jti) DO NOTHING
```

Proceed only if `result.meta.changes === 1`. A duplicate returns HTTP 400 `invalid_grant`.
A write failure prevents signing. A signing failure leaves the receipt consumed, so a retry
needs a new assertion.

Add `cleanupExpiredWorkloadJtis` in `apps/id/src/cleanup.ts` to the existing hourly
`scheduled()` handler. Like the existing sweeps it runs independently of the others. Delete
at most 500 rows per run, ordered by `expiresAt` and then primary key, once
`expiresAt <= now - 300`. Expiry and the five-minute cleanup grace are measured in seconds.

Reuse the Worker's D1 rate-limit pattern with separate counters for this grant across
isolates. Initially allow up to 60 attempts per minute per Cloudflare `cf-connecting-ip`
before issuer lookup and up to 30 cryptographically verified attempts per minute per
registered issuer before replay insertion. Admit at most 400 replay writes per UTC hour
across issuers, below the scheduled sweep capacity. Counter updates must be atomic. Reject
over-limit requests with HTTP 429 and fail closed on counter storage errors.
The 400 writes/hour global cap fits the initial hourly 500-row sweep for Delivery 1/2
bootstrap, and scaling above ~30 active workloads increases the Worker cron sweep cadence
alongside the quota.

## Threat model

| Threat | Control |
|---|---|
| Stolen assertion or concurrent replay | One atomic receipt per issuer and `jti` before signing. |
| Tenant spoofing and collisions | Signed tenant, issuer allowlist and canonical workload ID. |
| Algorithm confusion | Type and algorithm checks on input. Separate EdDSA and RS256 on output. |
| WIF audience confusion | `JWT` only for WIF, with exact external audiences and class checks. |
| Passkey step-up bypass | No human authentication claims. Approvals require a Passkey ceremony. |
| Private keys in JWKS | Publish only validated public fields. Reject private grace key sets. |
| Replay-table exhaustion | 300-second assertion lifetime, skew, quotas and 500-row sweeps. |
| CASA scope contamination | Plane A only handles identity. Plane B owns integration consent. |

A stolen bearer assertion can win the first exchange. The resulting audience-bound token can
be used until expiry. Disabling an issuer prevents new exchanges. A provider can separately
revoke its trust or credentials according to its own policy. Issuer operators attest to the
tenant and, for ID-JAG, the delegation for the named user and actor. Recipients must enforce
current tenant membership and resource authorization before granting access. Keeping all
assertions, tokens and private key material out of logs is part of the Worker contract.

## Deliveries

1. **Accelerated production delivery (`apps/id/`).** After independent security review,
   add `migrations/0011_workload_identity.sql`, `src/workload-identity.ts`, token endpoint,
   JWKS and discovery wiring in `src/index.ts`, and the sweep in `src/cleanup.ts`. Add
   `scripts/workload-issuer.ts` for operator registration and `DEPLOY.md` instructions for
   staged key rotation and D1 rollout. The lane is none (independent Worker deployment).
   - **Check.** The full Miniflare suite includes `test/workload-identity.test.ts` for
     both grants and WIF, unchanged human grants, disabled byte parity, public-only keys,
     rotation, class and tenant rejection, expiry, concurrent replay and bounded cleanup.
     Targeted security mutations in `apps/id/scripts/mutations.mjs` must fail their tests.
   - **Rollback.** Unset `WORKLOAD_SIGNING_KEY` for immediate fail-closed disablement with
     no impact on human Passkey, Google or OAuth flows, then revert the Worker version.
     Leave the unused `0011` tables in place. Issued assertions and provider credentials
     follow their own expiry and verifier caches.
2. **Live production activation (owner stop-gate).** The lane is none (independent Worker
   deployment). Once the owner approves, the operator generates the RS256 keypair offline
   or with the operator CLI. Apply remote D1 migration `0011`, set `WORKLOAD_SIGNING_KEY`
   as a Worker secret and register the first trusted workload issuer.
   - **Check.** Verify live HTTPS discovery, JWKS and WIF from an approved test principal.
     Match the discovery issuer and public key to the issued JWT, verify successful exchange
     with the selected STS and confirm refusal for the wrong audience. Recheck human sign-in.
   - **Rollback.** Disable the issuer, remove the signing secret and revert the Worker as
     needed. Remove the provider trust if active cloud credentials need separate containment.

## Open questions

- Which issuer and cloud audience should be used for the owner-approved activation?
  Start with one low-privilege workload, one tenant and one provider-scoped audience.
  Record the federation smoke result before enabling additional audiences.

## Links

- [RFC 0032: Automagik ID](0032-automagik-id.md)
- [ID deployment runbook](../../apps/id/DEPLOY.md)
- [OAuth Workload Authorization Grant draft][wag]
- [Identity Assertion JWT Authorization Grant draft][id-jag]
- [RFC 7523: JWT bearer grants](https://www.rfc-editor.org/rfc/rfc7523.html)
- [RFC 8707: Resource indicators](https://www.rfc-editor.org/rfc/rfc8707.html)
- [RFC 8693: Token type identifiers](https://www.rfc-editor.org/rfc/rfc8693.html#section-3)
- [RFC 8725: JWT best current practices](https://www.rfc-editor.org/rfc/rfc8725.html)
- [OpenID Connect Discovery 1.0][oidc-discovery]
- [AWS IAM OIDC provider][aws-iam] and [AWS STS web identity exchange][aws-sts]
- [Google Cloud WIF with OIDC][google-wif]
- [Azure Entra WIF with an external identity provider][entra-wif]

[wag]: https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/
[id-jag]: https://datatracker.ietf.org/doc/draft-ietf-oauth-identity-assertion-authz-grant/
[oidc-discovery]: https://openid.net/specs/openid-connect-discovery-1_0.html
[aws-iam]: https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_create_oidc.html
[aws-sts]: https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRoleWithWebIdentity.html
[google-wif]:
  https://cloud.google.com/iam/docs/workload-identity-federation-with-other-providers
[entra-wif]: https://learn.microsoft.com/entra/workload-id/workload-identity-federation-create-trust
