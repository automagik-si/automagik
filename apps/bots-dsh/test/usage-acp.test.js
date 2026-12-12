// Settings › Usage counts the turns an ACP agent runs (#2229): an ACP turn is one attempt, its
// tokens come only from acp-dsh's per-prompt records (one row per prompt), and an agent whose
// numbers are not per prompt counts its turns with its tokens not reported, never zero and never
// summed.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HANDOFF_ACK } from '../src/host/constants.js'
import { ACP_PROVENANCE, foldCalls } from '../src/host/usage.js'
import { ACP_PART_PROVENANCE } from '../src/shared/usage-stats.js'
import { summarize, RANGES, tokensUnreported } from '../src/client/usage-data.js'
import { CLAUDE, CODEX, HOUR, acpTokens, byOwnerModel, claudeLog, codexLog, header, record, settled, stepStart, turnStart, usageHost } from './support/acp-usage.js'

const fields = row => [row.key, row.provider, row.model, row.input, row.cacheRead, row.cacheWrite, row.output]

test('an ACP turn is one row, whatever its steps, with its tokens only from the prompt record', () => {
  const { rows } = foldCalls(claudeLog(0))
  assert.deepEqual(rows.map(fields), [
    ['1:acp', 'acp-claude', 'sonnet', 1200, 900, 100, 330],
    // The record read twice counts once.
    ['2:acp', 'acp-claude', 'sonnet', 10, 0, 0, 5],
  ])
  assert.ok(rows.every(row => row.provenance === ACP_PROVENANCE && row.totalTokens !== null))
  assert.deepEqual(rows.map(row => [row.step, row.outcome]), [[1, 'message'], [3, 'message']])
})

test('an agent whose numbers are not per prompt, or that sent none, counts its turns with tokens not reported', () => {
  const { rows } = foldCalls(codexLog(0))
  assert.deepEqual(rows.map(fields), [
    ['1:acp', 'acp-codex', 'gpt-5', null, null, null, null],
    ['2:acp', 'acp-codex', 'gpt-5', null, null, null, null],
  ])
  assert.ok(rows.every(row => row.totalTokens === null && row.provenance === ACP_PROVENANCE))
})

test('whole per-prompt records of one turn each keep their tokens, on one attempt', () => {
  const { rows } = foldCalls([
    header('acp-claude', 'sonnet'), stepStart(1, 1),
    record('acp-claude', 'r', 1, 'per-prompt', acpTokens(10, 20, 30, 40)),
    record('acp-claude', 'r', 2, 'per-prompt', acpTokens(3, 4, 0, 0)),
    settled(1, 1),
  ])
  // The turn's row holds its latest prompt; the other is a part row: tokens, no attempt.
  assert.deepEqual(rows.map(row => [...fields(row), row.provenance === ACP_PROVENANCE, row.totalTokens]), [
    ['1:acp', 'acp-claude', 'sonnet', 3, 0, 0, 4, true, 7],
    ['1:acp:p1', 'acp-claude', 'sonnet', 10, 30, 40, 20, false, 100],
  ])
})

test('a per-prompt record without a cache count, or whose total is not its counts\' sum, leaves its turn not reported', () => {
  const { rows } = foldCalls([
    header('acp-claude', 'sonnet'),
    // A whole prompt beside one without its cache counts: their sum would read 37, not 107.
    turnStart(1), stepStart(1, 1), record('acp-claude', 'r', 1, 'per-prompt', acpTokens(10, 20, 30, 40)),
    record('acp-claude', 'r', 2, 'per-prompt', { inputTokens: 3, outputTokens: 4, totalTokens: 7 }), settled(1, 1),
    // A total that leaves its cache reads out (1,200 + 330), where the counts add up to 2,430.
    turnStart(2), stepStart(2, 2),
    record('acp-claude', 'r', 3, 'per-prompt', { totalTokens: 1530, inputTokens: 1200, outputTokens: 330, cachedReadTokens: 900, cachedWriteTokens: 0 }), settled(2, 2),
    // Four counts and no declared total: their sum is the total.
    turnStart(3), stepStart(3, 3),
    record('acp-claude', 'r', 4, 'per-prompt', { inputTokens: 5, outputTokens: 6, cachedReadTokens: 7, cachedWriteTokens: 8 }), settled(3, 3),
  ])
  // The whole prompt of turn 1 keeps its tokens; the turn's attempt has no tokens of its own.
  assert.deepEqual(rows.map(fields), [
    ['1:acp', 'acp-claude', 'sonnet', null, null, null, null],
    ['1:acp:p1', 'acp-claude', 'sonnet', 10, 30, 40, 20],
    ['2:acp', 'acp-claude', 'sonnet', null, null, null, null],
    ['3:acp', 'acp-claude', 'sonnet', 5, 7, 8, 6],
  ])
  assert.deepEqual(rows.map(row => row.totalTokens), [null, 100, null, 26])
})

test('a per-prompt record without its input or output count leaves its turn not reported, never a smaller total', () => {
  const { rows } = foldCalls([
    header('acp-claude', 'sonnet'),
    turnStart(1), stepStart(1, 1), record('acp-claude', 'r', 1, 'per-prompt', { totalTokens: 30, inputTokens: 20 }), settled(1, 1),
    turnStart(2), stepStart(2, 2), record('acp-claude', 'r', 2, 'per-prompt', { totalTokens: 30, outputTokens: 10 }), settled(2, 2),
    // A complete prompt and a partial one in one turn: the turn's count would be part of it.
    turnStart(3), stepStart(3, 3), record('acp-claude', 'r', 3, 'per-prompt', acpTokens(10, 20, 0, 0)),
    record('acp-claude', 'r', 4, 'per-prompt', { totalTokens: 9 }), settled(3, 3),
  ])
  assert.deepEqual(rows.map(fields), [
    ['1:acp', 'acp-claude', 'sonnet', null, null, null, null],
    ['2:acp', 'acp-claude', 'sonnet', null, null, null, null],
    ['3:acp', 'acp-claude', 'sonnet', null, null, null, null],
    // The complete prompt keeps its own tokens; the partial one's are never a smaller total.
    ['3:acp:p1', 'acp-claude', 'sonnet', 10, 0, 0, 20],
  ])
  assert.deepEqual(rows.map(row => row.totalTokens), [null, null, null, 30])
})

test('a prompt whose counts leave the safe integer range is not whole; prompts are never summed in the fold', () => {
  const big = 2 ** 52
  const { rows } = foldCalls([
    header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1),
    record('acp-claude', 'r', 1, 'per-prompt', acpTokens(big, 0, 0, 0)),
    record('acp-claude', 'r', 2, 'per-prompt', acpTokens(0, big, 0, 0)),
    settled(1, 1),
    turnStart(2), stepStart(2, 2),
    record('acp-claude', 'r', 3, 'per-prompt', acpTokens(big, big, 0, 0)),
    settled(2, 2),
  ])
  assert.deepEqual(rows.map(row => [...fields(row), row.totalTokens]), [
    ['1:acp', 'acp-claude', 'sonnet', 0, 0, 0, big, big],
    ['1:acp:p1', 'acp-claude', 'sonnet', big, 0, 0, 0, big],
    // Its total (2^53) is not a safe count: no field of it is kept.
    ['2:acp', 'acp-claude', 'sonnet', null, null, null, null, null],
  ])
})

