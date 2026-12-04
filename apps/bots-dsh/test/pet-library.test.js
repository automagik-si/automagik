import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

async function optionalModule(path) {
  const url = new URL(path, import.meta.url)
  return import(url).catch(error => {
    if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url === url.href) return {}
    throw error
  })
}

const { fixture } = await optionalModule('./caller-fixture.js')
const { createPets } = await optionalModule('../src/host/pets.js')
const id = 'test-pal'

function webp(width, height, color) {
  const bytes = Buffer.alloc(34)
  bytes.write('RIFF')
  bytes.write('WEBPVP8X', 8)
  bytes.writeUIntLE(width - 1, 24, 3)
  bytes.writeUIntLE(height - 1, 27, 3)
  bytes[32] = color
  return bytes
}

async function setup(t) {
  const deny = () => { throw new Error('Unexpected network access') }
  t.mock.method(globalThis, 'fetch', deny)
  const f = fixture(t, { beforeLoad: rt => { rt.codexHome = join(rt.home, 'codex') } })
  await f.start()
  const home = f.rt.home
  const dir = join(home, 'pets', id)
  const registry = join(home, 'pet-studio', 'made.json')
  const sheet = webp(1536, 2288, 3)
  const sleep = webp(1152, 208, 7)
  const pets = createPets?.({ home, codexHome: f.rt.codexHome, fetch: deny })
  await pets?.create('Test Pal', { description: 'Test description', sheet, sleep, studio: {
    draft: 'd-0000000000000001', base: Buffer.from('base'), sheet: Buffer.from('poses'), meta: {},
  } })
  const call = async (endpoint, fields) => (await (await f.postOwner(endpoint, fields)).json())
  const get = (part, headers) => f.routes.get('/api/omni-ui/pet').fetch(new Request(
    'http://localhost/api/omni-ui/pet?source=team&id=' + id + '&part=' + part, { headers },
  ))
  return { ...f, call, dir, get, home, registry, sheet, sleep }
}

test('rename keeps the id, pet files and content revision, and delete restores every wearer', async t => {
  const f = await setup(t)
  const before = (await f.call('pets')).value?.find(pet => pet.id === id)
  assert.match(before?.rev ?? '', /^[a-f0-9]+$/)
  const contentHash = createHash('sha256').update(f.sheet).update(f.sleep).digest('hex')
  assert.ok(contentHash.startsWith(before.rev))
  for (const botId of ['a', 'b']) assert.ok((await f.call('pet-use', { botId, source: 'team', id })).ok)
  const renamed = await f.call('pet-rename', { id, name: 'Test Pal Two' })
  assert.ok(renamed.ok)
  const after = (await f.call('pets')).value.find(pet => pet.id === id)
  assert.deepEqual(after, { ...before, name: 'Test Pal Two' })
  assert.deepEqual(await readFile(join(f.dir, 'spritesheet.webp')), f.sheet)
  assert.deepEqual(await readFile(join(f.dir, 'sleep.webp')), f.sleep)
  assert.ok((await f.call('pet-delete', { id })).ok)
  assert.equal(Object.values(f.saved().bots).some(bot => bot.avatar?.pet?.id === id), false)
  await assert.rejects(stat(f.dir), { code: 'ENOENT' })
  assert.equal(Object.hasOwn(JSON.parse(await readFile(f.registry, 'utf8')), id), false)
})

test('discovery restores a complete replace backup before staging cleanup', async t => {
  const f = await setup(t)
  const parent = join(f.home, 'pets')
  await mkdir(join(parent, '.' + id + '.123.00000000-0000-4000-8000-000000000000.tmp'))
  await rename(f.dir, join(parent, '.' + id + '.123.00000000-0000-4000-8000-000000000000.old'))
  const list = await f.call('pets')
  assert.equal(list.value?.find(pet => pet.id === id)?.made, true)
  assert.deepEqual(await readFile(join(f.dir, 'spritesheet.webp')), f.sheet)
})

test('team sheet and sleep responses revalidate their own bytes', async t => {
  const f = await setup(t)
  const sheet = await f.get('sheet')
  assert.match(sheet.headers.get('cache-control') ?? '', /(?:^|,\s*)no-cache(?:,|$)/)
  const tag = sheet.headers.get('etag')
  assert.ok(tag)
  assert.equal((await f.get('sheet', { 'if-none-match': tag })).status, 304)
  const sleepTag = (await f.get('sleep')).headers.get('etag')
  assert.ok(sleepTag)
  assert.notEqual(sleepTag, tag)
  await writeFile(join(f.dir, 'spritesheet.webp'), webp(1536, 2288, 9))
  const changed = await f.get('sheet', { 'if-none-match': tag })
  assert.equal(changed.status, 200)
  assert.notEqual(changed.headers.get('etag'), tag)
})

test('an adopted team pet cannot be renamed, edited or deleted through the library', async t => {
  const f = await setup(t)
  const dir = join(f.home, 'pets', 'adopted')
  await mkdir(dir)
  await writeFile(join(dir, 'pet.json'), JSON.stringify({ id: 'adopted', displayName: 'Test Adopted', from: 'pet-studio' }))
  await writeFile(join(dir, 'spritesheet.webp'), f.sheet)
  assert.equal((await f.call('pet-rename', { id: 'adopted', name: 'Test Pet' })).error?.code, 'bot/refused')
  for (const endpoint of ['pet-studio-edit', 'pet-delete']) {
    assert.equal((await f.call(endpoint, { id: 'adopted' })).error?.code, 'bot/refused')
  }
  assert.ok(await stat(dir))
})
