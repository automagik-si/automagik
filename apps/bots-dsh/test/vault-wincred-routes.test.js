import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { test } from 'node:test'
import { managerRefusal, needsName, pauseVaultFile } from './fixtures/named-vault-use.mjs'
import { connection, local, locked, mount, name, provider } from './fixtures/wincred-host.mjs'

test('local-only Unlock and typed Find, Save, reload and named use preserve the caller’s spelling', async t => {
  const h = await mount(t, { mapping: false })
  assert.equal((await h.call('vault-status', { provider })).value.providers.includes(provider), true)
  assert.equal((await h.unlock({ origin: 'https://remote.invalid' })).body.ok, false)
  assert.equal((await h.unlock({ ...local, 'x-automagik-principal': 'fixture' })).body.ok, false)
  assert.equal((await h.unlock(local, { connection: 'other' })).body.ok, false)
  assert.equal((await h.unlock(local, { password: randomUUID() })).body.ok, false)
  assert.deepEqual(h.operations, [])
  assert.equal((await h.unlock()).body.ok, true)
  assert.equal((await h.call('vault-status', { provider })).value.connection, connection)
  assert.deepEqual(h.operations, ['probe'])
  const picked = await h.pick()
  const [row] = picked.body.value.items
  assert.equal(picked.cache, 'no-store')
  assert.equal(row.id === h.item && row.target === h.item && row.userName === h.user, true)
  assert.deepEqual(Object.keys(row), ['id', 'target', 'userName', 'fields'])
  assert.deepEqual(h.operations, ['probe', 'meta'])

  h.setPicker(({ target }) => ({ ok: true, items: [{
    id: target.toUpperCase(), target: target.toUpperCase(), userName: h.user, fields: ['password'],
  }] }))
  assert.equal((await h.pick()).body.ok, false, 'a consistently wrong case-variant row is refused')
  const reserved = 'AuToMaGiK-VaUlT:v1:' + randomUUID()
  for (const invalid of ['abc', reserved, h.item + '*', h.item + '\u2067']) {
    assert.equal((await h.pick(invalid)).body.ok, false)
    assert.equal((await h.call('secret-source-set', { ...h.reference, name, item: invalid })).ok, false)
  }
  assert.deepEqual(h.operations, ['probe', 'meta'])
  assert.equal((await h.call('secret-source-set', { ...h.reference, item: row.id, field: row.fields[0].selector, name })).ok, true)
  const stored = JSON.parse(await readFile(h.path, 'utf8')).sources[name]
  assert.equal(stored.item === h.item && stored.provider === provider && stored.connection === connection && stored.field === 'password', true)
  await h.writeMappings({ ...stored, item: reserved })
  await h.rt.loadSecrets()
  assert.equal(h.rt.secretSourcesView().broken, true)
  await h.writeMappings(stored)
  await h.rt.loadSecrets()
  assert.equal(h.rt.secretSourcesView().broken, false)
  assert.match(await h.ask(), needsName)
  assert.match(await h.use(), needsName)
  await h.assertNoRead()
  assert.deepEqual(h.operations, ['probe', 'meta'])
  assert.deepEqual(await h.audit(), [])
  await h.send()
  await h.assertRead()
  assert.deepEqual(h.operations, ['probe', 'meta', 'read'])
})

test('permanent exclusions show a Settings reason without spawning and a failed probe can be retried', async t => {
  for (const [opts, reason] of [
    [{ platform: 'linux' }, 'Windows Credential Manager needs Windows.'],
    [{ cloud: true }, 'Windows Credential Manager is unavailable in Automagik Cloud.'],
  ]) {
    await t.test(reason, async sub => {
      const h = await mount(sub, { mapping: false, ...opts })
      const before = (await h.call('vault-status', { provider: 'bitwarden' })).value
      const status = (await h.call('vault-status', { provider })).value
      assert.equal(status.state, 'unavailable')
      assert.equal(status.reason, reason)
      assert.equal(status.retry, undefined)
      assert.equal((await h.unlock()).body.error.message, reason)
      assert.deepEqual((await h.call('vault-status', { provider: 'bitwarden' })).value, before)
      assert.deepEqual(h.operations, [])
    })
  }
  const h = await mount(t, { mapping: false })
  h.setProbeExit(14)
  assert.equal((await h.unlock()).body.ok, false)
  for (let i = 0; i < 3; i++) {
    const status = (await h.call('vault-status', { provider })).value
    assert.equal(status.state, 'unavailable')
    assert.equal(status.retry, true)
  }
  assert.deepEqual(h.operations, ['probe'])
  h.setProbeExit(0)
  assert.equal((await h.unlock()).body.ok, true)
  assert.equal((await h.call('vault-status', { provider })).value.state, 'unlocked')
})

