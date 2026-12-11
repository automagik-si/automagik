# ae/2 facts

The facts am writes while it runs a task (RFC 0055 (a)), one JSON line each, appended to
`<app home>/automagik-herdr/facts/ae2-<YYYY-MM-DD>.jsonl`. `fact.schema.json` describes one
line using JSON Schema Draft 2020-12. The `ae-schema` crate (`meter/usagemeter/ae-schema/`,
serde and serde_json only, never published) types the same facts and names why a line is
refused. `ae/1` is not changed.

The envelope is `ae/1`'s with three changes: `schema` is `ae/2`; `launch` names the launch
(`core`, `terminal`, `created_ms`, RFC 0021's key); and `work` adds `task` beside `repo` and
`branch`. `ts` is the event's time in milliseconds, UTC. `idempotency_key` is the `id`.
`actor` carries `bot`, `role`, `harness` and `machine` as the start row has them.

| Type | `data` |
| --- | --- |
| `task.bound` | `issue` (integer or null), `queued_ms`, `role` (string or null) |
| `lease.claimed` | `epoch`, `expires_ms`, `resume`, `fenced` (a launch, or null) |
| `lease.renewed` | `epoch`, `expires_ms`, `turn` |
| `lease.released` | `epoch`, `reason` (`done`, `blocked`, `rate_limited`, `sign_in`, `restart_threshold`, `ended`, `by_lead`, `fence_failed`) |
| `worker.started` | `agent`, `model`, `template` (each string or null) |
| `worker.ended` | `how` (`done`, `blocked`, `replaced`, `finished`, `fenced`), `exit_code` (integer or null), `signal` (integer, name or null), `restart_threshold` (boolean or null) |
| `gate.result` | `pass`, `check`, `head`, `duration_ms`, `tests` (integer or null) |
| `monitor.blocked`, `monitor.overridden` | `source`, `rule_id`, `class`, `by`, and `step` (optional: absent or null when not recorded) |

Every key in the table is required, a nullable one included, except `step`. Counts and times
are nonnegative integers. `trust` is `agent` for `gate.result` and `am` for every other type.
`work.task` is never null for `task.bound` and `lease.*`.

Additive rules: unknown fields are allowed everywhere, and a type not in the table is accepted
with any object as `data` when its name is dotted lower case (`ae-schema` keeps it as
`Data::Other`), so an older reader never refuses a newer writer's fact. A removed or retyped
field is `ae/3`.

## Fixtures

`fixtures.json` lists every fixture. Each file under `examples/` parses as the type it names.
Each file under `refused/` changes exactly one value from its `base` example and is refused
with the named `ae-schema` refusal: `envelope` (not JSON, or an envelope field missing or
mistyped), `schema`, `id` (empty), `idempotency_key` (not the id), `type`, `trust`, `task`
(a null `work.task` where one is needed) or `data`. The JSON Schema refuses every one of
them too, except `idempotency-key.json` (`json_schema: false`): a schema cannot say that two
fields are equal.

The crate's tests (`ae-schema/tests/fixtures.rs`) also remove every key, at any depth, from
each example of a known type and check the fact is refused (the monitor `step` is accepted
missing); `tests/ae2_schema.rs` checks the JSON Schema and the crate agree on each of those
removals. All values are synthetic.
