# Omni Channel Host Seams & Bridge Contract

This document specifies the `omniTeam` host extension seams in `@automagik/bots-dsh` (`apps/bots-dsh`) and the seven validated channel-bridge patterns for external channel plugins such as `@automagik/omni-channels-dsh`.

`apps/bots-dsh` owns team state (`state.json`), Bots, group rooms, permission gates, cards, and host extension hooks. External channel plugins inject the `omniTeam` Cordis service and integrate strictly through those seams rather than mutating internal session logs or duplicating team persistence.

---

## 1. `omniTeam` Host Extension Seams

### 1.1 Hook Surface (`src/host/extend.js`)

All hooks return a disposer function that removes the registration when the calling plugin unloads. Hook registrars validate inputs fail-closed (non-functions and empty or unsafe endpoint names throw).

| Hook | Signature | Contract |
|---|---|---|
| `rt.hooks.groupCards(fn)` | `fn({ kind, sessionId, roomId, botId, roomSessionId }) => boolean \| { allowed: boolean, origin?: unknown }` | Gates `ask_user` (`kind: 'question'`) and `show_view` (`kind: 'view'`) inside group member sessions. Fails closed (`{ allowed: false }`) when no hook allows, on `false`/falsy/async Promise returns, or on throw. Optional `origin` is sanitized (strips functions, cycles, `toJSON`, `__proto__`) and stored on the opened card as `channelOrigin`. |
| `rt.hooks.endpoint(name, fn, { read })` | `fn(body, signal, windowProof) => unknown` | Registers a `POST /api/omni-ui` endpoint. Set `read: true` for read-only hosts. |
| `rt.hooks.around(name, fn)` | `fn(body, signal, next) => unknown` | Wraps an existing plugin endpoint; `next(nextBody = body)` invokes it at most once. |
| `rt.hooks.view(fn)` | `fn() => Record<string, unknown>` | Merges fields into revisioned `state` responses (throws leave fields out). |
| `rt.hooks.live(fn)` | `fn() => Record<string, unknown>` | Merges fields into every live `state` poll answer. |
| `rt.hooks.sessionOwner(fn)` | `fn(sessionId) => { botId, label?, instructions? } \| undefined` | Identifies the Bot owning an external run session. `instructions` is optional: the session's whole effective text for ACP agents (`acp-claude`, `acp-codex`), which read no `ctx.systemPrompt` section. See 1.1.1. |
| `rt.hooks.mainRules(fn, { order })` | `fn(botId) => string \| undefined` | Appends ordered prompt rules for the Main / Omni operator Bot. |
| `rt.hooks.rules(scope, fn, { order })` | `fn(botId, sessionId, { teams }) => string \| undefined` | Appends ordered prompt rules matching `{ position: 'chief' }` and/or `{ role }`. |
| `rt.hooks.botModels(kind, source)` | `{ snapshot, pick, refresh? }` | Supplies model selection for a plugin-owned Bot kind. |
| `rt.hooks.role(def)` | `{ id, name, version?, tools?, capabilities?, prompt?, attachable?, order? }` | Registers a Bot role provider and its scoped tools. |
| `rt.hooks.genui` / `rt.hooks.media` | `publish`/`read`/`clear` and `register(name, fn)` | Publishes sanitized progress slices and serves binary card media (`src/host/genui.js`). |
| `rt.stepHooks.sendsOutside(fn)` | `fn({ tool, args, sessionId }) => boolean` | Classifies outbound external sends; throwing counts as `true` (fail-closed for Auto approval). |

Runtime readers exposed on `rt.extended`:

- `rt.extended.groupCardsFor(context)` -> `{ allowed: boolean, origin?: unknown }`
- `rt.extended.groupCardsAllowed(context)` -> `boolean`
- `rt.extended.endpointOf(name)`, `aroundOf(name)`, `endpointNames()`
- `rt.extended.view()`, `live()`, `sessionOwner(sessionId)`, `sessionOwnerRead(sessionId)`, `sessionBotOwner(sessionId)`, `sessionInstructions(sessionId)`, `botModelsOf(kind)`, `rulesFor(botId, sessionId)`

#### 1.1.1 ACP identity of an external session

A plugin that runs its own sessions (a channel thread, an Answer Mode child) puts the same text it gives its `ctx.systemPrompt` section in `sessionOwner`'s `instructions`. `prompt.js` sends it to the ACP agent with the owning Bot's name and role, which always come from the team's record.

