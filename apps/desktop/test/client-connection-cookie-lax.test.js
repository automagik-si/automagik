// Exercise the pinned authentication plugin's patched BrowserAuth directly.
import { browserAuth } from './browser-auth.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { patchRuntime } from '../scripts/runtime-patches.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const APP = dirname(HERE)
const PATCHES = join(APP, 'runtime', 'patches')
const FIXTURE_DIR = join(HERE, 'fixtures', 'client-connection-cookie-lax')
const FIXTURE = join(FIXTURE_DIR, 'index.js')
const LICENSE = join(FIXTURE_DIR, 'LICENSE')
const PACKAGE = '@deepseek-ai/dsh-host-authentication-token'
const FILE = 'lib/index.js'
const PATCH = 'client-connection-cookie-lax.patch'
// The release this patch is carried for, as the PR promises: dsh and the package are both
// 0.3.0-rc.1. The runtime pins must agree, and the fixture must be the file they were made on.
const DSH = '0.3.0-rc.1'
const VERSION = '0.3.0-rc.1'
// The Host the fake requests carry; the cookie audience is derived from it (and, on TLS, from
// its https origin), exactly as requestAudience reads a real node:http request.
const HOST = '127.0.0.1:3773'

const readJson = file => JSON.parse(readFileSync(file, 'utf8'))
const sha256 = text => createHash('sha256').update(text).digest('hex')

function entry() {
  const entries = readJson(join(PATCHES, 'patches.json')).filter(item => item.patch === PATCH)
  assert.equal(entries.length, 1, `patches.json must carry exactly one ${PATCH}`)
  return entries[0]
}

