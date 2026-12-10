// The agent's own tool calls: an image an update carries (a screenshot tool, a read of a
// picture) survives the mirror call's result as DSH image content, stored as a durable
// attachment and never as inline base64. Text and resource content keeps the joined text it had.
// The image may arrive on the call's first sight or on a later tool_call_update.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { test } from 'node:test'
import { AgentRun, contentImages, contentText } from '../src/host/acp.js'
import { KEPT_TEXT } from '../src/host/agent-image.js'
import { HOME_ENV } from '../src/host/cli-homes.js'
import { grokImageOf, grokSavedPath } from '../src/host/grok-image.js'
import { MAX_IMAGE_BYTES } from '../src/host/image.js'
import { callArguments, mirrorTool } from '../src/host/tool.js'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
// The 1x1 JFIF image used by bridge-image-independent.test.js.
const JPEG = [
  '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjExLjEwMAD/2wBDAAgEBAQEBAUFBQUFBQ',
  'YGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABL',
  'AAEBAAAAAAAAAAAAAAAAAAAABwEBAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAAB',
  'EBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAEAAQMBIgACEQADEQD/2gAMAwEAAhEDEQA/AL+AD//Z',
].join('')
const REF = { attachmentId: `sha256:${'b'.repeat(64)}`, mediaType: 'image/png', bytes: 68, width: 1, height: 1 }
const EXEC = { callId: 'mirror-1', agent: { session: { id: 's1' } }, signal: new AbortController().signal }

function fakeRun(toolCallId, title = 'browser_screenshot') {
  const run = new AgentRun({ command: process.execPath, cwd: process.cwd(), name: 'Fake agent' })
  run.onUpdate({ sessionUpdate: 'tool_call', toolCallId, title, kind: 'other', status: 'pending', content: [] })
  return run
}

function mirror(run, attachments, keeper) {
  return mirrorTool({
    runOf: () => ({ run, name: run.spec.name }),
    approval: () => undefined,
    attachments: () => attachments,
    images: () => keeper,
  })
}

const saving = (saved) => ({
  saveImage: async (input) => {
    saved.push(input)
    return REF
  },
})

test('an image on a tool_call reaches the mirror result as a durable DSH image block', async () => {
  const run = fakeRun('shot-call')
  run.onUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'shot-call',
    status: 'completed',
    content: [
      { type: 'content', content: { type: 'text', text: 'Screenshot of https://example.com/.' } },
      { type: 'content', content: { type: 'image', data: PNG, mimeType: 'image/png' } },
    ],
  })
  const tool = run.tools.get('shot-call')
  assert.deepEqual(contentImages(tool.content), [{ type: 'image', data: PNG, mimeType: 'image/png' }])
  assert.equal(contentText(tool.content), 'Screenshot of https://example.com/.')
  const saved = []
  const definition = mirror(run, saving(saved))
  const args = callArguments(tool)
  const value = await definition.execute(args, EXEC)
  assert.equal(value.text, 'Screenshot of https://example.com/.')
  assert.deepEqual(value.images, [{ type: 'image', attachment: REF }])
  assert.doesNotMatch(JSON.stringify(value), new RegExp(PNG.slice(0, 24)), 'the image is an attachment, never inline base64')
  assert.deepEqual(definition.output.render(args, value), [
    { type: 'text', text: 'Screenshot of https://example.com/.' },
    { type: 'image', attachment: REF },
  ])
  assert.equal(saved.length, 1)
  assert.equal(saved[0].mediaType, 'image/png')
  assert.equal(saved[0].data.toString('base64'), PNG, 'the bytes are decoded exactly once')
})