- Make `instructions` a getter: the hook is also read for approvals and stop notices, which never need the text.
- It is read once each time the identity is resolved, and that can happen more than once in a turn: the ACP adapter's tool decisions ask for the identity too. It reaches the agent when its process starts. Keep it cheap to read and the same from turn to turn.
- It fails closed. Nothing is sent when the owner is unknown, unreadable or disputed, when two hooks supply a text, when the text is empty or not a string (a promise included), or when the team host knows the session as a Bot's, a DSH bot's, a task's, a group's or a schedule's (one whose owner Bot is known).
- These are checked before and after the text is read, and nothing is sent if one changed: the registered hooks, which hooks answer and the `botId` and `label` they give, the Bot's record, name and role, whether the team in memory is current, and that the team host does not know the session. The text is not read a second time, so a hook that changes only its text is not refused; the next resolution reads the new one.
- It opens nothing. The session keeps the toolset it has with no identity: the native-tools switch stays blocked, and no extra folder, role prompt, speed or DSH tool request goes with it. By default, a Codex model that keeps its own tools (`nativeKeptModels` in `apps/acp-dsh`) still runs with them and without DSH's tools; explicit configuration can change that. Do not count on `thread_say` there. The session's permissions and tool rules stay the plugin's and DSH's.
- A child session does not inherit it: the hook must name each session itself.

### 1.2 Channel Turn & Card Settlement Seams (`src/host/channel.js`, `tools.js`, `approvals.js`, `parts.js`)

- **`rt.sendUser({ sessionId, content, requestId, voicePane, mode = 'queue' }, humanCurrent)`**
  - Resolves Bot IDs, room IDs, or earlier parts of either to the current active Session.
  - `mode`: `'queue'` (default) or `'steer'`. Invalid values throw `bot/invalid`.
  - Hidden peer delegation guard: if the target session is currently running a hidden Bot-to-Bot turn (`source.kind === 'bot'` for non-user-audience requests, stops, or handoffs), `mode: 'steer'` degrades cleanly to `'queue'` so foreground user messages never steer inside hidden peer work.
  - Fallback on race: if `ctx.sessionController.prompt` rejects with `code: 'session/steer-unavailable'` (turn ended before steer landed), `sendUser` automatically retries once with `mode: 'queue'`.
  - `POST /api/omni-ui` endpoint `'send'` accepts optional `mode: 'queue' | 'steer'`.
- **`rt.answerQuestion(sessionRef, questionId, answer, optionsOrRequestId)`**
  - Resolves Bot IDs, earlier own-chat parts, earlier group-member parts, or direct session IDs.
  - Accepts `{ requestId }` (or a bare string `requestId`, non-empty and `<= 256` characters; invalid/oversized values throw `bot/invalid`), propagates `rpcId: requestId` on `reply.source`, and enforces cross-surface idempotency:
    - Keyed per `(kind, cardId)` in a process-local 500-entry FIFO map (`MAX_CARD_REQUESTS = 500`): replaying the same `requestId` for the same `(kind, questionId)` returns `true` even after a part switch without queueing a second followup (and awaits in-flight duplicates).
    - Reusing a `requestId` for a different card or card kind throws `bot/invalid`.
    - Answering an already-settled question with a different (or omitted) `requestId` throws `bot/stale`.
  - For group cards (`roomId !== undefined`), verifies `rt.groupOwners.get(sessionId)` still matches `{ roomId, botId }`; otherwise fails closed with `bot/stale`.
  - Uses `WeakSet` in-flight locking and restores `state.questions[sessionId]` if `agent.followup` or `ctx.sessions.flush` fails.
  - `POST /api/omni-ui` endpoint `'answer-question'` forwards optional `requestId`.
- **`rt.answerView(sessionRef, viewId, actionOrAnswer, valuesOrOptions, maybeOptions)`**
  - Symmetric with `answerQuestion` for interactive `show_view` cards (`state.views`), sharing the same `(kind, viewId)` `requestId` idempotency (`<= 256` chars, 500-entry FIFO map) and group seat ownership check.
  - Accepts either object form `answerView(sessionRef, viewId, { action, values }, options)` or positional form `answerView(sessionRef, viewId, action, values, options)`.
  - Validates inputs via `validateViewAnswer` (`deep-view/core`), formats via `viewReply` (`src/host/parts.js`), guards concurrent in-flight answers, restores `state.views[sessionId]` on flush error, and persists via `rt.save()`.
  - `POST /api/omni-ui` endpoint `'view-reply'` delegates to `rt.answerView` and forwards optional `requestId`.
