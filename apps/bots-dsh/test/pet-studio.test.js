import assert from 'node:assert/strict'
import { mkdtemp, mkdir, open, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { PNG } from 'pngjs'

async function optionalModule(path) {
  const url = new URL(path, import.meta.url)
  return import(url).catch(error => {
    if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url === url.href) return {}
    throw error
  })
}

const { createImageGen, OPENAI_RECORD, OPENAI_IMAGES, OPENAI_EDITS } = await optionalModule('../src/host/imagegen.js')
const { createPets } = await optionalModule('../src/host/pets.js')
const { createPetStudio, composeInWorker, DRAFT_LIMITS } = await optionalModule('../src/host/pet-studio/studio.js')
const references = await optionalModule('../src/host/pet-studio/references.js')

const DAY = 24 * 60 * 60 * 1000
const canary = 'CANARY-PRIVATE-7741'
const image = PNG.sync.write({ width: 24, height: 24, data: Buffer.alloc(24 * 24 * 4, 152) })
const base64 = image.toString('base64')
const local = { id: 'test-owner', role: 'owner' }
const deniedNetwork = () => { throw new Error('Unexpected network access') }

async function fakeHost(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bt-pet-studio-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const codexHome = join(root, 'codex')
  const builtinDir = join(root, 'builtin')
  await Promise.all([home, workspace, codexHome, builtinDir].map(dir => mkdir(dir)))
  const state = {
    access: { ready: true, signedIn: true, accountGeneration: 7 },
    record: undefined,
    google: undefined,
    env: undefined,
    grant: undefined,
    held: undefined,
    pending: 0,
    generation: 1,
    at: Date.now(),
  }
  const calls = [], warned = []
  const service = {
    imageAccess: async () => state.access,
    status: async () => ({ agents: ['acp-codex', 'acp-claude', 'acp-antigravity', 'acp-omp', 'acp-hermes']
      .map(id => ({ id, installed: true, signedIn: true })) }),
    generateImage: async fields => { calls.push(['codex', 'draw', fields]); return { base64 } },
    editImage: async fields => { calls.push(['codex', 'edit', fields]); return { base64 } },
  }
  const reservation = {
    imageGate: async () => state.held,
    held: () => state.held,
    workStarted: () => {
      state.pending++
      return () => { state.pending-- }
    },
  }
  const get = options.fetch && (async (url, request) => {
    calls.push(['openai', url, request])
    return options.fetch(url, request)
  })
  const warn = (...args) => warned.push(args)
  const credentials = {
    readRecord: async id => id === OPENAI_RECORD ? state.record : id === 'llm-pi-ai/google' ? state.google : state.grant,
    resolve: async () => state.env,
  }
  const images = createImageGen({
    credentials: () => state.record || state.google || state.env || state.grant ? credentials : undefined,
    codex: () => service, reservation: () => reservation, folder: () => workspace,
    fetch: get || deniedNetwork, warn,
  })
  const pets = createPets({ home, codexHome, builtinDir, fetch: deniedNetwork, warn })
  const catalog = [
      { provider: 'llm-pi-ai/google', providerName: 'Google', via: 'key' },
      { provider: 'llm-pi-ai/google', providerName: 'Google', via: 'key' },
      { provider: 'llm-pi-ai/deepseek', providerName: 'DeepSeek', needsKey: true },
      { provider: 'llm-pi-ai/openai-codex', providerName: 'ChatGPT', via: 'sign-in' },
  ]
  const rt = {
    home, images, ctx: { get: name => name === 'acpAgents' ? service : undefined }, machineReservations: reservation,
    catalog: async () => catalog, cachedCatalog: () => catalog,
    teamGeneration: () => state.generation,
    sameTeam: generation => generation === state.generation,
    readOnly: () => undefined,
    warn,
  }
  const studio = createPetStudio?.({
    rt, pets, now: () => state.at, platform: options.platform || 'linux', timeoutSignal: options.timeoutSignal,
  })
  return { state, studio, images, pets, service, rt, home, workspace, codexHome, calls, warned }
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

async function progress(host, draftId, jobId) {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const result = await host.studio.progress({ draftId, jobId }, local)
    if (['done', 'failed', 'cancelled'].includes(result.phase)) return result
    await setImmediate()
  }
  assert.fail('The job never reached a terminal phase')
}

const start = async host => (await host.studio?.start({}, local))?.draftId
const draw = (host, draftId, source = 'acp-codex', options = {}) =>
  host.studio.draw({ draftId, source, step: 'concepts', count: 1, prompt: 'A test pet', ...options }, local)
const response = () => Response.json({ data: [{ b64_json: base64 }] })
const fakeKey = key => ({ kind: 'api-key', key })
const absent = async path => stat(path).then(() => false, error => error.code === 'ENOENT')

const ownerSources = JSON.parse(await readFile(new URL('./fixtures/pet-studio-owner-sources.json', import.meta.url)))
const drawCheck = provider => ({ check: 'draw', provider })
const ownerCatalog = () => ownerSources.models.map(model => ({
  ...model, ref: model.provider + '/' + model.id,
  providerName: ownerSources.drawers.find(row => row.id === model.provider).name,
}))

async function ownerHost(t, options) {
  const host = await fakeHost(t, options)
  host.rt.catalog = async () => ownerCatalog()
  host.rt.cachedCatalog = ownerCatalog
  host.rt.readsImagesStrict = async (provider, id) => provider === 'deepseek-official' && id === 'deepseek-flash'
  Object.assign(host.service, {
    status: async () => ({ agents: ownerSources.drawers.filter(row => row.id.startsWith('acp-'))
      .map(row => ({ id: row.id, signedIn: true })) }),
    agyImageAccess: async () => ({ ready: true, signedIn: true }),
    agyGenerateImage: deniedNetwork, agyEditImage: deniedNetwork,
    answerAside: deniedNetwork, answerReview: deniedNetwork,
    asideImageSupport: async provider => ownerSources.asideImageSupport[provider] ?? undefined,
  })
  return host
}

test('quick sources answer without waiting for any CLI checks', { timeout: 1_000 }, async t => {
  const host = await ownerHost(t)
  const never = () => new Promise(() => {})
  const probes = ['imageAccess', 'agyImageAccess', 'asideImageSupport'].map(name => t.mock.method(host.service, name, never))
  const started = performance.now()
  const view = await host.studio.sources({ quick: true }, local)
  assert.ok(performance.now() - started < 500)
  assert.deepEqual(probes.map(probe => probe.mock.callCount()), [0, 0, 0])
  assert.deepEqual(view.sources.filter(row => row.pending).map(row => row.id), ['acp-codex', 'acp-antigravity'])
  assert.deepEqual(view.readers.filter(row => row.reads).map(row => row.id), ['deepseek-official/deepseek-flash'])
  assert.equal(view.readers.filter(row => row.pending).length, 35)
})

