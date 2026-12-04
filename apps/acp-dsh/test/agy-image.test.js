import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { KILL_AFTER_MS } from '../src/host/acp.js'
import { dirname, join } from 'node:path'
import { asideWorld } from './fixtures/aside-world.mjs'

const CHECKED = '1.5.15'
const PROVIDER = 'acp-antigravity'
const PROMPT = 'PRIVATE-FIXTURE-PROMPT: draw a red kite.'
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg=='
const SECOND_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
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
const generate = async (world, request) => world.service.agyGenerateImage?.({ prompt: PROMPT, ...request })
const edit = async (world, image) => world.service.agyEditImage?.({ prompt: PROMPT, image })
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
  const stderr = t.mock.method(console, 'error', () => {})
  const world = worldOf(t, { reply: { ask: 'image' } })
  await assert.rejects(generate(world), { code: 'acp/image-refused' })
  assert.deepEqual(world.events().find(event => event.event === 'permission')?.answer,
    { outcome: 'selected', optionId: 'no' })
  assert.equal(world.events().some(event => event.event === 'tool-ran'), false)
  const lines = stderr.mock.calls.map(call => call.arguments[0]).filter(line => line.startsWith('Antigravity image draw:'))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /; denied: yes; denied by: host; failed: none;/)
})

