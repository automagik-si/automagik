import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { asideWorld } from './fixtures/aside-world.mjs'

const CHECKED = '1.5.15'
const PROMPT = 'PRIVATE-FIXTURE-PROMPT: draw a red kite.'
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg=='
const opening = { sessionUpdate: 'tool_call', toolCallId: 'image', title: 'Generating image', status: 'pending' }
const output = {
  sessionUpdate: 'tool_call_update', toolCallId: 'image', status: 'completed',
  content: [{ type: 'content', content: { type: 'image', mimeType: 'image/png', data: PNG } }],
}
const frames = (...updates) => updates.map(update => ({ update }))
const worldOf = (t, reply) => asideWorld(t, {
  provider: 'acp-antigravity', version: CHECKED, managedVersion: CHECKED, reply,
})
const generate = async world => world.service.agyGenerateImage?.({ prompt: PROMPT })
const edit = async (world, image) => world.service.agyEditImage?.({ prompt: PROMPT, image })
const prompts = world => world.events().filter(event => event.event === 'prompt')

function useLinkedTmp(t) {
  const root = mkdtempSync(join(tmpdir(), 'acp-test-linked-tmp-'))
  const realDir = join(root, 'real')
  const linkDir = join(root, 'linked')
  const previous = process.env.TMPDIR
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
    rmSync(root, { recursive: true, force: true })
  })
  mkdirSync(realDir)
  symlinkSync(realDir, linkDir, 'dir')
  process.env.TMPDIR = linkDir
}

test('edits in the resolved scratch cwd when TMPDIR is a symlink', async t => {
  useLinkedTmp(t)
  const world = worldOf(t, { imageUpdates: frames(opening, output), inspectInput: true })
  assert.deepEqual(await edit(world, { base64: PNG, mimeType: 'image/png' }), { base64: PNG, mimeType: 'image/png' })
  const [prompt] = prompts(world)
  const { file, mode, bytes } = world.events().find(event => event.event === 'input')
  assert.equal(file, 'input.png')
  assert.equal(mode, 0o400)
  assert.equal(bytes, PNG)
  assert.deepEqual(prompt.prompt.map(block => block.type), ['text'])
  assert.match(prompt.prompt[0].text, /ImagePaths[^\n]*input\.png/)
  const { cwd } = world.events().find(event => event.pid === prompt.pid && event.event === 'new')
  assert.equal(world.events().find(event => event.pid === prompt.pid && event.event === 'start').cwd, cwd)
  assert.equal(existsSync(cwd), false)
})

test('returns and removes an image saved in the profile when TMPDIR is a symlink', async t => {
  useLinkedTmp(t)
  const world = worldOf(t, { imageUpdates: frames(opening), artifact: PNG, artifactAt: 'profile' })
  assert.deepEqual(await generate(world), { base64: PNG, mimeType: 'image/png' })
  const [{ pid }] = prompts(world)
  const trace = world.events().filter(row => row.pid === pid)
  const { agentFile, settingsFile } = trace.find(row => row.event === 'agy-off')
  const { cwd } = trace.find(row => row.event === 'new')
  const { sessionFolder } = trace.find(row => row.event === 'artifact')
  for (const path of [agentFile, dirname(settingsFile), cwd, sessionFolder]) assert.equal(existsSync(path), false, path)
})