test('a fold resumed inside an ACP turn never changes the state it resumed from', () => {
  const log = claudeLog(0)
  // Cut before turn 1's record: the second fold adds that record to the resumed turn.
  const cut = log.findIndex(event => event.type === 'plugin:acp-dsh/usage')
  const from = JSON.parse(JSON.stringify(foldCalls(log.slice(0, cut)).state))
  const before = JSON.stringify(from)
  const { rows } = foldCalls(log.slice(cut), from)
  assert.deepEqual(rows.map(fields)[0], ['1:acp', 'acp-claude', 'sonnet', 1200, 900, 100, 330])
  assert.equal(JSON.stringify(from), before)
})

test('a fold that stops between a record and its step goes on with the same turn, and a record read again is not added twice', () => {
  const log = claudeLog(0)
  const cut = log.findIndex(event => event.type === 'plugin:acp-dsh/usage') + 1
  const first = foldCalls(log.slice(0, cut))
  assert.deepEqual(first.rows.map(fields), [['1:acp', 'acp-claude', 'sonnet', 1200, 900, 100, 330]])
  // The state is the ledger's mark: it goes through JSON.
  const from = JSON.parse(JSON.stringify(first.state))
  const second = foldCalls([log[cut - 1], ...log.slice(cut)], from)
  assert.deepEqual(second.rows.map(fields), [
    ['1:acp', 'acp-claude', 'sonnet', 1200, 900, 100, 330],
    ['2:acp', 'acp-claude', 'sonnet', 10, 0, 0, 5],
  ])
})

test('a fork does not count the ACP turn it inherited, and DSH\'s own turns beside it stay per attempt', () => {
  const { rows, reset } = foldCalls([
    header('acp-claude', 'sonnet'), stepStart(1, 1), record('acp-claude', 'r', 1, 'per-prompt', acpTokens(100, 100, 0, 0)), settled(1, 1),
    { type: 'session/end-seed', data: { inherited: true } },
    // The inherited prompt's record, met again after the cut, is not this fork's.
    stepStart(2, 2), record('acp-claude', 'r', 1, 'per-prompt', acpTokens(100, 100, 0, 0)), record('acp-claude', 'r', 2, 'per-prompt', acpTokens(1, 1, 0, 0)), settled(2, 2),
    header('deepseek', 'v4-flash'), turnStart(3), stepStart(3, 3), settled(3, 3, { usage: { inputTokens: 7, outputTokens: 7, cacheReadTokens: 0 } }),
  ])
  assert.equal(reset, true)
  assert.deepEqual(rows.map(fields), [
    ['2:acp', 'acp-claude', 'sonnet', 1, 0, 0, 1],
    ['3:3:0', 'deepseek', 'v4-flash', 7, 0, null, 7],
  ])
})

test('a fork cut inside an ACP turn counts only the prompts after the cut', () => {
  const { rows } = foldCalls([
    header('acp-claude', 'sonnet'), stepStart(4, 1), record('acp-claude', 'r', 1, 'per-prompt', acpTokens(100, 100, 0, 0)),
    { type: 'session/end-seed', data: { inherited: true } },
    stepStart(4, 2), record('acp-claude', 'f', 1, 'per-prompt', acpTokens(2, 3, 0, 0)), settled(4, 2),
  ])
  assert.deepEqual(rows.map(fields), [['4:acp', 'acp-claude', 'sonnet', 2, 0, 0, 3]])
})

function homeFor(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-acp-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  return home
}

function expectView(view) {
  const sums = byOwnerModel(view)
  assert.deepEqual(sums, {
    // [input, cacheRead, cacheWrite, output, calls, unreported]
    'Writer/acp-claude/sonnet': [CLAUDE.input, CLAUDE.cacheRead, CLAUDE.cacheWrite, CLAUDE.output, CLAUDE.turns, 0],
    'Coder/acp-codex/gpt-5': [0, 0, 0, 0, CODEX.turns, CODEX.turns],
  })
}

test('the usage view and the Bot stats count Claude Code\'s tokens and Codex\'s turns, once, across restarts', async (t) => {
  const home = homeFor(t)
  const time = Date.now() - HOUR
  const claude = claudeLog(time)
  // The first host reads Writer's log up to turn 1's record, before its step settles.
  const cut = claude.findIndex(event => event.type === 'plugin:acp-dsh/usage') + 1
  const logs = { 's-w': claude.slice(0, cut), 's-c': codexLog(time) }
  const first = usageHost(home, logs)
  const early = byOwnerModel(await first.rt.usageView({ timeZone: 'UTC' }))
  assert.deepEqual(early['Writer/acp-claude/sonnet'], [1200, 900, 100, 330, 1, 0])
  first.close()

  logs['s-w'] = claude
  const second = usageHost(home, logs)
  const view = await second.rt.usageView({ timeZone: 'UTC' })
  expectView(view)
  const writer = await second.rt.usageStats('w')
  assert.equal(writer.scopes.bot.allIn.attempts, CLAUDE.turns)
  assert.equal(writer.scopes.bot.allIn.input, CLAUDE.input)
  assert.equal(writer.scopes.bot.allIn.output, CLAUDE.output)
  const coder = await second.rt.usageStats('c')
  assert.equal(coder.scopes.bot.allIn.attempts, CODEX.turns)
  assert.equal(coder.scopes.bot.allIn.input, null, 'Codex\'s tokens are unknown, not zero')
  second.close()

  // A third host with nothing new to read changes nothing.
  const third = usageHost(home, logs)
  expectView(await third.rt.usageView({ timeZone: 'UTC' }))
  assert.deepEqual([...first.warnings, ...second.warnings, ...third.warnings], [])
  third.close()

  // The page's sums: Claude Code in the totals with its tokens; Codex's turns as attempts, its tokens not reported.
  const week = summarize(view, RANGES.find(range => range.id === '7d'))
  assert.equal(week.total.total, CLAUDE.input + CLAUDE.cacheRead + CLAUDE.cacheWrite + CLAUDE.output)
  assert.equal(week.total.calls, CLAUDE.turns + CODEX.turns)
  assert.equal(week.total.unreported, CODEX.turns)
  const model = key => week.models.get(view.models.findIndex(entry => entry.key === key))
  assert.equal(tokensUnreported(model('acp-claude/sonnet')), false)
  assert.equal(tokensUnreported(model('acp-codex/gpt-5')), true)
  assert.equal(model('acp-codex/gpt-5').calls, CODEX.turns)
})

