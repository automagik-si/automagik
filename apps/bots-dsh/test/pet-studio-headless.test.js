import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import fs, {
  mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { PNG } from 'pngjs'
import {
  CHROMA_KEYS, DRAWING_BYTES, assertCodexV2PetFolder, createHeadlessPetStudio,
  DRAWING_UNAVAILABLE, composeAndExportPet, createHttpImageProvider, createWebpCodec,
  validateCodexV2Manifest, validateCodexV2PetFolder,
  writeCodexV2PetFolder,
} from '@automagik/bots-dsh/pet-studio'
import { createPets } from '../src/host/pets.js'

const builtin = fileURLToPath(new URL('../src/host/pets/', import.meta.url))
const refused = { code: 'bot/refused' }
const strict = { requireFrames: true, strictLayout: true, verifyPixels: true }
const png = (side, data) => PNG.sync.write({ width: side, height: side, data })
const small = png(10, Buffer.alloc(400))
const base64 = small.toString('base64')

async function scratch(t) {
  const home = await mkdtemp(join(tmpdir(), 'pet-studio-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

test('public subpaths load in a fresh Node process without a harness or Electron', () => {
  const names = {
    prompts: ['conceptPrompt', 'PROMPT_MAX', 'cleanBrief'], compose: ['composeFrames'],
    'svg-draw': ['validateSvg'], studio: ['createPetStudio'],
    validator: ['validateCodexV2Manifest'],
    'http-provider': ['createHttpImageProvider'], codec: ['createWebpCodec'],
    '': ['cleanBrief', 'createHeadlessPetStudio', 'composePet', 'composeAndExportPet',
      'mattePreview',
      'loadSvgDraw', 'writeCodexV2PetFolder', 'validateCodexV2PetFolder', 'assertImageProvider'],
  }
  execFileSync(process.execPath, ['--input-type=module', '-e', [
    "import assert from 'node:assert/strict'",
    "import { registerHooks } from 'node:module'",
    'registerHooks({ resolve(name, ctx, next) {',
    "  assert.ok(!name.startsWith('@deepseek-ai/') && name !== 'electron', name)",
    '  return next(name, ctx)',
    '} })',
    'for (const [key, names] of Object.entries(' + JSON.stringify(names) + ')) {',
    "  const mod = await import('@automagik/bots-dsh/pet-studio' + (key && '/' + key))",
    '  for (const name of names) assert.ok(name in mod, name)',
    '}',
  ].join('\n')], {
    cwd: new URL('../', import.meta.url), env: { ...process.env, NODE_OPTIONS: '' },
  })
})

async function serve(t, handler) {
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    handler(req, res, Buffer.concat(chunks))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return 'http://127.0.0.1:' + server.address().port
}

test('HTTP generation, multipart and JSON edits, SSE partials and raw PNG', async t => {
  const requests = []
  const url = await serve(t, (req, res, body) => {
    requests.push({ path: req.url, headers: req.headers, body })
    if (req.url === '/png') return res.writeHead(200, { 'Content-Type': 'image/png' }).end(small)
    if (req.url === '/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const event of ['partial_image', 'completed']) {
        res.write('event: image_generation.' + event + '\r\ndata: ')
        res.write(JSON.stringify({ b64_json: base64 }) + '\r\n\r\n')
      }
      return res.end()
    }
    res.end(JSON.stringify(req.url.endsWith('/edits')
      ? { image: { base64 } } : { data: [{ b64_json: base64 }] }))
  })
  const options = {
    baseUrl: url + '/v1/', model: 'draw', editModel: 'edit',
    getToken: async ({ step }) => 'fixture-' + step,
    getHeaders: ({ step }) => ({ 'x-step': step }), headers: { 'x-mode': 'test' },
  }
  const provider = createHttpImageProvider(options)
  const prompt = 'A pet'
  const input = { data: small, mediaType: 'image/png' }
  assert.equal((await provider.draw({ prompt, step: 'concepts' })).base64, base64)
  assert.equal((await provider.draw({ prompt, input, step: 'sheet' })).base64, base64)
  const json = createHttpImageProvider({ ...options, editMode: 'json' })
  await json.draw({ prompt, input, step: 'refine' })
  const [generation, edit, change] = requests
  assert.equal(generation.path, '/v1/images/generations')
  assert.equal(generation.headers.authorization, 'Bearer fixture-concepts')
  assert.equal(generation.headers['x-step'], 'concepts')
  assert.equal(generation.headers['x-mode'], 'test')
  assert.deepEqual(JSON.parse(generation.body), { prompt, model: 'draw', size: '1024x1024' })
  assert.equal(edit.path, '/v1/images/edits')
  const form = await new Response(edit.body, { headers: edit.headers }).formData()
  assert.equal(form.get('model'), 'edit')
  assert.equal(form.get('prompt'), prompt)
  assert.deepEqual(Buffer.from(await form.get('image[]').arrayBuffer()), small)
  assert.deepEqual(JSON.parse(change.body).image, { base64, mimeType: 'image/png' })
  const partials = []
  const stream = createHttpImageProvider({ generateUrl: url + '/stream', stream: true })
  const final = await stream.draw({ prompt, onPartial: value => partials.push(value) })
  assert.deepEqual(partials, [base64])
  assert.equal(final.base64, base64)
  assert.equal(JSON.parse(requests[3].body).partial_images, 2)
  const raw = createHttpImageProvider({ generateUrl: url + '/png' })
  assert.deepEqual(await raw.draw({ prompt }), { base64, mimeType: 'image/png' })
})

test('SSE errors stop the stream and expose only the standard refusal', async () => {
  const blocked = 'The image was blocked by the drawing service. Change the prompt and try again.'
  for (const [event, data, message] of [
    ['error', { code: 'unknown' }, DRAWING_UNAVAILABLE],
    ['image_generation.failed', { error: { code: 'content_policy_violation' } }, blocked],
    ['error', { code: 'moderation_blocked' }, blocked],
    ['message', { type: 'response.failed', response: { error: { code: 'safety_violation' } } },
      blocked],
  ]) {
    let cancelled = false
    const body = new ReadableStream({
      start(controller) {
        const payload = JSON.stringify({ ...data, message: 'internal detail' })
        controller.enqueue(Buffer.from(`event: ${event}\ndata: ${payload}\n\n`))
        controller.enqueue(Buffer.from('event: image.completed\ndata: {"base64":"YQ=="}\n\n'))
      },
      cancel() { cancelled = true },
    })
    const provider = createHttpImageProvider({
      baseUrl: 'https://example.invalid', stream: true,
      fetch: async () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    })
    await assert.rejects(provider.draw({ prompt: 'pet' }), { ...refused, message })
    assert.equal(cancelled, true)
  }
})

test('HTTP refuses unsafe endpoints, redirects, remote URLs, oversize and leaks', async t => {
  for (const baseUrl of ['http://example.invalid', 'https://user:pass@example.invalid']) {
    assert.throws(() => createHttpImageProvider({ baseUrl }), refused)
  }
  let unexpected = 0
  const url = await serve(t, (req, res) => {
    if (req.url === '/redirect') return res.writeHead(302, { location: '/other' }).end()
    if (req.url === '/external') {
      return res.end(JSON.stringify({ data: [{ url: url + '/other' }] }))
    }
    if (req.url === '/large') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      res.write(Buffer.alloc(DRAWING_BYTES))
      return res.end(Buffer.alloc(1))
    }
    if (req.url === '/slow') return
    if (req.url === '/other') unexpected++
    res.writeHead(Number(req.url.slice(1)) || 500)
    res.end('content_policy ' + req.headers.authorization)
  })
  const draw = (path, options = {}, signal) => createHttpImageProvider({
    generateUrl: url + '/' + path, apiKey: 'fixture-private', ...options,
  }).draw({ prompt: 'pet', signal })
  for (const path of ['redirect', 'external', 'large', 401, 403, 429, 500]) {
    await assert.rejects(draw(path), error =>
      error.code === 'bot/refused' && !error.message.includes('fixture-private'))
  }
  assert.equal(unexpected, 0)
  await assert.rejects(draw(400), /blocked/)
  await assert.rejects(draw('slow', { timeoutMs: 20 }), /timed out/)
  await assert.rejects(draw('slow', {}, AbortSignal.abort()), { name: 'AbortError' })
  await assert.rejects(draw('network', {
    fetch: async () => { throw new Error('fixture-private') },
  }), error => error.code === 'bot/refused' && !error.message.includes('fixture-private'))
})

function drawing({ prompt, step }) {
  const key = CHROMA_KEYS.find(item => prompt.includes(item.hex))
  const side = step === 'sheet' ? 400 : 200
  const bytes = Buffer.alloc(side * side * 4, Buffer.from([...key.rgb, 255]))
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      if (x % 200 >= 64 && x % 200 < 136 && y % 200 >= 38 && y % 200 < 162) {
        bytes.set([48, 35, 25, 255], (y * side + x) * 4)
      }
    }
  }
  return { base64: png(side, bytes).toString('base64') }
}

