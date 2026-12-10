# RFC 0032: Automagik ID

| Field | Value |
|---|---|
| Status | In delivery. Delivery 1 merged (#1094, #1118, #1377). Delivery 2's sign-up and session controls, security headers, cleanup, token lifetimes, refresh tests and staff recovery are in place. The operations guide and Workers Logs configuration are ready for the owner to validate. The owner's first deployment remains open, followed by deliveries 3–5. Questions (a)–(d) are decided and (e)–(g) remain open. Replaces RFC 0024's identity-provider choice. |
| Milestone | none (independent Worker deployment) |
| Lanes | none: `apps/id/` deploys on its own and no release carries it |
| Created | 2026-11-11 |

## Summary

Automagik ID is one sign-in service for every Automagik product. It proves who a
person is and nothing more. Products key on the `(issuer, sub)` pair it returns and
keep their own roles, organisations and entitlements.

It is one Cloudflare Worker with one D1 database, built on Better Auth under its MIT
license. Passkeys are the primary sign-in method. Operators can enable Google sign-in
and inbound WhatsApp proof. Products connect through OpenID Connect with a code flow and S256
PKCE. Clients come from a reviewed seed list in the repository.

This RFC records what is built, the contracts products may rely on, the
threat model, and the deliveries that remain before real people use it.

## Motivation

RFC 0024 chose a self-hosted Pocket ID as Cloud's identity service. Its delivery 0
evidence showed the limits: flat groups, unscoped admin API keys, outbound SCIM only,
and invitations that the provider cannot hold. Cloud had to hold every invitation and
role itself anyway.

A small service of our own gives:

- one passkey site name, `automagik.si`, shared by every Automagik and Arca sign-in;
- no admin API key that reaches every account;
- code we review, with tests that run without Cloudflare;
- room for the inbound WhatsApp proof the owner asked for.

## Decided

1. **Better Auth in one Worker with D1** (owner). No other provider, no secondary store.
2. **Passkeys first.** Passkey account creation needs an admission ticket (Decided 9).
   Google OAuth sign-in is optional and requires both `GOOGLE_CLIENT_ID` and
   `GOOGLE_CLIENT_SECRET`. It requests only the non-sensitive identity scopes
   `openid profile email`. Email and password sign-in are outside the public surface.
   Google linking is always an explicit action on `/account`.
3. **Passkey site name `automagik.si`** (owner, 2026-11-11), read from a setting. The
   service refuses to start on a host outside it.
4. **The public name is `id.automagik.si`** (owner, 2026-11-18). It is the issuer
   every product stores in `(iss, sub)`. It replaces the test-name first deployment
   (owner, 2026-11-15): the first deployment goes to `id.automagik.si`, so the issuer
   never moves, and the invite gate keeps it closed until someone is admitted.
5. **Phone proof is inbound only.** The person sends a browser-issued challenge
   message through WhatsApp; the service never sends first. It is off by default.
6. **Identity only.** Product roles and entitlements stay in each product.
7. **No automatic migration** from another provider's principals.
8. **The free product stays one human per instance** (owner, 2026-11-18), as RFC 0024's
   Decided 2 says. Many people working together is Cloud.
9. **Invite only by default** (owner, 2026-11-18). Invitations stay Cloud records:
   single use, with an expiry, revocable, minted by staff and named by project. The ID
   stores no invitation and no code. An admission ticket is a short-lived token Cloud
   signs after it redeems an invitation, checked against public keys in ID's config
   and used once (its id is kept in D1). A new passkey or WhatsApp account always
   needs a ticket. A new Google account can sign up without one only when its signed
   Google ID token has `email_verified: true` and a valid hosted domain (`hd`) that
   matches an enabled D1 `enterprise_domain` row. The owner configures domains at runtime
   with `apps/id/scripts/enterprise-domain.ts`.
10. **Recovery: staff recovery tickets now, recovery codes later** (owner, 2026-11-18).
    A person who lost every passkey asks staff, who check it is them the way they hand
    out invitations, then mint a recovery ticket: the admission ticket naming the
    account's `sub`, used once and short-lived. It adds a new passkey to that account
    and ends all its sessions. Self-service recovery codes come in a later delivery.
    There is no email reset.

## Design

### Architecture as built

- **One Worker.** `apps/id/src/index.ts` is the only entry. It serves the pages
  through an assets binding (`PAGES`) and everything else through Better Auth.
  `wrangler.toml` turns off the workers.dev address and preview URLs. Account,
  database and zone identifiers never sit in tracked files; `scripts/configure.ts`
  writes an ignored local config from the operator's environment.
- **One D1 database.** Users, passkeys, sessions, WebAuthn challenges, OAuth codes,
  grants, consents, refresh tokens, signing keys, rate-limit counters, Workspace
  admission domains and sign-in challenges all live in D1. The session cookie cache is off.
- **Better Auth 1.7.21, pinned exactly**, with its passkey plugin, its OAuth provider
  plugin and its JWT plugin, all at 1.7.21. Upgrades are reviewed changes.
- **OIDC code flow.** Scopes `openid`, `profile` and `offline_access`. Grants
  `authorization_code` and `refresh_token`. S256 PKCE is required for every client,
  confidential ones included; discovery offers only S256. Dynamic client
  registration is off.
- **Native clients use loopback redirects** (RFC 8252). A registered
  `http://127.0.0.1` or `http://[::1]` redirect may come back on another port, with
  the same scheme, host, path and query. Any other `http:` redirect must match
  exactly. There are no wildcards.
- **Reviewed client seed list.** `apps/id/clients.json` is the only client source.
  `scripts/seed-clients.ts` writes it to D1. Only `automagik-desktop` and
  `automagik-cloud` skip consent; the seed forces `skipConsent` off for any other id.
- **Route allowlist.** Only listed auth and protocol routes answer; everything else
  under `/api/auth/` is 404. There is no client-management API, no account list and
  no admin route on the public surface.
- **Rate limit in D1.** Better Auth's limiter stores counters in D1, keyed on
  Cloudflare's `cf-connecting-ip`: 60 requests per minute per IP and path by default,
  tighter on sensitive routes (WhatsApp start: 5 per minute). Isolates share the
  counters.
- **Passkeys.** The relying-party ID comes from `PASSKEY_RP_ID` (`automagik.si`). The
  service host (`BETTER_AUTH_URL`) must be that name or a subdomain of it, or every
  request gets a plain configuration error. Credentials are discoverable and require
  user verification. Registration routes ignore any session cookie, so a passkey
  always creates a new account and never joins the current one.
- **Optional phone sign-in.** When `WHATSAPP_RECEIVING_NUMBER` and the secret
  `OMNI_INBOUND_TOKEN` are both set, the browser gets a six-character challenge and a
  prefilled WhatsApp link. Omni forwards the received message to `/api/omni/inbound`
  with a bearer secret. A verified number signs in to its own phone account, or
  creates one. It never selects or changes the browser's passkey account, so a phone
  identity is a separate identity. Without both settings, the phone routes are 404.
  The older outbound phone-code path is gone.
- **Optional Google sign-in.** The Worker exchanges the authorization code using
  S256 PKCE, a one-time state bound to a Secure, HttpOnly, SameSite=Lax cookie, and
  a nonce. It verifies the Google ID token's RS256 signature against Google's JWKS,
  issuer, audience, expiry and nonce. ID stores Google's stable subject in the account
  link and discards all Google tokens. ID uses no Google Workspace APIs. A profile
  picture may be imported from a Google image host, sanitized and served locally.
- **The placeholder email.** Better Auth needs a unique email per user, so each
  account gets a random `<uuid>@id.invalid`. It is never mailed. The Worker strips
  `email` and `emailVerified` from every JSON response and replaces any `@id.invalid`
  string with the display name. ID never stores or returns a raw user email address.
  ID's own OIDC provider offers no email scope. Google's inbound identity scope
  supplies verification status. The address itself is discarded.
- **Never in a release.** `apps/id/` is deployed by the owner's workflow
  (`apps/id/DEPLOY.md`). No release lane builds or attaches it.

### The pages

`apps/id/pages/` holds `sign-in.html` and `consent.html`, one stylesheet, one script
and local assets. They follow `apps/id/PAGES-CONTRACT.md`. The Worker serves them only
at `/sign-in` and `/consent`, adding `referrer-policy: no-referrer`,
`cache-control: no-store` and `x-frame-options: DENY`. A direct `.html` path is 404.
The pages load nothing from another origin and carry a same-origin meta
Content-Security-Policy. Without the `PAGES` binding both routes answer 501.

## Contracts introduced

- **Issuer.** The `issuer` value in the discovery document. Today it is the service
  origin followed by `/api/auth`. Clients read it once from discovery and then pin it.
  It changes if the host changes (question (d)).
- **Discovery and keys.** `/.well-known/openid-configuration` (also under
  `/api/auth/`), `/.well-known/oauth-authorization-server/api/auth`, and the
  `jwks_uri` they name. ID tokens are signed with keys from the JWKS.
- **The principal.** `(iss, sub)`. `sub` is the Better Auth user id, stable for the
  life of the database. Products key every record on this pair, never on a name, a
  phone number or an email. A passkey account and a phone account of the same person
  are separate principals (question (f)).
- **Linking.** An authenticated person can connect Google from `/account` with a new
  Google proof bound to the initiating ID session. A Google subject linked to a
  different ID principal is refused. ID never matches or merges accounts by email.
  A person can disconnect Google when another usable sign-in method exists. A fresh
  Google session can enroll the account's first passkey. Subsequent passkey sign-ins
  keep the same principal.
- **Claims.** ID token: `iss`, `sub`, `aud`, `exp`, `iat`, `nonce` when sent, and the
  `profile` claims include a display name and a local avatar URL when set. UserInfo
  returns the same subject. Email, phone number, groups and roles are absent.
  Both ID tokens under `openid profile` and RFC 9068 `at+jwt` access tokens can
  carry `https://id.automagik.si/sign_in_method` with `passkey`, `whatsapp` or `google`.
  The unexpired session that authorized the grant determines the value. Only a passkey
  ceremony supplies `amr: ["webauthn"]`. Only a Google sign-in session with a verified
  Workspace domain from that sign-in supplies `https://id.automagik.si/verified_domain`.
  A later sign-in with a linked passkey carries no domain proof, so a person who has
  left the Workspace cannot regain automatic membership by signing in with their passkey.
  Refresh, expired, unknown and legacy sessions supply none of these claims. Client
  `claims` parameters cannot set them. Device code approval still requires a live
  passkey session.
- **The client seed list.** `apps/id/clients.json`: client id, name, type, token
  endpoint auth method, exact redirect URIs, `skipConsent`, `disabled`. Adding or
  changing a client is a reviewed change to that file. Cloud's callback is still an
  example and must change before a real Cloud sign-in. Arca, Omni and Brain are
  present and disabled.
- **The pages contract.** `apps/id/PAGES-CONTRACT.md`: the endpoints the pages call,
  the opaque `oauth_query` they carry, and the error shapes.
- **Token lifetimes.** Delivery 2 pins the access, ID and refresh token
  lifetimes and the refresh reuse window in config (#1512) and tests them:

  | Item | Lifetime | Where it is set |
  |---|---|---|
  | Authorization code | 10 minutes, single use | library default |
  | Access token | 15 minutes | config (#1512) |
  | ID token | 15 minutes | config (#1512); the library default was 10 hours |
  | Refresh token | 30 days; each refresh starts a new 30 days | config (#1512) |
  | Refresh rotation | a new token on every use, reuse window 0 | config (#1512) |
  | Browser session | 7 days, renewed daily | library default; no absolute maximum |
  | Signing key | no automatic rotation | staged rotation plan in [DEPLOY.md](../../apps/id/DEPLOY.md#oidc-jwt-signing-keys) |
  | WhatsApp challenge | 5 minutes | set in code |

## Threat model

### Assets

- **Passkeys.** The private keys stay on people's authenticators. D1 holds public keys
  and counters, bound to `automagik.si`.
- **Sessions and refresh tokens.** Bearer secrets in D1 and in cookies or clients.
- **Signing keys.** The JWKS private keys in D1, encrypted with `BETTER_AUTH_SECRET`.
- **`BETTER_AUTH_SECRET`, the root of trust.** It encrypts the signing keys and signs
  cookies and the provider's signed query. Whoever holds it and the database can mint
  tokens for any `sub`. The operator keeps a recovery copy in the private
  secret store and supplies the value as a Worker secret.
- **`OMNI_INBOUND_TOKEN`.** Whoever holds it can claim any phone number while a
  challenge is open. Shared only with Omni's private environment.
- **The Cloud client secret.** Held by Cloud's backend; D1 keeps only its hash.

### Attackers and mitigations

- **Phishing.** A look-alike site cannot use a passkey for `automagik.si`; browsers
  bind the ceremony to the RP ID. A tested check refuses a look-alike host.
- **Authorization code interception.** Mandatory S256 PKCE for every client; codes
  live 10 minutes and are single use.
- **Open redirect.** Redirect URIs match the seed list exactly, apart from RFC 8252's
  port on IP loopback. Pages never navigate to a query's `redirect_uri`; they follow
  the URL the server returns.
- **CSRF on auth routes.** Better Auth checks the `Origin` against the service origin.
  The WhatsApp status route refuses a foreign `Origin` and `sec-fetch-site: cross-site`.
  The phone challenge cookie is `__Host-`, HttpOnly, Secure, SameSite=Lax.
- **Clickjacking on pages.** `x-frame-options: DENY` on both pages. Pages answer only
  at their routes, so the header is never skipped.
- **Joining someone else's account.** Registration routes strip session cookies and
  the `authorization` header, so a passkey cannot be enrolled into the signed-in
  account. A phone proof never selects the browser's current account.
- **Forged inbound phone events.** Bearer secret compared in constant time; numeric
  sender only; message time inside the challenge life; one D1 batch deduplicates the
  event and enforces 10 events per sender per minute and 3 per challenge.
- **Account-creation abuse.** Without the invite gate, a bare GET to
  `/api/auth/passkey/generate-register-options` writes a user row before any passkey
  exists, and a spread of addresses gets past the 60 per minute limit. The gate
  (Decided 9) refuses registration without a valid, unused admission ticket before any
  row is written; the orphan cleanup removes what an abandoned ceremony leaves.
- **Rate-limit cost.** Every limited request writes a D1 row. A flood costs D1 writes
  even when it is refused.

### Residual risks

- Staff recovery is only as strong as staff's out-of-band check of the person.
  Existing passkeys can still sign in after recovery until the account owner removes them.
  Self-service recovery codes are later work.
- Previously issued JWT access tokens can still be used until their 15-minute expiry.
- Signing-key rotation and re-encryption of stored keys need operator tooling
  before the first rotation. The order and verification steps are written in
  [DEPLOY.md](../../apps/id/DEPLOY.md#credential-rotation).
- The owner must enable Workers Paid, record the D1 location hint, verify
  notifications and complete a Time Travel restore drill on an isolated copy
  before admitting real accounts. D1 restores historical bookmarks in place.
  [Deployment runbook](../../apps/id/DEPLOY.md).
- Leaking `BETTER_AUTH_SECRET` with a D1 copy lets an attacker sign tokens for anyone.
- Presenting an already-rotated refresh token makes the library revoke every refresh
  token that person holds for that client, and the access tokens issued from them, not
  only one rotation family. A replay therefore also ends the person's other sessions on
  the same client; other clients are unaffected. This fails safe, is pinned by a test
  (#1512) and is accepted.
- `offline_access` is granted to the two first-party clients without a consent prompt,
  although OpenID Connect expects `prompt=consent` for it, because those clients skip
  consent by decision. This is accepted for first-party clients only: a third-party
  client must never skip consent.

## Deliveries

Each is one pull request (or a short set) with an independent review. 2 before any
real account; 3 and 4 after 2; 5 after 3.

1. **The service (done).** #1094 (Worker, passkeys, OIDC, D1, seed list), #1118
   (pages and inbound WhatsApp proof), #1377 (passkey site name from a setting).
   *Check:* `bun run test` in `apps/id`: passkey account creation and sign-in, the
   native S256 code flow, JWKS and ID token checks, strict redirects, the phone
   proof, the cross-runtime limiter; the page tests in a real Chromium; each
   mutation in `scripts/mutations.mjs` fails its test.
   *Rollback:* remove the custom domain or the Worker; keep D1 and the secret.
2. **Ready for real accounts (in progress).**
   - In place: invite-only account creation, including a first phone proof
     (Decided 9), checked-in sign-in and consent pages, security headers on
     Worker responses (#1506), a second passkey behind a fresh sign-in, and
     listing and revoking one's own sessions (#1513).
   - In place: the hourly cleanup of eligible abandoned accounts (#1513) and
     pinned token lifetimes with tests for refresh rotation, replay, revocation
     and expiry (#1512).
   - In place: first-deployment configuration for the `id.automagik.si` Custom
     Domain (#1542), Workers Logs with invocation capture off, and the written
     rotation plan for JWT signing keys, `BETTER_AUTH_SECRET` and
     `OMNI_INBOUND_TOKEN`. The runbook covers the paid plan, the D1 location
     decision, restore and alert setup. [DEPLOY.md](../../apps/id/DEPLOY.md).
   - In place: the one-time staff recovery link adds a passkey to the same
     `sub` and ends all of that account's sessions and refresh tokens (Decided 10).
   - Pending: the owner runs the first deployment, records the subscription and
     location decision, verifies both HTTP status alerts, and completes the
     Time Travel drill on a copy before admitting real accounts.
   *Check.* The ID tests cover API and page headers, same-`sub` sign-in with a
   second or recovered passkey, sessions, refresh and cleanup. The owner verifies
   discovery and client sign-in, records alert delivery and compares users,
   passkeys and sessions in the restore drill.
   *Rollback.* Preserve D1 and its matching secret. Before reverting the Worker,
   check which migrations its write paths support. The admission triggers can
   refuse registration and passkey additions from an older Worker.
3. **First client: Cloud web (confidential).** Cloud's real callback in
   `clients.json`; Cloud checks issuer, audience, nonce and PKCE and keys on
   `(iss, sub)`.
   *Check:* a sign-in on `id.automagik.si` end to end; a wrong issuer, audience or nonce
   is refused by Cloud.
   *Rollback:* set the client `disabled: true` and reseed.
4. **Desktop client** (RFC 8252). Secure token storage comes first (RFC 0024 (d);
   the open pull request for #906). Then the desktop signs in through the system
   browser and a loopback redirect.
   *Check:* tokens never written in plain text; a stolen code without the verifier
   fails; sign-out revokes the refresh token.
   *Rollback:* the setting stays off by default.
5. **Hand-off to RFC 0024 (e) multi-user.** Organisations, roles and invitations in
   Cloud, keyed on `(iss, sub)`. Members join a workspace only once RFC 0024 (f)'s
   three preconditions hold: an unforgeable principal channel into DSH, role-filtered
   DSH routes, and the launch token out of the Bots' reach.
   *Check:* RFC 0024's own checks for (e) and (f).
   *Rollback:* workspaces stay owner-only.

## Open questions

Each has a recommendation; the owner's decision is pending.

- **(a) Is the free or self-hosted product one human per instance?** Decided: yes
  (Decided 8).
- **(b) Open sign-up or invite-only?** Decided: invite-only with the runtime Google
  Workspace exception in Decided 9. Admission tickets replace RFC 0024's
  one-use signup links.
- **(c) What does recovery look like?** Decided: a staff recovery ticket now, recovery
  codes later (Decided 10).
- **(d) What is the public name?** Decided: `id.automagik.si` (Decided 4), before any
  product stores a principal.
- **(e) A device-code grant for headless clients?** Recommended: not now. Add it when
  a headless client exists, with its own review.
- **(f) Linking a phone identity to a passkey identity?** Recommended: not now. When
  added, it needs a signed-in passkey session plus a fresh phone proof, and products
  must handle two subjects becoming one.
- **(g) Account deletion and export (EU).** Recommended: a self-service delete that
  removes passkeys, sessions and grants and tells products by a signed event; an
  export of the little the service holds. Needed before the service is opened widely.

## Planned extension (Q1 2027 roadmap)

`id.automagik.si` plans to issue two OAuth grants to replace long-lived static service
keys for autonomous bots and delegated enterprise apps.

- **OAuth Workload Authorization Grant (WAG)** (`draft-carleton-workload-authz-grant`).
  The grant JWT uses the explicit media type `typ="oauth-wag+jwt"` and is exchanged
  using the RFC 7523 `urn:ietf:params:oauth:grant-type:jwt-bearer` grant type. The
  RFC 8707 `resource` parameter binds the resulting access token to its intended
  audience. Access tokens expire within five minutes and cannot be refreshed. The
  exchange rejects replayed `jti` values. A per-tenant issuer or a required signed
  tenant claim enforces strict tenant isolation.
- **Identity Assertion JWT Authorization Grant (ID-JAG / Cross-App Access)**
  (`draft-ietf-oauth-identity-assertion-authz-grant`, an IETF Standards Track draft)
  supports delegated cross-application access for enterprise apps.

Passkey step-up remains mandatory for high-privilege human approvals. Interactive
session sign-in remains Passkey-enforced under this RFC. A dedicated RFC amendment
will specify the full wire contracts, the schema and bounds for the D1 replay store,
and record an independent security review before any runtime implementation begins.

## Superseded text

RFC 0024's identity-provider choice (Pocket ID), its hosting and admin assumptions,
its account provisioning and its signup links are replaced by this RFC. Pointer notes
sit in RFC 0024, RFC 0008 and the RFC 0024 delivery 0 evidence record. RFC 0024's
workspace isolation, product authorization, principal binding, credential protection
and desktop sign-in safeguards still apply.

## Tracking

- #1094, #1118, #1377: delivery 1.
- #906 and its open pull request: secure token storage and system-browser sign-in.

## Links

- [RFC 0024: Automagik Cloud](0024-automagik-cloud.md)
- [RFC 0024 delivery 0 evidence](../cloud/0024-delivery-0-evidence.md)
- [RFC 0008: Platform and web instances](0008-platform-and-web-instances.md)
- `apps/id/README.md`, `apps/id/DEPLOY.md`, `apps/id/PAGES-CONTRACT.md`
- [Better Auth passkeys](https://www.better-auth.com/docs/plugins/passkey),
  [OAuth provider](https://www.better-auth.com/docs/plugins/oauth-provider)