test('returns the image a completed call saved in its own folder', async t => {
  const world = worldOf(t, { reply: { imageUpdates: frames(opening), artifact: PNG } })
  assert.deepEqual(await generate(world), { base64: PNG, mimeType: 'image/png' })
  assert.equal(prompts(world).length, 1)
  const [{ pid }] = prompts(world)
  assert.equal(existsSync(world.events().find(row => row.pid === pid && row.event === 'new').cwd), false)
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

test('a cancelled draw returns a fixed refusal and removes the scratch folder', async t => {
  const world = worldOf(t, { reply: { hang: true } })
  assert.equal((await access(world))?.ready, true)
  const controller = new AbortController()
  const drawing = generate(world, { signal: controller.signal })
  const stopped = assert.rejects(drawing, { code: 'acp/image-stopped' })
  try { await until(() => prompts(world).length) } finally { controller.abort() }
  await stopped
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


async function until(predicate, ms = 5000) {
  const deadline = Date.now() + ms
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'the Antigravity run did not reach the expected state')
    await delay(15)
  }
}

test('an Antigravity draw arms no timer of 100 s or more', async t => {
  const world = worldOf(t)
  // The catalog has its own bounded startup and sign-in probe before drawing can begin.
  assert.equal((await access(world))?.ready, true)
  const deadline = t.mock.method(AbortSignal, 'timeout')
  const timer = t.mock.method(globalThis, 'setTimeout')
  await generate(world)
  assert.ok(deadline.mock.calls.every(call => call.arguments[0] < 100_000))
  assert.ok(timer.mock.calls.every(call => call.arguments[1] < 100_000))
})

for (const stopped of [true, false]) {
  const title = stopped ? 'cancel kills the Antigravity run’s tree and removes cwd, profile and agent file'
    : 'an error kills the Antigravity run’s tree'
  test(title, { skip: !['linux', 'darwin'].includes(process.platform) }, async t => {
    const world = worldOf(t, { reply: { child: true, hang: stopped, ...(stopped ? {} : { imageUpdates: frames(opening,
      { sessionUpdate: 'tool_call_update', toolCallId: 'image', status: 'failed' }) }) } })
    const controller = new AbortController()
    const drawing = generate(world, { signal: controller.signal })
    const rejected = assert.rejects(drawing, { code: stopped ? 'acp/image-stopped' : 'acp/image-failed' })
    if (stopped) {
      try { await until(() => world.events().filter(row => row.event === 'child').length === 2) }
      finally { controller.abort() }
    }
    await rejected
    const [{ pid }] = prompts(world)
    const trace = world.events()
    const children = trace.filter(row => row.event === 'child').map(row => row.pid)
    assert.equal(children.length, 2)
    await until(() => [pid, ...children].every(pid => {
      try { process.kill(pid, 0); return false } catch (error) {
        assert.equal(error.code, 'ESRCH')
        return true
      }
    }), KILL_AFTER_MS + 2000)
    const { cwd } = trace.find(row => row.pid === pid && row.event === 'start')
    const { settingsFile, agentFile } = trace.find(row => row.pid === pid && row.event === 'agy-off')
    for (const path of [cwd, dirname(settingsFile), agentFile]) assert.equal(existsSync(path), false)
  })
}

test('an Antigravity draw runs on the chosen model and effort', async t => {
  const world = worldOf(t, { start: 'default', reply: { models: ['default', 'gemini-test'] } })
  assert.deepEqual(await generate(world, { model: 'gemini-test', effort: 'high' }), { base64: PNG, mimeType: 'image/png' })
  const [{ pid }] = prompts(world)
  assert.deepEqual(world.events().filter(row => row.pid === pid && ['config', 'prompt'].includes(row.event))
    .map(({ event, configId, value }) => [event, configId, value]), [
    ['config', 'model', 'gemini-test'], ['config', 'thought_level', 'high'], ['prompt', undefined, undefined],
  ])
})

test('Antigravity refuses a model it does not offer before the prompt', async t => {
  const world = worldOf(t, { start: 'default', reply: { models: ['default', 'gemini-test'] } })
  await assert.rejects(generate(world, { model: 'gemini-missing' }), { code: 'acp/image-unavailable' })
  assert.deepEqual(prompts(world), [])
  const trace = world.events()
  const { pid } = trace.find(row => row.event === 'agy-off')
  const session = trace.find(row => row.pid === pid && row.event === 'new')
  assert.equal(existsSync(session.cwd), false)
})

function artifactWorld(t, artifactAt) {
  const world = worldOf(t)
  world.setReply({ imageUpdates: frames(opening), artifact: PNG, artifactAt, outside: world.dir })
  return world
}

function assertArtifactCleanup(world) {
  const [{ pid }] = prompts(world)
  const trace = world.events().filter(row => row.pid === pid)
  const { agentFile, settingsFile } = trace.find(row => row.event === 'agy-off')
  const { cwd } = trace.find(row => row.event === 'new')
  const { sessionFolder } = trace.find(row => row.event === 'artifact')
  for (const path of [agentFile, dirname(settingsFile), cwd, sessionFolder]) assert.equal(existsSync(path), false, path)
}

test('returns the image Antigravity saved in this run’s profile or session folder, then removes both', async t => {
  for (const placement of ['profile', 'brain']) {
    const world = artifactWorld(t, placement)
    assert.deepEqual(await generate(world), { base64: PNG, mimeType: 'image/png' })
    assertArtifactCleanup(world)
  }
})

test('refuses a saved file outside the run, a link, another session’s folder, a non-image or an oversized file', async t => {
  for (const placement of ['outside', 'link', 'other-session', 'text', 'large']) {
    if (placement === 'link' && process.platform === 'win32') continue
    const world = artifactWorld(t, placement)
    await assert.rejects(generate(world), { code: 'acp/image-failed' })
    assertArtifactCleanup(world)
    const artifact = world.events().find(row => row.event === 'artifact')
    if (placement === 'outside' || placement === 'other-session' || placement === 'link') {
      const untouched = placement === 'link' ? join(world.dir, 'PRIVATE-FIXTURE-TARGET.png') : artifact.path
      assert.equal(readFileSync(untouched).toString('base64'), PNG)
    }
  }
})

test('a saved-file draw writes one trace line with counts and no private text', async t => {
  const stderr = t.mock.method(console, 'error', () => {})
  const lines = () => stderr.mock.calls.map(call => call.arguments[0]).filter(line => line.startsWith('Antigravity image draw:'))
  const world = artifactWorld(t, 'cwd')
  await generate(world)
  assert.equal(lines().length, 1)
  const [line] = lines()
  assert.match(line, /^Antigravity image draw: done; model default, effort default; calls: 1 "Generating image" \(completed 1, failed 0, kinds other×1\); content: text×1 image×0; saved file: cwd; rawOutput: object; messages: text×1; found: field; files: brain 0, profile 0, cwd 0; denied: no; denied by: none; failed: none; spawn→prompt [\d.]+ s, prompt→end [\d.]+ s; cleanup: ok$/)
  for (const secret of [PROMPT, 'Generated image is saved at', 'PRIVATE-FIXTURE-ARTIFACT.png', world.dir, PNG]) {
    assert.ok(!line.includes(secret))
  }
  const outside = artifactWorld(t, 'outside')
  await assert.rejects(generate(outside), { code: 'acp/image-failed' })
  assert.equal(lines().length, 2)
  assert.match(lines()[1], /^Antigravity image draw: failed; .*saved file: outside;/)

  const cancelled = worldOf(t, { reply: { hang: true } })
  const controller = new AbortController()
  const drawing = generate(cancelled, { signal: controller.signal })
  const stopped = assert.rejects(drawing, { code: 'acp/image-stopped' })
  try { await until(() => prompts(cancelled).length) } finally { controller.abort() }
  await stopped
  assert.equal(lines().length, 3)
  assert.match(lines()[2], /^Antigravity image draw: stopped;/)
})

test('a failed generate_image call with a permission text is traced as denied', async t => {
  const stderr = t.mock.method(console, 'error', () => {})
  const world = worldOf(t, { reply: { imageUpdates: frames(opening, {
    sessionUpdate: 'tool_call_update', toolCallId: 'image', status: 'failed', rawOutput: 'Permission denied on PRIVATE-PATH',
  }) } })
  await assert.rejects(generate(world), { code: 'acp/image-failed' })
  const lines = stderr.mock.calls.map(call => call.arguments[0]).filter(line => line.startsWith('Antigravity image draw:'))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /failed 1, .*denied: yes;/)
  assert.match(lines[0], /; denied by: agent; failed: permission×1;/)
  assert.doesNotMatch(lines[0], /PRIVATE-PATH/)
})

test('a failed edit counts fixed reasons once per call without treating provider refusals as permission denials', async t => {
  const stderr = t.mock.method(console, 'error', () => {})
  const updateCall = (toolCallId, status, output) => ({
    sessionUpdate: 'tool_call_update', toolCallId, status, ...output,
  })
  const content = text => [{ type: 'content', content: { type: 'text', text } }]
  const world = worldOf(t, { reply: { chunks: ['PRIVATE-MESSAGE: Permission denied'], imageUpdates: frames(
    ...['image', 'quota', 'safety', 'missing', 'unknown'].map(toolCallId => ({ ...opening, toolCallId })),
    updateCall('image', 'completed'),
    updateCall('quota', 'in_progress', { rawOutput: { error: { code: 429, status: 'RESOURCE_EXHAUSTED',
      message: 'PRIVATE-QUOTA: permission denied' } } }),
    updateCall('quota', 'failed', { rawOutput: 'Permission denied. PRIVATE-QUOTA' }),
    updateCall('quota', 'failed'),
    updateCall('safety', 'failed', { content: content('PRIVATE-SAFETY: not allowed by the safety policy') }),
    updateCall('missing', 'failed', { content: content('Reference file not found: /PRIVATE-PATH') }),
    updateCall('unknown', 'failed', { rawOutput: 'Request denied for an unknown reason. PRIVATE-UNKNOWN' }),
  ) } })
  await assert.rejects(edit(world, { base64: PNG, mimeType: 'image/png' }), { code: 'acp/image-failed' })
  const lines = stderr.mock.calls.map(call => call.arguments[0]).filter(line => line.startsWith('Antigravity image draw:'))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /completed 1, failed 4,/)
  assert.match(lines[0], /; denied: no; denied by: none; failed: quota×1 safety×1 missing input×1 other×1;/)
  assert.doesNotMatch(lines[0], /PRIVATE-|RESOURCE_EXHAUSTED/)
})