test('refinement preserves sheet colors and prompts only for the change', async t => {
  const prompts = []
  const provider = { id: 'fixture', draw({ prompt }) {
    prompts.push(prompt)
    return { base64 }
  } }
  const draftsDir = await scratch(t)
  const studio = createHeadlessPetStudio({ draftsDir, provider, useWorker: false })
  t.after(() => studio.dispose())
  const { draftId } = await studio.start()
  const { concepts } = await studio.drawConcepts({ draftId, prompt: 'A magenta owl', count: 1 })
  const { concept } = await studio.refineConcept({
    draftId, from: concepts[0].id, prompt: ' Small glasses ',
  })
  const { key } = await studio.drawSheet({ draftId, from: concept.id })
  assert.notEqual(key.hex, '#FF00FF')
  assert.notEqual(concept.key.hex, '#FF00FF')
  assert.equal(concept.description, 'A magenta owl Small glasses')
  assert.match(prompts[1], /this change: Small glasses\./)
  assert.doesNotMatch(prompts[1], /A magenta owl/)
})

test('concepts validate the count and use the cleaned brief and its style', async t => {
  const calls = []
  const provider = { id: 'fixture', nativeAlpha: true, draw(args) {
    calls.push(args)
    return { base64 }
  } }
  const studio = createHeadlessPetStudio({ draftsDir: await scratch(t), provider })
  t.after(() => studio.dispose())
  const { draftId } = await studio.start()
  const brief = { name: 'Owl', description: 'An owl', colors: [], features: [], style: 'clay' }
  const args = { draftId, brief, count: 1, style: 'freeform' }
  for (const count of [0, 1.5, 4]) {
    await assert.rejects(studio.drawConcepts({ ...args, count }), refused)
  }
  await assert.rejects(studio.drawConcepts({ ...args, brief: { ...brief, colors: ['bad'] } }),
    refused)
  assert.equal(calls.length, 0)
  await studio.drawConcepts({ ...args, brief: { ...brief, name: ' Owl ', extra: true } })
  assert.equal(calls[0].style, 'clay')
  assert.ok(calls[0].prompt.includes(JSON.stringify(brief)))
  assert.deepEqual((await studio.getDraft(draftId)).brief, brief)
})

