# Automagik ID

One identity for Automagik products, implemented with Better Auth 1.7.21 (MIT),
its matching passkey and OAuth provider plugins, and a Cloudflare Worker with D1.
This service deploys independently; repository releases never package it.

Sign-up is invite only by default (RFC 0032, Decided 9). Passkey registration creates an
account without a prior session, but only for a request carrying an admission
ticket in the `X-Automagik-Admission` header: a short-lived Ed25519 JWS that
Automagik Cloud signs after it redeems an invitation, checked against the public
keys in `ADMISSION_KEYS` and the issuer in `ADMISSION_ISSUER`. Invitations stay
Cloud records. ID records admission ticket claims in D1. Without a
valid, unused ticket, `generate-register-options` answers 403 before any row is
written. With no admission key configured, ticket-based sign-up is unavailable. One ticket
reserves one user row: a retry after a
cancelled prompt reuses it (at most ten ceremonies per ticket), and only the
first ceremony to finish takes the ticket; the others are refused. The
credential insert checks the ticket's expiry with the same 30-second clock skew
as the admission check. D1 commits the credential and the ticket claim
together. A failed insert leaves the live ticket available for a fresh ceremony.
When a signed-in owner adds a passkey, the verified credential is instead bound
to the owner's fresh passkey session. That insert consumes its own short-lived
authorization and leaves invitations alone, including for accounts created before admission. `src/admission.ts` checks tickets; `src/gate.ts` applies them. See
[DEPLOY.md](DEPLOY.md) for the keys and the operator's signer
(`scripts/admission.ts`), and [PAGES-CONTRACT.md](PAGES-CONTRACT.md) for the
header and the refusals.

Passkey registration needs no prior session. The authenticator
must support a discoverable credential and user verification. Authentication uses
discoverable credential options without requiring a username. The pages start the
authenticator from an explicit passkey action. Email and password sign-in and public
OAuth client registration are outside the public surface.

For account recovery (RFC 0032, Decided 10), staff verify the person separately
and send a one-time recovery link. It carries a ticket with `use: "recover"`
and the account's `sub`. The sign-in page lets the person save a new passkey to
that account. D1 saves the credential, spends the ticket and ends every session
and refresh token for that account in one transaction. Existing passkeys remain
registered so the person can still use their other devices. The person signs in
again after saving the passkey. Previously issued JWT access tokens can remain
valid until they expire. Self-service recovery codes are later work.

A signed-in person can list and add passkeys in **Ways in** on `/account`.
Rename and delete remain available through the routes in PAGES-CONTRACT.md.
Adding or deleting a passkey requires a passkey session less than five minutes
old. A fresh, linked Google session can enroll a first passkey while Google
sign-in is enabled. When an account already has keys, the page asks for
confirmation with one of them before enrollment if the current proof is too
old or used a different method. Each session records the ceremony that made
it (`session.signInMethod`, migration `0004`) and `src/passkeys.ts` checks that and
`session.createdAt` itself. Better Auth's `session.freshAge` is not used: it is one
global setting, also behind `/list-sessions`, and cannot tell a passkey sign-in
from a WhatsApp one. An account can delete its last passkey only when WhatsApp
sign-in is enabled and it has a verified phone number usable for that sign-in.
Another person's passkey ID answers exactly like a missing one.
The account page supports explicit Google linking. The Google proof uses
`openid profile email`. New Google subjects need an invitation unless
their verified hosted domain is enabled in D1. See [DEPLOY.md](DEPLOY.md).

Better Auth's user schema requires a unique email. Accounts receive a random
address under the reserved `.invalid` domain solely for that database field.
It is never mailed or returned by this service, and the provider offers no email
scope. The JWT plugin's session response header is disabled. Public WebAuthn
options use the display name instead.

WhatsApp sign-in starts in the browser and requires the person to send the
prefilled message first. The service never sends a code or contacts Omni.
`WHATSAPP_RECEIVING_NUMBER` and the Worker secret `OMNI_INBOUND_TOKEN` enable
this flow together; without either, all three inbound-proof routes return 404.
The old outbound phone-code routes are permanently absent.

