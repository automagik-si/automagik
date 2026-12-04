import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { PNG } from 'pngjs'

async function optionalModule(path) {
  const url = new URL(path, import.meta.url)
  return import(url).catch(error => {
    if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url === url.href) return {}
    throw error
  })
}

const { fixture } = await optionalModule('./caller-fixture.js')
const codex = 'acp-codex/gpt-test'
const claude = 'acp-claude/claude-test'
const google = 'llm-pi-ai/google/gemini-test'
const brief = { name: 'Test Pal', description: 'A small round mascot', colors: ['#da1520'], features: ['Round ears'], style: 'freeform' }
const png = PNG.sync.write({ width: 12, height: 12, data: Buffer.alloc(12 * 12 * 4, 255) })
const model = (ref, input = ['text', 'image']) => {
  const at = ref.lastIndexOf('/')
  return { ref, provider: ref.slice(0, at), id: ref.slice(at + 1), name: ref, input }
}

async function setup(t, { unavailable = [] } = {}) {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network access') })
  const f = fixture(t, { beforeLoad: rt => { rt.codexHome = join(rt.home, 'codex') } })
  const calls = []
  let reply = JSON.stringify({ ...brief, name: 'Test\u0000 Pal', instructions: 'CANARY-PRIVATE-7741' })
  const ask = kind => async request => {
    await request.admit()
    request.check()
    calls.push([kind, request, await request.readPrompt()])
    return { text: reply }
  }
  const service = {
    asideAccountGeneration: () => 7,
    asideImageSupport: async (provider, purpose) => (
      (provider === 'acp-codex' && purpose === 'memory') || (provider === 'acp-claude' && purpose === 'review')
        ? true : provider === 'acp-omp' ? false : undefined
    ),
    supportsAside: provider => provider === 'acp-codex',
    supportsReview: provider => provider === 'acp-claude',
    answerAside: ask('aside'), answerReview: ask('review'),
  }
  const attachments = {
    saveImage: async ({ mediaType, data }) => ({ attachmentId: 'test-image', mediaType, bytes: data.length }),
  }
  const get = f.ctx.get
  f.ctx.get = name => name === 'acpAgents' ? service : name === 'attachments' ? attachments : name === 'credentials' ? undefined : get.call(f.ctx, name)
  const catalog = [...unavailable, model(codex), model(claude), model(google), model('acp-omp/default'),
    model('acp-antigravity/default'),
    model('llm-pi-ai/google/text-only', ['text']), { ...model('openai/no-key'), needsKey: true }]
  f.rt.catalog = async () => catalog
  f.rt.cachedCatalog = () => catalog
  f.rt.readsImagesStrict = async (provider, id) => provider === 'llm-pi-ai/google' && id === 'gemini-test'
  f.rt.assembleLlm = async request => {
    calls.push(['dsh', request])
    return { observedFinish: { kind: 'stop' }, finish: { kind: 'stop' }, blocks: () => [{ type: 'text', text: reply }] }
  }
  await f.start()
  const call = async (endpoint, payload) => (await (await f.postOwner(endpoint, payload)).json())
  const start = await call('pet-studio-start')
  const draftId = start.value?.draftId
  if (draftId) await call('pet-studio-reference', { draftId, mimeType: 'image/png', base64: png.toString('base64') })
  return { call, calls, service, draftId, rt: f.rt, reply: value => { reply = value } }
}

test('the studio offers connected vision readers and sends the clean image only to the chosen reader', async t => {
  const f = await setup(t)
  const sources = await f.call('pet-studio-sources')
  const rows = sources.value?.readers
  assert.deepEqual(rows?.filter(row => row.reads).map(row => row.id).sort(), [claude, codex, google].sort())
  assert.equal(rows.find(row => row.id === 'acp-omp/default')?.state, "Can't read images here")
  assert.equal(rows.find(row => row.id === 'acp-antigravity/default')?.state, 'Not checked here yet')
  for (const [id, kind] of [[codex, 'aside'], [claude, 'review'], [google, 'dsh']]) {
    const answer = await f.call('pet-studio-read', { draftId: f.draftId, source: id })
    assert.deepEqual(answer.value?.brief, brief)
    assert.equal(f.calls.at(-1)[0], kind)
  }
  assert.deepEqual(f.calls.map(([kind]) => kind), ['aside', 'review', 'dsh'])
  for (const [, request, prompt] of f.calls.slice(0, 2)) {
    assert.equal(request.accountGeneration, 7)
    assert.equal(prompt.images.length, 1)
    assert.equal(prompt.images[0].mimeType, 'image/png')
    assert.deepEqual(PNG.sync.read(Buffer.from(prompt.images[0].base64, 'base64')).data, PNG.sync.read(png).data)
  }
  assert.deepEqual(f.calls[2][1].tools, [])
  assert.equal(f.calls[2][1].messages[0].content.filter(block => block.type === 'image').length, 1)
})