test('WASM worker exports only checked images and DSH lists the result', async t => {
  const home = await scratch(t)
  const draftsDir = join(home, 'drafts')
  const provider = { id: 'fixture', nativeAlpha: false, draw: drawing }
  const studio = createHeadlessPetStudio({ draftsDir, providers: [provider], codec: 'wasm' })
  t.after(() => studio.dispose())
  assert.equal((await createWebpCodec()).kind, 'wasm')
  const { draftId } = await studio.start()
  const dir = join(draftsDir, draftId)
  assert.equal((await stat(dir)).mode & 0o777, 0o700)
  assert.equal((await stat(join(dir, 'draft.json'))).mode & 0o777, 0o600)
  await studio.addReference({ draftId, base64 })
  const { concepts } = await studio.drawConcepts({ draftId, prompt: 'A cub' })
  assert.equal(concepts.length, 2)
  const preview = PNG.sync.read(Buffer.from(concepts[0].previewBase64, 'base64'))
  assert.equal(preview.data[3], 0)
  const { concept } = await studio.refineConcept({
    draftId, from: concepts[0].id, prompt: 'Small ears',
  })
  await studio.drawSheet({ draftId, from: concept.id })
  const phases = []
  const { report, sheet } = await studio.compose({ draftId, onPhase: phase => phases.push(phase) })
  assert.deepEqual(phases, ['cutting-out', 'animating', 'checking'])
  assert.deepEqual(report.map(line => line.ok && line.id),
    Array.from({ length: 10 }, (_, i) => 'V' + (i + 1)))
  const targetDir = join(home, 'pets', 'cub')
  const options = { draftId, targetDir, id: 'cub', displayName: 'Cub', verifyPixels: true }
  await assert.rejects(studio.exportPet({ ...options, targetDir: dir }), refused)
  const atlas = join(dir, 'compose', 'spritesheet.webp')
  await writeFile(atlas, Buffer.from('changed'))
  await assert.rejects(studio.exportPet(options), refused)
  await writeFile(atlas, sheet)
  const saved = await studio.exportPet(options)
  assert.equal(saved.validation.frameCount, 79)
  assert.deepEqual(await readdir(draftsDir), [])
  assert.deepEqual((await readdir(targetDir)).sort(),
    ['frames', 'pet.json', 'sleep.webp', 'spritesheet.webp'])
  await assertCodexV2PetFolder(targetDir, strict)
  const listed = await createPets({ home, codexHome: join(home, 'unused') }).list()
  assert.ok(listed.some(pet => pet.id === 'cub' && pet.source === 'team' && pet.sleep))
})

