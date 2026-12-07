// A bridged DSH file tool must answer, never hang. Claude Code reaches DSH tools through the stdio
// bridge (bridge.js), which read its stdin with node:readline. readline also ends a line at U+2028
// and U+2029, which JSON.stringify leaves raw in strings, so an edit or write whose text held
// either character arrived as unreadable pieces, was dropped, and its caller waited out its whole
// MCP timeout (1800 s) while the calls it sent after it queued behind it. These tests send such
// calls through the real bridge and back-channel, bound a file tool that waits too long, and check
// the diagnostics entry that names it.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { Session } from '@deepseek-ai/dsh-session'
import { install as installDiagnostics } from '../../bots-dsh/src/host/diagnostics.js'
import { Backchannel, FILE_TOOL_TIMEOUT_MS, FILE_TOOLS, WAITING_ON } from '../src/host/backchannel.js'

const BRIDGE = join(import.meta.dirname, '..', 'src', 'host', 'bridge.js')
const LS = String.fromCharCode(0x2028)
const PS = String.fromCharCode(0x2029)
const BOM = String.fromCharCode(0xfeff)
const NUL = String.fromCharCode(0)
const FILE = '/work/apps/acp-dsh/src/host/usage-limit.js'
const CONTENT = 'SECRET-CONTENT-must-not-be-logged'

const TOOLS = ['read', 'write', 'edit', 'bash']
  .map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } }))

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// A real back-channel whose DSH side is `onCall`, and a stand-in Bot team (`omniTeam`) that keeps
// the diagnostics entries it is given, unless the test passes its own.
async function host(t, { onCall, fileToolTimeoutMs, omniTeam } = {}) {
  const notes = []
  const team = omniTeam ?? { noteFailure: entry => notes.push(entry) }
  const backchannel = new Backchannel({
    ctx: { get: name => name === 'tools' ? { definitions: () => TOOLS } : name === 'omniTeam' ? team : undefined },
    ...(fileToolTimeoutMs === undefined ? {} : { fileToolTimeoutMs }),
  })
  t.after(() => backchannel.dispose())
  await backchannel.listen()
  const session = Session.create(`hang-${Math.random().toString(36).slice(2)}`)
  const record = backchannel.mint({ sessionId: session.id, agent: { session }, onCall })
  record.announced = true
  return { backchannel, record, notes }
}

// The real stdio bridge, written to the way Claude Code's MCP client writes: one JSON.stringify
// per line, LF-terminated, U+2028 and U+2029 left raw.
function bridge(t, { backchannel, record }) {
  const child = spawn(process.execPath, [BRIDGE, '--no-notification-stream'], {
    env: { ...process.env, DSH_BRIDGE_CREDENTIAL: record.credential, DSH_BRIDGE_URL: backchannel.mcpUrlFor(record) },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => child.kill())
  const messages = []
  let buffer = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) if (line.trim() !== '') messages.push(JSON.parse(line))
  })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  return {
    stdout: child.stdout,
    messages,
    write: text => child.stdin.write(text),
    send: (id, method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`),
    async answer(id, ms = 5_000) {
      const deadline = Date.now() + ms
      for (;;) {
        const found = messages.find(message => message.id === id)
        if (found !== undefined) return found
        if (Date.now() > deadline) throw new Error(`no answer to ${id} in ${ms} ms; stderr: ${stderr}`)
        await sleep(10)
      }
    },
  }
}

// One tools/call straight to the back-channel's /mcp, as the bridge sends it; the answer from
// its SSE stream.
async function mcpCall(backchannel, record, id, name, args) {
  const response = await fetch(backchannel.mcpUrlFor(record), {
    method: 'POST',
    headers: { authorization: `Bearer ${record.credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  })
  const text = await response.text()
  const data = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
  return data.find(message => message.id === id)
}

async function until(check, ms = 5_000) {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await sleep(10)
  }
}