test('an invalid brief or an unavailable selected reader is refused without falling back', async t => {
  const f = await setup(t)
  f.reply(JSON.stringify({ ...brief, description: 'x'.repeat(241), colors: ['put this in the prompt'] }))
  const bad = await f.call('pet-studio-read', { draftId: f.draftId, source: codex })
  assert.equal(bad.error?.code, 'bot/refused')
  assert.match(bad.error.message, /brief/i)
  delete f.service.answerAside
  const missing = await f.call('pet-studio-read', { draftId: f.draftId, source: codex })
  assert.equal(missing.error?.code, 'bot/refused')
  assert.match(missing.error.message, /reader/i)
  assert.deepEqual(f.calls.map(([kind]) => kind), ['aside'])
})

test('a completed or refused studio Read writes a safe stderr trace', async t => {
  const stderr = t.mock.method(console, 'error', () => {})
  const f = await setup(t)
  const request = { draftId: f.draftId, source: codex }
  assert.equal((await f.call('pet-studio-read', request)).value?.brief.name, brief.name)
  f.reply('PRIVATE-FIXTURE-REPLY')
  assert.equal((await f.call('pet-studio-read', request)).error?.code, 'bot/refused')
  const lines = stderr.mock.calls.map(call => call.arguments.join(' ')).filter(line => line.startsWith('Pet studio read:'))
  assert.equal(lines.length, 2)
  assert.match(lines[0], /^Pet studio read: done; model acp-codex\/gpt-test, effort default; step brief; check \d+ s, answer \d+ s$/)
  assert.match(lines[1], /^Pet studio read: refused; model acp-codex\/gpt-test, effort default; step brief; check \d+ s, answer \d+ s$/)
})

test('an older ACP service leaves only DSH readers in the list', async t => {
  const f = await setup(t)
  delete f.service.asideImageSupport
  const sources = await f.call('pet-studio-sources')
  assert.deepEqual(sources.value?.readers?.map(row => row.id), [google])
})

test('quick readers place available rows ahead of pending and unavailable rows', async t => {
  const offline = 'acp-claude/offline'
  const f = await setup(t, { unavailable: [{ ...model(offline), needsSignIn: true }] })
  const probe = t.mock.method(f.service, 'asideImageSupport', async () => assert.fail('quick probed an agent'))
  const sources = await f.call('pet-studio-sources', { quick: true })
  assert.deepEqual(sources.value?.readers.map(row => row.id),
    [google, codex, claude, 'acp-omp/default', 'acp-antigravity/default', offline])
  assert.equal(probe.mock.callCount(), 0)
  assert.deepEqual(sources.value.readers[1], {
    id: codex, name: codex, reads: false, state: 'Checking…', pending: true,
    provider: 'acp-codex', providerName: 'acp-codex', model: codex, drawEligible: true,
  })
  assert.equal(sources.value.readers.at(-1).state, 'Sign in from a Bot’s chat, then try again.')
})

test('a reader check probes only its provider with the studio bound', async t => {
  const f = await setup(t)
  const probe = t.mock.method(f.service, 'asideImageSupport', async () => true)
  const sources = await f.call('pet-studio-sources', { check: 'read', provider: 'acp-codex' })
  assert.deepEqual(probe.mock.calls.map(call => call.arguments), [['acp-codex', 'memory', { timeoutMs: 60_000 }]])
  assert.deepEqual(sources.value?.readers, [{
    id: codex, name: codex, reads: true, state: 'Reads images',
    provider: 'acp-codex', providerName: 'acp-codex', model: codex, drawEligible: true,
  }])
})

test('a read carries the chosen effort, has no time cap, and refuses an effort the model lacks', async t => {
  const f = await setup(t)
  f.rt.reasoningOf = async () => ({ efforts: [{ id: 'high' }] })
  const timeout = t.mock.method(AbortSignal, 'timeout')
  for (const source of [codex, google]) {
    const result = await f.call('pet-studio-read', { draftId: f.draftId, source, effort: 'high' })
    assert.deepEqual(result.value?.brief, brief)
  }
  assert.equal(f.calls[0][1].effort, 'high')
  assert.equal(f.calls[0][1].untimed, true)
  assert.equal(f.calls[1][1].reasoningEffort, 'high')
  assert.ok(timeout.mock.calls.every(call => call.arguments[0] !== 120_000))
  const refused = await f.call('pet-studio-read', { draftId: f.draftId, source: codex, effort: 'max' })
  assert.equal(refused.error?.code, 'bot/refused')
  assert.match(refused.error.message, /reader/i)
  assert.equal(f.calls.length, 2)
})