test('drawing checks isolate thrown source lookups from the other rows', async t => {
  const host = await fakeHost(t)
  host.state.record = fakeKey('fake-record')
  host.state.google = fakeKey('fake-google-key')
  const studioSources = host.images.studioSources
  t.mock.method(host.images, 'studioSources', options => {
    if (options?.kind !== 'openai') throw new Error('fixture Codex failure')
    return studioSources(options)
  })
  const byId = view => Object.fromEntries(view.sources.map(row => [row.id, row]))
  const first = byId(await host.studio.sources({}, local))
  assert.equal(first['acp-codex'].state, 'Not checked here yet')
  assert.equal(first['acp-codex'].retry, true)
  assert.equal(first.openai.draws, true)
  assert.equal(first['llm-pi-ai/google'].draws, true)
  assert.equal(first['acp-claude'].state, "Can't draw")

  t.mock.method(host.images, 'studioGoogle', async () => { throw new Error('fixture Google failure') })
  const second = byId(await host.studio.sources({}, local))
  assert.equal(second['llm-pi-ai/google'].state, 'Not checked here yet')
  assert.equal(second['llm-pi-ai/google'].retry, true)
  assert.deepEqual(second.openai, first.openai)
  assert.deepEqual(second['acp-claude'], first['acp-claude'])

  const failingKey = await fakeHost(t)
  const workingSources = failingKey.images.studioSources
  t.mock.method(failingKey.images, 'studioSources', options => {
    if (options?.kind === 'openai') throw new Error('fixture OpenAI failure')
    return workingSources(options)
  })
  const third = byId(await failingKey.studio.sources({}, local))
  assert.equal(third.openai.state, 'Not checked here yet')
  assert.equal(third.openai.retry, true)
  assert.equal(third['acp-codex'].draws, true)
})

test('a draw check returns only its provider, applies its deadline and rejects unknown checks', { timeout: 1_000 }, async t => {
  const bounds = []
  const deadline = new AbortController()
  const host = await fakeHost(t, { timeoutSignal: ms => {
    bounds.push(ms)
    return deadline.signal
  } })
  const payload = drawCheck('acp-codex')
  const ready = await host.studio.sources(payload, local)
  assert.deepEqual(ready.sources.map(({ id, state, draws }) => ({ id, state, draws })),
    [{ id: 'acp-codex', state: 'Draws and edits', draws: true }])

  const entered = deferred()
  host.service.imageAccess = () => {
    entered.resolve()
    return new Promise(() => {})
  }
  const slow = host.studio.sources(payload, local)
  await entered.promise
  deadline.abort()
  const [unchecked] = (await slow).sources
  assert.deepEqual(bounds, [45_000, 45_000])
  assert.equal(unchecked.state, 'Not checked here yet')
  assert.equal(unchecked.retry, true)
  for (const invalid of [drawCheck('acp-claude'), { check: 'image', provider: 'acp-codex' }, { check: 'read', provider: 'openai' }]) {
    await assert.rejects(host.studio.sources(invalid, local),
      { code: 'bot/refused', message: 'The drawing sources could not be read. Try again.' })
  }
})

test('the owner catalog shows quick and checked rows with the observed capability answers', async t => {
  const host = await ownerHost(t)
  for (const quick of [true, false]) {
    const view = await host.studio.sources(quick ? { quick: true } : null, local)
    assert.deepEqual(view.sources, ownerSources.drawers.map(row => {
      const state = row.draws ? quick ? 'Checking…' : 'Draws and edits' : "Can't draw"
      return { ...row, state, tags: [state], draws: !quick && row.draws, ...(quick && row.draws ? { pending: true } : {}) }
    }))
    assert.deepEqual(view.readers, ownerCatalog().map(({ ref, name, provider, providerName }) => {
      const acp = provider.startsWith('acp-')
      const reads = !acp || (!quick && ownerSources.asideImageSupport[provider] === true)
      const state = reads ? 'Reads images' : quick ? 'Checking…' : 'Not checked here yet'
      return { id: ref, name: name === providerName ? name : providerName + ' · ' + name,
        provider, providerName, model: name, state, reads, ...(!reads ? quick ? { pending: true } : { retry: true } : {}) }
    }))
  }
})

test('the list shows Codex readiness, connected ACPs and one row per configured chat provider', async t => {
  const host = await fakeHost(t)
  const list = async () => (await host.studio?.sources({}, local))?.sources
  const sources = await list()
  assert.equal(sources?.[0]?.id, 'acp-codex')
  const byId = Object.fromEntries(sources.map(row => [row.id, row]))
  assert.equal(byId['acp-codex'].draws, true)
  for (const [id, tag] of [
    ['acp-claude', "Can't draw"], ['acp-omp', "Can't draw here"],
    ['acp-hermes', "Can't draw or read here"], ['acp-antigravity', 'Not checked here yet'],
    ['llm-pi-ai/google', "Can't draw"],
  ]) {
    assert.equal(byId[id].draws, false)
    assert.ok(byId[id].tags.includes(tag))
  }
  assert.equal(sources.filter(row => row.id === 'llm-pi-ai/google').length, 1)
  assert.equal(byId['llm-pi-ai/deepseek'], undefined)
  for (const [access, message] of [
    [{ ready: false, signedIn: false }, /sign in/i],
    [{ ready: false, signedIn: true, reason: 'account' }, /confirm/i],
    [{ ready: false, signedIn: true, unsupported: true }, /update/i],
  ]) {
    host.state.access = access
    const codex = (await list()).find(row => row.id === 'acp-codex')
    assert.equal(codex.draws, false)
    assert.match(codex.state, message)
  }
  host.state.access = { ready: true, accountGeneration: 7 }
  delete host.service.editImage
  assert.match((await list()).find(row => row.id === 'acp-codex').state, /update/i)
})

test('Windows disables Codex and leaves the configured OpenAI drawer available', async t => {
  const host = await fakeHost(t, { platform: 'win32' })
  host.state.record = fakeKey('fake-record')
  const view = (await host.studio?.sources({}, local))?.sources
  assert.equal(view?.[0]?.id, 'openai')
  assert.equal(view[0].draws, true)
  assert.equal(view.find(row => row.id === 'acp-codex').state, "Codex drawing isn't available on Windows yet.")
})

test('a record or a given environment key can draw and inherited keys and legacy grants cannot', async t => {
  const host = await fakeHost(t)
  host.state.record = fakeKey('fake-record')
  assert.deepEqual((await host.images.studioSources?.())?.openai, { from: 'record' })
  host.state.record = undefined
  host.state.env = { source: 'profile', value: 'fake-given' }
  assert.deepEqual((await host.images.studioSources()).openai, { from: 'given' })
  host.state.env = { source: 'env', value: 'fake-inherited' }
  host.state.grant = { kind: 'grant', payload: { access: 'fake-legacy-grant' } }
  const view = await host.studio.sources({}, local)
  assert.deepEqual(view.sources.filter(row => row.draws).map(row => row.id), ['acp-codex'])
  assert.ok(view.sources.some(row => row.note?.includes('inherited from the environment')))
  assert.equal(JSON.stringify(view).includes('fake-'), false)
})

