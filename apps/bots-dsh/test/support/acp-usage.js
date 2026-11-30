// Synthetic Session logs of ACP turns for the Usage tests (#2229), and a host with only the
// usage ledger installed. The events have the shape DSH and acp-dsh write: the agent loop's
// `turn/start` and `step/start`, the request header, one settled `assistant/message` per
// step, and acp-dsh's `plugin:acp-dsh/usage` record once per prompt (#2145), written while
// the prompt's last step still streams. Every figure is made up.
import { install as installUsage } from '../../src/host/usage.js'

export const HOUR = 3_600_000

export const header = (provider, model) => ({ type: 'request/header', data: { header: { config: { provider, model } }, reason: 'change' } })
export const turnStart = turn => ({ type: 'turn/start', data: { turn } })
export const stepStart = (turn, step) => ({ type: 'step/start', data: { turn, step } })
// `tool`: the step ends with a mirrored tool call (DSH runs it and goes on with the same prompt).
export const settled = (turn, step, { time = 0, usage, interrupted, tool } = {}) => ({
  type: 'assistant/message', time,
  data: {
    turn, step, message: { role: 'assistant', content: tool ? [{ type: 'tool-call', id: `call-${turn}-${step}`, name: 'acp_tool', arguments: '{}' }] : [] },
    stream: [], ...(usage ? { usage } : {}), ...(interrupted ? { interrupted } : {}),
  },
})
export const record = (provider, runId, ordinal, semantics, tokens, time = 0) => ({
  type: 'plugin:acp-dsh/usage', ignorable: true, time,
  data: { provider, runId, nativeSessionId: `native-${runId}`, ordinal, completeness: tokens ? 'complete' : 'absent', semantics, ...(tokens ? { tokens } : {}) },
})
export const acpTokens = (inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens) => ({
  inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, totalTokens: inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens,
})

// Claude Code (`acp-claude`, per prompt). Turn 1 mirrors a tool, so it takes two steps; the
// second step carries a usage of its own that must never count (one source per agent). Turn 2
// holds its prompt's record twice, as a log read again would: it counts once.
export function claudeLog(time) {
  return [
    header('acp-claude', 'sonnet'),
    turnStart(1), stepStart(1, 1), settled(1, 1, { time, tool: true }),
    stepStart(1, 2), record('acp-claude', 'run-a', 1, 'per-prompt', acpTokens(1200, 330, 900, 100), time),
    settled(1, 2, { time, usage: { inputTokens: 999_999, outputTokens: 999_999 } }),
    turnStart(2), stepStart(2, 3), record('acp-claude', 'run-a', 2, 'per-prompt', acpTokens(10, 5, 0, 0), time),
    record('acp-claude', 'run-a', 2, 'per-prompt', acpTokens(10, 5, 0, 0), time), settled(2, 3, { time }),
  ]
}
// Claude Code's figures, as the ledger keeps them (inputTokens excludes cache, as Anthropic's does).
export const CLAUDE = { input: 1210, cacheRead: 900, cacheWrite: 100, output: 335, turns: 2 }

// Codex (`acp-codex`): its numbers may be session totals (`unknown`), and its second turn has no record.
export function codexLog(time) {
  return [
    header('acp-codex', 'gpt-5'),
    turnStart(1), stepStart(1, 1), record('acp-codex', 'run-b', 1, 'unknown', acpTokens(50_000, 2_000, 40_000, 0), time), settled(1, 1, { time }),
    turnStart(2), stepStart(2, 2), settled(2, 2, { time }),
  ]
}
export const CODEX = { turns: 2 }

// The Usage host alone: Writer runs on Claude Code in `s-w`, Coder on Codex in `s-c`.
// `logs` is read live, so a test can grow a log between two hosts on one home.
export function usageHost(home, logs) {
  const state = {
    bots: { w: { id: 'w', name: 'Writer', instructions: '', createdAt: 1 }, c: { id: 'c', name: 'Coder', instructions: '', createdAt: 2 } },
    rooms: {}, agents: {}, tasks: {},
  }
  const disposers = []
  const warnings = []
  const seqd = () => { for (const log of Object.values(logs)) log.forEach((event, seq) => { event.seq = seq }) }
  const ctx = {
    effect: (dispose) => { disposers.push(dispose()) },
    on: () => () => {},
    sessionController: {
      list: async () => ({ items: [] }),
      projections: async ({ sessionId }) => {
        seqd()
        return logs[sessionId] ? { asOfSeq: logs[sessionId].length - 1, values: {} } : null
      },
      page: async ({ address, throughSeq, beforeSeq }) => {
        seqd()
        const log = logs[address.sessionId]
        if (log === undefined) throw new Error(`no log for ${address.sessionId}`)
        return { records: log.filter(event => event.seq <= throughSeq && (beforeSeq === undefined || event.seq < beforeSeq)).map(event => ({ event })), hasMore: false }
      },
    },
  }
  const rt = {
    ctx, home, state,
    load: async () => {},
    warn: (...args) => warnings.push(args),
    chatOf: id => `s-${id}`,
    sessionOfRoom: () => undefined,
    botOf: id => state.bots[id],
    roomOf: () => undefined,
    own: (map, id) => map?.[id],
    cachedCatalog: () => [],
  }
  installUsage(rt)
  return { rt, warnings, close: () => { for (const dispose of disposers) dispose?.() } }
}

// The view's rows summed per owner name and model key: [input, cacheRead, cacheWrite, output, calls, unreported].
export function byOwnerModel(view) {
  const sums = {}
  for (const row of view.rows) {
    const key = `${view.owners[row[1]].name}/${view.models[row[2]].key}`
    const sum = sums[key] ??= [0, 0, 0, 0, 0, 0]
    for (let at = 0; at < 6; at += 1) sum[at] += row[4 + at] ?? 0
  }
  return sums
}