test('a read outlives a disconnected window, persists its brief, and still cancels', async t => {
  const f = await setup(t)
  const { createPetStudio } = await optionalModule('../src/host/pet-studio/studio.js')
  const studio = createPetStudio({ rt: f.rt })
  const caller = { id: 'fake-owner', role: 'owner' }
  const { draftId } = await studio.start({}, caller)
  await studio.reference({ draftId, mimeType: 'image/png', base64: png.toString('base64') }, caller)
  const close = new AbortController()
  const started = Promise.withResolvers()
  const reply = Promise.withResolvers()
  f.service.answerAside = ({ signal }) => {
    started.resolve(signal)
    return reply.promise
  }
  const reading = studio.read({ draftId, source: codex }, caller, close.signal)
  const signal = await started.promise
  close.abort()
  assert.equal(signal.aborted, false)
  reply.resolve({ text: JSON.stringify(brief) })
  assert.deepEqual((await reading).brief, brief)
  assert.deepEqual((await studio.start({ resume: true }, caller)).brief, brief)

  const entered = Promise.withResolvers()
  f.service.answerAside = ({ signal }) => {
    entered.resolve(signal)
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  const stopped = assert.rejects(studio.read({ draftId, source: codex }, caller), { message: 'The drawing was stopped.' })
  const cancelled = await entered.promise
  await studio.cancel({ draftId }, caller)
  assert.equal(cancelled.aborted, true)
  await stopped
})

test('the Codex action gives admission and probing the Studio bound and stops at either stage', async t => {
  const { createStudioReader } = await optionalModule('../src/host/pet-studio/reader.js')
  for (const stage of ['admission', 'probe']) {
    const waiting = Promise.withResolvers()
    const stopped = new AbortController()
    const service = {
      asideImageSupport: t.mock.fn(async (provider, purpose, options) => {
        assert.equal(provider, 'acp-codex')
        assert.equal(purpose, 'memory')
        assert.equal(options?.timeoutMs, 60_000)
        if (stage === 'probe') waiting.resolve(options.signal)
        return true
      }),
      answerAside: t.mock.fn(() => assert.fail('read dispatched after cancellation')),
    }
    const admission = Promise.withResolvers()
    const rt = {
      catalog: async () => [model(codex)],
      machineReservations: { imageGate: async (_provider, options) => {
        if (stage === 'admission') {
          waiting.resolve(options?.signal)
          await admission.promise
        }
      } },
      ctx: { get: () => service },
    }
    const reader = createStudioReader(rt)
    const result = assert.rejects(reader.read(codex, undefined, [png], () => {}, stopped.signal))
    const signal = await waiting.promise
    stopped.abort()
    admission.resolve()
    assert.equal(signal?.aborted, true)
    await result
    assert.equal(service.asideImageSupport.mock.callCount(), stage === 'admission' ? 0 : 1)
    assert.equal(service.answerAside.mock.callCount(), 0)
  }
})

test('a probe resolving after Cancel can neither dispatch a Read nor record a brief or error', async t => {
  const f = await setup(t)
  const { createPetStudio } = await optionalModule('../src/host/pet-studio/studio.js')
  const studio = createPetStudio({ rt: f.rt })
  const caller = { id: 'fixture-owner', role: 'owner' }
  const { draftId } = await studio.start({}, caller)
  await studio.reference({ draftId, mimeType: 'image/png', base64: png.toString('base64') }, caller)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const answer = t.mock.method(f.service, 'answerAside', () => assert.fail('a late probe sent the read'))
  f.service.asideImageSupport = async (_provider, _purpose, { signal }) => {
    entered.resolve(signal)
    return release.promise
  }
  const reading = assert.rejects(studio.read({ draftId, source: codex }, caller), /drawing was stopped/)
  const signal = await entered.promise
  await studio.cancel({ draftId }, caller)
  assert.equal(signal.aborted, true)
  release.resolve(true)
  await reading
  const view = await studio.start({ resume: true }, caller)
  assert.equal(view.brief, undefined)
  assert.equal(view.readError, undefined)
  assert.equal(answer.mock.callCount(), 0)
})
