import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { canary, reference, itemId, vaultId } from './fixtures/fake-sdk.mjs'

const token = (...parts) => ['ops', 'synthetic', ...parts].join('_')
const unavailable = { id: 1, ok: false, code: 'unavailable' }
const sdk = new URL('./fixtures/fake-sdk.mjs', import.meta.url).href

function start(t, entry = new URL('../src/worker.js', import.meta.url), specifier = sdk) {
  const worker = new Worker(entry, { env: {}, execArgv: [], stdout: true, stderr: true, workerData: { sdk: specifier } })
  worker.stdout.resume()
  worker.stderr.resume()
  t.after(() => worker.terminate())
  return (message, id = 1) => new Promise((resolve, reject) => {
    function cleanup() {
      worker.off('message', reply)
      worker.off('error', fail)
      worker.off('exit', fail)
    }
    function reply(value) {
      cleanup()
      resolve(value)
    }
    function fail() {
      cleanup()
      reject(new Error('Worker exited before replying'))
    }
    worker.on('message', reply)
    worker.on('error', fail)
    worker.on('exit', fail)
    worker.postMessage({ id, ...message })
  })
}

function installedFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'onepassword-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  for (const name of ['worker.js', 'sdk-pin.js']) cpSync(new URL('../src/' + name, import.meta.url), join(root, 'src', name))
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    type: 'module', version: '1.2.3', bundleDependencies: ['@1password/sdk', '@1password/sdk-core'],
  }))
  const marker = join(root, 'sdk-imported')
  const packages = {}
  for (const name of ['@1password/sdk', '@1password/sdk-core']) {
    const folder = join(root, 'node_modules', name)
    const manifest = JSON.stringify({ name, version: '0.5.0', main: 'index.js' })
    const entry = name === '@1password/sdk'
      ? `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'loaded'); exports.createClient = async () => ({ vaults: { list: async () => [{ id: '${vaultId}', title: 'Fixture' }] } });`
      : 'module.exports = {}'
    const files = {}
    for (const [path, contents] of [['package.json', manifest], ['index.js', entry]]) {
      const file = join(folder, path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, contents)
      files[path] = createHash('sha256').update(contents).digest('hex')
    }
    packages[name] = {
      version: '0.5.0',
      integrity: 'sha512-' + Buffer.alloc(64).toString('base64'),
      url: `https://registry.npmjs.org/${name}/-/${name.split('/')[1]}-0.5.0.tgz`,
      files,
    }
  }
  writeFileSync(join(root, 'sdk-pin.json'), JSON.stringify({
    packages, prunable: ['*.map', '*.d.ts', '*.d.cts', '*.d.mts', 'README.md', 'CHANGELOG.md', 'HISTORY.md'],
  }))
  return { root, marker, entry: join(root, 'src', 'worker.js') }
}

test('a matching fixture tree is imported and a changed tree is refused before import', async t => {
  const good = installedFixture(t)
  assert.equal((await start(t, good.entry, '@1password/sdk')({ op: 'open', token: token() })).ok, true)
  assert.equal(existsSync(good.marker), true)

  const changed = installedFixture(t)
  writeFileSync(join(changed.root, 'node_modules/@1password/sdk-core/index.js'), 'module.exports = { changed: true }')
  const result = await start(t, changed.entry, '@1password/sdk')({ op: 'open', token: token() })
  assert.deepEqual(result, unavailable)
  assert.equal(existsSync(changed.marker), false)
})

for (const [mode, code] of [
  ['expired', 'auth'], ['invalid', 'auth'], ['bad-token', 'auth'], ['unauthenticated', 'auth'],
  ['near-match', 'unavailable'], ['rate', 'rate'], ['empty', 'no-project'],
]) {
  test(`open maps ${mode} to ${code} and returns only the code`, async t => {
    const request = start(t)
    assert.deepEqual(await request({ op: 'open', token: token('open', mode) }), { id: 1, ok: false, code })
  })
}

for (const [mode, code] of [
  ['missing-field', 'revoked'], ['missing-item', 'revoked'], ['missing-vault', 'unavailable'],
  ['hidden-vault', 'unavailable'], ['wrong-id', 'unavailable'], ['noise', 'unavailable'],
]) {
  test(`resolve maps ${mode} to ${code} and returns only the code`, async t => {
    const request = start(t)
    assert.equal((await request({ op: 'open', token: token('resolve', mode) })).ok, true)
    assert.deepEqual(await request({ op: 'resolve', reference }, 2), { id: 2, ok: false, code })
  })
}

test('resolve sends only the matched value and IDs; other fields and write operations are refused', async t => {
  const request = start(t)
  assert.equal((await request({ op: 'open', token: token('resolve', 'normal') })).ok, true)
  assert.deepEqual(await request({ op: 'resolve', reference }, 2), {
    id: 2, ok: true, data: { secret: 'example-value', vaultId, itemId },
  })
  assert.deepEqual(await request({ op: 'resolve', reference: reference.replace('password', 'username') }), unavailable)
  assert.deepEqual(await request({ op: 'put', value: canary }), unavailable)
})