test('the in-memory ledger counts ACP turns as the file does, and still leaves out DSH\'s calls with no count', async (t) => {
  for (const memory of [false, true]) {
    const home = homeFor(t)
    if (memory) {
      // A ledger from a newer version is never opened: the host keeps usage in memory.
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(join(home, 'usage.sqlite'))
      db.exec('PRAGMA user_version = 999')
      db.close()
    }
    const time = Date.now() - HOUR
    // Writer goes back to DSH's own model for a turn whose step settled with no usage.
    const writer = [...claudeLog(time), header('deepseek', 'v4-flash'), turnStart(3), stepStart(3, 4), settled(3, 4, { time })]
    const host = usageHost(home, { 's-w': writer, 's-c': codexLog(time) })
    const view = await host.rt.usageView({ timeZone: 'UTC' })
    host.close()
    expectView(view)
    assert.equal(host.warnings.length, memory ? 1 : 0, 'only the newer ledger warns')
  }
})

// A turn whose model was changed while it ran: Sonnet's prompt, then Opus's, in one turn.
const modelChange = time => [
  header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1),
  record('acp-claude', 'm', 1, 'per-prompt', acpTokens(3, 4, 0, 0), time), settled(1, 1, { time }),
  stepStart(1, 2), header('acp-claude', 'opus'),
  record('acp-claude', 'm', 2, 'per-prompt', acpTokens(5, 6, 0, 0), time), settled(1, 2, { time }),
]

test('a turn whose model changed while it ran gives each model its tokens, and counts one attempt', async (t) => {
  const { rows, state } = foldCalls(modelChange(0))
  assert.deepEqual(rows.map(row => [...fields(row), row.provenance === ACP_PROVENANCE]), [
    ['1:acp', 'acp-claude', 'opus', 5, 0, 0, 6, true],
    ['1:acp:p1', 'acp-claude', 'sonnet', 3, 0, 0, 4, false],
  ])
  // A later prompt of the turn that is not whole leaves the attempt's own tokens unreported, and
  // the whole prompts keep theirs (each on its part row): known tokens are never lost.
  const later = foldCalls([stepStart(1, 3), record('acp-codex', 'm', 3, 'unknown', acpTokens(1, 1, 0, 0)), settled(1, 3)], JSON.parse(JSON.stringify(state)))
  assert.deepEqual(later.rows.map(fields), [
    ['1:acp', 'acp-codex', 'opus', null, null, null, null],
    ['1:acp:p1', 'acp-claude', 'sonnet', 3, 0, 0, 4],
    ['1:acp:p2', 'acp-claude', 'opus', 5, 0, 0, 6],
  ])

  const home = homeFor(t)
  const host = usageHost(home, { 's-w': modelChange(Date.now() - HOUR) })
  const view = await host.rt.usageView({ timeZone: 'UTC' })
  const sums = byOwnerModel(view)
  assert.deepEqual(sums['Writer/acp-claude/opus'], [5, 0, 0, 6, 1, 0])
  assert.deepEqual(sums['Writer/acp-claude/sonnet'], [3, 0, 0, 4, 0, 0])
  const stats = (await host.rt.usageStats('w')).scopes
  assert.deepEqual([stats.bot.allIn.attempts, stats.bot.allIn.input, stats.bot.allIn.output], [1, 8, 10])
  // The last request is the step that sent the latest prompt, with that prompt's tokens alone;
  // the last turn holds both prompts.
  assert.deepEqual([stats.lastRequest.allIn.input, stats.lastRequest.allIn.output], [5, 6])
  assert.deepEqual([stats.lastTurn.allIn.input, stats.lastTurn.allIn.output], [8, 10])
  host.close()
})