test('an image that only arrives on a tool_call_update still reaches the mirror result', async () => {
  const run = fakeRun('shot-update')
  run.onUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'shot-update',
    status: 'completed',
    content: [
      { type: 'content', content: { type: 'text', text: 'Screenshot of https://example.com/.' } },
      { type: 'content', content: { type: 'image', data: PNG, mimeType: 'image/png' } },
    ],
  })
  const tool = run.tools.get('shot-update')
  assert.deepEqual(contentImages(tool.content), [{ type: 'image', data: PNG, mimeType: 'image/png' }])
  const saved = []
  const value = await mirror(run, saving(saved)).execute(callArguments(tool), EXEC)
  assert.equal(value.text, 'Screenshot of https://example.com/.')
  assert.deepEqual(value.images, [{ type: 'image', attachment: REF }])
  assert.equal(saved.length, 1)
})

test('text and resource content keep their joined text and gain no image', async () => {
  const run = fakeRun('read-1', 'Read notes.txt')
  run.onUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'read-1',
    status: 'completed',
    content: [
      { type: 'content', content: { type: 'text', text: 'first line' } },
      { type: 'content', content: { type: 'resource_link', uri: 'file:///notes.txt' } },
      { type: 'content', content: { type: 'resource', resource: { uri: 'file:///notes.txt', text: 'resource text' } } },
    ],
  })
  const tool = run.tools.get('read-1')
  const text = 'first line\nfile:///notes.txt\nresource text'
  assert.equal(contentText(tool.content), text)
  assert.deepEqual(contentImages(tool.content), [])
  const definition = mirror(run)
  const args = callArguments(tool)
  const value = await definition.execute(args, EXEC)
  assert.equal(value.text, text)
  assert.equal(value.images, undefined)
  assert.deepEqual(definition.output.render(args, value), [{ type: 'text', text }])
})

test('with no attachment store the image is not forced into the result as inline base64', async () => {
  const run = fakeRun('shot-nostore')
  run.onUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'shot-nostore',
    status: 'completed',
    content: [
      { type: 'content', content: { type: 'text', text: 'Screenshot of https://example.com/.' } },
      { type: 'content', content: { type: 'image', data: PNG, mimeType: 'image/png' } },
    ],
  })
  const tool = run.tools.get('shot-nostore')
  const value = await mirror(run).execute(callArguments(tool), EXEC)
  assert.equal(value.text, 'Screenshot of https://example.com/.')
  assert.equal(value.images, undefined)
  assert.doesNotMatch(JSON.stringify(value), new RegExp(PNG.slice(0, 24)))
  assert.deepEqual(run.tools.get('shot-nostore').content[1].content.data, PNG, 'the call still holds the image itself')
})

