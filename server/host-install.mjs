// Service-user bootstrap. Run from the host-verified runtime, with a local release directory.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { satisfies, verifyLane } from '../plugin-lane/verify.mjs'

const json = path => JSON.parse(readFileSync(path, 'utf8'))
const write = (path, value) => writeFileSync(path, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' })

export function installHost(home, release) {
  if (!isAbsolute(home) || !isAbsolute(release)) throw new Error('Expected absolute DSH home and release directory')
  const runtime = dirname(import.meta.dirname)
  const keys = json(join(runtime, 'plugin-lane/keys.json')).keys
  const lane = verifyLane(readFileSync(join(release, 'lane.json')), readFileSync(join(release, 'lane.json.sig'), 'utf8'), keys)
  const { version, sequence, host } = lane
  const dsh = join(runtime, 'node_modules/@deepseek-ai/dsh')
  if (lane.publisher !== 'automagik' || !/^\d+\.\d+\.\d+$/.test(version) || !Number.isSafeInteger(sequence)
    || sequence < 1 || host.platform !== `${process.platform}-${process.arch}`
    || !satisfies(process.versions.node, host.requires.node)
    || host.runtime.engines.dsh !== json(join(dsh, 'package.json')).version) throw new Error('Incompatible package')
  if (existsSync(home)) {
    const current = json(join(home, 'update/web/current.json'))
    if (current.live.version !== version || current.lastSequence !== sequence) throw new Error('Existing installation differs')
    return
  }

  mkdirSync(dirname(home), { recursive: true })
  const stage = mkdtempSync(home + '.install-')
  try {
    const profile = join(stage, 'profiles/web')
    mkdirSync(join(profile, 'vendor'), { recursive: true, mode: 0o700 })
    const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
    const dependencies = {}
    for (const id of ['bots-dsh', 'welcome-dsh', 'acp-dsh', 'vault-dsh']) {
      const name = '@automagik/' + id
      const file = `automagik-${id}-${version}.tgz`
      const row = lane.plugins.find(entry => entry.name === name)
      const bytes = readFileSync(join(release, file))
      if (row?.version !== version || !row.url.endsWith('/' + file) || bytes.length !== row.size ||
        !satisfies(host.runtime.engines.dsh, row.engines.dsh) ||
        createHash('sha256').update(bytes).digest('hex') !== row.sha256 ||
        'sha512-' + createHash('sha512').update(bytes).digest('base64') !== row.integrity) {
        throw new Error('Unverified package ' + id)
      }
      writeFileSync(join(profile, 'vendor', file), bytes, { mode: 0o600, flag: 'wx' })
      dependencies[name] = 'file:vendor/' + file
      if (id !== 'vault-dsh') bundles.push(name)
    }
    write(join(profile, 'package.json'), { name: 'automagik-web-profile', private: true, dependencies,
      dsh: { profile: { bundles } } })
    writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages: ["."]\nnodeLinker: hoisted\nautoInstallPeers: false\n')
    const env = { ...process.env, DSH_HOME: stage, PATH: join(runtime, 'node_modules/.bin') + ':' + process.env.PATH }
    const run = args => execFileSync(process.execPath, args, { cwd: profile, env, stdio: 'ignore' })
    run([join(dsh, 'lib/bin.js'), 'plugin', '--profile', 'web', 'install', '--prod', '--ignore-scripts'])
    for (const name of Object.keys(dependencies)) {
      const pkg = json(join(profile, 'node_modules', name, 'package.json'))
      if (pkg.name !== name || pkg.version !== version) throw new Error('Wrong installed plugin ' + name)
    }
    run([join(profile, 'node_modules/@automagik/bots-dsh/src/host/supervisor/main.js'),
      'install-copy', '--dsh-home', stage, '--profile', 'web'])
    write(join(stage, 'update/web/current.json'), { version: 1, live: { version, sequence }, kept: null, lastSequence: sequence })
    renameSync(stage, home)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

if (import.meta.main) installHost(...process.argv.slice(2))