test('a prompt counts under the model acp-dsh sent it on, across a mirrored tool and a scan that ends before its settlement', () => {
  // A Sonnet prompt yields a mirrored tool; the Session's model is changed to Opus meanwhile, so
  // the continuation's request names Opus, but the prompt (and its one record) is Sonnet's.
  const mirrored = foldCalls([
    header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1), settled(1, 1, { tool: true }),
    stepStart(1, 2), header('acp-claude', 'opus'),
    { ...record('acp-claude', 'm', 1, 'per-prompt', acpTokens(10, 7, 0, 0)), data: { ...record('acp-claude', 'm', 1, 'per-prompt', acpTokens(10, 7, 0, 0)).data, model: 'sonnet' } },
    settled(1, 2),
  ])
  assert.deepEqual(mirrored.rows.map(fields), [['1:acp', 'acp-claude', 'sonnet', 10, 0, 0, 7]])

  // A scan ends between Opus's record and its settlement: the new prompt is Opus's already.
  const named = (ordinal, model, tokens) => {
    const event = record('acp-claude', 'm', ordinal, 'per-prompt', tokens)
    return { ...event, data: { ...event.data, model } }
  }
  const first = foldCalls([header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1), named(1, 'sonnet', acpTokens(3, 4, 0, 0)), settled(1, 1)])
  const cut = foldCalls([stepStart(1, 2), header('acp-claude', 'opus'), named(2, 'opus', acpTokens(5, 6, 0, 0))], JSON.parse(JSON.stringify(first.state)))
  assert.deepEqual(cut.rows.map(fields), [
    ['1:acp', 'acp-claude', 'opus', 5, 0, 0, 6],
    ['1:acp:p1', 'acp-claude', 'sonnet', 3, 0, 0, 4],
  ])
  // A switch to another ACP provider whose step settles with no record keeps each prompt's tokens
  // under the provider and model it ran on.
  const switched = foldCalls([
    header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1), named(1, 'sonnet', acpTokens(3, 4, 0, 0)), settled(1, 1),
    stepStart(1, 2), header('acp-codex', 'gpt-5'), { ...settled(1, 2), type: 'assistant/attempt' },
  ])
  // Step 2's failed attempt on Codex is no sign a prompt reached it: Claude Code's prompt keeps
  // the turn, its tokens and its model.
  assert.deepEqual(switched.rows.map(fields), [['1:acp', 'acp-claude', 'sonnet', 3, 0, 0, 4]])
  // A record from an acp-dsh that did not name its model counts under the model of the step that
  // sent its prompt, not under a mirror continuation's.
  const toolStep = (turn, step) => {
    const event = settled(turn, step)
    return { ...event, data: { ...event.data, message: { role: 'assistant', content: [{ type: 'tool-call', id: `c${step}`, name: 'acp_tool', arguments: '{}' }] } } }
  }
  const unnamed = foldCalls([
    header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1), toolStep(1, 1),
    stepStart(1, 2), header('acp-claude', 'opus'), record('acp-claude', 'm', 1, 'per-prompt', acpTokens(10, 3, 0, 0)), settled(1, 2),
    // The next prompt is sent by the next step, on Opus.
    stepStart(1, 3), record('acp-claude', 'm', 2, 'per-prompt', acpTokens(20, 3, 0, 0)), settled(1, 3),
  ])
  assert.deepEqual(unnamed.rows.map(fields), [
    ['1:acp', 'acp-claude', 'opus', 20, 0, 0, 3],
    ['1:acp:p1', 'acp-claude', 'sonnet', 10, 0, 0, 3],
  ])
  // A prompt that ended (a step with no mirrored tool call) with no record of its own ends the
  // prompt still: an older record after it is the next step's prompt, on that step's model.
  const silent = foldCalls([
    header('acp-claude', 'small'), turnStart(1), stepStart(1, 1), record('acp-claude', 'm', 1, 'per-prompt'), settled(1, 1),
    stepStart(1, 2), header('acp-claude', 'large'), record('acp-claude', 'm', 2, 'per-prompt', acpTokens(10, 7, 0, 0)), settled(1, 2),
  ])
  assert.deepEqual(silent.rows.map(fields), [
    ['1:acp', 'acp-claude', 'large', 10, 0, 0, 7],
    // The silent prompt (acp-dsh's record with no counts) stays: on its own model, without counts.
    ['1:acp:p1', 'acp-claude', 'small', null, null, null, null],
  ])
  // A step whose prompt never reached its agent (it stopped, or failed, first) leaves no record:
  // it adds no prompt, and the turn's prompts keep the attempt, their models and their tokens.
  const unsent = foldCalls([
    header('acp-claude', 'large'), turnStart(1), stepStart(1, 1), record('acp-claude', 'u', 1, 'per-prompt', acpTokens(10, 7, 0, 0)), settled(1, 1),
    stepStart(1, 2), header('acp-codex', 'small'), settled(1, 2),
  ])
  assert.deepEqual(unsent.rows.map(fields), [['1:acp', 'acp-claude', 'large', 10, 0, 0, 7]])
  // A fork's cut ends the parent's prompt, even in a child whose log has no turn/start after it.
  const forked = foldCalls([
    header('acp-claude', 'small'), turnStart(1), stepStart(1, 1), toolStep(1, 1),
    { type: 'session/end-seed', data: { inherited: true } },
    stepStart(2, 2), header('acp-claude', 'large'), record('acp-claude', 'f', 1, 'per-prompt', acpTokens(4, 5, 0, 0)), settled(2, 2),
  ])
  assert.deepEqual(forked.rows.map(fields), [['2:acp', 'acp-claude', 'large', 4, 0, 0, 5]])
  // A later step settling on another model with no record of its own (its prompt never reached
  // the agent) relabels nothing and adds no prompt.
  const later = foldCalls([stepStart(1, 3), header('acp-claude', 'haiku'), settled(1, 3)], JSON.parse(JSON.stringify(cut.state)))
  assert.deepEqual(later.rows.map(fields), [
    ['1:acp', 'acp-claude', 'opus', 5, 0, 0, 6],
    ['1:acp:p1', 'acp-claude', 'sonnet', 3, 0, 0, 4],
  ])
  // With acp-dsh's record with no counts, the same step is a prompt of its own, on its model.
  const silentLater = foldCalls([stepStart(1, 3), header('acp-claude', 'haiku'), record('acp-claude', 'r', 3, 'per-prompt'), settled(1, 3)], JSON.parse(JSON.stringify(cut.state)))
  assert.deepEqual(silentLater.rows.map(fields), [
    ['1:acp', 'acp-claude', 'haiku', null, null, null, null],
    ['1:acp:p1', 'acp-claude', 'sonnet', 3, 0, 0, 4],
    ['1:acp:p2', 'acp-claude', 'opus', 5, 0, 0, 6],
  ])
  // A failed attempt, a retry in the same step that yields a mirrored tool, then the continuation
  // on another model: an older record there is the retry's prompt, on the step's model.
  const retried = foldCalls([
    header('acp-claude', 'small'), turnStart(1), stepStart(1, 1), { ...settled(1, 1), type: 'assistant/attempt' },
    { type: 'llm/retry-started', data: { turn: 1, step: 1 } }, settled(1, 1, { tool: true }),
    stepStart(1, 2), header('acp-claude', 'large'), record('acp-claude', 'q', 1, 'per-prompt', acpTokens(10, 7, 0, 0)), settled(1, 2),
  ])
  // The failed attempt is no sign a prompt reached the agent: it adds no prompt of its own.
  assert.deepEqual(retried.rows.map(fields), [['1:acp', 'acp-claude', 'small', 10, 0, 0, 7]])
  // A step DSH ran itself, then an ACP step whose agent reported nothing: the ACP prompt is the
  // ACP agent's, never the DSH model's.
  const native = foldCalls([
    header('deepseek', 'v4'), turnStart(1), stepStart(1, 1), settled(1, 1, { usage: { inputTokens: 10, outputTokens: 4 } }),
    stepStart(1, 2), header('acp-codex', 'gpt-5'), settled(1, 2),
  ])
  assert.deepEqual(native.rows.map(row => fields(row).slice(0, 3)), [['1:1:0', 'deepseek', 'v4'], ['1:acp', 'acp-codex', 'gpt-5']])
  assert.equal(native.rows[1].input, null)
  // A later step on another agent that failed before any prompt reached it (a refused sign-in)
  // takes nothing from the prompts the turn sent.
  const refused = foldCalls([
    header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1), named(1, 'sonnet', acpTokens(10, 7, 0, 0)), settled(1, 1),
    stepStart(1, 2), header('acp-codex', 'default'), { ...settled(1, 2), type: 'assistant/attempt' },
  ])
  assert.deepEqual(refused.rows.map(fields), [['1:acp', 'acp-claude', 'sonnet', 10, 0, 0, 7]])
  // A step with no request header, whose settlement names its agent and model: its prompt is
  // named by them, never by an empty name.
  const unheaded = settled(1, 1)
  unheaded.data.message.source = { provider: 'acp-claude', model: 'sonnet' }
  const bare = foldCalls([turnStart(1), stepStart(1, 1), unheaded])
  assert.deepEqual(bare.rows.map(fields), [['1:acp', 'acp-claude', 'sonnet', null, null, null, null]])
})

test('each prompt counts at the time its record came, so a range keeps the tokens reported in it', async (t) => {
  const now = Date.now()
  const start = now - 26 * HOUR
  // A prompt sent before the last 24 hours whose record came within them.
  const home = homeFor(t)
  const host = usageHost(home, { 's-w': [
    header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1), settled(1, 1, { time: start, tool: true }),
    stepStart(1, 2), record('acp-claude', 'm', 1, 'per-prompt', acpTokens(10, 9, 0, 0), now - HOUR), settled(1, 2, { time: now - HOUR }),
  ] })
  const view = await host.rt.usageView({ timeZone: 'UTC' })
  const day = summarize(view, RANGES.find(range => range.id === '24h'))
  assert.equal(day.total.total, 19, JSON.stringify(day.total))
  assert.equal(day.total.calls, 1)
  host.close()
})

test('a prompt read again in its turn counts once, however many prompts came between', () => {
  const prompts = Array.from({ length: 70 }, (_, index) => record('acp-claude', 'r', index + 1, 'per-prompt', acpTokens(1, 0, 0, 0)))
  const { rows } = foldCalls([header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1), ...prompts, prompts[0], settled(1, 1)])
  assert.equal(rows.length, 70)
  assert.equal(rows.reduce((total, row) => total + row.input, 0), 70)
})