test('idle during Find, targeted Lock and replacement fence work for an old Windows gate', async t => {
  const h = await mount(t)
  await h.unlock()
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  h.setPicker(async options => {
    const result = await h.adapter.listItems(options)
    started.resolve()
    await release.promise
    return result
  })
  const picker = h.pick()
  await started.promise
  h.timers.tick(60_001)
  release.resolve()
  assert.equal((await picker).body.error.message, locked)
  await h.unlock()
  await h.send()
  assert.equal((await h.lock('hashicorp-vault')).ok, true)
  await h.assertRead()
  for (const change of ['lock', 'replace']) {
    const entered = Promise.withResolvers(), resume = Promise.withResolvers()
    h.setRead(signal => { entered.resolve(signal); return resume.promise })
    const using = h.assertNoRead()
    await entered.promise
    try {
      if (change === 'lock') { await h.lock(); await h.unlock() }
      else h.replace({ ...h.service })
    } finally { resume.resolve() }
    assert.equal((await using).ran, false)
  }
  assert.equal(h.operations.filter(op => op === 'read').length, 3)
})

test('lock and reopen during audit admission blocks action and records no read', async t => {
  const h = await mount(t)
  await h.unlock()
  await h.send()
  const audit = pauseVaultFile(t, 'open', path => path === h.auditPath)
  const pending = h.assertNoRead()
  await audit.entered
  try { await h.lock(); await h.unlock() } finally { audit.resume() }
  assert.equal((await pending).ran, false)
  assert.deepEqual(await h.audit(), [])
  assert.equal(h.operations.includes('read'), false)
  await h.assertRead()
})

test('other Bot, group, closed gate, plugin-off and audit failure refuse with private audit rotation', async t => {
  const h = await mount(t)
  await writeFile(h.auditPath, 'x'.repeat(1024 * 1024))
  assert.match(await h.use(), needsName)
  await h.assertNoRead({ sessionId: h.main })
  await h.assertNoRead({ sessionId: h.room })
  await assert.rejects(stat(h.auditPath + '.1'), { code: 'ENOENT' })
  await h.send()
  assert.match(await h.use(), managerRefusal)
  await h.unlock()
  await h.assertNoRead({ sessionId: h.main })
  await h.assertNoRead({ sessionId: h.room })
  assert.equal(h.operations.includes('read'), false)
  await h.assertRead()
  if (process.platform !== 'win32') {
    assert.equal((await stat(h.auditPath + '.1')).mode & 0o777, 0o600)
    assert.equal((await stat(h.auditPath)).mode & 0o777, 0o600)
  }
  await h.breakAudit()
  assert.equal((await h.assertNoRead()).ran, false)
  assert.equal(h.operations.filter(op => op === 'read').length, 1)
  h.stop()
  assert.match(await h.use(), /Vault is off/)
  assert.equal((await h.assertNoRead()).ran, false)
})

test('a gate change during a mapping save refuses before creating the reference', async t => {
  const h = await mount(t, { mapping: false })
  await h.unlock()
  const status = h.service.status
  const started = Promise.withResolvers(), resume = Promise.withResolvers()
  t.mock.method(h.service, 'status', async options => {
    const answer = status(options)
    if (options.provider === provider) { started.resolve(); await resume.promise }
    return answer
  })
  const pending = h.call('secret-source-set', { ...h.reference, name })
  await started.promise
  await h.lock()
  resume.resolve()
  assert.equal((await pending).error.message, locked)
  await assert.rejects(stat(h.path), { code: 'ENOENT' })
})

test('a late result from an unlock cannot override a targeted lock', async t => {
  const h = await mount(t, { mapping: false })
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const preflight = h.adapter.preflight
  t.mock.method(h.adapter, 'preflight', async (...args) => {
    const result = await preflight(...args)
    entered.resolve()
    await release.promise
    return result
  })
  const opening = h.unlock()
  await entered.promise
  assert.equal((await h.lock()).ok, true)
  release.resolve()
  assert.equal((await opening).body.error.message, locked)
  assert.equal((await h.call('vault-status', { provider })).value.state, 'locked')
})

test('Windows mapping names and purposes cannot publish case variants of the private target', async t => {
  const target = 'fixture_' + randomUUID().replaceAll('-', '')
  const h = await mount(t, { target })
  await h.unlock()
  const variant = target.toUpperCase()
  assert.equal((await h.call('secret-source-set', { ...h.reference, name, purpose: 'Use ' + variant })).ok, false)
  assert.equal((await h.call('secret-source-set', { ...h.reference, name: variant, purpose: 'Use the fixture' })).ok, false)
  assert.match(await h.ask(), needsName)
  assert.deepEqual(await h.audit(), [])
  for (const [key, purpose] of [[name, 'Use ' + variant], [variant, 'Use the fixture']]) {
    await h.writeMappings({ ...h.reference, purpose }, key)
    assert.match(await h.use(key), needsName)
    await h.assertNoRead({ key })
    await h.rt.loadSecrets()
    assert.deepEqual(h.rt.secretSourcesView(), { broken: true, rows: [] })
    assert.deepEqual(await h.audit(), [], 'invalid mapping adds no audit row')
  }
})

