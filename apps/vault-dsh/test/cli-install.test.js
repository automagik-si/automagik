import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ensureCli } from '../src/clis/install.js'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')

test('a verified managed executable is published once and reused', async t => {
  const home = mkdtempSync(join(tmpdir(), 'managed-vault-cli-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const archive = Buffer.from('fixture archive for bws')
  const executable = Buffer.from('fixture executable for bws')
  const calls = { download: 0, unpack: 0, version: 0 }
  const options = {
    home,
    platform: 'linux',
    arch: 'x64',
    pins: { bws: { version: '2.1.0', assets: {
      'linux-x64': { url: 'https://fixtures.invalid/bws.zip', sha256: hash(archive), bin: 'bws' },
    } } },
    fetch: async () => {
      calls.download++
      return new Response(archive)
    },
    unpack: async bytes => {
      calls.unpack++
      assert.equal(hash(bytes), hash(archive))
      return executable
    },
    run: async (launch, args) => {
      calls.version++
      assert.deepEqual(args, ['--version'])
      assert.equal(hash(readFileSync(launch.file)), hash(executable))
      return { code: 0, stdout: 'bws 2.1.0\n', stderr: '' }
    },
  }
  const [first, second] = await Promise.all([ensureCli('bws', options), ensureCli('bws', options)])
  assert.equal(first.ok, true)
  assert.deepEqual(second, first)
  assert.equal(existsSync(first.launch.file), true)
  assert.deepEqual(calls, { download: 1, unpack: 1, version: 1 })

  const bad = await ensureCli('bws', {
    ...options,
    pins: { bws: { ...options.pins.bws, version: '2.1.1' } },
    fetch: async () => new Response('bad checksum'),
    unpack: () => assert.fail('an archive must authenticate before unpacking'),
  })
  assert.deepEqual(bad, { ok: false, code: 'checksum' })
  const nextPin = { bws: { ...options.pins.bws, version: '2.1.1' } }
  assert.deepEqual(await ensureCli('bws', { ...options, pins: nextPin }), { ok: false, code: 'version' })
  const stopped = new AbortController()
  const interrupted = await ensureCli('bws', {
    ...options, pins: nextPin, signal: stopped.signal,
    run: async () => {
      stopped.abort()
      return { code: 0, stdout: 'bws 2.1.1\n', stderr: '' }
    },
  })
  assert.deepEqual(interrupted, { ok: false, code: 'cancelled' })
  assert.deepEqual(readdirSync(join(home, 'clis', 'bws')), ['2.1.0'])
  assert.equal(hash(readFileSync(first.launch.file)), hash(executable))
})
