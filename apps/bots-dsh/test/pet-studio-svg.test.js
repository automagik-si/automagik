import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { format, promisify } from 'node:util'
import { PNG } from 'pngjs'
import { pruneNodeModules } from '../../desktop/scripts/prune-runtime.mjs'
import { drawSvg, rasterizeSvg, SVG_BYTES, validateSvg } from '../src/host/pet-studio/svg-draw.js'
import { fakeSvgReview } from './fixtures/svg-review.js'

const clay = await readFile(new URL('./fixtures/clay-volume.svg', import.meta.url), 'utf8')
const clayReply = await readFile(new URL('./fixtures/clay-reply.txt', import.meta.url), 'utf8')
const execute = promisify(execFile)

test('SVG accepts uppercase hex, bounded RGB and RGBA, and pixel dimensions independently', () => {
  for (const paint of ['#FFFFFF', '#AbCd', 'rgb(52, 120, 212)', 'rgba(52, 120, 212, 0.45)', 'rgb(100%, 0%, 25%)']) {
    assert.ok(validateSvg(clay.replace('#fff', paint)))
  }
  for (const paint of ['rgb(256, 0, 0)', 'rgb(101%, 0%, 0%)', 'rgba(1, 2, 3, 1.01)', 'rgb(1, 2, NaN)']) {
    assert.throws(() => validateSvg(clay.replace('#fff', paint)), { code: 'bot/refused' })
  }
  assert.match(validateSvg(clay.replaceAll('="1024"', '="1024px"')), /width="1024" height="1024"/)
})

test('SVG drops comments and refuses adjacent XML declarations or unsafe markup', () => {
  const comment = '<!-- <!DOCTYPE svg> <!ENTITY x "private"> <![CDATA[<svg/>]]> <?fixture?> &private; -->'
  const add = extra => clay.replace('</svg>', extra + '</svg>')
  const markup = validateSvg('<?xml version="1.0" encoding="UTF-8"?>' + comment + add(comment))
  assert.ok(markup === validateSvg(clay))
  for (const declaration of ['<!DOCTYPE svg>', '<!ENTITY x "private">', '<![CDATA[<g/>]]>', '<?fixture?>',
    '<?xml version="1.0"?>', '&private;']) {
    assert.throws(() => validateSvg(add(comment + declaration)), { code: 'bot/refused' })
  }
})

test('SVG extracts one fenced document with surrounding prose and refuses two documents', () => {
  const fenced = '\x60\x60\x60svg\n' + clay + '\n\x60\x60\x60'
  const valid = validateSvg(clay)
  for (const reply of ['Here is the drawing.\n' + fenced, fenced + '\nThe canvas is transparent.']) {
    assert.ok(validateSvg(reply) === valid)
  }
  for (const reply of [clay + clay, fenced + '\n' + fenced, fenced + '\n' + clay]) {
    assert.throws(() => validateSvg(reply), { code: 'bot/refused' })
  }
})

test('a fenced clay reply follows the published SVG profile and renders without stored comments', async () => {
  const result = await drawSvg({
    model: 'opus', style: 'clay', prompt: 'Draw a rounded figure.', check() {},
    service: { answerReview: fakeSvgReview((_request, { text, images }) => {
      assert.equal(images, undefined)
      for (const instruction of ['1024px', '512 KiB', '4,000', '12,000', '24,576', '4,096', 'rgb(', 'rgba(',
        'url(#id)', 'xlink:href', 'stop-opacity', 'gradientTransform', 'clipPathUnits', 'DOCTYPE', 'CDATA',
        'stylesheets', 'filters', 'animation', 'on*', 'title', 'desc']) {
        assert.ok(text.includes(instruction), instruction)
      }
      return { model: 'claude-opus-5-5', modelAlias: 'opus', text: clayReply }
    }, { imageSupport: false }) },
  })
  assert.ok(result.svgSource.startsWith('<svg '))
  assert.doesNotMatch(result.svgSource, /<!--|Here is the drawing/)
  const png = PNG.sync.read(Buffer.from(result.base64, 'base64'))
  assert.deepEqual([png.width, png.height, png.data[3], png.data[(635 * 1024 + 512) * 4 + 3]], [1024, 1024, 0, 255])
})