test('the memory ledger counts a part row\'s tokens and never its attempt, in the view and in Bot stats', async (t) => {
  const home = homeFor(t)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, 'usage.sqlite'))
  db.exec('PRAGMA user_version = 999')
  db.close()
  const host = usageHost(home, { 's-w': modelChange(Date.now() - HOUR) })
  const view = await host.rt.usageView({ timeZone: 'UTC' })
  const sums = byOwnerModel(view)
  assert.deepEqual(sums['Writer/acp-claude/opus'], [5, 0, 0, 6, 1, 0])
  assert.deepEqual(sums['Writer/acp-claude/sonnet'], [3, 0, 0, 4, 0, 0])
  const stats = await host.rt.usageStats('w')
  assert.deepEqual([stats.scopes.bot.allIn.attempts, stats.scopes.bot.allIn.input, stats.scopes.bot.allIn.output, stats.scopes.bot.allIn.retries], [1, 8, 10, 0])
  assert.equal(stats.scopes.lastTurn.allIn.attempts, 1)
  host.close()
})

test('a seal another host raced is refused: the Session stays unresolved, and the next host counts every turn', async (t) => {
  const home = homeFor(t)
  const time = Date.now() - HOUR
  const full = claudeLog(time)
  const log = full.slice(0, 7) // turn 1 alone
  const logs = { 's-w': log }
  const first = usageHost(home, logs)
  await first.rt.usageView({ timeZone: 'UTC' })
  first.close()

  // The Session ended long ago, so the next scan seals it at the cursor it already holds. While
  // that scan reads the cursor, another host on the file counts turn 2 and moves the mark.
  log.push(...full.slice(7))
  const { DatabaseSync } = await import('node:sqlite')
  const sealing = usageHost(home, logs)
  sealing.rt.state.bots.w.segments = [{ sessionId: 's-w', endedAt: 0 }]
  const projections = sealing.rt.ctx.sessionController.projections
  let raced = false
  sealing.rt.ctx.sessionController.projections = async (address, signal) => {
    if (address.sessionId !== 's-w' || raced) return projections(address, signal)
    raced = true
    const db = new DatabaseSync(join(home, 'usage.sqlite'))
    db.prepare("UPDATE marks SET through = ?, fold = ? WHERE session = 's-w'").run(full.length - 1, JSON.stringify({ provider: 'acp-claude', model: 'sonnet' }))
    db.close()
    return { asOfSeq: 6, values: {} } // the cursor this host already holds
  }
  const stats = await sealing.rt.usageStats('w')
  assert.equal(raced, true)
  assert.ok(stats.coverage.unresolvedSessionIds.includes('s-w'), JSON.stringify(stats.coverage))
  sealing.close()

  const next = usageHost(home, logs)
  const view = await next.rt.usageView({ timeZone: 'UTC' })
  assert.deepEqual(byOwnerModel(view)['Writer/acp-claude/sonnet'], [CLAUDE.input, CLAUDE.cacheRead, CLAUDE.cacheWrite, CLAUDE.output, CLAUDE.turns, 0])
  next.close()
})

test('a scan whose mark another host moved while it read writes nothing, and the next scan starts over', async (t) => {
  const home = homeFor(t)
  const time = Date.now() - HOUR
  const full = claudeLog(time)
  const log = full.slice(0, 7) // turn 1 alone
  const logs = { 's-w': log }
  const first = usageHost(home, logs)
  await first.rt.usageView({ timeZone: 'UTC' })
  first.close()

  // Turn 2 arrives. While the next host reads it, a v4 host on the same file reads it too and
  // commits first: one row per ACP step, and its own mark at the log's end.
  log.push(...full.slice(7))
  const { DatabaseSync } = await import('node:sqlite')
  const racing = usageHost(home, logs)
  const page = racing.rt.ctx.sessionController.page
  racing.rt.ctx.sessionController.page = async (...args) => {
    const db = new DatabaseSync(join(home, 'usage.sqlite'))
    const key = 's-w#2:3:0'
    db.prepare('INSERT OR REPLACE INTO calls VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0)').run(key, 's-w', time, 'acp-claude', 'sonnet', 'turn')
    db.prepare("INSERT OR REPLACE INTO usage_details (key, session_id, request_id, turn_id, attempt_id, turn, step, retry_ordinal, provenance) VALUES (?, ?, ?, ?, ?, 2, 3, 0, 'unknown')").run(key, 's-w', `r${key}`, 't2', `a${key}`)
    db.prepare("UPDATE marks SET through = ?, fold = ? WHERE session = 's-w'").run(full.length - 1, JSON.stringify({ provider: 'acp-claude', model: 'sonnet' }))
    db.close()
    return page(...args)
  }
  await racing.rt.usageView({ timeZone: 'UTC' })
  racing.close()
  const db = new DatabaseSync(join(home, 'usage.sqlite'))
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM calls WHERE key = 's-w#2:acp'").get().n, 0, 'the scan whose mark moved wrote no row')
  assert.equal(JSON.parse(db.prepare("SELECT fold FROM marks WHERE session = 's-w'").get().fold).ledger, undefined, 'nor its mark')
  db.close()

  const next = usageHost(home, logs)
  const view = await next.rt.usageView({ timeZone: 'UTC' })
  assert.deepEqual(byOwnerModel(view)['Writer/acp-claude/sonnet'], [CLAUDE.input, CLAUDE.cacheRead, CLAUDE.cacheWrite, CLAUDE.output, CLAUDE.turns, 0])
  assert.equal((await next.rt.usageStats('w')).scopes.bot.byKind.chat.attempts, CLAUDE.turns, 'no step row is left')
  next.close()
})

test('a mark an older host still open on the file moved is not trusted: the log is read again from its start', async (t) => {
  const home = homeFor(t)
  const time = Date.now() - HOUR
  const full = claudeLog(time)
  const log = full.slice(0, 7) // turn 1 alone
  const logs = { 's-w': log }
  const first = usageHost(home, logs)
  await first.rt.usageView({ timeZone: 'UTC' })
  first.close()

  // The log grows, and a v4 host that opened the file before the upgrade reads turn 2 first:
  // it keeps one row per ACP step and moves the mark to the log's end, with a fold of its own.
  log.push(...full.slice(7))
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, 'usage.sqlite'))
  const key = 's-w#2:3:0'
  db.prepare('INSERT INTO calls VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0)').run(key, 's-w', time, 'acp-claude', 'sonnet', 'turn')
  db.prepare("INSERT INTO usage_details (key, session_id, request_id, turn_id, attempt_id, turn, step, retry_ordinal, provenance) VALUES (?, ?, ?, ?, ?, 2, 3, 0, 'unknown')").run(key, 's-w', `r${key}`, 't2', `a${key}`)
  db.prepare("UPDATE marks SET through = ?, fold = ? WHERE session = 's-w'").run(full.length - 1, JSON.stringify({ provider: 'acp-claude', model: 'sonnet' }))
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 6)
  db.close()

  const second = usageHost(home, logs)
  const view = await second.rt.usageView({ timeZone: 'UTC' })
  assert.deepEqual(byOwnerModel(view)['Writer/acp-claude/sonnet'], [CLAUDE.input, CLAUDE.cacheRead, CLAUDE.cacheWrite, CLAUDE.output, CLAUDE.turns, 0])
  assert.equal((await second.rt.usageStats('w')).scopes.bot.byKind.chat.attempts, CLAUDE.turns, 'the old host\'s step row is gone')
  second.close()
})