test('node:readline ends a line at U+2028 and U+2029: why the bridge splits its input at LF only', async () => {
  const input = new PassThrough()
  const lines = []
  const reader = createInterface({ input, crlfDelay: Infinity })
  reader.on('line', line => lines.push(line))
  const closed = new Promise(resolve => reader.once('close', resolve))
  const line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'edit', arguments: { new_string: `a${LS}b${PS}c` } } })
  assert.ok(line.includes(LS), 'JSON.stringify leaves U+2028 raw')
  input.end(`${line}\n`)
  await closed
  // One request became three pieces, none of them JSON: the old bridge dropped them all.
  assert.equal(lines.length, 3)
  for (const piece of lines) assert.throws(() => JSON.parse(piece))
})

test('two concurrent edits of one file, one carrying U+2028 and U+2029, both reach DSH intact and both are answered', async (t) => {
  const seen = []
  const h = await host(t, {
    onCall: async ({ name, arguments: args }) => {
      seen.push({ name, args })
      await sleep(30)
      return { content: [{ type: 'text', text: `The file ${args.file_path} has been updated successfully.` }], isError: false }
    },
  })
  const b = bridge(t, h)
  const first = { file_path: FILE, old_string: 'const a = 1', new_string: `// line${LS}separator${PS}paragraph ${NUL}\nconst a = 2` }
  const second = { file_path: FILE, old_string: 'const b = 1', new_string: 'const b = 2' }
  const third = { file_path: '/work/test/option-refusal.test.js', content: `${BOM}export const x = "${LS}"\n` }
  // Back to back, as a client sends calls it runs at once.
  b.send(1, 'tools/call', { name: 'edit', arguments: first })
  b.send(2, 'tools/call', { name: 'edit', arguments: second })
  b.send(3, 'tools/call', { name: 'write', arguments: third })
  const answers = await Promise.all([b.answer(1), b.answer(2), b.answer(3)])
  for (const answer of answers) {
    assert.equal(answer.error, undefined, JSON.stringify(answer.error))
    assert.equal(answer.result.isError, false)
  }
  assert.match(answers[0].result.content[0].text, /updated successfully/)
  // Every call reached DSH once, its text exactly as sent.
  assert.equal(seen.length, 3)
  assert.deepEqual(seen.find(call => call.args.old_string === 'const a = 1').args, first)
  assert.deepEqual(seen.find(call => call.args.old_string === 'const b = 1').args, second)
  assert.deepEqual(seen.find(call => call.name === 'write').args, third)
  assert.deepEqual(h.notes, [])
})

test('the bridge writes U+2028 and U+2029 escaped, so a line reader like readline still reads one message', async (t) => {
  const h = await host(t, { onCall: async ({ arguments: args }) => ({ content: [{ type: 'text', text: args.content }], isError: false }) })
  const b = bridge(t, h)
  const lines = []
  createInterface({ input: b.stdout, crlfDelay: Infinity }).on('line', line => lines.push(line))
  const text = `one${LS}two${PS}three`
  b.send(5, 'tools/call', { name: 'write', arguments: { file_path: '/work/x.txt', content: text } })
  const answer = await b.answer(5)
  assert.equal(answer.result.content[0].text, text)
  await until(() => lines.some(line => line.includes('"id":5')))
  const mine = lines.filter(line => line.includes('"id":5'))
  assert.equal(mine.length, 1)
  assert.equal(JSON.parse(mine[0]).result.content[0].text, text)
})

