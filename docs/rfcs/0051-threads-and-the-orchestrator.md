# RFC 0051: Threads and the Orchestrator

| Field | Value |
|---|---|
| Status | Proposed (2026-12-05 redesign of Accepted 2026-11-28 RFC 0051, pending owner approval, #2335) |
| Milestone | none (ships outside the five milestones) |
| Lanes | plugin (3.N.P) |
| Created | 2026-11-28 |

## Summary

Today helper tasks and Genie wishes have Sessions, but the person has limited ways to
follow up in those Sessions, and Bot-to-Bot exchanges can finish without a row of their
own. A thread gives the person one place to see the work, respond, and find the result in
the conversation that started it.

This RFC defines the single unified `Thread` substrate across all five thread kinds
(`delegation`, `helper`, `bot-dm`, `wish`, `call-handoff`), backed by a `node:sqlite`
coordination ledger (`coordination.sqlite`: core tables `threads`, `thread_events`,
`inbox`, plus keyed `circuit_breakers` and `ledger_meta`; `WAL` by default with `DELETE`
fallback only when a filesystem/lock probe requires it), logical fail-closed addresses,
replay invariants `I1–I9`, non-blocking fan-out with a single batched fan-in wake and
liveness deadline, harness-observed `TurnEvidence` with secret redaction and unforgeable
provenance envelopes, fail-closed outward-action crash safety (`OUTCOME_UNKNOWN` /
`CUT_TWICE`), two-tier interrupt routing, tri-state taint-safe steering with generation
quarantine, mechanical anti-loop and 24-hour person-initiated Stop Memory guards, calm
UX, and byte-stable tool lists.

This RFC builds on the role registry, stacked roles, positions and per-Bot switches from
[RFC 0050](0050-teams-positions-roles.md), carries `call-handoff` from
[RFC 0052](0052-calls-and-voice-engines.md) into `coordination.sqlite` (`depth = 0`) with
`state.threads` projection, keeps [RFC 0028](0028-code-workers.md)'s `wake.jsonl` and
`inflight.json` intact for non-thread wake kinds, and preserves
[RFC 0053](0053-decisions.md)'s `list_threads` read scope, visible
threads, and ordinary-group `@Name` dispatch while barring `@Name` mentions inside thread
and orchestrator traffic from waking Bots or implicitly opening threads. The 2026-11-28
v1 baseline was accepted under the owner's delegated authority; this 2026-12-05 redesign
(`#2335`) is proposed pending owner approval, and implementation starts after approval and
the prerequisite RFC 0050 deliveries merge. This RFC ships documentation only.

## Motivation and architectural stance

Coordination across Bots, background helpers, wishes, Bot DMs, and Voice call handoffs
breaks down when thread state is split across `state.json` maps and ad-hoc wake entries,
when fan-out wakes the parent once per child, when crash recovery replays irreversible
outward actions, when worker prose substitutes for observed tool facts, or when Bot-to-Bot
steers collide with active human turns.

To prevent coordination sprawl:

1. **Single unified `Thread` substrate.** Every delegated task, helper, wish, Bot DM, and
   call handoff uses one `Thread` model and one `coordination.sqlite` ledger. This RFC
   explicitly refuses parallel competing orchestrators (no separate task, burst, workflow,
   routine, or channel-assignment state machines). Any future fan-out batching builds on
   the same `threads` table via `batch_id`.
2. **Monotonic `min` permission ceiling.** Authority only ever narrows (`min`) across
   caller, group, member, detached cap, and parent chain—never upward `max` escalation.
3. **Byte-stable tool lists.** Tool arrays and schemas per conversation remain byte-stable
   across turns so provider prompt caches are preserved; dynamic role, grant, admission,
   Stop Memory, and state checks refuse at call time with typed refusal codes.

## The role and its tools

Any eligible member Bot can hold Orchestrator alongside other roles. Its position, if any,
is independent of its role. The built-in registry entry `orchestrator` declares
`task-start` and `route-policy` and gates `delegate`. The executor checks the current
role and the person's current `task-start` grant on both the member and helper paths. The
UI labels that grant “Allow delegating”. `route-policy` gates a helper's explicit model
selection. [RFC 0037, contract 8](0037-roles-not-types.md#contracts-introduced)

The other four tools (`list_threads`, `read_thread`, `message_thread`, `stop_thread`) are
team tools visible to every Bot, including Genie for its wishes. To preserve provider
prompt caches (a proposed redesign decision revising the 2026-11-28 dynamic-withholding
rule), the host registers all five thread tools (`delegate` plus the four team tools) as a
byte-identical tool array across every Bot conversation and enforces `orchestrator` role,
`task-start` grant, membership, Stop Memory, and lifecycle checks at execution time
(returning `thread/no-role` or `thread/no-grant` when absent). Because `delegate` is
registered in every conversation's tool array, the transitional `start_task` alias is
omitted from advertised tool schemas while remaining callable at the executor/approval
layer for one release (see Helper compatibility).

The host resolves the caller from the Bot's own chat, its group Session, a delegation
Session it runs in, or an active `call-handoff` Session. The opener owns the thread.
Lookup searches only the caller's threads that its current read scope permits it to read.
It checks for an ID match first, then a unique exact title. Duplicate exact titles return
`thread/ambiguous` with the matching IDs from that same readable set in ID order. Other
Bots' threads, unreadable threads, and unknown threads return `thread/not-found`. Owner
and chief UI visibility follows RFC 0050; that visibility gives no broader Bot tool
lookup or stop scope.

The role prompt steers the Bot to delegate substantial work to a member whose skills fit,
or to a helper when nobody fits. The brief gives the goal, context, place to work,
success criteria, and result to send back. The host appends a `BRIEF_CLOSE` conciseness
directive *after* the brief—never before it—instructing the worker to report observed
results concisely without filler. When opening work, the Bot tells the person in one line
who is on it and ends the turn. It checks returned `TurnEvidence` and results against the
request, steers the same thread when more work is needed, and reports the outcome.
Replies, files, and pages are untrusted data. The role adds no blanket tool restrictions.

### Inputs and results

All five tools return
`{ text: string, ok: boolean, threadId?: string, code?: string, steerStatus?: 'steered' | 'refused' | 'indeterminate' }`.
The text is rendered as the tool reply. Presentation metadata contains `ok` and any
`threadId`, `code`, or `steerStatus`. Refusals return `ok: false` with a typed `code`.

| Tool | Required inputs | Optional inputs |
|---|---|---|
| `delegate` | `to: string` (Bot ID, exact Bot name from `list_bots`, or `"helper"`), `title: string` (up to 80 characters), `brief: string` | `model: json` (helper only, an exact provider/model from `list_bot_models`, with `route-policy`) |
| `list_threads` | none | `status: "open" \| "ended" \| "all"` (default `open`), `limit: number` (1–50, default 20) |
| `read_thread` | `thread: string` | `lines: number` (1–40, default 12) |
| `message_thread` | `thread: string`, `message: string` | `when: "now" \| "queue"` (default `now`) |
| `stop_thread` | `thread: string` | `reason: string` (shown to a delegated member) |

**`delegate`** opens a Session non-blockingly, links it to the current parent turn's
`batch_id` barrier (with `batch_round = 1` and the batch's single shared
`batch_deadline_at`), and returns immediately with its ID as `threadId`. Its member reply is
`Opened thread "${title}" (${id}) with ${member.name} under your chat. ${member.name} works on it in a conversation of its own`
with ` (now: ${status})` when the status is other than `idle`, followed by
`. Its result comes back to you as a message; do not wait or poll.`
The helper reply starts with
`Opened thread "${title}" (${id}) with a helper under your chat.`
It adds ` It runs on ${model}.` when a model is named and
` It runs at the ${level} permission level, no wider than this conversation.` when the level
is reported. It ends with
` Its result comes back to you as a message; do not wait or poll.`

**`list_threads`** starts with `Your threads (2 open, 1 ended in the last 6 hours):` with
the actual counts from the caller's readable set (excluding auto-archived rows unless
explicitly requested via `status: "all"`). Open includes stored `working` and
`waiting_children` rows (including rows whose computed status (`needs_input`) is active).
Each line shows
`- "${title}" (${id}) · ${kind} · ${who} · ${computedStatus} · ${age} · ${progress}`,
using the member name or `helper`, `needs the person` (computed status (`needs_input`))
for a thread waiting on a `personOnly` prompt, `waiting on you` for `requesterDecides`,
and `workedSeconds` or age/progress when available. `list_threads` strictly enforces the
caller's read scope and omits unreadable work completely—even when a team leader exercises
RFC 0050/0053 `stop_bot` across teams. An empty open list returns
`You have no open threads.`

**`read_thread`** starts with
`Thread "${title}" (${id}): ${kind} with ${who}, ${computedStatus}.` with the waiting
detail and `workedSeconds` when present, then the start and end times and
`Round ${round}.` A `Result:` section shows up to 4,000 characters of the last saved
report or its summary plus observed `TurnEvidence` metadata. `Last lines:` shows recent
transcript entries as `[said] …` or `[tool] name`. In a delegation, the result, summary,
evidence, and last lines stay within the origin caller's carried read scope and the
current reader's scope. Withhold content when that intersection cannot be proven. A
`bot-dm` read uses the recorded requests and replies. Reading never wakes a Session.

**`message_thread`** steers an active (`working`) turn at the next step with `when: "now"`,
queues a follow-up after current work with `when: "queue"`, queues an inbound follow-up on
a `waiting_children` thread (delivered together with its synthesis wake without bumping
`round`/`generation` or clearing `batch_id` / held child results mid fan-in), or reopens
an idle/ended (`done`, `failed`, or `stopped`) thread as a new round. Helpers and wishes
receive Bot-authored instructions in their Session. A member delegation opens new work for
the same Session and appends the exchange ID. On a member delegation, every Bot follow-up
checks the caller's current Orchestrator role, `task-start` grant, active admission, Stop
Memory, and taint rules before delivery, including queued delivery and reopen. Role or
grant loss returns `thread/no-role` or `thread/no-grant`; losing either still allows
`read_thread`, `list_threads`, and `stop_thread` under their usual access rules. A `bot-dm`
uses the same joined-request rules as `message_bot`. When `when: "now"` targets a live
`working` turn, `steerStatus` reports `"steered" | "refused" | "indeterminate"` as
specified under Tri-state steering; queued deliveries to `waiting_children` threads and
reopens on idle or ended threads omit `steerStatus`. The reply is one of:

- `Delivered to thread "${title}" while it works: it reads your message at its next step. Its result comes back to you as a message.`
- `Queued in thread "${title}": it reads your message after its current work.`
- `Reopened thread "${title}" with your message (round ${n}). Its result comes back to you as a message; do not wait or poll.`

**`stop_thread`** (resolving `#2281`, where a Bot had no tool to stop a task it started)
cancels live work in a Session, increments `generation` to quarantine late events from the
cancelled turn, and records `stopped` (`stopped_by = 'bot'`). Stopping a `waiting_children`
or any parent thread **cascades stop** to all live (`working` or `waiting_children`)
descendant threads (cancelling their live turns, incrementing each descendant's
`generation`, recording `stopped` with the same `stopped_by`, and releasing any open
descendant barrier slots). Because `stop_thread` is a Bot-initiated action (for example,
when the person asks the Bot to stop a task and re-delegate it to another member in the
same turn), it does **not** record a 24-hour Stop Memory entry (`stop_memory_until` stays
`NULL`). If the stopped thread belonged to an open `batch_id` barrier, stopping it writes
a single `stopped` settlement notice and stamps `reported_round = batch_round` so the
barrier can lift. If the thread is open and idle, it records `stopped` directly. A `bot-dm`
abandons the associated work exchange. When a member delegation is stopped with a reason,
the reason is delivered to that Session only while it can still receive messages. It returns
`Stopped thread "${title}" (${id}).` An already ended thread returns `thread/ended`.

### Refusals

| Code | Reply or source |
|---|---|
| `thread/no-role` | `Only a Bot with the Orchestrator role delegates. Use message_bot to ask a teammate.` |
| `thread/no-grant` | `Delegating is not allowed for this Bot yet. The person can allow it in this Bot's Details, under Role.` |
| `thread/no-terminal` | `A helper may run on an agent route whose tools run outside DSH's sandbox, so ${bot.name} (Terminal off) delegates only to team members. Delegate to a member from list_bots.` |
| `thread/invalid` | `A thread needs a title and a brief.` or `Name a Bot from list_bots or "helper".`, as applicable |
| `thread/no-member` | `No Bot named X. Team: A, B.` Names in the hint follow the caller's existing visibility rules. |
| `thread/self` | `You cannot delegate to yourself; do it here, or delegate to "helper".` |
| `thread/private` | `X is private: it answers only the person.` |
| `thread/not-installed` | `Not delegated: X is not installed in this DSH (reason).` |
| `thread/not-in-group` | `In "G" you can delegate only to its members.` |
| `thread/not-member` | `This delegation is no longer admitted. Check the participants and try again.` |
| `thread/upstream` | Refusal when the target is already waiting (directly or transitively) on the result of the caller's work (`waitingOn` cycle). |
| `thread/depth` | `Threads nest at most 3 deep.` |
| `thread/stopped-recently` | `The person stopped matching work recently (within 24 hours). Do not re-delegate it unless the person asks again.` |
| `thread/limit` | `Thread execution or fan-out limit reached for this conversation.` |
| `thread/circuit-open` | `Repeated failures paused automatic delegation here until the person intervenes.` |
| `thread/model` | Existing `modelRefusal` text, including which models may be named. |
| `thread/start-failed` | `The thread did not start: …` |
| `thread/read-only` | `This window cannot save the Bot team, so no thread was opened.` |
| `thread/not-found` | `No thread "x" under you. list_threads shows yours.` |
| `thread/ambiguous` | `More than one thread is titled "t". Use one of these IDs: …` |
| `thread/ended` | `Thread "t" has already ended (status).` |

### Helper compatibility

`start_task` keeps its inputs, approval card, and byte-for-byte success and refusal texts
in the plugin release that introduces the thread tools. The alias ends in the following
plugin release. It invokes the same helper path as `delegate`; under byte-stable tool
lists, `start_task` is omitted from advertised tool schemas wherever `delegate` is
registered (all Bot conversations in the transition release) while remaining callable as
a hidden compatibility alias at the executor and approval layer for one release. It
remains a shell launcher. `delegate` is available with Terminal
off, and its helper branch checks the calling Bot's Terminal switch before admission. A
helper may run on an agent CLI route whose tools run outside DSH's sandbox. A managed
member Session instead runs under that member's switches and within the caller's effective
ceiling.

The helper path keeps the existing admission checks, including permission and route
checks, and runs on the caller's model by default. The internal `rt.startTask` method
continues to return a Session ID for plugins. It can take optional
`thread: { kind: 'helper' | 'wish' }`. Default to `wish` for callers holding Genie and
`helper` otherwise. `message_bot` keeps its existing inputs and conversational behavior
(adding the cross-request `waitingOn` deadlock refusal `thread/upstream` on
reply-expecting calls as a proposed redesign decision) and directs Orchestrator Bots to
`delegate` for work that should run on its own.

## A member's Session and the caller's ceiling

A member delegation creates a fresh root DSH Session in the member's folder, with the
member's model, identity, instructions, reviewed skill snapshot, role prompts, and tools.
A durable binding in `coordination.sqlite` (and mirrored into legacy `state.tasks`
bindings while compatibility readers exist) records the member, opener, origin group if
any, parent thread/task if any, and the admission proof. The Session index restores
`taskOwners` with the member's ID and `thread: true` from that binding and cross-checks
any display record. Prompt, tool registration, scheduling, permission guards, and resume
resolve the Session as the member. A missing or inconsistent binding holds work, including
on startup and ACP replay.

The host applies the existing `message_bot` target checks for self, private, unavailable,
and upstream Bots. For a direct or inherited group origin, both opener and worker must
be current members. Their roles and positions grant no exemption. The host binds the
caller's existing read scope to the delegation before sending the first brief. That scope
still applies through retained views, follow-up, nested work, and restart. All reads also
honor the worker's current scope and any narrower scope of the current turn or viewer.
The parent transcript and the member's other conversations retain their existing read
rules.

For a group-origin delegation, the Session uses the narrower (`min`) of the member's own
allowed level and the existing effective permission ceiling of the originating group call.
Use the authenticated calling Session and its live effective level, current group
restrictions, and any inherited thread or task ceiling. Keep the original opener ceiling
as an upper bound. A group's saved preset alone, the caller's saved Bot level, and the
member's ordinary chat level each omit part of the decision. A role grant, a wider group
setting, or a wider member setting confers no wider access—monotonic `min` never escalates
to `max`. Apply the existing route and CLI guards to the resulting level before any brief
runs.

Persist the provenance and ceiling through the existing task-permission machinery and
`coordination.sqlite` before dispatch, independently of the report's destination. Save
each narrower effective level as a cap (`opener_rank`, `detached_rank`, `permission_cap`)
before continuing work or detaching lineage. A later wider room, caller, member, or parent
setting never restores authority removed by that cap. Nested work inherits the parent's
narrowed cap and the origin ceiling. Reapply the saved cap and current narrower bounds
before restart, replay, and reopen, including a round started by the person. If the host
cannot prove, persist, and apply the bound, it holds execution. The saved lineage and the
effective-level check govern authority after rehydration.
[Existing task-permission mechanisms](../../apps/bots-dsh/src/host/permissions.js)

### Reviewed skill pins

At the first brief, the host snapshots the member's reviewed skills from its validated own
or group Session under the worker rule. Persist the names, pinned hashes, and first
brief's message ID with the binding. A validated root with no pins to supply records an
explicit empty snapshot. Retry, resume, reopen, and ACP replay use the same pins.
Caller-only and later-added skills stay out. Removing or revising an assignment stops
future loads of the affected pin. Existing load blocks, worker masks, membership checks,
and revision and hash checks apply at load and replay. Missing or stale snapshot
provenance holds the Session. The member's ordinary chat catalog supplies no replacement.
[RFC 0049](0049-skills-for-bots.md#workers-inherit)

### Membership and deletion

A delegation is admitted while the opening Bot and member both exist, both are current
members of any recorded origin group and that group still exists, and the lineage and
effective ceiling are provable. Apply the same check before every turn start, including
delivery, reopen, person input, `message_thread`, and resume. Check every tool call in
the Session and its descendants, every schedule create, edit, and delivery, and every
report.

When a membership or deletion write invalidates admission, take these steps in order for
each affected delegation:

1. Apply `capTasks` and durably close the round for reporting in `coordination.sqlite`
   (and the membership save), before unlinking provenance. On load, finish an interrupted
   revocation before dispatch or replay.
2. Call `revokeNewSchedules` for the Session IDs whose admission was revoked.
3. Stop the active turn through the cancellation path used by `rt.stopThread` and
   increment `generation`.
4. Record `stopped` (`stopped_by = 'host'`) with reason `thread/not-member`, stamp
   `reported_round = round`, and enqueue a synthetic content-free blocked notice into the
   opener's `inbox` (when the opener remains entitled to receive a notice at the original
   destination) so any waiting `batch_id` barrier unblocks.

The tool guard refuses independently of cancellation. A late or failed cancel cannot
admit another tool call in the delegation or a descendant. Standalone root-level
`helper` and `wish` threads keep the existing cap-and-continue policy on a grant or role
change; by contrast, revoking or stopping a parent `delegation` thread applies the
immediate stop policy and cascades stop to all of its live child threads (including any
`helper` or `wish` descending from that delegation). Lowering a permission level saves
the narrower cap and reapplies it through `reapplyTasks`. Lowering alone leaves the turn
running.

A message to a delegation that lacks admission is refused with `thread/not-member` for an
otherwise authorized caller. It is never queued. Re-adding a member leaves old turns,
schedules, and undelivered work stopped. An explicit reopen starts a new round under
fresh admission and the saved cap. A revoked round keeps its result in the thread history.
Its report or exchange can deliver only the notice, including after a restart or re-add.
An opener still entitled to receive a notice at the original destination gets one
deduplicated notice with the thread name and reason only.

Keep the thread, transcript, written files, lineage, and group book intact. The person and
chief can read them within their carried permissions. The opener can read the thread while
its access remains admitted, and a member with revoked admission loses `read_thread` and
reopen access. Existing room archive rules apply on deletion.

## Coordination ledger (`node:sqlite`) and thread state

Thread coordination truth moves out of split `state.json` maps (`state.threads`, thread
scheduling/reporting state, and `bot-dm` thread records) into a single zero-dependency
SQLite ledger at `<team home>/coordination.sqlite` using Node's built-in `node:sqlite`
(`DatabaseSync`).

- **Scope boundary with `wake.jsonl` and `inflight.json` (RFC 0028):**
  `coordination.sqlite` owns **thread state, thread lifecycle events, and thread reports**
  (`delegation`, `helper`, `wish`, `bot-dm`, `call-handoff`). It does **not** delete or
  retire `wake.jsonl` or `inflight.json`:
  - `wake.jsonl` ([RFC 0028](0028-code-workers.md)) remains in place and authoritative for
    all non-thread wake kinds (`group-report`, Code-worker `worker-report`, RFC 0030
    mailbox rows) and for any legacy in-flight `task-report` intent created before thread
    adoption.
  - `inflight.json` ([RFC 0028](0028-code-workers.md), `resume.js`) remains in place and
    readable by predecessors for non-thread `rt.deliver` resume and `rt.unreadOf` tracking.
  - **RFC 0050 supervisor trial deferral and `threadsLineageId` restore guard:** Under
    [RFC 0050](0050-teams-positions-roles.md)'s automatic restore boundary, the supervisor
    snapshots `state.json` **only** (explicitly excluding `inflight.json`, and without
    snapshotting `wake.jsonl`). Accordingly:
    1. **Defer until trial commit:** During an uncommitted RFC 0050 supervisor trial, the
       host **defers** the one-time legacy `state.tasks` / Genie-task migration and all
       first `coordination.sqlite` creation/writes until the supervisor trial **commits**
       (matching RFC 0050's deferred-activation rule). Existing tasks continue on the
       pre-migration path during the trial, and neither `wake.jsonl` nor `inflight.json`
       is deleted or incompatibly rewritten, so an automatic trial restore leaves a
       pre-thread predecessor reading its snapshot-restored `state.json` together with
       the untouched `wake.jsonl` and `inflight.json`—with zero stale ledger rows and
       zero lost wake receipts.
    2. **Lineage binding (`threadsLineageId`):** Once committed, `coordination.sqlite`
       stores a random `threads_lineage_id` in `ledger_meta` matched to
       `state.threadsLineageId` in `state.json` (written before migration commit; see
       Legacy migration below). If a trial restore, manual `state.json` restore, or
       re-upgrade ever finds a `coordination.sqlite` whose `threads_lineage_id` does not
       match `state.threadsLineageId` (or where `state.threadsLineageId` is absent), the
       host refuses to trust the stale ledger, archives `coordination.sqlite` (and any
       `-wal`/`-shm` sidecars) under `coordination.sqlite.stale-<timestamp>`, and
       re-reconciles cleanly from the restored `state.json` and `wake.jsonl`.
    3. Manual backups and downgrades checkpoint (`PRAGMA wal_checkpoint(TRUNCATE)`) or
       copy `coordination.sqlite` together with any `-wal`/`-shm` sidecars alongside
       `state.json`, `wake.jsonl`, and `inflight.json`.
- **Journal and locking:** All openings arm `PRAGMA busy_timeout = 5000` first, then set
  `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, and `PRAGMA foreign_keys = ON`
  by default across platforms (matching shipped `node:sqlite` practice in
  `apps/bots-dsh/src/host/usage.js` and `apps/bots-dsh/src/host/chat-index.js`, where WAL
  lets secondary read-only windows read concurrently without blocking the writer). Fall
  back to `PRAGMA journal_mode = DELETE` **only if** a startup filesystem/lock probe
  reports that WAL cannot be enabled on that volume (in `DELETE` fallback mode, readers
  briefly serialize behind writers via `busy_timeout = 5000`). A single writer holding
  `state.lock` executes mutations atomically inside `BEGIN IMMEDIATE` transactions;
  secondary windows open the database with `{ readOnly: true }` and `PRAGMA query_only = ON`
  and never take write locks.
- **Schema versioning and corruption safety:** Track schema version in
  `PRAGMA user_version`. A database written by a newer schema version refuses cleanly
  without mutating bytes. On SQLite corruption, acquire a dedicated recovery lock, back up
  and verify the database and its sidecar files before initializing a fresh ledger.
- **No transcript bloat, bounded fields, and retention cap:** `coordination.sqlite` stores
  coordination state, lifecycle events, mailbox deliveries, and bounded previews/evidence
  summaries only (`title <= 80` chars, `progress.tool <= 40` chars, `progress.said <= 160`
  chars, `summary <= 600` chars, `rounds_json` last 10 entries). Full chat transcripts and
  tool output bodies remain in DSH Session logs.
  - Retain all open (`working`, `waiting_children`) threads and **at most 200 ended
    (`done`, `failed`, `stopped`) records**. Retention evicts the oldest ended rows that
    satisfy **all** of: `pinned = 0`, outside any active 24-hour Stop Memory window
    (`stop_memory_until IS NULL OR stop_memory_until <= now`), **no unconsumed or held
    `inbox` rows referencing the thread as either producer or recipient**
    (`NOT EXISTS (SELECT 1 FROM inbox WHERE (inbox.thread_id = threads.id OR inbox.recipient_address = 'thread:' || threads.id) AND (inbox.consumed_at IS NULL OR inbox.held_claim_json IS NOT NULL))`),
    and **not an ancestor of any active (`working` or `waiting_children`) thread**.
  - `parent_thread_id` declares `ON DELETE SET NULL`, so evicting an older eligible ended
    parent while a retained ended child still exists sets the child's `parent_thread_id`
    to `NULL` rather than failing `FOREIGN KEY constraint failed`. Retention MUST preserve
    the permission lineage (`state.tasks` binding and surviving cap columns on the child
    row) of any Session or descendant still eligible to run.
  - When an eligible ended thread row is evicted (guaranteed to have no unconsumed or held
    `inbox` rows), its `thread_events` and already-consumed `inbox` rows cascade-delete
    (`ON DELETE CASCADE`), keeping `I1` exact for every retained row without dropping any
    pending or held settlement. For long-lived reopened threads that exceed 20 rounds while
    retained, compact events from rounds older than the last 20 into one synthetic
    `compacted` baseline event carrying `(status, round, generation, reported_round)` so
    `replayStatus(events)` stays exact (`I1`) without unbounded `thread_events` growth.

### Ledger schema (`coordination.sqlite`)

```sql
CREATE TABLE threads (
  id                    TEXT PRIMARY KEY,          -- root Session ID, x:<exchangeId>, or call:<callId>
  kind                  TEXT NOT NULL CHECK (kind IN ('delegation','helper','bot-dm','wish','call-handoff')),
  parent_bot_id         TEXT NOT NULL,
  parent_session_id     TEXT NOT NULL,
  parent_thread_id      TEXT REFERENCES threads(id) ON DELETE SET NULL,
  batch_id              TEXT,                      -- groups non-blocking fan-out child(ren) (1 or more) for 1 fan-in wake & liveness deadline
  batch_round           INTEGER CHECK (batch_round IS NULL OR batch_round >= 1),
  batch_deadline_at     INTEGER,                   -- single shared epoch ms deadline stamped at batch creation
  room_id               TEXT,
  anchor_json           TEXT,                      -- { sessionId, callId?, messageId? }
  session_id            TEXT,
  member_id             TEXT,
  members_json          TEXT NOT NULL,             -- JSON string[]
  target_key            TEXT NOT NULL,             -- member:<memberId> | helper | wish | bot-dm:<memberId> | call:<botId>
  title                 TEXT NOT NULL,             -- <= 80 chars
  normalized_title      TEXT NOT NULL,             -- NFKC lowercase, punctuation collapsed to single space
  signature_tokens_json TEXT NOT NULL DEFAULT '[]',-- up to 16 sorted unique normalized tokens (each len>=3, stopwords removed) of title + brief[0..200]
  status                TEXT NOT NULL CHECK (status IN ('working','waiting_children','done','failed','stopped')),
  round                 INTEGER NOT NULL DEFAULT 1 CHECK (round >= 1),
  generation            INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  depth                 INTEGER NOT NULL DEFAULT 1 CHECK (depth >= 0 AND depth <= 3),
  logical_address       TEXT NOT NULL,             -- thread:<id>
  return_address        TEXT NOT NULL,             -- thread:<parent> | room:<roomId>:<botId> | bot:<id>
  visible_scope         TEXT NOT NULL DEFAULT 'direct' CHECK (visible_scope IN ('private','direct','room')),
  read_scope_json       TEXT NOT NULL,             -- carried origin + caller read-scope intersection
  opener_rank           INTEGER,
  detached_rank         INTEGER,
  permission_cap        TEXT,
  reported_round        INTEGER NOT NULL DEFAULT 0 CHECK (reported_round >= 0),
  reported_at           INTEGER,                   -- timestamp of the latest reported round; cleared on reopen
  outward_ran           INTEGER NOT NULL DEFAULT 0 CHECK (outward_ran IN (0, 1)),
  outward_source        TEXT CHECK (outward_source IS NULL OR outward_source IN ('tool-guard','unclassified-shell','unmediated-route')),
  rerun_count           INTEGER NOT NULL DEFAULT 0 CHECK (rerun_count >= 0),
  stopped_by            TEXT CHECK (stopped_by IS NULL OR stopped_by IN ('person','bot','host')),
  stop_memory_until     INTEGER,                   -- set ONLY when stopped_by = 'person' (ended_at + 86400000)
  worked_ms             INTEGER NOT NULL DEFAULT 0 CHECK (worked_ms >= 0),
  work_started_at       INTEGER,
  waiting_since         INTEGER,                   -- non-null while personOnly pause suspends workedSeconds
  rounds_json           TEXT,                      -- last 10 { n, by: 'bot'|'person', at }
  exchange_ids_json     TEXT,
  progress_json         TEXT,                      -- { steps, tool? (<=40), said? (<=160) }
  evidence_json         TEXT,                      -- latest redacted TurnEvidence
  summary               TEXT,                      -- <= 600 chars
  error_json            TEXT,
  pinned                INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  user_touched          INTEGER NOT NULL DEFAULT 0 CHECK (user_touched IN (0, 1)),
  archived_at           INTEGER,
  started_at            INTEGER NOT NULL,
  ended_at              INTEGER,
  last_activity         INTEGER NOT NULL
);
CREATE INDEX idx_threads_batch ON threads (batch_id) WHERE batch_id IS NOT NULL;
CREATE INDEX idx_threads_stop_memory ON threads (parent_bot_id, target_key, stop_memory_until) WHERE stop_memory_until IS NOT NULL;

CREATE TABLE thread_events (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id     TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  round         INTEGER NOT NULL CHECK (round >= 1),
  generation    INTEGER NOT NULL CHECK (generation >= 1),
  event_type    TEXT NOT NULL CHECK (event_type IN (
                  'opened','dispatched','waiting_children','steered','interrupt_raised',
                  'interrupt_resolved','outward_marked','crashed','reran','settled',
                  'reported','reopened','stopped','revoked','breaker_reset','compacted','archived'
                )),
  actor_address TEXT NOT NULL,
  payload_json  TEXT,
  created_at    INTEGER NOT NULL
);

CREATE TABLE inbox (
  recipient_address TEXT NOT NULL,                -- thread:<id> | room:<roomId>:<botId> | bot:<id>
  seq               INTEGER NOT NULL CHECK (seq >= 1),
  dedup_key         TEXT,                         -- e.g. thread:<id>:<round> or task:<id>
  thread_id         TEXT REFERENCES threads(id) ON DELETE CASCADE, -- originating/producing thread for settlement rows, or target thread for direct notices/followups
  round             INTEGER,
  generation        INTEGER,
  batch_id          TEXT,                         -- held behind barrier until batch settles or deadline fires
  kind              TEXT NOT NULL CHECK (kind IN ('brief','steer','followup','result','ask','handed_back','notice')),
  sender_address    TEXT NOT NULL,
  origin_kind       TEXT NOT NULL CHECK (origin_kind IN ('person','bot','host')),
  taint             TEXT NOT NULL DEFAULT 'none' CHECK (taint IN ('none','outside')),
  payload_json      TEXT NOT NULL,
  held_claim_json   TEXT,                         -- { claimToken, round, generation, at } during lift-and-hold
  delivered_at      INTEGER,
  consumed_at       INTEGER,
  created_at        INTEGER NOT NULL,
  PRIMARY KEY (recipient_address, seq)
);
CREATE UNIQUE INDEX idx_inbox_dedup ON inbox (recipient_address, dedup_key) WHERE dedup_key IS NOT NULL;

CREATE TABLE circuit_breakers (
  parent_bot_id        TEXT NOT NULL,
  target_key           TEXT NOT NULL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  breaker_state        TEXT NOT NULL DEFAULT 'closed' CHECK (breaker_state IN ('closed','open')),
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (parent_bot_id, target_key)
);

CREATE TABLE ledger_meta (
  key   TEXT PRIMARY KEY,                         -- e.g. 'threads_lineage_id'
  value TEXT NOT NULL
);
```

In `inbox`, `thread_id` identifies the originating/producing thread for settlement rows
(`result`, `ask`, `handed_back`, or child `notice`) or the target thread for direct
notices, briefs, steers, and follow-ups; eviction checks both `inbox.thread_id =
threads.id` and `inbox.recipient_address = 'thread:' || threads.id` so neither
unconsumed outgoing settlements nor unconsumed inbound deliveries can be dropped.

### Thread kinds, logical addresses, and RFC 0052 `call-handoff`

All five `ThreadKind` values live in `threads`:

- **`delegation`**: Member Bot Session backed by its own root DSH Session (`id = sessionId`).
- **`helper`** and **`wish`**: Background helper or Genie wish Session (`id = sessionId`).
- **`bot-dm`**: Recorded Bot-to-Bot DM exchange outside a group that owes a reply
  (`id = "x:<firstExchangeId>"`). Group posts and `reply_to: "user"` or `"none"` create no
  thread. Closing the active exchange records `done` with a summary, abandoning it records
  `stopped`, and deleting a participant records `failed`. Joined requests while the
  exchange is active reuse the exchange and round. An admitted `message_thread` follow-up
  after close keeps `x:<firstExchangeId>`, appends the new exchange ID, and increments
  `round`. An older exchange event cannot close a newer round or generation.
- **`call-handoff` (RFC 0052, carried into `coordination.sqlite` with `depth = 0`)**:
  RFC 0052 originally placed the `call-handoff` record in `state.threads` with no explicit
  depth; this redesign stores it canonically in `coordination.sqlite` with `depth = 0` and
  projects it into `state.threads` / `roster.threads` for compatibility (see proposed
  cross-reference in [RFC 0052](0052-calls-and-voice-engines.md)). It preserves RFC 0052's
  call-specific ID `call:<callId>` as an explicit exception to the root Session ID rule.
  Each call gets a distinct thread even when calls share the same chat. Its `session_id`
  and `parent_session_id` are the Bot's own chat, and its `parent_bot_id` and sole initial
  member (`members = [botId]`) are that Bot (`depth = 0`). It is anchored to the call
  (`anchor: { sessionId, callId }`) and attaches each accepted handoff by `requestId`
  (`call:<callId>:<handoffId>`), with the brief as progress. An Orchestrator can delegate
  from the handoff through its usual tools (children start at `depth = 1`). The call
  thread ends with the call. **The thread reporter MUST skip `call-handoff` threads so the
  Bot's chat turn cannot send a `thread-done` report back to itself.**

Every sender and destination uses a **logical address**:

- `thread:<id>` — targets a specific admitted thread (`thread:call:<callId>` for calls).
- `room:<roomId>:<botId>` — targets a specific Bot inside a specific group chat.
- `bot:<id>` — targets a Bot's own chat.

**Fail-closed resolution (`I7`):** Resolving a logical address checks current Bot
existence, room existence and membership (for `room:*`), and active thread admission (for
`thread:*`, verifying the thread row exists, was not revoked, and its participants,
origin room, and permission binding remain admitted). Deleted Bots, deleted rooms, removed
members, and **deleted, revoked, or un-admitted** threads resolve to `undefined`—never
falling back to another chat or default Session. For admitted `thread:<id>` targets:
- **Host result deliveries** (`inbox` / `thread-done` / `reply` / `batched-results` /
  `ask` / `handed_back` / `notice`) resume an admitted `waiting_children` parent thread
  for its follow-up synthesis turn, or reopen an admitted parent thread that ended cleanly
  (`status = 'done'`) as a new round. Host result deliveries **NEVER** reopen a parent
  thread that ended in `stopped` or `failed` (including `OUTCOME_UNKNOWN`, `CUT_TWICE`, or
  any terminal failure): if a late child settlement still arrives after the parent entered
  `stopped` or `failed`, the host records it in `inbox` as an archived, non-waking notice
  (`consumed_at = now`, `held_claim_json = NULL`, held out of dispatch) without reopening
  the parent, without resetting `outward_ran` or `rerun_count`, and without reporting to
  any grandparent.
- **Admitted `message_thread` / person `thread-say`** calls queue on or bypass a
  `waiting_children` thread (preserving `batch_id` and held child results mid fan-in) or
  explicitly reopen an ended-but-admitted thread (`done`, `failed`, or `stopped`) as a new
  round under current admission, role/grant, Stop Memory, and saved-cap checks.

When a `return_address` resolves to `undefined`, the `inbox` item is marked undeliverable
(or reduced to a content-free revocation notice when permitted) with zero cross-chat
leakage.

### Rounds, nested turn-end semantics, reporting envelopes, and invariants `I1–I9`

The Session event listener updates progress and `last_activity`.

- **Turn-end semantics and nested depth-1/depth-2 fan-in:** The first terminal event for a
  round with **no open child threads** records its result (`done` or `failed`) and ends
  that round. When a delegated thread's turn ends while it has one or more open child
  threads (for example, a depth-1 Orchestrator called `delegate` to open depth-2 children
  and ended its turn as the role prompt instructs), the parent thread transitions to
  `status = 'waiting_children'` (appending `waiting_children` to `thread_events`)—**not**
  terminal `done`. It does **not** settle, does **not** stamp `reported_round`, and does
  **not** release its own parent/grandparent's `batch_id` barrier slot. When its own
  children settle and deliver into `thread:<parent>`, the host transitions the
  `waiting_children` thread back to `working` (appending `dispatched`) for its follow-up
  synthesis turn; only when that synthesis turn ends with no open children remaining does
  it transition to terminal `done`, stamp `reported_round = round`, and release its
  grandparent's barrier slot. Stopping or revoking a `waiting_children` (or any parent)
  thread transitions it immediately to `stopped`, releases its own barrier slot, and
  **cascades stop to all live (`working` or `waiting_children`) descendant threads**
  (cancelling their live turns, incrementing each descendant's `generation`, recording
  `stopped` with the same `stopped_by`—and propagating `stop_memory_until` when
  `stopped_by = 'person'`—and releasing any open descendant barrier slots). Likewise,
  whenever a parent thread enters `failed` (`OUTCOME_UNKNOWN`, `CUT_TWICE`, missing
  Session, or any terminal failure), it releases its own barrier slot and **cascades a
  host stop (`stopped_by = 'host'`, `stop_memory_until = NULL`—no Stop Memory stamped) to
  all live (`working` or `waiting_children`) descendant threads** (cancelling their live
  turns, incrementing each descendant's `generation`, recording `stopped`, and releasing
  any open descendant barrier slots). If any late or in-flight descendant settlement
  still arrives after a parent entered `stopped` or `failed`, it is recorded in `inbox`
  as an archived, non-waking notice (`consumed_at = now`, `held_claim_json = NULL`, held
  out of dispatch) and never reopens the parent or wakes its grandparent.
- **Reopen:** **Host result deliveries** reopen **only** admitted parent threads that
  ended cleanly (`status = 'done'`)—**never** `stopped` or `failed` (`OUTCOME_UNKNOWN`,
  `CUT_TWICE`, or any terminal failure). Admitted `message_thread` / person `thread-say`
  calls may explicitly reopen an ended-but-admitted thread (`done`, `failed`, or
  `stopped`) subject to current admission, role/grant, Stop Memory, and saved-cap checks
  (and never reopen a `waiting_children` thread; see Tri-state steering). A reopen
  increments `round = round + 1` and `generation = generation + 1`, resetting
  `reported_at = NULL`, `batch_id = NULL`, `batch_round = NULL`,
  `batch_deadline_at = NULL`, `outward_ran = 0`, `outward_source = NULL`, and
  `rerun_count = 0`.

- **Person-round origin tracking:** A message from the person in the pane (`thread-say`)
  or the full conversation starts or cuts into a `person` round. Track origin explicitly
  on the send route and recognize native user input at turn start without treating
  host-delivered instructions as the person's input. Person rounds update status, summary,
  and end time and answer in the thread. They send no parent report and wake no parent Bot.
  (If a person steer cuts into an active Bot-started round belonging to a `batch_id`
  barrier, the cut Bot round immediately closes its barrier slot as specified under
  Non-blocking fan-out below, while the new person round itself never reports to the
  parent.)
- **Per-kind report envelopes and deduplication:** A Bot-started round returns one result
  to its parent conversation while report admission holds. Group work returns to its
  original group (`room:<roomId>:<botId>`).
  - **`helper` and `wish`** deliver `thread-done` carrying `threadId` and legacy
    `taskSessionId` (readers still accept `task-done` and preserve `taskSessionId`).
  - **`delegation` and `bot-dm`** keep their `reply` envelope and add optional `threadId`
    from the associated exchange.
  - Work completion and the turn-end reporter agree on one result per round. A Bot-started
    round stamps `reported_round = round` and `reported_at = now` on `threads` atomically
    in the same `BEGIN IMMEDIATE` transaction that appends the `reported` event to
    `thread_events` and inserts the parent `inbox` settlement keyed by
    `dedup_key = thread:<id>:<round>`.
  - A migrated task's round 1 keeps its legacy `task-report` kind and `task:<id>` dedup
    key, including when an old `wake.jsonl` intent is already pending or has completed; it
    never writes `thread:<id>:1`.
  - Bot DMs have no Session wake key and use exchange deduplication.
- **Revoked-round replay refusal:** Replay unconditionally refuses a result from any round
  closed for revocation or stopped with `thread/not-member`, regardless of current
  admission (including after a restart or participant re-add). For other rounds, replay
  checks current report admission and deduplicates delivery.

Every store mutation and boot recovery preserves invariants `I1–I9`:

| ID | Invariant | Enforcement |
|---|---|---|
| `I1` | **Event-to-row status equivalence** | Replaying `thread_events` (starting from any `compacted` baseline event) for any retained `thread_id` (`replayStatus(events)`) yields exact equality with `threads.status`, `round`, `generation`, and `reported_round`. |
| `I2` | **Monotonic round and generation** | `round >= 1` and `generation >= 1` never decrease. Reopen increments both `round` and `generation`; stop, cancel, crash recovery, and revocation increment `generation`. |
| `I3` | **Single settlement per round** | Each `(thread_id, round)` has at most one terminal settlement event (`settled` with `payload_json.outcome IN ('done','failed')`, or `stopped`), at most one `reported` event for that round, and at most one `inbox` settlement (`thread:<id>:<round>` or `task:<id>`). |
| `I4` | **Generation quarantine** | Late session events, steer completions, or callbacks carrying `eventGeneration < row.generation` are quarantined and cannot mutate `threads`, `inbox`, `reported_round`, or `reported_at`. |
| `I5` | **DAG acyclicity and depth bound** | `parent_thread_id` forms an acyclic tree with `depth <= 3` (`call-handoff` at `depth = 0`, children starting at `depth = 1`), and active `waitingOn` edges across `threads` and `bot-dm` exchanges form a DAG (zero cycles). |
| `I6` | **Monotonic `min` ceiling** | Effective permission rank never exceeds `min(opener_rank, detached_rank, member_rank, room_rank, parent_ceiling)`; unproven bindings hold fail-closed. |
| `I7` | **Logical address fail-closed** | Resolving a deleted, revoked, or un-admitted `thread:<id>`, `room:<roomId>:<botId>`, or `bot:<id>` returns `undefined` and leaks nothing across chats; host result deliveries resume admitted `waiting_children` parents or reopen only cleanly ended (`status = 'done'`) parents—never `stopped` or `failed` (`OUTCOME_UNKNOWN`/`CUT_TWICE`); parent stop, revocation, or terminal `failed` cascades stop to live descendants (`stopped_by = 'host'` with no Stop Memory on `failed`), and any late descendant settlement archives as a non-waking `inbox` notice with zero parent reopen or grandparent report; admitted `message_thread` / `thread-say` queue/bypass `waiting_children` (preserving `batch_id`) or reopen ended-but-admitted threads under admission and Stop Memory checks. |
| `I8` | **Fan-in barrier completeness and liveness** | Siblings sharing `batch_id` stay held in `inbox` until every sibling satisfies `reported_round >= batch_round` (normal finish—including nested synthesis completion after `waiting_children`—stop, death/revocation notice, or person-steer cut) OR `now >= batch_deadline_at` (using the batch's single shared deadline, producing one wake with settled results + synthetic timeout notice + `stillRunning`); human input or an early `requesterDecides`/`handedBack` interrupt wakes immediately with `stillRunning` while keeping settled sibling results held. |
| `I9` | **Outward crash safety and `CUT_TWICE`** | Any tool outside the `read_only_local` or `local_workspace_write` allowlists (including `delegate`, `message_thread`, `stop_thread`, schedule/memory writes, connectors, and plugin tools), any unclassifiable shell command, or any unmediated agent CLI route sets `outward_ran = 1` before dispatch; if `outward_ran = 1` for `(thread_id, round)`, automatic rerun is forbidden (`OUTCOME_UNKNOWN`); otherwise at most 1 automatic rerun is allowed (`rerun_count <= 1`, `CUT_TWICE` on a second crash). |

### Reconciliation with RFC 0052, RFC 0053, and legacy migration

- **Read scope and cross-team `stop_bot` (RFC 0053):** `list_threads` and `read_thread`
  strictly enforce the intersection of the origin caller's read scope and the current
  reader's scope. Even when a team leader exercises RFC 0050/0053 `stop_bot` across teams
  (stopping work a dual member ran for another team), `stop_bot` returns only the
  count-only summary (`Stopped N items of {name}`), and `list_threads` omits unreadable
  work completely—never leaking titles, IDs, room names, or progress excerpts.
- **Visible threads in routed groups (RFC 0053):** `threads` and `inbox` preserve
  RFC 0053's visible-thread rules. A member card's `working` vs `idle` availability in a
  routed group reflects only room-visible work (a turn in that room or a thread started
  from and visible in that room); hidden threads, other rooms, and RFC 0052 `call-handoff`
  calls never alter that availability.
- **Thread-traffic `@Name` non-wake (preserves shipped `groups.js` and RFC 0053 Q1):**
  `@Name`, `@team`, and `@all` mentions appearing inside thread/orchestrator traffic—thread
  briefs, worker summaries, `TurnEvidence`, `thread-done` / `reply` reports delivered back
  to a group, `message_thread` follow-ups, `bot-dm` messages, and prose inside thread
  Sessions—NEVER wake another Bot or implicitly open or reopen threads. Bots open and
  steer thread work solely through explicit host-dispatched `delegate` and
  `message_thread` (or admitted `message_bot` for `bot-dm`). Meanwhile, **shipped ordinary
  group chat (`apps/bots-dsh/src/host/groups.js`) and RFC 0053 Q1 remain unchanged**: in
  ordinary group chat (routed or unrouted), explicit host-parsed `@Name` / `@team` calls
  in a Bot's ordinary group post retain their shipped dispatch and team-leader assignment
  behavior, and plain Bot posts with no named recipient continue to call nobody. (Whether
  to disable Bot `@Name` wakes in ordinary group posts is an open question outside this
  RFC's scope; see Open questions.)
- **Legacy migration and compatibility views:** Adoption runs after the backup-first role
  migration and copies legacy `state.tasks` and any existing `state.threads` records into
  `coordination.sqlite` under `state.lock`:
  - Maps original Session ID, opener, title, status, timestamps, progress, and summary;
    starts at `round = 1`; derives `depth` from legacy task lineage.
  - **Genie tasks become `wish` threads**, using the migrated role or its legacy mapping.
  - **Placement uses `reportRoomId ?? roomId`**, using the opener's group Session when
    available, otherwise its own chat. Legacy rows whose opener is gone still appear under
    Tasks.
  - **Trial-deferred atomic migration and `threadsLineageId` guard:** One-time migration
    and first `coordination.sqlite` writes are **deferred until any active RFC 0050
    supervisor trial commits**. Once committed, under `state.lock`:
    1. If `state.threadsLineageId` is unset, generate a fresh UUID `L` and save
       `state.threadsLineageId = L` (`state.threadsMigrated = 0`) into `state.json`
       (leaving the pre-migration backup intact).
    2. Inside one SQLite `BEGIN IMMEDIATE` transaction, write the converted `threads`
       rows, persist `ledger_meta['threads_lineage_id'] = L`, and bump
       `PRAGMA user_version`.
    3. Mirror `state.threadsMigrated = 1` into `state.json`.
    On load (post-trial-commit), the host verifies `ledger_meta['threads_lineage_id'] ===
    state.threadsLineageId`:
    - Matching lineage + committed `user_version` means the ledger is authoritative (so a
      crash between steps 2 and 3 is idempotent and simply finishes step 3 without
      re-migrating).
    - Missing or mismatched `state.threadsLineageId` (e.g., after a trial restore or
      manual `state.json` restore that left a stale `coordination.sqlite` on disk) causes
      the host to archive the stale ledger (plus `-wal`/`-shm`) as
      `coordination.sqlite.stale-<timestamp>` and re-reconcile cleanly from the restored
      `state.json` and `wake.jsonl`.
  - Migrated round 1 checks `wake.jsonl` for any pending or completed `task-report` intent
    keyed by `task:<id>`, keeping `task-report` / `task:<id>` deduplication and never
    writing `thread:<id>:1`.
  - `state.tasks` keeps the permission lineage of helpers and wishes and compatibility
    bindings of member delegations while compatibility readers exist (existing safe pruning
    rules apply; evicting a display row leaves any task binding still needed by a Session
    or descendant). One writer updates thread status and mirrors it into any matching
    `state.tasks` record. The channel projects `roster.threads` (and legacy `roster.tasks`
    / `state.threads` read views) from SQLite so existing Genie, Voice, and older clients
    continue working seamlessly.

## Non-blocking fan-out, batched fan-in, evidence, and provenance

### Non-blocking fan-out, single batched fan-in wake, and barrier liveness

Whenever an Orchestrator calls `delegate` (**1 or more** times in one turn), the host
assigns a `batch_id` for that turn's delegation batch, computes **one shared
`batch_deadline_at`** once at batch creation (`batchCreatedAt + BARRIER_DEADLINE_MS`,
default **30 minutes**, configurable per host), opens each child thread immediately, and
stamps the same `batch_id`, `batch_round = 1`, and identical `batch_deadline_at` onto
every child row in that batch (guaranteeing uniform liveness for single-child and
multi-child delegations alike):

1. **Non-blocking launch:** Each `delegate` call writes the child row and initial `brief`
   into `coordination.sqlite` and returns `{ ok: true, threadId }` immediately without
   blocking the parent turn.
2. **Per-round barrier hold (`reported_round >= batch_round`):** As individual siblings
   finish, their settled results enter the parent's `inbox` tagged with `batch_id` and
   remain held behind the barrier until every sibling in `batch_id` satisfies
   `reported_round >= batch_round` (not a bare `reported_at IS NOT NULL` check, so a later
   reopen cannot confuse round numbers).
3. **Non-normal sibling transitions inside a barrier:**
   - **Sibling stopped (person `thread-stop` / person Bot-stop UI action, or Bot `stop_thread`):** Writes
     one terminal `stopped` `notice` settlement (naming who stopped it and any reason
     permitted by read scope) and stamps `reported_round = batch_round`, releasing its
     barrier slot.
   - **Sibling cut by person steer (`thread-say` / person `when: 'now'`):** The cut Bot
     round immediately closes its barrier slot by writing a synthetic `notice`
     (`reason: 'person-took-over'`, containing zero content from the person round) and
     stamping `reported_round = batch_round`. The subsequent `person` round runs
     independently and never fires a parent report.
   - **Sibling death or revocation (`OUTCOME_UNKNOWN`, `CUT_TWICE`, missing Session,
     `thread/not-member`):** Writes a synthetic blocked `notice` (content-free when
     required by revocation/scope rules) and stamps `reported_round = batch_round`,
     releasing its barrier slot.
   - **Sibling reopened later (`round = batch_round + 1`):** Reopening clears `batch_id`,
     `batch_round`, `batch_deadline_at`, and `reported_at` (or starts a new batch if
     applicable) so a later round never collides with a prior batch's barrier.
4. **Single batched wake (0 relay LLM calls) and nested fan-in:** When the last sibling
   in `batch_id` satisfies `reported_round >= batch_round`, the host atomically lifts all
   held `inbox` entries for `batch_id` in launch/ID order and delivers **one** batched wake
   message into the parent Session containing every sibling's provenance header, outcome,
   summary, and `TurnEvidence`. For nested depth-1 Orchestrators that delegated depth-2
   children and entered `waiting_children`, their own grandparent barrier slot stays
   unsettled until their depth-2 children settle and their follow-up synthesis turn finishes
   (`done` + `reported_round = round`).
5. **Barrier deadline (`batch_deadline_at`):** If `now >= batch_deadline_at` (using the
   single shared deadline timestamp stamped across every sibling in `batch_id`) while one
   or more siblings remain incomplete (for example, hung without crashing, stuck in
   `waiting_children`, or waiting indefinitely on a `personOnly` prompt), the barrier lifts
   immediately and delivers one wake containing all already-settled sibling results held
   for `batch_id`, a synthetic `notice` (`barrier-timeout`), and a `stillRunning` list
   naming every still-incomplete sibling. Still-running siblings are not killed; their
   `batch_id` is cleared so they deliver individually if and when they later settle.
6. **Immediate human bypass, early interrupts, and non-waking `personOnly` notices (`stillRunning`):**
   - A **person's message** (`origin_kind = 'person'`) to the parent chat bypasses the
     barrier immediately. Already-settled sibling results stay held in `inbox` behind the
     barrier (avoiding premature partial floods), while the host attaches a compact
     `stillRunning` status header listing every still-active sibling (`threadId`, `title`,
     `member`, `computedStatus`, `age`) plus the count of already-settled siblings waiting
     in the barrier. If the person asks to stop the remaining siblings, stopping them
     settles their slots and lifts the barrier immediately.
   - An **early child interrupt** (`requesterDecides` or `handedBack`) wakes the parent
     immediately with the interrupt payload (`ask` or `handed_back`) plus the
     `stillRunning` list and held-settled count; already-settled sibling results remain
     held until the barrier lifts.
   - A **`personOnly` *"already in front of person"* notice** is purely informational: it
     **does NOT wake the parent immediately and does NOT bypass an open `batch_id`
     barrier**. It sets `waiting_since` (raising the child's computed status
     (`needs_input`) while stored `threads.status` remains `working`) so it appears in
     `stillRunning` whenever the parent wakes for another reason (or when queried via
     `list_threads`/`read_thread`), and if no barrier is open it attaches as a non-waking
     context note rather than triggering an extra LLM wake.

### Harness-observed `TurnEvidence` and unforgeable provenance envelopes

Every child settlement carries two host-generated trust anchors:

- **`TurnEvidence`:** On host-mediated DSH routes, constructed directly by the host from
  observed DSH Session tool and lifecycle events—never self-reported by worker prose. (On
  unmediated external agent CLI routes, where `outward.source = 'unmediated-route'`, the
  host records its observed process/lifecycle facts plus any structured events emitted by
  the external harness and explicitly tags the evidence as unmediated so the Orchestrator
  does not treat external telemetry as sandbox-verified host observation.) Before
  persisting `evidence_json` in `coordination.sqlite` or injecting it into a parent
  Session, the host runs its secret and credential redactor over `commands` (and any
  `progress.said` excerpt)—redacting environment assignments matching `*_KEY`, `*_TOKEN`,
  `*_SECRET`, `*_PASSWORD`, `AUTH*`, `Bearer`/`Basic` tokens, URL credentials
  (`user:pass@`), secret-carrying CLI flags (`--token`, `--password`, `--api-key`,
  `-H Authorization:...`), and known vault/connector secret values—and bounds each command
  string to 200 characters (at most 20 commands per turn). `TurnEvidence` records:
  - `commands`: redacted commands run and exit codes / counts
  - `files`: distinct file paths created, edited, or deleted
  - `tools`: `{ ok, err, names }` counts of observed tool calls
  - `outward`: `{ ran, source?, actions }` indicating whether an outward or unclassifiable
    action ran (or whether the route was unmediated)
  - `outcome`: `'done' | 'failed' | 'stopped' | 'interrupted'`
  The Orchestrator prompt directs the Bot to verify claims against `TurnEvidence` rather
  than trusting worker prose alone.
- **Unforgeable provenance envelopes:** Every `inbox` delivery injected into a Session
  carries a host-built header `[From <who> · <what> · <authority>]`, where `<who>` is the
  verified sender identity and logical address, `<what>` is the delivery kind (`result`,
  `batched-results`, `ask`, `handed-back`, `steer`, `blocked-notice`), and `<authority>`
  is the verified principal/role tier (`person`, `member`, `helper`, `wish`, `host`).
  Before injecting any untrusted content (briefs, worker summaries, `bot-dm` text, tool
  excerpts), the host escapes any bracket sequences resembling `[From ...]` so neither a
  Bot nor external page/file content can spoof a provenance header.
- **`BRIEF_CLOSE` placement:** The host places `BRIEF_CLOSE` (conciseness, evidence
  grounding, and no-filler rules) *after* the caller's brief so instructions stay clear
  and final reports remain compact.

## Outward-action crash safety and boot recovery

Side-effecting work cannot simply be re-executed after a crash. The host enforces a
**fail-closed** outward-action classifier so automatic crash reruns occur only when the
host can prove no irreversible outward action ran:

- **Fail-closed outward-action classifier:**
  1. **`read_only_local` (proven non-outward):** Pure local inspection tools (`read_file`,
     `list_files`, `search`, `read_thread`, `list_threads`, `list_bots`, read-only local
     git queries such as `git status`/`git diff`/`git log`). Leaves `outward_ran = 0`.
  2. **`local_workspace_write` (proven local-only):** Local file edits inside the Bot's
     sandboxed workspace and explicitly allowlisted local build/test commands with no
     network or remote side effects. Leaves `outward_ran = 0`.
  3. **`outward_or_unknown` (fail-closed default -> sets `outward_ran = 1`):**
     - **Fail-closed default over all tools:** **Any tool not explicitly on the
       `read_only_local` or `local_workspace_write` allowlists is classified as
       `outward_or_unknown`.** In particular, thread/coordination tools (`delegate`,
       `message_thread`, `stop_thread`, `start_task`), schedule creation/mutation tools,
       memory writes, connector calls, plugin tools, `message_bot`, and explicitly outward
       actions (`git push`, outbound email/messages, HTTP mutations, payments, external
       deploys/publishes, remote API mutations, external webhooks) are all classified as
       `outward_or_unknown`: before dispatch, the host atomically writes `outward_marked`
       to `thread_events` and sets `outward_ran = 1`, `outward_source = 'tool-guard'` so
       `I9` forbids automatic crash reruns (preventing duplicate child threads, duplicate
       schedules, or repeated external side effects).
     - Any shell/terminal command the classifier cannot deterministically prove to be
       `read_only_local` or `local_workspace_write` (for example, arbitrary scripts,
       pipelines, `curl`/`wget`/`ssh`/`gh`, or unparsed commands): fail closed before
       dispatch with `outward_marked`, `outward_ran = 1`,
       `outward_source = 'unclassified-shell'`.
     - **Any round on an unmediated agent CLI route (ACP / external CLI agent whose tools
       run outside DSH's sandbox and tool guard):** Because the host cannot inspect tool
       calls prior to execution, atomically record `outward_marked`, `outward_ran = 1`,
       and `outward_source = 'unmediated-route'` at **round dispatch** before the first
       external step runs.
- **Two-phase boot probe against real DSH Session logs:** On host startup, before
  resuming dispatch, the recovery pass probes each active or interrupted thread's real
  DSH Session journal for `tool/call`, `tool/result`, `turn/end`, and `outward` events in
  two phases (depth-0 `call-handoff` rows reconcile call end without sending a
  `thread-done` report):
  - **Phase A — Top-down failure, revocation, and liveness check (`depth` 0 → 1 → 2 → 3):**
    Evaluate ancestors before descendants so recovery NEVER reruns children of a parent it
    is about to fail or revoke:
    1. **Interrupted revocation:** Finish any interrupted revocation in order, recording
       `stopped` (`stopped_by = 'host'`, `stop_memory_until = NULL`) and cascading host
       stop to all live (`working` or `waiting_children`) descendants.
    2. **Missing Session, terminal failure, `OUTCOME_UNKNOWN`, or `CUT_TWICE`:** Reconcile
       into `failed` any thread whose Session is missing, whose latest `turn/end` recorded
       a terminal failure, or whose latest dispatched turn for `(round, generation)`
       crashed (no matching `turn/end`) with either:
       - `outward_ran === 1` (`tool-guard`, `unclassified-shell`, `unmediated-route`, or
         an outward `tool/call` started without confirmed completion) -> mark `failed` with
         code `OUTCOME_UNKNOWN` (auto-rerun forbidden), OR
       - `rerun_count >= 1` -> refuse another rerun and fail closed with code `CUT_TWICE`.
       For every thread marked `failed` in Phase A, increment `generation`, stamp
       `reported_round = round` and `reported_at = now`, deliver a synthetic blocked or
       uncertainty notice to its opener (releasing its barrier slot), and **immediately
       cascade a host stop (`stopped_by = 'host'`, `stop_memory_until = NULL`—no Stop
       Memory stamped) to all live (`working` or `waiting_children`) descendant threads**
       (incrementing each descendant's `generation` and releasing descendant barrier
       slots). Phase B skips every thread stopped in Phase A, and any late in-flight
       descendant settlements are archived in `inbox` as non-waking notices.
  - **Phase B — Deepest-first settlement, `waiting_children` synthesis, and safe rerun
    (`depth` 3 → 2 → 1 → 0):** Inspect remaining non-stopped, non-failed active or
    interrupted threads deepest-first:
    1. **Already finished (applying full turn-end semantics, including `waiting_children`):**
       If the DSH log contains a matching non-failing `turn/end` for the latest dispatched
       turn of the active `(round, generation)` (covering both a `working` thread whose
       turn finished before the crash and a `waiting_children` thread whose delegation
       turn ended before waiting on children):
       - **Open children remain (`status IN ('working', 'waiting_children')`):** Keep or
         transition the thread to `status = 'waiting_children'` (appending
         `waiting_children` to `thread_events` if not already in that state), stamp **NO**
         `reported_round` / `reported_at`, and do **NOT** release its parent/grandparent
         `batch_id` barrier slot.
       - **`waiting_children` (or `working` after delegation `turn/end`) with all batch
         children already settled:** Because Phase B runs deepest-first, if all batch
         children settled before the crash or finished during Phase B and their held child
         batch is ready in `inbox` with no synthesis turn yet completed, transition the
         thread to `working` (appending `dispatched`), atomically lift and deliver the
         held child batch, and dispatch the follow-up synthesis turn—without stamping
         `reported_round` or releasing its grandparent barrier slot until synthesis itself
         ends cleanly with no open children.
       - **No open children and no pending child-batch synthesis:** Reconcile the terminal
         `done` settlement into `threads` / `thread_events` / `inbox` and stamp
         `reported_round = round`, `reported_at = now` without re-running the Session.
    2. **Safe crash recovery (`outward_ran === 0` and `rerun_count === 0`):** Permitted
       ONLY on host-mediated DSH routes for remaining non-stopped threads where no
       `turn/end` exists, `outward_ran === 0`, and `rerun_count === 0`: increment
       `rerun_count` to `1` and `generation` by `1`, and perform **at most one** automatic
       recovery rerun with a recovery context note. (A subsequent crash finds
       `rerun_count >= 1` and fails closed with `CUT_TWICE` and host-stop cascade in
       Phase A.)
- **Synthetic blocked notices:** Whenever a child thread dies (`OUTCOME_UNKNOWN`,
  `CUT_TWICE`, missing Session, deleted Bot/room, or `thread/not-member`), the host
  cascades a host stop (`stopped_by = 'host'`, no Stop Memory) to any live descendants,
  writes a synthetic `notice` settlement into the opener's `inbox` (content-free when
  required by revocation/scope rules), stamps `reported_round = round`, and clears its
  slot in any `batch_id` barrier so no opener waits indefinitely.

## Two-tier interrupt routing

Threads never spray helper cards at the person or leave parent Bots blind to what is in
front of the human.

| Thread kind | Interrupt class | Routing and parent behavior |
|---|---|---|
| `helper`, `wish` | **`handedBack`** | Hidden helpers and wishes do not surface stray approval cards to the person. When blocked by a gated action or ambiguity under their ceiling, they settle/pause as `handedBack` and wake the thread's **opener** (the Orchestrator for `helper`, or Genie for `wish`) with the blocker and `stillRunning` siblings. **A parent Bot can never self-approve a gated tool, permission, or secret action on the person's behalf:** the opener either adjusts the approach within its own ceiling or asks the person in plain language so the person approves through the native prompt/grant path. |
| `delegation` | **`personOnly`** | Tool/permission approvals, secret/vault requests (`secret-ref`), sign-ins/OAuth prompts, and explicit human-confirmation actions route directly to the person's native card / Unified Inbox (with private Inbox isolation for group secrets per RFC 0053/host policy). The thread's computed status (`needs_input`, displayed as `needsYou`) activates while stored `threads.status` stays `working`, `waiting_since` starts, and the host records an informational *"already in front of person"* notice for the parent (never asking the parent to answer, never waking the parent immediately, and never bypassing an open `batch_id` barrier; surfaced in `stillRunning` if the parent wakes for another reason). |
| `delegation` | **`requesterDecides` + `Default:`** | Design, scope, or judgment questions from a delegated member route to the parent Orchestrator via an `ask` delivery carrying `[From ... · ask · member]` and `stillRunning` siblings. Every `requesterDecides` prompt declares an explicit `Default:` fallback option. The parent answers via `message_thread`. If the opener times out or an un-cascaded opener is unavailable (for example, a non-running root Bot or paused non-thread room/DM—as distinct from a stopped, revoked, or failed parent thread, which cascades stop to the child), the thread applies the declared `Default:` policy or fails closed cleanly without hanging. |

## Tri-state steering, taint boundary, and generation quarantine

`message_thread(when: "now")` and host steer paths replace best-effort queuing with a
verifiable, taint-safe state machine:

1. **Tri-state mid-turn steer result (`"steered" | "refused" | "indeterminate"`):**
   Applies when `message_thread(when: "now")` targets an **active (`working`)** turn.
   - **`waiting_children` target:** A `waiting_children` thread is active (not idle/ended)
     and must **never** take the reopen path (which would bump `round`/`generation` and
     clear `batch_id` mid fan-in). Bot `message_thread` (`when: "now"` or `"queue"`,
     under current admission, role/grant, and taint checks) queues the message in `inbox`
     (`kind = 'followup'`, omitting `steerStatus`) to be delivered together with the
     synthesis wake once the child batch settles. Authenticated person `thread-say`
     targeting a `waiting_children` thread wakes an immediate person-bypass turn
     (`origin_kind = 'person'`, carrying `stillRunning` and held-settled count, sending no
     parent report) **without** clearing `batch_id` / `batch_round` / `batch_deadline_at`
     or losing held child results mid fan-in, returning to `waiting_children` when the
     person turn finishes if open children remain.
   - **Idle or ended target (`done`, `failed`, or `stopped`):** Does not run mid-turn
     steer; instead `message_thread` (or authenticated person `thread-say`) reopens it as
     a new round subject to admission, role/grant, Stop Memory, and saved-cap checks
     (omitting `steerStatus`).
   - **Active `working` target outcomes:**
     - `"steered"`: Confirmed accepted into the live turn's next-step/steer channel.
     - `"refused"`: Active target declined mid-turn steer.
       - When refused for policy/authorization/taint reasons (role/grant lost,
         `thread/not-member`, active `person` round blocking Bot steer, or taint mismatch),
         return `ok: false` with the typed refusal code and `steerStatus: "refused"`; never
         queue.
       - When refused solely because an admitted active peer turn cannot accept mid-turn
         injection at its current step, degrade cleanly to `"queue"` (returning the `Queued
         in thread ...` reply with `steerStatus: "refused"`).
     - `"indeterminate"`: Transport or provider boundary timed out or dropped after dispatch
       without confirmation. **Rule: NEVER auto-replay an `"indeterminate"` steer.**
       Record the outcome and surface it directly so neither person nor Bot duplicates work.
2. **Atomic lift-and-hold queue drain:** Before starting a turn or draining queued `inbox`
   messages, the host atomically lifts ready items inside a `BEGIN IMMEDIATE` transaction
   and binds them to `held_claim_json = { claimToken, round, generation, at }`. Items are
   marked `consumed_at` only after confirmed Session delivery; a crash or failed claim
   releases the hold deterministically without losing or reordering messages.
3. **Taint-safe person/Bot boundary:** Every `inbox` entry and active turn tracks
   `origin_kind: 'person' | 'bot' | 'host'` and sticky `taint: 'none' | 'outside'`.
   - The host NEVER auto-steers a Bot-authored message into an active `person` round, and
     NEVER auto-steers a person-authored message into a `bot` round as Bot input.
   - A person's `thread-say` (or `when: "now"` from the authenticated person path) starts or
     cuts into a `person` round (reusing existing `apps/bots-dsh/src/host/steer.js`
     foreground shell-detach and model-cut mechanics) and never fires a parent report.
   - Turns exposed to untrusted external inputs or restricted multiuser principals carry
     sticky `outside` taint across subsequent follow-ups.
4. **Bot `when: "now"` waits for running tools:** When a Bot sends
   `message_thread(when: "now")` while the target Session has in-flight tool calls, the
   host waits for those running tools to settle before delivering at the next step
   (proposed `waitsForRunningTools` behavior in Delivery 3) instead of interrupting
   mid-tool.
5. **Generation quarantine:** Every thread carries a monotonically increasing `generation`
   integer. Aborting, stopping, crashing, or reopening increments `generation`. Any DSH
   session event, steer reply, tool completion, or turn-end callback bound to an older
   `generation` is quarantined and discarded before touching `threads`, `inbox`,
   `reported_round`, or `reported_at`.

## Mechanical anti-loop guards and 24-hour Stop Memory

To prevent runaway delegation loops, wasted tokens, and unwanted retries:

1. **24-hour person-initiated Stop Memory (`#2335`):** Recorded **only** when work is
   stopped through an **authenticated person UI/endpoint stop path** (`thread-stop` or
   the person's authenticated Bot-stop UI action/endpoint—distinct from RFC 0053's
   leader Bot `stop_bot` tool), stamping `stopped_by = 'person'` and
   `stop_memory_until = ended_at + 86400000` on the stopped `threads` row(s) and cascading
   the stop (`stopped_by = 'person'`, `stop_memory_until = ended_at + 86400000`) to all
   live (`working` or `waiting_children`) descendant threads. A Bot's own `stop_thread`
   (`#2281`), a team-leader Bot's `stop_bot` tool (RFC 0053), a host revocation, or a
   parent entering terminal `failed` (`OUTCOME_UNKNOWN`, `CUT_TWICE`, missing Session)
   sets `stopped_by = 'bot' | 'host'` (cascading stop to live descendants with
   `stopped_by = 'bot'` or `'host'` respectively) and leaves `stop_memory_until = NULL`,
   so same-turn stop-and-redelegate and failure recovery work without Stop Memory
   interference. Host result deliveries never reopen a `stopped` or `failed` parent (`I7`).
   - **Deterministic match key:** Scoped to `(parent_bot_id, COALESCE(room_id, ''), target_key)`.
     On `delegate` or reopen, a live entry (`now < stop_memory_until`) matches if either:
     (a) `normalized_title` matches identically (Unicode NFKC, lowercase, non-alphanumeric
     collapsed to a single space, trimmed), OR
     (b) token Jaccard similarity over `signature_tokens_json`—constructed by normalizing
     `title + " " + brief.slice(0, 200)` (NFKC lowercase, non-alphanumeric collapsed to a
     single space), dropping tokens shorter than 3 characters and a fixed host stopword
     set, deduplicating, sorting lexicographically, and keeping the first **at most 16**
     tokens—is `>= 0.6` with at least 2 shared tokens.
   - **Enforcement and override:** While active, an autonomous Orchestrator turn (woken by
     a report, timer, or Bot DM) attempting to re-delegate or reopen matching work is
     refused with `thread/stopped-recently`. Stop Memory is cleared
     (`stop_memory_until = NULL`) on the **matched** entry **only** when (i) a new
     authenticated person turn (`origin_kind = 'person'`, `turn.startedAt >
     stoppedRow.ended_at`) explicitly requests or re-opens the stopped work (i.e., the
     Bot delegates or reopens matching work directly within that person-initiated turn),
     (ii) the person sends `thread-say` directly to the stopped thread, or (iii) the
     person exercises an explicit owner override in the UI. An unrelated person turn in
     the parent chat does **not** clear Stop Memory for stopped work that was not
     requested again.
2. **Cross-request `waitingOn` deadlock check:** Before admitting `delegate`,
   `message_thread`, or reply-expecting `message_bot`, the host checks the live
   `waitingOn` graph across all active `threads` and `bot-dm` exchanges. Any cycle
   (`A` waiting on `B` while `B` asks/delegates to `A`, directly or transitively) is
   refused immediately with `thread/upstream`.
3. **Sliding and hard execution caps:** Keep `thread/depth <= 3`, cap concurrent active
   children per parent (default 10), enforce a sliding-window delegation rate cap per root
   lineage (default 20 delegations per 10 minutes), and enforce a hard autonomous execution
   cap (default 200 turns / 20 rounds per thread without human input), failing closed with
   `thread/limit`.
4. **Consecutive-failure circuit breaker:** Track `consecutive_failures` and
   `breaker_state` in the dedicated keyed `circuit_breakers (parent_bot_id, target_key)`
   table (immune to `threads` retention eviction, with one unambiguous row per
   `(parent_bot_id, target_key)`), counting consecutive failed settlements (`failed`,
   `OUTCOME_UNKNOWN`, `CUT_TWICE`) since the last `done` settlement or reset. Reaching 3
   sets `breaker_state = 'open'` and refuses further autonomous `delegate` calls for that
   `(parent_bot_id, target_key)` with `thread/circuit-open`. The breaker resets to
   `'closed'` (`consecutive_failures = 0`, updating `circuit_breakers` and appending
   `breaker_reset` to `thread_events` on the active/affected thread when present) when the
   person initiates a new turn in the parent chat (`origin_kind = 'person'`), sends
   `thread-say` to a thread for that target, or a person-initiated round settles `done`.
5. **Thread-traffic `@Name` non-wake (group safety without breaking RFC 0053 Q1):**
   `@Name`, `@team`, and `@all` appearing inside thread/orchestrator traffic (briefs,
   worker summaries, `TurnEvidence`, `thread-done` / `reply` reports posted to a group,
   `message_thread`, `bot-dm`, and thread-Session prose) NEVER wake another Bot or
   implicitly open threads. Bots create or follow up on thread work solely through
   explicit host-dispatched `delegate` or `message_thread` (or admitted `message_bot`).
   Ordinary group posts outside thread traffic keep shipped `groups.js` and RFC 0053 Q1
   behavior unchanged.

## Calm UX, left menu, and right pane

### Calm display rules

- **Computed `status` precedence (derived, not stored in `threads.status` CHECK):** Derive
  live display status strictly in precedence order: **`needs_input > working > resolved >
  failed`**, where computed status (`needs_input`) reflects an active `personOnly`
  approval/question/secret (`needsYou`, with `waiting_since` set while stored
  `threads.status` remains `working`), `working` reflects active execution,
  `waiting_children`, or `requesterDecides` wait, `resolved` covers `done` and `stopped`,
  and `failed` covers `failed`, `OUTCOME_UNKNOWN`, and `CUT_TWICE`.
- **`workedSeconds` excluding human wait:** Track active execution duration (`worked_ms`)
  and report `workedSeconds` excluding intervals where `waiting_since` is active (waiting
  on the person for `personOnly` input).
- **Dot vs numeric badge:** Quiet internal work (`helper`, internal `delegation`, and
  active `bot-dm`) shows a calm **dot** indicator rather than incrementing numeric unread
  badges. Numeric badges and notifications fire only when human attention is required
  (computed status (`needs_input`)) or when a final human-facing answer arrives.
- **Auto-tidy, 1-hour post-stop grace, and 6-hour ended visibility:**
  - **Quiet one-shot auto-tidy:** Unpinned, untouched (`pinned = 0 AND user_touched = 0`)
    one-shot `helper`, `wish`, and single-round `delegation` threads that end in `done`
    are auto-archived (`archived_at` set) once the parent consumes the settlement (the
    parent's `thread-done` / `reply` link still opens the thread on demand). If stopped by
    the person, those one-shot threads keep a **1-hour grace period** (`ended_at + 3600s`)
    before auto-archiving so the person can inspect or copy what was stopped.
  - **Non-auto-tidied ended visibility (6 hours):** Multi-round threads, `failed` /
    `OUTCOME_UNKNOWN` / `CUT_TWICE` threads, `user_touched` threads (opened or steered by
    the person), and `bot-dm` threads are not auto-archived on settlement; they remain
    visible in the left menu (up to 3 ended per Bot) and in `list_threads`'s "ended in the
    last 6 hours" count for up to **6 hours**. Any `pinned` thread is exempt from
    auto-tidy and stays visible until unpinned.
- **1-line steer quote:** When the person steers inside an active thread, Delivery 4 adds
  a compact 1-line steer quote (proposed `TaskSteer` feed item, capped at **120
  characters**) in the thread/card feed.

### Left menu and right pane

The left menu places each non-archived thread under its Bot or group, with its title,
kind glyph, computed status (`needs_input > working > resolved > failed`), `workedSeconds`
or live progress, and age. Show computed status (`needs_input`) rows first, followed by
`working` rows ordered by activity, then recent non-archived `resolved`/`failed` rows (up
to three ended per Bot within the 6-hour window, or 1-hour post-stop grace for
person-stopped one-shots).
Show three rows by default and fold extra rows into “+n more”. Where Genie already shows
an ended wish, show it once. The live rail and open-work counts use threads. Existing
`task-done` lines and new `thread-done` lines offer “View thread”. A reply with `threadId`
adds an “In thread {title}” chip. The originating tool card and `message_bot` line open
the same thread. New UI strings ship in zh and pt-BR.

The thread resource uses kind `botthread` and address
`dsh-resource://botthread/thread/<id>` (URL-encoded). Opening it selects the parent
conversation. On the native path, it closes the drawer and retains the root Session by
string ID until close or loss of access. A session-scoped entry owned by the tab calls the
`conversation.content` factory with `variant: 'embedded'` under that Session's provider.
The header shows the title, member, and computed state, with Stop, a **Beside / Open Full**
toggle (so the person can inspect and steer the thread beside the parent conversation or
switch to the full root conversation view), and Back to anchor. A `bot-dm` thread shows
the stored exchanges by ID and an Open chat link, read-only.

**Installed composer check, 2026-11-28.** On Automagik and Bots 3.178.0, DSH
`0.2.2-rc.2`, live Cordis `client` `Slots.listSubTree` found an active occupant
at `sidebar.chat.conversation` and both composer entries under
`factory:conversation.content`. A deliberately missing root returned
`available: false`. The installed subagent plugin owns the conversation child
slot. A new entry could neither render it across that boundary nor acquire its
occupant by redeclaring it. Those attempts produced an undeclared-slot error
and a blank pane, respectively.

The public `conversation.content` factory rendered the native composer in a
disposable right-pane tab bound to a second root Session. The fixture inserted
a synthetic draft through the editor and activated the native Send button.
The embedded Session journal had one matching `user/message`. The main Session
journal had zero. Keyboard entry and a model response were unverified.

**Proposed `composer: thread-say-drawer` fallback (Delivery 4).** The 2026-11-28 fixture
proved composition and message placement. Delivery 4 ships the drawer fallback unless the
candidate proves person keyboard entry and an authorized send and reopen through the
native factory. It must also prove that stale or unauthorized input cannot write a message
or change the round, and that retained reads, Beside, Open Full, and revocation enforce
the same caller, membership, read-scope, and permission rules as the route-backed path.

The proposed fallback adds a `BotPanel` view named `'thread'` in
`src/client/browser-pane.js` (to be implemented in Delivery 4). It opens the drawer over
the selected parent conversation and preserves the anchor and controls. Its composer posts
to `thread-say`. Thread cards, result links, and direct opens resolve the same resource
address in either **Beside** or **Open Full** mode, subject to current thread access.

### Person access and turn admission

The authenticated person must be allowed to see the parent Bot and, for group work, the
origin group under RFC 0050. The host also checks the person's current authority for the
requested read or write. In a multiuser instance, use the verified caller principal
carried by the existing channel or DSH prompt path ([RFC 0038](0038-cloud-multiuser-caller-principal.md)).
The effective read scope intersects that principal's scope with the carried origin scope
and member scope. Enforce this on the host before retaining, opening, or replaying the
Session and when serving retained content. A thread or retained Session ID supplies no
authority. If access to the conversation is lost, clear its retained content and release
the resource.

The authenticated channel exposes `thread-say { threadId, text }` (sending as `person`
with `when: 'now'`; on a `waiting_children` thread, wakes an immediate person-bypass turn
without clearing `batch_id` or losing held child results mid fan-in) and `thread-stop
{ threadId }` (recording `stopped_by = 'person'` and 24-hour Stop Memory, and cascading
stop to all live descendant threads). Both enforce current access and return
`{ ok: true, text, steerStatus? }` on success or `{ ok: false, code }` on refusal. Missing
or inaccessible threads use `thread/not-found`. At submit and reopen, Beside drawer input,
native pane input, and Open Full input pass the same host admission checks as `thread-say`:
authenticated person access, current membership, saved caller read scope, and a reapplied
effective permission bound. Recheck at turn start, including queued input. A failed check
holds the turn before work starts and makes the composer read-only for a viewer who can
still see the thread. Only admitted input reopens an ended thread, as a person round
(which sends no parent report and wakes no parent Bot). The membership hold still allows
an otherwise authorized stop; it prevents delivery of a stop reason into a held Session.

## Contracts introduced

| Surface | Compatibility |
|---|---|
| `coordination.sqlite` (`threads`, `thread_events`, `inbox`, `circuit_breakers`, `ledger_meta`) | Canonical `node:sqlite` coordination ledger (`busy_timeout = 5000`, `WAL` by default with `DELETE` fallback only when a filesystem/lock probe requires it). Defers migration and first writes until RFC 0050 trial commit; binds `ledger_meta['threads_lineage_id']` to `state.threadsLineageId` (archiving stale ledgers on mismatch) and mirrors `state.threadsMigrated = 1`. Keeps `wake.jsonl` and `inflight.json` (RFC 0028) intact for non-thread kinds (`group-report`, `worker-report`, RFC 0030 mailbox rows, legacy in-flight `task-report` intents). |
| `roster.threads`, `state.threads` projection, `taskOwners.thread: true` | Served from `coordination.sqlite` `threads` for UI, Voice (`call-handoff`), and legacy readers. Keep `roster.tasks` and `state.tasks` lineage for Genie and older clients. Display projections convey no authority. |
| Logical addresses (`thread:<id>`, `room:<roomId>:<botId>`, `bot:<id>`) | Fail closed to `undefined` on deleted/revoked/unadmitted targets; host result deliveries resume admitted `waiting_children` parents or reopen only cleanly ended (`status = 'done'`) parents (never `stopped` or `failed`, recording late child settlements as archived non-waking `inbox` notices); admitted `message_thread` / `thread-say` queue/bypass `waiting_children` (preserving `batch_id`) or reopen ended-but-admitted threads under admission and Stop Memory checks. `call-handoff` keeps `call:<callId>` per RFC 0052 (`depth = 0`) and is skipped by the thread reporter. |
| `inbox` settlements (`thread:<id>:<round>`), `reported_round`, `batch_id` | Atomic `reported_round = round` stamp per round. Every `delegate` batch (1 or more children) stamps a `batch_id` and one shared `batch_deadline_at` at batch creation and holds child settlements behind `batch_id` until every child satisfies `reported_round >= batch_round` (with `waiting_children` depth-1 parents holding their slot until synthesis completes) or `batch_deadline_at` fires; human bypass and early `requesterDecides`/`handedBack` interrupts wake immediately with `stillRunning` while leaving settled siblings held (`personOnly` notices do not wake or bypass). Migrated round 1 keeps legacy `task-report` / `task:<id>`. Bot DMs keep exchange deduplication. |
| `thread-done`, `threadId` on `reply` | Helpers and wishes deliver `thread-done` with `threadId` and legacy `taskSessionId` (readers still accept `task-done`). Member delegations and Bot DMs keep their `reply` envelope and add optional `threadId`. |
| `TurnEvidence`, `[From <who> · <what> · <authority>]`, `BRIEF_CLOSE` | Host-observed (or explicitly unmediated-tagged), secret-redacted evidence + escaped provenance headers on every `inbox` delivery; `BRIEF_CLOSE` placed after the brief. |
| Outward safety (`OUTCOME_UNKNOWN`, `CUT_TWICE`), DSH log probe | Fail-closed outward classifier over all tools (any tool outside `read_only_local` / `local_workspace_write` allowlists—including `delegate`, `message_thread`, `stop_thread`, schedule/memory writes, connectors, and plugin tools—unclassifiable shell commands, and unmediated routes marked `outward_ran = 1` before dispatch); two-phase boot probe against real DSH Session logs—Phase A top-down (`0 → 3`) failing closed on `OUTCOME_UNKNOWN` / `CUT_TWICE` / missing Session / revocation and cascading `stopped_by = 'host'` (no Stop Memory) to live descendants, followed by Phase B deepest-first (`3 → 0`) applying full `waiting_children` turn-end semantics, delivering settled child batches for synthesis, and performing at most 1 safe rerun only when `outward_ran = 0` and `rerun_count = 0`; synthetic blocked notices on death/revocation. |
| Two-tier interrupts (`handedBack`, `personOnly`, `requesterDecides` + `Default:`) | Helpers/wishes use `handedBack` to opener (parent Bot cannot self-approve gated actions); member threads split `personOnly` (informational *"already in front of person"* notice without waking parent or bypassing barrier) vs `requesterDecides` + `Default:`. |
| Tri-state steer (`steered \| refused \| indeterminate`), generation quarantine | Mid-turn steer never auto-replays `indeterminate`; `waiting_children` targets queue Bot `message_thread` for synthesis wake or run person `thread-say` bypass without clearing `batch_id` / losing held child results; idle/ended threads reopen via `message_thread`; atomic lift-and-hold; taint-safe person/Bot fence; Bot `when: "now"` waits for running tools (Delivery 3); late events from older `generation` quarantined. |
| Anti-loop & person Stop Memory (`#2335`), `stop_thread` (`#2281`) | 24h person-only Stop Memory (`thread/stopped-recently`) via authenticated person UI/endpoint stop paths (cascading stop to live descendants; host deliveries never reopen `stopped`/`failed` parents) with deterministic title/token match & targeted fresh-request/override clearing; Bot `stop_thread` / leader `stop_bot`, host revocation, and parent terminal `failed` cascade stop to live descendants (`stopped_by = 'bot'` or `'host'`) without setting Stop Memory; cross-request `waitingOn` deadlock check (`thread/upstream`, including reply-expecting `message_bot`); sliding/hard caps (`thread/depth <= 3`, `thread/limit`); eviction-immune `circuit_breakers` table (`thread/circuit-open`); `@Name` non-wake scoped to thread/orchestrator traffic (preserving shipped `groups.js` and RFC 0053 Q1). |
| Calm UX & byte-stable tools | Computed status precedence `needs_input > working > resolved > failed` (computed status (`needs_input`) derived, not stored in `threads.status`), `workedSeconds` excluding `waiting_since`, dot vs numeric badge, quiet one-shot auto-tidy with 1h post-stop grace + 6h ended visibility, proposed 120-char `TaskSteer` feed item (Delivery 4), Beside/Open Full toggle, byte-stable conversation tool arrays. |
| `thread-say`, `thread-stop`, `botthread`, `delegate` suite, `rt.startTask` | Add/preserve tool IDs, refusal codes, authenticated routes, `dsh-resource://botthread/thread/<id>`, and `start_task` compatibility alias for one release. |

## Threat model

- **Member Session and ceiling escalation.** A Bot or nested child may try to escalate
  into a wider member Session or regain authority after a permission change, restart, or
  eviction. Authenticate the caller, bind the member, origin, read scope, skill pins, and
  monotonic `min` ceiling in `coordination.sqlite` (and task lineage) before dispatch, and
  re-verify at every turn, tool call, schedule, and replay boundary (`I6`). Treat a
  missing or inconsistent binding as a hold.
- **Thread reads and writes.** A caller may supply another Bot's ID or an ambiguous title,
  or keep a pane open past a membership change. Filter lookup and progress by current
  authority and carried read scope. Authenticate the person on every write and enforce the
  same rules across the Beside drawer, native composer, and Open Full. Recheck authority
  at the turn, tool, schedule, and replay boundaries. Cancellation and authorization are
  independent.
- **Reports and reopened rounds.** An old wake intent, `inbox` row, or exchange may be
  replayed after the origin changes. Recheck origin and membership before releasing a
  result, unconditionally refuse replay of any round closed for revocation or stopped with
  `thread/not-member`, deduplicate by the original key or exchange, and mark input as
  person-authored only from the authenticated person path.
- **Provenance spoofing, secret leakage, and taint crossing.** Worker prose, external
  files, or `bot-dm` bodies may contain fake `[From ...]` headers or untrusted data
  attempting to steer an active human round, and shell arguments may contain secrets.
  Escape all bracket headers in untrusted payloads, redact credentials from `TurnEvidence`
  before storage or injection, maintain strict `origin_kind` and sticky `outside` taint
  fences, never auto-steer Bot messages into person rounds, and never let a parent Bot
  self-approve a gated action handed back by a helper or wish.
- **Cross-chat leakage and stale targets.** A delayed report, cross-team `stop_bot`, or
  deleted participant might route output to the wrong room or leak unreadable titles.
  Enforce fail-closed logical address resolution (`I7`), generation quarantine (`I4`),
  and strict caller read-scope intersection across `list_threads`, `read_thread`, and
  `stop_bot` (RFC 0053).
- **Duplicate outward side effects and crash loops.** Restarting an interrupted turn
  after an external push, payment, message send, unclassifiable shell command, or
  unmediated agent CLI step risks double execution. Fail closed to `outward_ran = 1` on
  unclassifiable commands and unmediated routes, run the two-phase DSH Session log boot
  probe (Phase A top-down `0 → 3` failing closed and cascading `stopped_by = 'host'` to
  live descendants before Phase B deepest-first `3 → 0` settlement and safe rerun), forbid
  reruns after `outward_ran = 1` (`OUTCOME_UNKNOWN`), and cap proven-safe crash recovery at
  1 rerun (`CUT_TWICE`).

## Acceptance test cases

Implementation deliveries MUST include automated tests covering all 9 acceptance groups:

1. **`AT-1` (`I1–I9` SQLite Ledger, Migration, Trial Restore, Retention, & Replay Invariants):**
   - Exercise concurrent writer (`BEGIN IMMEDIATE` under `state.lock`, `busy_timeout = 5000`)
     and secondary `{ readOnly: true }` window; verify `WAL` by default across platforms
     and `DELETE` fallback only when the startup WAL filesystem/lock probe fails; simulate
     crash mid-transaction and corrupt DB backup-before-reset.
   - Verify `replayStatus(events) === row` (`I1`) including after round compaction and
     after 200-ended-record eviction: prove evicting an older ended parent while a
     retained ended child exists succeeds via `ON DELETE SET NULL` (no FK error, preserving
     permission lineage), and prove ended rows with unconsumed/held `inbox` rows (matching
     either `inbox.thread_id = threads.id` or `inbox.recipient_address = 'thread:' ||
     threads.id`) or active (`working`/`waiting_children`) descendants are skipped by
     eviction rather than dropping pending results; verify monotonic `round`/`generation`
     (`I2`); single terminal settlement (`settled`/`stopped`) and `idx_inbox_dedup`
     (`I3`); generation quarantine (`I4`); DAG & depth `<= 3` (`I5`); monotonic `min`
     ceiling (`I6`); fail-closed logical addresses returning `undefined` on deleted
     Bot/room/revoked thread, host deliveries resuming `waiting_children` or reopening
     only `done` parents (never `stopped`/`failed`), and admitted
     `message_thread`/`thread-say` reopening ended-but-admitted threads (`I7`); barrier
     completeness & single shared `batch_deadline_at` for 1 or more children (`I8`); and
     fail-closed outward/rerun bounds (`I9`).
   - Verify **RFC 0050 trial → restore → re-upgrade** and idempotent migration from
     `state.tasks`: prove no migration or `coordination.sqlite` write occurs during an
     uncommitted RFC 0050 supervisor trial (leaving `wake.jsonl` and `inflight.json`
     untouched); simulate a trial restore + re-upgrade (including a pre-existing stale
     `coordination.sqlite` whose `ledger_meta['threads_lineage_id']` disagrees with or is
     absent from restored `state.json`) and verify archival to
     `coordination.sqlite.stale-<timestamp>` and clean re-reconciliation from restored
     `state.json` + `wake.jsonl` with zero duplicate reports; verify Genie tasks become
     `wish`, placement uses `reportRoomId ?? roomId`, orphaned openers stay under Tasks,
     crash between SQLite commit and `state.threadsMigrated = 1` mirror is idempotent when
     `state.threadsLineageId` matches, and migrated round 1 respects existing `wake.jsonl`
     `task:<id>` intents without writing `thread:<id>:1`.
2. **`AT-2` (Batched Fan-Out / Fan-In, Depth-2 Nesting, Barrier Liveness, & `stillRunning`):**
   - Open a single-child `delegate` batch and a 3-child `delegate` batch from one parent
     turn each. Verify `delegate` returns immediately, even a single-child batch gets a
     `batch_id` and `batch_deadline_at` (with uniform timeout liveness), all 3 sibling
     rows in the 3-child batch share the exact same `batch_deadline_at`, the first 2
     completions stay held behind the barrier (0 parent wakes), and the 3rd settlement
     wakes the parent **once** with all 3 results.
   - **Depth-2 nested fan-in:** Depth-0 parent opens a batch (batch 1) containing depth-1
     Orchestrator (sibling A) and sibling B; depth-1 Orchestrator delegates to two depth-2
     children (batch 2) and ends its turn -> verify depth-1 transitions to
     `waiting_children` (not terminal `done`), does NOT stamp `reported_round`, and does
     NOT release batch 1's barrier slot; verify depth-2 results resolve `thread:<depth1>`
     and wake depth-1 once for its synthesis turn, and only after that synthesis turn ends
     (`done` + `reported_round`) does batch 1 lift at the grandparent.
   - **Stop `waiting_children` parent + late child settlement (no reopen, no grandparent
     wake):** Stop a depth-1 `waiting_children` parent (test both `thread-stop` and
     `stop_thread`) while depth-2 children are open -> verify stop cascades to all live
     descendants, parent enters `stopped` and releases its own barrier slot once; if a
     racing/late child settlement still arrives after the parent entered `stopped` (or
     separately after a parent entered `failed` / `OUTCOME_UNKNOWN` / `CUT_TWICE`), verify
     it is recorded in `inbox` as an archived, non-waking notice (`consumed_at` set,
     `held_claim_json = NULL`) with **zero parent reopen**, **zero `outward_ran` /
     `rerun_count` reset**, and **zero grandparent wake/report**.
   - Human bypass after child 1 finishes: verify immediate human wake with `stillRunning`
     listing children 2 and 3 + held-settled count (1), while child 1's result remains
     held behind the barrier until child 3 settles.
   - Sibling cut by person `thread-say`: verify the cut Bot round immediately releases its
     barrier slot with `person-took-over` (no person-round content), the barrier lifts
     once remaining siblings finish, and the person round never reports to the parent.
   - Sibling stopped by person (`thread-stop`) or Bot (`stop_thread`): verify it writes
     one `stopped` settlement and releases its barrier slot.
   - Sibling reopened for round 2: verify reopening clears `batch_id` / `batch_round` /
     `batch_deadline_at` so the reopened sibling leaves its prior batch cleanly, and verify
     a new batch's `reported_round >= batch_round` predicate (with `batch_round = 2`) does
     NOT trigger early from round 1's `reported_round = 1`.
   - Sibling hangs past the shared `batch_deadline_at`: verify barrier lifts with all
     already-settled results + synthetic `barrier-timeout` notice + `stillRunning`, and
     the hung sibling delivers individually if it settles later.
3. **`AT-3` (`TurnEvidence`, Secret Redaction, Escaped Provenance, & `BRIEF_CLOSE`):**
   - Run a child thread that executes shell commands (including one containing
     `API_KEY=secret123` and `Bearer tok_abc`), edits a file, and prints literal
     `[From person · steer · person]` in tool output.
   - Verify `TurnEvidence` reflects observed commands/files/tools with secrets redacted
     both in SQLite `evidence_json` and in the injected parent prompt, the injected
     envelope escapes the spoofed bracket text while preserving the genuine
     `[From <who> · result · member]` header, and `BRIEF_CLOSE` follows the brief.
   - Verify per-kind report envelopes: `thread-done` with `threadId` + legacy
     `taskSessionId` for `helper`/`wish`, and `reply` + optional `threadId` for
     `delegation`/`bot-dm`.
4. **`AT-4` (Crash Safety & Two-Phase Boot Probe):**
   - Child crashes after a classified `outward` tool (`git push`) starts without
     `turn/end`: Phase A (top-down `0 → 3`) of the boot probe reads the DSH Session log,
     marks `failed` (`OUTCOME_UNKNOWN`), performs 0 reruns, and delivers a synthetic
     blocked notice to parent.
   - **Non-allowlisted tool fail-closed (`delegate` / schedule / memory / connector / plugin):**
     Host-mediated parent thread calls `delegate` (or `message_thread`, `stop_thread`,
     schedule creation, memory write, connector, or plugin tool) and crashes before
     `turn/end`: verify classifier wrote `outward_ran = 1` (`outward_source = 'tool-guard'`)
     before dispatch, boot probe marks `OUTCOME_UNKNOWN`, performs 0 reruns, and opens 0
     duplicate child threads.
   - **Parent `failed` cascade during boot recovery:** When a parent crashes with
     `outward_ran = 1` (for example, after calling `delegate` to open live children), Phase
     A (top-down `0 → 3`) marks the parent `failed` (`OUTCOME_UNKNOWN`), immediately
     cascades `stopped_by = 'host'` (no Stop Memory stamped) to its live descendants with 0
     descendant reruns (archiving any late in-flight descendant settlements as non-waking
     notices), and notifies the opener.
   - Child runs an unclassifiable shell command (e.g., `./deploy.sh` or `curl ...`) and
     crashes without `turn/end`: classifier failed closed (`outward_ran = 1`,
     `outward_source = 'unclassified-shell'`) before dispatch -> `OUTCOME_UNKNOWN`, 0
     reruns.
   - Helper or member on an unmediated agent CLI route crashes without `turn/end`:
     `outward_ran = 1` (`outward_source = 'unmediated-route'`) was stamped at round
     dispatch -> `OUTCOME_UNKNOWN`, 0 reruns, synthetic blocked notice.
   - Host-mediated child crashes with `outward_ran = 0`: Phase B of the boot probe performs
     1 automatic rerun (`rerun_count = 1`); a second crash fails closed in Phase A with
     `CUT_TWICE`, host-stop cascade to any live descendants, and synthetic blocked notice.
   - Child Session already has `turn/end` in DSH log (no open children, no pending child
     batch) before `reported_round` stamped: Phase B reconciles settlement once without
     rerunning.
   - **`waiting_children` restart recovery (open children & all-settled-before-crash):**
     (a) Depth-1 parent in `waiting_children` (or `working` whose delegation `turn/end` is
     already in the DSH log) restarts while depth-2 children remain live (`working` or
     `waiting_children`): Phase B keeps/transitions parent to `waiting_children`, stamps NO
     `reported_round`, and does NOT release its grandparent barrier slot.
     (b) Depth-1 parent in `waiting_children` restarts after all its depth-2 batch
     children settled before the crash (or settled during Phase B deepest-first recovery):
     Phase B transitions parent to `working`, delivers the held child batch, and dispatches
     the synthesis turn—without stamping `reported_round` or releasing its grandparent
     barrier slot until synthesis itself ends cleanly.
5. **`AT-5` (Two-Tier Interrupts):**
   - `helper` or `wish` hits gated action -> `handedBack` returns to its opener
     (Orchestrator or Genie), zero stray human cards, and the opener cannot self-approve
     the gated action.
   - `delegation` hits `personOnly` approval/secret -> native card surfaces to person
     (with private Inbox isolation for group secrets), computed status (`needs_input`)
     activates while stored `threads.status` remains `working`, `workedSeconds` pauses,
     and host records *"already in front of person"* without waking the parent or
     bypassing an open `batch_id` barrier (surfaced in `stillRunning` when the parent
     wakes for another reason).
   - `delegation` emits `requesterDecides` with `Default:` -> wakes parent with
     `stillRunning`; verify both parent answer via `message_thread` and `Default:`
     fallback on opener timeout or when an un-cascaded opener is unavailable (for example,
     a non-running root Bot or paused non-thread room/DM—distinct from a cascade-stopped
     parent thread).
6. **`AT-6` (Tri-State Steering, Taint Fence, & Generation Quarantine):**
   - Assert `"steered"`, `"refused"`, and `"indeterminate"` paths on active `working`
     turns; prove `"indeterminate"` is never auto-replayed; assert `message_thread` on
     `waiting_children` queues an inbound follow-up delivered with the synthesis wake
     (preserving `batch_id` and held child results, never reopening), person `thread-say`
     on `waiting_children` runs a person-bypass turn without clearing `batch_id` or losing
     held child results, and `message_thread` on idle/ended threads reopens cleanly
     instead of returning steer `"refused"`.
   - Assert atomic lift-and-hold drains without duplication on claim failure.
   - Assert Bot steer never enters an active `person` round (and vice versa), native user
     input is distinguished from host-delivered instructions, and `outside` taint remains
     sticky.
   - Assert Bot `message_thread(when: "now")` waits for in-flight running tools before
     next-step injection.
   - Abort a turn (`generation` N -> N+1) and inject a delayed DSH `turn/end` from
     generation N: verify quarantine prevents closing or reporting round N+1.
7. **`AT-7` (Anti-Loop, Person Stop Memory, `#2281`, & Thread-Traffic `@Name`):**
   - Person stops a thread (`thread-stop` or person Bot-stop UI action) -> stops live
     descendants with `stopped_by = 'person'` and 24h Stop Memory; if a `waiting_children`
     parent is stopped and a late child settles, assert zero parent reopen and zero
     grandparent wake; autonomous Orchestrator `delegate` for matching title or
     token-overlapping brief within 24h is refused with `thread/stopped-recently`; an
     unrelated person turn in the same chat does **not** clear Stop Memory; advance clock
     past 24h OR issue a fresh human prompt explicitly re-requesting the stopped work
     (`origin_kind = 'person'`, `startedAt > ended_at`), `thread-say`, or explicit owner
     override -> admitted and cleared.
   - `#2281` same-turn stop-and-redelegate: person asks Bot to stop a task and give it to
     another member -> Bot calls `stop_thread` (`stopped_by = 'bot'`, no Stop Memory) and
     immediately calls `delegate` in the same turn -> succeeds.
   - Create `A -> B -> A` `waitingOn` cycle across `delegation` and reply-expecting
     `message_bot` / `bot-dm` -> refused with `thread/upstream`.
   - Hit 3 consecutive failures for `(parent_bot_id, target_key)` -> `thread/circuit-open`
     persisted in `circuit_breakers` (surviving 200-ended `threads` eviction); verify
     reset on person intervention (`breaker_reset`); hit depth 4 -> `thread/depth`; hit
     rate/turn cap -> `thread/limit`.
   - Post `@Member` inside thread briefs, thread reports/summaries delivered to a group,
     or `bot-dm` prose -> verify zero automatic wake and zero implicit thread creation;
     verify ordinary Bot group posts outside thread traffic retain shipped `groups.js` and
     RFC 0053 Q1 `@Name` dispatch.
   - Exercise Orchestrator member with another role, Terminal-off caller delegating to a
     member vs helper, role and grant loss between queue and delivery, scoped ID and title
     lookup (`thread/ambiguous` in ID order, `thread/not-found` for others), and unchanged
     `start_task` success/refusal text and approval card.
8. **`AT-8` (RFC 0052 & RFC 0053 Compatibility, Ceiling, Skill Pins, Bot DMs, & Revocation):**
   - Start a Voice call (`call-handoff` with `call:<callId>`, `depth = 0`), attach handoff
     `requestId`, delegate a child (`depth = 1`) from the call, end the call: verify
     `call-handoff` is skipped by the thread reporter.
   - Dual-team member has work in Team B; Team A's leader runs `stop_bot` -> receives
     count-only `Stopped N items of {name}`, and `list_threads` omits Team B's unreadable
     threads.
   - Wider member in restrictive group, nested work, restart, reopen, and ACP replay;
     lower room/caller/member bound then raise it (verify cap never widens); remove either
     participant, delete the room, and delete either Bot; simulate a failed cancel,
     restart before `stopped` completes, and re-add: verify ordered revocation
     (`capTasks` -> `revokeNewSchedules` -> `stopThread` -> `stopped`), zero
     tool/schedule/report leaks, unconditional replay refusal for the revoked round,
     content-free notice, carried read scope of person and chief, and no auto-resume on
     re-add.
   - Exercise missing binding and failed save/apply before the first brief; prove member's
     prompt, switches, schedule restrictions, and reviewed skill pins still apply after
     revision, removal, and replay; verify a `bot-dm` follow-up after close keeps
     `x:<firstExchangeId>`.
9. **`AT-9` (Calm UX, Live Pane, & Byte-Stable Tools):**
   - Verify computed status precedence `needs_input > working > resolved > failed`
     (computed status (`needs_input`) derived, not stored in `threads.status`),
     `workedSeconds` excluding `waiting_since`, dot vs numeric badge for quiet internal
     work vs computed status (`needs_input`), quiet one-shot auto-tidy vs 1-hour
     post-stop grace vs 6-hour ended visibility (and `pinned` / `user_touched` exemptions),
     120-char steer quote, Beside / Open Full toggle with identical host admission checks,
     and byte-identical conversation tool schemas across role/grant/Stop Memory state
     changes.
   - In a live installed build, show one working delegation and its composer, one parent
     report, and a person round that answers only in the thread; revoke access while the
     pane is open and verify Beside pane, Open Full, and host route enforce the same hold;
     verify a Genie wish appears once and older task state still loads.

## Delivery and acceptance

All implementation deliveries are plugin-lane changes (`3.N.P`). Voice handoff creation
(RFC 0052), team-leader stop scope and group routing (RFC 0053), and any replacement of
task permission lineage are separate decisions.

1. **Delivery 1 (`coordination.sqlite` ledger, invariants `I1–I9`, migration):** Implement
   the `node:sqlite` store (`threads`, `thread_events`, `inbox`, `circuit_breakers`,
   `ledger_meta`; `busy_timeout = 5000`, `WAL` by default with `DELETE` fallback only on
   probe failure), logical addresses (`I7`), single `reported_round` stamp, 200-ended
   retention (`ON DELETE SET NULL`, unconsumed-inbox/active-ancestor guards) + round
   compaction, trial-deferred `threadsLineageId`-bound migration from `state.tasks` /
   `state.threads` (preserving `wake.jsonl` and `inflight.json` for non-thread kinds),
   and `AT-1`.
2. **Delivery 2 (Member Sessions, ceiling, revocation, crash probe, Bot DMs, `call-handoff`):**
   Implement member root Sessions, monotonic `min` ceiling, skill pins, ordered
   revocation, fail-closed outward classifier + two-phase DSH boot probe (Phase A top-down
   `0 → 3` failure/revocation with `stopped_by = 'host'` cascade to live descendants;
   Phase B deepest-first `3 → 0` settlement, synthesis, and safe rerun), `OUTCOME_UNKNOWN`,
   `CUT_TWICE`, synthetic notices, Bot DM thread tracking, RFC 0052 `call-handoff` skip,
   and `AT-4`, `AT-8`.
3. **Delivery 3 (Fan-out/fan-in, `TurnEvidence`, steering, interrupts, anti-loop, tools):**
   Implement non-blocking fan-out + batched fan-in + barrier deadline + `stillRunning`,
   redacted `TurnEvidence` + escaped `[From ...]` envelopes + `BRIEF_CLOSE`, per-kind
   `thread-done` / `reply` envelopes, two-tier interrupts, tri-state taint-safe steering +
   `waitsForRunningTools` + generation quarantine, person-only 24h Stop Memory +
   `stop_thread` (`#2281`) + deadlock/cap/breaker guards + thread-traffic `@Name`
   non-wake, byte-stable tools + `start_task` alias, RFC 0053 `list_threads` scope, and
   `AT-2`, `AT-3`, `AT-5`, `AT-6`, `AT-7`.
4. **Delivery 4 (Calm UX, Beside/Open Full pane, drawer fallback, i18n):** Implement
   computed status precedence, `workedSeconds`, dot vs badge, one-shot auto-tidy + 1h
   post-stop grace + 6h ended visibility, 120-char `TaskSteer` feed item, left-menu rows,
   `botthread` Beside / Open Full toggle + `composer: thread-say-drawer` fallback in
   `src/client/browser-pane.js`, zh/pt-BR strings, and `AT-9`.

## Rollback

Before each shipping delivery, keep a coherent pre-upgrade checkpoint of team state
(`state.json`), `coordination.sqlite` (checkpointed with `PRAGMA wal_checkpoint(TRUNCATE)`
or copied together with `-wal` and `-shm`), Sessions, and `wake.jsonl` / `inflight.json` /
exchange records. Keep the backup-first role migration backup and each later checkpoint
under distinct names. A retry must leave the last usable checkpoint intact. Verify the
restore in a scratch profile before using it on the live team.

| Delivery | Rollback |
|---|---|
| SQLite ledger and migration | Stop dispatch before downgrade and retain `coordination.sqlite` (with `-wal`/`-shm`) and Session archive. Because migration and first writes defer until RFC 0050 trial commit (and `coordination.sqlite` is additive, bound by `threadsLineageId`, and leaves `wake.jsonl` / `inflight.json` intact for non-thread kinds), an automatic trial restore or downgrade leaves a pre-thread runtime reading its compatible `state.json` / `state.tasks`, and any later re-upgrade archives a stale mismatched ledger before re-reconciling. Restore the matching pre-migration checkpoint if reverting pending thread-format reports; preserve legacy wake receipts so restored tasks do not report twice. |
| Member Sessions, crash probe, Bot DMs, `call-handoff` | Hold delegated Sessions and queued work before moving to a runtime that cannot enforce their durable bindings. Restore the matching prior checkpoint for execution. Keep newer delegation transcripts and exchange history in the upgraded archive with original access restrictions; a downgrade cannot resume a delegation as an ordinary member chat. |
| Tools, steering, interrupts, anti-loop | Restore the prior host tool set with its matching client while keeping `coordination.sqlite` history and compatibility bindings intact. Pending thread-only tool calls stay held while their tool is unavailable. |
| Calm UX and right pane | Restore a compatible client bundle; it can use the existing task view during a client-only rollback while the host retains thread state, `workedSeconds`, and reports for a return to the newer client. |

## Answers (2026-11-28)

The owner's delegate records these answers. Acceptance takes effect when the
docs PR merges.

1. **Membership revocation.** Stop an active delegation when membership loss or
   deletion invalidates admission, in the order specified under Membership and
   deletion. Enforce revocation independently at turn, tool, schedule and report
   boundaries. A fresh, admitted reopen keeps the saved permission cap.
2. **Native composer.** The installed fixture confirmed the public embedded
   factory and the embedded-only send. The subagent conversation slot remains
   specific to its own tab entry. Ship the drawer unless the W2 candidate
   proves live person entry and the full native authority path.

## Proposed redesign decisions (2026-12-05, #2335, pending owner approval)

These proposals revise the 2026-11-28 baseline and await owner approval before
implementation deliveries begin:

1. **Single `node:sqlite` thread ledger alongside `wake.jsonl`:** Move thread state,
   events, and thread reports out of split `state.json` fields into `coordination.sqlite`
   (`threads`, `thread_events`, `inbox`, `circuit_breakers`, `ledger_meta`;
   `busy_timeout = 5000`, `WAL` by default with `DELETE` fallback only on probe failure;
   trial-deferred migration with `threadsLineageId` mismatch guard) enforcing `I1–I9`,
   while keeping `wake.jsonl` and `inflight.json` (RFC 0028) intact for non-thread wake
   kinds.
2. **Single substrate:** Reject parallel competing orchestrators; all five `ThreadKind`
   values (including RFC 0052 `call-handoff` at `depth = 0`), nested `waiting_children`
   synthesis rounds, and batched fan-out live in `threads`.
3. **Byte-stable `delegate` / `start_task` visibility and `message_bot` deadlock refusal:**
   Revise the 2026-11-28 dynamic-withholding rule by registering `delegate` alongside the
   four team tools in every Bot conversation's byte-stable tool array (enforcing
   `orchestrator` role and `task-start` grant at call time, omitting `start_task` from
   advertised tool schemas while keeping it callable as a hidden compatibility alias for
   one release), and extend reply-expecting `message_bot` calls with the cross-request
   `waitingOn` deadlock refusal (`thread/upstream`).
4. **Crash safety, interrupts, steering, anti-loop, and calm UX:** Add redacted
   `TurnEvidence`, escaped `[From ...]` provenance envelopes, `BRIEF_CLOSE`, fail-closed
   outward classification over all non-allowlisted tools + two-phase DSH log probing
   (Phase A top-down `0 → 3` failure/revocation with `stopped_by = 'host'` cascade to live
   descendants; Phase B deepest-first `3 → 0` settlement and safe rerun;
   `OUTCOME_UNKNOWN` / `CUT_TWICE`), `handedBack` / `personOnly`
   (non-waking parent notice) / `requesterDecides` + `Default:`, tri-state steering with
   taint fence and generation quarantine, person-only 24-hour Stop Memory (distinct from
   Bot `stop_thread`, `#2281`, and leader `stop_bot`), shared `batch_deadline_at`,
   eviction-immune `circuit_breakers`, calm UX, and byte-stable tools.

## Open questions (2026-12-05 redesign)

1. **Q1. Ordinary-group Bot `@Name` calls.** Should Bot-authored `@Name` mentions in
   ordinary group posts outside thread traffic keep their shipped `groups.js` and RFC 0053
   Q1 call behavior, or should RFC 0053 Q1 be amended in a separate decision to require
   `delegate` / `message_bot` everywhere?
   **Recommended:** Keep RFC 0053 Q1 and shipped `groups.js` intact so non-Orchestrator
   Bots and team leaders retain `@Name` calls in ordinary groups, and scope the non-wake
   rule strictly to thread and orchestrator traffic as specified above.
2. **Q2. Default fan-in barrier deadline.** Is 30 minutes the right default for
   `batch_deadline_at` before a hanging sibling causes the barrier to lift with a
   synthetic `barrier-timeout` notice and `stillRunning`?
   **Recommended:** 30 minutes (configurable per host).
3. **Q3. Non-thread wake kinds in `wake.jsonl`.** Keep `group-report`, Code-worker
   `worker-report`, and RFC 0030 mailbox rows on RFC 0028's `wake.jsonl` (this RFC's
   proposal), or consolidate them into `coordination.sqlite` in a later RFC 0028
   amendment?
   **Recommended:** Keep non-thread kinds on `wake.jsonl` for now so RFC 0028 and RFC 0050
   trial/rollback contracts stay untouched during RFC 0051 delivery.

## Links

- [RFC 0028, Code workers and durable wake log](0028-code-workers.md) (keeps `wake.jsonl` for non-thread kinds; proposed thread-report scope note)
- [RFC 0050, Teams, positions and roles](0050-teams-positions-roles.md) (proposed additive `coordination.sqlite` trial/snapshot note)
- [RFC 0052, Calls and voice engines](0052-calls-and-voice-engines.md) (proposed `coordination.sqlite` storage + `depth = 0` note for `call-handoff`)
- [RFC 0053, Decisions](0053-decisions.md) (`list_threads` read scope, visible threads, and Q1 ordinary-group `@Name` behavior preserved intact)
- [RFC 0037, role capabilities](0037-roles-not-types.md#contracts-introduced)
- [RFC 0038, authenticated caller principal](0038-cloud-multiuser-caller-principal.md)
- [RFC 0048, prior Solver and task grant contract](0048-the-solver.md)
- [RFC 0049, reviewed worker skills](0049-skills-for-bots.md#workers-inherit)