test('a v4 ledger\'s per-step ACP rows are replaced when its logs are read again; live rows stay', async (t) => {
  const home = homeFor(t)
  const time = Date.now() - HOUR
  const logs = { 's-w': claudeLog(time), 's-c': codexLog(time) }
  const first = usageHost(home, logs)
  await first.rt.usageView({ timeZone: 'UTC' })
  first.close()

  // What the fold before #2229 left: one row per ACP step, with no tokens and no ACP provenance.
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, 'usage.sqlite'))
  db.exec(`DELETE FROM usage_details WHERE provenance = '${ACP_PROVENANCE}'; DELETE FROM calls WHERE key NOT IN (SELECT key FROM usage_details)`)
  const putCall = db.prepare('INSERT INTO calls VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0)')
  const putDetail = db.prepare("INSERT INTO usage_details (key, session_id, request_id, turn_id, attempt_id, turn, step, retry_ordinal, provenance) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'unknown')")
  for (const [session, provider, model, steps] of [['s-w', 'acp-claude', 'sonnet', [[1, 1], [1, 2], [2, 3]]], ['s-c', 'acp-codex', 'gpt-5', [[1, 1], [2, 2]]]]) {
    for (const [turn, step] of steps) {
      const key = `${session}#${turn}:${step}:0`
      putCall.run(key, session, time, provider, model, 'turn', 0)
      putDetail.run(key, session, `r${key}`, `t${session}${turn}`, `a${key}`, turn, step)
    }
  }
  // A metered call outside every log, which no log can rebuild.
  db.prepare('INSERT INTO calls VALUES (?, ?, ?, ?, ?, ?, 1, 40, 0, 0, 4)').run('live:keep', 's-w', time, 'deepseek', 'v4-flash', 'compaction')
  db.exec('PRAGMA user_version = 4')
  db.close()

  const second = usageHost(home, logs)
  const view = await second.rt.usageView({ timeZone: 'UTC' })
  const sums = byOwnerModel(view)
  assert.deepEqual(sums['Writer/acp-claude/sonnet'], [CLAUDE.input, CLAUDE.cacheRead, CLAUDE.cacheWrite, CLAUDE.output, CLAUDE.turns, 0])
  assert.deepEqual(sums['Coder/acp-codex/gpt-5'], [0, 0, 0, 0, CODEX.turns, CODEX.turns])
  assert.deepEqual(sums['Writer/deepseek/v4-flash'], [40, 0, 0, 4, 1, 0])
  assert.equal((await second.rt.usageStats('w')).scopes.bot.byKind.chat.attempts, CLAUDE.turns, 'no step row is left to count again')
  second.close()
})

test('both ledgers give the same view of a turn with an unreported prompt, a measured zero and a counted prompt', async (t) => {
  const time = Date.now() - HOUR
  const log = [
    header('acp-codex', 'gpt-5'), turnStart(1), stepStart(1, 1),
    record('acp-codex', 'z', 1, 'unknown', acpTokens(9000, 1, 0, 0), time), settled(1, 1, { time }),
    stepStart(1, 2), header('acp-claude', 'sonnet'),
    record('acp-claude', 'a', 1, 'per-prompt', acpTokens(0, 0, 0, 0), time), settled(1, 2, { time }),
    stepStart(1, 3), record('acp-claude', 'a', 2, 'per-prompt', acpTokens(6, 7, 0, 0), time), settled(1, 3, { time }),
  ]
  const views = []
  for (const memory of [false, true]) {
    const home = homeFor(t)
    if (memory) {
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(join(home, 'usage.sqlite'))
      db.exec('PRAGMA user_version = 999')
      db.close()
    }
    const host = usageHost(home, { 's-w': log })
    views.push((await host.rt.usageView({ timeZone: 'UTC' })).rows)
    host.close()
  }
  assert.deepEqual(views[1], views[0])
  // [input, cacheRead, cacheWrite, output, calls, unreported, parts] of each model.
  const byModel = Object.fromEntries(views[0].map(row => [row[2], row.slice(4, 11)]))
  assert.equal(Object.keys(byModel).length, 2)
  assert.deepEqual(Object.values(byModel).sort((a, b) => a[4] - b[4]), [
    [0, 0, 0, 0, 0, 1, 1], // Codex's unreported prompt: no attempt, listed by its part
    [6, 0, 0, 7, 1, 0, 1], // Claude Code: the attempt (13 tokens) and the measured zero
  ])
})

test('a record that settles after its turn ended counts in the turn that sent its prompt, never as another attempt', () => {
  const late = (turn, model, tokens) => ({ ...record('acp-claude', 'l', 1, 'per-prompt', tokens), data: { ...record('acp-claude', 'l', 1, 'per-prompt', tokens).data, turn, model } })
  // A Stop on turn 1 (asked for a stand-in), a native turn 2, and turn 1's result only then.
  const first = [header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1), settled(1, 1, { interrupted: true })]
  const second = [header('deepseek', 'v4'), turnStart(2), stepStart(2, 1), settled(2, 1, { usage: { inputTokens: 3, outputTokens: 2 } }), late(1, 'large', acpTokens(10, 7, 0, 0))]
  const whole = foldCalls([...first, ...second])
  const byKey = rows => Object.fromEntries(rows.map(row => [row.key, fields(row).slice(1)]))
  assert.deepEqual(byKey(whole.rows), {
    '1:acp': ['acp-claude', 'large', 10, 0, 0, 7],
    '2:1:0': ['deepseek', 'v4', 3, null, null, 2],
  })
  // The same across two scans: the second writes turn 1's row again, with its tokens.
  const cut = foldCalls(first)
  const rest = foldCalls(second, JSON.parse(JSON.stringify(cut.state)))
  assert.deepEqual(byKey(rest.rows), byKey(whole.rows))
  // An ACP turn 2 whose own prompt was only cancelled keeps its own attempt and model.
  const acpSecond = foldCalls([...first, header('acp-claude', 'small'), turnStart(2), stepStart(2, 1), settled(2, 1, { interrupted: true }), late(1, 'large', acpTokens(10, 7, 0, 0))])
  assert.deepEqual(byKey(acpSecond.rows), {
    '1:acp': ['acp-claude', 'large', 10, 0, 0, 7],
    '2:acp': ['acp-claude', 'small', null, null, null, null],
  })
  // Read again (a replay), the late record is the same prompt.
  const replayed = foldCalls([...first, ...second, late(1, 'large', acpTokens(10, 7, 0, 0))])
  assert.deepEqual(byKey(replayed.rows), byKey(whole.rows))
})