test('a request line that is not JSON gets an error by its own id, and the host logs which call it lost', async (t) => {
  const h = await host(t, { onCall: async () => ({ content: [{ type: 'text', text: 'ran' }], isError: false }) })
  const b = bridge(t, h)
  // Cut short: no closing braces. The id, tool and file can still be read; the content is never kept.
  b.write(`{"jsonrpc":"2.0","method":"tools/call","params":{"name":"edit","arguments":{"file_path":"${FILE}","new_string":"${CONTENT}"}},"id":7\n`)
  const answer = await b.answer(7)
  assert.equal(answer.error.code, -32700)
  assert.match(answer.error.message, /could not read this request/)
  await until(() => h.notes.length > 0)
  assert.equal(h.notes.length, 1)
  const [note] = h.notes
  assert.equal(note.code, 'BRIDGE_UNREADABLE_REQUEST')
  assert.equal(note.where, 'dsh bridge')
  assert.equal(note.level, 'warn')
  assert.equal(note.sessionId, h.record.sessionId)
  assert.match(note.text, /could not read a call of edit on \/work\/apps\/acp-dsh\/src\/host\/usage-limit\.js \(\d+ bytes\)/)
  assert.match(note.text, /The agent got an error for it/)
  assert.ok(!JSON.stringify(note).includes(CONTENT), 'no file content in the log')
  // The bridge still serves the next call.
  b.send(8, 'tools/call', { name: 'read', arguments: { file_path: FILE } })
  assert.equal((await b.answer(8)).result.isError, false)
})

test('file tools are bounded at five minutes by default; other tools keep no deadline', () => {
  assert.equal(FILE_TOOL_TIMEOUT_MS, 300_000)
  assert.ok(FILE_TOOL_TIMEOUT_MS < 1_800_000 / 4, 'well inside the MCP client limit')
  assert.deepEqual([...FILE_TOOLS].sort(), ['apply_patch', 'edit', 'read', 'read_image', 'write'])
  assert.equal(new Backchannel({ ctx: {} }).fileToolTimeoutMs, FILE_TOOL_TIMEOUT_MS)
  assert.deepEqual(Object.keys(WAITING_ON).sort(), ['approval', 'run', 'step', 'turn'])
})

test('an edit that waits on an approval nobody answers fails fast with a clear error, is stopped, and is logged', async (t) => {
  let stopped
  const h = await host(t, {
    fileToolTimeoutMs: 200,
    onCall: ({ signal, watch }) => new Promise((resolve) => {
      // DSH took the call and opened an approval card that nobody answers (a wish thread).
      watch.waitingOn = 'approval'
      signal.addEventListener('abort', () => {
        stopped = signal.reason
        resolve({ content: [{ type: 'text', text: 'The tool call was cancelled.' }], isError: true })
      }, { once: true })
    }),
  })
  const started = Date.now()
  const answer = await mcpCall(h.backchannel, h.record, 11, 'edit', { file_path: FILE, old_string: 'a', new_string: CONTENT })
  const took = Date.now() - started
  assert.ok(took >= 190 && took < 3_000, `answered in ${took} ms`)
  assert.equal(answer.result.isError, true)
  assert.equal(answer.result.content[0].text,
    `edit on ${FILE} timed out after 0.2 s waiting on an approval answer. It may still finish: read ${FILE} again before you retry.`)
  assert.equal(stopped?.code, 'BRIDGE_TOOL_TIMEOUT', 'the waiting call was stopped')
  assert.equal(h.notes.length, 1)
  const [note] = h.notes
  assert.deepEqual({ level: note.level, source: note.source, where: note.where, code: note.code, sessionId: note.sessionId },
    { level: 'warn', source: 'host', where: 'dsh bridge', code: 'BRIDGE_TOOL_TIMEOUT', sessionId: h.record.sessionId })
  assert.equal(note.text, `edit on ${FILE} had no answer after 0.2 s; it was waiting on an approval answer (approval). The bridge stopped waiting and told the agent.`)
  assert.ok(!JSON.stringify(note).includes(CONTENT), 'no file content in the log')
})