test('the explicit drawer alone runs even when both are available, and uses its proper edit input', async t => {
  const host = await fakeHost(t, { fetch: response })
  host.state.record = fakeKey('fake-record')
  const draftId = await start(host)
  assert.match(draftId ?? '', /^d-[a-z0-9]{16}$/)
  const first = await draw(host, draftId, 'openai')
  const done = await progress(host, draftId, first.jobId)
  assert.equal(done.phase, 'done')
  assert.deepEqual(host.calls.map(call => call.slice(0, 2)), [['openai', OPENAI_IMAGES]])
  assert.deepEqual(JSON.parse(host.calls[0][2].body).background, 'transparent')
  const second = await draw(host, draftId, 'acp-codex')
  assert.equal((await progress(host, draftId, second.jobId)).phase, 'done')
  assert.deepEqual(host.calls.slice(1).map(call => call.slice(0, 2)), [['codex', 'draw']])
  const edit = await draw(host, draftId, 'openai', { step: 'refine', from: done.results[0].id, prompt: 'A taller hat' })
  assert.equal((await progress(host, draftId, edit.jobId)).phase, 'done')
  assert.equal(host.calls[2][1], OPENAI_EDITS)
  const request = host.calls[2][2].body
  assert.equal(request.get('model'), 'gpt-image-2.5-sunburst')
  assert.equal(request.get('background'), 'transparent')
  assert.deepEqual(Buffer.from(await request.get('image[]').arrayBuffer()), image)
  assert.deepEqual(await readdir(host.workspace), [])
  assert.deepEqual(await readdir(host.codexHome), [])
})

for (const [change, pattern] of [
  [host => { host.state.access = { ready: false, signedIn: false } }, /sign in/i],
  [host => { host.state.access.accountGeneration++ }, /account changed/i],
  [host => { host.state.held = 'The account is reserved.' }, /reserved/i],
  [host => { delete host.service.editImage }, /update/i],
]) {
  test('a queued Codex job refuses when ' + pattern.source + ' applies at dispatch', async t => {
    const held = deferred(), entered = deferred()
    const host = await fakeHost(t, { fetch: async () => { entered.resolve(); await held.promise; return response() } })
    host.state.record = fakeKey('fake-record')
    const draftId = await start(host)
    assert.match(draftId ?? '', /^d-/)
    const first = await draw(host, draftId, 'openai')
    await entered.promise
    const next = await draw(host, draftId)
    change(host)
    held.resolve()
    assert.equal((await progress(host, draftId, first.jobId)).phase, 'done')
    assert.match((await progress(host, draftId, next.jobId)).error, pattern)
    assert.deepEqual(host.calls.map(call => call[0]), ['openai'])
    assert.equal(host.state.pending, 0)
  })
}

test('a removed queued OpenAI record is refused without substituting a configured key or Codex', async t => {
  const host = await fakeHost(t, { fetch: response })
  const held = deferred(), entered = deferred()
  host.service.generateImage = async () => { entered.resolve(); await held.promise; return { base64 } }
  host.state.record = fakeKey('first')
  const draftId = await start(host)
  assert.match(draftId ?? '', /^d-/)
  const first = await draw(host, draftId)
  await entered.promise
  const next = await draw(host, draftId, 'openai')
  host.state.record = undefined
  host.state.env = { source: 'profile', value: 'other-key' }
  held.resolve()
  assert.equal((await progress(host, draftId, first.jobId)).phase, 'done')
  assert.match((await progress(host, draftId, next.jobId)).error, /OpenAI key.*changed/i)
  assert.deepEqual(host.calls, [])
})

test('admission requires edit support before drawing the first concept', async t => {
  const host = await fakeHost(t)
  delete host.service.editImage
  const draftId = await start(host)
  const error = draftId && await draw(host, draftId).catch(reason => reason)
  assert.equal(error?.code, 'bot/refused')
  assert.match(error.message, /update/i)
  assert.deepEqual(host.calls, [])
})

test('jobs are FIFO and exclusive, an active job cancels, and dispatch carries no time limit', async t => {
  const timers = []
  const host = await fakeHost(t, { timeoutSignal: ms => {
    const controller = new AbortController()
    timers.push({ ms, controller })
    return controller.signal
  } })
  const running = []
  const entered = [deferred(), deferred(), deferred()]
  host.service.generateImage = fields => new Promise((resolve, reject) => {
    entered[running.length].resolve()
    running.push({ fields, resolve })
    fields.signal.addEventListener('abort', () => reject(fields.signal.reason), { once: true })
  })
  const draftId = await start(host)
  assert.match(draftId ?? '', /^d-/)
  const first = await draw(host, draftId)
  await entered[0].promise
  const next = await draw(host, draftId)
  const last = await draw(host, draftId)
  assert.equal(running.length, 1)
  assert.equal(host.state.pending, 1)
  await host.studio.cancel({ draftId, jobId: first.jobId }, local)
  assert.equal((await progress(host, draftId, first.jobId)).phase, 'cancelled')
  await entered[1].promise
  assert.deepEqual(timers.filter(timer => timer.ms >= 100_000), [])
  running[1].resolve({ base64 })
  assert.equal((await progress(host, draftId, next.jobId)).phase, 'done')
  await entered[2].promise
  running[2].resolve({ base64 })
  assert.equal((await progress(host, draftId, last.jobId)).phase, 'done')
  assert.equal(host.state.pending, 0)
})

test('reference header limits are checked before decoding and a clean PNG drops ancillary metadata', () => {
  const tooWide = Buffer.from(image)
  tooWide.writeUInt32BE(10000, 16)
  let decodes = 0
  const decoder = bytes => { decodes++; return PNG.sync.read(bytes) }
  const error = (() => {
    try { references.cleanReference?.(tooWide, 'image/png', decoder) } catch (reason) { return reason }
  })()
  assert.equal(error?.code, 'bot/refused')
  assert.equal(decodes, 0)
  const input = Buffer.concat([image.subarray(0, 33), Buffer.from('00000003704147626162630499f59d', 'hex'), image.subarray(33)])
  assert.ok(input.includes(Buffer.from('pAGb')))
  const clean = references.cleanReference(input, 'image/png', decoder)
  assert.equal(decodes, 1)
  assert.equal(clean.png.includes(Buffer.from('pAGb')), false)
  assert.throws(() => references.cleanReference(Buffer.from('RIFFxxxxWEBP'), 'image/webp', decoder), /PNG/i)
  assert.equal(decodes, 1)
})

