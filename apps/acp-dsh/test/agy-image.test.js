import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { asideWorld } from './fixtures/aside-world.mjs'

const CHECKED = '1.5.15'
const PROVIDER = 'acp-antigravity'
const PROMPT = 'PRIVATE-FIXTURE-PROMPT: draw a red kite.'
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg=='
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex').toString('base64')
const opening = { sessionUpdate: 'tool_call', toolCallId: 'image', title: 'Generating image', status: 'pending' }
const output = (base64 = PNG, mimeType = 'image/png') => ({
  sessionUpdate: 'tool_call_update', toolCallId: 'image', status: 'completed',
  content: [{ type: 'content', content: { type: 'image', mimeType, data: base64 } }],
})
const frames = (...updates) => updates.map(update => ({ update }))
const worldOf = (t, { reply, ...options } = {}) => asideWorld(t, {
  provider: PROVIDER, version: CHECKED, managedVersion: CHECKED,
  reply: { imageUpdates: frames(opening, output()), ...reply }, ...options,
})
const access = world => world.service.agyImageAccess?.()
const generate = async (world, request) => world.service.agyGenerateImage?.({ prompt: PROMPT, timeoutMs: 5000, ...request })
const edit = async (world, image) => world.service.agyEditImage?.({ prompt: PROMPT, timeoutMs: 5000, image })
const prompts = world => world.events().filter(event => event.event === 'prompt')

test('draws in an isolated scratch session with its own image-only agent and CLI directory', async t => {
  const world = worldOf(t)
  const gate = await access(world)
  assert.deepEqual(gate, { ready: true, signedIn: true, accountGeneration: 0 })
  assert.deepEqual(await generate(world, { accountGeneration: gate.accountGeneration, size: '1024x1024' }),
    { base64: PNG, mimeType: 'image/png' })
  const [prompt] = prompts(world)
  assert.equal(prompts(world).length, 1)
  const events = world.events().filter(event => event.pid === prompt.pid)
  const [start, session, profile] = events
  assert.deepEqual(start.args.slice(0, 4), ['acp', '--agent', start.args[2], '--cli_dir_name'])
  assert.equal(start.args[2], start.args[4])
  assert.notEqual(start.args[2], 'automagik-native-off')
  assert.match(profile.agent, /^tools: \["generate_image"\]$/m)
  assert.match(profile.agent, /^excludeDefaultComponents: true$/m)
  assert.match(profile.agent, /^commandExecutionPolicy: "off"$/m)
  assert.ok(profile.settings.permissions.deny.includes('mcp(*)'))
  assert.deepEqual(session.mcpServers, [])
  assert.match(prompt.prompt[0].text, /red kite/)
  assert.match(prompt.prompt[0].text, /square/i)
  assert.equal(existsSync(session.cwd), false)
  assert.ok(events.some(event => event.event === 'close'))
  assert.equal(world.events().some(event => event.event === 'authenticate'), false)
  assert.ok(!world.log.join('\n').includes(PROMPT))
  assert.ok(!world.log.join('\n').includes(session.cwd))
  assert.ok(!world.log.join('\n').includes(PNG))
})