test('minimal builtins, required sleep and invalid manifest fields', async () => {
  await assertCodexV2PetFolder(join(builtin, 'genie-clay'))
  const wisp = join(builtin, 'wisp')
  await assert.rejects(assertCodexV2PetFolder(wisp), refused)
  const { manifest } = await assertCodexV2PetFolder(wisp, { requireSleep: false })
  for (const change of [
    { id: '..' }, { spriteVersionNumber: 1 }, { displayName: 'a\nb' }, { description: 'a\0' },
    { displayName: ' ' }, { spritesheetPath: 'other.webp' }, { rows: [] },
  ]) assert.equal(validateCodexV2Manifest({ ...manifest, ...change }).ok, false)
})

test('rejects unsafe layout, missing files, bad headers, rows and frame mismatches', async t => {
  const home = await scratch(t)
  const dir = join(home, 'pet')
  const source = join(builtin, 'genie-clay')
  const sheet = await readFile(join(source, 'spritesheet.webp'))
  const sleep = await readFile(join(source, 'sleep.webp'))
  const args = { id: 'test', displayName: 'Test', sheet, sleep }
  // Six bytes give VP8L valid dimensions, but the next chunk cannot complete its header.
  const short = Buffer.concat([sheet.subarray(0, 26), Buffer.from('JUNK'), Buffer.alloc(4)])
  short.writeUInt32LE(short.length - 8, 4)
  short.writeUInt32LE(6, 16)
  await assert.rejects(writeCodexV2PetFolder(dir, { ...args, sheet: short, includeFrames: false }),
    { ...refused, message: 'Invalid or oversized WebP atlas.' })
  const { manifest } = await writeCodexV2PetFolder(dir, args)
  const invalid = async (options = {}) => {
    const result = await validateCodexV2PetFolder(dir, options)
    assert.ok(!result.ok && result.errors.length && result.checks.some(check => !check.ok))
  }
  for (const file of ['pet.json', 'spritesheet.webp', 'sleep.webp', 'frames/idle-0.png']) {
    const path = join(dir, file)
    const held = join(home, 'held')
    await rename(path, held)
    await invalid()
    await symlink(held, path)
    await invalid()
    await rm(path)
    await writeFile(path, 'damaged')
    await invalid()
    await rename(held, path)
  }
  for (const name of ['draft.json', 'studio', 'frames/stray.png', 'frames/extra.txt']) {
    const path = join(dir, name)
    if (name === 'studio') await mkdir(path)
    else await writeFile(path, '')
    await invalid({ strictLayout: true })
    await rm(path, { recursive: true })
  }
  for (const change of [
    rows => { rows.look.files[0] = '../escape.png' },
    rows => { rows.look.files[0] = rows.idle.files[0] },
    rows => { rows.sleep.ms[0]++ },
    rows => { rows.sleep.cells[0][0]++ },
    rows => { rows.other = {} },
    rows => { delete rows.review },
  ]) {
    const bad = structuredClone(manifest)
    change(bad.rows)
    await writeFile(join(dir, 'pet.json'), JSON.stringify(bad))
    await invalid()
  }
  await writeFile(join(dir, 'pet.json'), JSON.stringify(manifest))
  const v1 = await createWebpCodec('wasm')
  const wrong = await v1.encode({
    width: 1536, height: 1872, data: new Uint8ClampedArray(1536 * 1872 * 4),
  })
  await writeFile(join(dir, 'spritesheet.webp'), Buffer.from(wrong))
  await invalid()
  await writeFile(join(dir, 'spritesheet.webp'), sheet)
  await writeFile(join(dir, 'sleep.webp'), sheet)
  await invalid()
  await writeFile(join(dir, 'sleep.webp'), sleep)
  const frame = join(dir, 'frames/idle-0.png')
  await writeFile(frame, small)
  await invalid()
  const data = Buffer.alloc(192 * 208 * 4)
  await writeFile(frame, PNG.sync.write({ data, width: 192, height: 208 }))
  await assertCodexV2PetFolder(dir)
  await invalid({ verifyPixels: true })
  await assert.rejects(writeCodexV2PetFolder(dir, {
    ...args, includeFrames: false, extraManifest: { oversized: 'x'.repeat(262144) },
  }), error => error.code === 'bot/refused' && !error.validation.ok)
  assert.deepEqual(await readdir(home), ['pet'])
  await assertCodexV2PetFolder(dir)
  await writeCodexV2PetFolder(dir, { ...args, includeFrames: false })
  assert.equal((await assertCodexV2PetFolder(dir)).hasFrames, false)
})

