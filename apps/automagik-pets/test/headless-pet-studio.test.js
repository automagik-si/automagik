import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, readdir, rm, unlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import sharp from 'sharp'
import { bakePet } from '@automagik/pets'
import {
  createHeadlessPetStudio, createHttpImageProvider, createWebpCodec,
} from '@automagik/pets/pet-studio'
import {
  buildCodexV2RowsManifest, validateCodexV2PetFolder,
} from '@automagik/pets/validator'
import { rowsManifest } from '../src/art.js'

const verification = {
  requireSleep: true, requireRows: true, requireFrames: true,
  verifyPixels: true, strictLayout: true, codec: 'sharp',
}

async function scratch(t) {
  const home = await mkdtemp(join(tmpdir(), 'pet-export-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

function cli(dir, valid) {
  const run = spawnSync(process.execPath, [
    'bin/automagik-pets.js', 'validate', dir, '--require-frames', '--verify-pixels', '--json',
  ], { cwd: new URL('../', import.meta.url), encoding: 'utf8' })
  assert.equal(run.status, valid ? 0 : 1, run.stderr + run.stdout)
  assert.equal(JSON.parse(run.stdout).ok, valid)
}

test('a studio outside the checkout resolves Sharp from the working directory', async t => {
  const source = new URL('../../bots-dsh/src/host/pet-studio/', import.meta.url)
  const copy = join(await scratch(t), 'pet-studio')
  await cp(source, copy, { recursive: true })
  const url = pathToFileURL(join(copy, 'codec.js'))
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', [
    'const { createWebpCodec } = await import(process.argv[1])',
    "console.log((await createWebpCodec('sharp')).kind)",
  ].join('\n'), url.href], { cwd: new URL('../', import.meta.url), encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout.trim(), 'sharp')
})

test('the bake manifest, frame pixels and CLI agree with the shared validator', async t => {
  assert.deepEqual(buildCodexV2RowsManifest({ includeNeutral: true }), rowsManifest())
  const home = await scratch(t)
  const { dir } = await bakePet('kitty-blue', { home })
  const result = await validateCodexV2PetFolder(dir, { ...verification, expectedId: 'kitty-blue' })
  assert.deepEqual(result.errors, [])
  assert.equal(result.frameCount, 80)
  cli(dir, true)
  await unlink(join(dir, 'frames', 'neutral-0.png'))
  cli(dir, false)
})

function art(side) {
  const data = Buffer.alloc(side * side * 4)
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      if (x % 200 >= 64 && x % 200 < 136 && y % 200 >= 38 && y % 200 < 162) {
        data.set([48, 35, 25, 255], (y * side + x) * 4)
      }
    }
  }
  return sharp(data, { raw: { width: side, height: side, channels: 4 } }).png().toBuffer()
}

test('authenticated HTTP draws and the Sharp worker export a frame-perfect studio pet', async t => {
  const home = await scratch(t)
  assert.equal((await createWebpCodec('sharp')).kind, 'sharp')
  const base = await art(200)
  const sheet = await art(400)
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    requests.push({ url: req.url, auth: req.headers.authorization, body })
    res.writeHead(200, { 'Content-Type': 'image/png' })
    res.end(requests.length === 3 ? sheet : base)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const provider = createHttpImageProvider({
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1/',
    apiKey: 'fixture', nativeAlpha: true, editMode: 'json',
  })
  const draftsDir = join(home, 'drafts')
  const studio = createHeadlessPetStudio({ draftsDir, provider, codec: 'sharp' })
  t.after(() => studio.dispose())
  const { draftId } = await studio.start()
  await studio.addReference({ draftId, bytes: base })
  const { concepts } = await studio.drawConcepts({ draftId, prompt: 'A cub', count: 1 })
  const { concept } = await studio.refineConcept({
    draftId, from: concepts[0].id, prompt: 'Round ears',
  })
  await studio.drawSheet({ draftId, from: concept.id })
  assert.equal(requests.length, 3)
  for (const { url, auth, body } of requests) {
    assert.equal(url, '/v1/images/edits')
    assert.equal(auth, 'Bearer fixture')
    assert.equal(body.background, 'transparent')
    assert.equal(body.image.mimeType, 'image/png')
  }
  const { report } = await studio.compose({ draftId })
  assert.equal(report.length, 10)
  assert.ok(report.every(check => check.ok))
  const targetDir = join(home, 'pets', 'cub')
  await studio.exportPet({ draftId, targetDir, id: 'cub', displayName: 'Cub', verifyPixels: true })
  assert.deepEqual(await readdir(draftsDir), [])
  const result = await validateCodexV2PetFolder(targetDir, verification)
  assert.deepEqual(result.errors, [])
  assert.equal(result.frameCount, 79)
  cli(targetDir, true)
})
