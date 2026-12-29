# @automagik/acp-dsh

Agents other than DSH's own, as DeepSeek Harness models, over the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP). The design is
[RFC 0003](../../docs/rfcs/0003-model-routes-and-acp.md).

- **Agents as DSH models.** Each agent is a provider route (`acp-<agent>`) whose models are the
  agent's own (Claude Code's Opus, Sonnet, Haiku…; Codex's GPT models), each with the reasoning
  efforts the agent offers for it. A chat or a Bot picks one like any model. DSH keeps the
  Session, its history and the sidebar.
- **The agent's own models and efforts.** They are read from the agent over ACP: its session
  config options of category `model` and `thought_level`. A probe starts the adapter, opens a
  session it never prompts (no turn, no tokens), reads the models, then picks each one to read
  its efforts, since an agent rebuilds that list per model. Under `$AUTOMAGIK_HOME`, Claude Code,
  Codex and Antigravity keep their results in `acp/cli-homes/catalog/<route>.json` for the
  installation that owns the original CLI home, or in
  `acp/installations/<id>/cli-homes/catalog/<route>.json` for an installation with its own root.
  Hermes and omp use `acp/catalog/<route>.json`. The next start lists the saved results at once
  while a new probe runs. A new adapter release probes again. Before any probe has answered, a
  short list stands in (Claude Code: `default`, `opus`, `sonnet`, `haiku` at low, medium or high
  effort; Codex: `default`). The model `default` is always listed: it is whatever the agent's own
  settings choose. An effort's default is the person's own setting for that model.
- **The Session's model and effort, before each prompt.** The agent's session is put on the
  Session's model, then its effort (the model first: the efforts are that model's). No effort
  leaves the agent's own. A model or effort the agent does not offer normally fails the turn,
  naming what it offers. For a missing stand-in, if the agent's own model is still available,
  DSH accepts an effort the known catalog offers for one of its models, and the reply uses the
  agent's own model and effort and asks you to choose a model again.
- **DSH tool cards and approvals.** With `dshTools` off (the kill switch), the agent runs its own
  tools. Each tool call it makes ends the model step with a call to `acp_tool`, a tool registered
  in that agent's scope only. DSH writes the `tool/call` and `tool/result` rows and draws the
  card (a terminal for a command, a diff for an edit, the generic card otherwise). When the agent
  asks permission for the call, `acp_tool` asks DSH's approval service
  (`approval/asked`, `approval/decided`) and gives the agent DSH's answer. On DSH's Auto
  review level that answer is the review. A call the reviewer allowed, or that the person
  allowed in the dialog the reviewer raised, gets `allow_once` for the agent's first question
  about it, with no second dialog; this holds in a subagent child too. Later questions, calls
  the agent changes after review, and level changes can still raise a dialog. When the mirror
  body gets a question offering `allow_always` without `allow_once`, it replies with `reject_once`
  if offered or cancels the question, skips its dialog, and explains why in the result text.
  Under an Automagik Codex permission profile, the mirror skips the dialog and refuses when Codex
  asks to run a new command outside the sandbox because Codex keeps the profile's deny rule even
  after approval, with the refusal reason shown as the turn's last line if Codex cancels the prompt.
  Network, MCP and additional-permission questions still ask. An input question
  for a running command has the same wire format as a new command escalation and is refused
  the same way.