test('a write still queued for the agent turn times out saying it did not run; a slow bash is not bounded', async (t) => {
  const h = await host(t, {
    fileToolTimeoutMs: 200,
    onCall: ({ name, signal }) => new Promise((resolve) => {
      if (name === 'bash') {
        setTimeout(() => resolve({ content: [{ type: 'text', text: 'slow bash done' }], isError: false }), 400)
        return
      }
      // Never handed to DSH: still waiting on the turn (watch.waitingOn stays 'turn').
      signal.addEventListener('abort', () => resolve({ content: [{ type: 'text', text: 'cancelled' }], isError: true }), { once: true })
    }),
  })
  const [write, bash] = await Promise.all([
    mcpCall(h.backchannel, h.record, 21, 'write', { file_path: '/work/new.test.js', content: CONTENT }),
    mcpCall(h.backchannel, h.record, 22, 'bash', { command: 'sleep 0.4' }),
  ])
  assert.equal(write.result.isError, true)
  assert.equal(write.result.content[0].text,
    'write on /work/new.test.js timed out after 0.2 s waiting on the agent turn to hand it to DSH. It did not run. Retry it.')
  assert.equal(bash.result.isError, false)
  assert.equal(bash.result.content[0].text, 'slow bash done')
  assert.equal(h.notes.length, 1)
  assert.match(h.notes[0].text, /^write on \/work\/new\.test\.js had no answer after 0\.2 s; it was waiting on the agent turn to hand it to DSH \(turn\)/)
})

test('two concurrent edits of one file where the first is stuck: the second completes, the first fails fast, neither is silent', async (t) => {
  const h = await host(t, {
    fileToolTimeoutMs: 300,
    onCall: ({ arguments: args, signal, watch }) => new Promise((resolve) => {
      if (args.old_string === 'stuck') {
        watch.waitingOn = 'run'
        signal.addEventListener('abort', () => resolve({ content: [{ type: 'text', text: 'cancelled' }], isError: true }), { once: true })
        return
      }
      setTimeout(() => resolve({ content: [{ type: 'text', text: 'updated' }], isError: false }), 20)
    }),
  })
  const b = bridge(t, h)
  b.send(31, 'tools/call', { name: 'edit', arguments: { file_path: FILE, old_string: 'stuck', new_string: 'x' } })
  b.send(32, 'tools/call', { name: 'edit', arguments: { file_path: FILE, old_string: 'fine', new_string: 'y' } })
  const second = await b.answer(32, 2_000)
  assert.equal(second.result.isError, false)
  assert.equal(b.messages.some(message => message.id === 31), false, 'the second did not wait for the first')
  const first = await b.answer(31, 3_000)
  assert.equal(first.result.isError, true)
  assert.match(first.result.content[0].text, /^edit on .*usage-limit\.js timed out after 0\.3 s waiting on the tool to finish\. It may still finish/)
  assert.equal(h.notes.length, 1)
  assert.equal(h.notes[0].code, 'BRIDGE_TOOL_TIMEOUT')
})

test('a timed-out file tool lands in the Bot team diagnostics.jsonl, naming tool, file and wait, without content', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'acp-hang-diag-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const stops = []
  const rt = { ctx: { effect: fn => stops.push(fn), logger: { warn: () => {} } }, home, config: {} }
  installDiagnostics(rt)
  t.after(async () => { for (const stop of stops) await stop()?.() })
  const h = await host(t, {
    fileToolTimeoutMs: 100,
    omniTeam: rt,
    onCall: ({ signal, watch }) => new Promise((resolve) => {
      watch.waitingOn = 'approval'
      signal.addEventListener('abort', () => resolve({ content: [], isError: true }), { once: true })
    }),
  })
  const answer = await mcpCall(h.backchannel, h.record, 41, 'edit', { file_path: FILE, old_string: 'a', new_string: CONTENT })
  assert.equal(answer.result.isError, true)
  const log = join(home, 'logs', 'diagnostics.jsonl')
  await until(() => existsSync(log) && readFileSync(log, 'utf8').trim() !== '')
  const lines = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines.length, 1)
  const [entry] = lines
  assert.equal(entry.code, 'BRIDGE_TOOL_TIMEOUT')
  assert.equal(entry.where, 'dsh bridge')
  assert.equal(entry.sessionId, h.record.sessionId)
  assert.match(entry.text, /^edit on \/work\/apps\/acp-dsh\/src\/host\/usage-limit\.js had no answer after 0\.1 s; it was waiting on an approval answer \(approval\)/)
  assert.ok(!readFileSync(log, 'utf8').includes(CONTENT), 'no file content in diagnostics.jsonl')
})