test('the draw checks pinned Claude aliases against the concrete answering model', async () => {
  const draw = (model, identity) => drawSvg({ model, prompt: 'Draw a figure.', check() {},
    service: { answerReview: fakeSvgReview(() => ({ text: clay, ...identity })) } })
  for (const [alias, id] of [['opus', 'claude-opus-5-5'], ['sonnet', 'claude-sonnet-5-5'], ['haiku', 'claude-haiku-5-5']]) {
    assert.equal((await draw(alias, { model: id })).mimeType, 'image/png')
    assert.equal((await draw(id, { model: alias })).mimeType, 'image/png')
  }
  assert.equal((await draw('default', { model: 'claude-opus-5-5' })).mimeType, 'image/png')
  assert.equal((await draw('claude-opus-4-8', { model: 'claude-opus-4-8' })).mimeType, 'image/png')
  for (const [model, identity] of [
    ['opus', { model: 'claude-opus-4-8', modelAlias: 'opus' }],
    ['claude-opus-4-8', { model: 'opus' }],
    ['claude-opus-5-5[1m]', { model: 'claude-opus-5-5' }],
    ['default', { model: 'default' }],
    ['default', {}],
  ]) await assert.rejects(draw(model, identity), { code: 'bot/refused' })
})

test('each refused drawing traces only its validation reason', async t => {
  const stderr = t.mock.method(console, 'error', () => {})
  const add = extra => clay.replace('</svg>', extra + '</svg>')
  const comment = '<!-- private marker -->'
  const cases = [
    ['colour', clay.replace('#fff', 'rgb(900, 0, 0)')],
    ['doctype', add(comment + '<!DOCTYPE svg>')],
    ['entity', add(comment + '<title>&private;</title>')],
    ['cdata', add(comment + '<![CDATA[private]]>')],
    ['processing', add(comment + '<?private?>')],
    ['element', add('<filter/>')],
    ['attribute', add('<g onload="private"/>')],
    ['reference', add('<use href="#private"/>')],
    ['namespace', add('<g xmlns="urn:private"/>')],
    ['size', clay.replace('height="1024"', 'height="512"')],
    ['parse', add('<g id="private">')],
    ['shape', 'private prose without XML'],
    ['model', clay, 'other-private-model'],
  ]
  for (const [, text, model = 'fixture-model'] of cases) {
    await assert.rejects(drawSvg({ model: 'fixture-model', prompt: 'Draw a figure.', check() {},
      service: { answerReview: fakeSvgReview(() => ({ text, model })) } }), { code: 'bot/refused' })
  }
  const lines = stderr.mock.calls.map(call => format(...call.arguments))
  assert.deepEqual(lines, cases.map(([reason]) => 'Pet studio SVG draw: refused; step validate; reason ' + reason))
})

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
    service: { answerReview: fakeSvgReview((request, { text, images }) => {
      assert.equal(request.provider, 'acp-claude')
      assert.equal(request.model, 'claude-test')
      assert.equal(request.effort, 'high')
      assert.equal(request.signal, signal)
      assert.equal(request.untimed, true)
      assert.equal(request.image, true)
      assert.ok(request.maxBytes > SVG_BYTES)
      assert.equal(images, undefined)
      assert.match(text, /radialGradient/)
      assert.match(text, /bottom.right.*asleep.*silhouette/is)
      assert.ok(text.includes(prior))
      return { text: clay, model: 'claude-test' }
    }, { imageSupport: false }) },
  })
  assert.equal(result.mimeType, 'image/png')
  assert.equal(result.svgSource, validateSvg(clay))
})

test('refining a saved SVG uses the vector without sending the reference raster', async () => {
  const signal = new AbortController().signal
  const prior = validateSvg(clay)
  const input = { mediaType: 'image/png', data: await rasterizeSvg(prior) }
  for (const reference of [undefined, input]) {
    const result = await drawSvg({
      step: 'refine', model: 'claude-test', prompt: 'Change the eyes.', signal, check() {},
      svgSource: prior, input: reference,
      service: { answerReview: fakeSvgReview((request, { text, images }) => {
        assert.equal(images, undefined)
        assert.ok(text.includes(prior))
        assert.match(text, /Change the eyes/)
        return { text: clay, model: request.model }
      }, { imageSupport: false }) },
    })
    assert.equal(result.mimeType, 'image/png')
  }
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
    check() {}, service: { answerReview: fakeSvgReview((request, { images: [image] }) => {
      const bytes = Buffer.from(image.base64, 'base64')
      assert.ok(bytes.length <= 4 * 1024 * 1024)
      assert.ok(PNG.sync.read(bytes).width < width)
      return { text: clay, model: request.model }
    }) },
  })
})

test('drawing refuses a mismatched model, wrong raster dimensions, and cancellation during rendering', async t => {
  await assert.rejects(drawSvg({ model: 'expected', prompt: 'A round figure', check() {},
    service: { answerReview: fakeSvgReview(() => ({ text: clay, model: 'unexpected' })) },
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
