import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { PNG } from 'pngjs'
import { pruneNodeModules } from '../../desktop/scripts/prune-runtime.mjs'
import { drawSvg, rasterizeSvg, SVG_BYTES, validateSvg } from '../src/host/pet-studio/svg-draw.js'

const clay = await readFile(new URL('./fixtures/clay-volume.svg', import.meta.url), 'utf8')
const execute = promisify(execFile)

test('a clay SVG renders a transparent 1024 square and the XML profile refuses disallowed markup', async () => {
  const png = PNG.sync.read(await rasterizeSvg(validateSvg(clay)))
  assert.deepEqual([png.width, png.height, png.data[3]], [1024, 1024, 0])
  assert.equal(png.data[(500 * 1024 + 505) * 4 + 3], 255)
  for (const extra of ['<!DOCTYPE svg>', '<filter/>', '<text/>', '<g style="fill:red"/>',
    '<use href="https://invalid.example/image"/>', '<g xmlns="urn:untrusted"/>',
    '<rect width="99999"/>', '<title>&unapproved;</title>', '<g id="loop"><use href="#loop"/></g>']) {
    assert.throws(() => validateSvg(clay.replace('</svg>', extra + '</svg>')), { code: 'bot/refused' })
  }
  assert.throws(() => validateSvg(clay.replace('width="1024"', 'width="12"')), { code: 'bot/refused' })
  assert.throws(() => validateSvg(clay + ' '.repeat(SVG_BYTES)), { code: 'bot/refused' })
  const abort = AbortSignal.abort()
  await assert.rejects(rasterizeSvg(clay, abort), { name: 'AbortError' })
})

test('drawing carries the chosen model, budget, clay lighting and full validated SVG conditioning', async () => {
  const prior = validateSvg(clay.replace('</svg>', '<desc>' + 'body '.repeat(1200) + '</desc></svg>'))
  const signal = new AbortController().signal
  const result = await drawSvg({
    step: 'sheet', style: 'clay', svgSource: prior, prompt: 'Fixture prompt', signal, check() {},
    model: 'claude-test', effort: 'high', accountGeneration: 2,
    service: { async answerReview(request) {
      assert.equal(request.provider, 'acp-claude')
      assert.equal(request.model, 'claude-test')
      assert.equal(request.effort, 'high')
      assert.equal(request.signal, signal)
      assert.equal(request.untimed, true)
      assert.equal(request.image, true)
      assert.ok(request.maxBytes > SVG_BYTES)
      const { text } = request.readPrompt()
      assert.match(text, /radialGradient/)
      assert.match(text, /bottom.right.*asleep.*silhouette/is)
      assert.ok(text.includes(prior))
      return { text: clay, model: 'claude-test' }
    } },
  })
  assert.equal(result.mimeType, 'image/png')
  assert.equal(result.svgSource, validateSvg(clay))
})

test('the pruned production dependency profile renders the SVG offline from scratch', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'pet-svg-profile-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const plugin = new URL('../', import.meta.url)
  const manifest = JSON.parse(await readFile(new URL('package.json', plugin), 'utf8'))
  const modules = join(profile, 'node_modules')
  for (const name of ['@resvg/resvg-wasm', '@xmldom/xmldom', 'jpeg-js', 'pngjs']) {
    assert.ok(manifest.dependencies[name], name)
    const target = join(modules, name)
    if (name.startsWith('@')) await mkdir(join(modules, name.split('/')[0]), { recursive: true })
    await cp(new URL('node_modules/' + name, plugin), target, { recursive: true, dereference: true })
  }
  assert.ok(manifest.files.includes('src/host/'))
  await cp(new URL('src', plugin), join(profile, 'src'), { recursive: true })
  await writeFile(join(profile, 'package.json'), JSON.stringify({ type: 'module' }))
  await writeFile(join(profile, 'drawing.svg'), clay)
  pruneNodeModules(modules, { docs: false })
  await writeFile(join(profile, 'render.mjs'), `
    import { readFileSync } from 'node:fs';
    import { PNG } from 'pngjs';
    import { validateSvg, rasterizeSvg } from './src/host/pet-studio/svg-draw.js';
    globalThis.fetch = () => { throw new Error('Unexpected network access') };
    const png = PNG.sync.read(await rasterizeSvg(validateSvg(readFileSync('drawing.svg', 'utf8'))));
    console.log(JSON.stringify([png.width, png.height, png.data[3]]));
  `)
  const { stdout } = await execute(process.execPath, ['render.mjs'], {
    cwd: profile, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
  })
  assert.deepEqual(JSON.parse(stdout), [1024, 1024, 0])
})

test('a large binary reference is resized to a PNG within the review input limit', async () => {
  const width = 1200
  const pixels = { width, height: width, data: Buffer.alloc(width * width * 4) }
  // Vary every channel so the original PNG exceeds the binary allowance.
  let bits = 1
  for (let i = 0; i < pixels.data.length; i++) {
    bits ^= bits << 13
    bits ^= bits >>> 17
    bits ^= bits << 5
    pixels.data[i] = bits & 255
  }
  const data = PNG.sync.write(pixels)
  assert.ok(data.length > 4 * 1024 * 1024)
  await drawSvg({ model: 'fixture-model', prompt: 'A round figure', input: { data, pixels, mediaType: 'image/png' },
    check() {}, service: { async answerReview(request) {
      const [image] = request.readPrompt().images
      const bytes = Buffer.from(image.base64, 'base64')
      assert.ok(bytes.length <= 4 * 1024 * 1024)
      assert.ok(PNG.sync.read(bytes).width < width)
      return { text: clay, model: request.model }
    } },
  })
})

test('drawing refuses a mismatched model, wrong raster dimensions, and cancellation during rendering', async t => {
  await assert.rejects(drawSvg({ model: 'expected', prompt: 'A round figure', check() {},
    service: { answerReview: async () => ({ text: clay, model: 'unexpected' }) },
  }), { code: 'bot/refused' })
  await assert.rejects(rasterizeSvg(clay.replace('height="1024"', 'height="512"')), { code: 'bot/refused' })
  const cancel = new AbortController()
  const drawing = rasterizeSvg(clay, cancel.signal)
  cancel.abort()
  await assert.rejects(drawing, { name: 'AbortError' })
  const expired = AbortSignal.abort()
  t.mock.method(AbortSignal, 'timeout', ms => { assert.equal(ms, 15_000); return expired })
  await assert.rejects(rasterizeSvg(clay), { code: 'bot/refused' })
})
