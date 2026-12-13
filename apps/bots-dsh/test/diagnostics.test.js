import { Session } from '@deepseek-ai/dsh-session-store'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createSession } from './session-fixture.mjs'
import { cleanText, install as installDiagnostics, reportMarkdown } from '../src/host/diagnostics.js'
import { BLOCKING_CODES, failureLine, install as installTurns, installAhead, turnFailure } from '../src/host/turns.js'
import { errorCode } from '../src/host/channel.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { TURN_FAILURE_RECORD } from '../src/shared/turn-failure.js'

test('cleanText hides keys, tokens and the home folder', () => {
  const home = '/home/user'
  const text = 'key sk-abcdef123456 and Bearer abc.def.ghi.jkl at http://h:1/?token=XYZ123&x=1 in /home/user/.dsh/bot, "api_key": "zzzzzzzzz", saved VALUE1234'
  const out = cleanText(text, { home, redact: value => value.replaceAll('VALUE1234', '[secret:DEMO]') })
  assert.equal(out, 'key sk-[hidden] and Bearer [hidden] at http://h:1/?token=[hidden]&x=1 in ~/.dsh/bot, "api_key": "[hidden]", saved [secret:DEMO]')
  assert.equal(cleanText('C:\\Users\\Shared\\x and C:/Users/Shared/y', { home: 'C:\\Users\\Shared' }), '~\\x and ~/y')
  assert.ok(cleanText('x'.repeat(5000)).length < 2100)
})

test('cleanText hides standalone credentials it was never given', () => {
  // Synthetic shapes only, built from parts so no string looks like a real key.
  const made = (...parts) => parts.join('')
  const out = cleanText([
    made('ghp_', 'A1'.repeat(12)),
    made('github_pat_', 'B2'.repeat(12)),
    made('AKIA', '0'.repeat(16)),
    made('xoxb-', '1234', '-', 'abcd'.repeat(3)),
    made('AIza', 'C3'.repeat(12)),
    made('eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxIn0', '.', 'dGVzdC1zaWduYXR1cmUtcGFydA'),
  ].join(' '), { home: '' })
  assert.equal(out, '[hidden] [hidden] [hidden] [hidden] [hidden] [hidden]')
})

// `stop()` runs the cleanups, as the plugin's stop does.
function host(home, extra = {}) {
  const warnings = []
  const cleanups = []
  const effect = (execute) => {
    const cleanup = execute()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  }
  const rt = {
    ctx: { logger: { warn: (...args) => warnings.push(args) }, effect },
    home,
    config: {},
    state: { bots: { a: { id: 'a', name: 'Omni', model: 'deepseek/deepseek-chat' } }, mainBotIds: ['a'], rooms: {} },
    readOnly: () => undefined,
    ...extra,
  }
  installDiagnostics(rt)
  rt.stop = () => Promise.all(cleanups.map(cleanup => cleanup()))
  return rt
}

