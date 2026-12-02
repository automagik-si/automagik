# Brain RFC 0106 P1a local evidence

The Worker and tests use Better Auth 1.7.21, workerd through Miniflare and
local D1. The tests generate disposable keys and keep outbound HTTP in the
local harness. Migration `0006_strict_oauth_grants.sql` adds durable grant and
access-token state. Arca delivery 2 owns migration 0005.
[Brain RFC 0106](https://git.labs.khal.ai/khal/brain/-/blob/6dcbeced2711ffc092c7cf2df379b74614274d4e/docs/rfcs/0106-automagik-id-login.md) · [Automagik RFC 0032](../../../docs/rfcs/0032-automagik-id.md)

| Item | Local evidence |
| --- | --- |
| 1. Reviewed client policy | Per-client flags replace RFC 0106's Brain client-ID allowlist. The Worker reads `refreshRevocationPolicy` from the reviewed seed file and checks that the resolved client is a seed row. Omission selects RFC 0032. D1 rows with arbitrary policy metadata, unlisted IDs and generated row IDs cannot opt in. The unchanged Desktop and Cloud refresh regression exercises RFC 0032 replay cleanup. [Policy test](../test/client-policy.test.ts) · [RFC 0032 refresh tests](../test/refresh.test.ts) |
| 2. Clients and resources | The native CLI uses the RFC 8252 loopback callback. D1 seeds `urn:automagik:brain:personal:local-device` and `urn:automagik:brain:khal:local-device`, linked individually to `brain-cli` and `brain-device`. Code exchange issues a signed five-minute resource token and refuses unknown resources and Desktop access to either local resource. The Studio test provisions its callback and a generated public JWKS in local D1. [Seed](../clients.json) · [Resource tests](../test/brain-p1a-resources.test.ts) |
| 3. Per-grant rotation and revoke | D1 commits the current refresh pointer, spent marker, successor and access receipt as one batch. Concurrent redemption produces 200/400 and invalidates the winner. Replaying a spent token with a mismatched resource or scope invalidates the successor before request validation or token issuance. Lost-response retry, cross-client refresh and revoke, spent-token logout, and logout racing refresh preserve sibling grants. A failed receipt insert rolls back rotation, including an opaque token write, and retry succeeds. Rejected initial grants publish no tokens and delete provider rows by code digest, including after a receipt write failure, multiple requested resources, or a client disabled during issuance. A second isolate reads committed grant state from the same D1. [Grant tests](../test/brain-p1a-grants.test.ts) |
| 4. Signed method and original auth time | The 1.7.21 OAuth-provider ID-token contributor reads the authorizing session by `sessionId` and subject. It signs `https://id.automagik.si/sign_in_method` for a recognized code-exchange ceremony. Tests prove that passkey registration without user verification creates neither a passkey nor a session, and that authentication without user verification creates no new session. They also verify the Studio assertion flow and original `auth_time`, fresh CLI step-up with both stored and skipped consent, authorization-code single use, the WhatsApp method, and absence of the sign-in method and nonce from a refresh ID token. [Method tests](../test/brain-p1a-sign-in-method.test.ts) |
| 5. Durable rate limits | Each new route permits 30 requests in the existing 60-second database limiter window. The test races 35 calls in one isolate, observes 30 successes and five 429s, then checks the limit in a peer isolate sharing D1. A different IP and the second route have independent buckets. [Rate test](../test/brain-p1a-rate.test.ts) |

## Grant endpoints

`GET /api/auth/oauth2/grant-status?grant_id=<id>` and
`GET /api/auth/oauth2/grant-invalidations?grant_id=<id>&after=<revision>`
take an unexpired access token issued for that exact grant in the
`Authorization` header. The token response includes the grant ID, and resource
JWTs carry a signed `grant_id`. D1 stores the access-token digest and grant
association. A cookie, grant ID or bearer from another grant returns 401.
Status reports `active` and the grant revision. Revocation and detected
refresh or authorization-code replay commit one terminal invalidation at
revision 1. The 1.7.21 after hook receives the provider's `invalid code`
`invalid_grant` and records revocation for an existing strict grant with or
without offline access. A client-authentication error leaves the grant active.
Polling with `after=1` returns an empty list. Responses are marked `no-store`.

`POST /api/auth/oauth2/revoke` resolves the claimed client's policy and
authenticates once on the selected path, including for `private_key_jwt`.
For strict clients, a current or spent refresh credential can revoke its
grant, as can a current access credential. An unknown or other-client token
returns the RFC 7009 `{}` response. A strict client presenting a spent
Desktop token leaves both of its own grants refreshable.

Invalidation is authoritative in D1. UserInfo checks the grant for access
tokens in the Authorization header and POST form body. Resource servers
need the online status check to stop accepting still-unexpired JWTs.

## Provisioning and pinned behavior

- Studio's reviewed callback and public JWKS are due at the owner
  provisioning stop. Without them the seed keeps its D1 client disabled.
  The reviewed CLI row has `disabled: true` until that stop. The test
  harness enables it explicitly in disposable D1 and separately checks
  the untouched seed. The native device client has reviewed resource
  links and stays disabled until the separately scoped device grant is available. Remote MCP and
  workload rows require their reviewed callbacks, keys, scopes and remote
  resource links. The two proposed local audience identifiers require
  owner mapping to the actual org IDs.
  [Seed and resource tests](../test/brain-p1a-resources.test.ts) · [README](../README.md)
- For code exchanges that request both `openid` and a protected resource,
  1.7.21 adds the provider's UserInfo audience alongside the resource.
  The protected-resource-only profile issues an exact single audience.
  The CLI test verifies the signed ID-token step-up proof in the combined
  flow. A strict single-audience access token from that same OIDC exchange
  remains a provider integration gap.
- This receipt covers the local issuer and a pull interface for grant
  invalidations. Brain-side nonce consumption, protected-socket approval,
  membership and resource-server admission, push delivery, hosted
  provisioning, staging and rollout belong to the coordinated phases.
  Persistent grant history still needs an issuer retention policy.