test('a late record reaches its turn across a scan cut after a later ACP turn, and one too far back is a part of its own turn', () => {
  const late = (turn, tokens) => ({ ...record('acp-claude', 'l', 1, 'per-prompt', tokens), data: { ...record('acp-claude', 'l', 1, 'per-prompt', tokens).data, turn, model: 'large' } })
  const byKey = rows => Object.fromEntries(rows.map(row => [row.key, [...fields(row).slice(1), row.provenance]]))
  const first = [header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1), settled(1, 1, { interrupted: true })]
  const second = [header('acp-claude', 'small'), turnStart(2), stepStart(2, 1), settled(2, 1, { interrupted: true })]
  const cut = foldCalls([...first, ...second])
  const rest = foldCalls([late(1, acpTokens(10, 7, 0, 0))], JSON.parse(JSON.stringify(cut.state)))
  assert.deepEqual(byKey(rest.rows), { '1:acp': ['acp-claude', 'large', 10, 0, 0, 7, ACP_PROVENANCE] })
  // Nine ACP turns later (and across a scan), turn 1 is still kept: its record fills turn 1's own
  // attempt, with no extra call, and no later turn's row changes.
  const turns = count => {
    const events = [...first]
    for (let turn = 2; turn <= count; turn += 1) events.push(turnStart(turn), stepStart(turn, 1), settled(turn, 1, { interrupted: true }))
    return events
  }
  const nine = foldCalls(turns(10))
  const nineLate = foldCalls([late(1, acpTokens(10, 7, 0, 0))], JSON.parse(JSON.stringify(nine.state)))
  assert.deepEqual(byKey(nineLate.rows), { '1:acp': ['acp-claude', 'large', 10, 0, 0, 7, ACP_PROVENANCE] })
  assert.equal(nineLate.rows[0].sourceSeq, nine.rows.find(row => row.key === '1:acp').sourceSeq, 'the turn keeps its request position')
  // Beyond the kept turns, the record is a part row of turn 1 (its tokens, no attempt, no request
  // position), never a row of the current turn.
  const far = foldCalls([...turns(67), late(1, acpTokens(10, 7, 0, 0))])
  const lateRows = far.rows.filter(row => row.key.startsWith('1:acp:'))
  assert.deepEqual(lateRows.map(row => [row.key, row.turn, row.model, row.provenance, row.input, row.sourceSeq]), [['1:acp:l#1', 1, 'large', ACP_PART_PROVENANCE, 10, null]])
  assert.equal(far.rows.find(row => row.key === '67:acp').input, null)
})

test('Bot Advanced Stats\' last request is the step that sent the latest prompt, in both ledgers, also for a late record', async (t) => {
  const time = Date.now() - HOUR
  const second = (data) => {
    const event = record('acp-claude', 'm', 2, 'per-prompt', acpTokens(12, 9, 0, 0), time)
    return { ...event, data: { ...event.data, ...data } }
  }
  // Step 2's prompt is stopped after its answer and settles once turn 2 started: its record names
  // turn 1, and (from acp-dsh) step 2; an older record names no step.
  const lateSecond = data => [
    header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1),
    record('acp-claude', 'm', 1, 'per-prompt', acpTokens(10, 7, 0, 0), time), settled(1, 1, { time }),
    stepStart(1, 2), settled(1, 2, { time, interrupted: true }), turnStart(2), second(data),
  ]
  // A native step between an ACP prompt and an ACP step stopped before it was answered is the last
  // request: the ACP row stays at the step that sent its prompt.
  const nativeBetween = [
    header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1),
    record('acp-claude', 'm', 1, 'per-prompt', acpTokens(10, 7, 0, 0), time), settled(1, 1, { time }),
    header('deepseek', 'v4'), stepStart(1, 2), settled(1, 2, { time, usage: { inputTokens: 3, outputTokens: 2 } }),
    header('acp-claude', 'sonnet'), stepStart(1, 3), settled(1, 3, { time, interrupted: true }),
  ]
  // A record that names its step is that step's request, at that step's place, whatever came
  // between: a mirrored tool then a native step (the record comes in the same turn, or after it),
  // or a retry; a step its turn never sent is not taken from the record.
  const first = { ...record('acp-claude', 'm', 1, 'per-prompt', acpTokens(10, 7, 0, 0), time) }
  const firstNamed = { ...first, data: { ...first.data, turn: 1, step: 1 } }
  const native = tool => [header('deepseek', 'v4'), stepStart(1, 2), settled(1, 2, { time, usage: { inputTokens: 4, outputTokens: 1 }, tool })]
  const stoppedAcp = [header('acp-claude', 'sonnet'), stepStart(1, 3), settled(1, 3, { time, interrupted: true })]
  const mirrored = [header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1), settled(1, 1, { time, tool: true })]
  // A message the person adds after a mirrored tool makes the next step send a prompt of its own
  // (the fold takes that step for the mirror's continuation): its record names it.
  const named = (ordinal, tokens, step, model) => {
    const event = record('acp-claude', 'm', ordinal, 'per-prompt', tokens, time)
    return { ...event, data: { ...event.data, turn: 1, step, model } }
  }
  const steered = [
    header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1), settled(1, 1, { time, tool: true }),
    stepStart(1, 2), named(1, acpTokens(3, 2, 0, 0), 1, 'sonnet'), settled(1, 2, { time, tool: true }),
    header('deepseek', 'v4'), stepStart(1, 3), settled(1, 3, { time, usage: { inputTokens: 4, outputTokens: 1 } }),
  ]
  const steeredLate = [...steered, header('acp-claude', 'sonnet'), stepStart(1, 4), settled(1, 4, { time, interrupted: true }), turnStart(2)]
  // A prompt that mirrors a tool at every step for more steps than the fold keeps, then a native
  // step, then its record (naming step 1): it still comes before the native step.
  const longMirror = mirrors => {
    const events = [header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1), settled(1, 1, { time, tool: true })]
    for (let step = 2; step <= mirrors + 1; step += 1) events.push(stepStart(1, step), settled(1, step, { time, tool: true }))
    const native = mirrors + 2
    events.push(header('deepseek', 'v4'), stepStart(1, native), settled(1, native, { time, usage: { inputTokens: 4, outputTokens: 1 } }))
    return events
  }
  const longLate = mirrors => [...longMirror(mirrors), header('acp-claude', 'sonnet'), stepStart(1, mirrors + 3), settled(1, mirrors + 3, { time, interrupted: true }), turnStart(2)]
  const logs = {
    'long mirror (63), then its record': [...longMirror(63), firstNamed],
    'long mirror (64), then its record': [...longMirror(64), firstNamed],
    'long mirror (90), then its record': [...longMirror(90), firstNamed],
    'long mirror (90), stopped ACP, then its record in the next turn': [...longLate(90), firstNamed],
    'steered, then its record': [...steered, named(2, acpTokens(10, 7, 0, 0), 2, 'large')],
    'steered, stopped ACP, then its record in the next turn': [...steeredLate, named(2, acpTokens(10, 7, 0, 0), 2, 'large')],
    'model changed': modelChange(time), 'late, step named': lateSecond({ turn: 1, step: 2 }), 'late, no step': lateSecond({ turn: 1 }),
    'late, step never sent': lateSecond({ turn: 1, step: 99 }), 'native between': nativeBetween,
    'mirror, native, then its record': [...mirrored, ...native(false), firstNamed],
    'mirror, native, stopped ACP, then its record in the next turn': [...mirrored, ...native(true), ...stoppedAcp, turnStart(2), firstNamed],
    'retry, native, stopped ACP': [
      header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1), { ...settled(1, 1, { time }), type: 'assistant/attempt' },
      { type: 'llm/retry-started', data: { turn: 1, step: 1 } }, firstNamed, settled(1, 1, { time }), ...native(false), ...stoppedAcp,
    ],
  }
  const expected = {
    'long mirror (63), then its record': [[4, 1], [14, 8]], 'long mirror (64), then its record': [[4, 1], [14, 8]],
    'long mirror (90), then its record': [[4, 1], [14, 8]], 'long mirror (90), stopped ACP, then its record in the next turn': [[4, 1], [14, 8]],
    'steered, then its record': [[4, 1], [17, 10]], 'steered, stopped ACP, then its record in the next turn': [[4, 1], [17, 10]],
    'model changed': [[5, 6], [8, 10]], 'late, step named': [[12, 9], [22, 16]], 'late, no step': [[12, 9], [22, 16]],
    'late, step never sent': [[12, 9], [22, 16]], 'native between': [[3, 2], [13, 9]],
    'mirror, native, then its record': [[4, 1], [14, 8]], 'mirror, native, stopped ACP, then its record in the next turn': [[4, 1], [14, 8]],
    'retry, native, stopped ACP': [[4, 1], [14, 8]],
  }
  const wrong = []
  for (const memory of [false, true]) {
    for (const [name, log] of Object.entries(logs)) {
      const home = homeFor(t)
      if (memory) {
        const { DatabaseSync } = await import('node:sqlite')
        const db = new DatabaseSync(join(home, 'usage.sqlite'))
        db.exec('PRAGMA user_version = 999')
        db.close()
      }
      const host = usageHost(home, { 's-w': log.map(event => ({ ...event })) })
      await host.rt.usageView({ timeZone: 'UTC' })
      const stats = (await host.rt.usageStats('w')).scopes
      const pair = scope => [scope.allIn.input, scope.allIn.output]
      const got = [pair(stats.lastRequest), pair(stats.lastTurn)]
      if (JSON.stringify(got) !== JSON.stringify(expected[name])) wrong.push(`${name}, ${memory ? 'memory' : 'SQLite'}: ${JSON.stringify(got)}`)
      host.close()
    }
  }
  assert.deepEqual(wrong, [])
})