// A runtime the helper can patch: the dsh pin, the package's version, the real before file,
// and a patches folder holding only this entry (patchRuntime is all-or-nothing over a folder,
// and the other carried patches target packages this test would have to invent too).
function makeRuntime(t) {
  const root = mkdtempSync(join(tmpdir(), 'automagik-cookie-lax-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const modules = join(root, 'node_modules')
  const pkg = join(modules, PACKAGE)
  mkdirSync(join(pkg, 'lib'), { recursive: true })
  mkdirSync(join(modules, '@deepseek-ai', 'dsh'), { recursive: true })
  writeFileSync(join(modules, '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH }))
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: PACKAGE, version: VERSION, type: 'module' }))
  writeFileSync(join(pkg, FILE), readFileSync(FIXTURE))
  const patches = join(root, 'patches')
  mkdirSync(patches)
  writeFileSync(join(patches, 'patches.json'), `${JSON.stringify([entry()], null, 2)}\n`)
  cpSync(join(PATCHES, PATCH), join(patches, PATCH))
  return { root, modules, patches, file: join(pkg, FILE) }
}

function openConnection(t) {
  const runtime = makeRuntime(t)
  assert.equal(patchRuntime(runtime.modules, runtime.patches)[0].state, 'patched')
  return browserAuth(readFileSync(runtime.file, 'utf8'))
}

// Drive one request through the real authorizeIndex with the minimal fake node:http pair.
function authorize(connection, { url = '/', method = 'GET', headers = {}, secure } = {}) {
  const response = { status: undefined, headers: undefined, body: undefined, ended: false }
  const res = {
    writeHead(status, table) { response.status = status; response.headers = table },
    end(body) { response.body = body; response.ended = true },
  }
  const allowed = connection.authorizeIndex({ url, method, headers }, res, secure)
  return { allowed, ...response }
}

test('patches.json pins the real 0.3.0-rc.1 file to the desktop runtime', () => {
  const patch = entry()
  assert.equal(patch.dsh, DSH)
  assert.equal(readJson(join(APP, 'runtime', 'package.json')).dependencies['@deepseek-ai/dsh'], DSH)
  assert.equal(patch.files.length, 1)
  const [file] = patch.files
  assert.deepEqual({ package: file.package, version: file.version, file: file.file }, { package: PACKAGE, version: VERSION, file: FILE })
  assert.equal(readJson(join(APP, 'runtime', 'package-lock.json')).packages[`node_modules/${PACKAGE}`]?.version, VERSION)
  assert.match(file.before, /^[0-9a-f]{64}$/)
  assert.match(file.after, /^[0-9a-f]{64}$/)
  assert.notEqual(file.before, file.after)
  assert.equal(sha256(readFileSync(FIXTURE)), file.before, 'the checked-in fixture must be the exact file the entry was made against')
  assert.match(readFileSync(LICENSE, 'utf8'), /^MIT License\n/)
  assert.match(readFileSync(FIXTURE, 'utf8'), /HttpOnly; SameSite=Strict/)
  const patchText = readFileSync(join(PATCHES, PATCH), 'utf8')
  assert.ok(patchText.startsWith(`--- a/${PACKAGE}/${FILE}\n+++ b/${PACKAGE}/${FILE}\n`), patchText.slice(0, 120))
  assert.match(patchText, /^-\t.*HttpOnly; SameSite=Strict`;$/m)
  assert.match(patchText, /^\+\t.*HttpOnly; SameSite=Lax`;$/m)
})

test('the carried patch applies to the real file it pins, and a re-run leaves it alone', (t) => {
  const runtime = makeRuntime(t)
  const first = patchRuntime(runtime.modules, runtime.patches)
  assert.deepEqual(first.map(({ name, state }) => ({ name, state })), [{ name: `${PACKAGE}/${FILE}`, state: 'patched' }])
  const { after } = entry().files[0]
  assert.equal(sha256(readFileSync(runtime.file)), after)
  const patched = readFileSync(runtime.file, 'utf8')
  assert.match(patched, /HttpOnly; SameSite=Lax/)
  assert.doesNotMatch(patched, /SameSite=Strict/)
  const second = patchRuntime(runtime.modules, runtime.patches)
  assert.deepEqual(second.map(({ state }) => state), ['already patched'])
  assert.equal(sha256(readFileSync(runtime.file)), after)
})

test('the patched browser auth mints an HttpOnly, SameSite=Lax cookie and redirects to ./', async (t) => {
  const connection = openConnection(t)

  for (const secure of [false, true]) {
    const scheme = secure ? 'https' : 'http'
    const authority = secure ? `${scheme}://${HOST}` : HOST
    const token = new URL(connection.authenticatedUrl(`${scheme}://${HOST}/`)).searchParams.get('token')
    assert.match(token, /^[A-Za-z0-9_-]{43}$/, `${scheme}: launch token shape`)

    const minted = authorize(connection, { secure, url: `/?token=${encodeURIComponent(token)}`, headers: { host: HOST } })
    assert.equal(minted.allowed, false, `${scheme}: the mint owns the response`)
    assert.equal(minted.status, 303, `${scheme}: status`)
    assert.equal(minted.headers.location, './', `${scheme}: location`)
    assert.equal(minted.headers['cache-control'], 'no-store', `${scheme}: cache-control`)
    assert.equal(minted.headers['referrer-policy'], 'no-referrer', `${scheme}: referrer-policy`)
    assert.equal(minted.ended, true, `${scheme}: response ends`)
    assert.equal(minted.body, undefined, `${scheme}: no body`)

    const cookie = minted.headers['set-cookie']
    assert.equal(typeof cookie, 'string', `${scheme}: one Set-Cookie string`)
    assert.doesNotMatch(cookie, /SameSite=Strict/)
    const [pair, ...attributes] = cookie.split('; ')
    const at = pair.indexOf('=')
    const name = pair.slice(0, at)
    const value = pair.slice(at + 1)
    assert.match(name, /^dsh-auth-[A-Za-z0-9_-]{43}$/, `${scheme}: dsh-auth-* base64url audience hash`)
    assert.equal(name, `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}`, `${scheme}: cookie name is unchanged`)
    const [version, body, signature] = value.split('.')
    assert.equal(version, 'v1', `${scheme}: cookie value version`)
    assert.match(body, /^[A-Za-z0-9_-]+$/, `${scheme}: base64url payload`)
    assert.match(signature, /^[A-Za-z0-9_-]{43}$/, `${scheme}: base64url signature`)
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    assert.equal(payload.version, 1, `${scheme}: payload version`)
    assert.equal(payload.authority, authority, `${scheme}: payload authority`)
    assert.ok(Number.isSafeInteger(payload.issuedAt), `${scheme}: issuedAt`)
    assert.ok(Number.isSafeInteger(payload.expiresAt), `${scheme}: expiresAt`)
    assert.ok(payload.expiresAt > payload.issuedAt, `${scheme}: expires after issue`)

    assert.ok(attributes.includes('HttpOnly'), `${scheme}: HttpOnly is unchanged`)
    assert.ok(attributes.includes('SameSite=Lax'), `${scheme}: SameSite=Lax`)
    assert.equal(attributes.includes('Secure'), secure, `${scheme}: Secure only on a TLS listener`)
    assert.ok(attributes.includes('Path=/'), `${scheme}: Path=/`)

    // The value still verifies: replaying the exact pair on a token-less index request is
    // allowed, so the minted name/value shape is the one the verifier expects.
    const replay = authorize(connection, { secure, headers: { host: HOST, cookie: pair } })
    assert.equal(replay.allowed, true, `${scheme}: the minted cookie authenticates the index`)
    assert.equal(replay.ended, false, `${scheme}: an allowed request owns no response`)
  }
})
