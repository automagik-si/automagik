# Brain RFC 0106 P1a local evidence

The Worker and tests use Better Auth 1.7.21, workerd through Miniflare and
local D1. The tests generate disposable keys and keep outbound HTTP in the
local harness. Migration `0006_strict_oauth_grants.sql` adds durable grant, access-token
receipt, strict authorization-code ownership, code-replay tombstone state,
and the `strict_grant_on_recovery` trigger.
Arca delivery 2 owns migration 0005.
[Brain RFC 0106](https://git.labs.khal.ai/khal/brain/-/blob/6dcbeced2711ffc092c7cf2df379b74614274d4e/docs/rfcs/0106-automagik-id-login.md) · [Automagik RFC 0032](../../../docs/rfcs/0032-automagik-id.md)

| Item | Local evidence |
| --- | --- |
| 1. Reviewed client policy | Per-client flags replace RFC 0106's Brain client-ID allowlist. The Worker reads `refreshRevocationPolicy` from the reviewed seed file and checks that the resolved client is a seed row. Omission selects RFC 0032. D1 rows with arbitrary policy metadata, unlisted IDs and generated row IDs cannot opt in. The unchanged Desktop and Cloud refresh regression exercises RFC 0032 replay cleanup. [Policy test](../test/client-policy.test.ts) · [RFC 0032 refresh tests](../test/refresh.test.ts) |
| 2. Clients and resources | The native CLI uses the RFC 8252 loopback callback. D1 seeds `urn:automagik:brain:personal:local-device` and `urn:automagik:brain:khal:local-device`, linked individually to `brain-cli` and `brain-device`. Code exchange issues a signed five-minute resource token and refuses unknown resources and Desktop access to either local resource. The Studio test provisions its callback and a generated public JWKS in local D1. [Seed](../clients.json) · [Resource tests](../test/brain-p1a-resources.test.ts) |
| 3. Per-grant rotation and revoke | D1 commits the current refresh pointer, spent marker, successor and access receipt as one batch. Concurrent redemption produces 200/400 and invalidates the winner. Replaying a spent token with a mismatched resource or scope invalidates the successor before request validation or token issuance. Lost-response retry, cross-client refresh and revoke, spent-token logout, and logout racing refresh preserve sibling grants. A failed receipt insert rolls back rotation, including an opaque token write, and retry succeeds. Rejected initial grants publish no tokens and delete provider rows by code digest, including after a receipt write failure, multiple requested resources, a client disabled during issuance, or a concurrent code replay that commits its tombstone before `store.open`. Deterministic barrier tests (across `after-consume`, `before-open` and `after-open` via a test-only wrapper never bundled into runtime) and 10-iteration concurrent exchange-and-replay tests prove both access-only and `offline_access` grants behave safely across D1 orderings: a refused open releases no token, and an opened-then-replayed grant reports `active: false` at grant status while UserInfo refuses its token (and offline refresh fails). Replay state is recorded only for issuer-tracked strict codes: the `verification.delete.before` hook ignores null or non-object verification values (keeping Desktop's `400 invalid_grant` malformed-verification response), resolves the stored `oauthClient` row before applying policy (independently pinned with `strictOAuthCode` unavailable under a generated row), and `recordStrictCode` guards both bounded sweeps and the insert with the row-ownership predicate while `recordCodeReplay` runs unguarded bounded sweeps after the `isStrictCode` gate. Desktop unknown and spent codes and enabled generated rows under a reviewed strict public ID write zero strict rows, leave unrelated cleanup rows untouched even when deletes fail, and preserve their base responses. A strict code replayed by another client still revokes or blocks its grant, and aged `strictOAuthReplay` and `strictOAuthCode` rows are swept in bounded 20-row batches pinned by literal one-hour boundary ages. UserInfo refuses missing-receipt strict JWTs carrying `grant_id` (including after replacing the seed row with an ordinary row under the same client ID), refuses receipt-less `grant_id`-less issuer-signed JWTs via the stored-row `azp` fallback only while the stored row is a strict seed, and refuses missing-receipt opaque strict tokens on both header and form transports, while keeping legitimate Desktop tokens at 200. Staff recovery (driven end-to-end through the passkey recovery endpoints) stamps `strictOAuthGrant.revokedAt` in the same transaction for both access-only and `offline_access` strict grants already open when recovery commits, while preserving earlier revocation timestamps and other accounts' grants. A second isolate reads committed grant state from the same D1. The `test/brain-p1a.ts` response-buffering helper treats only final empty-body statuses `204`, `205`, and `304` as empty responses. [Grant tests](../test/brain-p1a-grants.test.ts) |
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
revision 1. Polling with `after=1` returns an empty list. Responses are marked
`no-store`.

### Concurrent authorization-code replay ordering

In Better Auth 1.7.21, the provider consumes the authorization code before
signing tokens or writing refresh rows, while `openCodeGrant` opens the strict
grant later in the `after` hook. Before the provider deletes a non-expired
authorization-code `verification` row, the `verification.delete.before`
database hook returns early if the parsed value is null or not an object
(leaving malformed-value responses to the provider), resolves the stored
`oauthClient` row for the code's bound `client_id`, and records the code digest
in `strictOAuthCode` only when that stored row satisfies the reviewed strict
seed policy. Inside `recordStrictCode`, the `oauthClient` row-ownership
predicate guards both bounded sweeps as well as the insert. Ordinary-client,
generated-row and unknown codes never run strict maintenance or write to
`strictOAuthCode` (the hook's stored-row policy check is pinned on its own by
confirming a generated row under a reviewed strict public ID still exchanges
successfully when `strictOAuthCode` is unavailable); on a `400 invalid_grant`
`"invalid code"` error, the `after` hook checks read-only whether the digest
exists in `strictOAuthCode` or `strictOAuthGrant` before running
`store.recordCodeReplay` (whose bounded sweeps are unguarded behind that gate),
so ordinary clients write zero strict rows and never
turn a provider 400 into a 503. Because ownership is bound to the issued code
rather than the presenting client, a strict code replayed by another client
still triggers `store.recordCodeReplay`.

To make replay detection independent of request interleaving,
`store.recordCodeReplay` and `store.open` each run as a single atomic
`D1Database.batch` transaction serialized by D1:

1. **Replay commits before `store.open`:** `recordCodeReplay` inserts the
   code digest into `strictOAuthReplay` (`INSERT OR IGNORE`, guarded by
   existence in `strictOAuthCode` or `strictOAuthGrant`) and updates zero
   grants. When the winning exchange subsequently executes `store.open`, its
   `INSERT INTO strictOAuthGrant` checks
   `NOT EXISTS (SELECT 1 FROM strictOAuthReplay WHERE id = ?1)` and inserts
   zero rows (leaving `strictOAuthAccess` empty too). `openCodeGrant` then
   deletes any provider `oauthAccessToken` and `oauthRefreshToken` rows for
   that code digest and answers `400 invalid_grant`, so no grant is opened and
   no tokens are released.
2. **`store.open` commits before replay:** `store.open` inserts the strict
   grant and its access receipt and clears the corresponding `strictOAuthCode`
   row in the same batch. When the replay executes `recordCodeReplay`, the same
   batch inserts the tombstone, stamps `revokedAt` on the existing grant
   (`WHERE revokedAt IS NULL`, keeping one terminal invalidation at revision 1
   across repeated replays), and marks matching provider token rows revoked.
   The winner's grant reports `active: false, revision: 1` at `grant-status`,
   `grant-invalidations` reports revision 1, `UserInfo` refuses the access
   token on both Authorization header and POST form body, and refresh returns
   `invalid_grant`.

Both `recordStrictCode` and `recordCodeReplay` sweep `strictOAuthReplay` and
`strictOAuthCode` rows older than one hour (Better Auth's 600s code lifetime
plus a 50-minute margin) in bounded 20-row batches (`DELETE ... WHERE rowid IN
(SELECT rowid FROM ... WHERE at < ? LIMIT 20)`). A client-authentication error
fails before code consumption, never reaches the `invalid code` replay path,
and leaves the grant active.

`POST /api/auth/oauth2/revoke` resolves the claimed client's policy and
authenticates once on the selected path, including for `private_key_jwt`.
For strict clients, a current or spent refresh credential can revoke its
grant, as can a current access credential. An unknown or other-client token
returns the RFC 7009 `{}` response. A strict client presenting a spent
Desktop token leaves both of its own grants refreshable.

Invalidation is authoritative in D1. UserInfo checks the strict grant for
access tokens in the Authorization header and POST form body. On a missing
receipt, JWTs carrying the issuer-reserved `grant_id` claim are refused with
`401 invalid_token` even if the original seed row was replaced by an ordinary
row under the same client ID; receipt-less JWTs without `grant_id` resolve
`azp` against the stored `oauthClient` row and are refused when
that stored row is a strict seed (while delegating to the provider for ordinary
or generated rows), and opaque
tokens resolve their `oauthAccessToken` owner by digest to refuse strict-owned
tokens while preserving provider delegation for ordinary clients such as
Desktop. Resource servers need the online status check to stop accepting
still-unexpired JWTs.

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
  Sweeping expired `strictOAuthAccess` rows and defining a retention policy for
  persistent grant history are left for a follow-up.

## Dev merge and gate baseline

- **Base and merge**: merged pinned `dev` (`ba8fb836fb5b6cc6baab4f229875b99368e0dda6`,
  carrying RFC 0032 delivery 2 `#2284` and `#2285`) into `feat/id-brain-p1a` via merge
  commit `b96ac51d6392a067140df28cbd2a33fc22e15ef1` (no runtime changes beyond resolving
  the import conflicts in `src/auth.ts` and `src/index.ts`).
- **Migrations**: `0001`–`0006` apply cleanly in order on a fresh D1 database;
  `0005_staff_recovery.sql` remains byte-identical to `ba8fb836` and shares no table,
  index, or trigger names with `0006_strict_oauth_grants.sql`.
- **`apps/id` gate** (Better Auth 1.7.21): `bun install --frozen-lockfile`, `bun run check`
  (`tsc --noEmit`), and `ID_PAGES_BROWSER=required bun run test` (with Playwright's
  `chromium_headless_shell-1243`) passed all 13 test files: **257 passed, 2 skipped (259 total)**
  (the 2 skips are the optional `ID_PAGES_SHOTS` capture/recording tests in `pages.test.ts`).
  The `test/brain-p1a.ts` response-buffering helper limits empty-body handling to final
  statuses `204`, `205`, and `304`.
- **Repo root gate**: `bun run check` produced the exact same result on pinned `dev`
  `ba8fb836f` and current head — **943 pass, 22 skip, 158 fail** across 1123
  tests / 51 files, identical 158-entry `(file, test name)` failing multiset
  (SHA-256 `230fb75e69fcd899bfb23646d740ccba8cf75def32116c2a21ca8317ea383ee2`), zero
  head-only failures. `bun scripts/marketplace.ts check` passed separately
  (`marketplace: 7 plugins ok`).
- **Delivery-2 staff recovery**: none of delivery 2's paths breaks P1a's
  `verification.delete.before` hook, strict UserInfo enforcement, or signed
  `sign_in_method` claim. Migration `0006_strict_oauth_grants.sql` adds
  `strict_grant_on_recovery` (`AFTER INSERT ON admission_ticket WHEN NEW.purpose = 'recover'`)
  to stamp `strictOAuthGrant.revokedAt = unixepoch()` where `userId = NEW.userId AND revokedAt IS NULL`
  in the same transaction as `0005`'s `admission_on_recovery` trigger. End-to-end staff
  recovery regression tests (`test/brain-p1a-grants.test.ts`) confirm that pre-existing
  strict grants in both profiles (`access-only` and `offline_access`) report
  `{ active: false, revision: 1 }` on a fresh `grant-status` check, return the revision-1
  event from `grant-invalidations?after=0` and `[]` from `after=1`, fail `UserInfo`
  (`401 invalid_token` on header and form transports), and fail offline refresh
  (`400 invalid_grant`), while preserving earlier revocation timestamps and other accounts'
  active grants. **Scope note:** this trigger and its regression tests cover strict grants
  already open when recovery commits; a grant opened concurrently while recovery is
  committing is not covered here and no in-flight cutoff is claimed.