test('an agent permission failure still prevents output recovery after a completed call', async t => {
  const world = worldOf(t, { reply: { imageUpdates: frames(opening, output(),
    { ...opening, toolCallId: 'second' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'second', status: 'failed',
      rawOutput: { error: { code: 'PERMISSION_DENIED' } } },
  ) } })
  await assert.rejects(generate(world), { code: 'acp/image-failed' })
})

test('the profile and the prompt no longer ask for an inline image', async t => {
  const world = worldOf(t)
  await generate(world)
  assert.doesNotMatch(world.events().find(row => row.event === 'agy-off').agent, /inline/)
  assert.doesNotMatch(prompts(world)[0].prompt[0].text, /inline/)
})

test('an empty completion update preserves an earlier inline image', async t => {
  const world = worldOf(t, { reply: { imageUpdates: frames(opening, { ...output(), status: 'in_progress' },
    { ...output(), content: [] }) } })
  assert.deepEqual(await generate(world), { base64: PNG, mimeType: 'image/png' })
})

test('a completed call can return a field URI, a split message, or one new file', async t => {
  for (const channel of ['field', 'message', 'scan']) {
    const world = worldOf(t, { reply: { imageUpdates: frames(opening), artifact: PNG,
      artifactAt: 'profile', artifactChannel: channel, chunks: [] } })
    const result = await generate(world)
    assert.deepEqual(result, { base64: PNG, mimeType: 'image/png' })
  }
})