A six-character challenge lives for five minutes. D1 stores its hash and a hash
of a separate random browser cookie; the cookie is Secure, HttpOnly, SameSite=Lax
and host-only. The browser receives a WhatsApp link, the code and the expiry.
Omni pushes the received event to `/api/omni/inbound`, authenticated with the
shared bearer secret. Only numeric sender IDs or numeric phone JIDs are accepted;
privacy IDs and other identifiers produce no reply. Message timestamps must be
inside the challenge life and no later than receipt time. A message sent during
that life but delivered after expiry can receive the expiry reply; out-of-window
messages receive no reply.

One D1 batch deduplicates both event IDs, enforces ten events per sender per
minute and three per challenge per five minutes, and consumes the challenge.
The browser can claim the verified proof once. Better Auth creates the session
for the account owning the verified number, or creates a separate phone account,
but only when the start request carried an unused admission ticket that remains
valid when D1 inserts the account. The insert also spends the ticket. Without
one, the proof ends with `invitation_required` and nothing is created.
The browser's existing passkey account is never selected or modified. The
receiving number, sender, code and secret are never logged.

A signed-in person can list their own sessions and sign out of one or all of them
(`/api/auth/list-sessions`, `/revoke-session`, `/revoke-sessions`; see
PAGES-CONTRACT.md). The list never carries a session token; one session is named
by its id. The Worker authenticates the caller before it looks an id up and only
within that caller's sessions, so a signed-out request reads no session row at
all, and Better Auth refuses to touch a session of another person.

Requesting passkey registration options creates the user row before a passkey
exists. A scheduled run (hourly cron in `wrangler.toml`, `src/cleanup.ts`) removes
up to 100 such users per run once they are a day old and still have no passkey,
phone number, Google link, OAuth client or live session, with their sessions, accounts
and challenges. The same run removes up to 500 expired device codes and 500 expired
Google challenges.

Sessions, WebAuthn and WhatsApp challenges, admission ticket ids, OAuth codes, grants, signing keys,
and rate limits live in D1. There is no secondary storage or session cookie cache.
Only Cloudflare's replaced `cf-connecting-ip` header supplies the limiter's IP.
The default limit is 60 requests per rolling minute per IP and path; Better Auth
plugins apply tighter limits to sensitive endpoints. D1's conditional updates
keep rate-limit counters shared between isolates.

`clients.json` is the reviewed client allowlist. Desktop is a native public
client, Cloud is a confidential web client, and the other products remain
disabled. Before a real Cloud login, replace its example callback in a reviewed
change. All seeded clients require S256 PKCE, including confidential clients.
The provider's native redirect matcher permits a new port on the registered
IP loopback URI while preserving its scheme, host, path and query. No origin
wildcard is configured. Consent is skipped only on the two first-party entries;
future third-party entries must keep `skipConsent: false`.

Alex CLI (`alex-cli`) is a native public client with consent. It signs in either
through a loopback redirect on any port (RFC 8252, S256 PKCE; when it is done it
may send the browser to `/signed-in?app=alex-cli`) or through the device grant
(RFC 8628): it asks `/api/auth/device/code` for a code, the person allows it on
the service's own `/device` page with a passkey session (`/api/id/device/*`, one
conditional write per answer), and the client polls `/api/auth/oauth2/token`. Its
managed RFC 8707 resource is the LLM gateway, `https://llm.automagik.si`
(`identityResources` in `src/oauth-resources.ts`): an EdDSA `at+jwt` for 300
seconds carrying the identity scopes, and, when a passkey session authorized the
code or approved the device code and still exists, `amr: ["webauthn"]` and the
`https://id.automagik.si/sign_in_method` claim, which a refresh never repeats. A
refresh never adds a resource its grant did not carry. The LLM gateway is available to Alex CLI, Omni
install and the dedicated protected Alex client (`automagik-desktop-alex`).
Ordinary Desktop sign-in (`automagik-desktop`) cannot request this resource.
The protected client uses browser PKCE, explicit consent and independent
refresh grants. Only this client requests `llm:inference` and `llm:usage:read`.
It does not accept device codes. An ID grant alone does
not provision an inference key, change a VM or authorize an account budget.

