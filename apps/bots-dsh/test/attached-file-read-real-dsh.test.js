import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { prepareUpload } from '../../acp-dsh/src/host/upload-content.js'
import { install } from '../src/host/shared-uploads.js'
import { realAdmission } from './support/pocket-upload-admission.js'

test('a real DSH prompt receipt lets its Bot read the ACP copy and guarded store object', { timeout: 20_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'attached-file-read-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cwd = join(await realpath(home), 'work')
  await mkdir(cwd)
  const h = await realAdmission(home)
  // The admission harness creates detached sessions without a workspace.
  for (const agent of h.agents.values()) {
    agent.session.header = { ...agent.session.header, cwd }
  }
  const md = Buffer.from('# Notes\nThe code word is HERON.\n')
  const hex = createHash('sha256').update(md).digest('hex')
  const { receiptId, file } = await h.uploads.uploadStream({
    sessionId: 'a', name: 'notes.md', data: (async function* () { yield md })(), signal: t.signal,
  })
  const text = { type: 'text', text: 'What does it say?' }
  assert.deepEqual(await h.commands.prompt({
    sessionId: 'a', requestId: 'r1', mode: 'queue', content: [text, { type: 'file', receiptId }],
  }, { kind: 'user', rpcId: 'r1' }), { accepted: true })
  const message = h.agents.get('a').session.snapshotEvents().find(event => event.type === 'user/message')
  assert.equal(message?.data.source.kind, 'user')
  assert.deepEqual(message.data.content, [text, { type: 'file', attachment: file }])

  const storeFile = join(h.store.root, 'file-objects', hex.slice(0, 2), hex)
  assert.ok(existsSync(storeFile))
  const [handle] = await prepareUpload({
    blocks: [{ type: 'file', attachment: file }], run: { sessionId: 'a' }, attachments: h.store,
    cwd: h.agents.get('a').session.header.cwd, signal: t.signal, valid: () => {},
  })
  assert.equal(handle?.type, 'text')
  const pathMatch = handle.text.match(/copy saved at (".*")\. Read that path/)
  assert.ok(pathMatch, handle.text)
  const acpCopy = JSON.parse(pathMatch[1])
  assert.equal(acpCopy, join(cwd, '.automagik/uploads', hex, 'notes.md'))
  assert.deepEqual(await readFile(acpCopy), md)

  const bots = { a: { id: 'a', name: 'the test Bot a' }, b: { id: 'b', name: 'the test Bot b' } }
  const listeners = new Map()
  install({
    ctx: { on: (name, listener) => listeners.set(name, listener), get: () => undefined },
    botOf: id => bots[id], botOfSession: id => bots[id], chatOf: id => id, workDirOf: () => undefined,
    teamFolder: () => cwd, sessionFolder: session => session.header.cwd, partsOf: id => [{ sessionId: id }], warn() {},
    async *eventsBackwards(id) { yield* [...h.agents.get(id).session.snapshotEvents()].reverse() },
  })
  const guard = (id, file_path) => listeners.get('tools/execute')({
    name: 'read', arguments: { file_path }, agent: h.agents.get(id), signal: t.signal,
  }, async () => 'ran')
  for (const path of [acpCopy, storeFile]) {
    assert.equal(await guard('a', path), 'ran', path)
    await assert.rejects(guard('b', path), /not sent to the test Bot b/, path)
  }

  const nativeAlias = h.store.fileHostPath(file)
  assert.match(nativeAlias.replaceAll('\\', '/'), /\/files\/[a-f0-9]{2}\/[a-f0-9]{64}\//)
  assert.equal(await guard('a', nativeAlias), 'ran')
})