test('the board is one bounded PNG, and the studio retains up to four clean references', async t => {
  const host = await fakeHost(t)
  const draftId = await start(host)
  assert.match(draftId ?? '', /^d-/)
  for (let i = 0; i < 4; i++) {
    const result = await host.studio.reference({ draftId, mimeType: 'image/png', base64 }, local)
    assert.equal(result.refs.length, i + 1)
  }
  await assert.rejects(host.studio.reference({ draftId, mimeType: 'image/png', base64 }, local), /four/i)
  const { jobId } = await draw(host, draftId)
  assert.equal((await progress(host, draftId, jobId)).phase, 'done')
  assert.deepEqual(host.calls[0].slice(0, 2), ['codex', 'edit'])
  const board = Buffer.from(host.calls[0][2].image.base64, 'base64')
  const decoded = PNG.sync.read(board)
  assert.ok(decoded.width <= 1536 && decoded.height <= 1536 && board.length <= 8 * 1024 * 1024)
  assert.equal((await readdir(join(host.home, 'pet-studio', draftId, 'refs'))).length, 4)
})

test('drafts are private, bounded by count and bytes, swept after seven days, and discarded on request', async t => {
  const host = await fakeHost(t)
  assert.equal(DRAFT_LIMITS?.bytes, 64 * 1024 * 1024)
  const drafts = await Promise.all(Array.from({ length: 5 }, () => start(host)))
  await assert.rejects(start(host), /five/i)
  const dir = join(host.home, 'pet-studio', drafts[0])
  if (process.platform !== 'win32') {
    assert.equal((await stat(dir)).mode & 0o777, 0o700)
    assert.equal((await stat(join(dir, 'draft.json'))).mode & 0o777, 0o600)
  }
  const limit = await open(join(dir, 'compose', 'over-limit'), 'w')
  try { await limit.truncate(DRAFT_LIMITS.bytes) } finally { await limit.close() }
  await assert.rejects(host.studio.reference({ draftId: drafts[0], mimeType: 'image/png', base64 }, local), /64 MiB/i)
  host.state.at += 8 * DAY
  await start(host)
  assert.equal(await absent(dir), true)
  const discard = await start(host)
  await host.studio.discard({ draftId: discard }, local)
  assert.equal(await absent(join(host.home, 'pet-studio', discard)), true)
})

function webpHeader(w, h) {
  const bytes = Buffer.alloc(40)
  bytes.write('RIFF', 0)
  bytes.write('WEBPVP8X', 8)
  bytes.writeUIntLE(w - 1, 24, 3)
  bytes.writeUIntLE(h - 1, 27, 3)
  return bytes
}

function creation(suffix) {
  const sheet = webpHeader(1536, 2288), sleep = webpHeader(1152, 208)
  return {
    description: 'A test pet', sheet, sleep,
    studio: { draft: 'd-000000000000000' + suffix, base: image, sheet: image, meta: {} },
  }
}

async function putPet(root, id, from) {
  const dir = join(root, 'pets', id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'pet.json'), JSON.stringify({ id, displayName: id, from }))
  await writeFile(join(dir, 'spritesheet.webp'), webpHeader(1536, 2288))
  return dir
}

test('slug allocation handles reserved words, case-insensitive collisions and empty ASCII names', async t => {
  const { pets, codexHome } = await fakeHost(t)
  await putPet(codexHome, 'PET-CON')
  assert.equal((await pets.create?.(' con ', creation('a')))?.id, 'pet-con-2')
  const pet = await pets.create('雪', creation('b'))
  assert.equal(pet.id, 'custom-pet')
  assert.equal(pet.name, '雪')
  assert.equal(pet.sleep, true)
})

test('concurrent saves allocate different IDs and a retry returns the same pet', async t => {
  const { pets, home } = await fakeHost(t)
  const left = creation('a'), right = creation('b')
  right.sheet[32] = 42
  const saved = await Promise.all([pets.create?.('Test Pal', left), pets.create?.('Test Pal', right)])
  assert.deepEqual(saved.map(pet => pet?.id), ['test-pal', 'test-pal-2'])
  assert.equal((await pets.create('Test Pal', left)).id, saved[0].id)
  assert.deepEqual(await pets.file('team', saved[0].id), left.sheet)
  assert.deepEqual(await pets.file('team', saved[1].id), right.sheet)
  const dir = join(home, 'pets', saved[0].id)
  assert.deepEqual((await readdir(join(dir, 'studio'))).sort(), ['base.png', 'meta.json', 'sheet.png'])
  assert.deepEqual((await readdir(dir)).sort(), ['pet.json', 'sleep.webp', 'spritesheet.webp', 'studio'])
  const made = JSON.parse(await readFile(join(home, 'pet-studio', 'made.json'), 'utf8'))
  assert.equal(made['test-pal'].draft, left.studio.draft)
  assert.match(made['test-pal'].sheetSha256, /^[a-f0-9]{64}$/)
  assert.match(made['test-pal'].sleepSha256, /^[a-f0-9]{64}$/)
})

test('a pre-rename failure is invisible, and creation sweeps abandoned staging directories', async t => {
  const { pets, home } = await fakeHost(t)
  const abandoned = join(home, 'pets', '.abandoned.1.5ff.tmp')
  await mkdir(abandoned, { recursive: true })
  await writeFile(join(abandoned, 'pet.json'), '{}')
  const yesterday = new Date(Date.now() - 2 * DAY)
  await utimes(abandoned, yesterday, yesterday)
  const invalid = creation('a')
  invalid.studio.meta.toJSON = () => { throw Object.assign(new Error('Simulated crash before rename'), { code: 'bot/refused' }) }
  const result = await pets.create?.('Test Pal', invalid).catch(error => error)
  assert.equal(result?.message, 'Simulated crash before rename')
  assert.deepEqual(await pets.list(), [])
  await pets.create('Test Pal', creation('a'))
  assert.equal(await absent(abandoned), true)
})

test('adoption cannot replace made pets and neither a forged origin nor a different sheet grants made status', async t => {
  const { pets, home, codexHome } = await fakeHost(t)
  const saved = await pets.create?.('Test Pal', creation('a'))
  assert.equal(saved?.id, 'test-pal')
  await putPet(codexHome, 'test-pal')
  await putPet(home, 'forged', 'pet-studio')
  await assert.rejects(pets.adopt('codex', 'test-pal'), /a pet you made already uses this name/i)
  const isMade = async id => (await pets.list()).find(pet => pet.source === 'team' && pet.id === id)?.made
  assert.equal(await isMade('test-pal'), true)
  assert.notEqual(await isMade('forged'), true)
  const replacement = webpHeader(1536, 2288)
  replacement[32] = 42
  await writeFile(join(home, 'pets', 'test-pal', 'spritesheet.webp'), replacement)
  assert.notEqual(await isMade('test-pal'), true)
})