test('a completed call recovers an image from only a savedPath field', async t => {
  const stderr = t.mock.method(console, 'error', () => {})
  const world = worldOf(t, { reply: { imageUpdates: frames(opening), artifact: PNG,
    artifactAt: 'cwd', artifactChannel: 'savedPath', chunks: [] } })
  assert.deepEqual(await generate(world), { base64: PNG, mimeType: 'image/png' })
  const lines = stderr.mock.calls.map(call => call.arguments[0]).filter(line => line.startsWith('Antigravity image draw:'))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /saved file: cwd; rawOutput: object; messages: text×0; found: field; files: brain 0, profile 0, cwd 0;/)
  assertArtifactCleanup(world)
})

const scanPair = {
  imageUpdates: frames(opening), artifact: PNG, secondArtifact: SECOND_PNG,
  artifactAt: 'brain', artifactChannel: 'scan-pair',
}

test('fallback takes the newest owned image after two completed calls and breaks time ties by path', async t => {
  const stderr = t.mock.method(console, 'error', () => {})
  for (const artifactTie of [false, true]) {
    const world = worldOf(t, { reply: { ...scanPair, artifactTie } })
    const result = await generate(world)
    assert.equal(result.mimeType, 'image/png')
    assert.ok(result.base64 === (artifactTie ? PNG : SECOND_PNG))
    assertArtifactCleanup(world)
  }
  const lines = stderr.mock.calls.map(call => call.arguments[0]).filter(line => line.startsWith('Antigravity image draw:'))
  assert.equal(lines.length, 2)
  for (const line of lines) {
    assert.match(line, /calls: 2 "Generating image" \(completed 2, failed 0, kinds other×2\)/)
    assert.match(line, /rawOutput: none; messages: text×1; found: scan:brain; files: brain 2, profile 0, cwd 0;/)
    assert.match(line, /cleanup: ok$/)
    assert.doesNotMatch(line, /PRIVATE-FIXTURE-ARTIFACT|second\.png/)
  }
})

test('an edit cannot echo its input and an unfinished prompt cannot recover scanned files', async t => {
  const echo = worldOf(t, { reply: { imageUpdates: [], echoInput: true } })
  await assert.rejects(edit(echo, { base64: PNG, mimeType: 'image/png' }), { code: 'acp/image-failed' })
  const unfinished = worldOf(t, { reply: { ...scanPair, stopReason: 'max_tokens' } })
  await assert.rejects(generate(unfinished), { code: 'acp/image-failed' })
  assertArtifactCleanup(unfinished)
})

test('an inline image does not override a reported outside or other-session path', async t => {
  for (const artifactAt of ['outside', 'other-session']) {
    const world = worldOf(t)
    world.setReply({ imageUpdates: frames(opening, output()), artifact: PNG, artifactAt, outside: world.dir })
    await assert.rejects(generate(world), { code: 'acp/image-failed' })
    const { path } = world.events().find(row => row.event === 'artifact')
    assert.ok(readFileSync(path).toString('base64') === PNG)
    assertArtifactCleanup(world)
  }
})

test('an edit refuses an alias of its input and leaves a pre-existing brain folder untouched', async t => {
  const echo = worldOf(t, { reply: { imageUpdates: [], echoInput: 'alias' } })
  await assert.rejects(edit(echo, { base64: PNG, mimeType: 'image/png' }), { code: 'acp/image-failed' })
  const world = artifactWorld(t, 'brain')
  const brain = join(world.dir, 'homes', 'antigravity', '.gemini', 'antigravity-cli', 'brain', 'aside-fixture')
  mkdirSync(brain, { recursive: true })
  const marker = join(brain, 'preserve')
  writeFileSync(marker, 'existing data')
  await assert.rejects(generate(world), { code: 'acp/image-failed' })
  assert.equal(readFileSync(marker, 'utf8'), 'existing data')
  assert.equal(world.events().find(row => row.event === 'artifact').sessionFolder, brain)
})