test('warnings are kept, cleaned, written to the log, and read back after a restart', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const error = Object.assign(new Error(`cannot open ${homedir()}/x with sk-abcdefghij`), { code: 'EACCES' })
  const quiet = t.mock.method(console, 'error', () => {})
  const rt = host(home)
  rt.warn('ds-bot: state write failed: %s', error)
  rt.noteFailure({ source: 'turn', text: 'Rate limited', code: 'RATE_LIMIT', status: 429, bot: 'Omni', where: 'own chat' })
  const [first, second] = await rt.diagnostics.entries()
  assert.equal(first.level, 'warn')
  assert.equal(first.code, 'EACCES')
  assert.equal(first.text, 'state write failed: cannot open ~/x with sk-[hidden]')
  assert.match(first.stack, /^at TestContext/)
  assert.equal(second.code, 'RATE_LIMIT')

  const report = await rt.diagnostics.report({ client: { surface: 'Web', language: 'zh-CN', userAgent: 'Test/1' }, clientErrors: [{ time: 1, text: 'state: HTTP 502' }] })
  assert.match(report.markdown, /\| Omni \| \d+\.\d+\.\d+ \|/)
  assert.match(report.markdown, /\| Surface \| Web \|/)
  assert.match(report.markdown, /\| Models \| deepseek\/deepseek-chat \|/)
  assert.match(report.markdown, /WARN host \[EACCES\] state write failed/)
  assert.match(report.markdown, /ERROR turn \(Omni · own chat\) \[RATE_LIMIT 429\] Rate limited/)
  assert.match(report.markdown, /ERROR browser state: HTTP 502/)
  assert.doesNotMatch(report.markdown, /sk-abc|\/home\//)
  assert.equal(report.entries[0].code, 'RATE_LIMIT', 'newest first')

  // Written as JSON lines; a new host reads them back.
  await rt.stop()
  assert.equal(readFileSync(join(home, 'logs', 'diagnostics.jsonl'), 'utf8').trim().split('\n').length, 2)
  const again = host(home)
  assert.deepEqual((await again.diagnostics.entries()).map(entry => entry.code), ['EACCES', 'RATE_LIMIT'])
  assert.match(await again.diagnostics.logText(), /\n {4}at TestContext/)
  await again.diagnostics.clear()
  assert.deepEqual(await again.diagnostics.entries(), [])
  assert.deepEqual(await host(home).diagnostics.entries(), [])
  quiet.mock.restore()
})

test('a note keeps real frames only, never a message line shaped like one', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const marker = ['frame', 'canary', String(Date.now() % 100_000)].join('-')
  // A message cannot reach the note's text, but its newline can reach the stack this
  // note is handed; a line that only starts with `at` must not be kept as a frame.
  const stack = `Error: boom\n    at ${marker}\n    at probe (file:///probe.mjs:1:2)\n    at async probe (native)`
  const rt = host(home)
  rt.noteFailure({ source: 'api', text: 'probe: Error', stack })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.stack, 'at probe (file:///probe.mjs:1:2)\nat async probe (native)')
  assert.ok(!JSON.stringify(entry).includes(marker), JSON.stringify(entry))
})

test('warnings send only cleaned text to the logger and stderr', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const values = ['synthetic-api-key-123456', 'synthetic-bearer-token-12345', 'synthetic-query-token-12345']
  const error = new Error(`api_key=${values[0]} Bearer ${values[1]} https://example.invalid/?token=${values[2]}`)
  error.stack = `${error.name}: ${error.message}\n    at fake (https://example.invalid/?token=${values[2]}:1:1)`
  const warnings = []
  const stderr = []
  const quiet = t.mock.method(console, 'error', (...args) => stderr.push(args.join(' ')))
  const rt = host(home, { config: { diagnosticsFile: false } })
  rt.ctx.logger.warn = (...args) => warnings.push(args)
  rt.warn('omni-ui: warning: %s', error)
  quiet.mock.restore()

  assert.equal(warnings[0][0], '%s')
  assert.match(warnings[0][1], /\[hidden\]/)
  assert.match(stderr[0], /\[hidden\]/)
  assert.match(stderr[0], /at fake/)
  for (const value of values) {
    assert.equal(warnings.flat().join('\n').includes(value), false)
    assert.equal(stderr.join('\n').includes(value), false)
  }
})

test('diagnostics append fallback redacts an error message', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const value = 'synthetic-api-key-append-123456'
  const stderr = []
  const quiet = t.mock.method(console, 'error', (...args) => stderr.push(args.join(' ')))
  const rt = host(home)
  const originalAppend = fsp.appendFile
  fsp.appendFile = async (path, ...args) => {
    if (path === join(home, 'logs', 'diagnostics.jsonl')) throw new Error(`synthetic append failure api_key=${value}`)
    return originalAppend(path, ...args)
  }
  syncBuiltinESMExports()
  try {
    rt.noteFailure({ text: 'synthetic entry' })
    await rt.diagnostics.clear()
  } finally {
    fsp.appendFile = originalAppend
    syncBuiltinESMExports()
    quiet.mock.restore()
  }
  assert.equal(stderr.join('\n').includes(value), false)
  assert.match(stderr.join('\n'), /api_key=\[hidden\]/)
})

