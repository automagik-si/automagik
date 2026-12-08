# Brain RFC 0106 P0 evidence

The spike uses disposable workerd instances through Miniflare, local D1 and
synthetic users and keys. It exercises the pinned ID Worker and a separate
stock Better Auth fixture. The grant and resource prototype is loaded only
by Vitest. The assigned Automagik base is `96982af90f2adf663bb2eca2f21b05aeec8487d3`.
The Brain RFC file read from `origin/dev` matches merged commit
`72f99b9c1ffa9da42826f00768c7f4ebdd36d2e2`. [Brain RFC 0106](https://git.labs.khal.ai/khal/brain/-/blob/72f99b9c1ffa9da42826f00768c7f4ebdd36d2e2/docs/rfcs/0106-automagik-id-login.md) · [Automagik RFC 0032](../../../docs/rfcs/0032-automagik-id.md)

## 1. Better Auth 1.7.21 and 1.7.29

Both pins expose the required OAuth primitives. The spike recommends a
reviewed upgrade before enabling Brain's device grant because 1.7.29
moves DPoP validation ahead of device-code consumption. This ordering
difference is source evidence. The additional device-proof experiment
was left unrun. The upgrade still needs Brain-specific grant storage,
approval binding and step-up integration. The upstream release also makes
verification creation and update results nullable when hooks prevent a write.
Keep the deployed package and checked-in migrations pinned while reviewing
the candidate and its schema. [1.7.21 source](https://github.com/better-auth/better-auth/tree/b237924729d9a3e1e27c6d197291b1859de710d7) · [1.7.29 device provider](https://github.com/better-auth/better-auth/blob/1e479e3ef6690fac21e8e17b81eef2794c808d60/packages/oauth-provider/src/device-code.ts#L143-L221) · [1.7.29 release](https://github.com/better-auth/better-auth/releases/tag/v1.7.29)

| Capability | D1 evidence and boundaries |
| --- | --- |
| Passkeys and admission | The real Worker exercises enrollment, authentication, challenge single use, RP/origin checks, fresh-session addition, ticket reuse refusal and recovery after falling between writes. The isolated stock passkey fixture confirms a committed credential can survive a failed session insert. The production authenticator and staging admission signer flows remain pending. [Passkey tests](../test/service-passkeys.test.ts) · [Authentication tests](../test/service-oauth.test.ts) · [Admission tests](../test/service-accounts.test.ts) · [Stock tests](../test/brain-p0-stock.test.ts) |
| Inbound WhatsApp | Real Worker tests exercise opt-in, ticket gating, separate subjects, duplicate and time-window handling, and durable limits. Application-owned D1 failures show the inbound batch rolls back verification and its counters together. When account creation commits and session insertion fails, a fresh phone proof signs into the surviving account. [Worker tests](../test/service-worker.test.ts) · [Account tests](../test/service-accounts.test.ts) · [Handler](../src/whatsapp.ts) |
| OAuth 2.1 and OIDC | The real Worker exercises discovery and exact signed issuer, public and confidential S256, code exchange, JWKS, ID tokens, UserInfo and revocation. The stock fixture adds authenticated introspection. Auth code and login challenge duplicates each yield at most one successful issuance on local D1. The ID Worker currently exposes a narrower route set and the stock claims callback lacks the authorizing session ID. [OAuth tests](../test/service-oauth.test.ts) · [Stock tests](../test/brain-p0-stock.test.ts) · [Provider ID token](https://github.com/better-auth/better-auth/blob/1e479e3ef6690fac21e8e17b81eef2794c808d60/packages/oauth-provider/src/token.ts#L334-L427) |
| Refresh and revocation | The current Worker retains RFC 0032's broad per-user/client replay cleanup. Both pins have separate rotation-marker and successor writes. Per-grant behavior is evidenced by the test-only store below. [Refresh tests](../test/refresh.test.ts) · [Upstream refresh](https://github.com/better-auth/better-auth/blob/1e479e3ef6690fac21e8e17b81eef2794c808d60/packages/oauth-provider/src/token.ts#L613-L784) · [Upstream revoke](https://github.com/better-auth/better-auth/blob/1e479e3ef6690fac21e8e17b81eef2794c808d60/packages/oauth-provider/src/revoke.ts#L186-L254) |
| Device and resources | The stock fixture exposes RFC 8628 discovery, token exchange, linked RFC 8707 audiences and refresh with `offline_access`. An omitted code-flow resource yields an opaque token. Wrong link, conflicting code audience and refresh widening are refused. Stock approval has no verified approval-time key or org binding. [Stock tests](../test/brain-p0-stock.test.ts) |
| DCR and CIMD | DCR exists in both pins and was enabled only in the fault fixture. The deployed route is refused. Both source pins have an optional CIMD plugin with application-controlled metadata fetching. It is absent from the Worker and network fetching was outside the spike. [Worker configuration](../src/auth.ts) · [Worker route allowlist](../src/index.ts) · [1.7.21 CIMD](https://github.com/better-auth/better-auth/blob/b237924729d9a3e1e27c6d197291b1859de710d7/packages/cimd/src/index.ts) · [1.7.29 CIMD](https://github.com/better-auth/better-auth/blob/1e479e3ef6690fac21e8e17b81eef2794c808d60/packages/cimd/src/index.ts) |
| RFC 9728 | Both pins contain an MCP protected-resource metadata builder. Its issuer-coupled defaults are source-only evidence. Brain still needs metadata and challenges on its own resource origin. Interop remains in P2f. [1.7.21 MCP plugin](https://github.com/better-auth/better-auth/blob/b237924729d9a3e1e27c6d197291b1859de710d7/packages/mcp/src/plugin.ts) · [1.7.29 MCP plugin](https://github.com/better-auth/better-auth/blob/1e479e3ef6690fac21e8e17b81eef2794c808d60/packages/mcp/src/plugin.ts) |
| Workloads | The temporary fixture exercises `client_credentials` and static-JWKS `private_key_jwt`. Both published test keys work during overlap. It refuses repeated assertion IDs, public or disabled clients, the wrong resource and a scope above the workload ceiling. Live workload registration and CI federation remain pending. [Stock tests](../test/brain-p0-stock.test.ts) |
| Organizations | The ID Worker's org routes return 404. In the temporary stock fixture, failed invite acceptance can restore the invitation to pending while a membership row survives. A failed multi-write org deletion leaves the org and invitation while losing the member. Failed DCR link insertion leaves the client row. The enabled passkey and phone recovery tests exercise the Worker separately. Brain invite concurrency and membership administration belong to Brain. [Stock tests](../test/brain-p0-stock.test.ts) · [D1 adapter](https://github.com/better-auth/better-auth/blob/1e479e3ef6690fac21e8e17b81eef2794c808d60/packages/kysely-adapter/src/dialect.ts#L185-L198) |

## 2. Refresh, replay and revocation

The unchanged RFC 0032 regression `reusing a rotated refresh token revokes
every refresh token of that user and client` verifies Desktop-wide
revocation and a surviving Cloud refresh. The stock P0 tests observe a
failed successor write return 500 with a committed rotation marker. A
subsequent refresh with the spent credential fails and the other Desktop
grant is also refused. In the pinned run, concurrent stock refresh returned 200/400,
left zero refresh rows and returned 400 for both the successor and the
sibling. The CAS path and the replay path can leave different state under
other orderings. These outcomes do not satisfy Brain's isolation requirement.
[Refresh tests](../test/refresh.test.ts)

The test-only storage path selects the reviewed class after resolving the
persisted client. A duplicate refresh returns 200/400, advances one
generation and marks the grant revoked. The winning refresh returns 400
on subsequent use and its still-valid signed JWT returns 401 at online
admission. A same-subject sibling remains renewable. A lost response and
immediate retry also ends the affected grant. Revocation via a spent
credential returns 204 and ends its successor. Revocation before refresh
returns 204/400 with generation zero. When refresh wins the interleaving,
revocation succeeds and subsequent use of the successor fails. Membership
disablement blocks refresh and admission. A failed successor insert
returns 503 with the original generation and credential intact; retry
works after fault removal. A legacy client selects the fixture's legacy
dispatch marker, while the unchanged integration regression exercises the
actual legacy handler independently.
[Grant prototype](../test/p0/store.ts) · [Policy tests](../test/brain-p0.test.ts)

The smallest integration is a Brain-client storage extension with a stable
grant ID, durable spent-token lookup and D1 batches for the revoke marker
and rotation writes. Refresh and revoke should share the same authenticated
grant predicate. Immediate access cutoff requires an authoritative
grant-status check on the resource. Production routing, retention and
invalidation delivery are pending.

## 3. Device approval and exchange

Stock returns a single OAuth redemption and an OAuth refresh credential
with `offline_access`. It issues a bearer grant in the optional-proof
fixture. Its preview and approval carry no pinned key or org. The stock
concurrent approvals can both report success when they read the pending
row before either write. The underlying update has no pending-state
predicate. [Stock tests](../test/brain-p0-stock.test.ts) · [Upstream approval](https://github.com/better-auth/better-auth/blob/1e479e3ef6690fac21e8e17b81eef2794c808d60/packages/better-auth/src/plugins/device-authorization/routes.ts#L895-L950)

The prototype validates signed synthetic proof, then pins the thumbprint,
client, org, exact resource and scope. It reports one success for two
approvals (204/400) and one for two exchanges (200/400). Missing proof and
changed keys, org, audience or scope are refused. Remaining valid inputs
work after those refusals. The proof-key and resource binding persist
through rotation. Expired approved and pending codes are removed.
An injected cleanup-write fault rolls back the grant, refresh row and code
deletion together. The eventual device plugin needs to verify standard
DPoP at creation, bind the displayed context atomically at approval and
consume the code with the grant issuance transaction. The synthetic proof
format and fixture-supplied approver identity are local test inputs.
[Device policy tests](../test/brain-p0.test.ts) · [Prototype worker](../test/p0/worker.ts)

## 4. Local resource and foreground step-up

With one local audience and unchanged client-resource links, two new
installations receive distinct grants and keys. An enrolled peer, instance,
lane and matching device proof receive 204 at the simulated local boundary.
Missing enrollment, wrong peer, instance, lane or key receive 401. The
remote policy returns 401 for the local audience even with a separately
verified valid device proof. This is a local policy model. The fixture
supplies a peer identity and uses Miniflare dispatch. The actual Unix socket
and kernel peer credentials, real Brain remote ingress, and two-machine
enrollment still require integration evidence.
[Local resource test](../test/brain-p0.test.ts)

The real Worker test reaches the loopback callback through code + S256
after `prompt=login` and `max_age=0`. Both stored and skipped consent
require fresh passkey verification. The signed token has the verified subject,
nonce and fresh whole-second `auth_time`. The namespaced method claim is
absent. A separate signed-token policy test requires the passkey method,
subject, one-use nonce and exact action, refuses phone, device and refresh
proofs, allows five seconds of backward clock tolerance, refuses six,
allows a nonce at 299 seconds and refuses it at 300. Concurrent nonce use
returns 204/401. Connecting the verified authorizing session to a signed
method claim and exercising the composed flow remains pending.
[Real Worker flow](../test/service-oauth.test.ts) · [Nonce policy test](../test/brain-p0.test.ts)

## 5. Durable rate limits

The ID Worker test spends 60 requests from one synthetic IP in the first
workerd instance. The second returns 429 for that IP and 200 for a
different IP, with D1 counts of 60 and 1. The feature fixture also tests
the default 60-request device-code and 20-request token buckets using
two runtimes and an independent address. The inbound phone tests cover
sender and challenge buckets plus atomic rollback. These checks are
sequential across isolated runtimes and use fixture ingress headers.
Hosted ingress behavior and contention measurements remain pending.
[Service rate tests](../test/service-worker.test.ts) · [Inbound rollback test](../test/service-accounts.test.ts) · [Device and token rate tests](../test/brain-p0-stock.test.ts)

## Re-running the comparison

The normal ID suite tests the libraries from the committed lockfile.
The 1.7.29 comparison was a focused run of 139 tests. It did not run
`pages.test.ts`.
For the candidate comparison, use a scratch archive of this commit,
change the three Better Auth versions in its ID manifest to 1.7.29 and
install there. The stock fixture generates an isolated plugin schema in a
temporary in-memory compiler and runs the resulting SQL on local D1. The
existing Worker suite exercises the checked-in migrations. A compatible
Chromium binary can be selected with `ID_PAGES_CHROME`. The ID manifest and
CI job declare `bun run check` and `bun run test`, without a lint script.
Use the repository's capped runner and full-suite lock for the aggregate
gates. The submission report records the executed commands, exit codes,
counts and any failures.
