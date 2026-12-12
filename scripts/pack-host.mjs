// Build in a clean directory. Never archive the checkout's installed dependencies or local settings.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { assembleRuntime, pruneRuntime } from '../server/assemble.mjs'

const [output, version] = process.argv.slice(2)
if (!/^\d+\.\d+\.\d+$/.test(version) || process.platform !== 'linux' || process.arch !== 'x64') {
  throw new Error('Expected a Linux x64 release build and a release version')
}
mkdirSync(output, { recursive: true })
const root = resolve(import.meta.dirname, '..')
const scratch = mkdtempSync(join(tmpdir(), 'pack-host-'))
const pack = (name, cwd, ...paths) => execFileSync('tar', [
  '--sort=name', '--owner=0', '--group=0', '--mtime=@0',
  '-czf', resolve(output, `automagik-${name}-${version}.tgz`), ...paths,
], { cwd })
try {
  const gate = join(scratch, 'gate')
  const server = join(gate, 'server')
  mkdirSync(server, { recursive: true })
  const modules = readdirSync(join(root, 'server')).filter(file => /^gate(?:-[\w-]+)?\.mjs$/.test(file))
  for (const file of [...modules, 'package.json', 'bun.lock', 'lib.mjs', 'profile-state.mjs',
    'profile-update.mjs', 'profile-lock.mjs', 'profile-multiuser.mjs', 'plugin-payload.mjs']) {
    cpSync(join(root, 'server', file), join(server, file))
  }
  for (const file of ['locks.mjs', 'proto.mjs']) {
    cpSync(join(root, 'am/runner', file), join(gate, 'am/runner', file))
  }
  execFileSync('bun', ['install', '--production', '--frozen-lockfile', '--ignore-scripts', '--linker', 'hoisted'], { cwd: server })
  execFileSync(process.execPath, ['--input-type=module', '-e',
    "await import('./gate-check.mjs'); await import('./gate-claim.mjs'); await import('./profile-multiuser.mjs')"],
  { cwd: server })
  pack('gate', gate, 'server', 'am')

  const runtime = join(scratch, 'runtime')
  const pins = JSON.parse(readFileSync(join(root, 'apps/desktop/runtime/package.json'))).dependencies
  assembleRuntime(runtime, pins['@deepseek-ai/dsh'])
  pruneRuntime(join(runtime, 'node_modules'))
  execFileSync(process.execPath, ['node_modules/@deepseek-ai/dsh/lib/bin.js', '--version'], { cwd: runtime })
  for (const file of ['server/host-install.mjs', 'server/host-run.mjs', 'server/toolchain.mjs', 'plugin-lane/verify.mjs', 'plugin-lane/keys.json']) {
    cpSync(join(root, file), join(runtime, file))
  }
  pack('dsh-runtime', scratch, 'runtime')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