// #226: a test removed `home` right after the stop while a warning was still being
// written there, and the removal failed with ENOTEMPTY.
test('a stop waits for the log writes queued before it, and nothing is written after it', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const log = join(home, 'logs', 'diagnostics.jsonl')
  const originalAppend = fsp.appendFile
  let reached
  const appending = new Promise((resolve) => { reached = resolve })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  fsp.appendFile = async (...args) => {
    reached()
    await gate
    return originalAppend(...args)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.appendFile = originalAppend
    syncBuiltinESMExports()
  })
  const rt = host(home)
  rt.warn('omni-ui: before the stop')
  await appending
  let stopped = false
  const stopping = rt.stop().then(() => { stopped = true })
  await Promise.resolve()
  assert.equal(stopped, false, 'the stop waits for the write in progress')
  release()
  await stopping
  assert.match(readFileSync(log, 'utf8'), /before the stop/)

  rt.warn('omni-ui: after the stop')
  await rt.diagnostics.clear()
  // A write queued after the stop would be part of what a second stop waits for.
  await rt.stop()
  const lines = readFileSync(log, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1, 'neither the warning nor the clear reached the file')
  assert.match(lines[0], /before the stop/)
  assert.equal((await rt.diagnostics.entries()).length, 0, 'the clear still empties the list in memory')
})

test('the report header names the host log location', () => {
  const text = reportMarkdown({ facts: { botVersion: '0.1.0', logPath: '~/logs/diagnostics.jsonl' } })
  assert.match(text, /\| Log \| ~\/logs\/diagnostics\.jsonl \|/)
})

test('reportMarkdown says when nothing went wrong', () => {
  const text = reportMarkdown({ facts: { botVersion: '0.1.0', os: 'linux' } })
  assert.match(text, /No host errors recorded\./)
  assert.doesNotMatch(text, /DSH \|/)
})

test('errorCode tells refusals from Omni faults', () => {
  assert.equal(errorCode(new Error('Unknown Bot')), 'bot/refused')
  assert.equal(errorCode(new TypeError('x is undefined')), 'bot/internal')
  assert.equal(errorCode(Object.assign(new Error('no'), { code: 'ENOENT' })), 'bot/internal')
  assert.equal(errorCode(Object.assign(new Error('no'), { code: 'ERR_SQLITE_ERROR' })), 'bot/internal')
  assert.equal(errorCode(Object.assign(new Error('no'), { code: 'ERR_INVALID_ARG_TYPE' })), 'bot/internal')
  assert.equal(errorCode(Object.assign(new Error('no'), { code: 'bot/read-only' })), 'bot/read-only')
})

test('turnFailure drops AUTH messages and keeps the facts', () => {
  assert.deepEqual(turnFailure({ code: 'AUTH', message: 'bad key sk-12***34', status: 401 }), { code: 'AUTH', message: '', status: 401 })
  assert.deepEqual(turnFailure({ code: 'RATE_LIMIT', message: ' slow down ', requestId: 'r1' }), { code: 'RATE_LIMIT', message: 'slow down', requestId: 'r1' })
  assert.deepEqual(turnFailure(undefined), { code: 'UNKNOWN', message: '' })
  assert.equal(failureLine({ code: 'SERVER', status: 503, message: 'busy' }), 'SERVER 503: busy')
})

function turnsHost() {
  let listener
  let requestError
  const delivered = []
  const noted = []
  const rt = {
    ctx: { on(name, fn, options) {
      if (name === 'session/event') listener = fn
      if (name === 'agent/request-error') {
        assert.deepEqual(options, { prepend: true })
        requestError = fn
      }
    } },
    state: { exchangeTurns: {}, questions: {} },
    bots: { a: { id: 'a', name: 'Omni' }, b: { id: 'b', name: 'Writer' } },
    isBotSession: () => true,
    roomOf: () => undefined,
    groupOwners: new Map(),
    chatOwners: new Map(),
    botOf: id => rt.bots[id],
    selfOf: id => id,
    save: async () => {},
    deliver: async (args) => { delivered.push(args) },
    noteFailure: entry => noted.push(entry),
    warn() {},
    switchJobs: () => [],
    userWrote() {},
  }
  installTurns(rt)
  installAhead(rt)
  let seq = 0
  const emit = (id, type, data, session) => {
    const event = session instanceof Session ? session.append(type, data) : { type, seq: ++seq, data }
    listener(session ?? { id }, event)
    return event
  }
  return { rt, emit, requestError, delivered, noted }
}