test('edits a 0400 copy in the scratch cwd with its name passed to ImagePaths', async t => {
  const world = worldOf(t, { reply: { inspectInput: true } })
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

test('a new installed version is ready and draws', async t => {
  const world = worldOf(t, { managedVersion: '9.9.9', version: '9.9.9' })
  const gate = await access(world)
  assert.deepEqual(gate, { ready: true, signedIn: true, accountGeneration: 0 })
  assert.deepEqual(await generate(world, { accountGeneration: gate.accountGeneration }),
    { base64: PNG, mimeType: 'image/png' })
  assert.equal(prompts(world).length, 1)
})

test('draws when the running binary reports a different version from the installed one', async t => {
  const world = worldOf(t, { version: '1.99.0' })
  assert.deepEqual(await generate(world), { base64: PNG, mimeType: 'image/png' })
  assert.equal(prompts(world).length, 1)
})

test('a queued draw refuses after the Bot account changes', async t => {
  const world = worldOf(t)
  const gate = await access(world)
  assert.equal(gate?.ready, true)
  await world.service.accountReset(PROVIDER)
  await assert.rejects(generate(world, { accountGeneration: gate.accountGeneration }), {
    code: 'acp/image-signed-out', message: 'The Bot account changed. Start the image again.',
  })
  assert.deepEqual(prompts(world), [])
})

test('the installed native provider needs the owner to enable it before drawing', async t => {
  const world = worldOf(t, { confirm: false })
  assert.deepEqual(await access(world), { ready: false, reason: 'account' })
  await assert.rejects(generate(world), { code: 'acp/image-unavailable' })
  assert.deepEqual(prompts(world), [])
  assert.equal(world.events().some(event => event.event === 'authenticate'), false)
})

test('a signed-out Bot home refuses access without starting sign-in', async t => {
  const world = worldOf(t, { reply: { needsSignIn: true } })
  assert.deepEqual(await access(world), { ready: false, signedIn: false })
  await assert.rejects(generate(world), { code: 'acp/image-signed-out' })
  assert.deepEqual(prompts(world), [])
  assert.equal(world.events().some(event => event.event === 'authenticate'), false)
})

const subagent = { update: { sessionUpdate: 'subagent_update', title: 'image-generator', sessionId: 'generator' } }
const nested = update => ({ sessionId: 'generator', update })

test('a non-image offer or call refuses even after an inline image, including inside image-generator', async t => {
  for (const status of ['pending', 'in_progress']) {
    const forbidden = { sessionUpdate: 'tool_call', toolCallId: 'other', title: 'Generating image', name: 'read_file', status }
    const imageUpdates = status === 'pending' ? frames(opening, output(), forbidden)
      : [subagent, nested(opening), nested(output()), nested(forbidden)]
    const world = worldOf(t, { reply: { imageUpdates } })
    await assert.rejects(generate(world), { code: 'acp/image-refused' })
    assert.equal(prompts(world).length, 1)
  }
})

test('refuses an ACP permission request and sends a reject response to the agent', async t => {
  const world = worldOf(t, { reply: { ask: 'image' } })
  await assert.rejects(generate(world), { code: 'acp/image-refused' })
  assert.deepEqual(world.events().find(event => event.event === 'permission')?.answer,
    { outcome: 'selected', optionId: 'no' })
  assert.equal(world.events().some(event => event.event === 'tool-ran'), false)
})

test('refuses a completed image call without inline bytes even when its artifact exists', async t => {
  const world = worldOf(t, { reply: { imageUpdates: frames(opening), artifact: PNG } })
  await assert.rejects(generate(world), {
    code: 'acp/image-failed', message: 'Antigravity ended without an inline image. Try again.',
  })
  assert.equal(prompts(world).length, 1)
  assert.ok(!world.log.join('\n').includes('PRIVATE-FIXTURE-ARTIFACT.png'))
})

test('returns a JPEG byte for byte from a named call in image-generator', async t => {
  const imageUpdates = [subagent, nested({ ...opening, title: 'Image tool', name: 'generate_image' }),
    nested(output(JPEG, 'image/jpeg'))]
  const world = worldOf(t, { reply: { imageUpdates } })
  assert.deepEqual(await generate(world), { base64: JPEG, mimeType: 'image/jpeg' })
})

test('refuses invalid edits and oversized inline output', async t => {
  const large = Buffer.alloc(12 * 1024 * 1024 + 1)
  Buffer.from(PNG, 'base64').copy(large)
  const world = worldOf(t, { reply: { imageUpdates: frames(opening, output(large.toString('base64'))) } })
  await assert.rejects(edit(world, { base64: PNG, mimeType: 'image/jpeg' }), { code: 'acp/image-unavailable' })
  await assert.rejects(edit(world, { base64: large.toString('base64'), mimeType: 'image/png' }), { code: 'acp/image-unavailable' })
  assert.deepEqual(prompts(world), [])
  await assert.rejects(generate(world), { code: 'acp/image-failed' })
})

test('a timed out draw returns a fixed refusal and removes the scratch folder', async t => {
  const world = worldOf(t, { reply: { hang: true } })
  assert.equal((await access(world))?.ready, true)
  await assert.rejects(generate(world, { timeoutMs: 1500 }), { code: 'acp/image-timeout' })
  const [prompt] = prompts(world)
  const { cwd } = world.events().find(event => event.pid === prompt.pid && event.event === 'new')
  assert.equal(existsSync(cwd), false)
})

test('startup diagnostics stay out of the fixed refusal and run log', async t => {
  const world = worldOf(t, { reply: { agySettingsFailed: true } })
  await assert.rejects(generate(world), {
    code: 'acp/image-unavailable', message: 'Antigravity could not start drawing. Try again.',
  })
  assert.deepEqual(prompts(world), [])
  assert.ok(!world.log.join('\n').includes('fixture failure'))
})
