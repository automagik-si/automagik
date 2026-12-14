import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import {
  CLEANUP_SMOKE_CREDENTIALS_SCRIPT,
  PREPARE_SMOKE_CREDENTIALS_SCRIPT,
  SMOKE_CREDENTIALS_YAML,
} from '../smoke.mjs'

const temps = []
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})
const tempHome = () => {
  const dir = mkdtempSync(join(tmpdir(), 'automagik-smoke-creds-'))
  temps.push(dir)
  return dir
}
const runInline = (script, dshHome) => execFileSync(process.execPath, ['-e', script], {
  env: { ...process.env, DSH_HOME: dshHome },
  encoding: 'utf8',
  stdio: 'pipe',
})

test('smoke credentials prep preserves existing DSH 0.3 .credentials.yaml and cleanup keeps it', () => {
  const home = tempHome()
  const path = join(home, '.credentials.yaml')
  const existing = 'version: 1\nrefs: {}\nrecords:\n  token-login:\n    lifetime: abc\n'
  writeFileSync(path, existing, { mode: 0o600 })
  chmodSync(path, 0o600)

  runInline(PREPARE_SMOKE_CREDENTIALS_SCRIPT, home)

  assert.equal(readFileSync(path, 'utf8'), existing)
  assert.equal(lstatSync(path).mode & 0o7777, 0o600)
  assert.equal(existsSync(`${path}.smoke-planted`), false)
  assert.equal(existsSync(`${path}.smoke-backup`), false)

  runInline(CLEANUP_SMOKE_CREDENTIALS_SCRIPT, home)

  assert.equal(readFileSync(path, 'utf8'), existing)
})

test('smoke credentials prep plants version-1 fallback when absent and cleanup removes it', () => {
  const home = tempHome()
  const path = join(home, '.credentials.yaml')
  const marker = `${path}.smoke-planted`

  runInline(PREPARE_SMOKE_CREDENTIALS_SCRIPT, home)

  assert.equal(readFileSync(path, 'utf8'), SMOKE_CREDENTIALS_YAML)
  assert.equal(lstatSync(path).mode & 0o7777, 0o600)
  assert.equal(existsSync(marker), true)
  assert.equal(lstatSync(marker).mode & 0o7777, 0o600)

  runInline(CLEANUP_SMOKE_CREDENTIALS_SCRIPT, home)

  assert.equal(existsSync(path), false)
  assert.equal(existsSync(marker), false)
})

test('smoke credentials prep rejects an existing file whose mode is not 0600', () => {
  const home = tempHome()
  const path = join(home, '.credentials.yaml')
  writeFileSync(path, 'version: 1\nrefs: {}\n', { mode: 0o644 })
  chmodSync(path, 0o644)

  assert.throws(() => runInline(PREPARE_SMOKE_CREDENTIALS_SCRIPT, home))
})

test('fallback YAML parses under DSH dsh-credentials-local while legacy flat layout fails', async t => {
  const modUrl = ['bots-dsh', 'vault-dsh', 'multiuser-dsh']
    .map(app => new URL(
      `../../apps/${app}/dev/harness/node_modules/@deepseek-ai/dsh-credentials-local/lib/index.js`,
      import.meta.url,
    ))
    .find(url => existsSync(url))
  if (!modUrl) {
    t.skip('the pinned DSH credentials harness is unavailable')
    return
  }

  const { parseCredentialsDocument } = await import(modUrl.href)
  const parsed = parseCredentialsDocument(SMOKE_CREDENTIALS_YAML, '/data/dsh/.credentials.yaml')
  assert.equal(parsed.refs.get('DEEPSEEK_API_KEY'), 'smoke-only')
  assert.equal(parsed.records.size, 0)
  assert.deepEqual(parsed.ignoredKeys, [])

  assert.throws(
    () => parseCredentialsDocument('deepseek: { apiKey: smoke-only }\n', '/data/dsh/.credentials.yaml'),
    /pre-release flat layout/,
  )
})