const failed = { kind: 'error', error: { code: 'SERVER', message: 'upstream busy', status: 503 } }

test('a failed reply to message_bot tells the sender instead of leaving it waiting', () => {
  const { emit, delivered, noted } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'hi' }], source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'a', exchangeId: 'x1' } })
  emit('b', 'turn/end', { turn: 1, reason: failed })
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].toId, 'a')
  assert.equal(delivered[0].role, 'reply')
  assert.equal(delivered[0].replyTo, 'x1')
  assert.match(delivered[0].text, /^Writer could not answer your message: its model call failed \(SERVER 503: upstream busy\)/)
  assert.deepEqual(noted.map(entry => [entry.source, entry.code, entry.bot, entry.where]), [['turn', 'SERVER', 'Writer', 'own chat']])
})

test('a failed group turn fails its waiter; a stopped one counts as no answer', () => {
  const { rt, emit } = turnsHost()
  rt.roomWaiters.set('r1', { resolve: () => assert.fail('resolved'), fail: failure => rt.roomWaiters.failed = failure })
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: [], source: { kind: SOURCE_KIND, role: 'room', exchangeId: 'r1' } })
  emit('b', 'turn/end', { turn: 1, reason: failed })
  assert.deepEqual(rt.roomWaiters.failed, { code: 'SERVER', message: 'upstream busy', status: 503 })

  let value
  rt.roomWaiters.set('r2', { resolve: reply => { value = reply }, fail: () => assert.fail('failed') })
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: [], source: { kind: SOURCE_KIND, role: 'room', exchangeId: 'r2' } })
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  assert.equal(value, null)
})