test('locking after mapping rename leaves the committed mapping and fences its earlier use', async t => {
  const h = await mount(t)
  await h.unlock()
  await h.send()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  h.setRead(() => { entered.resolve(); return release.promise })
  const using = h.assertNoRead()
  await entered.promise
  const purpose = 'Use the updated mapping'
  try {
    const answer = await h.call('secret-source-set', { ...h.reference, name, purpose })
    assert.equal(answer.ok && answer.value.purpose === purpose, true)
    assert.equal(JSON.parse(await readFile(h.path, 'utf8')).sources[name].purpose, purpose)
    assert.equal((await h.lock()).ok, true)
  } finally { release.resolve() }
  assert.equal((await using).ran, false)
  assert.equal(h.rt.secretSourcesView().rows[0].purpose, purpose)
  assert.deepEqual((await h.audit()).map(row => row.decision), ['attempted'])
})

test('candidate mappings cannot publish each other’s private Windows targets', async t => {
  const target = 'fixture_' + randomUUID().replaceAll('-', '')
  const h = await mount(t, { target })
  const variant = target.toUpperCase()
  const other = { ...h.reference, item: randomUUID() }
  const next = 'SECOND_FIXTURE'
  assert.equal((await h.unlock()).body.ok, true)
  const original = await readFile(h.path, 'utf8')
  for (const candidate of [{ ...other, name: next, purpose: 'Use ' + variant }, { ...other, name: variant }]) {
    assert.equal((await h.call('secret-source-set', candidate)).ok, false)
  }
  assert.equal(await readFile(h.path, 'utf8') === original, true)
  assert.equal((await h.call('secret-source-set', { ...other, name: next })).ok, true)
  // A new target can also invalidate metadata already present in another row.
  assert.equal((await h.call('secret-source-set', { ...h.reference, item: next, name })).ok, false)
  assert.equal(h.rt.secretSourcesView().rows.some(row => row.name === next), true)
  assert.match(await h.ask(), needsName)
  for (const sources of [
    { [name]: h.reference, [next]: { ...other, purpose: 'Use ' + variant } },
    { [name]: h.reference, [variant]: other },
    { INVALID_FIRST: { ...other, scope: {} }, [variant]: other, [name]: h.reference },
    { [name]: { ...h.reference, scope: {} }, [variant]: other },
  ]) {
    await writeFile(h.path, JSON.stringify({ version: 1, sources }))
    assert.match(await h.use(variant), needsName)
    await h.assertNoRead({ key: variant })
    await h.rt.loadSecrets()
    assert.deepEqual(h.rt.secretSourcesView(), { broken: true, rows: [] })
    assert.deepEqual(await h.audit(), [], 'broken load audits no supplied name')
  }
})

test('an unverified command or request cannot publish another mapping’s Windows target', async t => {
  const h = await mount(t)
  await h.unlock()
  const target = randomUUID(), variant = target.toUpperCase()
  assert.equal((await h.call('secret-source-set', { ...h.reference, name: 'SECOND_FIXTURE', item: target })).ok, true)
  const status = t.mock.method(h.service, 'status')
  assert.match(await h.ask(), needsName)
  assert.match(await h.use(), needsName)
  const command = 'fixture-command ' + variant + ' "$DSH_SECRET_' + name + '"'
  await h.assertNoRead({ command })
  assert.equal(status.mock.callCount(), 0, 'no manager query occurs before human naming')
  assert.deepEqual(h.rt.state.secretRequests ?? {}, {})
  assert.deepEqual(await h.audit(), [])
  const bytes = await readFile(join(h.home, 'state.json'), 'utf8')
  assert.equal(bytes.toLowerCase().includes(target), false)
})

test('a mapping made private during status is fenced before named use can return it', async t => {
  const h = await mount(t)
  await h.unlock()
  await h.send()
  const started = Promise.withResolvers(), resume = Promise.withResolvers()
  const status = h.service.status
  t.mock.method(h.service, 'status', async options => {
    started.resolve()
    await resume.promise
    return status(options)
  })
  const pending = h.use()
  await started.promise
  try {
    await writeFile(h.path, JSON.stringify({ version: 1, sources: {
      [name]: h.reference, SECOND_FIXTURE: { ...h.reference, item: name.toLowerCase() },
    } }))
  } finally { resume.resolve() }
  assert.match(await pending, managerRefusal)
  assert.equal((await h.assertNoRead()).ran, false)
  assert.deepEqual(await h.audit(), [])
  assert.deepEqual(h.rt.state.secretRequests ?? {}, {})
})