function grokWorld(t, provider = 'acp-grok') {
  const home = mkdtempSync(join(tmpdir(), 'acp-grok-image-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const grokHome = join(home, '.grok')
  const env = { [HOME_ENV]: home, HOME: home, GROK_HOME: grokHome }
  const cwd = join(home, 'work')
  const run = new AgentRun({ command: process.execPath, cwd, env, name: 'Grok Build', provider })
  run.sessionId = 'grok-session'
  const dir = join(grokHome, 'sessions', encodeURIComponent(cwd), run.sessionId, 'images')
  mkdirSync(dir, { recursive: true })
  return { run, home, grokHome, dir }
}

async function grokImageCall(run, path, name = 'image_gen', type = 'ImageGen') {
  const filename = basename(path)
  const toolCallId = filename
  const rawInput = { prompt: 'a red circle', aspect_ratio: '1:1', filename }
  const _meta = { 'x.ai/tool': { version: 1, name, kind: name, namespace: 'grok_build', read_only: false } }
  await run.onUpdate({ sessionUpdate: 'tool_call', toolCallId, title: name, rawInput, _meta }, run.sessionId)
  const tool = run.tools.get(toolCallId)
  const first = callArguments(tool)
  await run.onUpdate({
    sessionUpdate: 'tool_call_update', toolCallId, title: 'imagine: a red circle', kind: 'other', locations: [],
    rawInput: { variant: type, ...rawInput }, _meta,
  }, run.sessionId)
  const rawOutput = { type, path, filename, session_folder: dirname(dirname(path)) }
  const text = JSON.stringify({ ...rawOutput, message: 'Generated image at ' + path })
  await run.onUpdate({
    sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput,
    content: [{ type: 'content', content: { type: 'text', text } }],
  }, run.sessionId)
  return { tool, first, text }
}

test('Grok saved paths come only from an image tool with flat rawOutput.path', () => {
  const path = '/isolated/.grok/sessions/cwd/session/images/red-circle.jpg'
  assert.equal(grokSavedPath({ imageTool: true, rawOutput: { path } }), path)
  assert.equal(grokSavedPath({ imageTool: true, rawOutput: { path: '', success: { path } } }), undefined)
  assert.equal(grokSavedPath({ imageTool: false, rawOutput: { path } }), undefined)
  assert.equal(grokSavedPath({ imageTool: true, content: [{ type: 'text', text: JSON.stringify({ path }) }] }), undefined)
})

test('Grok ACP generation and editing keep JPEG and PNG bytes and hide the session path', async (t) => {
  const { run, grokHome, dir } = grokWorld(t)
  const keptFile = '/workspace/images/img-1234abcd.png'
  for (const [name, type, filename, base64, mimeType] of [
    ['image_gen', 'ImageGen', 'circle.jpg', JPEG, 'image/jpeg'],
    ['image_gen', 'ImageGen', 'circle.png', PNG, 'image/png'],
    ['image_edit', 'ImageEdit', 'blue-circle.png', PNG, 'image/png'],
  ]) {
    const path = join(dir, filename)
    writeFileSync(path, Buffer.from(base64, 'base64'))
    const { tool, first } = await grokImageCall(run, path, name, type)
    assert.equal(first.image, true)
    assert.equal(tool.title, 'imagine: a red circle')
    assert.equal(tool.imageTool, true)
    const calls = []
    const keeper = { keep: async request => { calls.push(request); return { file: keptFile } } }
    // The measured locations are empty. A later ACP version may report the saved path here.
    tool.locations = [{ path }]
    const args = callArguments(tool)
    assert.equal(args.image, true)
    assert.equal('locations' in args, false)
    assert.equal(JSON.stringify(args).includes(JSON.stringify(grokHome).slice(1, -1)), false)
    const result = await mirror(run, undefined, keeper).execute(args, EXEC)
    assert.equal(result.status, 'completed')
    assert.ok(result.text.startsWith(KEPT_TEXT + ' ' + keptFile + '.'))
    assert.equal(JSON.stringify(result).includes(JSON.stringify(grokHome).slice(1, -1)), false)
    assert.deepEqual(calls, [{ callId: EXEC.callId, sessionId: 's1', base64, mimeType, via: 'Grok Build' }])
  }
})

test('a Grok read titled like an image tool keeps its ordinary call arguments', async (t) => {
  const { run, dir } = grokWorld(t)
  const path = join(dir, 'read.png')
  await run.onUpdate({
    sessionUpdate: 'tool_call', toolCallId: 'read', title: 'image_gen.txt', kind: 'read', locations: [{ path }],
    _meta: { 'x.ai/tool': { namespace: 'grok_build', name: 'read_file' } },
  }, run.sessionId)
  const tool = run.tools.get('read')
  assert.equal(tool.imageTool, false)
  assert.equal('image' in callArguments(tool), false)
  assert.deepEqual(callArguments(tool).locations, [{ path }])
})

test('the Grok reader refuses unbound and unsafe files and the mirror reports the fixed errors', async (t) => {
  const { run, grokHome, dir } = grokWorld(t)
  const sessions = join(grokHome, 'sessions')
  const good = join(dir, 'good.png')
  const wrongSession = join(dirname(dirname(dir)), 'other-session', 'images', 'wrong-session.png')
  const wrongCwd = join(sessions, encodeURIComponent('/different-cwd'), run.sessionId, 'images', 'wrong-cwd.png')
  const auth = join(grokHome, 'auth.json')
  const root = join(grokHome, 'root.png')
  for (const path of [good, wrongSession, wrongCwd, auth, root]) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, Buffer.from(PNG, 'base64'))
  }
  const traversal = dir + sep + '..' + sep + 'images' + sep + 'good.png'
  const text = join(dir, 'text.png')
  const webp = join(dir, 'webp.png')
  const empty = join(dir, 'empty.png')
  const large = join(dir, 'large.png')
  writeFileSync(text, 'not an image')
  writeFileSync(webp, Buffer.from('524946460000000057454250', 'hex'))
  writeFileSync(empty, '')
  writeFileSync(large, Buffer.from(PNG, 'base64'))
  truncateSync(large, MAX_IMAGE_BYTES + 1)

  const saved = path => ({ imageTool: true, rawOutput: { path } })
  for (const [path, why] of [
    [auth, 'unreadable'], [root, 'unreadable'], [wrongSession, 'unreadable'],
    [wrongCwd, 'unreadable'], [traversal, 'unreadable'],
    [text, 'not-image'], [webp, 'not-image'], [empty, 'not-image'], [large, 'too-large'],
  ]) assert.deepEqual(await grokImageOf(run, saved(path)), { why }, path)
  const { GROK_HOME: _, ...withoutGrokHome } = run.spec.env
  for (const env of [withoutGrokHome, { ...run.spec.env, GROK_HOME: dir }, { ...run.spec.env, HOME: dir }]) {
    const unbound = { spec: { ...run.spec, env }, sessionId: run.sessionId }
    assert.deepEqual(await grokImageOf(unbound, saved(good)), { why: 'unreadable' })
  }

  for (const [path, message] of [
    [root, "Grok Build made the image, but Automagik could not read it from Grok Build's own folder. Try again."],
    [text, 'Grok Build answered with something that is not a PNG or JPEG image. Try again.'],
    [large, 'Grok Build answered with an image too large to keep. Try again.'],
  ]) {
    const { tool } = await grokImageCall(run, path)
    const failed = []
    const keeper = { keep: () => assert.fail('an unsafe file reached the keeper'), fail: input => failed.push(input.error) }
    const result = await mirror(run, undefined, keeper).execute(callArguments(tool), EXEC)
    assert.equal(result.status, 'failed')
    assert.equal(result.text, message)
    assert.deepEqual(failed, [message])
  }
})