// The failures the repair card is for, as the client reads them from `bot.blocked`.
test('the failures that block a Bot are the ones only the user can fix', () => {
  assert.deepEqual([...BLOCKING_CODES], ['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID', 'LOCAL_AGENT_MISSING', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_QUOTA', 'LOCAL_AGENT_EXIT'])
})

test('a failure only the user can fix blocks its Bot with the facts, never the message, until a turn completes', () => {
  const { rt, emit } = turnsHost()
  const fail = (turn, error, session) => {
    emit('b', 'turn/start', { turn }, session)
    return emit('b', 'turn/end', { turn, reason: { kind: 'error', error } }, session)
  }
  rt.bots.b.appliedModel = 'deepseek-official/deepseek-v4-flash'
  const end = fail(1, { code: 'AUTH', message: 'bad key sk-12***34', status: 401, requestId: 'r1' })
  const { at, ...facts } = rt.bots.b.blocked
  assert.deepEqual(facts, { code: 'AUTH', status: 401, requestId: 'r1', provider: 'deepseek-official', sessionId: 'b', endSeq: end.seq })
  assert.equal(typeof at, 'number')
  // The route of the request that failed names the provider.
  const account = { id: 'b', requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-v4-flash' } }) }
  fail(2, { code: 'ACCOUNT_TOKEN_INVALID', message: '' }, account)
  assert.deepEqual(Object.keys(rt.bots.b.blocked), ['code', 'provider', 'at', 'sessionId', 'endSeq'])
  assert.equal(rt.bots.b.blocked.provider, 'deepseek-account')
  // A failure a retry can fix, or a stopped turn, leaves the block as it is.
  fail(3, { code: 'SERVER', message: 'busy', status: 503 })
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  assert.equal(rt.bots.b.blocked.code, 'ACCOUNT_TOKEN_INVALID')
  emit('b', 'turn/start', { turn: 5 })
  emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  assert.equal(rt.bots.b.blocked, undefined)
})

test('terminal failures record their own request provider across retries and model changes', async () => {
  const { rt, emit, requestError } = turnsHost()
  const session = createSession('b')
  const append = (type, data) => emit(session.id, type, data, session)
  const start = turn => {
    append('turn/start', { turn })
    append('step/start', { turn, step: 1 })
  }
  const end = (turn, reason) => {
    append('step/end', { turn, step: 1 })
    return append('turn/end', { turn, reason })
  }
  const auth = { kind: 'error', error: { code: 'AUTH', message: 'private provider text', status: 401, requestId: 'request-1' } }
  const agent = { id: session.id, session }
  const observe = (turn, provider, next) => requestError({ agent, turn, step: 1, provider, failure: auth.error }, next)
  const records = () => session.snapshotEvents().filter(event => event.type === TURN_FAILURE_RECORD)
  rt.bots.b.model = rt.bots.b.appliedModel = 'acp-claude/opus'

  append('turn/start', { turn: 1 })
  // The hook carries the request even if the observer missed step/start.
  session.append('step/start', { turn: 1, step: 1 })
  await observe(1, 'deepseek-official', () => undefined)
  const first = end(1, auth)
  assert.equal(rt.bots.b.blocked.provider, 'deepseek-official')
  assert.equal(rt.bots.b.blocked.endSeq, first.seq)
  assert.deepEqual(records(), [])
  await Promise.resolve()

  start(2)
  const retry = { kind: 'retry' }
  assert.strictEqual(await observe(2, 'deepseek-official', () => Promise.resolve(retry)), retry)
  end(2, { kind: 'completed' })
  assert.equal(rt.bots.b.blocked, undefined)

  start(3)
  // A stream can throw synchronously, before DSH logs an assistant attempt or calls the hook.
  append('request/header', { reason: 'initial', header: { config: { provider: 'router', model: 'flash' } } })
  const second = end(3, auth)
  assert.equal(rt.bots.b.blocked.provider, 'router')
  assert.equal(rt.bots.b.blocked.endSeq, second.seq)
  await Promise.resolve()

  start(4)
  // Preparing the retry can fail before it logs a route.
  await observe(4, 'deepseek-official', () => retry)
  end(4, auth)
  start(5)
  append('assistant/attempt', { turn: 5, step: 1, stream: [] })
  const third = end(5, { kind: 'error', error: { code: 'QUOTA', message: 'Out of balance', status: 402 } })
  await Promise.resolve()
  assert.deepEqual(records().map(({ seq, ignorable, data }) => ({ seq, ignorable, data })), [
    { seq: first.seq + 1, ignorable: true, data: { turn: 1, endSeq: first.seq, code: 'AUTH', provider: 'deepseek-official' } },
    { seq: second.seq + 1, ignorable: true, data: { turn: 3, endSeq: second.seq, code: 'AUTH', provider: 'router' } },
    { seq: third.seq + 1, ignorable: true, data: { turn: 5, endSeq: third.seq, code: 'QUOTA', provider: 'router' } },
  ])

  start(6)
  await observe(6, 'deepseek-official', () => undefined)
  end(6, auth)
  rt.readOnly = () => 'another owner'
  await Promise.resolve()
  assert.equal(records().length, 3)
})

test('a greeting a key, a sign-in or a balance stopped is held again; one that failed otherwise is not', () => {
  const { rt, emit } = turnsHost()
  const held = []
  rt.chatOwners.set('b', 'b')
  rt.holdKickoffAgain = id => held.push(id)
  rt.userAnswered = () => {}
  const greet = (turn, error) => {
    emit('b', 'turn/start', { turn })
    emit('b', 'user/message', { content: [{ type: 'text', text: '[Bot team setup]\nhi' }], source: { kind: SOURCE_KIND, role: 'kickoff', exchangeId: `k${turn}` } })
    emit('b', 'turn/end', { turn, reason: { kind: 'error', error } })
  }
  greet(1, { code: 'QUOTA', message: 'Insufficient Balance', status: 402 })
  greet(2, { code: 'SERVER', message: 'busy', status: 503 })
  assert.deepEqual(held, ['b'])
})

test('a completed turn the user opened, or a Retry, answers the message a greeting was held for', () => {
  const { rt, emit } = turnsHost()
  const answered = []
  rt.chatOwners.set('b', 'b')
  rt.userAnswered = id => answered.push(id)
  const run = (turn, source) => {
    emit('b', 'turn/start', { turn })
    emit('b', 'user/message', { content: [{ type: 'text', text: 'hi' }], source })
    emit('b', 'turn/end', { turn, reason: { kind: 'completed' } })
  }
  run(1, { kind: 'user' })
  run(2, { kind: SOURCE_KIND, role: 'request', senderSessionId: 'a', exchangeId: 'x1' })
  run(3, { kind: SOURCE_KIND, role: 'continue', exchangeId: 'c1' })
  assert.deepEqual(answered, ['b', 'b'])
})

test('a key lifts the key failures of the providers that read it, a sign-in the account ones, nothing a balance', () => {
  const { rt } = turnsHost()
  const blocked = {
    official: { code: 'AUTH', provider: 'deepseek-official' },
    stepfun: { code: 'MISSING_CREDENTIAL', provider: 'stepfun' },
    unknown: { code: 'INVALID_CREDENTIAL' },
    keyless: { code: 'AUTH', provider: 'ollama' },
    account: { code: 'ACCOUNT_TOKEN_INVALID', provider: 'deepseek-account' },
    lapsed: { code: 'ACCOUNT_SIGNED_OUT', provider: 'deepseek-account' },
    balance: { code: 'QUOTA', provider: 'deepseek-official' },
    accountBalance: { code: 'ACCOUNT_QUOTA', provider: 'deepseek-account' },
  }
  const reset = () => {
    rt.state.bots = Object.fromEntries(Object.entries(blocked).map(([id, facts]) => [id, { id, name: id, blocked: { ...facts, at: 1 } }]))
  }
  const released = []
  rt.releaseKickoff = async (bot) => { released.push(bot.id); return false }
  rt.keyRefs = () => new Map([['deepseek-official', 'DEEPSEEK_API_KEY'], ['stepfun', 'STEPFUN_API_KEY']])
  const still = () => Object.values(rt.state.bots).filter(bot => bot.blocked !== undefined).map(bot => bot.id)

  reset()
  rt.unblockBots({ ref: 'DEEPSEEK_API_KEY' })
  assert.deepEqual(released, ['official', 'unknown', 'keyless'])
  assert.deepEqual(still(), ['stepfun', 'account', 'lapsed', 'balance', 'accountBalance'])

  released.length = 0
  reset()
  rt.unblockBots({ signedIn: true })
  assert.deepEqual(released, ['account', 'lapsed'])

  // With no provider map to read, any key may be the fix.
  released.length = 0
  reset()
  rt.keyRefs = () => { throw new Error('no settings') }
  rt.unblockBots({ ref: 'DEEPSEEK_API_KEY' })
  assert.deepEqual(released, ['official', 'stepfun', 'unknown', 'keyless'])

  // A provider listed with its key again lifts only what its missing key blocked.
  released.length = 0
  reset()
  rt.unblockBots({ keyed: new Set(['stepfun', 'deepseek-official', 'ollama']) })
  assert.deepEqual(released, ['stepfun'])

  released.length = 0
  reset()
  rt.unblockBots()
  assert.deepEqual(released, [])
  assert.equal(still().length, Object.keys(blocked).length)
})

test('Retry adds no turn while a greeting is on its way or a turn runs in the Bot\'s chat', async () => {
  const { rt, emit, delivered } = turnsHost()
  rt.chatOf = id => id
  rt.releaseKickoff = async () => false
  let out = true
  rt.greetingOut = () => out
  await rt.resumeBot(rt.bots.b)
  out = false
  emit('b', 'turn/start', { turn: 1 })
  await rt.resumeBot(rt.bots.b)
  assert.equal(delivered.length, 0)
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await rt.resumeBot(rt.bots.b)
  assert.deepEqual(delivered.map(args => args.role), ['continue'])
})

// #637: the route a refused turn ran on is read from the Session's request header,
// not from the Bot's record — a group Session may carry another Bot's route.
test('a turn refused for not being a model endpoint refuses that route', () => {
  const { rt, emit } = turnsHost()
  const calls = []
  rt.routeRefused = async (ref, bot) => { calls.push([ref, bot?.id]) }
  const session = { id: 'b', requestHeader: () => ({ config: { provider: 'external', model: 'default' } }) }
  emit('b', 'turn/start', { turn: 1 }, session)
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'HOSTED_ENGINE_ROUTE', message: 'provider "external" is a hosted loop engine route, not a model endpoint' } } }, session)
  assert.deepEqual(calls, [['external/default', 'b']])
  // An ordinary failure takes no such path.
  emit('b', 'turn/start', { turn: 2 }, session)
  emit('b', 'turn/end', { turn: 2, reason: failed }, session)
  assert.equal(calls.length, 1)
})