Alex CLI is also the sole client registered for the Omni Connect scopes
(`omni:connect`, `omni:instances:read`, `omni:messages:send`,
`omni:webhooks:write`). Omni instances are registered per canonical HTTPS origin
at runtime via `scripts/omni-resource.ts` (see [DEPLOY.md](DEPLOY.md)) as
`op:omni:<origin>` rows with a 300-second `EdDSA` `at+jwt` lifetime; `clientSeedSQL`
re-seeding preserves `op:omni:*` resources and links. Requests carrying `omni:*`
scopes fail closed (`src/omni-connect.ts`) unless bound to exactly one distinct
enabled, linked resource whose `allowedScopes` explicitly permits them — rejecting
resourceless requests, explicit `/oauth2/userinfo`, multiple distinct origins and
non-Omni resources such as `https://llm.automagik.si`. Omni's one-time pairing
requests a single origin and the exact four `omni:*` scopes without `openid` or
`offline_access`, keeping `aud` scalar and preserving initial passkey proof. In
`scripts/omni-resource.ts`, `--id-origin` takes precedence over shell
`BETTER_AUTH_URL` strictly for issuer hostname-collision checks (while always
reserving `https://id.automagik.si` and managed resources); Omni Connect pairing
itself targets the canonical `https://id.automagik.si/api/auth` issuer (see
[DEPLOY.md](DEPLOY.md#per-origin-omni-connect-resources) and its
[device authorization request section](DEPLOY.md#initial-device-authorization-request-for-omni-pairing)).

Per-instance Alex MCP resources (`https://<instance>/mcp`, no explicit port)
are registered at runtime via `scripts/alex-resource.ts` (`add`, `update`,
`retire`, `unlink`, `list`) as `op:alex:<resource>` rows with a fixed
300-second `EdDSA` `at+jwt` lifetime, scalar `aud`, and owner-bound passkey
proof (`src/alex-mcp.ts`). For example, an operator registers a synthetic host
such as `https://a.example/mcp` with an explicit `--owner`, an explicit
`--scopes` subset (never defaulting to all 35 `alex:*` scopes), and optional
`--allow-cimd` opt-in; `clientSeedSQL` re-seeding preserves `op:alex:*`
resources and links. Only `alex-cli` is pre-registered for all 35 `alex:*`
scopes (26 read/execution scopes plus 9 privileged fleet/deploy/guard/identity/mount
scopes); public CIMD clients may request only the 26 non-privileged `alex:*`
scopes on opted-in (`allowCimd: true`) instances and can never claim the 9
privileged scopes. `retire` disables the resource, removes links, revokes
stored tokens, and deletes in-flight codes immediately; already-issued stateless
access JWTs remain valid until their 300-second lifetime expires.

MCP clients that have never registered may sign in with an OAuth Client ID
Metadata Document (CIMD, `draft-ietf-oauth-client-id-metadata-document`, as the
MCP authorization spec uses it; `src/cimd.ts`). Their `client_id` is the HTTPS URL
of a JSON document describing them, and discovery advertises
`client_id_metadata_document_supported: true` (dynamic registration stays off).
By default, a CIMD client reaches Omni Cloud MCP
(`https://omni.automagik.si/mcp`, `cimdResources` in `src/oauth-resources.ts`),
with the `omni:attachments:read` and `omni:attachments:write` scopes
(`cimdDefaultScopes`); when its metadata document explicitly names them, it may
also include non-privileged `alex:*` scopes (`alexMcpCimdScopes`, 26 scopes) to
access opted-in per-instance Alex MCP resources (`allowCimd: true`), while the
9 privileged `alex:*` scopes remain restricted to pre-registered clients (`alex-cli`).
It gets no identity scope, no refresh, no Brain, Workit or Omni Connect scope,
and always PKCE and consent. Its access token is a 300-second `EdDSA` `at+jwt`
with the scalar `aud` of the single target resource (`https://omni.automagik.si/mcp`
or `https://<instance>/mcp`), carrying the passkey claims when a passkey session
authorized the code. Omni Cloud MCP is kept apart from the managed resources and
from the bare-origin Omni Connect resource (`op:omni:https://omni.automagik.si`),
and a re-seed updates it without removing any CIMD client's link.

Fetching a URL a stranger chose is a server-side request, so it fails closed:

- the `client_id` is a canonical `https://` URL with a path, on a public dotted
  DNS name: no IP literal, port, query, fragment, userinfo, dot segment,
  percent escape, single-label or internal name (`localhost`, `local`,
  `internal`, `arpa`, `test`, ...), and never this service's own host;
- one `GET` with `redirect: manual` (any status but 200 fails), `Accept:
  application/json`, a 3-second deadline, `application/json` only and at most
  32 KiB, counted while streaming;
- the document must name exactly that `client_id`; secrets, keys and `jwks_uri`,
  back-channel logout targets (`backchannel_logout_uri`,
  `backchannel_logout_session_required`), `skip_consent`, `resources` and every
  other server-owned field are refused, and an optional
  `post_logout_redirect_uris` is ignored; `token_endpoint_auth_method` is `none`,
  and a `token_endpoint_auth_methods_supported` list must be non-empty strings
  that include `none` and must not list a shared-secret method
  (`client_secret_basic`, `client_secret_post`, `client_secret_jwt`), even beside
  `none` (the stored client is always `none`); grants are
  `authorization_code` (and optionally `refresh_token`), responses `code`;
  redirect URIs are 1 to 16 loopback IP literals (`127.0.0.1`, `[::1]`, never
  `localhost`) or public `https` URLs; an omitted `scope` defaults to the Omni
  Cloud attachment scopes (`cimdDefaultScopes`), while an explicit `scope` is
  cut to `cimdAllowedScopes` (Omni Cloud attachments plus the 26 non-privileged
  `alex:*` scopes, never privileged `alex:*` scopes) and refused when nothing is
  left, and the client is stored with exactly that scope, on its first fetch and
  on every refresh;
- pages show the document's `client_name` with the client host after it
  (`Name (host)`, or the host alone), so a document cannot pose as Automagik; its
  `logo_uri` is never kept;
- the stored client is reused until its `Cache-Control: max-age` (held to 60
  seconds to an hour, 300 when absent) runs out; a CIMD client an operator
  disabled stays disabled, and a row another source owns is never taken over;
- every authorization request resolves a CIMD client before the Omni or Alex MCP
  scope binding runs: a new one is fetched and stored, an expired one refreshed,
  and a fresh one gets any missing link to the CIMD resources (a resource seeded
  late, an interrupted write) with no fetch (links to opted-in `op:alex:*`
  resources are added only when `allowCimd: true` and redirect/scope checks
  pass). Its redirect URI, scopes and resource are then checked against the row
  the provider reads, with a single fetch per request; a document that cannot be
  fetched or used, first time or on refresh, ends with `400 invalid_client`.
  Device codes are never issued to a CIMD client.

Omni install (`omni-device`) is a public client for headless installs. It pairs
through the RFC 8628 flow above with explicit passkey approval and supports the
identity scopes and the LLM gateway. Each pairing creates a separate grant.
Revoking a token or replaying a rotated refresh token ends that pairing alone,
even when multiple installs belong to the same account.

Workit has two reviewed clients, both with consent, and one RFC 8707 resource,
`https://workit.automagik.si` ("Workit MCP", `productResources` in
`src/oauth-resources.ts`). Workit CLI (`workit-cli`) is a native public client
that signs in the two ways Alex CLI does: a loopback redirect on any port or
the device grant. Workit MCP (`workit-mcp`) is a confidential web client
(`client_secret_basic`, authorization code and refresh only) that stays disabled
until a deployment seeds its HTTPS callbacks and secret through the
`ID_CLIENT_*_WORKIT_MCP` overrides (DEPLOY.md). Only these two are registered for
the `workit:read` and `workit:write` scopes and linked to the resource: an EdDSA
`at+jwt` for 300 seconds carrying the granted identity and Workit scopes, with
the same passkey claims and refresh rules as the gateway's. Neither may ask for
the LLM gateway or a Brain resource. Each re-seed removes any other client's
link to a managed resource (`managedResources`: the gateway and Workit).

## Passkeys for confidential clients

Every passkey registration (sign-up, add, recovery) sends the WebAuthn
`extensions: { prf: {} }` hint, so the browser reports whether the new passkey
supports PRF. No `eval` or salt is ever sent: no PRF output reaches, or is
stored or logged by, this service.

Two server-to-server routes (`src/passkey-lookup.ts`) let a confidential client
that verifies passkey assertions itself read and advance passkeys. Both take
`POST` only (`405` with `Allow: POST` otherwise), a JSON object of at most 4096
bytes with no unknown key (`400 invalid_request`), and `client_secret_basic`
credentials of an enabled client, checked against the seeded SHA-256 digest in
constant time before any account data is read (`401 invalid_client`). Every
answer is `Cache-Control: no-store`. Nothing names a client: D1 decides.

- `POST /api/id/passkeys/v1/lookup` with `sub`, `audience`, and optionally
  `credentialId` (unpadded base64url of 1 to 1023 bytes, as WebAuthn allows)
  and a 16 to 32 byte base64url `nonce`. The audience must be an
  enabled resource linked to the client (`403 access_denied`). A person who has
  not consented to the client, an unknown person and an unknown or deleted
  credential all get the same `404 passkey_not_found`. The answer lists the
  active passkeys (credential ID, COSE public key, counter, device type, backup
  state, transports, `prfEnabled: null`) with `iss`, `aud`, `sub`, `rpId`,
  `userHandleB64Url: null`, the nonce, and a 60-second `proofJws`: the same
  claims signed with the service's EdDSA JWKS key (`/api/auth/jwks`) as
  `typ: id-passkey-lookup+jwt`, never an access or ID token. No name, email,
  phone number, picture or AAGUID is included.
- `POST /api/id/passkeys/v1/counter` with `sub`, `credentialId` (the same
  spelling), `expectedCounter` and `newCounter` (1 to 2^32-1), for a client linked to at
  least one enabled resource (`403 access_denied`). One conditional write moves
  the counter only from `expectedCounter` and only forward, for a consented
  person: `200 {counter}`, else `409 counter_conflict` for a live credential or
  the same `404 passkey_not_found`.

## Language

ID is where every Automagik app reads a person's language: `en`, `pt-BR` or `es`. The
person can choose one on the account page (`PUT /api/id/locale`); otherwise ID uses the
language their browser asked for at the last sign-in. Migration `0013` stores the two
apart, and `src/locale.ts` holds both rules. Apps with the `profile` scope read the
standard OIDC `locale` claim in the ID token or UserInfo; it is absent while ID knows
neither. [PAGES-CONTRACT.md](PAGES-CONTRACT.md) has the details.

## Token lifetimes

These are the contract Desktop and Cloud sessions build on, set as named constants in
`src/auth.ts`:

| Token | Lifetime | Why |
| --- | --- | --- |
| Access token | 15 minutes | Bearer-usable until it expires; a JWT cannot be recalled |
| ID token | 15 minutes | Proves one sign-in to the client, not a standing credential |
| Refresh token | 30 days | Keeps Desktop and Cloud signed in through a month of inactivity |

A refresh token is issued only when the authorization asked for `offline_access`.
It is bound to the client it was issued to, and a confidential client must
authenticate to use it. Every use rotates it: the response carries a new refresh
token and the old one fails. There is no reuse grace window. Under the default
RFC 0032 policy, replay of a rotated refresh token deletes every refresh token
that person holds for that client, with the access tokens issued from them, so every
sign-in of that client must start over. Tokens of other clients survive. Revoking a
refresh token at `/oauth2/revoke` ends it; another client's revocation request has
no effect. Each refresh starts a fresh 30-day lifetime for the new token.

The reviewed seed's `refreshRevocationPolicy` flag selects `strict-per-grant`
for protected Alex (`automagik-desktop-alex`), Omni install (`omni-device`), Brain Studio (`brain`), the foreground CLI
(`brain-cli`) and Brain device login (`brain-device`). Omitting the flag selects
RFC 0032. Strict refresh replay and revocation invalidate one grant. Brain's two RFC 8707 local-device
resources issue 300-second access tokens. The CLI stays disabled until the
provisioning stop, Studio requires its reviewed callback and public JWKS,
and device login awaits its separate grant delivery. [Local P1a evidence](docs/brain-p1a-evidence.md)

The pages live in `pages/` and follow [PAGES-CONTRACT.md](PAGES-CONTRACT.md):
`sign-in.html`, `consent.html`, `device.html`, `signed-in.html`, one stylesheet (`id.css`), one script (`id.js`), the
pages' words in the other two languages (`i18n.js`) and
`assets/` (fonts, wordmark, Genie and Omni face artwork, the app icon and licences).
They are plain files with no build step; nothing is loaded from another origin,
and a meta Content-Security-Policy allows same-origin files only. Passkey is the
main action. When enabled, WhatsApp lets the person send the prefilled message
from a link or QR code; the sign-in page has no phone-number or code-entry fields
(only the device page has one field, for the code a terminal shows). Copy
is written in English and shown in English, Brazilian Portuguese or Latin American
Spanish: `i18n.js` holds the translations under the English phrase itself, and a test
fails when a phrase lacks one.

The Worker serves a page only at `/sign-in`, `/consent`, `/device` and `/signed-in`, with
`cache-control: no-store`. Any direct `.html` path answers 404, so there is one
address per page. Every answer the Worker gives, pages, files, API, well-known
metadata and errors alike, carries the security headers `PAGES-CONTRACT.md`
lists: a strict Content-Security-Policy, `x-content-type-options: nosniff`,
`strict-transport-security`, `referrer-policy: no-referrer` and
`x-frame-options: DENY`. A Worker running without the `PAGES` binding answers
plain text `501 page not built yet` on both routes.

From this directory:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check
bun run test
node scripts/mutations.mjs
```

Tests bundle the actual Worker and exercise it inside Miniflare/workerd, using
local persistent D1 and a software WebAuthn authenticator. Outbound requests are
denied except for local dispatch of the provider's own
JWKS lookup for logout verification. No Cloudflare credentials are needed.
The cross-runtime limiter test uses two independent workerd runtimes sharing D1.

`test/service-passkeys.test.ts` follows an account owner adding a second passkey,
signing in with it, listing both passkeys, renaming one and deleting it.
It checks the fields returned to the owner and the responses for a missing or
stale session, another account's passkey and deletion of the last sign-in method.

`test/pages.test.ts` covers the pages in three layers. The files: only the
contract's endpoints, nothing stored or logged, no inline code. A real Chromium
on the real Worker with a virtual authenticator: create a passkey, sign in,
allow and cancel. Then every state of both pages with the service's
answers scripted, checked for its words, console errors, the calls it made and
sideways overflow at 390 and 320 wide. The browser layers need a Chromium
(`node node_modules/playwright-core/cli.js install chromium`, or `ID_PAGES_CHROME`
naming one) and skip without it; CI sets `ID_PAGES_BROWSER=required`, which makes
a missing browser a failure. `ID_PAGES_SHOTS=<folder> bun run test -- pages` also
writes a picture of every state (1440 and 390 wide, light and dark; 320 light)
with an `INDEX.md`.

Mutation checks drop inbound authentication or timestamp checks, permit proof
reuse, select the current session account, restore the session JWT header, disable
PKCE, relax redirects, enable public registration, move rate limits to memory,
serve a page file directly as `.html`, take the passkey site name from the host,
start on (or configure) a host outside it, accept a look-alike host, drop the
generated Custom Domain, accept an origin with a port, let CI skip the page
browser tests, return tokens in the session list, let the cleanup
ignore the passkey, age, phone-number, live-session or batch-size condition, drop the
Content-Security-Policy or nosniff, let inline script run, send files and API
answers without the security headers, let a direct `.html` path through, rebuild
the headers losing Better Auth's cookies, lengthen a token lifetime and allow
rotated refresh-token replay, one at a time. The admission tests also cover the
invite requirement, ticket verification, one-time use and public-key configuration. Further checks edit the pinned OAuth
provider's own bundle in `node_modules` (replaced, never rewritten in place, since
it may be a hard link into the package cache) so a version bump that drops one of
its refresh checks fails a test: issuing a refresh token without `offline_access`,
keeping a rotated token alive, accepting an expired one, dropping its client
binding and ignoring its revocation. Each must fail its targeted test; source
files are restored afterward. Announcements and results are printed to stdout.
`bun scripts/generate-migration.ts` regenerates the initial schema for review;
never replace an already applied migration when upgrading a deployed database.

The passkey site name comes from the `PASSKEY_RP_ID` setting, `automagik.si` for
real use, shared by every Automagik and Arca sign-in. The service refuses to start
when its own host (`BETTER_AUTH_URL`) is not that name or a subdomain of it, so it
never runs on workers.dev. Its public name is `id.automagik.si` (RFC 0032,
Decided 4): set `ID_WORKER_ORIGIN=https://id.automagik.si` for real use, and
`scripts/configure.ts` writes that host as the Worker's one Custom Domain route,
with no zone or account ID. Discovery's issuer, which products store with the
subject, is `https://id.automagik.si/api/auth`. See [DEPLOY.md](DEPLOY.md) for the
owner's first deployment, straight to that name. This delivery does not deploy or
provision infrastructure.

Pinned API references: [passkeys](https://www.better-auth.com/docs/plugins/passkey),
[OAuth provider](https://www.better-auth.com/docs/plugins/oauth-provider).
