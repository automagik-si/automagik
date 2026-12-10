# RFC 0055: ae/2 facts and am task claim leases

| Field | Value |
|---|---|
| Status | Proposed |
| Milestone | none (ships outside the five milestones) |
| Lanes | none here (docs); meter (3.N.P, RFC 0017) for `ae-schema` and the ingest; herdr (3.N.P) for am's writers and the leases (am carries byte copies, `scripts/am-copies.mjs`) |
| Created | 2026-12-10 |

## Summary

Two linked pieces, settled here before any code. First, `ae/2`: about eight kinds of small,
immutable facts that am writes while it runs a task (a task bound to a branch, a lease taken,
renewed or released, a worker started or ended, a gate result, a monitor refusal or override),
typed by a new serde-only `ae-schema` crate and ingested by `usagemeter sync` beside the `ae/1`
hourly rollups, which stay as they are. Second, task claim leases in am: one lease per task,
30 minutes long, renewed while its worker takes turns, released when the worker cannot go on, and
fenced by an epoch, so a stale worker is stopped before a new one is given the task and its push
is refused. The lease lives in herdr-core's versioned document store (`doc.get`/`doc.set`).

## Motivation

The owner approved both pieces on 2026-12-10 (#2543: Job 67, D1 action B and D4). The gaps they
close, as the code stands on `dev` today:

- **The meter knows calls, not tasks.** It keeps per-call evidence and hourly `agent.usage` rows
  (`ae/1` revision 3, `meter/usagemeter/src/store.rs`) and joins them to launches through Herdr's
  workers ledger (RFC 0021, `ledger.rs`). Nothing records when a task was queued, who held it, how
  often its gate ran or passed, or why a worker stopped. The ledger's `end` row says that a launch
  ended (`replaced`, `finished`, hc's reason and exit), never whether its restart threshold was
  reached.
- **Two workers can work one task.** `am worker` refuses a second writer only while the first is
  live in the same worktree, and a task's worker name (`<id>-<role>`) only while a live terminal
  holds it (`automagik-herdr.mjs`, the per-worktree lock). A worker that stalls at a rate limit or
  a sign-in still holds the task in practice; one started on another branch is not refused at
  all; and a worker that outlived its replacement can still push.

## What exists and what is new

| Piece | Exists today | New here |
|---|---|---|
| Reading files by offset | `scan.rs`: each harness log is read from its saved offset in the `files` table (device, inode, size, mtime, a hash of its first 4 KiB, `head_skip`); only complete lines move the offset; a changed inode or head, or a shrink, re-reads from the start and the `seen` table absorbs the repeats. | A `facts` source on the same path. |
| Herdr's ledgers | `workers.jsonl` and `attach.jsonl` under an app home's `automagik-herdr/`, 0600, one `O_APPEND` line per row (`workers.js` `startRow`, `sessionRow`, `endRow`, `pr` rows). The meter reads them whole each sync, at most 16 MiB each, refusing a group- or world-writable file (`ledger.rs`). | Nothing changes in either ledger. |
| `ae/1` | `usage` rows and the `ae_usage` view (envelope: `schema`, `id`, `type`, `ts`, `actor`, `work`, `trust`, `data`, `idempotency_key`). | Nothing: `ae/1`, its view, the `herdr-meter` doc and query contract 1 stay as they are. |
| Worker start and end | `am worker` (start row, labels `worker.of`, `task`, `task.project`, `task.lead`, `branch`, `worker.role`), `am worker done` (report, then retirement), `am worker kill`, the sweep's `finished` end rows. | Facts written beside them; the lease claim and release. |
| Blocked, rate limit, sign-in | hc's `Terminal.status` (`state` idle, working, done, blocked or error; `kind` permission, question or auth when the program says), `turn` (goes up each time the status leaves `working`); `dialog.js` `pendingDialog` and `rateLimitDialog` (Claude Code's dialog, #1557). | A screen match for a sign-in stall when the program does not report `auth`. |
| Restart threshold | `restartAt` (#1556), context tokens, for seats: a main bot defaults to 250 000, a member has none, a worker has none. | A worker's threshold (question 3). |
| Versioned documents | herdr-core 0.1.20's API has `doc.get` (value and version, 0 when never written) and `doc.set` (writes only when the given version still matches, else `conflict`; at most 1 MiB; null deletes the value and keeps the version; persisted atomically; emits a `doc` event; `on` selects a linked machine). The `hc` CLI has no `doc` verb (`hc --help`, `hc --skill`): both are reached through `hc connect`, JSON-RPC over stdin. The meter already does (`hc.rs` `doc_get`, `doc_set`, `doc_put`, for the `herdr-meter` doc); am reads only (`docGet.mjs`, `automagik-herdr doc get`). RFC 0044's proxy refuses `doc.*` from a proxied pane (`hcProxy.md`). | am's first `doc.set`; one proxy allowance (question 5). |
| Push checks | None: am installs no git hook. | A per-worktree `pre-push` check. |

## Design

### (a) The facts, and who writes each one

Every fact is written by am, at the moment its event happens, never reconstructed later. No fact
holds a span, a prompt, a tool argument, a screen, an error text, a session id, a path or a pull
request's title. Forge facts (pull request, CI, review, merge) are not written: a reader joins them
on read, from the forge, as `am watch` and genie already read it; the meter never opens the
network (RFC 0018).

| Type | Written by, when | `data` |
|---|---|---|
| `task.bound` | `am worker --task`, once the worker's terminal exists | `issue` (number, or null), `queued_ms`, `role` |
| `lease.claimed` | the claim, after its `doc.set` succeeded | `epoch`, `expires_ms`, `resume` (true when the same launch takes back its own released or expired lease, (c)), `fenced` (the launch stopped first, or null) |
| `lease.renewed` | the lease pass, after its `doc.set` succeeded | `epoch`, `expires_ms`, `turn` |
| `lease.released` | the release, after its `doc.set` succeeded | `epoch`, `reason` (`done`, `blocked`, `rate_limited`, `sign_in`, `restart_threshold`, `ended`, `by_lead`) |
| `worker.started` | `am worker`, beside its start row | `agent`, `model`, `template` (as the start row has them) |
| `worker.ended` | the end row's writers and `am worker done` | `how` (`done`, `blocked`, `replaced`, `finished`, `fenced`), `exit_code`, `signal`, `restart_threshold` (true, false, or null when the launch had none) |
| `gate.result` | `am gate record`, run by the worker after its gate | `pass`, `check` (a keyed digest of the gate's command words), `head` (the commit tested), `duration_ms`, `tests` (count, or null) |
| `monitor.blocked`, `monitor.overridden` | the am monitor that refused a worker's step, or saw the person let it through | `monitor` (`hc_guard`, `hc_kill`, `hc_proxy`), `step` (the refused method or verb name only) |

The envelope is `ae/1`'s, with three changes: `schema` is `ae/2`; `launch` names the launch
(`core`, `terminal`, `created_ms`, RFC 0021's key); and `work` adds `task` (Genie's id) beside
`repo` and `branch`. `actor` carries `bot`, `role`, `harness` and `machine`, frozen at launch as
the start row has them. `trust` is `am` for every fact am observed itself, and `agent` for
`gate.result`, which the worker reports about its own run. `id` is a hash of the fact's own
identity (its type, its launch key or task, and its epoch, turn or time), so an append retried
after a crash makes the same id and the meter counts it once. `ts` is the event's time in
milliseconds, UTC.

A monitor that runs inside a sandboxed pane cannot reach the app home and writes nothing: a
`monitor.*` fact only comes from a monitor that runs outside the agent's sandbox (the proxy
does; the PATH guards do only in an unsandboxed pane). Refusals by the agents' own classifiers
(Claude Code's auto mode, Codex's reviewer) are not seen by am and are out.

### (b) The file and how `meter sync` reads it

am appends each fact as one JSON line, one `O_APPEND` write, to
`<app home>/automagik-herdr/facts/ae2-<YYYY-MM-DD>.jsonl` (the UTC day of `ts`), in the same app
home its workers ledger row goes to; the folder is 0700 and each file 0600, as the ledger.
A file per day keeps every file small, lets the meter read only what is new, and lets old days be
removed whole. am removes a day's file 90 days after it closes (RFC 0018's evidence window);
nothing else deletes one.

`usagemeter sync` gains a `facts` source that reuses `scan.rs` unchanged: it discovers the day
files under the global app home and every project app home the ledger resolver has loaded (the
`files` rows remember a folder once seen), never following a symlink, refuses a group- or
world-writable file as the ledger rule does, reads from the saved offset, parses complete lines
only, and skips a line over the line cap or one `ae-schema` rejects (counted in the source's
health, never stored). Each accepted fact goes into a new `fact` table, keyed by its `id`,
`INSERT OR IGNORE`, in the same transaction that moves the file's offset, so a killed run keeps a
chunk whole or not at all and a re-read adds nothing. The table and two `meta` keys
(`facts_from_ms`, `facts_through_ms`) are added in place at schema 3 by `sync` alone, as
`outcomes/record.rs` did; a read never adds them, and an older meter never sees them. Before
`facts_from_ms` a window is `partial`; unknown is never 0.

The rollups do not change: a fact adds no tokens and re-tags no `usage` row. A new read-only,
fork-and-exit report, `usagemeter tasks`, joins facts by task (time from queue to claim to first
green gate, gate runs and passes, releases by reason, workers per task) on the query's read-only
open, as `outcomes` does; it is not contract 1 and adds no envelope field. genie reads the `fact`
rows through it or the `ae-schema` types.

### (c) The lease record and its states

One herdr-core document per task, on the core of the machine that runs `am worker`, named
`am-lease-<h>`, where `h` is the first 32 hex digits of SHA-256 over the repository's remote name,
a newline and the task id (no path, no machine). Its value:

`{ "v": 1, "repo", "task", "issue", "branch", "epoch", "state": "held" | "released",
"holder": { "core", "terminal", "created_ms", "bot", "turn" }, "queued_ms", "claimed_ms",
"renewed_ms", "expires_ms", "released": { "reason", "ms" } | null }`

The document's own version is the compare-and-set token; `epoch` is the fencing token, and it
goes up only when the holder changes. A lease document is never deleted (`doc.set` null would
lose the epoch); a released lease keeps its epoch.

| From | Event | To | Rule |
|---|---|---|---|
| none (version 0) | claim | held, epoch 1 | `doc.set` at version 0. |
| held, not expired | claim by another launch | refused | `am worker --task` stops with the holder's address and expiry. |
| held | renew | held, same epoch, `expires_ms` = now + 30 min | Only the lease pass writes it, for the holder's launch, when the holder's `turn` rose since the last renewal or its status is `working`. |
| held | release | released, same epoch | Reasons in (a). `done` and `blocked` from `am worker done`; `rate_limited`, `sign_in`, `restart_threshold` and `ended` from the lease pass; `by_lead` from `am lease release`. |
| held, expired | (no write) | expired | Derived from `expires_ms`; nothing is written when a lease expires. |
| released or expired | claim by the same launch | held, same epoch | A resume: the pane that held it is working again and no one else took the task (`resume: true`). |
| released or expired | claim by another launch | held, epoch + 1 | Only after the previous holder's launch is confirmed ended, (d). |

Every write is `doc.get`, a decision, then `doc.set` at the version read; a `conflict` re-reads
and decides again, at most five times, as the meter's `doc_put` does. Each transition's fact is
appended only after its `doc.set` returned. The expiry compares wall clocks of one machine, since
every lease is read and written by am on the core's own machine.

The lease pass is `am lease pass`, run every 5 minutes by a timer installed with the ones that
run `am restart --due` (a timer, never a resident process). For each held lease on this core it
reads the holder's terminal (`terminal.get`): renews on a turn; releases on `rate_limited`
(`rateLimitDialog`), `blocked` (status `blocked` with kind permission or question, or
`pendingDialog`), `sign_in` (status `blocked` with kind `auth`, else a sign-in screen match),
`restart_threshold` (question 3) or `ended` (the terminal finished, or its address now holds a
newer terminal).

### (d) What stops a pane, and when

Only a claim stops a pane, and only one: the launch the lease names as its holder, when the lease
is released or expired and another launch is about to take epoch + 1. The claim reads the holder's
terminal with `terminal.get`; when it is live with the same `created_ms`, it kills it, waits for it
to show finished, and reads it again; only then does it write epoch + 1. A terminal whose address
now holds a newer terminal, or that hc lists as finished, needs no stop. When the stop cannot be
confirmed (the kill fails, the terminal does not finish within 30 seconds, or the holder is on a
machine hc cannot reach), no epoch is granted and the claim stops with the reason; the task waits
for the lead. The stopped launch gets a `worker.ended` fact with `how: fenced`, and its end row as
the CLI writes for `replaced`. Releasing a lease never stops its pane: a worker paused at a rate
limit keeps its session until someone else claims its task. hc has no conditional kill; the read
before and after the kill is how a reused address is told apart (the same rule as `am worker kill`).

### (e) How the push check learns the epoch

When a claim succeeds, am writes `automagik-lease.json` (`repo`, `task`, `epoch`, the holder's
`core`, `terminal`, `created_ms`) into the worktree's own git directory (`git rev-parse
--git-dir`, `.git/worktrees/<name>/` for a linked worktree), which is never part of the tree and
never committed, and points that worktree's `core.hooksPath` at am's hook folder through
per-worktree config (question 4). Its `pre-push` runs `am lease check`, which reads the lease
document and refuses the push unless the lease is held, not expired, at that epoch, and held by
the pane the hook runs in (`HC_TERMINAL_ID` and the core's `created_ms` for it). It then runs the
repository's own `pre-push`, if any, so no existing hook is lost. A push from a worktree with no
lease file is not checked.

This is a guardrail, not a boundary: `git push --no-verify`, or a push from outside the
worktree, skips it. The fence that holds is (d): a stale holder is stopped before the task moves.
The check catches a holder that outlived its lease without being stopped (a claim that was
refused, a lease that expired with no new claim). GitHub cannot reach the core, so no server-side
refusal is proposed.

### (f) When herdr-core is unreachable

- **Claim**: `am worker` cannot start a terminal without the core anyway; it stops as it does
  today, and no lease or fact is written.
- **Renew and release**: the pass writes nothing and says why; a held lease runs out within 30
  minutes on its own. No `lease.*` fact is written for a write that did not happen.
- **Push check**: it fails closed. A push from a leased worktree is refused while the lease cannot
  be read, with the reason; the person can push by hand.
- **A linked machine's core** that `on` cannot reach: its leases are out (question 2).
- **Facts and the meter**: facts are local file appends and need no core; `meter sync` already
  runs without hc and reads them all the same.

## Contracts introduced

- `ae/2`: the envelope and the eight types in (a), with a JSON Schema and fixtures under
  `meter/schema/ae/v2/`. A new type or field is additive; a removed or retyped field is `ae/3`.
  `ae/1` is not changed.
- `ae-schema`: a crate with serde and serde_json only (no I/O, no SQLite), under
  `meter/usagemeter/ae-schema/` as a path dependency (question 1), never published; the meter and
  genie-rs read with it, am's tests read the same fixtures.
- `<app home>/automagik-herdr/facts/ae2-<YYYY-MM-DD>.jsonl`: new; an install without it reads as
  no facts.
- The meter store: the `fact` table and `facts_from_ms`, `facts_through_ms`, additive at schema 3.
- The `usagemeter tasks` report, version 1.
- The herdr-core document `am-lease-<h>` and its value `v: 1`.
- `<git dir>/automagik-lease.json` and the per-worktree `core.hooksPath` on task worktrees.
- am verbs: `am lease pass`, `am lease show <task>`, `am lease release <task>` (the task's lead or
  the project's main bot), `am lease check` (from the hook), `am gate record`.

## Threat model

Leases coordinate cooperating workers; they are not a security boundary. Any pane that reaches
the core unproxied can call `doc.set` through `hc connect` and rewrite a lease, as it can relabel
a terminal (RFC 0021's label rule says the same); a worker can skip the hook with `--no-verify`.
What the design does hold: a holder change is fenced by a stop am performs and confirms; every
transition leaves an immutable fact; a forged document cannot make am stop any pane but the
launch the document names, and only after reading it live with its `created_ms`. A proxied pane
(RFC 0044) cannot write a lease at all. The facts file is the owner's alone (0600) and the meter
refuses a group- or world-writable one; its contents carry no secret, path or text. `gate.result`
is `trust: agent`: a reader never treats it as proof of a pass without the forge's CI.

## Deliveries

1. **`ae-schema` and the fixtures** (meter 3.N.P). Acceptance: every fixture parses or is refused
   as named; a type missing a required field is refused. Rollback: nothing reads it yet.
2. **The meter ingests facts** (meter 3.N.P). Acceptance: a fixture facts folder synced twice, and
   again after an inode change, gives the same `fact` rows; a half-written line waits; the
   `usage` rows and the `herdr-meter` doc are byte-equal with and without facts. Rollback: an older
   meter ignores the table.
3. **am writes `task.bound` and `worker.*`** (herdr 3.N.P). Acceptance: a test home's `am worker
   --task` and `am worker done` give one fact each with the ledger's launch key. Rollback: the
   files stay and an older meter never reads them.
4. **`gate.result` and `monitor.*`** (herdr 3.N.P). Acceptance: a refused proxy call and an
   `am gate record` each give one fact.
5. **Leases in shadow** (herdr 3.N.P): claim, renew, release, the pass and the facts, but no
   refusal, no stop and no hook; `am lease show` says what would have been refused. Acceptance:
   a week of shadow facts the owner reads. Rollback: the documents stay, unused.
6. **Leases enforced** (herdr 3.N.P): the claim refuses, the stop in (d), the hook in (e).
   Acceptance: two claims on one task in a test core give one epoch; an expired holder is stopped
   before epoch + 1; a push at the old epoch is refused. Rollback: the hooks stay in the task
   worktrees; an am without `lease check` answers it with a usage error, which the hook takes as
   no check, so a rollback opens the guardrail and never blocks a push.
7. **The proxy allowance** (herdr 3.N.P, only if question 5 is answered yes).

## Open questions

1. **Where `ae-schema` lives.** Recommended: `meter/usagemeter/ae-schema/`, inside the meter
   part's `paths`, so a schema change is a meter patch with no change to `lane.ts`. The other
   choice, `meter/ae-schema/`, needs the part's paths widened.
2. **Linked machines.** Recommended: a lease covers workers on the machine that runs `am worker`
   only; a `--machine` worker gets no lease and its push no check, until a later RFC.
3. **A worker's restart threshold.** Recommended: a worker uses its bot's `restartAt` when one is
   set and has none otherwise, so `restart_threshold` is null for most workers today.
4. **How the hook is attached.** Recommended: per-worktree `core.hooksPath`, which needs
   `extensions.worktreeConfig` set once in the repository; it leaves the main checkout and other
   worktrees alone. The other choice is a `pre-push` in the common hooks folder that checks only
   when a lease file exists; it also runs on the person's own pushes from every checkout.
5. **Proxied workers.** A proxied pane's hook cannot read the lease (RFC 0044 refuses `doc.*`).
   Recommended: an RFC 0044 amendment that forwards `doc.get` on `am-lease-*` names, read-only;
   until then a proxied worker gets no hook.
6. **Lifetime and cadence.** Recommended: 30 minutes, renewed by a pass every 5 minutes, both
   constants in one place.

## Links

- #2543 (this RFC's issue).
- [RFC 0011](0011-monorepo-parts-and-releases.md): lanes. [RFC 0012](0012-am-cli-and-parts.md):
  am. [RFC 0017](0017-usagemeter-crate.md): the meter lane and its build rule.
  [RFC 0018](0018-meter-query-contract.md): the query contract and its invariants.
  [RFC 0021](0021-meter-attribution.md): launches, the ledger reader.
  [RFC 0044](0044-sandboxed-bots-core-scope.md): the hc proxy.
- Code: `meter/usagemeter/src/{scan,store,ledger,hc}.rs`, `meter/usagemeter/src/outcomes/record.rs`,
  `herdr/mods/am-sidebar/{workers.js,dialog.js,docGet.mjs,hcProxy.md}`, `am worker` in
  `herdr/mods/am-sidebar/bin/automagik-herdr.mjs`.