test('Codex export moves a complete pet into the isolated Codex home and refuses to overwrite it', async t => {
  const { pets, codexHome, workspace } = await fakeHost(t)
  const data = creation('a')
  const saved = await pets.create?.('Test Pal', data)
  assert.equal(saved?.id, 'test-pal')
  assert.deepEqual(await readdir(codexHome), [])
  await pets.exportToCodex(saved.id)
  const dir = join(codexHome, 'pets', saved.id)
  assert.deepEqual((await readdir(dir)).sort(), ['pet.json', 'sleep.webp', 'spritesheet.webp'])
  assert.deepEqual(await readFile(join(dir, 'sleep.webp')), data.sleep)
  await assert.rejects(pets.exportToCodex(saved.id), /already has a pet named test-pal/i)
  assert.equal((await pets.list()).find(pet => pet.source === 'team')?.id, saved.id)
  assert.deepEqual(await readdir(join(codexHome, 'pets')), [saved.id])
  assert.deepEqual(await readdir(workspace), [])
})

function petDrawing(size, poses) {
  const pixels = Buffer.alloc(size * size * 4)
  const fill = (left, top, width, height, color) => {
    for (let y = top; y < top + height; y++) {
      for (let x = left; x < left + width; x++) pixels.set(color, (y * size + x) * 4)
    }
  }
  const body = (x, y, eyes) => {
    fill(x + 81, y + 35, 38, 125, [70, 62, 45, 255])
    fill(x + 69, y + 41, 21, 37, [70, 62, 45, 255])
    fill(x + 95, y + 159, 13, 8, [70, 62, 45, 255])
    fill(x + 102, y + 62, 9, 3, eyes)
  }
  body(0, 0, [250, 230, 174, 255])
  if (poses) {
    fill(117, 83, 34, 13, [70, 62, 45, 255])
    body(200, 0, [250, 230, 174, 255])
    body(0, 200, [250, 230, 174, 255])
    body(200, 200, [219, 177, 98, 255])
  }
  return PNG.sync.write({ width: size, height: size, data: pixels })
}

test('a checked draft saves once, drops its references, and survives a refused export', async t => {
  const host = await fakeHost(t)
  const base = petDrawing(200, false)
  const sheet = petDrawing(400, true)
  host.service.editImage = async fields => {
    host.calls.push(fields)
    return { base64: (host.calls.length === 1 ? base : sheet).toString('base64') }
  }
  const draftId = await start(host)
  assert.match(draftId ?? '', /^d-/)
  await host.studio.reference({ draftId, mimeType: 'image/png', base64 }, local)
  const drawJob = await draw(host, draftId)
  const concept = (await progress(host, draftId, drawJob.jobId)).results[0].id
  const posesJob = await draw(host, draftId, 'acp-codex', { from: concept, step: 'sheet' })
  assert.equal((await progress(host, draftId, posesJob.jobId)).phase, 'done')
  assert.deepEqual(Buffer.from(host.calls[1].image.base64, 'base64'), base)
  const preview = await host.studio.compose({ draftId }, local)
  assert.ok(preview.report.length >= 9 && preview.report.every(line => line.ok))
  const originalExport = host.pets.exportToCodex
  host.pets.exportToCodex = async id => {
    await putPet(host.codexHome, id)
    return originalExport(id)
  }
  const args = { draftId, name: 'Test Pal', exportToCodex: true }
  const saved = await host.studio.save(args, local)
  assert.equal(saved.pet.id, 'test-pal')
  assert.equal(saved.exported.ok, false)
  assert.match(saved.exported.error, /already has a pet named test-pal/i)
  assert.equal(await absent(join(host.home, 'pet-studio', draftId)), true)
  assert.deepEqual(await host.studio.save(args, local), saved)
  assert.deepEqual(await readdir(host.workspace), [])
})

test('fixed failure text keeps private prompts, filenames and upstream bodies out of progress and logs', async t => {
  const host = await fakeHost(t, { fetch: () => Response.json({ error: { message: canary } }, { status: 429 }) })
  host.state.record = fakeKey('fake-record')
  const draftId = await start(host)
  assert.match(draftId ?? '', /^d-/)
  await host.studio.reference({ draftId, mimeType: 'image/png', name: canary, base64 }, local)
  const { jobId } = await draw(host, draftId, 'openai', { prompt: canary })
  const failed = await progress(host, draftId, jobId)
  assert.match(failed.error, /openai key reached its usage limit/i)
  assert.equal(JSON.stringify([failed, host.warned]).includes(canary), false)
})

test('strict studio drawing stays in memory while the existing generate entry point still keeps workspace files', async t => {
  const host = await fakeHost(t)
  const made = await host.images.drawOn?.('codex', { prompt: 'A test pet', accountGeneration: 7 })
  assert.deepEqual(made, { base64, via: 'codex' })
  assert.deepEqual(await readdir(host.workspace), [])
  const old = await host.images.generate({ prompt: 'A test pet' })
  assert.equal(old.via, 'codex')
  assert.equal(old.file.startsWith(join(host.workspace, 'images')), true)
  assert.deepEqual(await readFile(old.file), image)
})

const { fixture: callerFixture, member, guest } = await optionalModule('./caller-fixture.js')
const studioEndpoints = ['sources', 'start', 'reference', 'draw', 'progress', 'cancel', 'compose', 'save', 'discard']
  .map(action => 'pet-studio-' + action)
const gateHeaders = subject => ({
  'x-automagik-principal': Buffer.from(JSON.stringify({ issuer: 'https://fixture.invalid', subject, roles: ['owner'] })).toString('base64url'),
})

async function studioRoute(t) {
  t.mock.method(globalThis, 'fetch', deniedNetwork)
  const rtFixture = callerFixture(t, { beforeLoad: rt => { rt.codexHome = join(rt.home, 'codex') } })
  await rtFixture.start()
  const asOwner = (subject, endpoint, payload, overrideViewer) => {
    const headers = gateHeaders(subject)
    const viewer = rtFixture.rt.ownerViewer(new Request('http://localhost', { headers }))
    return rtFixture.postOwner(endpoint, payload, { headers, viewer: overrideViewer ?? viewer.id })
  }
  return { ...rtFixture, asOwner }
}

test('studio routes accept the current owner and refuse stale viewers, members and guests', async t => {
  const f = await studioRoute(t)
  const start = await f.asOwner('owner-a', 'pet-studio-start')
  assert.match((await start.json()).value?.draftId ?? '', /^d-[a-z0-9]{16}$/)
  const caller = f.ctx.get('automagikCallerRoutes').match('/api/omni-ui', 'POST')
  for (const endpoint of studioEndpoints) {
    const stale = await f.asOwner('owner-a', endpoint, {}, 'another-window')
    assert.equal((await stale.json()).error.code, 'bot/viewer-changed', endpoint)
    for (const principal of [member, guest]) {
      const viewer = f.rt.viewerOf(principal).id
      const request = new Request('http://localhost/api/omni-ui', {
        method: 'POST', body: JSON.stringify({ endpoint, viewer }),
      })
      const response = await caller(request, principal)
      assert.equal((await response.json()).error.reason, 'owner-only', endpoint)
    }
  }
})

