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
  f.rt.catalog = async () => [...unavailable, model(codex), model(claude), model(google), model('acp-omp/default'),
    model('acp-antigravity/default'),
    model('llm-pi-ai/google/text-only', ['text']), { ...model('openai/no-key'), needsKey: true }]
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
  return { call, calls, service, draftId, reply: value => { reply = value } }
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
    provider: 'acp-codex', providerName: 'acp-codex', model: codex,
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
    provider: 'acp-codex', providerName: 'acp-codex', model: codex,
  }])
})