const userMessage = (source, text) => ({ type: 'user/message', data: { role: 'user', source, content: [{ type: 'text', text }] } })
const bareHandoff = userMessage({ kind: 'bot', role: 'handoff', handoff: true }, 'Handoff package')

test('an ACP handoff turn Omni answers itself with HANDOFF_ACK adds no attempt or call', async (t) => {
  const time = Date.now() - HOUR
  const ack = (turn, step) => {
    const event = settled(turn, step, { time })
    event.data.message.content = [{ type: 'text', text: HANDOFF_ACK }]
    event.data.message.source = { provider: 'acp-claude', model: 'sonnet' }
    return event
  }
  const log = [
    turnStart(1), stepStart(1, 1),
    bareHandoff, userMessage({ kind: 'runtime-context' }, 'Runtime context'),
    header('acp-claude', 'sonnet'), ack(1, 1),
    turnStart(2), stepStart(2, 2),
    record('acp-claude', 'run-h', 1, 'per-prompt', acpTokens(120, 45, 30, 10), time),
    ack(2, 2),
  ].map((event, seq) => ({ ...event, seq }))

  const cut = log.findIndex(event => event.type === 'assistant/message')
  const from = JSON.parse(JSON.stringify(foldCalls(log.slice(0, cut)).state))
  const local = foldCalls([log[cut]], from)
  assert.deepEqual(local.rows, [])
  assert.deepEqual(local.state.prompt, { open: true })

  const { rows } = foldCalls(log.slice(cut + 1), local.state)
  assert.deepEqual(rows.map(fields), [['2:acp', 'acp-claude', 'sonnet', 120, 30, 10, 45]])
  assert.equal(rows[0].provenance, ACP_PROVENANCE)
  assert.equal(rows[0].totalTokens, 205)
  assert.equal(rows[0].outcome, 'message')
  const send = log.find(event => event.type === 'step/start' && event.data.turn === 2)
  assert.deepEqual([rows[0].step, rows[0].sourceSeq], [send.data.step, send.seq])

  const home = homeFor(t)
  const host = usageHost(home, { 's-w': log.map(event => ({ ...event })) })
  try {
    const view = await host.rt.usageView({ timeZone: 'UTC' })
    assert.deepEqual(byOwnerModel(view), { 'Writer/acp-claude/sonnet': [120, 30, 10, 45, 1, 0] })
    const stats = (await host.rt.usageStats('w')).scopes
    assert.deepEqual(
      [stats.bot.allIn.attempts, stats.bot.allIn.input, stats.bot.allIn.cacheRead, stats.bot.allIn.cacheWrite, stats.bot.allIn.output],
      [1, 120, 30, 10, 45],
    )
  } finally {
    host.close()
  }
})

test('a real ACP echo of HANDOFF_ACK counts before and after a late record', () => {
  const ordinary = userMessage({ kind: 'user' }, HANDOFF_ACK)
  const late = record('acp-claude', 'run-late', 1, 'per-prompt', acpTokens(3, 4, 0, 0))
  Object.assign(late.data, { turn: 1, step: 1 })
  const cases = [
    { openers: [ordinary, bareHandoff], tool: false },
    { openers: [bareHandoff], tool: true },
  ]

  for (const { openers, tool } of cases) {
    const echo = settled(1, 1, { tool })
    echo.data.message.content.unshift({ type: 'text', text: HANDOFF_ACK })
    const first = foldCalls([header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1), ...openers, echo])
    assert.deepEqual(first.rows.map(fields), [['1:acp', 'acp-claude', 'sonnet', null, null, null, null]])
    assert.deepEqual([first.rows[0].provenance, first.rows[0].outcome], [ACP_PROVENANCE, 'message'])

    const rest = foldCalls([turnStart(2), late], first.state)
    assert.deepEqual(rest.rows.map(fields), [['1:acp', 'acp-claude', 'sonnet', 3, 0, 0, 4]])
    assert.deepEqual([rest.rows[0].provenance, rest.rows[0].outcome], [ACP_PROVENANCE, 'message'])
  }
})