test('studio routes send no-store for every action and check writable host and draft identity', async t => {
  const f = await studioRoute(t)
  const start = await f.asOwner('owner-a', 'pet-studio-start')
  assert.equal(start.headers.get('cache-control'), 'no-store')
  const { draftId } = (await start.json()).value
  const other = await f.asOwner('owner-b', 'pet-studio-progress', { draftId, jobId: 'test-job' })
  assert.equal((await other.json()).error.message, 'This draft belongs to another window.')
  for (const endpoint of studioEndpoints) {
    const reply = await f.asOwner('owner-a', endpoint, {})
    assert.equal(reply.headers.get('cache-control'), 'no-store', endpoint)
    await reply.json()
  }
  const readOnly = t.mock.method(f.rt, 'readOnly', () => 'The team is read-only.')
  const blocked = await f.asOwner('owner-a', 'pet-studio-start')
  assert.equal((await blocked.json()).error.code, 'bot/read-only')
  const progress = await f.asOwner('owner-a', 'pet-studio-progress', { draftId, jobId: 'test-job' })
  assert.equal((await progress.json()).error.message, 'This draft belongs to another window.')
  readOnly.mock.restore()
  const generation = f.rt.teamGeneration()
  const next = { ...generation, epoch: generation.epoch + 1 }
  t.mock.method(f.rt, 'teamGeneration', () => next)
  t.mock.method(f.rt, 'sameTeam', gen => gen.epoch === next.epoch && gen.term === next.term)
  const changed = await f.asOwner('owner-a', 'pet-studio-reference', { draftId, mimeType: 'image/png', base64 })
  assert.equal((await changed.json()).error.message, 'This draft belongs to another window.')
})

test('studio routes guard prompt, change, file name, display name and description before queuing', async t => {
  const f = await studioRoute(t)
  const started = await f.asOwner('owner-a', 'pet-studio-start')
  assert.match((await started.json()).value?.draftId ?? '', /^d-[a-z0-9]{16}$/)
  t.mock.method(f.rt, 'loginTextMatches', text => text.includes(canary))
  const refusal = (await optionalModule('../src/host/cli-login.js')).CODE_REFUSED
  for (const [action, field, fields] of [
    ['draw', 'prompt', { step: 'concepts' }], ['draw', 'prompt', { step: 'refine' }],
    ['reference', 'name', {}], ['save', 'name', {}], ['save', 'description', {}],
  ]) {
    // A missing draft would give a different refusal if the request reached studio dispatch.
    const response = await f.asOwner('owner-a', 'pet-studio-' + action, { ...fields, [field]: canary })
    assert.deepEqual((await response.json()).error, { code: 'bot/refused', message: refusal, details: {} })
    assert.equal(response.headers.get('cache-control'), 'no-store')
  }
})

test('Google key and Antigravity are chroma drawers and dispatch strictly in either direction', async t => {
  const host = await fakeHost(t, { fetch: () => Response.json({ candidates: [{ content: { parts: [
    { inlineData: { mimeType: 'image/png', data: base64 } },
  ] } }] }) })
  host.state.google = fakeKey('fake-google-key')
  let agyAccess = { ready: true, signedIn: true, accountGeneration: 17 }
  host.service.agyImageAccess = async () => agyAccess
  host.service.agyGenerateImage = async options => {
    host.calls.push(['agy', 'draw', options])
    return { base64, mimeType: 'image/png' }
  }
  host.service.agyEditImage = async options => {
    host.calls.push(['agy', 'edit', options])
    return { base64, mimeType: 'image/png' }
  }
  const listed = (await host.studio.sources({}, local)).sources
  const google = listed.find(item => item.name.startsWith('Google key · '))
  assert.equal(google?.draws, true)
  assert.equal(listed.find(item => item.id === 'acp-antigravity')?.draws, true)
  assert.equal(JSON.stringify(listed).includes('fake-google-key'), false)

  const draftId = await start(host)
  const first = await draw(host, draftId, google.id)
  const done = await progress(host, draftId, first.jobId)
  assert.equal(done.phase, 'done')
  assert.equal(host.calls.length, 1)
  assert.match(host.calls[0][1], /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/[^/]+:generateContent$/)
  const next = await draw(host, draftId, 'acp-antigravity', { step: 'refine', from: done.results[0].id })
  assert.equal((await progress(host, draftId, next.jobId)).phase, 'done')
  assert.deepEqual(host.calls[1].slice(0, 2), ['agy', 'edit'])
  assert.equal(host.calls[1][2].accountGeneration, 17)
  assert.deepEqual(Buffer.from(host.calls[1][2].image.base64, 'base64'), image)

  host.state.google = undefined
  await assert.rejects(draw(host, draftId, google.id), /Google key/i)
  host.state.google = fakeKey('fake-google-key')
  agyAccess = { ready: false, signedIn: true, reason: 'account' }
  await assert.rejects(draw(host, draftId, 'acp-antigravity'), /Confirm its account/)
  agyAccess = { ready: false, signedIn: true, reason: 'unchecked' }
  const unchecked = (await host.studio.sources({}, local)).sources.find(item => item.id === 'acp-antigravity')
  assert.equal(unchecked.state, 'Not checked here yet')
  assert.equal(unchecked.draws, false)
  assert.equal(host.calls.length, 2)
})

test('a selected unavailable reader never sends references to a drawer or another account', async t => {
  const host = await fakeHost(t)
  host.service.answerAside = async request => {
    host.calls.push(request)
    return { text: '{}' }
  }
  const draftId = await start(host)
  await host.studio.reference({ draftId, mimeType: 'image/png', base64 }, local)
  const refusal = await host.studio.read?.({ draftId, source: 'acp-codex/unlisted' }, local).catch(error => error)
  assert.equal(refusal?.code, 'bot/refused')
  assert.match(refusal.message, /reader/i)
  assert.deepEqual(host.calls, [])
})

test('every library and reader endpoint requires the owner and bypasses caching', async t => {
  const f = await studioRoute(t)
  const caller = f.ctx.get('automagikCallerRoutes').match('/api/omni-ui', 'POST')
  for (const endpoint of ['pet-studio-read', 'pet-studio-edit', 'pet-rename', 'pet-delete']) {
    const owner = await f.asOwner('owner-a', endpoint, {})
    assert.equal(owner.headers.get('cache-control'), 'no-store', endpoint)
    assert.notEqual((await owner.json()).error?.code, 'bot/not-found', endpoint)
    const stale = await f.asOwner('owner-a', endpoint, {}, 'another-window')
    assert.equal((await stale.json()).error.code, 'bot/viewer-changed', endpoint)
    for (const principal of [member, guest]) {
      const viewer = f.rt.viewerOf(principal).id
      const request = new Request('http://localhost/api/omni-ui', {
        method: 'POST', body: JSON.stringify({ endpoint, viewer }),
      })
      assert.equal((await (await caller(request, principal)).json()).error.reason, 'owner-only', endpoint)
    }
  }
})

