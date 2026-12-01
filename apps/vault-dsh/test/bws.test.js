import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBitwardenSecrets } from '../../vault-bitwarden-secrets-dsh/src/adapter.js'
import { createKeychain, keychainIdentity } from '../src/keychain/index.js'
import { bwsReports } from '../../vault-bitwarden-secrets-dsh/test/fixtures/bws-reports.mjs'
import { completed, fakeSpawn, fakeToken, memoryKeychain } from './fixtures/bws.mjs'
import { fakeVault } from './fixtures/harness.mjs'
import { fakeOnePassword, useFakeVaultExecutables } from './fixtures/onepassword.mjs'

const provider = 'bitwarden-secrets'
const unavailable = { ok: false, code: 'unavailable' }
const ok = { ok: true }

function profile(t) {
  const home = mkdtempSync(join(tmpdir(), 'bws-fixture-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return { home, identity: keychainIdentity({ get: name => name === 'profileContext' ? { dir: home } : undefined }) }
}

const memoryCommands = async args => args[0] === '--version' ? completed(0, 'bws 2.1.0\n')
  : completed(0, JSON.stringify([{ id: randomUUID(), name: 'Fixture project', organizationId: '12345678-0000-0000-0000-123456789abc' }]))

test('failed Bitwarden retirement blocks the Secrets Manager switch at the service seam', async t => {
  const { apply } = await import('../index.js')
  const { createVault } = await import('../../vault-bitwarden-dsh/src/adapter.js')
  const bw = fakeVault(t)
  writeFileSync(join(bw.parent.PATH, 'secret-tool'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  const restore = useFakeVaultExecutables(fakeOnePassword(t), bw)
  let service
  let profileRequested = false
  apply({
    get(name) { profileRequested = name === 'profileContext'; return { dir: bw.parent.HOME } },
    provide(_name, value) { service = value }, effect() {},
  })
  try {
    assert.equal(profileRequested, true)
    service.register('bitwarden', createVault())
    service.register(provider, createBitwardenSecrets({}, {
      identity: keychainIdentity({ get: () => ({ dir: bw.parent.HOME }) }), keychain: memoryKeychain(),
    }))
    assert.deepEqual(await service.unlock({ password: bw.password, connection: bw.connection }), ok)
    const initial = service.providerSelection
    bw.configure({ lock: 'error' })
    assert.deepEqual(await service.setToken({ provider, connection: provider, server: 'us', token: fakeToken() }), unavailable)
    assert.equal(service.providerSelection, initial)
    assert.equal(bw.commands().at(-1), 'lock')
  } finally {
    bw.configure({ lock: 'ok' })
    try { await service.prepareQuit() } finally { restore() }
  }
})

test('invalid Secrets Manager Set preserves an unlocked Bitwarden session and starts no helpers', async t => {
  const { apply } = await import('../index.js')
  const { createVault } = await import('../../vault-bitwarden-dsh/src/adapter.js')
  const bw = fakeVault(t)
  const restore = useFakeVaultExecutables(fakeOnePassword(t), bw)
  const parent = bw.parent.PATH
  const marker = join(parent, 'd4c-helper-called')
  for (const helper of ['bws', 'secret-tool']) {
    writeFileSync(join(parent, helper), '#!' + process.execPath + '\n' +
      "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'called')\n", { mode: 0o700 })
  }
  let service
  apply({ get: () => ({ dir: bw.parent.HOME }), provide(_name, value) { service = value }, effect() {} })
  try {
    service.register('bitwarden', createVault())
    service.register(provider, createBitwardenSecrets({}, { managed: true }))
    assert.deepEqual(await service.unlock({ password: bw.password, connection: bw.connection }), ok)
    const previous = service.providerSelection
    const commands = bw.commands()
    const token = fakeToken()
    assert.equal(Object.keys(service).includes('checkSetToken'), false)
    assert.equal(service.checkSetToken({ token, connection: provider, server: 'us' }), true)
    for (const options of [
      { token: token.slice(0, token.lastIndexOf(':')) + ':AA==', server: 'us' },
      { token, server: 'http://127.0.0.1' },
      { token: fakeToken(randomBytes(1425).toString('base64')), server: 'us' },
    ]) {
      const input = { provider, connection: provider, ...options }
      assert.equal(service.checkSetToken(input), false)
      assert.deepEqual(await service.setToken(input), { ok: false, code: 'refused' })
    }
    assert.deepEqual(bw.commands(), commands)
    assert.equal(service.providerSelection, previous)
    assert.equal((await service.status()).state, 'unlocked')
    assert.equal(existsSync(marker), false)
  } finally {
    try { await service.prepareQuit() } finally { restore() }
  }
})

test('Cloud and missing-keychain refusals preserve an active 1Password session at the service seam', async t => {
  const { apply } = await import('../index.js')
  const { createOnePassword } = await import('../src/onepassword/adapter.js')
  const bw = fakeVault(t)
  const op = fakeOnePassword(t)
  const restore = useFakeVaultExecutables(op, bw)
  const marker = 'AUTOMAGIK_GATE_CLOUD_WORKSPACE'
  const previousMarker = process.env[marker]
  let service
  apply({ get: () => ({ dir: bw.parent.HOME }), provide(_name, value) { service = value }, effect() {} })
  try {
    service.register('onepassword', createOnePassword())
    service.register(provider, createBitwardenSecrets({}, { managed: true, run: memoryCommands }))
    delete process.env[marker]
    assert.deepEqual(await service.unlock({ provider: 'onepassword', connection: op.ref.connection, token: op.credential }), ok)
    const selection = service.providerSelection
    const connection = service.activeConnection()
    const commands = op.commands()
    const target = { provider, connection: 'Work' }
    const set = { ...target, token: fakeToken(), server: 'us' }
    process.env[marker] = 'fixture'
    assert.deepEqual(await service.unlock(target), { ok: false, code: 'cloud' })
    assert.deepEqual(await service.setToken(set), { ok: false, code: 'cloud' })
    delete process.env[marker]
    assert.equal(service.providerSelection, selection)
    assert.equal(service.activeConnection()?.connection === connection.connection, true)
    assert.deepEqual(op.commands(), commands)
    assert.equal((await service.status({ provider: 'onepassword' })).state, 'unlocked')
    assert.equal(await service.lock({ provider }), true)
    assert.equal((await service.status({ provider: 'onepassword' })).state, 'unlocked')
    assert.equal((await service.activate(set)).ok, true)
    assert.equal(await service.lock(), true)
    assert.equal((await service.status({ provider: 'onepassword' })).state, 'locked')
  } finally {
    if (previousMarker === undefined) delete process.env[marker]
    else process.env[marker] = previousMarker
    try { await service.prepareQuit() } finally { restore() }
  }
})

test('missing keychain helpers preserve an active provider on each platform at the service seam', async t => {
  const { apply } = await import('../index.js')
  const { createOnePassword } = await import('../src/onepassword/adapter.js')
  const bw = fakeVault(t)
  const op = fakeOnePassword(t)
  const restore = useFakeVaultExecutables(op, bw)
  const powerShell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  try {
    for (const [label, platform, parent, expectedPaths] of [
      ['Linux without an absolute secret-tool', 'linux', { PATH: bw.parent.PATH }, []],
      ['macOS without security', 'darwin', {}, ['/usr/bin/security']],
      ['Windows without SystemRoot', 'win32', {}, []],
      ['Windows without PowerShell', 'win32', { SystemRoot: 'C:\\Windows' }, [powerShell]],
    ]) {
      await t.test(label, async () => {
        let spawns = 0
        const probes = new Set()
        const keychain = createKeychain({ platform, parent,
          exists(file) { probes.add(file); return false },
          spawnChild() { spawns++; throw new Error('fixture must not spawn a keychain helper') },
        })
        let service
        apply({ get: () => ({ dir: bw.parent.HOME }), provide(_name, value) { service = value }, effect() {} }, {}, { keychain })
        try {
          service.register('onepassword', createOnePassword())
          service.register(provider, createBitwardenSecrets({}, { managed: true, run: memoryCommands }))
          assert.deepEqual(await service.unlock({ provider: 'onepassword', connection: op.ref.connection, token: op.credential }), ok)
          const target = { provider, connection: 'Work' }
          const unavailableKeychain = { ok: false, code: 'keychain' }
          assert.equal(Object.keys(service).includes('activationId'), false)
          assert.equal(Object.keys(service).includes('checkAvailability'), false)
          assert.equal(service.checkAvailability(target), undefined)
          assert.equal((await service.activate({ ...target, token: fakeToken(), server: 'us' })).ok, true)
          assert.equal((await service.status(target)).state, 'unlocked')
          const identity = keychainIdentity({ get: () => ({ dir: bw.parent.HOME }) })
          assert.deepEqual(await keychain.lookup(identity.item('Work')), unavailableKeychain)
          const noKeychain = { ok: false, code: 'no-keychain' }
          assert.deepEqual(await service.legacyToken(target), noKeychain)
          assert.deepEqual(await service.retireLegacyToken(target), noKeychain)
          assert.deepEqual([...probes], expectedPaths)
          assert.equal(spawns, 0)
        } finally { await service.prepareQuit() }
      })
    }
  } finally { restore() }
})

test('a legacy Secrets Manager token lookup failure stays a keychain error', async t => {
  const { apply } = await import('../index.js')
  const { home } = profile(t)
  const calls = []
  const keychain = createKeychain({ platform: 'linux', resolveHelper: () => ({ file: '/fixture/secret-tool', prefix: [] }),
    spawnChild: fakeSpawn(({ args }) => { calls.push(args[0]); return completed(2, '', 'Fixture keychain unavailable') }) })
  let service
  apply({ get: () => ({ dir: home }), provide(_name, value) { service = value }, effect() {} }, {}, { keychain })
  t.after(() => service.prepareQuit())
  const target = { connection: 'Work' }
  const failure = { ok: false, code: 'keychain' }
  assert.equal(keychain.available, true)
  assert.deepEqual(await service.legacyToken(target), failure)
  assert.deepEqual(await service.retireLegacyToken(target), failure)
  assert.deepEqual(calls, ['lookup', 'lookup', 'lookup', 'lookup'])
  assert.equal(keychain.available, true)
})

for (const [name, searchOutput, expected] of [
  ['a missing legacy Secrets Manager token on Linux is confirmed absent by the presence search', '', ok],
  ['a listed but unreadable legacy item stays a keychain error', '[/fixture/item]\n', { ok: false, code: 'keychain' }],
]) {
  test(name, async t => {
    const { apply } = await import('../index.js')
    const { home } = profile(t)
    const calls = []
    const keychain = createKeychain({ platform: 'linux', resolveHelper: () => ({ file: '/fixture/secret-tool', prefix: [] }),
      spawnChild: fakeSpawn(({ args }) => {
        calls.push(args[0])
        return args[0] === 'search' ? completed(0, searchOutput) : completed(1)
      }) })
    let service
    apply({ get: () => ({ dir: home }), provide(_name, value) { service = value }, effect() {} }, {}, { keychain })
    t.after(() => service.prepareQuit())
    const target = { connection: 'Work' }
    assert.deepEqual(await service.legacyToken(target), expected)
    assert.deepEqual(await service.retireLegacyToken({ ...target, expect: 'ab'.repeat(32) }), expected)
    assert.deepEqual(calls, ['lookup', 'lookup', 'search', 'lookup', 'lookup', 'search'])
  })
}

test('the service exposes the real Secrets Manager activation across Set, Lock, Unlock and Clear', {
  skip: process.platform === 'win32',
}, async t => {
  const { apply } = await import('../index.js')
  const { createOnePassword } = await import('../src/onepassword/adapter.js')
  const bw = fakeVault(t)
  const op = fakeOnePassword(t)
  const restore = useFakeVaultExecutables(op, bw)
  let service
  try {
    writeFileSync(join(bw.parent.PATH, 'bws'), '#!/bin/sh\n' +
      'shift 4\n' +
      'case "$*" in\n' +
      '  --version) [ -z "$BWS_ACCESS_TOKEN" ] && printf "bws 2.1.0\\n";;\n' +
      '  "--output json --color no project list") [ -n "$BWS_ACCESS_TOKEN" ] && printf "[]\\n";;\n' +
      '  *) exit 1;;\n' +
      'esac\n', { mode: 0o700 })
    apply({ get: () => ({ dir: bw.parent.HOME }), provide(_name, value) { service = value }, effect() {} },
      {}, { keychain: memoryKeychain() })
    service.register('onepassword', createOnePassword())
    let refuseProject = false
    service.register(provider, createBitwardenSecrets({}, { managed: true,
      async run(args) {
        return refuseProject && args[0] === 'project' ? completed(1, '', bwsReports.unauthorized) : memoryCommands(args)
      },
    }))
    const target = { provider, connection: 'Work' }
    const credential = { ...target, token: fakeToken(), server: 'us' }
    assert.equal(service.activationId(target), undefined)
    assert.equal((await service.activate(credential)).ok, true)
    const first = service.activationId(target)
    assert.equal(typeof first, 'symbol')
    assert.equal(await service.lock({ provider }), true)
    assert.equal(service.activationId(target), undefined)
    assert.equal((await service.activate(credential)).ok, true)
    const second = service.activationId(target)
    assert.equal(typeof second, 'symbol')
    assert.notEqual(second, first)
    assert.deepEqual(await service.clearToken(target), ok)
    assert.equal(service.activationId(target), undefined)

    await t.test('Clear also leaves an unrelated service activation in flight', async () => {
      assert.equal((await service.activate(credential)).ok, true)
      const unlocking = service.unlock({ provider: 'onepassword', connection: op.ref.connection, token: op.credential })
      const clearing = service.clearToken(target)
      assert.deepEqual(await unlocking, ok)
      assert.deepEqual(await clearing, ok)
      assert.equal((await service.status({ provider: 'onepassword' })).state, 'unlocked')
    })

    refuseProject = true
    assert.deepEqual(await service.activate(credential), { ok: false, code: 'auth' })
    assert.equal(service.credentialRefusal(target), 'auth')
    assert.equal(service.credentialRefusal({ provider: 'bitwarden' }), undefined)
    assert.equal(Object.keys(service).includes('credentialRefusal'), false)
  } finally {
    try { await service?.prepareQuit() } finally { restore() }
  }
})