test('issueUrl fills the issue form, keeps the versions when the errors are too long, and falls back to the clipboard', async () => {
  const { issueUrl } = await import('../src/client/diagnostics.js')
  const base = 'https://github.com/automagik-si/automagik/issues/new'
  const short = issueUrl(base, { what: 'Writer failed\nin the group', diagnostics: '| Omni | 0.1.0 |' })
  assert.equal(short.inline, true)
  const params = new URL(short.url).searchParams
  assert.equal(params.has('template'), false)
  assert.equal(params.get('title'), '[omni-ui] Writer failed')
  assert.equal(params.get('body'), 'Writer failed\nin the group\n\n| Omni | 0.1.0 |')
  const long = issueUrl(base, { diagnostics: '错误'.repeat(2000) })
  assert.equal(long.inline, false)
  assert.ok(long.url.length < 7000)
  assert.match(new URL(long.url).searchParams.get('body'), /clipboard/)
  assert.equal(new URL(long.url).searchParams.has('title'), false)
  const table = '| | |\n|---|---|\n| Omni | 0.1.2 |\n| DSH | 0.2.0 |'
  const errors = issueUrl(base, { what: 'Writer failed', diagnostics: `${table}\n\nRecent host errors:\n${'错误'.repeat(2000)}` })
  assert.equal(errors.inline, false)
  assert.ok(errors.url.length < 7000)
  const kept = new URL(errors.url).searchParams.get('body')
  assert.ok(kept.startsWith(`Writer failed\n\n${table}\n\n`))
  assert.match(kept, /clipboard: paste them below this line/)
  assert.doesNotMatch(kept, /错误/)
})