- **Approvals & Privacy Air-Gap (`src/host/approvals.js`)**
  - `rt.onApproval((kind, data) => ...)` emits `'open'` and `'settled'` events.
  - `rt.approvalsView()` lists pending approvals for local Desktop/web UIs. Entries flagged by `rt.privateApprovalNote(request)` carry `localReview: true` in both `onApproval('open')` and `approvalsView()`: `onApproval('open')` scrubs `tool`, `reason`, and `detail: {}`, whereas `approvalsView()` still carries raw `tool`, `reason`, and `detail` alongside `localReview: true` (external channel bridges must always check `localReview === true` and never forward those fields).
  - `rt.answerApproval(id, choice, client)` rejects `client === 'im'` for any `localReview` entry with `code: 'bot/local-approval'`.
- **Group Log & Card Hooks (`src/host/groups.js`, `src/host/tools.js`, `src/host/store.js`, `src/host/roster.js`, `src/host/turns.js`)**
  - When `rt.extended.groupCardsFor(...)` permits a group `ask_user` or `show_view` card, `tools.js` logs the prompt via `rt.logRoom(room, { who, botId, questionId | viewId, text })`, enforces `allowCustom !== true` on group `ask_user` cards, attaches `roomId`, `botId`, and sanitized `channelOrigin` to the stored card, and ends the member's turn (`exec.concludeTurn?.()`).
  - Pending group seat cards are closed (`rt.closeCard(..., outcome)` and deleted from `state.questions` / `state.views`) when the member leaves the room (`dropGroupSession`, outcome `'dismissed'`), when the room is deleted (`deleteRoomHeld`, outcome `'dismissed'`), or when a human writes a new message in the room (`turns.js`, outcome `'replied'`).
  - `rt.onRoomLine(listener)` delivers room lines to channel plugins; adapters should skip lines carrying `questionId !== undefined || viewId !== undefined` because the card itself is dispatched from `state.questions` / `state.views`.

---

## 2. Seven Validated Channel-Bridge Patterns

External channel bridge plugins (such as `@automagik/omni-channels-dsh`) should implement the following seven patterns on top of the `omniTeam` seams above:

### Pattern 1: Interactive Approval, Question (`ask_user`), and View (`show_view`) Cards in DMs & Groups with Dual Fallback & In-Place Settlement

- **Card dispatch**: Watch `rt.onApproval`, `state.questions`, and `state.views`, gating delivery strictly to the originating paired/bound chat. Register `rt.hooks.groupCards` to permit `ask_user` and `show_view` only when the group turn originated from a supported channel chat.
- **Dual input fallback**:
  1. Render native buttons where the channel platform supports them (`<kind>:<id>:<choice>` callback payloads).
  2. Accept bare numeric replies (`1`, `1 3` for multi-select) targeting the newest open non-privacy card in that chat, while passing through out-of-range numbers or mismatched counts as ordinary chat messages.
  3. For multi-field `show_view` forms on buttonless channels, issue a short monotonic card code (`!card V<n>`) with numbered `<index>: <value>` field prompts, and require Bot `@mention` in groups so bare codes never hijack group conversation.
- **In-place settlement**: Track in-flight card deliveries (`inFlightCards`); when a card settles on Desktop, Pocket, or another surface (`onApproval('settled')` or disappearance from `state.questions` / `state.views`), edit the sent channel message in place (`— <answer>`) and remove buttons. If settlement races an in-flight outbound send, wait for `messageId` registration before issuing the edit.

### Pattern 2: Strict Privacy-Approval & Secret-Request Air-Gap + Withheld Banner

- **Never transmit sensitive payloads**: Whenever `entry.localReview === true` (on `onApproval('open')` or `approvalsView()`), send only a content-free pointer directing the user to review on their computer or phone. Never include command arguments, paths, or raw tool details in third-party channel messages.
- **Hard-refuse remote approvals**: Never allow channel buttons or numeric replies (`"1"` / `"2"`) to settle a `localReview` approval; `rt.answerApproval(id, choice, 'im')` also enforces this fail-closed on the host (`bot/local-approval`).
- **Secret isolation**: Group secret requests (`state.secretRequests` entries with `roomId !== undefined` or `groupPrivate === true`) belong strictly to the owner's private computer/Inbox and must never be sent into shared channel group chats.
- **Withheld surfacing**: When an open `ask_user` / `show_view` card cannot be routed to its originating channel (for example because the origin was tainted or unbound), surface a withheld notice via `rt.hooks.live` / `rt.hooks.view` so the Desktop UI tells the user why the card stayed local.

