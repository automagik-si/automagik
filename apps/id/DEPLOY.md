# Owner-run first deployment

Only the owner runs the first deployment. Complete the restore drill and verify
alert delivery before admitting real accounts.

## The public name and the passkey site name

The service's public name is `id.automagik.si` (RFC 0032, Decided 4). It is the
issuer every product stores with a person's subject as `(iss, sub)`, so the first
deployment goes straight to that name: there is no trial name and no later move.

Every Automagik and Arca sign-in uses one passkey site name (WebAuthn's
relying-party ID): `automagik.si`. The service reads it from the `PASSKEY_RP_ID`
setting and refuses to start, answering every request with a plain error, when
its own host (`BETTER_AUTH_URL`) is not `automagik.si` or a subdomain of it. A
browser only lets a site use a passkey site name that is its own host or a parent
of it, so a workers.dev address can never carry the `automagik.si` name. The
Worker has no workers.dev address (`workers_dev = false`); its only address is
`id.automagik.si`, attached by the deploy itself as a Custom Domain.

## Owner steps in Cloudflare

These are the owner's steps, done in the Cloudflare dashboard. Nobody else makes
the token; the deploy reads it only from the secret store.

1. **Workers Paid.** Enable Workers Paid on the deployment account for D1's
   30-day Time Travel window. Record the plan in the private deployment record.
   [D1 Time Travel retention](https://developers.cloudflare.com/d1/reference/time-travel/).
2. **The name is free.** `id.automagik.si` must have no DNS record in the
   `automagik.si` zone. The deploy creates the record and its certificate.
3. **The deploy token.** In the Cloudflare dashboard, open **My Profile → API
   Tokens → Create Token → Create Custom Token**. Add the six permissions below.
   In Account Resources, include only the deployment account. In Zone Resources,
   include only the `automagik.si` zone. Save the token directly in the operator's
   secret store.

   | Scope | Permission | Access | Purpose |
   |---|---|---|---|
   | Account | Workers Scripts | Edit | Upload Worker and assets, set secrets |
   | Account | D1 | Edit | Create the database, apply migrations and seed clients |
   | Account | Account Settings | Read | Resolve account metadata |
   | Zone `automagik.si` | Zone | Read | Find the zone that holds the name |
   | Zone `automagik.si` | Workers Routes | Edit | Read the zone's Worker routes; attach the name |
   | Zone `automagik.si` | DNS | Edit | The Custom Domain creates the name's DNS record |

   What the deploy calls, read from Wrangler 4.50.0's own source: for each route it
   looks the zone up by name (`GET /zones?name=…`, so it needs Zone Read on
   `automagik.si`; without it the deploy stops with "Could not find zone"), lists
   that zone's Worker routes (`GET /zones/<zone>/workers/routes`, Workers Routes),
   then attaches the Custom Domain through the Worker's account endpoint
   (`PUT …/workers/scripts/automagik-id/domains/records`), which creates the DNS
   record and certificate. If the deploy fails with an authentication error at
   the Custom Domain step, verify the six permissions and both resource scopes
   in the dashboard. [Cloudflare API token setup](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/).

Supply the account through `CLOUDFLARE_ACCOUNT_ID` and the token through
`CLOUDFLARE_API_TOKEN` from that secret store. Do not put either in shell history or a tracked
file. Do not print environment variables or run commands with shell tracing. No
account, zone or database identifier belongs in a tracked file, and no account or
zone identifier in any file: Wrangler finds the zone from the name.

## Local configuration

From `apps/id/`, install and check locally:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check
bun run test
```

### Create D1 and record its location

Before creating the database, the owner chooses a supported primary location
hint based on where most writes will come from. For example, `enam` is Eastern
North America and `weur` is Western Europe. The hint guides placement for write
latency. A data residency requirement needs a jurisdiction chosen at creation,
which takes precedence over the hint. Record the decision privately. [D1 data location](https://developers.cloudflare.com/d1/configuration/data-location/).

| Deployment decision | Owner's private record |
|---|---|
| Primary D1 location hint | Selected hint, date, expected write geography and reason |
| Data residency, if required | Chosen jurisdiction and reason |

Create `automagik-id` in the dashboard under **D1 SQL Database → Create database**
and select the recorded **Location**, or run the pinned Wrangler command below.
Set `ID_D1_LOCATION_HINT` to the recorded hint first. If the owner recorded a
jurisdiction requirement, choose **Specify jurisdiction** in the dashboard or
use `--jurisdiction` with the recorded value in the CLI.

```sh
bun x --no-install wrangler d1 create automagik-id --location "${ID_D1_LOCATION_HINT:?Set the recorded D1 location hint}"
```

Save the database UUID in the operator's secret store alongside the account and
token. Load it from there into `ID_DATABASE_ID` and set `ID_WORKER_ORIGIN` to
`https://id.automagik.si`. Then generate the local config.

```sh
bun scripts/configure.ts
```

This writes ignored, owner-only `wrangler.local.toml` from the tracked template
and the environment, with a `DB` D1 binding, `BETTER_AUTH_URL`,
`PASSKEY_RP_ID = "automagik.si"` and one Custom Domain route,
`{ pattern = "id.automagik.si", custom_domain = true }`, for the origin's host. It
refuses an origin that is not a bare HTTPS origin (no path, query or port) on
`automagik.si` or a subdomain of it, a workers.dev origin included, and then
writes nothing. No account, database or zone ID is tracked. Omit `WHATSAPP_RECEIVING_NUMBER` and `OMNI_INBOUND_TOKEN` to keep the inbound
WhatsApp flow off. The receiving number is private runtime configuration; do not
put its value into a tracked file. This service has no outbound OTP endpoint.

## Secrets, migration and client seed

Generate a high-entropy `BETTER_AUTH_SECRET` in the operator's secret store
(at least 32 random bytes) and keep the original there for recovery. Pipe the
stored value into Wrangler's standard input using the store's CLI. The command
below reads the secret from that pipe. Avoid command substitution, shell
history, and plaintext files.

```sh
bun x --no-install wrangler secret put BETTER_AUTH_SECRET --config wrangler.local.toml
```

If Wrangler asks to create the named Worker before its first upload, accept only
the intended `automagik-id` Worker. Keep this secret stable between planned
rotations. For the later authorized WhatsApp
rollout, provision the same existing shared secret into the Worker with
`bun x --no-install wrangler secret put OMNI_INBOUND_TOKEN --config wrangler.local.toml`
and into Omni's private environment through its operator workflow. Pipe the
secret store's value directly; do not print or pass it as an argument. The token
must have at least 32 characters. Configure the receiving number through
`WHATSAPP_RECEIVING_NUMBER`, then rerun `bun scripts/configure.ts`. Remove the
retired outbound OTP configuration and any obsolete outbound credential.

The Omni automation forwards inbound messages to `/api/omni/inbound` with a
Bearer token, `X-Omni-Event-Id`, and the original event envelope. The envelope
contains `payload.content.text`, `payload.from`, `payload.externalId` and a numeric
millisecond `timestamp`. Forward only messages received from other people.
When the Worker returns a `reply`, Omni may send that reply to that sender;
204 means send nothing. The service never initiates a message. The Omni operator
must prevent answer-mode duplication for matched automation messages. Neither
the automation's private values nor its operator notes belong in public source.

The Cloud confidential-client secret belongs
in the Cloud backend's secret store; the identity database receives only its hash.

Apply the checked-in migrations before first traffic:

```sh
bun x --no-install wrangler d1 migrations apply DB --remote --config wrangler.local.toml
```

Review `clients.json` before seeding. Run `bun scripts/seed-clients.ts --remote`
with the existing Cloud client secret piped over stdin, or set
`ID_CLIENT_SECRET_FILE_AUTOMAGIK_CLOUD` to its file path. Supply exactly one
source. `--local` seeds local Wrangler D1. Each secret must contain at least 32
characters after trimming. Secret files must be regular files with mode
`0400` or `0600` on POSIX. The script hashes the secrets with SHA-256 base64url,
applies the seed through Wrangler and removes the owner-only temporary SQL file.
It reports only whether Wrangler applied the seed.

Optional environment overrides apply only to reviewed secret-based confidential
web clients in `clients.json` (never public or `private_key_jwt` clients).
Uppercase the client ID and replace each run of non-alphanumeric characters
with an underscore, as in `AUTOMAGIK_CLOUD`.

| Variable | Value |
| --- | --- |
| `ID_CLIENT_REDIRECT_URIS_<KEY>` | Unique HTTPS callbacks separated by commas or newlines, such as `https://app.example.com/v1/oidc/callback,https://admin.example.com/admin/oidc/callback`. Omit userinfo and fragments. |
| `ID_CLIENT_AUTH_METHOD_<KEY>` | `client_secret_basic` or `client_secret_post` for a reviewed secret-based web client. |
| `ID_CLIENT_SECRET_FILE_<KEY>` | Path to the owner-only secret file for a reviewed secret-based web client. |
| `ID_CLIENT_ENABLED_<KEY>` | `true` or `false`. Secret-based web clients require both callbacks and a secret hash before they can be enabled. |

Supplying both callback and secret-file overrides enables a reviewed secret-based
client unless its enabled flag is `false`. The seed replaces settings for
reviewed IDs on each run, so supply the same overrides on reseeds. It keeps
unknown rows for investigation before taking traffic. Only desktop and Cloud
skip consent. All entries receive `requirePKCE: true` and the supported grant
and scope lists.

## Optional Google Workspace sign-in

Provision the Google client and enable production settings only after the owner
approves the rollout. In Google Cloud, create an OAuth client of type **Web
application**. Set the authorized redirect URI to
`https://id.automagik.si/api/auth/callback/google`. Configure only the
non-sensitive identity scopes `openid profile email` on the consent screen.
Workspace API scopes and tokens belong to the app that connects Workspace, outside ID.

Apply `0010_google_enterprise_domain.sql` with the other D1 migrations before
deploying the Worker. Set `GOOGLE_CLIENT_ID` in the operator's environment and
rerun `bun scripts/configure.ts` to write the Worker variable. Provision
`GOOGLE_CLIENT_SECRET` from the secret store through Wrangler's stdin.

```sh
bun x --no-install wrangler secret put GOOGLE_CLIENT_SECRET --config wrangler.local.toml
```

Both values must be nonempty for the Google routes and controls to appear.
Optionally pass `WORKSPACE_CONNECTIONS_URL` to the config script with an HTTPS URL
such as `https://workit.automagik.si`. This enables the account page's link for
connecting Workspace apps. ID never persists Google access, refresh or ID tokens,
and keeps only synthetic email placeholders.

Run the owner CLI from `apps/id` with the generated `wrangler.local.toml`.
Use `--local` for Wrangler's local database. Use `--remote` only with the
approved Cloudflare account and database. The domain below is an example.

```sh
bun scripts/enterprise-domain.ts --local add northwind.example
bun scripts/enterprise-domain.ts --local list
bun scripts/enterprise-domain.ts --local disable northwind.example
```

`add` enables or re-enables a lowercase, non-consumer DNS domain. `disable` stops
new automatic admissions immediately. Existing linked Google subjects can still
sign in. A fresh signed Google Workspace domain can accompany such a sign-in while
Google verifies the person's membership. Other new users need an invitation.
Keep real domain configuration private and supply it at runtime.

## Per-origin Omni Connect resources

Omni Connect grants `alex-cli` short-lived (300-second) `EdDSA` `at+jwt` access
tokens carrying `omni:connect`, `omni:instances:read`, `omni:messages:send` and
`omni:webhooks:write`, audience-bound to one exact canonical HTTPS Omni origin.
Register each Omni origin at runtime from `apps/id` using `wrangler.local.toml`
(use `--local` for local D1 and `--remote` for the approved deployment):

```sh
bun scripts/omni-resource.ts --local add https://omni.example.com
bun scripts/omni-resource.ts --local list
bun scripts/omni-resource.ts --local disable https://omni.example.com
bun scripts/omni-resource.ts --local unlink https://omni.example.com alex-cli
```

`add` validates a canonical lowercase HTTPS origin with a dotted DNS hostname
(refusing paths, queries, fragments, default `:443`, userinfo, IP literals,
loopback/reserved hosts and collisions with ID or managed resources), upserts
the `op:omni:<origin>` row without modifying any `seed:*` resource, and links
`alex-cli` (pass `--client alex-cli` explicitly if desired). Re-running
`scripts/seed-clients.ts` preserves all `op:omni:*` resources and links.

Omni Connect pairing is supported on the canonical issuer
`https://id.automagik.si/api/auth`: `apps/id` fixes the passkey claim URI at
`https://id.automagik.si/sign_in_method` per RFC 0032, which matches Omni's
`<issuer-origin>/sign_in_method` check only on the canonical issuer.

In `scripts/omni-resource.ts`, `--id-origin <origin>` and shell
`BETTER_AUTH_URL` are hostname-collision checks only — they prevent registering
a staging or preview issuer host under `automagik.si` as an Omni resource, and
do not enable Omni Connect pairing on a non-canonical issuer.
`scripts/configure.ts` maps `ID_WORKER_ORIGIN` (which must be `automagik.si` or
a subdomain of it) to `BETTER_AUTH_URL` inside `wrangler.local.toml`, whereas
`scripts/omni-resource.ts` validates inputs before launching Wrangler by reading
`--id-origin` (or shell `BETTER_AUTH_URL` when `--id-origin` is omitted) while
always reserving `https://id.automagik.si` and managed resources.
Collision-check example only (for a staging subdomain under `automagik.si`):

```sh
# Collision-check example only (staging issuer host under automagik.si):
bun scripts/omni-resource.ts --remote add https://omni.example.com --id-origin https://id-staging.automagik.si
```

### Initial device authorization request for Omni pairing

Omni's one-time passkey-proven pairing flow starts RFC 8628 device authorization
with **one** canonical Omni origin and the exact four `omni:*` scopes:

```sh
curl -X POST https://id.automagik.si/api/auth/device/code \
  -H 'content-type: application/x-www-form-urlencoded' \
  --data-urlencode 'client_id=alex-cli' \
  --data-urlencode 'resource=https://omni.example.com' \
  --data-urlencode 'scope=omni:connect omni:instances:read omni:messages:send omni:webhooks:write'
```

Requests carrying any `omni:*` scope require exactly one distinct registered,
enabled, client-linked Omni resource (multiple distinct origins and explicit
`/oauth2/userinfo` are rejected with `invalid_target`). Omit both `openid`
(which appends `${issuer}/oauth2/userinfo` and turns `aud` into an array instead
of the scalar `aud` Omni's verifier requires) and `offline_access` (which adds a
fifth scope, and refreshed tokens omit passkey proof).

## Omni Cloud MCP for CIMD clients

The client seed (`scripts/seed-clients.ts`) also writes the Omni Cloud MCP
resource, `https://omni.automagik.si/mcp` (row `seed:https://omni.automagik.si/mcp`,
300-second tokens, `omni:attachments:read` and `omni:attachments:write` only).
MCP clients reach it with a Client ID Metadata Document (README.md); no client
is reviewed for it in `clients.json`. Each re-seed restores its name, lifetime and
scopes and enables it again, and keeps every link a CIMD client made; a CIMD
client stored before the resource existed gets its link on its next authorization
request, with no fetch. It does not
collide with the bare-origin Omni Connect resource: `scripts/omni-resource.ts`
manages only `op:omni:*` rows, so `add https://omni.automagik.si` still works.

To stop CIMD clients using it until the next seed, disable the resource; no code
or token is issued for a disabled resource:

```sh
bun x wrangler d1 execute DB --remote --config wrangler.local.toml \
  --command "UPDATE oauthResource SET disabled = 1 WHERE identifier = 'https://omni.automagik.si/mcp'"
```

To stop one CIMD client, set `disabled = 1` on its `oauthClient` row (its
`clientId` is its document URL); it is never re-enabled by a later fetch. The
Worker fetches documents with its runtime's `fetch`, which on Cloudflare reaches
only the public internet; the CIMD host checks are the application's own limit.

## Admission keys for sign-up and recovery

Except for enabled Google Workspace domains, sign-up is invite only (RFC 0032, Decided 9).
Invitations are Automagik Cloud records. ID stores admission ticket claims. It creates an
account only for a request carrying an admission ticket: a compact JWS signed
with Ed25519 (`alg: EdDSA`, a `kid` in its header) that Cloud issues after it
redeems an invitation. The ticket's claims are `iss` (exactly `ADMISSION_ISSUER`),
`aud` (exactly this service's origin, `BETTER_AUTH_URL`), a random `jti` of 16 to
128 base64url characters, `iat` and `exp` with a life of at most 15 minutes
(30 seconds of clock skew allowed). A sign-up ticket has `use: "signup"`, no
`sub`, and an optional `name` display name (at most 64 NFC characters, no
quotes or control/format characters; defaults to `"Automagik user"` when
omitted). A staff recovery ticket has `use: "recover"`, no `name`, and the
subject (`sub`) of an existing Automagik ID account. Both forms share the same
one-time ticket IDs.

Two Worker variables configure it, both public:

- `ADMISSION_KEYS`: a JWKS JSON string of Ed25519 public keys, each with a
  unique `kid`, at most eight. A value that is malformed or holds a private key
  (`d`) refuses every ticket.
- `ADMISSION_ISSUER`: the HTTPS issuer URL the tickets name.

With either missing, ticket-based sign-up and recovery are unavailable. Passkey sign-in,
WhatsApp sign-in of an existing number and OIDC keep working. Put both in the operator's
private environment and rerun `bun scripts/configure.ts`, which validates them,
keeps only the public fields of each key and writes them to `wrangler.local.toml`.
Apply `0003_admission.sql`, `0004_session_sign_in_method.sql`,
`0005_staff_recovery.sql`, `0006_strict_oauth_grants.sql`,
`0007_whatsapp_admission_name.sql` and `0009_device_authorization.sql` before
deploying this Worker. Migration 0003 records reservations and installs the
triggers that spend them with the credential or phone account insert. Migration
0004 supplies the session method checked when an existing user adds a passkey.
Migration 0005 spends each recovery ticket and revokes sessions and refresh tokens
when its passkey is saved. Existing users can
still sign in while deploying. Until the updated Worker is live, the new triggers
can refuse registrations started by the previous Worker, including additional passkeys.

Migration 0003 also rejects a new passkey insert when its credential ID is
already stored. It preserves historical duplicate rows and their recorded owners.
If an existing database has duplicates, resolving their ownership is a separate
account-recovery decision.

D1 keeps each ticket's `jti`, account, purpose, state and ceremony count. Sign-up
reserves the ticket when options are requested. Recovery records it when the new
passkey is saved. After the ticket's 30-second clock-skew allowance ends,
the service refuses it; the orphan cleanup removes the user row an abandoned
ceremony left. To rotate keys, list the new key beside the old one, switch the
signer, then remove the old key once its last tickets have expired.

### Mint an invitation or recovery link

Staff use `scripts/admission.ts` for recovery and for invitations until Cloud
mints its own sign-up tickets. Make the key once, to a file outside any git
checkout (the script refuses a path inside one, and never overwrites).
Set `ID_ADMISSION_KEY_FILE` to the destination path.

```sh
bun scripts/admission.ts keygen "${ID_ADMISSION_KEY_FILE:?Set the private key destination}"
```

The private JWK goes only to that file, mode 0600; move it into the operator's
secret store. The command prints only the public JWKS, the value for
`ADMISSION_KEYS`. To admit one person, mint a ticket with the private key in
`ADMISSION_PRIVATE_KEY` (from the secret store, never typed, echoed or passed as
an argument), `ADMISSION_ISSUER` and `ID_WORKER_ORIGIN` set as for configure:

```sh
bun scripts/admission.ts mint
```

It prints one ticket, good for 15 minutes and one account. Hand the person
`https://<service name>/sign-in#ticket=<ticket>`, or a product's authorization
URL with the same fragment. The ticket travels only in the fragment and the
`X-Automagik-Admission` header. Keep it out of query strings and logs.

For recovery, verify the person's identity out of band before minting. Use the
verified Automagik ID subject of the existing account and run this command in
the same signer environment.

```sh
bun scripts/admission.ts mint --recover '<sub>'
```

Send `https://<service name>/sign-in#recover=<ticket>` directly to the verified
person. The link is valid for 15 minutes and can be redeemed once. Treat the
link and ticket as credentials and keep them out of shared logs or records.
Saving a passkey signs the account out on all devices and ends its refresh
tokens and its device codes, pending or approved, across products. The person can
then sign in with their new passkey.

## Workload identity

RFC 0056 adds WAG, ID-JAG and Cloud WIF through the JWT bearer grant at
`/api/auth/oauth2/token`. Apply `0011_workload_identity.sql` through the normal
D1 migration command before deploying this Worker version. Leave
`WORKLOAD_SIGNING_KEY` unset until the owner approves production activation
after independent security review.

Run the operator CLI from `apps/id` with the generated `wrangler.local.toml`.
Use `--local` to exercise D1 locally and `--remote` for the approved deployment.
Give `add` an operator-owned JSON file with the issuer's exact HTTPS URL, its
public Ed25519/EdDSA or RSA/RS256 JWKS and the allowlists. For example, the
following shell command assembles a definition from an issuer's public JWKS
file. Its keys need unique `kid` and explicit `alg` values.

```sh
jq -n --slurpfile jwks issuer-public-jwks.json '{
  issuer: "https://issuer.example.test/workloads",
  jwks: $jwks[0],
  allowedTenants: ["example"],
  allowedResources: ["https://api.example.test/v1"],
  allowedWifAudiences: ["sts.amazonaws.com"],
  allowedScopes: ["api:read"],
  allowWag: true,
  allowIdJag: false,
  allowWifRs256: true
}' > issuer.json
bun scripts/workload-issuer.ts --local add issuer.json
bun scripts/workload-issuer.ts --local list
bun scripts/workload-issuer.ts --local disable https://issuer.example.test/workloads
bun scripts/workload-issuer.ts --local enable https://issuer.example.test/workloads
```

API resources are exact HTTPS resource URIs for WAG and ID-JAG. Cloud WIF
audiences are exact external identifiers in their own allowlist. The two
lists must be disjoint, and WIF excludes the ID origin and managed product
resources. Keep the sets narrow. WIF also requires WAG authorization.
`allowedScopes` excludes `offline_access`. Re-running `add` updates the issuer
policy and keys while preserving its enabled status. The Worker caps token
lifetime at 300 seconds and at the remaining assertion lifetime. The optional
`WORKLOAD_TOKEN_TTL_SECONDS` variable can lower the 300-second cap.

After activation is approved, generate a signing key in an owner-only
directory outside the checkout. The command creates a new file with mode
`0600` and writes a public JWK to stdout.

```sh
bun scripts/workload-issuer.ts keygen --out "$WORKLOAD_KEY_FILE" > workload-public.jwk
bun x --no-install wrangler secret put WORKLOAD_SIGNING_KEY --config wrangler.local.toml < "$WORKLOAD_KEY_FILE"
```

Transfer the private JWK through the Worker secret prompt or stdin. Register
the issuer and confirm the discovery issuer, RS256, JWT bearer grant and
public key. Use an approved low-privilege principal to check the selected STS
accepts its exact audience and rejects a wrong one. Bind provider trust to the
issuer, audience and canonical workload subject. If the provider cannot check
the source issuer claim, assign a single source issuer to each federated
subject and audience. Verify human sign-in before broadening access.

To rotate without interrupting verification, generate a replacement with a
fresh `wif-` key ID. Publish its public key in `WORKLOAD_VERIFY_KEYS` as
`{"keys":[...]}` while the old key still signs. Confirm JWKS contains both keys
and wait for verifier caches to refresh. Before switching the active secret,
include both public keys in the grace set. Set `WORKLOAD_SIGNING_KEY` to the new
private JWK, confirm a new token verifies, and keep the old public key until
all issued tokens have expired and verifier caches have caught up.

For immediate rollback, remove `WORKLOAD_SIGNING_KEY` from the Worker, then
revert the Worker version if needed. Discovery and JWKS lose the workload
additions and new JWT bearer exchanges fail closed. Leave migration `0011`
applied. Disable individual issuers to stop their exchanges. Issued tokens and
provider credentials follow their own expiry and verifier caches. Provider
trust can be revoked at the STS. Keep assertions, tokens and private keys out
of logs and shared records.

## Language

Apply `0013_user_locale.sql` with the normal D1 migration command **before** deploying the
Worker version that reads it. It adds two nullable columns to `user`: `locale`, the
person's choice, and `detectedLocale`, the language their browser asked for at the last
sign-in. Existing accounts start with both empty. The earlier Worker ignores the
columns, so the migration can go first and can stay applied after a rollback. The other
order is an outage: Better Auth reads both columns with every account, so the new Worker
without them answers 500 to every sign-in.

## Scheduled cleanup

`wrangler.toml` carries one cron trigger (`17 * * * *`, hourly) that the deploy
uploads with the Worker. Each run removes up to 100 users created more than
24 hours ago that have no passkey, phone number, Google link, OAuth client or live
session: accounts left by a passkey ceremony that was never finished. Their
sessions, accounts and registration challenges go in the same D1 transaction. A
larger backlog clears over later runs. The same run removes up to 500 device
authorization codes past their ten-minute expiry, whatever their state, and up to
500 expired Google challenges. Independent workload sweeps remove up to 500 replay
receipts after a five-minute grace period and up to 500 expired quota buckets.
The trigger needs no extra secret or permission. To pause it,
remove the `[triggers]` table in a reviewed change and
redeploy; the Worker's cron settings in the dashboard show the next run.

## Upload and check

Run the upload yourself, from an interactive terminal. Wrangler asks before it
replaces a DNS record or another Worker's Custom Domain on the name only when it
runs in a terminal; without one it replaces them silently. Answer no to either
question: the name should have been free (step 2).

```sh
bun x --no-install wrangler deploy --config wrangler.local.toml
```

The checked-in pages follow PAGES-CONTRACT.md and ship with this Worker. Wrangler
lists `id.automagik.si (custom domain)` among the Worker's triggers. Then open
`https://id.automagik.si/.well-known/openid-configuration` and check its `issuer`
is exactly `https://id.automagik.si/api/auth` (Better Auth's base URL with its
`/api/auth` path; ID tokens carry the same `iss`). That string is what products
store; it does not change later.

Test a real passkey, desktop loopback sign-in with S256 and Cloud confidential
sign-in on `https://id.automagik.si`. Confirm D1 migrations and seed records, secure cookies, correct
issuer/audience/nonce checks in each client, and WhatsApp-disabled behavior. Apply every migration, including
`0002_whatsapp.sql`, `0003_admission.sql`, `0004_session_sign_in_method.sql`,
`0005_staff_recovery.sql`, `0006_strict_oauth_grants.sql`,
`0007_whatsapp_admission_name.sql`, `0008_user_avatar.sql`,
`0009_device_authorization.sql`, `0010_google_enterprise_domain.sql`,
`0011_workload_identity.sql`, `0012_google_linked_domain.sql` and
`0013_user_locale.sql` before enabling the new configuration.
Sessions issued before `0004` carry no sign-in method, so they can never add or delete a passkey;
a new passkey sign-in can. Existing phone-account
fields remain intact; the service does not migrate or link identities automatically. Never
share operational identifiers or current deployment details in public evidence.
Use only owner-controlled test accounts until the logs, both alerts and the
restore drill below have been checked.

To roll back, remove the Custom Domain (which removes its DNS record) or the
Worker through the operator's deployment workflow. Preserve the database and auth secret
until issued sessions have been deliberately retired. Do not drop D1 as a routine
rollback. A later deploy from the same `wrangler.local.toml` attaches the name
again. This delivery does not change a product's identity settings.

## Workers Logs and alerts

`wrangler.toml` enables Workers Logs and disables automatic invocation logs,
traces and Logpush. `configure.ts` copies those settings verbatim. With
invocation logging enabled, Cloudflare records the fetch method and URL,
response status and other invocation metadata. The documented fetch event has
header metadata and no request body. Cloudflare's Tail API redacts common
credential headers by name, including cookies and authorization, but its URL
and header redaction are heuristic. OAuth query strings can carry signed state
and token hints, and custom headers can carry sign-up and recovery tickets.
Keep invocation logs, traces, live tail, Tail Workers and log exports off during real sign-ins.
Better Auth's logger stays disabled. The Worker emits only a cleanup count or a
fixed cleanup failure. Unexpected fetch errors return a generic 500 with
security headers and `Cache-Control: no-store` without writing to the console.
Keep request bodies, URLs, tokens, cookies and secrets out of
application logs. [Workers Logs defaults](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) ·
[Cloudflare Tail event fields and redaction](https://developers.cloudflare.com/workers/runtime-apis/handlers/tail/).

In the dashboard, verify the Worker's Observability settings after deploy.
Leave Workers Issues off as it can collect request details independently of
Workers Logs. Use only dummy request values for a logging check. Check stored
events after a test sign-in and a cleanup run for unexpected request fields or
raw errors before issuing tickets for real accounts. [Workers Issues](https://developers.cloudflare.com/workers/observability/issues/investigate/).

In **Observability → Alerts → Monitors**, create two Threshold monitors in
Cloudflare Notifications and send them to the owner's on-call destination. Use
the HTTP Requests dataset (`events.httpRequests`) for the `automagik.si` zone.
Filter to `id.automagik.si` (the Worker's only hostname) and visitor-facing
responses. This counts the status the client received even when the Worker
returned a 500 normally. Workers execution errors measure runtime failures and
miss ordinary HTTP 5xx and 429 responses. Zone-wide traffic alerts can include
other products. [Cloudflare Monitors](https://developers.cloudflare.com/notifications/monitors/) ·
[Workers metrics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/).

Use a five-minute evaluation window and **Manual** time bounds with the queries
below. Use a one-minute execution interval if supported, or the fastest
supported default. Start with a one-hour repeat interval. Counts and rates may
be estimates because HTTP traffic analytics can be sampled. In the dashboard
only, replace `<zone ID>` with the zone identifier.

**Automagik ID HTTP 5xx rate.** Set the comparison to **greater than or equal to
5**. Require at least three 5xx responses in the window so one failure at low
traffic does not page. Five percent is high enough to distinguish sporadic
errors while surfacing a bad deploy or a D1 outage.

```sql
SELECT IF(countIf(edgeResponseStatus BETWEEN 500 AND 599) >= 3,
          100 * AVG(IF(edgeResponseStatus BETWEEN 500 AND 599, 1, 0)), 0) AS value
FROM events.httpRequests
WHERE zoneTag = '<zone ID>'
  AND timestamp >= NOW() - INTERVAL '5' MINUTE
  AND clientRequestHttpHost = 'id.automagik.si'
  AND requestSource = 'eyeball'
```

**Automagik ID HTTP 429 spike.** Set the comparison to **greater than or equal
to 20**. A few rate-limit refusals are expected. Twenty in five minutes can
indicate a client retry loop, abuse, or rate limits affecting legitimate
sign-ins. Check the zone's security analytics to distinguish edge blocks from
the Worker's limiter before changing either.

```sql
SELECT COUNT(*) AS value
FROM events.httpRequests
WHERE zoneTag = '<zone ID>'
  AND timestamp >= NOW() - INTERVAL '5' MINUTE
  AND clientRequestHttpHost = 'id.automagik.si'
  AND requestSource = 'eyeball'
  AND edgeResponseStatus = 429
```

Preview both queries and verify receipt through the chosen destination. An
owner can temporarily use a successful smoke status and a low threshold to
test delivery, then restore and recheck the settings above. Record the two
monitor names, thresholds, destination and receipt time privately. Review the
thresholds after observing a normal traffic baseline. The dashboard must expose
the dataset and fields for the selected zone. If access or delivery fails,
resolve it before admitting accounts. Keep alert setup in the dashboard so the
deploy token retains its six permissions.

## D1 Time Travel restore drill

Time Travel is on by default. A bookmark belongs to its database, and
`d1 time-travel restore` overwrites that database in place. To drill, import a
snapshot into a separate copy and take a **new bookmark on that copy**. A
production bookmark cannot restore into a new database. For an actual incident,
a saved SQL export can be imported into a fresh database. Recovering an older
bookmark with no export requires an in-place restore and explicit owner
authorization. [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) ·
[D1 import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/).

1. Before issuing tickets for real accounts, use the migrated and seeded
   database after the owner smoke test, with at least one test user, passkey and
   session. Record the source counts and keep it quiet until the export
   finishes. Export to an owner-only directory outside every checkout with
   a restrictive umask. The SQL contains credentials and personal data. Keep
   it out of terminal output, source control and shared storage.

   ```sh
   umask 077
   counts='SELECT (SELECT COUNT(*) FROM "user") AS users, (SELECT COUNT(*) FROM passkey) AS passkeys, (SELECT COUNT(*) FROM session) AS sessions'
   bun x --no-install wrangler d1 execute DB --remote --config wrangler.local.toml --command "$counts"
   bun x --no-install wrangler d1 export DB --remote --config wrangler.local.toml \
     --output "${ID_DRILL_DUMP:?Set the private path for the SQL export}"
   ```

2. Create the empty `automagik-id-restore-drill` database in the dashboard,
   separate from `automagik-id`, with the recorded location hint. Confirm the
   two database identities privately. Keep the copy unbound from any Worker
   that serves traffic. Use the copy's explicit name and the tracked
   `wrangler.toml` base config, which has no production binding, for every
   operation below.

   ```sh
   bun x --no-install wrangler d1 execute automagik-id-restore-drill --remote --config wrangler.toml \
     --file "${ID_DRILL_DUMP:?Set the private path for the SQL export}"

   bun x --no-install wrangler d1 execute automagik-id-restore-drill --remote --config wrangler.toml --command "$counts"
   bun x --no-install wrangler d1 time-travel info automagik-id-restore-drill --config wrangler.toml
   ```

   Confirm the copy's counts match the source and record the copy bookmark.
   Store the current bookmark from `info` in `ID_DRILL_BOOKMARK`.

3. Delete sessions on the **copy** and rerun the count query. Verify that its
   session count dropped to zero.

   ```sh
   bun x --no-install wrangler d1 execute automagik-id-restore-drill --remote --config wrangler.toml --command 'DELETE FROM session'
   bun x --no-install wrangler d1 execute automagik-id-restore-drill --remote --config wrangler.toml --command "$counts"
   ```

   Run the restore interactively and confirm Wrangler names the drill copy
   before accepting. Never run a Time Travel
   restore against production without the owner. Save the undo bookmark that
   Wrangler returns.

   ```sh
   bun x --no-install wrangler d1 time-travel restore automagik-id-restore-drill --config wrangler.toml \
     --bookmark "${ID_DRILL_BOOKMARK:?Set the bookmark from the drill copy}"
   bun x --no-install wrangler d1 execute automagik-id-restore-drill --remote --config wrangler.toml --command "$counts"
   bun x --no-install wrangler d1 execute automagik-id-restore-drill --remote --config wrangler.toml --command 'PRAGMA foreign_key_check'
   ```

4. Compare restored users, passkeys and sessions with the copy's baseline.
   Require all three counts to match and the foreign-key check to return no
   violations. Verify the source still has its original counts. A mismatch,
   partial import or restore error fails the drill. Record the result and
   clean up the copy and private SQL export once the owner has checked the result.

In an incident, pause writes and capture the current bookmark before the owner
considers an in-place restore. Establish which account changes will be lost and
which sessions, refresh tokens, OAuth codes or spent admission tickets the
restore could bring back. Reconcile those before reopening traffic. Confirm
which version of `BETTER_AUTH_SECRET` can decrypt the restored signing keys.
Keep the known-good database and matching secret until the recovery is verified.

### Private drill record

| Item | Record |
|---|---|
| Operator and date | Owner's approval, UTC start and finish |
| Target | Source and isolated copy confirmed, location hint, Wrangler and migration versions |
| Recovery point | Copy bookmark, UTC capture time, resulting and undo bookmarks |
| Secret version | Secret store version reference for the signing keys in the snapshot |
| Counts | Users / passkeys / sessions on source, on copy before the change, after the change, after restore, and on source after the drill |
| Validation | Foreign-key check, result, discrepancy and follow-up if any |
| Cleanup | Copy and export disposition |

## Credential rotation

### OIDC JWT signing keys

Better Auth generates Ed25519 signing keys in `jwks`, encrypts their private
parts with `BETTER_AUTH_SECRET` and serves the public parts at the discovery
document's `jwks_uri`. These keys sign ID tokens and any JWT access tokens.
Admission tickets use a separate signing key set. The pinned JWT plugin
chooses the newest live signing key and can still publish expired keys for a
grace period (30 days by default in 1.7.21). ID sets no `rotationInterval`.
Existing keys have no expiry, so enabling that option alone would leave
existing keys live. The Worker has no operator command to stage or activate a
key. Deleting the active row would remove the public key needed by clients
holding its tokens.

Add an owner-only offline tool that uses the pinned plugin's encrypted row
format. It needs to insert a fresh Ed25519 pair with a unique `kid`, initially
expired for signing but within JWKS grace, then activate it and expire the
previous active signing keys in one D1 batch. Test the staged and active
`kid`s, private-key encryption, and verification of tokens issued before
and after the switch across the overlap. The tool needs no public route.

1. Rehearse on a copy. In a planned rotation, stage the key, check that JWKS
   serves both public keys and that tokens still carry the old `kid`. Let
   product verifiers load the new JWKS. Verify they refresh promptly on an
   unknown `kid`, or wait for their longest JWKS cache lifetime before switching.
2. Activate the new key and record the cutover in UTC. Confirm that a fresh
   sign-in and refresh issue JWTs with the new `kid` and that clients can still
   validate unexpired tokens with the old `kid`. Account for token requests
   already in flight when determining the last issuance with the old key.
3. Keep the old public key in JWKS for at least **15 minutes after its last
   issuance**, plus the largest verifier clock tolerance and time to drain
   in-flight requests if the last issuance time is uncertain. Both ID and
   access token lifetimes are 15 minutes. Refresh tokens are opaque and last
   30 days. A refresh after cutover uses the new key, so the refresh lifetime
   does not extend the signing key overlap. Only retire the old row after
   the overlap and verifier checks.

For a compromised signing key, the owner can retire it immediately and
coordinate JWKS cache eviction across products. This can invalidate unexpired
tokens. The normal overlap assumes the old private key stayed confidential.

### `BETTER_AUTH_SECRET`

This secret signs browser session cookies and in-progress OAuth queries. It
also encrypts the private JWT keys stored in D1. Directly replacing it makes
old cookies and signed queries unusable and makes signing fail against the
existing ciphertext. The browser must sign in again. Changing the secret does
not by itself revoke OAuth refresh tokens.

The current Worker supplies a single secret. Before the first rotation, add
an offline re-encryption tool using the pinned `better-auth/crypto`
`symmetricDecrypt` and `symmetricEncrypt` routines. Read both secrets directly
from the operator's store. For each `jwks.privateKey`, parse the JSON-encoded
ciphertext, decrypt with the old secret and encrypt with the new one. Check
that each result decrypts and represents the same key pair, then JSON-encode
the replacement ciphertext. Preserve `kid`, public key, timestamps and
algorithm. Use one atomic D1 batch and abort before writing if any row fails
validation or changed since it was read. Plaintext key material stays in
memory. Rehearse the update and rollback on a copy.

1. Keep the old secret and generate the replacement in the private store.
   Put ID into maintenance and drain in-flight requests, including token
   issuance and any JWKS call that might create a signing key. Record a D1
   bookmark and retain a protected copy of the original encrypted key rows.
2. While traffic is held, re-encrypt the key rows and verify decryption using
   the new secret. Then install the new `BETTER_AUTH_SECRET` in the Worker.
   Keep all writes paused between the D1 change and secret activation, since
   the database and Worker switch separately.
3. Before reopening traffic, verify the unchanged JWKS and `kid`s, fresh
   passkey sign-in and successful token signing with the new secret. Confirm
   old browser cookies require a new sign-in. If verification fails, keep
   traffic paused, restore the original encrypted rows and redeploy the old
   secret together, then verify the pair before reopening.
4. Retain the old secret under restricted access as long as any approved
   restore point or export contains ciphertext encrypted with it. Retire it
   when those backups expire or are retired. For exposure, explicitly revoke
   affected sessions and OAuth grants. If exposure included a D1 copy, treat
   the JWT signing keys as compromised and rotate them as well.

### `OMNI_INBOUND_TOKEN`

The Worker accepts one bearer token for the inbound WhatsApp automation.
Schedule a short maintenance window for WhatsApp and keep passkey sign-in
available. Generate a fresh shared token in the secret store with at least
32 characters. Pause Omni forwarding and drain in-flight deliveries. Update
the Worker's `OMNI_INBOUND_TOKEN` first over standard input, then set the
identical value in Omni's private environment and activate its configuration.
Each side reads from the secret store.

With forwarding still paused, confirm a controlled request with the old token
returns 401 and a test message forwarded with the new token completes a fresh
WhatsApp challenge. Resume forwarding and clear the old token from both sides.
Retry only events still within their original challenge window, preserving
`X-Omni-Event-Id` for deduplication. If a routine cutover fails, restore the
previous value on both sides while forwarding is paused and verify before
resuming. For a leaked token, keep forwarding off until the replacement works.
