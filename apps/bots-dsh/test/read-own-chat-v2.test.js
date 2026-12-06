import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

function historyBench(t) {
  const home = mkdtempSync(join(tmpdir(), 'read-own-chat-v2-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['a'],
    bots: {
      a: {
        id: 'a',
        sessionId: 'part-2',
        name: 'Alpha',
        segments: [{ sessionId: 'part-1', endedAt: 1_700_000_000_000 }],
        createdAt: 1_699_000_000_000,
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const logs = new Map([
    ['part-1', [
      { seq: 0, time: 1_700_000_001_000, type: 'turn/start', data: {} },
      { seq: 1, time: 1_700_000_002_000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect deployment script and CJK token: 部署检查' }] } },
      { seq: 2, time: 1_700_000_003_000, type: 'tool/call', data: { callId: 'call-read-1', name: 'read_file', arguments: JSON.stringify({ file_path: '/repo/deploy/pipeline.sh' }) } },
      { seq: 3, time: 1_700_000_004_000, type: 'tool/result', data: { message: { toolCallId: 'call-read-1', isError: false, content: [{ type: 'text', text: 'line1: DEPLOY_ENV=staging\nline2: echo "ok"' }] } } },
      { seq: 4, time: 1_700_000_005_000, type: 'tool/call', data: { callId: 'call-err-2', name: 'bash', arguments: JSON.stringify({ command: 'npm run deploy-check' }) } },
      { seq: 5, time: 1_700_000_006_000, type: 'tool/result', data: { message: { toolCallId: 'call-err-2', isError: true, content: [{ type: 'text', text: 'Error: missing MIGRATION_TAG in pipeline.sh' }] } } },
      // read_own_chat must NEVER index into tool_calls/tool_outputs (anti-self-pollution).
      { seq: 6, time: 1_700_000_007_000, type: 'tool/call', data: { callId: 'call-self-pollute', name: 'read_own_chat', arguments: JSON.stringify({ query: 'pipeline.sh' }) } },
      { seq: 7, time: 1_700_000_008_000, type: 'tool/result', data: { message: { toolCallId: 'call-self-pollute', isError: false, content: [{ type: 'text', text: 'SELF_POLLUTION_MARKER' }] } } },
      { seq: 8, time: 1_700_000_009_000, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Deployment check finished with missing MIGRATION_TAG.' }] } } },
      { seq: 9, time: 1_700_000_010_000, type: 'turn/end', data: {} },
    ]],
    ['part-2', [
      { seq: 0, time: 1_700_000_020_000, type: 'turn/start', data: {} },
      { seq: 1, time: 1_700_000_021_000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Summarize earlier error' }] } },
      { seq: 2, time: 1_700_000_022_000, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Earlier message in part 2 before active turn' }] } } },
      { seq: 3, time: 1_700_000_023_000, type: 'turn/end', data: {} },
      { seq: 4, time: 1_700_000_030_000, type: 'turn/start', data: {} },
      { seq: 5, time: 1_700_000_031_000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'ACTIVE_TURN_SECRET_PHRASE should stay excluded' }] } },
    ]],
  ])

  const ctx = fakeContext({ services: { secretSources: {} } })
  ctx.sessionController = {
    page: async ({ address, throughSeq, beforeSeq, maxMessages }) => {
      const all = (logs.get(address.sessionId) ?? []).filter(ev => {
        if (throughSeq !== undefined && ev.seq > throughSeq) return false
        if (beforeSeq !== undefined && ev.seq >= beforeSeq) return false
        return true
      })
      const start = Math.max(0, all.length - maxMessages)
      const slice = all.slice(start)
      return { records: slice.map(event => ({ event })), hasMore: start > 0, cursor: all.at(-1)?.seq }
    },
    resolveAgent: async id => {
      const evs = logs.get(id) ?? []
      return { agent: { id, session: { id, seq: evs.length, deriveMessages: () => [] } } }
    },
  }
  const rt = createRuntime(ctx, { home, memory: false, browser: false, updateCheck: false, github: false, diagnosticsFile: false })
  t.after(async () => {
    await rt.closeChatIndex?.()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { rt }
}

test('read_own_chat supports overview, browse with pagination, search (CJK + anti-self-pollution), tool search and recall', async (t) => {
  const { rt } = historyBench(t)
  await rt.load()

  const overview = await rt.overviewOwnChat('a', { askingId: 'part-2' })
  assert.equal(overview.parts.length, 2)
  assert.equal(overview.parts[0].messages, 2)
  assert.equal(overview.parts[0].tools, 2)
  assert.equal(overview.parts[0].errors, 1)
  assert.equal(overview.parts[1].messages, 2)

  const readOwnChat = rt.teamTools.find(def => def.name === 'read_own_chat')
  const toolOverview = await readOwnChat.execute({ view: 'overview' }, { agent: { id: 'part-2' } })
  assert.match(toolOverview, /part 1/)
  assert.match(toolOverview, /part 2/)
  assert.doesNotMatch(toolOverview, /ACTIVE_TURN_SECRET_PHRASE/)

  const browsePage1 = await rt.browseOwnChat('a', { askingId: 'part-2', partNumber: 1, limit: 1 })
  assert.equal(browsePage1.totalParts, 2)
  assert.equal(browsePage1.lines.length, 1)
  assert.equal(browsePage1.hasEarlier, true)
  const browsePage2 = await rt.browseOwnChat('a', { askingId: 'part-2', partNumber: 1, beforeSeq: browsePage1.firstSeq, limit: 1 })
  assert.equal(browsePage2.lines.length, 1)
  assert.notDeepEqual(browsePage1.lines, browsePage2.lines)
  assert.equal(browsePage1.lines.some(line => line.includes('ACTIVE_TURN_SECRET_PHRASE')), false)

  const searchCjk = await rt.searchOwnChat('a', '部署检查', { askingId: 'part-2' })
  assert.equal(searchCjk.lines.some(line => line.includes('部署检查')), true)

  // Current active turn must not leak into search.
  const activeSearch = await rt.searchOwnChat('a', 'ACTIVE_TURN_SECRET_PHRASE', { askingId: 'part-2' })
  assert.equal(activeSearch.lines.length, 0)

  // Tool search supports tool filter, file filter, only_errors, and excludes read_own_chat calls.
  const errTools = await rt.searchToolsOwnChat('a', { askingId: 'part-2', tool: 'bash', onlyErrors: true })
  assert.equal(errTools.lines.length, 1)
  assert.match(errTools.lines[0], /call-err-2/)
  assert.match(errTools.lines[0], /MIGRATION_TAG/)

  const byFile = await rt.searchToolsOwnChat('a', { askingId: 'part-2', file: 'pipeline.sh' })
  assert.equal(byFile.lines.length >= 1, true)
  assert.equal(byFile.lines.some(line => line.includes('SELF_POLLUTION_MARKER')), false)
  assert.equal(byFile.lines.some(line => line.includes('call-self-pollute')), false)

  // Recall by callId works for real tool calls, while tool search excludes read_own_chat self-pollution.
  const recalled = await rt.recallToolOutput('a', 'call-read-1', { askingId: 'part-2' })
  assert.match(recalled.text, /DEPLOY_ENV=staging/)

  const selfPolluteSearch = await rt.searchToolsOwnChat('a', { askingId: 'part-2', query: 'SELF_POLLUTION_MARKER' })
  assert.equal(selfPolluteSearch.lines.length, 0)
})