### Pattern 3: Turn-Origin Routing & Fail-Closed `mixed` Origin Tainting

- **Strict origin binding**: Bind outbound replies and typing indicators to the exact `(connectionId, chatKey, senderId, binding)` tuple captured when the inbound message entered `rt.sendUser`. Never broadcast Bot replies to every bound channel chat.
- **Fail-closed tainting**: Mark the session/room origin as `mixed` immediately whenever Desktop, an API turn, a schedule, or a different channel chat joins or opens work on that conversation, cutting off outbound forwarding so private context never leaks across chats.
- **Async continuation safety**: Carry launch origins across `turn/end` only for one-shot background jobs and one-shot subagents whose settlement fires once; fail closed on continuable subagents whose later resumes cannot be distinguished from the initial launch.

### Pattern 4: Pre-Card Redelivery Deduplication Backed by Flush-Barrier Durability

- **Deterministic `requestId`**: Assign deterministic inbound request IDs (`im:<platform>:<connId>:<chatKey>:<platformMsgId>`) on every channel delivery.
- **Flush barrier**: Persist inbound deduplication state only after confirming the target DSH session flushed the prompt (`ctx.sessions.flush`), and check prior admission **before** interpreting bare numeric replies (`"1"`) or `!card` replies so a restart redelivery can never accidentally approve or answer a newly opened card.
- **Cross-surface idempotency**: Pass unique `requestId` values to `rt.answerQuestion(..., { requestId })`, `rt.answerView(..., { requestId })`, and `rt.sendUser({ ..., requestId, mode })`.

### Pattern 5: Workspace-Fenced Outbound Markdown Image & Deliverable File Extraction

- **CommonMark extraction**: Parse outbound assistant/room Markdown with a two-phase CommonMark container/leaf + inline scanner to locate `![alt](path)` images and deliverable `[label](path)` links (ignoring fenced/inline code and source-line anchors such as `#L12-20`).
- **Containment enforcement**: Resolve paths via realpath inside the active workspace, `extraDirs`, or approved part folders only—explicitly excluding `.dsh`, team data directories, and private Bot directories.
- **Ordered staging**: Stage media uploads per chat ahead of subsequent text replies and interactive cards so charts and deliverable files arrive in order and never overtake follow-up cards.

### Pattern 6: Per-Chunk Delivery Resume (`WeakMap`), Write-Timeout Drop & Platform-Safe Markdown Slicer

- **Ambiguous timeout handling**: Never retry an HTTP write timeout (`error.unknown === true`); dropping ambiguous writes prevents double-posting to external chats.
- **Per-chunk resume (`WeakMap`)**: Track already-delivered message chunks in a `WeakMap` keyed by the outbound job so transient retries resume from the exact failed chunk instead of re-sending earlier chunks.
- **Platform-safe formatting & slicing**: Protect inline code spans and link URLs before applying emphasis transforms, slice strictly on Unicode code-point or UTF-16 boundaries without splitting astral surrogate pairs, degrade GFM tables to bullet lists on platforms without table support, and close/reopen Markdown code fences across chunk splits.

### Pattern 7: Clean Host Separation & IME-Safe Target Selection

- **Boundary discipline**: Keep all platform wire adapters, polling/WebSocket runners, outbound queues, and message formatting inside the external channel plugin (`@automagik/omni-channels-dsh`), interacting with `@automagik/bots-dsh` solely through `omniTeam` (`rt.hooks`, `rt.extended`, `rt.sendUser`, `rt.answerQuestion`, `rt.answerView`, `rt.answerApproval`, `rt.onApproval`, `rt.onRoomLine`, `rt.stepHooks.sendsOutside`).
- **IME-safe UI pickers**: In channel configuration UIs (binding targets, pairing lists), keep searchable target menus composition-safe (`isComposing` / `keyCode === 229`) and filter out private or unavailable targets consistently with host policy.