test('draft limits, resume, expiry, removal and cancellation', async t => {
  let clock = 0
  const started = Promise.withResolvers()
  const provider = { id: 'slow', draw: () => {
    started.resolve()
    return new Promise(() => {})
  } }
  const studio = createHeadlessPetStudio({
    draftsDir: await scratch(t), provider, now: () => clock, limits: { drafts: 1, references: 1 },
  })
  assert.deepEqual(await studio.start({ resume: true }), {})
  const { draftId } = await studio.start()
  await assert.rejects(studio.start(), refused)
  const { refs } = await studio.addReference({ draftId, bytes: small })
  await assert.rejects(studio.addReference({ draftId, bytes: small }), refused)
  assert.equal((await studio.start({ resume: true })).draftId, draftId)
  await studio.removeReference({ draftId, refId: refs[0].id })
  assert.deepEqual((await studio.getDraft(draftId)).refs, [])
  clock += 8 * 86400000
  const next = await studio.start()
  assert.notEqual(next.draftId, draftId)
  await studio.discard(next.draftId)
  const last = await studio.start()
  const work = studio.drawConcepts({ draftId: last.draftId, prompt: 'pet' })
  await started.promise
  studio.dispose()
  await assert.rejects(work, { name: 'AbortError' })
})

test('one-shot in-process composition accepts a custom codec and verifies real pixels', async t => {
  const home = await scratch(t)
  const webp = await createWebpCodec('wasm')
  const codec = {
    encode: webp.encode, decode: webp.decode,
    decodeWebp: webp.decode, decodePng: bytes => PNG.sync.read(bytes),
  }
  const key = CHROMA_KEYS[0]
  const art = step => Buffer.from(drawing({ step, prompt: key.hex }).base64, 'base64')
  const saved = await composeAndExportPet({
    base: art('concepts'), sheet: art('sheet'), baseKey: key, sheetKey: key,
    id: 'custom', displayName: 'Custom', targetDir: join(home, 'custom'),
    useWorker: false, codec, verifyPixels: true,
  })
  assert.equal(saved.validation.frameCount, 79)
  assert.equal(saved.report.length, 10)
  assert.ok(Buffer.isBuffer(saved.sheet) && Buffer.isBuffer(saved.sleep))
  const frame = join(saved.dir, 'frames', 'idle-0.png')
  const damaged = await readFile(frame)
  damaged[damaged.length - 1] ^= 1
  await writeFile(frame, damaged)
  assert.equal((await validateCodexV2PetFolder(saved.dir)).ok, false)
})

test('a failed final rename restores the previous pet and removes staging', async t => {
  const home = await scratch(t)
  const dir = join(home, 'pet')
  const source = join(builtin, 'genie-clay')
  const options = {
    id: 'pet', displayName: 'Original', includeFrames: false,
    sheet: await readFile(join(source, 'spritesheet.webp')),
    sleep: await readFile(join(source, 'sleep.webp')),
  }
  await writeCodexV2PetFolder(dir, options)
  const move = fs.rename
  const mock = t.mock.method(fs, 'rename', async (from, to) => {
    if (from.endsWith('.tmp') && to === dir) throw new Error('Fixture rename failure')
    return move(from, to)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(writeCodexV2PetFolder(dir, { ...options, displayName: 'Replacement' }),
      /Fixture rename failure/)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual(await readdir(home), ['pet'])
  const result = await assertCodexV2PetFolder(dir, { strictLayout: true })
  assert.equal(result.manifest.displayName, 'Original')
})