test('the Grok reader refuses symlinked image files and directories', {
  skip: process.platform === 'win32' && 'file symlinks need elevated privileges on Windows',
}, async (t) => {
  const { run, home, dir } = grokWorld(t)
  const source = join(home, 'source')
  mkdirSync(source)
  writeFileSync(join(source, 'circle.png'), Buffer.from(PNG, 'base64'))
  const link = join(dir, 'circle.png')
  const saved = { imageTool: true, rawOutput: { path: link } }
  symlinkSync(join(source, 'circle.png'), link)
  assert.deepEqual(await grokImageOf(run, saved), { why: 'unreadable' })
  rmSync(dir, { recursive: true })
  symlinkSync(source, dir, 'dir')
  assert.deepEqual(await grokImageOf(run, saved), { why: 'unreadable' })
})

test('the same ACP path-only update from another provider keeps its ordinary result', async (t) => {
  const { run, dir } = grokWorld(t, 'acp-codex')
  const path = join(dir, 'circle.png')
  writeFileSync(path, Buffer.from(PNG, 'base64'))
  const { tool, text } = await grokImageCall(run, path)
  const args = callArguments(tool)
  assert.equal(tool.imageTool, undefined)
  assert.equal('image' in args, false)
  const keeper = { keep: () => assert.fail('another provider reached the Grok file reader') }
  const result = await mirror(run, undefined, keeper).execute(args, EXEC)
  assert.equal(result.text, text)
})
