# ADR 0016 — close successful agent runs by default

**Status** accepted · **Date** 2026-11-28

Reverses the default of leaving successful agent runs open for review in
[ADR 0001](0001-cleanup-is-never-scheduled.md) and
[ADR 0012](0012-a-successful-run-may-close-its-workspace.md).

## Context

On 23 November, one machine exhausted its 511 terminal devices, mainly because
failed or blocked runs accumulated at an agent's startup prompt.
[ADR 0015](0015-retire-run-terminals-after-failure.md) handles those runs.
Successful runs left open also count toward the same limit.

On 28 November, about 27 routine sweep terminals were still live on one
machine. Most runs had finished and their terminals stayed open because the
default keeps successful runs open. Two runs were blocked on a question.

## Decision

An agent automation that opens its own session defaults to
`close_workspace: on-success`. After recording `done`, the runner uses the
existing close path for the workspace it opened. In `workspace: existing`, it
asks to close only the tab it opened, subject to the shared workspace checks in
ADR 0012.

An automation can set `close_workspace: never` to leave a successful run open
for review when it finishes. Workflow delegations default to `never`. Command
runs and bot targets open no workspace of their own. Worker targets follow
their own lifecycle in [ADR 0014](0014-an-automation-targets-a-bot-or-a-worker.md).

Failures and reconciliation at the next occurrence follow
[ADR 0015](0015-retire-run-terminals-after-failure.md). Worktrees remain on disk
for manual `cleanup` under ADR 0001.
