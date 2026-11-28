# Domain language

The words this codebase uses, and what they mean here. Where a term is also a
Herdr term, the Herdr meaning wins — this is a plugin, not a peer.

## The things

**Automation** — one entry in `automations.yaml`: a cron expression and one
piece of work: a prompt or a workflow to delegate to, each with a repo, or a
command. A prompt may name a **target** instead of a session. The unit the
user thinks in. Never "job", "task" or "schedule".

**Target** — who a prompt run hands its prompt to: `bot:<id>` (the bot's own
terminal) or `worker:<id>` (a worker of that bot for this run only). Named by
the bot's id from the project's `.herdr/bots.json`, never by a terminal
address. An automation with no target opens a session, as every prompt run
used to (ADR 0014).

**Occurrence** — one moment a cron expression comes due. An automation has
infinitely many; most of them never become runs.

**Run** — one attempt at one occurrence. Runs are what `history` records and
what the board shows. An occurrence that was never attempted is not a run —
it's `missed`.

**Trigger** — why a run started: `cron` (on time), `catchup` (late but inside
the window) or `manual` (`r` on the board, or `herdr-automations run`).

**Session** — a provisioned workspace plus the pane its agent lives in. What
`host.Provision` hands back. The place a run happens. Predates Herdr sessions;
in prose, prefer **Herdr session** for the other one.

**Herdr session** — Herdr's: a named server with its own socket, several per
machine. Workspace and pane IDs mean something only inside one. `session:` in
`automations.yaml` names a Herdr session, never the term above.

**Work** — what a run actually does. Three kinds: an *agent* taking a prompt, an
*hwf delegation* handing off to herdr-workflows, or a *command* the scheduler
runs itself. All answer the same question — did it work? The first two happen
in a session; a command has none (ADR 0013).

**Command** — a program the scheduler starts directly: argv, a working folder,
an environment, bounded by the automation's timeout. No pane, no agent, no
model. Its exit status is the run's status.

**Result line** — a command run in one line: the last line of its stdout when
it exited 0, else the failure and the last line of its stderr. What history
keeps, the panel shows and `notify:` sends. An agent run's `done` may carry a
late-start note in the same field, shown in history and the panel. That note
is not sent to a bot.

**Report** — the result line sent to the bot `notify:` names, through
`hc send`. Never "notification": that word is the toast a failure raises.

**Diagnostic** — an entry in `automations.yaml` that did not load, plus the line
to go and fix. Not an error: the rest of the file still runs.

**Decision** — what `schedule.Plan` returns about one automation right now:
`fire`, `missed` or `register`. A value; nothing has happened yet.

**Candidate** — one run worktree and the verdict on it. **Plan** is all of them,
sorted into what can go and what stays.

**Verdict** — why a candidate is or isn't going away: `merged`,
`workspace still open`, `commits not in the default branch`.

## The states a run passes through

`scheduled` → `running` → one of `done`, `failed`, `cancelled`.

- **cancelled** is not a failure. Closing a run's workspace is how you call one
  off: nothing broke, somebody decided.
- **skipped** is an occurrence dropped because the previous run of the same
  automation was still working. Occurrences are dropped, never queued.
- **missed** is an occurrence the scheduler could not run at all — the machine
  was asleep past the catch-up window.
- **invalid** is an automation the scheduler could not read. Not a run that
  failed; a run that was never possible.

## Two things that are easy to confuse

**Workspace mode** (`worktree` | `root`) is what the automation asks for.
**Workspace** on its own is Herdr's: the thing with an ID that you can close.
Closing one is the gesture that cancels a run. History keeps the reason and
screen for a failed run after its terminal is removed (ADR 0015). Worktree
`cleanup` is manual (ADR 0001). Agent runs default to `close_workspace: on-success`.
Use `close_workspace: never` to leave a done run open for review when it
finishes (ADRs 0012 and 0016).

**Catch-up window** is how late an occurrence may still start.
`catch_up_minutes: -1` means "only on time", not "never at all".