- **DSH's own tools over the bridge (`dshTools`).** On, the agent gets the Session's preset tool
  set (standard, or cordis in creator mode) over one stdio MCP server per ACP session, named
  `dsh` and spawned by the adapter with that session's arguments. The bridge has no port; it
  reaches this plugin over a loopback back-channel with a per-session credential
  (`DSH_BRIDGE_CREDENTIAL`), which binds a request to its Session. A bridge process that exits
  detaches, and a respawn can re-attach with the same credential. The host revokes it when the
  ACP session ends, its agent process exits, a fork replaces it, or the probe ends.
  Every DSH tool call is approved in DSH under the Session's level before it runs,
  whatever the agent's own allow rules or hooks say, and the bridge writes the `tool/call` and
  `tool/result` rows the chat shows. `acp-claude` runs with its built-in tools off
  (`_meta.disableBuiltInTools`); a structured call that is not an MCP name is recorded as
  `plugin:acp-dsh/toolset-drift` and its turn is cancelled — the detector runs at every session
  start, and it detects and cancels because the update arrives after the call began.
  DSH's `read_image` works for Claude Code because acp-dsh declares its models as taking images;
  other ACP agents keep no declaration.
  `acp-codex` keeps its own tools. A team Bot gets DSH's extras over the bridge by default,
  with Codex's own tools taking the place of DSH's twins. An explicit `dshTools: true` gives
  Codex the whole DSH preset. Until a structured name is proven in its tool calls, it draws no
  ACP card for an MCP call. The person's own MCP servers load beside the bridge with their own
  tools and sign-ins: DSH hands the session
  only the `dsh` bridge, so any other `mcp__<server>__<tool>` is the CLI's own user-scope config
  (claude-agent-acp merges the person's settings MCP servers into the session), it passes the
  drift allowlist by design, and DSH's Auto review does not gate it: the agent's own rules and
  sign-in govern that call. A tool-list change
  (a preset or level change) is announced on `acp-claude` and arrives through `session/fork`
  plus `session/close` on `acp-codex`; a bridge that never lists its tools fails the turn
  (`acp_bridge_missing`) before the prompt. **Auto:** DSH's Auto preset is full access's sandbox
  with asks answered by auto-review. A bridge call adds one marked, tool-only assistant block:
  the advertisement the Session format requires before its tool/call row, which the reviewer
  reads too, and which is removed from the surface once the call settles and never replayed to
  another provider; the reviewer sees the bridge tool, its redacted arguments and its schema
  before the body runs. A denial is `AUTO_REVIEW_DENIED`, a failed reviewer refuses with
  `AUTO_REVIEW_FAILED`, a review past its deadline is `AUTO_REVIEW_TIMEOUT`, and the call never
  runs. A call that comes between two steps of a turn while the agent's prompt is still running
  (after a `step/end`, before the next `step/start`) waits for the next step, at most 30 s, and is
  recorded and reviewed there; it ends with no rows if the turn ends, its caller goes away, the
  bridge is revoked or the turn is stopped (#969). Otherwise a Manual or Full call with no open
  step is `BRIDGE_NO_STEP` (Auto: `AUTO_REVIEW_NO_STEP`). A call in a turn the agent opened
  itself, with no DSH turn at all, is different: at Manual or Full it runs without a card and
  leaves a `plugin:acp-dsh/bridge-outside-step` record; at Auto it is refused as
  `BRIDGE_OUTSIDE_STEP` with what to do next, because Auto review cannot see a call outside a
  DSH step. One whose advertisement or call row cannot be written is `BRIDGE_RECORD_FAILED`,
  and the call does not run. The rows' call id is the agent's own `_meta.callId` only when it is
  1 to 128 characters of `A-Z a-z 0-9 _ . : -`
  and does not start with `acp_` (the mirror's ids); otherwise the plugin mints `bridge_<16 hex>`
  and logs the replacement. **Codex's MCP approvals.** With `dshTools` on, `acp-codex`'s MCP calls
  get no mirror card (it gives them no structured name), so a `session/request_permission` Codex
  sends for one (codex-acp's MCP tool approval) is answered at once: for the `dsh` server, allow
  once when the question offers it (the bridge's own approval is the one dialog), else cancelled,
  never `allow_always` (RFC 0039; an agent may then end its turn); for any other or unnamed server,
  the agent's reject option, which is logged, or cancelled when it offers none (#969). A question
  that can no longer be answered is cancelled first. **A call that
  outlives its step (#957).** The agent runs its calls in parallel, and the bridge puts no
  deadline on one (a long wait, a slow command and an open approval dialog are legitimate).
  Before its step ends, an own-tool card waits for bridge calls of that step asking for approval
  or under Auto review to write their results, with no deadline; Full-access calls are unchanged.
  Stop, revoke and the prompt's end release the wait.
  The write guard still closes calls a forced boundary leaves open before `step/end` and drops
  their late results; the agent still gets the real answer.
  Each call has its own abort controller: Stop, the end of its turn and a caller that
  went away (an MCP `notifications/cancelled`, a closed request) stop that call as
  `BRIDGE_CANCELLED` and keep the bridge. A call whose `tool/call` row cannot be written is
  answered with DSH's own not-started row, and a bridge revoked with a call in flight keeps
  the guard until that call is over. The reviewer
  goes to the same non-agent side model as a Session title. Manual asks (one dialog), Full
  access does not. A Session that moves between providers carries its transcript
  redacted at each crossing — the replay out to an agent, and the transcript handed back to a
  native provider — and each crossing writes a provider-boundary row the chat shows,
  "Switching to X": it is written before the reply and claims no answer, since the call can
  still fail after it. An agent whose CLI is signed out (ACP's `auth_required`, when its session
  opens or on a prompt) fails the turn as `MODEL_ACCESS_REQUIRED`, not `ACP_AGENT`. The
  reasoning effort the Session ran on crosses with it, both ways, when the target model offers
  that level (matched by id, else by name), replacing the target default DSH records on a model
  change; an effort DSH itself defaulted is not carried. The agents' levels are their own
  `thought_level` ids: Claude Code lists low, medium, high, xhigh and max, and Codex lists low,
  medium, high, xhigh, max and ultra, per model. A target with no reasoning levels, without
  that one, or whose levels cannot be read writes a notice row saying so and runs on its own.
  A switch back before the agent has answered drops the agent's chosen level; the native
  target's own default applies.
- **Only the chat reaches the agent.** DSH's side requests on an ACP route never become
  prompts. At the `llm/stream` waterfall a Session title (`purpose: session-title`) goes to a
  model that answers on its own, without the agent's effort. That is the first model the team
  can reach: DSH's default model (`agentDefaultModel`) when it is not an agent; else a
  `sideModel` the person chose; else each configured non-agent route in turn (its first model,
  at most eight); and only then the built-in DeepSeek Flash fallback. A credential or
  missing-route failure on one candidate moves to the next, so a team without a DeepSeek key
  reviews and titles on the model it does have; only no answer at all refuses. Auto review
  (`purpose: auto-review`) takes the same route, with its messages redacted first. Every other
  side request on an ACP route, a compaction summary included, is refused (`UNSUPPORTED`): it
  would carry the agent's whole chat to another provider, and the agent manages its own context.
  Sessions on any other route are left alone.
- **A switch onto an agent passes DSH's compaction guard.** `compaction-basic` prices every model
  switch on the destination's context window, which an agent does not declare, so a switch onto
  an agent in a Session with a request header used to fail with `MODEL_SWITCH_COMPACTION_FAILED`.
  This plugin wraps the engine's `compactPressure` (`src/host/pressure.js`, the method's only
  Automagik owner): an agent destination needs no compaction, every other destination goes to the
  engine unchanged. The wrapper is adopted when an agent is created and on its requests (a
  reloaded compaction plugin is a new engine), delegates to whatever is below it at call time, and
  on dispose unwinds only when it is on top. The method is private to `compaction-basic`; a guard
  test pins it, and a DSH flag for it is proposed upstream (RFC 0023). A switch *off* an agent is
  the destination's own business: for a Bot, the Bot team decides before the guard (its README,
  "Long chats").
- **Host only.** No browser half, so the plugin cannot stop the web UI from loading. With no
  agent CLI installed it registers no route. The welcome draws its setup from the `acpAgents`
  service below.
- **The Session's level, as the agent's own mode.** Before each prompt the agent's ACP session
  mode follows the Session: Manual is Claude Code's `default` mode, whatever default mode its
  own settings name; Codex runs in the sandbox that matches DSH's. DSH Auto review is Claude Code's `auto`
  and Codex's `agent`; it is the preset's identity, never just its sandbox and ask, so a custom
  preset with the same knobs keeps Manual (and the bridge's own approval). Full access lets every
  call through, as it does DSH's own tools. An agent that does not offer the strict mode fails
  the turn instead of running in its own default.
  A Workspace Session on Codex, bridged or unbridged, can take `agent` when the Bot team's
  `ownMode` answerer returns exactly `true` twice, before the prompt. RFC 0031 question 5 withholds
  Claude Code's own `auto` mode until it is captured from a signed-in CLI. After a Codex session
  has attempted its own mode, any Workspace prompt that does not take it re-sends and confirms
  strict `workspace-write` (or its chat profile below), even if cached; refusal ends the agent
  session and fails the turn.
  Sessions that never attempt the own mode keep the usual mode cache and failure handling.
  Auto never requests `bypassPermissions` or
  `agent-full-access`. Codex's own reviewer decides those steps, based on the
  [Codex 0.167.0 capture](test/fixtures/permission-payloads/README.md); later versions may
  decide differently. Any approval Codex still requests goes to the person.
  Reads are not among those steps: in `agent` a read outside the workspace is no sandbox
  escalation, so Codex's own tools read files outside the Bot's folder, wherever the OS user
  running Codex can read, without its reviewer deciding and without asking the person. The
  question before saving says so (RFC 0031, 2026-11-19 amendment, delivery 3; see the security
  warning (#870) below). Delivery 4 moves Auto to an auto-reviewed mode of the Workspace profile
  where the adapter offers one; where it does not (an older adapter, Windows, a Bot home whose
  profile check failed), Auto keeps `agent` and these reads.
- **An agent that stops answering never holds the chat.** Its start (`initialize`,
  `session/new`, the bridge's first list) has 60 seconds, and each request after that and
  before a prompt (a model, an effort, a mode, a fork, a close) has 15. Past the deadline, or
  on Stop, the agent's process and its bridge are ended and the turn says what happened. A
  start that hangs is usually a CLI waiting for the person (a first-run question, a keychain
  dialog, an update), so that message says to open it once in a terminal. Stop ends the turn
  at once and gives the agent 5 seconds to end its prompt, because `session/cancel` is only a
  notification. An agent that ignores it is ended, and the next message starts a new agent
  session with the chat replayed to it (with `dshTools: false`, the new-session notice
  instead). A message sent while the agent is still on its last prompt waits those 5 seconds,
  then gets a new session in the same turn. Ending an agent ends what it started too (the
  command behind a stuck tool call): the agent leads its own process group, which is asked to
  end and killed 3 seconds later if any of it is left; on Windows its process tree is killed.
- **Claude Code keeps the person's own settings.** It loads their Claude Code settings (user,
  project and local) and asks DSH only for what those leave as "ask". A call their allow rules,
  saved "always allow" rules or PreToolUse/PermissionRequest hooks approve runs with no DSH
  dialog. This is the owner's decision (RFC 0003, Decided).

### Native-tools mode (`nativeTools`, #1564)

Claude Code keeps its own tools and Automagik adds its extras. The owner's words: "my intention
is to use claude code + automagik extras, not replace claude code native`s with automagik`s,
that makes your harness lose all your power."

- **Bot teams.** Turn on **Native tools** in the Bot's Details: Claude Code uses its own tools.
  The switch applies in every Session the Bot runs as itself (direct chat, groups, tasks,
  scheduled runs, relays, LiveShare, IM) from the next process start. Read only and an unreadable
  level keep it off per Session. A kept model keeps its own tools. Sessions with no Bot identity
  on a team host (subagents, Omni chat threads) run without native tools. Turning it off ends the
  Bot's processes. A new Claude Code process takes the saved switch; history replay uses the DSH
  tool path. The Bot team's switch supersedes hidden config for the entire host once the team has
  registered.
- **omp Bot teams.** The **Native tools** switch keeps omp's own tools. The switch applies in
  every Session the Bot runs as itself (direct chat, groups, tasks, scheduled runs, relays,
  LiveShare, IM) from the next process start. Read only and an unreadable level keep it off per
  Session. A kept model keeps its own tools. Sessions with no Bot identity on a team host
  (subagents, Omni chat threads) run without native tools. Turning it off ends the Bot's
  processes. ON keeps `omp acp`. OFF launches it with `--no-tools`: chat only, with no DSH bridge.
  If native tools become unavailable before an ON process receives its first prompt, the turn
  stops and the sender can send again. Existing eligible omp Bots keep their ON choice for omp in
  a one-time migration.
- **Codex Bot teams (#1564).** The **Native tools** switch keeps Codex's own tools. The switch
  applies in every Session the Bot runs as itself (direct chat, groups, tasks, scheduled runs,
  relays, LiveShare, IM) from the next process start. Read only and an unreadable level keep it
  off per Session. A kept model keeps its own tools. Sessions with no Bot identity on a team host
  (subagents, Omni chat threads) run without native tools. Turning it off ends the Bot's
  processes. With it off, and in every Codex Session without a Bot identity once a team is
  registered, Codex runs with its own tools off: it works with DSH's tools through the bridge and
  has none of its own (`src/host/codex-native.js`). Off is not Read only: DSH's tools keep the
  Session's level and DSH's approvals. A config checked on every spawn leaves only the bridge's
  transport (`exec`, `wait`, the three MCP resource readers), through a generated model catalog
  without the patch tool, written to the ACP folder's `codex-native-off/`; a failed check refuses
  the turn. Codex's own mode is set to its `read-only` id only as a backstop against its own
  tools. A model on `nativeKeptModels` (today `gpt-5.5`) launches as before, with Codex's own
  tools, in every Session; its switch shows OFF and locked. With no Bot team ever registered,
  Codex runs as before. Existing Codex Bots keep their own tools once (Bots with shell access off
  or denied tools excepted).
- **Antigravity Bot teams (#1564).** The **Native tools** switch keeps agy's own tools, as omp's
  does: the same Sessions, locks and Read only rule, and, with a Bot team registered, every
  Antigravity Session without a Bot identity (Workspace chats, the Code pane, DSH subagents, Omni
  threads and answer children, a scheduled run with no single owner) runs OFF. ON keeps `agy acp`.
  OFF is chat only (agy has no DSH bridge): it starts `agy acp --agent automagik-native-off
  --cli_dir_name automagik-native-off`, with our main agent with no tools
  (`.gemini/config/agents/automagik-native-off.md`) and our settings folder denying every tool
  action (`.gemini/antigravity-cli/automagik-native-off/settings.json`), both written 0600 into
  the home the child runs in at each OFF start (`src/host/agy-off.js`). `--cli_dir_name` is listed
  by `agy acp --help` but not on agy's documentation pages. Under both, acp-dsh ends the answer at
  the first tool call agy reports and refuses every ask. An OFF start refuses while that home
  holds `.gemini/config/hooks.json` or `.gemini/config/plugins` (agy runs hooks outside every
  tool layer); Switch account on Antigravity in Settings starts a new home. At each OFF start, and
  again before each later prompt of a kept OFF process, acp-dsh reads agy's own log for that
  process (bounded, no links) and refuses when agy says it did not load the OFF settings; with no
  such log it warns once. agy writes no line after loading its settings, so the first turn of each
  OFF agy process is not covered by this check: a failure agy logs after the session opens is
  caught only at the next turn. acp-dsh removes its own log files there (regular files with agy's
  log name) once they are more than 24 hours old, except those of its live OFF processes; a `log`
  that is a link is neither read nor pruned (no log: a warning). Native tools off was checked on
  the agy version in `AGY_OFF_CHECKED`; another version starts OFF, warns in the host log and in
  Details, and rests on agy honouring the two options and on acp-dsh's guard. If an agy version
  creates `config/plugins` by itself, every OFF start refuses until Automagik changes; Switch
  account does not help then. The Bot team shows the switch only when `nativeArgsAgents` lists
  `acp-antigravity`. Existing Antigravity Bots keep their own tools once (Bots with shell access
  off or denied tools excepted).
- **Upgrade (#1564).** Once, a Bot that sat in the lock this version removes (shared with
  people, bound to an IM connection, or an active LiveShare share) with the switch on gets it
  turned off, so nothing gains native tools until the person turns it on again. A Main Bot with
  Omni configured is turned off once the same way. A Bot that operates Omni or that another
  plugin manages stays locked, as before: Omni's plugin takes its tools.
- **Standalone ACP.** `nativeTools` in this plugin's config (the `acpAgents` service's plugin,
  `acp-dsh`), hidden from settings forms like `dshTools`. Absent (the default) or `false` is
  today's behaviour for everyone. `true` turns it on for every Claude Code Session; an object
  turns it on per Bot, by the Bot's name, or per DSH Session id. A key that says `false` wins
  over one that says `true`. For one Bot, in the profile patch:

  ```yaml
  - id: acp-dsh
    name: "@automagik/acp-dsh"
    config:
      nativeTools:
        Automagik: true
  ```

  It is read at each turn's start: a flip takes effect on that Session's next turn, in a new
  agent session (the replay carries the chat to it). Only `acp-claude` takes it (the only agent
  whose built-ins the bridge turns off); with `dshTools: false` it has no effect, since the
  agent then already runs only its own tools.
- **What changes when on.** The session starts with `_meta.disableBuiltInTools: false`, so
  Claude Code has its Agent (subagents), Bash, Read, Edit, Write, Grep, Glob, Skill, TodoWrite
  and the rest. The `dsh` bridge stays on but drops DSH's twin of each built-in and the DSH
  subagent family (`NATIVE_TWIN_TOOLS` in `src/host/backchannel.js`: `bash`, `job_*`, `read`,
  `write`, `edit`, `read_image`, `apply_patch`, `str_replace_editor`, `glob`, `grep`, `skill`,
  `todo_write`, `subagent`, `subagent_fork`, `list_agents`, `send_message`, `interrupt_agent`,
  `wait_agent`, `list_subagent_models`, and `web_search`/`web_fetch`/`exit_plan_mode` once they
  are offered). Everything else stays: the Bot team's tools (`message_bot`, `ask_user`,
  `show_view`, `remember`/`recall`, groups, secrets, browser, mail...), goals, `workflow`,
  `working_directory` and schedules. A built-in call is no longer drift.
- **Approvals stay DSH's.** Each native call ends the model step with its `acp_tool` mirror
  card, exactly as with the bridge off: when Claude Code asks permission, DSH's approval answers
  it at the Session's level, and a refusal reaches Claude Code as its own reject option before
  the call runs. The hard ask rules (`CLAUDE_HARD_ASK`) are injected as session settings, so the
  person's allow rules cannot silently skip the ask for those Bash cases. A subagent's nested
  call asks while its Agent card is still waiting. At Auto the Agent card runs the nested call's
  own card through DSH's tool pipeline inside the step it holds open, so DSH's Auto review sees
  and answers it like any other call; the person is asked only when the review escalates (or the
  Bot team's judge, where one is set), and a delegated child that may never ask is refused. At
  Manual and Full the Agent card asks DSH for the nested call directly, as before, and the
  nested card follows already answered. At Auto the nested card is written before the Agent
  card's result, and the agent's later report of that call draws no second card.

  | Level | Claude Code mode | What asks DSH | What can bypass DSH |
  |---|---|---|---|
  | Manual | `default` | every native call its own settings leave as "ask"; DSH's dialog answers | a call its own allow rules or hooks allow (the hard asks still ask) |
  | DSH Auto review | `auto` | only what Claude Code's auto mode asks about; DSH Auto review answers every call, a subagent's nested call included; the person only when the review escalates | whatever its auto mode runs without asking |
  | Full | `bypassPermissions` | nothing; no hard asks injected | every native call |

  Manual is the guarded level; Auto is convenience, and its review sees only what reaches the
  mirror.

  Codex (PR B), by switch state:

  | Level | Codex OFF (DSH's tools only) | Codex ON (its own tools) |
  |---|---|---|
  | Read only | not offered: OFF | ON not offered; a live ON process ends |
  | Manual | Codex mode `read-only` id (backstop); DSH's `edit`/`bash` ask in DSH | `workspace-write`; Codex's own asks reach DSH's dialog |
  | DSH Auto review | `read-only` id, own mode never asked; DSH's Auto judges bridge calls | Codex's own mode only through the owner's Auto choice |
  | Full | `read-only` id; DSH's tools run without asking | `agent-full-access`; nothing asks |

  A kept model (`gpt-5.5`) keeps the ON column in every Session.
- **A turn Claude Code opens itself.** A native background task or subagent can finish after its
  DSH turn ended and wake Claude Code on its own. There is no DSH step then, and none can be
  opened out of band because the DSH agent loop owns turn numbering. At Manual and Full the
  extra still runs, without a DSH card, and a `plugin:acp-dsh/bridge-outside-step` record marks
  it. At Auto it is refused with `BRIDGE_OUTSIDE_STEP` and a sentence naming the cause and what
  to do (send a message, so the next turn has a DSH step), because Auto review reads a call
  from its step. No call runs unreviewed.
- **Native commands and edits run in Claude Code, outside DSH's file sandbox.** DSH's sandbox,
  its read-before-write policy and its write guard do not see them; the person's OS permissions
  and Claude Code's own permission mode and rules are the boundary. Claude Code's `CLAUDE.md`
  memory is the project's own context, loaded by the CLI; the Bot's memory stays `remember`.

## Agents

Unbridged Claude Code receives per-session ask rules for recursive deletion, destructive Git,
infrastructure and database shell commands at every asking level. These explicit rules also
ask in Claude's auto mode. They are never written to a CLI home and are absent at Full access,
where explicit ask rules would otherwise still ask. Crossing Full access restarts the unbridged
Claude session with the chat replayed, adding or removing the rules; staying at a level reuses it.
Bridged Claude has its built-in tools disabled, so DSH checks its calls instead.

Codex's own tools are excluded: prompt rules under Full access (`approval_policy = never`)
refuse rather than ask, its session-flags configuration has no rules folder, and in `agent`
mode prompt rules reach Codex's reviewer rather than the person. Replacing its entire reviewer
policy or changing codex-acp needs a separate owner decision.

| Route | Agent | Runs | Transport |
|---|---|---|---|
| `acp-claude` | Claude Code | managed or existing `claude` (`CLAUDE_CODE_EXECUTABLE`) | integrated `claude-native` driver (`stream-json`) |
| `acp-codex` | Codex | managed or existing `codex` (`CODEX_PATH`) | integrated `codex-native` driver (`app-server`) |
| `acp-hermes` | Hermes | existing `hermes`, started as `hermes acp` | native ACP server |
| `acp-antigravity` | Antigravity | existing `agy`, started as `agy acp` | native ACP server |
| `acp-omp` | omp | existing `omp`, started as `omp acp` | native ACP server |
| `acp-grok` | Grok Build | app-managed `grok`, started as `grok agent --no-leader stdio` | native ACP server |
| `acp-fake` | `dev/fake-agent.mjs`, set as `fakeAgent` | Node | ACP fixture; tests only |

An agent is offered when its managed CLI is ready, or an existing CLI is on PATH or where its
installer puts it (`~/.local/bin`, `/opt/homebrew/bin`, `%APPDATA%\npm`,
`%LOCALAPPDATA%\Microsoft\WinGet\Links`, …). The settings `claude: false` or `codex: false` take one
away. `hermes`, `antigravity`, `omp` and `grok` are off until set to `true` (below). They are
live settings: switching one (from the welcome's Connect AI, its Settings page *Claude Code and
Codex*, or the plugin's own settings form) offers or withdraws the agent at once, with no
restart, and a connector that lands puts its model in the picker the same way
(`llm/adapters-updated`).

### Native-ACP agents: Hermes, Antigravity, omp

These three speak ACP themselves, so there is no adapter package and nothing is installed for
them: the plugin starts the CLI it finds with `acp` (`src/host/agents.js`, `launch`). What
differs from Claude Code and Codex:

- **Off until turned on.** `hermes`, `antigravity` and `omp` are live settings that default to
  `false`. Turning one on is the person's word that Automagik may use the sign-in that CLI
  already has on this computer, shared with their terminal. No account is read for them (none
  of the three has a command that names one), so the account record and its confirm step
  (below) stay Claude Code's and Codex's.
- **Never installed by Automagik.** A CLI that is not here is listed as missing with its
  install page (`cli.state: 'missing'`, `connector.state: 'no-cli'`), never hidden and never
  "installing". Once found, the connector reads `ready` with `native: true`.
- **Sign-in in a terminal.** There is no sign-in from a Bot's chat: `loginStart` refuses with
  `acp-login/terminal` and the command (`hermes acp --setup`, `agy acp --login`, `omp login`),
  and a signed-out turn fails as `MODEL_ACCESS_REQUIRED` naming the same command. Whether the
  agent is signed in is what its own ACP session said: `true` when the session the model read
  opens, `false` on ACP's `auth_required`. That read runs when the CLI changes and once a day,
  and again when the person asks (`refresh()`) while it is not signed in; no other check opens
  a session, because each of these agents keeps every session it opens in its own history.
  A session that opens does not prove a provider key works: a turn that then answers
  `auth_required` reads as signed out at once. Antigravity is the exception: it runs in this
  installation's own home and signs in in the app only (`signInNative`, ACP `authenticate`);
  its status carries no command, `loginStart` refuses it with `acp-login/app`, a signed-out
  turn names Settings, and its terminal command in that home goes only to the log. On Linux
  and macOS the sign-in run alone gets a stand-in for agy's browser opener first on its PATH
  (`src/host/sign-in-opener.js`): it opens nothing and hands the link over in an owner-only
  folder under `acp/sign-in`. A link reaches the status as `signInUrl` only when it is one of
  Google's own OAuth entry points with a loopback return address (`isSignInUrl`), and the app
  shows it as a link with Copy. agy 1.5.31 and later first hands over its own local sign-in page
  (`http://127.0.0.1:<port>/onboarding?login=true&acpOnboarding=1`, then flags of its own) and Google's link only once
  that page's Continue with Google is pressed: acp-dsh presses it itself
  (`src/host/agy-onboarding.js`: a plain GET of that exact page for its token, then its `Login`
  call, on 127.0.0.1 only) and never shows, keeps or logs the page. Any other address agy hands
  over is not kept, and ends the attempt as `no-browser` after 3 seconds with nothing better. On Linux, no link 15 seconds
  after `authenticate` ends it as `no-browser` too; on macOS, only when agy's page came first. An in-app attempt that fails
  writes the same host log line as `loginStart`'s (`sign-in to Antigravity failed: <class>
  (<phase>[, <exit>]; CLI <version>)`). agy's D-Bus session bus address is one that never connects
  (`NO_BUS_ADDRESS`), because agy finds the bus by the user id when the address is unset.
- **Models.** Antigravity offers its models and efforts as config options, as the adapters do.
  Hermes offers them only as the session's own list (`models` in the `session/new` answer,
  switched with `session/set_model`); the plugin reads that list when the agent has no model
  option. omp offers no model list over ACP: it is one model, `default`, its own setting.
- **The level.** Each is put in its own `default` mode before every prompt, whatever the
  Session's level, and what it asks is answered by DSH's approval under that level. Its own
  permission settings still decide what it asks about. One that does not offer `default`
  fails the turn. A table agent with no mode for DSH's level would say so once in the chat.
- **No DSH tool bridge, except Hermes.** DSH's tools do not reach Antigravity or omp (nor any
  other native agent), even with `dshTools: true`: their tool naming over ACP is not proven the
  way Claude Code's was, and an unrecognised bridge call would draw two cards and ask twice.
  Hermes's is proven (`bridge: true` on its row, `src/host/agents.js`): `hermes acp` hands
  `session/new`'s `mcpServers` to its gateway, which mounts the `dsh` server as
  `editor_dsh_<8 hex>`, so its model calls `mcp__editor_dsh_<8 hex>__<tool>` and its
  `tool_call` names that only in its title. Hermes never asks permission for an MCP call, so
  DSH's own approval and the Bot's Denied tools are the call's only gates, as for any bridge
  call. Nothing on the wire ties Hermes's `tool_call` to its bridge request (the title is its
  only name, and the MCP request's `_meta` is empty), so nothing is matched by content: every
  Hermes `tool_call` keeps its own card and DSH's dialog, beside the bridge call's one DSH row (a
  duplicate card). Because that card waits for the call to end, Hermes's bridge calls never take
  the in-band step path; they run on the bridge's own path (`Backchannel.call`). A Bot's Hermes chat gets the bridge as any Bot's chat does (its role tools are
  in DSH); `dshTools: false` still turns it off. The transcript replay on a model switch reaches
  them like any agent.
- **omp with native tools off.** In a team, an OFF chat starts as
  `omp acp --no-tools --no-extensions --no-lsp --config <acp-state>/omp/native-off.yml`.
  The verified per-launch overlay disables the settings that can add tools back, and the child
  drops `PI_AUTO_QA`. The overlay leaves omp's own settings and sign-in in place. A launch with
  an unusable overlay fails. ACP refuses permission requests and ends the process at the first
  tool notification. The flags and settings were checked against omp 19.1.0. A custom or plugin
  tool can act before its first notification reaches this backstop.

### Grok Build

Turn on `grok` in Coding agents, then click **Install**. Automagik installs its managed copy
from `https://x.ai/cli/stable` and updates it when a newer release is available. Each
installation keeps Grok Build in its own home, with the sign-in stored in
`$GROK_HOME/auth.json`. **Sign in** opens a Bot's chat and shows xAI's sign-in link and code.
The ACP client authenticates with `cached_token` when the agent offers it.

The picker shows only the included model IDs that the signed-in account reports. Before
each turn Automagik confirms the model and reads billing and Auto Top-up over the same
ACP connection. The message is sent only for an individual account with no prepaid credit,
Auto Top-up or pay-as-you-go cap. An error, timeout or unrecognized reply stops the turn.
You can review these settings at `grok.com/dashboard/billing`.

Grok Build offers no ACP session modes, so Automagik starts it in ask mode with
`--permission-mode default` and sets `yoloMode` and `autoMode` to `false` in the session's
`_meta`.

A new Bot starts with native tools off. Automagik launches Grok Build with `--deny '*'`,
disables web search and subagents, and stops the reply if a tool call still reaches ACP.
With native tools on, `image_gen` and `image_edit` run on the sign-in under the Bot's level
and show the image in the chat. A turn can include several image calls. In Manual mode,
each call needs separate approval. Automagik checks billing before the prompt and cannot
see API balances on console.x.ai or measure each image's share of weekly usage.
A tool-wide `Edit` or `Write` deny in your own Grok permission rules also blocks image tools.
The `image_to_video` and `reference_to_video` tools remain denied. Grok Build uses no DSH
tool bridge and cannot be a Solver.

`dshTools` (live, no schema default) is the bridge, its DSH approval, the drift detector and live
switching above. Absent means the per-agent default. `acp-claude` bridges because its adapter can
drop its own built-in tools. `acp-codex` keeps its own tools and bridges when the Bot team sends
`needsDshTools` in the Session's identity. That bridge serves DSH's extras, with Codex's own
tools taking the place of DSH's twins. An explicit `true` gives Codex the whole DSH preset,
including on a Genie. An explicit `false` is the kill switch for both agents. It keeps the
2026-11-03 behaviour, where each agent keeps its own tools and its own approvals. This rollback
lever stays writable through DSH's settings service or the profile patch. Settings forms hide it
with `.hidden()`. Flipping it either way ends the running agent sessions
and revokes their bridges at once; the DSH Session keeps its transcript and the next turn starts
afresh under the new setting. A flip is also announced on the plugin context as
`acp-dsh/dsh-tools-changed` with `{ on }`: DSH delivers `loader/volatile-update` only to the
plugin whose config changed, so another plugin would never see this one. The Bot team watches
that event, so turning the switch off moves its Claude Bots back at once, and turning it on moves
them again. A listener that throws is logged as a warning; the flip itself and its ended sessions
still hold, and the Bot team reverses at its next start (the route reads off or gone). The default
moves Claude Bots once per team to `acp-claude` (the Bot team's README,
"Claude on ACP"); the bridge probe in `bridge()` still gates the move.

The transcript replay is independent of the bridge: only an explicit `false` turns it off.

The Bot team's identity can carry a `rolePrompt` after the Bot's instructions.
`acp-claude` and `acp-codex` receive it, and the `acpAgents` service lists them in
`rolePromptProviders`. The adapter compares roles at the first non-continuing step after
`turn/start`. The running agent session keeps its role for the rest of that turn, including
steers, interrupted mirror calls and reader failures. If the turn is unknown, each
non-continuing step counts as a new turn. An attach, detach or change starts a new agent session
with the existing renewed replay, which clips the transcript, drops the oldest messages as
needed and omits Bot relay rows. If the peer rejects or cancels the first prompt carrying a role
preamble, the next non-continuing step retires that agent session and starts fresh with the
current identity and replay. With `dshTools: false` the ordinary replay is off and the chat shows
the new-session notice. Interrupted-turn recovery still sends the cut turn's own user rows to
the new session, as on any new session. ACP writes no role text into its own log lines, its
`live` state fields or diagnostics. The peer's output, including stderr in an exit error or a
rejection message, passes through to the turn's error text and to existing log lines that carry
peer output, as it does for instructions.

| `dshTools` | Claude Code: tools | Claude Code: replay | Codex: tools | Codex: replay |
|---|---|---|---|---|
| absent | DSH bridge, its own off | yes | its own only, a team Bot: DSH extras too | yes |
| `true` | DSH bridge | yes | DSH bridge and its own | yes |
| `false` | its own only | no | its own only | no |

With the Codex conversation open, choose **Account → Bot settings → Feedback** and look for its
row under **Permissions**. When the row includes agent details, it reports the DSH bridge state.
To confirm delivery, check the receiving Bot’s chat. If your team has a native browser Bot
(such as `@browse`), you can ask it directly to open a page. In a Bot conversation that offers
a **Browser** tab, you can also open it from **Details → Browser**.

With `dshTools` absent, a team Bot gets DSH's extras, including `message_bot` and the Bot Browser
tools, in its current own chat and in group Sessions. Task Sessions keep their agent's default.
A replay reaches an agent in each of these cases, redacted and capped at
120,000 characters, the oldest messages dropped first with a marker: a move from another
provider (with its "Switching to X" row); a new agent session in a chat that already has answers
(after a restart, or a session a crossing or a flip ended), with no row since the chat stayed on
that agent; and a live session resumed after the chat answered elsewhere, which gets only the
turns it missed, from its own last answer on, with the row. A move off Codex keeps its session
only while that Session has no bridge. Moving to DSH from a bridged Codex Session ends the run
with a "Switching to DSH" row. The new run on return gets the redacted replay.

A Bot part's handoff package (a relay marked `handoff`) is carried as the record it is: in the
part's first turn it stays in the prompt beside the person's words, and once the Bot team has
answered that turn itself, the next new session gets it in the replay. Both pass the redactor.
With `false`, an agent sees only its own session, and a new one in a chat with answers writes the
"does not see this chat's earlier messages" row instead, except that a Bot part's handoff package
the Bot team answered itself goes ahead of the person's words in the part's first prompt, once.

`sideModel` (`{ provider, model }`, default `deepseek-official/deepseek-flash`, live) is the
model a side request tries after DSH's default model. An explicit value the person chose is tried
before the configured non-agent routes (each in turn, its first model); the default DeepSeek
Flash is tried last, so a team without a DeepSeek key titles and reviews on the model it does
have. An agent route set here is ignored, and a credential or missing-route failure falls
through to the next candidate.

## The `acpAgents` service

`answerAside` runs a Bot's memory request in one hidden tools-off ACP session, on the
Bot's own agent, model and subscription. It opens private text after account and
provider checks, uses no DSH Session or tool bridge, and closes the session and its
scratch folder. The CLI may retain its own transcript. Codex requires a checked
model, directory and read-only mode. Antigravity requires the checked agy version.
omp uses its tools-off launch. Claude Code, ACP Hermes and custom ACP providers
use the team's background model.

A settings page reads the agents through this host service; the plugin stays host only.

| Method | Does |
|---|---|
| `status()` | Each agent: `{ id, key, name, on, cli: { found, installUrl, signInHint?, state, managed, version?, error?, diagnostic?, logPath?, updating? }, connector: { state, native?, version?, error?, diagnostic?, logPath?, updating?, startError?, previous?, rolledBack? }, signedIn?, signInCheck?, consent?, model: { provider, id, name, listed }, restartNeeded }`. CLI state is `missing`, `installing`, `failed` or `ready`; connector state is `off`, `no-cli`, `installing`, `failed` or `ready`. `connector.previous` is the release a failed start goes back to, while it is on disk; `connector.rolledBack` is `{ from, to, at, reason }` while a release that failed to start is held back. `connector.startError` is the short reason an installed connector's last start failed, until a session opens or Retry reinstalls it; a connector being reinstalled reads `installing`. A failed connector install always carries `error`; `diagnostic` (the end of the installer's output) and `logPath` (the file it was written to, shown from the home folder) are optional, as for a failed CLI install. `signedIn` is absent while the sign-in is unknown; `signInCheck` then says why the last check of the CLI's status command could not tell: `timeout` (the CLI was ended after 8 seconds) or `unreadable` (it could not be run, or answered something this does not read). Neither field: nothing is known of a check (none has run yet, or the agent has no status command: a native agent's sign-in comes from its own ACP session). Errors are redacted. Spawns nothing. |
| `inspect(id)` | One agent's `status()` row with a fresh sign-in check, for a Bot about to be put on it. Asks that CLI's sign-in status only; installs, enables and starts nothing. Simultaneous checks share one probe. An answer stands for 3 seconds, and a confirmed sign-in for 5 minutes, since the check starts the whole CLI; `refresh()` clears it, and so does the agent itself saying it is signed out (ACP `auth_required`). Undefined for an id that is no agent here. |
| `refresh()` | Looks for the CLIs again (one installed after DSH started is offered now), then asks each CLI whether it is signed in (`claude auth status --json`, of which only `loggedIn` is read; `codex login status`, by its exit code). No agent turn. |
| `retry(id)` | Retries the required CLI and its connector, and answers at once. A connector whose last start or install failed, or that is missing, is reinstalled at the release in use (below); else the connector is checked for a newer release. Does not turn its model switch on. |
| `loginStart(id, { label? })` | Starts the CLI's own sign-in (`src/host/login.js`), or answers the attempt already at work for that agent. Codex: a device code through `codex app-server`; Claude Code: `claude auth login --claudeai`, whose link must ask for the manual code (`code=true`). Only the official authorization pages are relayed. `label` names the view that opened it (a Bot id), for a cancel confirmation; it is not an access check. An attempt that fails writes one line to the host log: a fixed class (no CLI found, no sign-in link in time, unsupported sign-in link, the CLI exited, the CLI could not be started, the CLI did not confirm the sign-in, device-code login is not enabled, device sign-in did not start, or unknown), where the attempt stood, how the CLI ended, and the version the CLI had when the attempt started. Never what the CLI printed. |
| `loginCurrent(id)` | The attempt at work for that agent, from any view, or undefined. Never starts or cancels one. |
| `loginStatus(id, attemptId)` / `loginAnswer(id, attemptId, value)` / `loginCancel(id, attemptId)` | Reads an attempt (an ended one stays readable for 60 seconds), sends Claude's pasted `code#state` to the CLI (which then has 90 seconds to confirm), or ends it. |
| `loginTextMatches(text)` | Whether a text carries a Claude sign-in state shown in the last 24 hours. Only a boolean: the states are kept as keyed hashes in memory. |
| `loginActive()` | How many attempts are starting, waiting or settling (a failed Switch account's status read, #2064). |
| `ownerDetails(id, { identityOnly? })` | Display-only native identity and quota windows for the owner's sign-in and settings views. |
| `account(id, { fresh? })` | For the DSH owner's views only: `{ id, signedIn?, consent?, ref?, account?: { kind: 'account' \| 'key', email?, org?, plan? }, notice? }`. Who the CLI is signed in as, read from the CLI itself (below); never on a `status()` or `inspect()` row, in a log or in an event. `ref` names the account read and goes back with `accountConfirm`. |
| `accountConfirm(id, { ref? })` | The person's word that the app may use the account this CLI is signed in to. Asks the CLI again, records the consent and announces `acp-dsh/login-ready`. Another account than `ref` is refused (`acp-account/changed`); a signed-out CLI too (`acp-account/signed-out`). |
| `accountNoticed(id)` | The one-time notice of a vendor carried through an upgrade was shown. |
| `imageAccess()` | `{ ready, signedIn?, reason?, unsupported? }`: preliminary readiness on Codex's own ChatGPT sign-in (Codex on, its CLI found, its connector installed, `codex login status` says signed in; an unknown sign-in is asked once; the person confirmed its account, else `reason: 'account'`; the preliminary checks hold for this Codex, else not ready, with `reason`: `unsupported` (and `unsupported: true`), `config` or `unreadable`). Selecting the permission profile is checked separately for each draw. Reads no credential and starts no sign-in. |
| `generateImage({ prompt, size?, quality?, background?, signal?, timeoutMs? })` | Draws one image with the Codex CLI (`src/host/image.js`) and resolves `{ base64, mimeType: 'image/png' }`. Refusals carry an `acp/image-*` code (`signed-out`, `usage-limit`, `timeout`, `unavailable`, `failed`, `stopped`, `refused`) and a message to show as it is. |
| `keepImages(keeper)` | Where an image an agent makes in a chat is kept, so the chat can show it (`src/host/agent-image.js`). `keeper` is `{ start?({ callId, sessionId, via }), keep({ callId, sessionId, base64, mimeType, via }) -> Promise<{ file }>, fail?({ callId, sessionId, error }) }`; one at a time, and the call returns its disposer. The Bot team registers its images folder. |
| `ownMode(answer)` | Registers one answerer for a Codex Workspace Session's own mode, bridged or unbridged. Only exact `true` within two seconds counts, twice per prompt. Returns a disposer for that registration; competing registrations disable own mode permanently. |
| `ownModeOf(provider, sessionId?)` | `{ mode, bridged, answerer }` for Codex, or `undefined` for Claude Code and other providers without an own mode. Pass the Session id to include its Bot's bridge default. |
| `ownModeIn(sessionId)` | Whether that Session is busy on a prompt in its own mode. |
| `holdTurns(gate)` | A veto on agent turns, for a plugin that must keep an agent from acting in a Session (the Bot team: a Session whose permission level could not be set). `gate({ sessionId, agent, provider })` is asked before every model step on an agent's route and again right before a turn's prompt is sent; it answers undefined to let the Session go, or the sentence the step answers with. It can only refuse: a gate that throws, takes longer than ten seconds, or answers anything else holds the Session with a fixed sentence, and a held Session's agent session is ended. Several plugins may register: any refusal wins, and the returned disposer removes only its own gate. With none registered nothing is asked. |
| `endSession(sessionId, why?)` | Ends one Session's agent session now, a turn under way included: the agent's process is stopped, its bridge credential revoked, and the step answers `why`. The DSH Session and its transcript stay; the next turn starts a fresh agent session, which takes its permission mode again. Answers whether one was live. |
| `bridge()` | `{ on, probesPass }`: whether `dshTools` is on, and whether a real probe on this machine passes — the per-session bridge gets a fresh credential, answers MCP `initialize` and `tools/list`, and lists at least one tool. A success is cached per installed adapter version; a failure is retried after ten minutes or the next app start. A missing adapter or a failed probe says no. The Bot team reads it before its one-time move of Claude Bots onto `acp-claude`, so no Bot moves onto a route whose bridge cannot work. |

**Coding agents (#2524).** Settings asks the owner-only `cli-login-accounts` route
for each enabled, signed-in agent on opening the list. Reopen the list for a fresh snapshot.
The same host reads serve the local app and browser. These reads use the Bot's existing
sign-in and require no extra token. No identity or quota travels in the shared status poll,
team state, messages, model input, tools or logs. A missing identity leaves the ordinary
signed-in line. Missing, disabled, expired or unrecognized windows show “Quota unavailable”
when no usable window remains. Reset times appear in the viewer's local time when supplied.

| Agent | Identity | Quota source and freshness |
| --- | --- | --- |
| Antigravity | From 1.5.28, `agy login --status` if it names an email. An exit code alone gives no identity. | Fresh `agy usage --output-format json` from 1.5.22, or the read-only `-p /usage` equivalent on 1.5.20–21. Each group uses 100 × (1 − remaining fraction). Counts alone give no percentage. |
| Grok Build | Headless ACP authentication in the installation's Grok home can name an email, team, subscription tier or API key mode. | Unavailable. The existing billing and auto-top-up reads describe credit, billing periods and payment policy. They supply no reliable fraction of included usage or quota reset. |
| Codex | App-server `account/read`. | On demand via `account/rateLimits/read`. Primary and secondary windows supply percent used and optional reset timestamps. |
| Claude Code | `auth status --json`. | The last normal stream-json `rate_limit_event` can supply utilization and a reset. The process keeps a reading for up to five minutes for the same account. A status without utilization gives no percentage. Opening Settings starts no model turn. |

**Separate Bot CLI homes (#869).** Claude Code and Codex each use a private home under the
installation's ACP data, shared by its teams and image runs. Managed and discovered CLIs use
that same environment for sign-in, status, account reads, adapters, model probes and images.
`HOME`, Windows profile/app-data directories, XDG directories, `CLAUDE_CONFIG_DIR` and
`CODEX_HOME` point there. Inherited authentication, provider and config overrides are masked.
No credential file is read, copied or linked by Automagik; each CLI owns its Bot credentials.
CLI `--version` probes use this vendor environment too; package installation keeps its separate
package-manager environment.

The upgrade from shared terminal sign-ins retains Bot models and DSH history, but requires a
fresh in-app sign-in. Old shared consent is not carried. Signed-out or paused Bot work refuses
with `MODEL_ACCESS_REQUIRED`,
without a fallback model. Codex images do not use a legacy ChatGPT grant while signed out.
Bot settings label Bot and terminal accounts separately; the terminal comparison is a read-only
CLI account query; Automagik requests no login, logout or token refresh for that comparison.
Missing identity is shown as unknown.

An installation is identified by its resolved DSH home (`DSH_HOME`, default `~/.dsh`). The
first installation started with this version keeps the existing `acp/cli-homes` and its sign-ins.
Other installations use `acp/installations/<id>/cli-homes` and sign in once. Credentials are
never copied. Two processes or profiles of one DSH home share that installation and still
refuse account changes while the other is running. An older acp-dsh keeps using `acp/cli-homes`
and keeps the same refusal alongside its owner until it updates. To choose the owner before
either installation starts, write `acp/cli-homes/installation.json` with
`{"version":1,"identity":"/absolute/path/to/the/resolved/dsh-home"}` using the chosen DSH home's
resolved absolute path. With all installations stopped, remove that file to hand the existing
root to the next installation that starts.

`authScope: 'isolated'` identifies the service and Claude/Codex status rows. `accountSignOut(id)`
and `accountSwitch(id, { label?, keep?, fresh? })` use the Bot environment. They block admission, stop
starting/live chat, model-probe, image and login processes, wait for termination, then ask the
CLI to log out and verify it is signed out. What the native macOS job checks about credential
stores is in *Credential stores on macOS (#869)* below. Switch starts a new isolated login afterward.
The isolated service advertises `freshChatLogin: true`. A chat consumer checks this before
sending `{ fresh: true, keep: true }` for Claude Code or Codex. Admission pauses new work.
The attempt starts with empty storage. On confirmed success the Bot adopts that home, ends
work on the prior home and deletes it after the old processes stop. Cancellation or failed
authentication discards the attempt home after its process exits and resumes the original
sessions. OS credential stores shared across homes can still affect the original account.
For Antigravity, explicit `fresh: true` retires the home and opens a sign-in,
on platforms that support its Settings sign-out. The active attempt holds admission against
competing chat and Settings account changes until settlement.
Generation checks prevent work delayed across a switch from starting on the next account.
`imageAccess()` includes `accountGeneration` when ready; callers pass that ticket to
`generateImage({ accountGeneration, ... })` so even a switch between those two calls refuses
the old drawing request. A missing/reloading ACP service never authorizes legacy image billing.
A failed logout stays paused until the owner retries. Authentication changes hold an installation
lock; close other app instances registered on that vendor home before changing accounts.
Unix app-crash recovery requires proof that the recorded login group ended. On Windows the
app records a unique `Global\` Job name before spawning the supervisor. The supervisor creates
the kill-on-close Job and uses `PROC_THREAD_ATTRIBUTE_JOB_LIST` with `CREATE_SUSPENDED` to
start the vendor inside the Job. It records the initial member before resuming the vendor
and refreshes the member list about every 20 ms. Normal Windows sign-in and stop still wait
for the supervisor's empty-Job acknowledgement. [Job objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)
and [process creation attributes](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute)
describe these APIs.

The supervisor watches the app because libuv's Job permits silent breakaway and assigns
non-detached children after creation. The app can exit before that assignment, which also
tolerates access denied. [Node 24.9.0's libuv source](https://github.com/nodejs/node/blob/v24.9.0/deps/uv/src/win/process.c#L1052-L1101)
shows the assignment, and [the Job flags](https://github.com/nodejs/node/blob/v24.9.0/deps/uv/src/win/process.c#L70-L102)
govern breakaway.

At startup and before sign-in, sign-out or the account recovery read, a foreign Windows
record can trigger one PowerShell probe per launch. A cold compile takes about 10–20 seconds
and each vendor's recovery probes share a 60-second budget. The app, supervisor and recorded
members must have exited, and opening the Job must return error 2 (file not found). PID birth
times distinguish reused PIDs. The record and its evidence must still match under the installation mutex before
removal. Missing proof keeps sign-in blocked and leaves Reset available. Pre-change Windows
records need one Reset.

The Job object's name disappears on last handle close, which starts termination of its members.
Recovery checks full exit for each recorded member. A process created since the last sample
may still have pending I/O from before termination. It can no longer run user code, issue new
I/O or create processes, but already submitted I/O can complete after the name disappears.
The proof runs in a later app start after the PowerShell compile. Vendor work delegated to
other services, such as COM, WMI, Task Scheduler or credential-manager RPC, is outside the Job
on recovery and on normal stop. See [object name lifetime](https://learn.microsoft.com/en-us/windows-hardware/drivers/kernel/life-cycle-of-an-object),
[Job destruction](https://learn.microsoft.com/en-us/windows/win32/api/jobapi2/nf-jobapi2-createjobobjectw)
and [process termination](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-terminateprocess).

This path requires Windows 10 or Windows Server 2016 or later, the Node 24 runtime floor, and
a token that can create a `Global\` Job. If creation is refused, sign-in fails at `create-job`.
The global namespace supports lookup across logon sessions. The native CI gate exercises a
single session. [Windows kernel object namespaces](https://learn.microsoft.com/en-us/windows/win32/termserv/kernel-object-namespaces)
document global lookup.

A dead app PID alone never clears ownership. Dead recovery claimants can be reclaimed under
installation-level serialization after the lock owner and applicable proof are revalidated.
`accountRecovery(id)` reports `{ required }` per vendor without running its CLI. Cold Bot settings
keep a recovery row for a blocked vendor while the other vendor remains usable.
The owner-confirmed `accountReset(id)` pauses admission and stops known work, then selects a
fresh, empty, uniquely named vendor home and requires fresh in-app sign-in. It never logs out,
copies credentials from, renames or reuses the previous physical folder. Pending, damaged and
legacy ownership evidence stays there: even a surviving old process writes only to that old
generation. A retired home is kept, not removed. Its `RETIRED.json` (0600) names the bound
path, keeps the vendor's session files and the usage history recorded there, says there is no
time limit, and says how to inspect it and that a `KEEP` file beside it opts out of any future
collection. A later start removes nothing: the measurement side's complete post-last-write
scan with the root frozen, its retirement record, and the session-absorption receipt are not
available here yet, so the default is keep. A folder whose marker, note or bound path cannot be
proved to be the retired generation's own is refused and left untouched; a missing, unreadable
or unparseable `RETIRED.json` is refused too, because the record of what was decided is then
ambiguous. An absent note is reported as absent and a corrupt one as corrupt. A startup line
counts kept, missing and refused homes separately: it claims retention at a bound path only for
a home that is still there. Unproved folders remain retained. Within the installation's CLI root, each
0-byte marker under `retired/<vendor>/` names a retired generation; its home is
`homes/<vendor>/<generation>` (the legacy home is `<vendor>`), and
`RETIRED.json` inside it says what is kept, for how long, and how to keep it.
Mutexes and app registrations live outside replaceable homes.
Launches also check the installation's selected generation, so changing an old folder's local
version or pause marker cannot revive a captured launch. Bot models and DSH history stay intact.
Bot CLI user settings start empty; project settings still load from the working folder.
Account details stay on owner-only routes, never in state, transcripts, model calls or logs.

**Credential stores on macOS (#869).** CI job `acp-dsh (native macOS credential stores)` on
`macos-15` uses the real Claude Code 2.1.330 and Codex 0.171.0 darwin-arm64 builds, pinned with
registry integrity in `test/native/clis.json`. The job uses invented credentials, creates and
deletes a disposable keychain, and denies outbound network access through a seatbelt profile.
acp-dsh runs its own sign-in, switch and sign-out with the Bot's isolated environment. The
real CLIs answer every status and logout check. Codex sign-in in acp-dsh requests a ChatGPT
device code. A stand-in answers that exchange and runs the real `codex login --with-api-key`
writer offline with acp-dsh's environment and working directory. For Claude Code, the
stand-in places the credential where the CLI reads it.

- **Round P.** With pristine Bot homes, the job checks that macOS exposes no default keychain
  or search list to either Bot. It checks that Codex uses `<Bot home>/.codex/auth.json` in
  default file mode, fails to write in explicit `keyring` mode, and falls back to the file
  on save in `auto` mode. Phase P5 records `auto-logout-ok` when sign-out removes the file,
  or `auto-logout-keyring-error` when Codex keeps the file and acp-dsh reports that sign-out
  did not finish. Claude Code reads the planted `<Bot home>/.claude/.credentials.json` and
  reports signed out when that credential is removed. Its own logout clears the Bot sign-in.
  The terminal's Claude keychain record and Codex file must stay byte-identical, and both
  terminal logins must stay signed in throughout.
- **Round K.** With both homes pointed to the disposable keychain, the job checks that each
  vendor gives the terminal and Bot distinct items. Codex's default `Direct` backend on macOS
  uses service `Codex Auth` and an account of `cli|` plus the first 16 hex characters of the
  SHA-256 digest of canonical `CODEX_HOME`. Claude Code uses the current user and service
  `Claude Code-credentials`, suffixed for the Bot with `-` and the first eight hex characters
  of the SHA-256 digest of the NFC-normalized `CLAUDE_SECURESTORAGE_CONFIG_DIR` value.
  Each vendor's logout must delete only the Bot's item. The job verifies that A's item is
  gone before B is written, the Bot record changes between A and B, and the terminal's
  records stay byte-identical. The same vendor binary can read both names in the keychain.

First native run (2026-11-21, `ImageOS` macos15, `ImageVersion` 20261118.0550.1, macOS 15.8.2,
Apple silicon): every phase passed. P5 recorded `auto-logout-keyring-error`: with no keychain
reachable from the Bot's home, Codex 0.171.0 in `auto` mode saves to the file but its logout
stops on the keyring error and keeps the file, so acp-dsh reports that sign-out did not finish.
Bots use Codex's default file mode, which signs out cleanly (P3).
Real OAuth with real accounts and the vendor exchanges for Claude sign-in and Codex
device-code sign-in remain untested. Claude Code has no offline sign-in writer for these
fixtures, so the job exercises its reads and logout against planted credentials. Codex's
account view reports the same API-key kind for both keys. The job distinguishes A and B
using masked CLI status, stored record digests and the absence of A at the switch.
Other macOS images, Keychain prompts on a person's Mac, Intel Macs, newer vendor versions
(acp-dsh installs the newest stable releases), and Windows (#1076) remain untested here.

See [Claude authentication](https://code.claude.com/docs/en/authentication),
[Codex 0.171.0 auth storage](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/login/src/auth/storage.rs)
and [Codex 0.171.0 login and logout](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/cli/src/login.rs).

**Settings migration:** terminal user settings, hooks, MCP servers, skills and CLI sessions are
not automatically imported. Project settings still load in chat work; account/status/login
commands and catalog probes run in the private home. Configure Bot user settings separately.
RFC 0003's isolation amendment explicitly supersedes its earlier global-settings promise.
Native-ACP agents keep their existing opt-in terminal-sharing contract.

The account record in the isolated root stores per-install HMAC digests, never an email,
organisation, plan, token or key. If it cannot be saved, a new connector waits in `failed`
state with its reason and Retry; an already installed connector can still update. Account
identity comes from the CLI's status, not a credential file. A CLI that does not report an
identity is shown as unknown.

<a id="images-through-codex"></a>

**Images through Codex.** `generateImage` is a one-off codex-acp session that asks Codex's
built-in image tool for one picture (owner decision D-g). Each draw gets an empty scratch
folder, no MCP servers and no bridge. The Bot's isolated Codex home holds an app-owned
`automagik-image-<hex>` permission table, with the same per-home suffix as its chat profiles.
No project config file is created. The run's overrides repeat and select that profile. Its
filesystem rules deny `:root` and read `:workspace_roots`; it has no network table, `extends`
or `:minimal` roots. Before the session starts, the draw reads Codex's resolved profile from
`debug prompt-input` and accepts only root deny, scratch read and at most Codex's own helper
folder under that home's `tmp/arg0-…/codex-arg0…`. Other grants or unknown forms fail the check.
After `session/new`, the run selects `permission-profile:<id>` and waits for acknowledgement
before sending the prompt. Scratch cleanup is best effort. `CODEX_HOME` comes from
`cli-homes.js`; the terminal's config is never written. The same checked overrides go through
codex-acp's `CODEX_CONFIG`.

The one-off draw fails closed (#870; decided by the owner's delegate on 2026-11-21, the
recommended option): the draw or edit is refused when the per-draw profile cannot be used.

Under this default, if the per-draw profile checks fail, the draw or edit is refused
before any prompt and legacy `read-only` is never selected as a fallback. One warning in the
logger and stderr names the reason without private details. With no profile, the checks and
the session may start before the refusal. Windows has no profile modes, so `imageAccess()` can
report ready and a one-off Codex draw still returns “Update Automagik and try again.” The
OpenAI-key path and a Codex Bot's own chat image tool are separate routes. The internal
`isolated=true` flag records the passed grants check and the mode acknowledgement. The hosted
tool's filesystem access also depends on Codex's runtime grants.

The draw fingerprints the local config sources Codex reads for the session before the check
and again after mode acknowledgement. These are the home's `config.toml`; on Linux and macOS,
also `/etc/codex/config.toml`, `/etc/codex/managed_config.toml`, `/etc/codex/requirements.toml`,
and each scratch ancestor's `.codex/config.toml` and `.git` marker. At the post-acknowledgement
check, changed or unreadable sources or a scratch `.codex` entry (including a dangling symlink)
refuse the draw or edit before any prompt. The check covers changes visible at that point.
Change and restore inside that window and later changes are outside its coverage, as are macOS
managed preferences (MDM), cloud requirements or cloud-managed config. A process that can
already write these sources controls this Codex's configuration; the image lock cannot defend
against it.

Each required switch is checked twice. Codex's feature list is read again under the whole
config the session gets, so a layer that turns one back on fails the check. When Codex offers
its image tool, so a draw can work, the switch is also turned on and must add the tool it
controls (the shell tool: a command tool; image viewing: `view_image`): a name Codex lists but
silently ignores adds none, and the draw refuses instead of going on with containment only.
A signed-out Codex hides its image tool, so the effect proof is asked only where a draw could
work; a signed-out run stops at the sign-in as before.

**Input ownership.** Drawing sends only prompt text. An edit takes the person's uploaded
PNG, JPEG or WebP from DSH's verified attachment store: bots-dsh resolves it in that Bot's own
chat, and acp-dsh validates the bytes, writes a 0400 copy inside the per-draw scratch and sends
an inline image block when the agent advertises image prompts. No read root is added. Edits
run only when the adapter acknowledged the Bot home's image profile and Codex's resolved
profile matched it. An edit whose setup stops before a prompt (a connector that cannot spawn, a
scratch folder that cannot be made, an unreadable configuration, an inert switch, a missing or
unacknowledged profile, a signed-out Codex, a session that does not start in time) is refused
with `reason: edit-not-isolated` too, so bots-dsh hands the Bot its own verified copy to edit as
a file. The run attempts to remove the scratch, including the input copy, afterwards.

`drawImage` accepts no user-selected local image-input path, registers no ACP filesystem-read
callback, and receives no pre-read image-tool arguments. Codex selects and reads
`referenced_image_paths` inside its own helper. The verified scratch copy does not intercept
other paths that helper might select. `imageOf` consumes inline output bytes only; it never
opens `savedPath` or resource links. Checking reported output paths after a tool runs would
not prevent its input reads. **#870 remains open.**

**Uploaded chat files and images.** The ACP adapter copies this turn's genuine user uploads
from DSH's verified attachment store into the chat working folder. Every ACP agent gets file
handle text pointing to `.automagik/uploads/<sha256>/<leaf>`. The folder contains a `.gitignore`
with `*` on its own line. New folders use mode 0700; completed copies use mode 0444. Matching
copies are reused. Conflicting files, symlinks below the chat folder and invalid working
folders are refused (the chat folder itself may be a link). Copies stay until the person
deletes them. Chats sharing a working folder can see one another's copies. No filesystem read
root is added. The Bot team fences these per-chat picture copies to the Bots the picture was sent to, for every DSH tool.
Node has no openat, so a directory or file swap between a check and its call (containment,
publication, cleanup) remains a risk inside the private upload folder.

Each attachment is limited to 64 MiB, including streamed bytes. Files whose copy fails retain
DSH's "cannot access a readable path" wording. Image-capable agents receive native image blocks
and a path line when the copy succeeds. Other agents receive the path line, or DSH's text-only
image placeholder if the copy fails. A failed copy does not block native image input.
PNG, JPEG, WebP and GIF use the existing store contract. Failed native reads or oversized
prompts fail before dispatch. A prompt allows at most 20 image occurrences and 24 MiB of
serialized params (images, text, replay and session id), with 1 KiB reserved separately for the
JSON-RPC envelope below the SDK's 32 MiB receiver limit. Preparation shares a ten-second
deadline and stops with the turn.

ACP group members get copies of the person's group uploads, verified against the person's
own durable row in the group and the member's current group ownership. Images arrive as
copy paths beside the group's OCR text. Other Bot relays never get upload copies.

History, retries, handoffs and replay confer no fresh upload authority. Offloaded images keep
DSH's omission text and gain no copy. Native DSH routes keep DSH's own readable store path.
Existing group OCR, remote tools and Pocket text-only input are unchanged.

**Chat image tools.** On Linux and macOS, a Codex Bot at Read only or Workspace now prefers the
app-owned `automagik-read-<hex>` or `automagik-workspace-<hex>` permission profile in its
isolated home; the chat spawn writes them and keeps the person's other lines in that file.
It also refreshes the image table described above, using the same suffix and only the image
grants. App-owned tables are replaced by name, including a person's changes inside them.
- **What they allow.** The chat workspace, project roots, Codex's runtime read grants, that
  home's skills and the layout of Codex's own executable (Linux's sandbox re-runs it for every
  command, and its `codex-path` holds Codex's `rg`; for npm's launcher, the native package it
  starts). Workspace also writes in the workspace, `/tmp` and `$TMPDIR`. Reads outside those
  grants stay denied unless supported exact-file session consent below authorizes them.
  Ordinary tool approvals do not add filesystem grants. This covers Codex's own `view_image`
  and `image_gen` local inputs in chat, through the step's sandbox in Codex 0.167.
- **When they are used.** Only after `codex sandbox -P <profile> -- true` passed with the chat's
  environment (once per executable); otherwise, and for an executable that does not resolve,
  the chat keeps the legacy modes. The home's `default_permissions` stays Codex's own
  `:read-only`: a legacy read-only turn takes its reads from the default profile.
- **Ids.** Per-home random ids keep a project's config from extending the profiles while the id
  stays unknown. An Auto or Full access chat in the same home can read that home's
  `config.toml`, and so could plant a matching project config for later chats.

**Outside image files: explicit chat-session consent.** In a managed Codex chat using a strict
Read only or Workspace profile, a structured `request_permissions` request for exact regular
image files can ask **Allow for this chat session** or **Reject** through DSH's person-answer
questions. The card names every canonical path and the session duration. Tool approval
policies, Auto review and native Allow once cannot create this authorization. Directories,
writes, network access and ambiguous requests are refused by this flow.

Allowing ends the current turn and cancels the native permission request. **Send a new message
asking to open the image.** The approval click does not open it, retry the interrupted task or
start a replacement process. The next genuine user message waits for bounded old-process,
bridge and mirror-result drain, rechecks the file identities, then starts the authorized
process. A failed stop, startup or exact profile acknowledgement sends no granted prompt.

The filesystem overlay exists only in that process's `CODEX_CONFIG`: it copies the strict base
and adds the approved canonical files as reads. It selects the current spawn's already-offered
random per-home managed profile id and requires acknowledgement, with no legacy fallback for
a granted read. The id is metadata, not authorization, and is not a fresh session id. No
approved path is written to the shared home config. Another chat using the same id gets its
ordinary base. Auto, Full, effective agent-own mode, catalogs and one-off drawing keep their
ordinary configuration; the base's workspace, temporary, minimal and runtime allowances stay
unchanged. This adds no attachment or runtime roots.

Authority belongs to that live root chat and is revoked on Stop, level/route changes (including
away and back), agent/chat/provider/account/plugin teardown, native request invalidation or
failed activation. Revocation retires a process holding the overlay. Reopened transcripts,
forks and other chats cannot recover it. New files need new consent; siblings are not implied.
The grant is path-based read authority, not an immutable byte snapshot: realpath/stat checks
at consent and activation do not eliminate later filesystem races. The per-home naming and
project-config limitations above still apply.

`test/session-files-native.test.js` records credential-free Linux evidence on Codex with a fixed
loopback SSE peer: exact approved PNG bytes on the next user turn, sibling/sentinel denial,
concurrent same-home/id process isolation, fresh-base denial after revocation and shared-config
byte equality. It is opt-in via `AUTOMAGIK_TEST_CODEX`; `AUTOMAGIK_REQUIRE_SESSION_FILE_TEST=1`
refuses absent prerequisites.
`AUTOMAGIK_TEST_SESSION_FILE_ROOT` optionally confines its disposable fixtures. This proves
the tested Read only flow, not Workspace `/tmp` denial, other versions/platforms or observed
application acceptance. Unsupported ordinary sessions retain their existing base behavior;
they cannot fall back to another mode to activate a session-file grant.

**Security warning (#870): legacy chat modes can read across the disk.** Auto keeps `agent`:
codex-acp 2.6.0 gives profile modes one reviewer per session. Full access is unrestricted by
design. Windows keeps legacy modes, as do older adapters or a config that cannot offer the
profiles. Those legacy modes can read wherever the OS user can;
an injected request could put a local file's contents into a picture shown in chat. Files in
`/tmp` and `$TMPDIR` remain readable at Workspace, and no native macOS run is recorded.
Tool checks and permission refusals alone do not prevent these reads. Prompt text itself is
outside the file boundary and still reaches the model.

To avoid `generate_image`'s one-off Codex session, give the app an OpenAI API key for the Images
API (one only inherited from the environment is not used, #869), or turn Codex off in the agent
settings. Keep secrets out of the prompt. A Bot running
on Codex can still invoke its own image tool even with an API key configured. Use a different
Bot model or turn Codex off to avoid that route. Avoid forwarding untrusted channel messages
or other outside text into Codex drawing requests. Prompt review cannot enforce a file boundary.

Codex has no allow-list of tools. The following checks limit its other tools and refuse a run
when a check does not hold; Codex's profile plus runtime grants supply filesystem containment:

- **The checks, before anything starts.** The Codex the run would start is asked, through
  codex-acp's `cli` passthrough and with the run's own overrides: its MCP servers
  (`mcp list --json`, names only), its features (`features list`) and the tools it would offer
  the model (`debug prompt-input`). Nothing is sent to a model, and nothing of the answers is
  kept or logged but names. The checks read the Bot's isolated Codex home, signed in or not, as
  the session will, and run in the session's own scratch folder with the trust codex-acp gives
  it. Each check sequence has 40 seconds. A stop from the caller ends it, and a command that
  hangs is killed with the Codex it started.
  - `shell_tool` and `view_image` must be listed, not removed, and off; `image_generation` must
    be on.
  - Every tool offered must be on a fixed list (`IMAGE_TOOLS_ALLOWED`, `IMAGE_NESTED_ALLOWED`)
    or be the image tool. A command tool, image viewing, an MCP tool, a tool this version does
    not know, an item of an unknown kind or no tool block at all stops the draw.
  - An `Invalid configuration` line on check stderr fails the check, even if Codex exits
    successfully and uses defaults. A config failure from a command without the profile
    retries the sequence once, keeping the same profile when one is available. A config
    failure from a command carrying the profile refuses the draw or edit before the session.
  - The list must be in the form this code knows. A tool of an unknown kind or with a field it
    does not know stops the draw. So does a tool `exec` reaches that is not written as Codex
    0.167 writes it (one `declare const tools: { name(…) }` block per tool, one tool per block,
    under a heading of its name), and an `exec` that names none.
  - The offered-tools check supplements the feature checks: Codex takes a `features.<name>` it
    does not know without a word, and several names change nothing in the tools a current
    Codex offers. Neither check establishes read isolation.
- **What is turned off.** The two features above; the other tool sources the installed Codex
  lists (`IMAGE_FEATURES_ALSO_OFF`: a name it does not list, or lists as removed, is never
  sent); web search; each of the person's own MCP servers by name; Codex's bundled skills and
  the person's own by name. This reduces tool sources; it does not restrict the image tool's
  file inputs.
- **One object.** The session's `CODEX_CONFIG` and the checks' `-c` arguments are built from
  the same overrides (`imageOverrides`, `configArgs`).
- **During the turn.** Every permission the agent asks is cancelled (codex-acp asks none for
  an image), and one that is not about the image call refuses the draw. The image comes back
  only when the turn has ended with exactly one call reported, the image call: any other call
  (a command, a read, a patch, a sub-agent, a tool), or a second image call, before or after
  the image, cancels the turn and refuses the draw (`refused`).
- **The image.** The PNG is taken from that call's own content (an ACP image block) or its
  `rawOutput.result`; the file Codex saves under its home (`savedPath`) is never opened. It is
  refused when it is not a PNG or is over 12 MiB.
- **The end.** The session is closed and the process ended when the turn ends, the caller stops
  it, or 120 seconds pass. Neither the prompt nor what the agent says is logged or kept.

A check that does not hold answers `acp/image-unavailable`, with what the person can do: update
Automagik (this Codex does not take the lockdown), fix Codex's config file
(Codex could not load it), or try again (the check itself broke). One `warn` log line names the
feature, tool or isolation failure. `imageAccess` makes a preliminary check without selecting
a profile, remembers it per Codex and adapter for five minutes, and answers
`{ ready: false, signedIn: true, reason }` when
it does not hold (`reason`: `unsupported`, with `unsupported: true`; `config`; `unreadable`), so
the Bot team goes on to its next image source, or says which it was. Only a check that ran out
of time leaves Codex ready. A draw always makes its own check.

**Security notes: containment limits (#870).**

- **The hosted image tool's input.** A prompt injection can
  ask Codex to use a readable local image file as input and return its contents in chat.
  codex-acp reports the image call without its arguments. No feature switch disables that
  input. In `read-only` mode codex-acp sends a full-disk `readOnly` policy on every turn;
  `CODEX_CONFIG` cannot narrow it. The per-home image profile mode sends the profile id
  on every turn. Codex's image accessor uses a sandboxed helper, whose runtime grants widen
  the profile's requested read boundary. Images in permitted runtime directories remain
  readable. The 2026-11-11 owner decision accepted the risk of continuing in legacy
  `read-only` for draws when the profile mode was unavailable or rejected. Since #870's
  decision (2026-11-21) those draws are refused before any prompt.
  Ordinary chat images (`agent-image.js`) use the chat profiles above at Read only and
  Workspace when offered. Signed-in enforcement on the actual per-turn path still needs
  verification in the app.
- **A tool that is offered and not reported.** Codex 0.167 keeps some tools on whatever the
  switches say: its `exec` JavaScript isolate, `wait`, its questions to the person, sub-agents,
  patches (which ask first, and are cancelled) and MCP resource listing (no server is on). Not
  every tool run is reported by codex-acp, so the model can compute inside the turn unseen.
  Codex describes the isolate as having no file system, network or environment, and no tool it
  reaches reads a file; that is Codex's word, checked here only by the list of tools. A tool
  Codex adds later fails the check by name; a tool it defers and does not describe would not.
- **What the model already holds.** It is in reach of a drawing either way: the prompt, the
  Bot's isolated Codex instructions and memories, and the run's own context (the date, the
  scratch path).
- **Tools that only show when signed in.** The automated tests see a signed-out Codex. The
  image tool, and anything else Codex offers only to a signed-in person, is first seen by the
  checks on the person's machine: an unknown one stops the draw there, by name in the log.
- **The Bot's Codex setup.** Instructions, memories and hooks in the Bot's isolated Codex home
  still load. Terminal user settings are not imported. The run uses the isolated environment.
- **After the fact.** A refusal comes when a call is reported, after it ran: it keeps the image
  from coming back, it does not undo a read.
- **The per-thread path.** The checks read Codex's command line (`-c`); the session gets the
  same overrides per thread, through codex-acp, which adds a rule of its own that turns one
  more skill off. `test/image-codex.test.js` starts a real codex-acp session with a fixed
  loopback Responses peer and the run's own `CODEX_CONFIG`, then reads the tools Codex built:
  with `view_image` off the tool is absent, and the same config with it on offers it (Codex
  0.167.0, codex-acp 2.7.0). That covers the per-thread config path, not the signed-in hosted
  image tool's reads through the profile; those still need the app on each backend.
- **codex-acp's own log.** codex-acp writes the config it is started with to its log file, so
  the names of the person's MCP servers and skills, and the scratch path, are there too.
- **The caller.** A prompt built from an outside message is still the way in. The Bot team
  shows the returned image in the chat it was asked from.

Follow-ups (#870 remains open): a pre-read image-input boundary inside Codex, signed-in
per-turn enforcement tests on each backend, and asking Codex for a switch for `exec`.

`test/image-codex.test.js` runs these checks against a real Codex CLI in a throwaway
home (never signed in, no model request). It is skipped unless `AUTOMAGIK_TEST_CODEX` (a Codex
executable) is set. The ordinary plugin CI job does not install it; run it by hand when the
installed Codex changes. At
runtime, an unknown required feature, a required switch with no effect, or an unrecognised
offered tool refuses the draw.
Passing those checks does not prove that an image cannot contain locally read content.

**Runtime read grants (pinned source audit).** The source paths and line numbers below are
relative to `codex-rs/` at [Codex 0.167.1's commit][image-codex-source]
(`0a94398fa60c4fac0e7659e4213a0a36e613dd46`). `ext/image-generation/src/tool.rs:639-653`
reads inputs through the environment filesystem. `exec-server/src/fs_sandbox.rs:101-142,
235-272` adds `:minimal`, the Codex helper executable, and a distinct Linux sandbox executable
when present. These grants are allowed, not rejected by our profile.

- **Linux (bubblewrap):** `/bin`, `/sbin`, `/usr`, `/etc`, `/lib`, `/lib64`, `/nix/store`,
  `/run/current-system/sw` (`linux-sandbox/src/bwrap.rs:48-62`), plus helper executables.
- **macOS (Seatbelt):** helper executables and the platform runtime allowlist, including
  `/Library/Apple`, `/Library/Filesystems/NetFSPlugins`, `/Library/Preferences`, `/usr/lib`,
  `/usr/share`, `/var/db`, `/private/var/db`; system frameworks under `/System/Library`,
  `/System/iOSSupport/System/Library` and `/Library/Apple/System/Library`; `/Library/Apple/usr/lib`,
  `/etc`, `/private/etc`, `/bin`, `/sbin`, `/usr/bin`, `/usr/sbin`, `/usr/libexec`,
  `/opt/homebrew/lib`, `/usr/local/lib`, and listed system files/device handles. The complete
  rules (including metadata-only allowances) are in
  `sandboxing/src/seatbelt_read_only_platform_defaults.sbpl:1-188`; these are broader than
  just executable loading; the policy also honours granted app-sandbox read extensions.
  No native macOS enforcement run is recorded here.
- **Windows:** helper executables; elevated setup's platform roots are `C:\Windows`,
  `C:\Program Files`, `C:\Program Files (x86)`, `C:\ProgramData`, plus its legacy helper-bin
  directory when applicable (`windows-sandbox-rs/src/setup.rs:73-78,582-589,623-651`).
  The unelevated restricted-token backend refuses split/deny-read restrictions
  (`sandboxing/src/windows.rs:110-132`). Helpers refuse an unavailable sandbox
  (`exec-server/src/fs_sandbox.rs:160-170`). No native Windows enforcement run is recorded;
  neither a mode acknowledgement nor a backend refusal proves cross-platform isolation.

The adapter forwards the profile id and runtime workspace roots per turn in
`src/CodexAcpClient.ts:1386-1424` at [codex-acp 2.6.0's commit][image-adapter-source]
(`f3208913693bd4d5171d6c6b9be5ec1ff96c6431`). That forwarding is source evidence, not an
end-to-end read test. These pins describe the audited versions, not an installation pin.

**Image read evidence.** `test/image-read.test.js` invokes the native Codex filesystem helper
(`--codex-run-as-fs-helper`, `fs/readFile`) under `codex sandbox`. It uses the production
`imageProfile` and explicitly appends the helper runtime grants above, because the sandbox CLI
alone does not add them. The test reads real PNG bytes: inside allowed; outside, symlink leaf,
symlink directory and parent traversal denied; runtime-directory PNG allowed byte for byte.
An unsandboxed helper control first proves the outside canary is readable. A startup failure
cannot count as a denied read. No account, credentials or model request is used.

Set `AUTOMAGIK_TEST_CODEX` to the native executable and `AUTOMAGIK_TEST_CODEX_RUNTIME_IMAGE`
to a public PNG under a runtime read root, then run `node --test test/image-read.test.js` from
this plugin. Use a scratch `TMPDIR` outside the runtime roots. The ordinary plugin suite skips
this test without those variables. CI's `acp-dsh (real Codex image reads)` job downloads the
checksum-verified native Codex 0.167.1 and its bubblewrap runtime. It runs
`node scripts/image-read-gate.mjs`, which requires a complete TAP plan, exactly seven passing
tests, and zero failures, cancellations, skips or todos. Missing configuration also fails.
`test/image-read-gate.test.js` proves skipped, todo and missing coverage fail despite Node's
zero exit code. The helper tests use public PNG canaries and no sign-in.
The test supports Linux/macOS invocation; Windows is explicitly skipped outside that job.
The recorded local run used Linux Codex 0.167.0, not the audited 0.167.1 binary. It proves helper
reads under a reconstructed policy, not automatic grant injection, ACP per-turn propagation,
or the authenticated image-tool path. Those integration checks still need a real signed-in
Codex on each supported backend; green CI does not establish them.

[image-codex-source]: https://github.com/openai/codex/tree/0a94398fa60c4fac0e7659e4213a0a36e613dd46
[image-adapter-source]:
  https://github.com/agentclientprotocol/codex-acp/tree/f3208913693bd4d5171d6c6b9be5ec1ff96c6431

**Images an agent makes in a chat.** A chat on an agent can ask it for a picture, and Codex then
uses its own image tool (an `other` call titled "Image generation"). The mirror call carries
`image: true` from the call's first sight, so the chat draws its image card at once and the
keeper's `start` lets that card count the wait. When the call ends, its PNG is taken from the
call's own update (an ACP image block, or the image call's `rawOutput.result`; the same for any
agent's call that answers with an image block, as Claude Code could) and handed to the keeper;
the call's result names the kept file (`Image generated and saved as <file>.`) and never the
agent's saved path or the image's bytes. Grok Build returns only a path over ACP. For `acp-grok`,
Automagik reads the single regular PNG or JPEG file inside that session's
`GROK_HOME/sessions/<encoded-cwd>/<sessionId>/images/` folder, with realpath, `O_NOFOLLOW`, inode,
magic-byte and 12 MiB checks. The Bot team's keeper converts JPEG to PNG. Files under other
agents' homes are never opened. A call that fails, is stopped, returns an unsupported image
type, or has no keeper ends with its reason, and the card says the image was not made.
The agent's reply then links the image by the
local path it saved it at; that link (a markdown image or link to a local path in a
`generated_images` folder, or to a path the agent's image call reported) and any bare such path
leave the text as it streams, before DSH writes it, so neither the chat, the stored reply nor a
later replay carries it. Other links are left as the agent wrote them.

**Images in tool results.** A DSH tool that answers with an image (a Bot's `browser_screenshot`,
a read of a picture) keeps it when the bridge hands the call to the agent: the back-channel reads
the durable attachment and answers the agent's MCP call with ACP image content
(`{ type: 'image', data, mimeType }`), beside the text it already carried; an inline image block
passes through as the base64 it already is, never encoded twice, when it is `image/png`,
`image/jpeg`, `image/gif` or `image/webp` and at most 5 MiB decoded; anything else becomes a
one-line text placeholder saying why. So does an attachment the store has not read in time:
the reads of one result have 10 seconds together (after a read of 9, the next has 1), the read
still running then is aborted and the ones after it are not started. An image nested deeper
than the result's content (inside a resource, say) is reported with the same placeholder and
never sent; the search for those reads 16 levels and 20 000 values, plain fields only (never
bytes, and no field computed on reading is followed), and a result
it could not read to its end says so in one more line (so does a text-only result that large).
For a nested image and for an attachment's reference, a placeholder repeats the media type
only when it is a plain `type/subtype`. The agent's own call that answers with an image keeps the
same picture in its mirror result, stored once in DSH's attachment store as
`{ type: 'image', attachment }`, so the chat's card, the stored result and a later replay show it;
with no attachment store mounted the call keeps its text result rather than writing inline base64
into the log. Text and resource results keep the single text block they had.

The switches are not the service's: a page writes them in the `acp-dsh` settings entry
through DSH's settings service (the welcome does, `src/host/acp.js` there).

**Sign-in attempts.** One per agent, Claude Code and Codex independently, owned by this host; a
page is only a view of one, and reading it (a second window, a reload, another Bot) never cancels
it. Only an explicit cancel, the expiry, a failure or the plugin's disposal ends it. The expiry is
the provider's when its answer reports one (at most an hour), otherwise ten minutes from the link
shown; the CLI has 45 seconds to print its link. The CLI keeps its own credentials: no model,
transcript, tool or credential store is involved, and no link, code or state is logged. A sign-in
the CLI confirms is recorded only for the executable that confirmed it and announced as
`acp-dsh/login-ready` (the Bot team applies the model the person chose); the number at work
(starting, waiting or settling) is announced as `acp-dsh/login-active` (the welcome's busy file adds it, so the app's automatic
restarts wait). These methods are not tools and not listed by `status()`; the only caller is the
Bot team's owner-only route (its README, "Signing in to Claude Code or Codex").

### Required desktop CLIs

The desktop installs Claude Code and Codex automatically on first startup and after updates,
including in existing profiles and with either model switch off. Five seconds after every ACP
start, it resolves the official packages' stable `latest` releases and installs anything missing
or older. The same check runs after any plugin installation/update and every fifteen minutes,
even when a previous check found no update. Lifecycle checks bypass the recent-check cache;
simultaneous triggers queue one fresh check after an active download. App and desktop plugin-lane
updates restart DSH, so they also perform a fresh check. Standalone DSH keeps using its existing
tools. No login, API key or onboarding reset is part of installation, and no model preference,
setting or credential is rewritten.

The desktop's bundled pnpm installs `@anthropic-ai/claude-code` and `@openai/codex` with their
native platform packages under `$AUTOMAGIK_HOME/acp/clis`. Dependency scripts are disabled,
registry tarball integrity is checked and the binary must pass `--version` before its staging
folder is published. Linux glibc/musl, macOS and Windows x64/ARM64 layouts are supported; an
Apple Silicon Mac running the desktop through Rosetta uses ARM64 binaries.

A current or newer user CLI is reused. An older global installation stays untouched while
Automagik installs its own newer copy. An existing CLI whose version cannot be determined stays
untouched while Automagik selects a verified managed release instead of claiming it is current.
Completed managed versions never downgrade and remain available to sessions already using them.
Managed Claude's own updater is disabled; Automagik owns this copy's updates. Settings,
credentials and global command links remain untouched. Local versions are compared before the
registry request, so an offline restart keeps the newest verified local copy.

A failed download preserves the working version, records a redacted diagnostic in CLI status
and retries at the next check or through the existing `retry(id)` service. Stopping ACP cancels
its downloads and removes incomplete staging folders. Official distribution references:
[Claude Code setup](https://code.claude.com/docs/en/setup),
[Codex CLI](https://developers.openai.com/codex/cli).

The adapters are not pinned (RFC 0003, amended): an adapter that lags its CLI breaks first.
They install in the background at DSH's start and once a day after. The installer uses
Automagik Desktop's pnpm 10 (`AUTOMAGIK_PNPM`) first, then DSH Desktop's bundled Node and pnpm 11
(`DSH_PRIMARY_RUNTIME`), then npm. Adapters live in
`$AUTOMAGIK_HOME/acp/adapters/<package>/<version>`. An install goes to a fresh folder renamed into
place when complete, without install scripts or optional dependencies (the CLIs the adapters
bundle). The staging workspace tells pnpm 11 to ignore all optional dependencies, including
aliased platform packages. An install that pulls in a bundled CLI's platform package is refused.
The version an install replaces stays on disk, for a Session still on it, until the next successful
check (about a day), whether or not it finds something newer; while it is still the way back
for an unproven release it stays longer (below). Nothing is downloaded when a Session starts.

npm is asked for a newer release once the last check is 20 hours old, by a timer that runs
every 4 hours: at least once a day. Either bundled pnpm reads the latest tag from its configured
registry. With npm, the check first asks the registry configured for the connector's scope.
It asks the public registry when npm names none or the configured registry does not answer with
an exact version. A new release must start before it replaces the one in
use. In its fresh folder it is spawned the way a Session would spawn it and asked
`initialize`, nothing more (`src/host/handshake.js`): it must answer within 20 seconds, on the
protocol version the library speaks. One that fails is removed, the connector in use stays
(the last-known-good), and that version is not tried again for 3 days; a newer release is
tried at once. One that passes is still unproven until it has opened a session: until then the
release before it stays on disk, and a session start that fails on it (anything but a missing
sign-in or a missing bridge) goes back to that release and tries the start once more, so the
turn is not lost. A newer release that lands while the one in use is still unproven keeps the
same way back: the last release that opened a session stays on disk until a newer one has, and a
release gone back to is proven only if it had opened a session before. Both cases are logged and recorded in `current.json` (`bad`, `rolledBack`),
and `status()` shows them while the failed version is held back. A first install has nothing
to go back to: it is used even when its check fails, and the log says so.
An install still running when DSH quits is killed with everything it started and its folder
removed; one a killed DSH left behind is removed at the next start.
Until the first install lands, the agent lists no model. A Session already on it reports a pending
install or its failure. If the first install has no usable package manager, it asks the user to
install Node.js with npm and restart DSH.

**Repair (#970).** A connector folder can be damaged while its entry script is still there. Retry
reinstalls the release in use (npm is not asked) into a fresh folder, asks it `initialize`, and
only then selects it: `current.json` names the new folder (`dir`, `<version>_r<time>`; `previousDir`
for the way back). The folder it moved off is never deleted or renamed while a Session may still
run it: it is listed in `retired` and kept for one check window (20 hours), as a replaced release
is. A repair that fails leaves everything as it was, records the failure, and never holds the
release back. A session start that dies because Node could not find a module in the connector's
own folder (the "Cannot find module/package" line or the first file of the require stack, never
another program's frames), with no release to go back to, starts that repair by itself once per
release per run, and the turn says so.

**Lockfile (#970).** Each install records the lockfile its package manager wrote
(`pnpm-lock.yaml`, or `package-lock.json` for npm) in
`$AUTOMAGIK_HOME/acp/adapters/.locks/<package>/<version>/`, before the start check, so a release held back keeps it. A later install of the same release (a
repair, a held-back release tried again) copies it in and installs frozen: `pnpm install
--frozen-lockfile --prefer-offline`, or `npm ci --prefer-offline`. With the packages already in the
package manager's store this needs no network. An install from before this change uses the
lockfile in its own version folder. A new release resolves fresh and records its own. A frozen
install that fails (not a quit or a timeout) resolves afresh once and records the new lockfile, so
an app update whose pnpm cannot read an old lockfile does not stop Retry for good. Lockfiles of
releases no longer kept are removed.

**No network at the first start (#970).** The check for the newest release is a request to
npm. When it gets no answer (a name that does not resolve, a refused or dropped connection,
the check's own 15-second deadline: a closed list of connection failures) and the connector
is not installed yet, the install is tried again by itself after 1, 5, 15 and 60 minutes, then
by the regular check. One failed check is one step, whoever waited on it; a retry installs
only while the agent is on, its CLI found and its connector still missing. An answer npm did
give (any status), any other install failure and a connector that is installed are not retried
sooner. What `status()` and a turn say of the failure is unchanged (the installer's own
words); a plain sentence for it belongs to the settings page and its translations.

## Restarts, plans and usage

What this plugin takes from ACP beyond text, tools, modes and config ([the T3 Code comparison](../../docs/research/t3-code-acp-integration.md) that asked for it):

- **Native cold continuity.** After a restart, the same agent in a chat it already answered can take back its own native session instead of a new one fed DSH's transcript. It does so only when the launch is qualified (below) and the chat's last `plugin:acp-dsh/native-session` record still matches the binding: the DSH session id, the route, the connector build, the CLI home, the account (a digest of the signed-in account the person confirmed; a route signed out, or with an account not confirmed yet, binds nothing), the workspace, the Bot's identity and the tool policy. Resume restores context with no replay. Load (the code path exists and its quarantine is tested; no qualification grants it today) replays history, which is quarantined: no replayed text, call, plan or usage reaches DSH, a replayed call's id is retired, and a permission request during it is cancelled unseen. A refused reattachment opens a new session on the same process; no answer, an exit or a bridge the agent did not bind ends the process and a fresh one starts with a new bridge and DSH's replay, the path every route takes without continuity. Before each prompt the `sent` record is written and DSH's session store confirms it durable (`SessionStore.flush` resolving true: a persistence listener saved it); a missing store, a store with no persistence (flush resolves false) or a failed save sends no prompt and the turn ends with `acp_binding_unsaved`. After the answer the record is `idle` again, so a prompt the agent may have acted on before a restart is never sent again; the reattached session gets a note instead. A route that is not qualified writes no binding and needs none of this.
  - **The setting.** `continuity` is `off` (the default and the rollback) or `qualified`; it is a hidden host setting. While it is `qualified`, each agent start reads `<AUTOMAGIK_HOME>/acp-continuity.json` and takes the session back only when one entry equals the launch's exact tuple: route, the version of the connector release Automagik installed, the CLI's version (read once per binary from its `--version`; a launch before that read lands is fresh) and `process.platform-process.arch`. Entries also record `policy: bridged`, `method: resume`, the adapter name, the backend and the phases. Anything else, an unreadable file included, is a fresh session. `off`, or a revoke, applies at each agent's next start.
  - **Qualify, list, revoke.** `scripts/acp-qualify.mjs` is checkout tooling (it is not in the installed plugin, which only reads the file): run it with Node from this plugin's folder of a checkout with the DSH harness test dependencies (`bun run harness`). `node scripts/acp-qualify.mjs qualify --route acp-claude|acp-codex --cli <CLI binary>` runs, with that folder as its working directory, `node --import ./test/harness-resolve.mjs --test --test-name-pattern Claude|Codex test/real-backend.test.js` against that exact CLI through its native driver in a throwaway home on the loopback model stub, and records the tuple only when the `session`, `prompt`, `toolApproval`, `reattach` and `continuity` phases all passed; the same tuple again replaces its entry. `node scripts/acp-qualify.mjs list` prints one line per entry (route, driver name and version, CLI version, platform, backend, time); `node scripts/acp-qualify.mjs revoke --route <route> [--adapter-version <v>]` removes that route's entries (all versions without `--adapter-version`). `--home <folder>` names another home than `AUTOMAGIK_HOME` (default `~/.automagik`). Qualify, list and revoke change only that file: nothing is installed, signed in or sent off the machine.
  - **What the evidence is.** The qualifying run talks to the loopback model stub (`backend: loopback-stub`), not a vendor: no account, no signed-in production model. Wrapper-era records are never reused for native drivers (`claude-native` / `codex-native`); no signed-in run has been recorded, no route ships qualified and no machine has an entry until someone qualifies its tuple there.
- **Plans.** The client advertises `plan`. `plan`, `plan_update` (items or markdown) and `plan_removed` become one ignorable `plugin:acp-dsh/plan` record per change, keeping each plan's id, first-seen order and revision; a reopened chat folds them to the same state (`plansFromLog`). DSH's todo panel draws the items as a `todo/write` checklist. A shape the SDK accepts and this client does not read is logged once and shown nowhere; later text and the answer still arrive.
- **Usage.** `usage_update` is context occupancy: the latest report wins, never added up. A prompt's `usage` (unstable in ACP) is recorded once per prompt (`plugin:acp-dsh/usage`, keyed by run and prompt ordinal) with its completeness (`complete`, `partial`, `absent`) and the route's declared semantics (`USAGE_SEMANTICS`: Claude's is per-prompt; every other route is `unknown`). It is never a DSH usage chunk and never a cost: the meter reads these CLIs' own logs (RFC 0018), and a quarantined replay adds nothing.
- **Feature audit.** `scripts/acp-features.mjs` lists every method, session update and capability of the pinned SDK from its runtime exports; `dev/acp-features.json` holds one decision for each, with how it is handled and its test, or why it is not. `test/acp-features.test.js` fails on an item with no decision, and on a client capability sent that is not an implemented row.
- **Receipts.** With `ACP_RECEIPT_DIR` set, the real-CLI tests and the synthetic replays write what they launched and how far each phase got (`scripts/acp-receipts.mjs`); `scripts/acp-qualify.mjs` consumes those receipts at the exact driver and CLI versions that actually ran. An unprompted real run can pass only the handshake, the session start and `reattach`. Concurrent test files merge their phases under a lock, a receipt of another launch (SDK, driver, CLI, platform, Node, backend) or another run (`ACP_RECEIPT_RUN`) is replaced rather than topped up.

## Check it

```sh
bun install && bun run harness
bun run test          # the adapter against the fake agent over real stdio
bun run lint
node dev/dsh-check.mjs   # one dsh headless turn on acp-fake (fake-small, high effort) in a temporary DSH home
node dev/dsh-check.mjs --agent claude   # the same on your own Claude Code (a few tokens)
node dev/dsh-check.mjs --agent codex    # the same on your own Codex (a few tokens)
```

`dev/dsh-check.mjs` installs the plugin the way DSH installs any plugin and reads the Session
log: the agent's text, a `tool/call` of `acp_tool` with its `tool/result`, and the
`approval/asked` and `approval/decided` pair for that call.

### The ACP library, and a log that always loads

The plugin speaks ACP through `@agentclientprotocol/sdk`, pinned to one exact version, on its
`/unstable` entry (stable ACP v1, plus `session/fork` and the session updates newer adapters
send). The agent's `initialize` answer is compared with the protocol version the library
speaks: an agent that answers another one does not start, and the failure says whether to
update Automagik or the connector.

**In-band SSE MCP bridge.** Ordinary bridged DSH tool calls arrive over the loopback Streamable HTTP
SSE MCP server (`src/host/backchannel.js`, `/mcp`), are parked on `AcpAdapter`, and are
yielded to DSH's own agent loop via `finish('tool-calls')`. Because DSH's own loop runs
approvals, Auto review, persistence, and UI cards directly for those calls, they write no
out-of-band synthetic bridge `tool/call` / `tool/result` rows into the Session log. Restricted
bridges (`read_own_chat`, `use_secret`, `load_skill`), `omniTeam.skillCalls`, and the legacy
route still write out-of-band through `Backchannel.call()`, so `write-guard.js` and the desktop
`acp-bridge-tool-lifecycle.patch` runtime patch remain active until Phase 2.

**Read-only refusal continuation.** In DSH's `read-only` sandbox, if a tool call is genuinely
refused (an approval rejection or unavailability, a sandbox denial, or a mirror refusal before
execution) and the agent then ends its turn (`end_turn`) without emitting any text, `AcpAdapter`
sends one automatic continuation prompt (not written to the Session log) instructing the agent to
finish using read-only tools or information already read instead of ending silently. Plain tool
execution errors (such as missing files) do not trigger this continuation. If the agent still ends
without text after that continuation, the adapter emits a short notice naming the blocked actions.

**The write-time guard** (`src/host/write-guard.js`). DSH's Session reader refuses a whole
conversation for one bad step, and the bridge writes its rows beside DSH's own loop. While a
bridge serves a Session, every row written on it passes the guard first, which keeps the same
books as the reader. A `step/end` or `turn/end` over a call with no result closes the call
first (as superseded, or cancelled at a turn's end; DSH's own not-started repair for a call
that never started) and hides its advertisement; a result for a call that is not open, or
stamped with a step that has ended, is not written; a call with no advertisement is refused.
At a step or turn's end the guard also hides an advertisement left by an earlier turn once
all its calls have results, recording the repair as `advertisement-hidden`.
Each repair leaves a log line and a `plugin:acp-dsh/write-guard` record in the Session.

`test/sequence-fuzz.test.js` drives random interleavings of calls, results, cancellations,
overlapping calls and step and turn ends through the real back-channel on a real Session, and
loads the log with the pinned reader after every move. `FUZZ_SEED` and `FUZZ_RUNS` replay one
seed or widen the search.

**The read-time recovery for older sessions** lives in the desktop app, not in this plugin: the
carried runtime patch (`apps/desktop/runtime/patches/acp-bridge-tool-lifecycle.patch`) over the
pinned `dsh-session-format-v3-to-v4` bytes and the persistence worker tolerates a first
`tool/call` with no advertisement, a bridged call a step or turn end left open, and one late
bridge row. It reports each shape on stderr and never rewrites the session file. The recovery
applies only where that patch is installed, pinned to the DSH version named in
`apps/desktop/runtime/patches/patches.json`: a plain DSH CLI, or a DSH version the patch is not
pinned to, still refuses such a session, and the file stays invalid for any reader without the
patch. The upstream question (whether the loader should carry the advertisement forward, or the
format should state the requirement) is recorded in issue #855; this recovery is a compatibility
shim for sessions written before #842, not a runtime fix.

**Daily real-CLI checks.** The `ACP drift` workflow (`.github/workflows/acp-drift.yml`) installs
the newest Claude Code and Codex CLIs daily and runs `test/real-adapters.test.js`,
`test/real-backend.test.js`, `test/image-codex.test.js`, and `test/session-files-native.test.js`
directly against the integrated `claude-native` and `codex-native` drivers (plus Antigravity link
checks). Wrapper drift checks for retired npm ACP adapter packages are removed.

`test/real-adapters.test.js` starts the real CLIs through their native drivers in a throwaway home
(never signed in, no model request): the handshake, the session start or its `auth_required`,
the bridge's first tool list, and Codex's fork and close. It is skipped unless
`AUTOMAGIK_TEST_CLAUDE` or `AUTOMAGIK_TEST_CODEX` names a CLI executable.

## Contracts

The plugin id `@automagik/acp-dsh`, the row id and storage prefix `acp-dsh`, the provider ids
`acp-<agent>` (never `claude-code*`, which the Bot team reads as the Claude Code plugin) and the
tool name `acp_tool` are public: Sessions keep them.


### Auto on every route

`acpAgents.ownMode` can request Codex's `agent` mode, including bridged sessions, after two exact `true` answers before the prompt. Claude Code's own `auto` mode is withheld until it is captured from a signed-in CLI (RFC 0031, question 5).

A bridge approval carries `bridgeCall: { agentAsked }`. This is false at the start of each prompt and becomes true when a CLI in its own mode asks permission. A judge may set `bridgeCall.judged = { reason }` when rejecting; the bridge reports `Auto's judge refused <tool>: <reason>.` without attributing it to the person. A mirror approval carries `mirrorCall: { title, kind, input, allowOnce }`, plus `locations` when the call has some, captured from the current permission request immediately before asking. It is plain JSON: DSH passes an approval it does not answer on to its remote approval card only as lossless JSON, so no member is ever `undefined`. A judge may set `mirrorCall.judged = { reason }` when rejecting; the call's result then reads `Auto's judge refused <title>: <reason>.` and the agent gets its own reject option. Only an offered `allow_once` permits a one-shot allow in the mirror body. Questions with no allow option keep their flow. For a bridged call the bridge answers the agent's own question with `allow_once`, or cancels it when none is offered, never `allow_always` (RFC 0039); DSH's Auto review before the mirror body keeps its existing behavior.

Codex review events are counted per prompt. When an own-mode prompt ends after three consecutive or ten total refusals, or immediately after a refusal without subsequent activity, an `acp-session` notice with `stop: 'refusals'` explains that replying can continue; refused steps stay refused. The turn finishes as `stop`. Strict prompts keep their existing ending.

Auto and tool deny lists coexist. A list change keeps the mark, moves the permission revision,
ends the agent sessions and drops outstanding Auto grants. DSH's executor guard refuses denied
native/API and bridged calls whatever the judge says. Unbridged built-ins and team agents' own
tools were never covered at Workspace either; they must use DSH's bridge for a deny to reach them.

At asking levels, Automagik's never-auto list covers the existing destructive steps plus secret
files/token commands, external messages (including plugin `sendsOutside` hooks), shared or
ambiguous pushes and deletes outside the Bot's folder. Claude Code receives the expressible
part as session-only ask rules. Outside-folder deletes and ambiguous push targets cannot be
expressed as Claude wildcard rules; enforcing them needs a bridge or richer agent policy.
See [RFC 0031's #1092 amendment](../../docs/rfcs/0031-auto-permission-level.md#amendment-2026-11-13-1092)
for exact boundaries and negative controls.

Unmet dependency: Codex in `agent` mode runs built-ins on its own reviewer's word without
`session/request_permission` ([capture](test/fixtures/permission-payloads/README.md)). Automagik
cannot check those steps before they run. Codex/codex-acp needs a mandatory per-session ask
policy before its reviewer, or a blocking pre-execution request with tool, arguments and cwd.
Until then, that reviewer is Auto's only check for Codex built-ins.