test('a browser error is noted once, repeats are counted, and clear empties the list', async () => {
  const { noteClientError, markNoted, clientErrors, clearClientErrors } = await import('../src/client/diagnostics.js')
  clearClientErrors()
  const shown = markNoted(new Error('Could not reach DSH.'))
  noteClientError('menu', shown)
  assert.equal(clientErrors().length, 0)
  const failed = new Error('HTTP 502')
  noteClientError('state', failed)
  noteClientError('menu', failed)
  noteClientError('state', new Error('HTTP 502'))
  assert.deepEqual(clientErrors().map(entry => entry.text), ['state: HTTP 502 (×2)'])
  clearClientErrors()
  assert.equal(clientErrors().length, 0)
})

test('an adopt refusal reaches the toast and the browser errors with its code and both sides', async () => {
  const { clientErrors, clearClientErrors } = await import('../src/client/diagnostics.js')
  const { teamActions } = await import('../src/client/team-actions.js')
  clearClientErrors()
  let state = { toast: null }
  const actions = teamActions({
    call: async () => {},
    after: async value => value,
    partFor: id => id,
    roster: { getSnapshot: () => ({}) },
    ui: { set: update => { state = update(state) } },
    live: {}, cards: {}, heldCards: {}, turnClock: {},
    openSession: () => {},
    loginState: () => undefined,
  })
  const message = 'Session picked is neither blank nor a fork of the current part of Bot "Brain" (Session brain), so it cannot join it.'
  actions.reportError(Object.assign(new Error(message), { code: 'bot/adopt-not-blank' }), 'bot-session-adopt')
  assert.equal(state.toast.text, message)
  assert.deepEqual(clientErrors().map(entry => [entry.code, entry.text]), [
    ['bot/adopt-not-blank', `bot-session-adopt: ${message}`],
  ])
  clearClientErrors()
})