test('the new text routes reject active login codes before dispatch', async t => {
  const f = await studioRoute(t)
  t.mock.method(f.rt, 'loginTextMatches', text => text.includes(canary))
  const refusal = (await optionalModule('../src/host/cli-login.js')).CODE_REFUSED
  for (const [endpoint, payload] of [
    ['pet-studio-read', { source: canary }],
    ['pet-rename', { name: canary }],
  ]) {
    const response = await f.asOwner('owner-a', endpoint, payload)
    assert.deepEqual((await response.json()).error, { code: 'bot/refused', message: refusal, details: {} })
    assert.equal(response.headers.get('cache-control'), 'no-store')
  }
})

test('a job running past the old cap still finishes', async t => {
  const timers = []
  const host = await fakeHost(t, { timeoutSignal: ms => {
    const controller = new AbortController()
    timers.push({ ms, controller })
    return controller.signal
  } })
  const entered = deferred()
  const image = deferred()
  host.service.generateImage = () => { entered.resolve(); return image.promise }
  const draftId = await start(host)
  const { jobId } = await draw(host, draftId)
  await entered.promise
  for (const { ms, controller } of timers) {
    if (ms >= 100_000) controller.abort(new DOMException('Fixture elapsed', 'TimeoutError'))
  }
  image.resolve({ base64 })
  const result = await progress(host, draftId, jobId)
  assert.equal(result.phase, 'done')
  assert.equal(result.results.length, 1)
})

test("Bring it to life's assembly has no time cap", async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout')
  const signal = new AbortController().signal
  await assert.rejects(composeInWorker({ base: Buffer.alloc(0), sheet: Buffer.alloc(0) }, { signal }))
  assert.ok(timeout.mock.calls.every(call => call.arguments[0] < 60_000))
})

function drawingModels(host) {
  const models = [
    { provider: 'acp-codex', id: 'gpt-test', ref: 'acp-codex/gpt-test' },
    { provider: 'acp-antigravity', id: 'gemini-test', ref: 'acp-antigravity/gemini-test' },
  ]
  host.rt.cachedCatalog = () => models
  host.rt.reasoningOf = async () => ({ efforts: [{ id: 'low' }, { id: 'high' }] })
}

test('a draw carries the chosen model and effort to Codex and Antigravity', async t => {
  const host = await fakeHost(t)
  drawingModels(host)
  host.service.agyImageAccess = async () => ({ ready: true, signedIn: true })
  host.service.agyGenerateImage = async fields => { host.calls.push(['agy', 'draw', fields]); return { base64 } }
  host.service.agyEditImage = deniedNetwork
  const draftId = await start(host)
  for (const [source, model] of [['acp-codex', 'gpt-test'], ['acp-antigravity', 'gemini-test']]) {
    const { jobId } = await draw(host, draftId, source, { model, effort: 'high' })
    assert.equal((await progress(host, draftId, jobId)).phase, 'done')
    assert.equal(host.calls.at(-1)[2].model, model)
    assert.equal(host.calls.at(-1)[2].effort, 'high')
  }
})

test('an unknown model or effort, or a model on a key route, is refused before any call', async t => {
  const host = await fakeHost(t)
  drawingModels(host)
  host.state.record = fakeKey('fixture-key')
  const draftId = await start(host)
  for (const [source, model, effort] of [
    ['acp-codex', 'missing', undefined], ['acp-codex', 'gpt-test', 'max'], ['openai', 'gpt-test', undefined],
  ]) {
    await assert.rejects(draw(host, draftId, source, { model, effort }),
      { code: 'bot/refused', message: references.DRAWING_UNAVAILABLE })
  }
  assert.deepEqual(host.calls, [])
})

