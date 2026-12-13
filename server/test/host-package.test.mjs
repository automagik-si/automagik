import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'

for (const mode of ['run', 'direct']) {
  test(`package ${mode} waits for core and tool readiness and reaps both services`, async t => {
    const home = mkdtempSync(join(tmpdir(), 'pkg-'))
    t.after(() => rmSync(home, { force: true, recursive: true }))
    const slot = join(home, 'update/web/supervisor/current/supervisor')
    mkdirSync(slot, { recursive: true })
    const script = (path, js) => writeFileSync(path, '#!' + process.execPath + '\n' + js, { mode: 0o700 })
    const core = join(home, 'core')
    const client = join(home, 'client')
    script(core, `
      const fs = require('node:fs')
      fs.writeFileSync(process.env.HOME + '/core.pid', String(process.pid))
      require('node:net').createServer().listen(process.env.HC_SOCKET)
    `)
    script(join(slot, 'main.js'), `
      if (process.argv[2] === '--self-check') { console.log('automagik-supervisor-ok'); process.exit(0) }
      const fs = require('node:fs')
      if (!fs.statSync(process.env.HC_SOCKET).isSocket()) process.exit(1)
      fs.writeFileSync(process.env.HOME + '/dsh.pid', String(process.pid))
      fs.writeFileSync(process.env.HOME + '/launch-url', process.argv[2])
      setInterval(() => {}, 1000)
    `)
    script(client, `
      const fs = require('node:fs')
      if (process.argv[2] !== 'ready') process.exit(1)
      fs.writeFileSync(__dirname + '/probing', '')
      setInterval(() => { if (fs.existsSync(__dirname + '/tool-ok')) process.exit(0) }, 20)
    `)
    const service = spawn(process.execPath, [join(import.meta.dirname, '../host-run.mjs'), mode, join(home, 'runtime')], {
      env: { HOME: home, PATH: process.env.PATH, AUTOMAGIK_LAUNCH_DIR: home, AUTOMAGIK_HOST_CLIENT: client,
        AUTOMAGIK_CORE: core, DSH_HOME: home, XDG_RUNTIME_DIR: home },
    })
    const ended = once(service, 'exit')
    t.after(() => service.kill())
    let output = ''
    service.stdout.on('data', bytes => { output += bytes })
    const until = async predicate => {
      for (let i = 0; i < 200; i++) {
        if (predicate()) return
        if (service.exitCode !== null) break
        await wait(25)
      }
      assert.fail('Package startup failed or timed out')
    }
    await until(() => existsSync(join(home, 'probing')))
    assert.equal(output, '')
    assert.equal(readFileSync(join(home, 'launch-url'), 'utf8'), mode)
    writeFileSync(join(home, 'tool-ok'), '')
    await until(() => output.includes('automagik-host: ready'))
    service.kill('SIGTERM')
    assert.equal((await ended)[0], 0)
    for (const file of ['core.pid', 'dsh.pid']) {
      const pid = Number(readFileSync(join(home, file)))
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    }
  })
}

test('empty-volume install verifies a signed set, retries interruptions and never replaces an install', async t => {
  const { generateKeyPairSync, createHash, sign } = await import('node:crypto')
  const { cpSync } = await import('node:fs')
  const { pathToFileURL } = await import('node:url')
  const root = mkdtempSync(join(tmpdir(), 'host-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const runtime = join(root, 'runtime')
  const home = join(root, 'dsh')
  for (const file of ['plugin-lane/verify.mjs', 'server/host-install.mjs']) cpSync(join(import.meta.dirname, '../..', file), join(runtime, file))
  const { installHost } = await import(pathToFileURL(join(runtime, 'server/host-install.mjs')))
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const write = (path, value) => writeFileSync(path, JSON.stringify(value))
  const dsh = join(runtime, 'node_modules/@deepseek-ai/dsh')
  mkdirSync(join(dsh, 'lib'), { recursive: true })
  write(join(dsh, 'package.json'), { version: '1.0.0' })
  const lane = { version: '3.100.1', sequence: 1, schemaVersion: 1, publisher: 'automagik', keyId: 'fixture',
    host: { platform: `${process.platform}-${process.arch}`, requires: { node: '>=24.9.0' },
      runtime: { engines: { dsh: '1.0.0' } } }, plugins: [] }
  for (const id of ['bots-dsh', 'welcome-dsh', 'acp-dsh', 'vault-dsh']) {
    const file = `automagik-${id}-${lane.version}.tgz`
    const bytes = Buffer.from(id)
    writeFileSync(join(root, file), bytes)
    lane.plugins.push({ name: '@automagik/' + id, version: lane.version, url: 'https://example.invalid/' + file,
      engines: { dsh: '>=1.0.0' }, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
      integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') })
  }
  const bytes = Buffer.from(JSON.stringify(lane))
  writeFileSync(join(root, 'lane.json'), bytes)
  writeFileSync(join(root, 'lane.json.sig'), sign(null, bytes, privateKey).toString('base64'))
  write(join(runtime, 'plugin-lane/keys.json'), { keys: [] })
  assert.throws(() => installHost(home, root), /no key/)
  write(join(runtime, 'plugin-lane/keys.json'), { keys: [
    { keyId: 'fixture', publicKey: publicKey.export({ type: 'spki', format: 'pem' }) },
  ] })
  const bin = join(dsh, 'lib/bin.js')
  writeFileSync(bin, 'process.exit(1)')
  assert.throws(() => installHost(home, root))
  assert.equal(existsSync(home), false)
  const fake = `
    const fs = require('node:fs')
    if (process.argv[2] !== 'plugin' || !process.argv.includes('install')) process.exit(2)
    for (const name of Object.keys(JSON.parse(fs.readFileSync('package.json')).dependencies)) {
      fs.mkdirSync('node_modules/' + name, { recursive: true })
      fs.writeFileSync('node_modules/' + name + '/package.json', JSON.stringify({ name, version: '3.100.1' }))
    }
    fs.mkdirSync('node_modules/@automagik/bots-dsh/src/host/supervisor', { recursive: true })
  `
  writeFileSync(bin, fake)
  assert.throws(() => installHost(home, root))
  assert.equal(existsSync(home), false)
  writeFileSync(bin, fake + `
    fs.writeFileSync('node_modules/@automagik/bots-dsh/src/host/supervisor/main.js',
      "require('node:fs').mkdirSync(process.env.DSH_HOME + '/update/web', { recursive: true })")
  `)
  installHost(home, root)
  const current = join(home, 'update/web/current.json')
  assert.equal(JSON.parse(readFileSync(current)).lastSequence, 1)
  installHost(home, root)
  write(current, { live: { version: '3.100.2' }, lastSequence: 2 })
  assert.throws(() => installHost(home, root), /differs/)
})