test('dispose stops the live job and a new studio reports it stopped', async t => {
  const host = await fakeHost(t)
  const entered = deferred()
  host.service.generateImage = ({ signal }) => {
    entered.resolve(signal)
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  const draftId = await start(host)
  const { jobId } = await draw(host, draftId)
  const signal = await entered.promise
  await host.studio.dispose()
  assert.equal(signal.aborted, true)
  const restarted = createPetStudio(host)
  const result = await restarted.progress({ draftId, jobId }, local)
  assert.equal(result.phase, 'failed')
  assert.equal(result.error, 'The drawing job stopped. Start it again.')
})

test('plugin dispose reaches the studio', async t => {
  const f = await studioRoute(t)
  const entered = deferred()
  const acp = {
    imageAccess: async () => ({ ready: true, signedIn: true }),
    generateImage: ({ signal }) => {
      entered.resolve(signal)
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
    editImage: deniedNetwork,
  }
  const get = f.ctx.get.bind(f.ctx)
  t.mock.method(f.ctx, 'get', name => name === 'acpAgents' ? acp : get(name))
  const { value: { draftId } } = await (await f.asOwner('owner-a', 'pet-studio-start')).json()
  const result = await (await f.asOwner('owner-a', 'pet-studio-draw',
    { draftId, source: 'acp-codex', step: 'concepts', count: 1, prompt: 'Fixture character' })).json()
  assert.ok(result.value?.jobId)
  const signal = await entered.promise
  await f.ctx.dispose()
  assert.equal(signal.aborted, true)
})

test('quick never waits on the catalog', { timeout: 1000 }, async t => {
  const host = await ownerHost(t)
  const catalog = t.mock.method(host.rt, 'catalog', () => new Promise(() => {}))
  const started = performance.now()
  const view = await host.studio.sources({ quick: true }, local)
  assert.ok(performance.now() - started < 500)
  assert.deepEqual(view.sources.map(row => row.id), ownerSources.drawers.map(row => row.id))
  assert.ok(view.readers.length > 0)
  assert.equal(catalog.mock.callCount(), 1)
  await host.studio.sources({ quick: true }, local)
  assert.equal(catalog.mock.callCount(), 1)
})

test('quick with no snapshot answers before the bounded catalog check', { timeout: 1000 }, async t => {
  const bounds = []
  const host = await ownerHost(t, { timeoutSignal: ms => {
    const control = new AbortController()
    bounds.push({ ms, control })
    return control.signal
  } })
  const listing = deferred()
  host.rt.cachedCatalog = () => []
  const catalog = t.mock.method(host.rt, 'catalog', () => listing.promise)
  const started = performance.now()
  const quick = await host.studio.sources({ quick: true }, local)
  assert.ok(performance.now() - started < 500)
  assert.equal(quick.listing, true)
  assert.deepEqual(quick.readers, [])
  assert.equal(quick.sources[0].state, 'Checking…')
  const checked = host.studio.sources({ check: 'catalog' }, local)
  listing.resolve(ownerCatalog())
  assert.equal((await checked).readers.length, ownerCatalog().length)
  assert.equal(catalog.mock.callCount(), 1)

  catalog.mock.mockImplementation(() => new Promise(() => {}))
  const delayed = assert.rejects(host.studio.sources({ check: 'catalog' }, local),
    { message: 'The drawing sources could not be read. Try again.' })
  await setImmediate()
  assert.equal(bounds.at(-1).ms, 20_000)
  bounds.at(-1).control.abort()
  await delayed
})

test('quick parts share one budget and a slow native reader stays pending', async t => {
  const timers = []
  const host = await ownerHost(t, { timeoutSignal: ms => {
    const controller = new AbortController()
    timers.push({ ms, controller })
    return controller.signal
  } })
  const never = () => new Promise(() => {})
  host.service.status = never
  host.images.studioSources = never
  host.images.studioGoogle = never
  host.rt.readsImagesStrict = never
  const listing = host.studio.sources({ quick: true }, local)
  await setImmediate()
  assert.ok(timers.length >= 4)
  assert.ok(timers.every(timer => timer.ms === 750))
  for (const timer of timers) timer.controller.abort()
  const { sources, readers } = await listing
  for (const id of ['openai', 'llm-pi-ai/google']) {
    const row = sources.find(row => row.id === id)
    assert.equal(row.state, 'Not checked here yet')
    assert.equal(row.retry, true)
  }
  const flash = readers.find(row => row.id === 'deepseek-official/deepseek-flash')
  assert.equal(flash.pending, true)
  assert.equal(flash.state, 'Checking…')
  host.rt.readsImagesStrict = async (_provider, id) => id === 'deepseek-flash'
  const checked = await host.studio.sources({ check: 'read', provider: 'deepseek-official' }, local)
  assert.equal(checked.readers.find(row => row.id === flash.id).state, 'Reads images')
})

test('draw and read checks reuse the held snapshot', async t => {
  const host = await ownerHost(t)
  const catalog = t.mock.method(host.rt, 'catalog', async () => assert.fail('a check listed models again'))
  await host.studio.sources({ check: 'draw', provider: 'acp-codex' }, local)
  await host.studio.sources({ check: 'read', provider: 'acp-claude' }, local)
  assert.equal(catalog.mock.callCount(), 0)
})

test('start with resume answers the owner’s newest draft and running job, and nothing to another owner', async t => {
  const host = await ownerHost(t)
  const entered = deferred()
  const held = deferred()
  host.service.editImage = async () => { entered.resolve(); await held.promise; return { base64 } }
  const older = await start(host)
  await host.studio.reference({ draftId: older, mimeType: 'image/png', base64 }, local)
  host.state.at++
  const draftId = await start(host)
  await host.studio.reference({ draftId, mimeType: 'image/png', base64 }, local)
  const { jobId } = await draw(host, draftId, 'acp-codex', { count: 2 })
  await entered.promise
  const first = await host.studio.start({ resume: true }, local)
  assert.equal(first.draftId, draftId)
  assert.equal(first.refs.length, 1)
  assert.equal(first.job.jobId, jobId)
  assert.equal(first.job.step, 'concepts')
  assert.equal(first.job.phase, 'drawing')
  assert.deepEqual(first.concepts, [])
  assert.deepEqual(await host.studio.start({ resume: true }, { ...local, id: 'other-owner' }), {})
  held.resolve()
  await progress(host, draftId, jobId)
  const done = await host.studio.start({ resume: true }, local)
  assert.equal(done.job.phase, 'done')
  assert.equal(done.concepts.length, 2)
  assert.ok(done.concepts.every(concept => concept.image.startsWith('data:image/png;base64,')))
})

test('resume creates nothing when there is no draft, and a hatched draft is not resumed', async t => {
  const host = await fakeHost(t)
  const root = join(host.home, 'pet-studio')
  const folders = async () => (await readdir(root).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })).filter(name => name.startsWith('d-'))
  assert.deepEqual(await host.studio.start({ resume: true }, local), {})
  assert.deepEqual(await folders(), [])
  const draftId = await start(host)
  const concept = petDrawing(200, false).toString('base64')
  const sheet = petDrawing(400, true).toString('base64')
  host.service.generateImage = async () => ({ base64: concept })
  host.service.editImage = async () => ({ base64: sheet })
  const drawn = await draw(host, draftId)
  const { id: from } = (await progress(host, draftId, drawn.jobId)).results[0]
  const poses = await draw(host, draftId, 'acp-codex', { step: 'sheet', from })
  await progress(host, draftId, poses.jobId)
  await host.studio.compose({ draftId }, local)
  await host.studio.save({ draftId, name: 'Fixture Pet', description: 'A test pet' }, local)
  assert.deepEqual(await host.studio.start({ resume: true }, local), {})
  assert.deepEqual(await folders(), [])
})

test('a keyed concept keeps its exact raw bytes and serves transparent live and reopened previews', async t => {
  const host = await fakeHost(t)
  const draftId = await start(host)
  const keyed = PNG.sync.read(petDrawing(200, false))
  for (let i = 0; i < keyed.data.length; i += 4) {
    if (keyed.data[i + 3] === 0) keyed.data.set([255, 0, 255, 255], i)
  }
  const raw = PNG.sync.write(keyed)
  host.service.generateImage = async () => ({ base64: raw.toString('base64'), mimeType: 'image/png' })
  const { jobId } = await draw(host, draftId)
  const live = (await progress(host, draftId, jobId)).results[0]
  const path = join(host.home, 'pet-studio', draftId, 'concepts', live.id)
  assert.deepEqual(await readFile(path), raw)
  const sidecar = await readFile(path + '.preview.png')
  assert.equal(PNG.sync.read(sidecar).data[3], 0)
  assert.equal(live.image, 'data:image/png;base64,' + sidecar.toString('base64'))
  await rm(path + '.preview.png')
  const reopened = await host.studio.start({ resume: true }, local)
  assert.equal(reopened.concepts[0].image, live.image)
  assert.deepEqual(await readFile(path + '.preview.png'), sidecar)
})

test('an unmatched background keeps the paid original and returns a redraw message without an opaque preview', async t => {
  const host = await fakeHost(t)
  const draftId = await start(host)
  const { jobId } = await draw(host, draftId)
  const { phase, results: [concept] } = await progress(host, draftId, jobId)
  assert.equal(phase, 'done')
  assert.equal(concept.image, undefined)
  assert.equal(concept.previewError, 'The background is not flat. Draw it again.')
  const path = join(host.home, 'pet-studio', draftId, 'concepts', concept.id)
  assert.deepEqual(await readFile(path), image)
  assert.equal(await absent(path + '.preview.png'), true)
})
