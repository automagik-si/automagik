// Chat profiles stay in the app's home; an older adapter still takes the legacy modes.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import { createSession } from './session-fixture.mjs'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import * as native from '@deepseek-ai/dsh-tool-registry-native'
import { apply } from '../index.js'
import { AcpAdapter } from '../src/host/adapter.js'
import { AGENTS } from '../src/host/agents.js'
import { canRunProfile, chatProfileModesFor, chatProfileModes, chatProfilesConfig, codexRuntimeRoot, ensureChatProfiles } from '../src/host/codex-chat-profiles.js'
import * as profiles from '../src/host/codex-chat-profiles.js'
import { toToml } from '../src/host/image.js'
import { PermissionDiagnostics } from '../src/host/permission-diagnostics.js'

const HEX = '0123456789abcdef0123456789abcdef'
const PROFILE_MODES = chatProfileModesFor(HEX)
const READ = PROFILE_MODES['read-only']
const WRITE = PROFILE_MODES['workspace-write']
const label = mode => mode === READ ? 'permission-profile:automagik-read' : mode === WRITE ? 'permission-profile:automagik-workspace' : mode
const FULL = 'danger-full-access'
const MODES = ['agent-full-access', 'read-only', 'workspace-write', 'agent']
const TOP = '# Automagik chat permissions (managed by Automagik)\n'
const BOTTOM = '# Automagik chat permission profiles (managed by Automagik)\n'
const platform = 'linux'

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-chat-profiles-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('chat profile modes precede only their legacy choices', () => {
  assert.deepEqual(PROFILE_MODES, { 'read-only': `permission-profile:automagik-read-${HEX}`, 'workspace-write': `permission-profile:automagik-workspace-${HEX}` })
  assert.equal(AGENTS['acp-codex'].profileModes, undefined)
  assert.equal(Object.isFrozen(PROFILE_MODES), true)
  for (const [input, expected] of [
    [['read-only'], [READ, 'read-only']],
    [['workspace-write'], [WRITE, 'workspace-write']],
    [['agent-full-access', 'workspace-write'], ['agent-full-access', WRITE, 'workspace-write']],
    [['agent', 'workspace-write'], ['agent', WRITE, 'workspace-write']],
  ]) {
    const before = [...input]
    assert.deepEqual(chatProfileModes(input, PROFILE_MODES), expected)
    assert.deepEqual(input, before)
  }
  assert.equal(chatProfileModes(undefined), undefined)
})

test('chat config starts with the default and grants only the named roots', () => {
  const config = chatProfilesConfig('/chat/codex', HEX)
  // Codex's own read-only default: a legacy read-only turn reads through the default profile.
  assert.ok(config.startsWith(`${TOP}default_permissions = ':read-only'\n`))
  assert.ok(config.includes(BOTTOM))
  assert.ok(config.includes(`[permissions.automagik-read-${HEX}]\n`))
  assert.ok(config.includes(`[permissions.automagik-workspace-${HEX}]\n`))
  const previousTables = config.replace(/\[permissions\.automagik-gate-[^\n]+\n[^]*?(?=\[permissions\.automagik-image-)/, '')
  assert.equal(previousTables.split("':root' = 'deny'").length - 1, 3)
  assert.equal(previousTables.split("':minimal' = 'read'").length - 1, 2)
  assert.equal(config.split("':project_roots' = 'read'").length - 1, 2)
  const [read, write] = config.split(`[permissions.automagik-workspace-${HEX}]`)
  assert.ok(read.includes("':workspace_roots' = 'read'"))
  assert.doesNotMatch(read, /:tmpdir|:slash_tmp/)
  for (const key of [':workspace_roots', ':tmpdir', ':slash_tmp']) assert.ok(write.includes(`'${key}' = 'write'`))
  assert.equal(config.split("'/chat/codex/skills' = 'read'").length - 1, 2)
  assert.doesNotMatch(config, /network|config\.toml/)
  assert.equal(config.includes("'/chat/codex' ="), false)
})

test('#2134 K4a gate table grants only the workspace, minimal files and runtime', () => {
  const config = chatProfilesConfig('/fake/chat', HEX, '/fake/runtime')
  const match = config.match(new RegExp(`\\[permissions\\.automagik-gate-${HEX}\\.filesystem\\]\\n([^]*?)(?=\\[permissions\\.automagik-image-)`))
  assert.ok(match, 'gate filesystem table immediately before image profile')
  assert.deepEqual(match[1].trim().split('\n'), [
    "':root' = 'deny'", "':minimal' = 'read'", "':workspace_roots' = 'read'", "'/fake/runtime' = 'read'",
  ])
  assert.deepEqual(Object.keys(PROFILE_MODES), ['read-only', 'workspace-write'])
})

test('#2480 only the two restricted chat profiles grant read to the team skills root', t => {
  const home = directory(t)
  const skillsRoot = join(home, 'team', 'skills')
  const path = join(home, 'config.toml')
  const modes = ensureChatProfiles(home, { platform })
  const hex = modes['read-only'].slice(-32)
  const baseline = readFileSync(path, 'utf8')
  assert.equal(baseline, chatProfilesConfig(home, hex))
  assert.equal(existsSync(skillsRoot), false)
  assert.deepEqual(ensureChatProfiles(home, { platform, skillsRoot }), modes)
  const config = readFileSync(path, 'utf8')
  assert.equal(config, chatProfilesConfig(home, hex, undefined, skillsRoot))

  const [top, read, workspace, gate, image] = config.split(/^\[permissions\.automagik-(?:read|workspace|gate|image)-[0-9a-f]{32}\]\n/m)
  const grant = `${toToml(skillsRoot)} = 'read'\n`
  assert.ok(read.includes(grant))
  assert.ok(workspace.includes(grant))
  assert.ok([top, gate, image].every(section => !section.includes(grant)))
  assert.equal(config.replaceAll(grant, ''), baseline)
  assert.equal(chatProfilesConfig(home, hex, undefined, 'relative/path'), baseline)
  assert.equal(chatProfilesConfig(home, hex, undefined, skillsRoot + '\n'), baseline)
  assert.deepEqual(ensureChatProfiles(home, { platform }), modes)
  assert.equal(readFileSync(path, 'utf8'), baseline)
})

function gateProbeFixture(t) {
  const dir = directory(t)
  const workspace = join(dir, 'workspace')
  const protectedRoot = join(dir, 'protected')
  mkdirSync(workspace)
  mkdirSync(protectedRoot)
  const control = join(workspace, 'marker')
  const canary = join(protectedRoot, 'marker')
  const inside = 'synthetic inside marker'
  writeFileSync(control, inside)
  writeFileSync(canary, 'synthetic distinct marker')
  const inspect = run => profiles.gateProfileHolds('/fake/codex', `permission-profile:automagik-gate-${HEX}`,
    { cwd: workspace, env: { PATH: '/fake' }, control, canary, run })
  return { workspace, control, canary, inside, inspect }
}

test('#2134 K4b positive marker and conclusive denial through the same fake runner', t => {
  const { workspace, control, canary, inside, inspect } = gateProbeFixture(t)
  assert.equal(typeof profiles.gateProfileHolds, 'function', 'boundary check exists')
  let mode = 'deny'
  const calls = []
  const run = (command, args, options) => {
    calls.push({ command, args, options })
    return args.at(-1) === control
      ? { status: mode === 'no-control' ? 1 : 0, stdout: inside }
      : mode === 'deny' ? { status: 1, stdout: '', stderr: `cat: ${canary}: Permission denied\n` }
        : mode === 'timeout' ? { error: new Error('fake timeout'), status: null }
          : { status: 0, stdout: 'fake outside result' }
  }
  assert.equal(inspect(run), true)
  assert.deepEqual(calls.map(call => [call.command, call.args, call.options.cwd]),
    [control, canary].map(path => ['/fake/codex', ['sandbox', '-P', `automagik-gate-${HEX}`,
      '-C', workspace, '--', 'env', 'LC_ALL=C', 'cat', '--', path], workspace]))
  for (mode of ['no-control', 'timeout', 'allowed']) assert.equal(inspect(run), false, mode)
})

for (const [name, deleted] of [
  ['intact canary makes ENOENT a conclusive denial', false],
  ['canary deleted during the probe makes ENOENT inconclusive', true],
]) test(`#2134 K4b ${name}`, t => {
  const { control, canary, inside, inspect } = gateProbeFixture(t)
  const result = inspect((_command, args) => {
    if (args.at(-1) === control) return { status: 0, stdout: inside }
    if (deleted) unlinkSync(canary)
    return { status: 1, stdout: '', stderr: `cat: ${canary}: No such file or directory\n` }
  })
  assert.equal(result, !deleted)
  assert.equal(existsSync(canary), !deleted)
})

test('#2134 AW-R4 scope, full grant table and checked marker cleanup', t => {
  // The binding probes physical paths; macOS's tmpdir is a /var -> /private/var link (#2159).
  const dir = realpathSync.native(directory(t))
  const runtime = join(dir, 'runtime')
  const workspace = join(dir, 'workspace')
  const protectedRoot = join(dir, 'protected')
  const home = join(dir, 'isolated')
  for (const path of [runtime, workspace, protectedRoot, home]) mkdirSync(path)
  const executable = join(runtime, 'fake-codex')
  writeFileSync(executable, 'test executable placeholder')
  const profile = `permission-profile:automagik-gate-${HEX}`
  const config = join(home, 'config.toml')
  const grants = chatProfilesConfig(home, HEX, runtime)
  writeFileSync(config, grants)
  assert.equal(typeof profiles.createGateBinding, 'function', 'workspace binding exists')
  const seen = []
  const bind = () => profiles.createGateBinding(executable, profile, { CODEX_HOME: home }, protectedRoot, {
    run(_command, args) {
      const marker = args.at(-1)
      seen.push(marker)
      if (marker.startsWith(workspace + '/')) return { status: 0, stdout: readFileSync(marker, 'utf8') }
      return { status: 1, stdout: '', stderr: `cat: ${marker}: Permission denied\n` }
    },
  })
  const binding = bind()
  const scope = { cwd: workspace, protectedRoots: [protectedRoot], signInRoots: [protectedRoot] }
  assert.equal(binding(workspace, scope), true)
  assert.equal(seen.length, 2)
  assert.ok(seen.every(marker => !existsSync(marker)))
  assert.equal(binding(workspace, scope), true)
  assert.equal(seen.length, 2)
  assert.equal(binding(dir, scope), false)
  assert.equal(binding(workspace), false)
  assert.equal(binding(workspace, { ...scope, protectedRoots: [...scope.protectedRoots, join(workspace, 'private')] }), false)
  writeFileSync(config, grants.replace('[permissions.automagik-image-', "'/fake/extra' = 'read'\n[permissions.automagik-image-"))
  assert.equal(binding(workspace, scope), false, 'a changed config cannot authorize a running process')
  assert.equal(bind()(workspace, scope), false, 'an appended grant at launch invalidates the proof before probing')
  assert.equal(seen.length, 2)
})

test('#2134 managed runtime: exact program layout with protected roots and marker controls', { skip: process.platform === 'win32' }, async t => {
  const dir = realpathSync.native(directory(t))
  const app = join(dir, 'app')
  const store = join(app, 'acp', 'clis')
  const cliHomes = join(app, 'acp', 'cli-homes')
  const workspace = join(dir, 'workspace')
  const home = join(cliHomes, 'codex')
  const runtime = join(store, 'codex', 'version')
  for (const folder of [home, workspace]) mkdirSync(folder, { recursive: true })
  const binary = layout => {
    mkdirSync(join(layout, 'bin'), { recursive: true })
    writeFileSync(join(layout, 'codex-package.json'), '{}')
    const path = join(layout, 'bin', 'fake-codex')
    writeFileSync(path, 'synthetic executable placeholder')
    return path
  }
  const executable = binary(runtime)
  const profile = profiles.gateProfileOf(PROFILE_MODES)
  const env = { CODEX_HOME: home }
  const scope = { cwd: workspace, protectedRoots: [app, cliHomes], signInRoots: [cliHomes] }
  const bind = ({ command = executable, layout = runtime, managedClisHome = store } = {}) => {
    writeFileSync(join(home, 'config.toml'), chatProfilesConfig(home, HEX, layout))
    const seen = []
    const binding = profiles.createGateBinding(command, profile, env, cliHomes, {
      managedClisHome,
      run(command, args, options) {
        const marker = args.at(-1)
        seen.push(marker)
        assert.equal(command, realpathSync.native(executable))
        assert.equal(options.cwd, workspace)
        assert.equal(options.env, env)
        assert.deepEqual(args.slice(0, -1), ['sandbox', '-P', profile.slice('permission-profile:'.length),
          '-C', workspace, '--', 'env', 'LC_ALL=C', 'cat', '--'])
        if (marker.startsWith(workspace + '/')) return { status: 0, stdout: readFileSync(marker, 'utf8') }
        assert.ok(marker.startsWith(cliHomes + '/'))
        assert.ok(readFileSync(marker, 'utf8'))
        return { status: 1, stdout: '', stderr: `cat: ${marker}: Permission denied\n` }
      },
    })
    return { binding, seen }
  }
  const refuses = (options, selection = scope, cwd = workspace) => {
    const { binding, seen } = bind(options)
    assert.equal(binding(cwd, selection), false)
    assert.deepEqual(seen, [], 'refused before the probe')
  }
  await t.test('managed layout proves workspace read and CLI-home denial before caching', () => {
    const appAlias = join(dir, 'app-alias')
    symlinkSync(app, appAlias)
    const { binding, seen } = bind({ managedClisHome: join(appAlias, 'acp', 'clis') })
    assert.equal(binding(workspace, scope), true, 'managed layout under app root should reach the sandbox probe')
    assert.equal(seen.length, 2)
    assert.ok(seen.every(marker => !existsSync(marker)))
    assert.equal(binding(workspace, scope), true)
    assert.equal(seen.length, 2)
    unlinkSync(appAlias)
    assert.equal(binding(workspace, scope), false, 'an unavailable store cannot reuse cached authority')
    assert.equal(seen.length, 2)
  })
  await t.test('CLI homes, distinct protected roots and workspace overlaps are refused', () => {
    const privateRuntime = join(cliHomes, 'private-program')
    refuses({ command: binary(privateRuntime), layout: privateRuntime })
    const appData = join(store, 'codex')
    const alias = join(dir, 'data-alias')
    symlinkSync(appData, alias)
    const protectedData = realpathSync.native(alias)
    for (const root of [protectedData, join(runtime, 'bin')]) {
      refuses({}, { ...scope, protectedRoots: [...scope.protectedRoots, root] })
      refuses({}, { ...scope, protectedRoots: [...scope.protectedRoots, root], signInRoots: [cliHomes, root] })
    }
    refuses({}, { ...scope, signInRoots: [cliHomes, app] })
    refuses({}, { ...scope, cwd: cliHomes, team: cliHomes }, cliHomes)
    refuses({}, { ...scope, cwd: dir }, dir)
    refuses({}, scope, join(dir, 'missing-workspace'))
  })
  await t.test('missing and linked-out stores and layouts outside the store are refused', () => {
    refuses({ managedClisHome: null })
    const otherApp = join(dir, 'other-app')
    const linkedStore = join(otherApp, 'acp', 'clis')
    mkdirSync(join(otherApp, 'acp'), { recursive: true })
    symlinkSync(store, linkedStore)
    refuses({ managedClisHome: linkedStore })
    const sibling = join(app, 'acp', 'clis-sibling', 'codex')
    refuses({ command: binary(sibling), layout: sibling })
    const inStoreAlias = join(runtime, 'bin', 'outside-alias')
    symlinkSync(join(sibling, 'bin', 'fake-codex'), inStoreAlias)
    refuses({ command: inStoreAlias, layout: sibling })
    const storeLayout = binary(store)
    refuses({ command: storeLayout, layout: store })
  })
  await t.test('launch executable and selected native runtime must each be within the store', () => {
    const triple = {
      'linux-x64': 'x86_64-unknown-linux-musl', 'linux-arm64': 'aarch64-unknown-linux-musl',
      'darwin-x64': 'x86_64-apple-darwin', 'darwin-arm64': 'aarch64-apple-darwin',
    }[`${process.platform}-${process.arch}`]
    if (triple === undefined) return
    const launcher = (folder, layout) => {
      const command = join(folder, 'bin', 'codex.js')
      const native = join(folder, 'vendor', triple, 'bin')
      mkdirSync(join(folder, 'bin'), { recursive: true })
      mkdirSync(native, { recursive: true })
      writeFileSync(command, '// synthetic launcher\n')
      symlinkSync(join(layout, 'bin', 'fake-codex'), join(native, 'codex'))
      assert.equal(codexRuntimeRoot(command), layout)
      return command
    }
    const otherRuntime = join(app, 'other-runtime')
    binary(otherRuntime)
    refuses({ command: launcher(join(dir, 'external'), runtime) })
    refuses({ command: launcher(join(store, 'launcher'), otherRuntime), layout: otherRuntime })
  })
})

for (const [home, key] of [
  ['/chat/a home', "'/chat/a home/skills'"],
  ["/chat/a'home", '"/chat/a\'home/skills"'],
  ['/chat/a"home', '"/chat/a\\"home/skills"'],
]) test(`chat config quotes the skills key: ${home}`, () => {
  const config = chatProfilesConfig(home, HEX)
  const expected = process.platform !== 'win32' ? key
    : key.startsWith("'") ? `'${join(home, 'skills')}'` : JSON.stringify(join(home, 'skills'))
  assert.equal(config.split(`${expected} = 'read'`).length - 1, 2)
})

test('a missing home gets an owner-only config', t => {
  const home = join(directory(t), 'codex')
  const modes = ensureChatProfiles(home, { platform })
  assert.equal(Object.isFrozen(modes), true)
  assert.match(modes['read-only'], /^permission-profile:automagik-read-[0-9a-f]{32}$/)
  const hex = modes['read-only'].slice(-32)
  assert.equal(modes['workspace-write'], `permission-profile:automagik-workspace-${hex}`)
  const path = join(home, 'config.toml')
  assert.equal(readFileSync(path, 'utf8'), chatProfilesConfig(home, hex))
  assert.notDeepEqual(ensureChatProfiles(join(directory(t), 'other'), { platform }), modes)
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)
})

test('chat config preserves other lines and is idempotent', t => {
  const home = directory(t)
  const path = join(home, 'config.toml')
  const original = 'model = "x"\nsandbox_mode = "workspace-write"\n\n[projects."/a"]\ntrust_level = "trusted"\n'
  writeFileSync(path, `\n\n${original}`)
  const modes = ensureChatProfiles(home, { platform })
  assert.ok(modes)
  const first = readFileSync(path, 'utf8')
  assert.ok(first.startsWith(TOP))
  assert.ok(first.includes(original))
  assert.ok(first.includes(BOTTOM))
  utimesSync(path, new Date(1000), new Date(1000))
  const before = statSync(path).mtimeMs
  assert.deepEqual(ensureChatProfiles(home, { platform }), modes)
  assert.equal(readFileSync(path, 'utf8'), first)
  assert.equal(statSync(path).mtimeMs, before)
})

test('a Codex rewrite without the comments still leaves only one copy', t => {
  const home = directory(t)
  const path = join(home, 'config.toml')
  const stripped = chatProfilesConfig(home, HEX).split('\n').filter(line => !line.startsWith('#')).join('\n')
  writeFileSync(path, `${stripped}\n[projects."/a"]\ntrust_level = "trusted"\n`)
  assert.deepEqual(ensureChatProfiles(home, { platform }), PROFILE_MODES)
  const config = readFileSync(path, 'utf8')
  for (const line of ["default_permissions = ':read-only'", `[permissions.automagik-read-${HEX}]`, `[permissions.automagik-workspace-${HEX}]`]) {
    assert.equal(config.split(line).length - 1, 1)
  }
  assert.ok(config.includes('[projects."/a"]\ntrust_level = "trusted"\n'))
  assert.deepEqual(ensureChatProfiles(home, { platform }), PROFILE_MODES)
  assert.equal(readFileSync(path, 'utf8'), config)
})

test('duplicate managed blocks are replaced together', t => {
  const home = directory(t)
  const path = join(home, 'config.toml')
  writeFileSync(path, chatProfilesConfig(home, HEX).repeat(2))
  assert.deepEqual(ensureChatProfiles(home, { platform }), PROFILE_MODES)
  assert.equal(readFileSync(path, 'utf8'), chatProfilesConfig(home, HEX))
})

for (const original of [
  'default_permissions = "mine"\n',
  '"default_permissions" = "mine"\n',
  '[permissions.automagik-other]\ndescription = "mine"\n',
  '[permissions."automagik-other".filesystem]\n":root" = "read"\n',
  'permissions.automagik-other.description = "mine"\n',
  '[permissions]\nautomagik-other = {}\n',
]) test(`conflicting config is untouched: ${original.split('\n')[0]}`, t => {
  const home = directory(t)
  const path = join(home, 'config.toml')
  writeFileSync(path, original)
  const logs = []
  assert.equal(ensureChatProfiles(home, { platform, log: line => logs.push(line) }), undefined)
  assert.equal(readFileSync(path, 'utf8'), original)
  assert.deepEqual(logs, ['Codex chat permission profiles were not written: conflicting config'])
})

test('Windows writes and removes nothing', t => {
  const home = join(directory(t), 'codex')
  assert.equal(ensureChatProfiles(home, { platform: 'win32' }), undefined)
  assert.equal(existsSync(home), false)
  mkdirSync(home)
  const path = join(home, 'config.toml')
  const original = chatProfilesConfig(home, HEX)
  writeFileSync(path, original)
  assert.equal(ensureChatProfiles(home, { platform: 'win32' }), undefined)
  assert.equal(readFileSync(path, 'utf8'), original)
})

test('a filesystem failure warns once without throwing', t => {
  const home = join(directory(t), 'not-a-directory')
  writeFileSync(home, '')
  const logs = []
  assert.equal(ensureChatProfiles(home, { platform, log: line => logs.push(line) }), undefined)
  assert.deepEqual(logs, ['Codex chat permission profiles were not written: config unavailable'])
  assert.equal(ensureChatProfiles(home, { platform, log: () => { throw new Error('logger stopped') } }), undefined)
})

test('an unwritable directory does not stop chat startup', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, t => {
  const home = mkdtempSync(join(tmpdir(), 'acp-chat-unwritable-'))
  chmodSync(home, 0o500)
  t.after(() => { chmodSync(home, 0o700); rmSync(home, { recursive: true, force: true }) })
  const logs = []
  assert.equal(ensureChatProfiles(home, { platform, log: line => logs.push(line) }), undefined)
  assert.equal(logs.length, 1)
  assert.equal(existsSync(join(home, 'config.toml')), false)
})

const FAKE = join(import.meta.dirname, '..', 'dev', 'fake-agent.mjs')
const PROVIDER = 'acp-fake'
const within = (promise, ms = 15_000) => {
  let timer
  return Promise.race([promise, new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('the step did not finish')), ms) })]).finally(() => clearTimeout(timer))
}

// own-mode.test.js's world, with only what a plain answer needs: no bridge or tool execution.
async function world(t, { level, modes, ownMode, env = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-chat-modes-'))
  const tracePath = join(dir, 'trace.jsonl')
  const ctx = new Context()
  ctx.provide('systemPrompt', { tools() {}, section() {} })
  await ctx.plugin(ToolsService)
  await ctx.plugin(native)
  ctx.provide('approval', { effectivePolicy: () => level === FULL ? 'never' : 'ask' })
  ctx.provide('permissionPresets', { current: () => level })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: level }) })
  ctx.provide('sessions', { list: () => [] })
  ctx.provide('workingDirectory', { ensure: async () => dir })
  const agents = new Map()
  ctx.provide('agents', { get: id => agents.get(id), list: () => [...agents.values()], turnBoundaryOf: () => ({ lastTurn: 1 }) })
  const spec = {
    name: 'Fake agent',
    catalog: { models: async () => [{ id: 'default', name: 'Fake agent' }], model: async () => undefined, ownEffort: () => undefined, dispose() {} },
    installed: () => true,
    spawn: () => ({ command: process.execPath, args: [FAKE], env: { FAKE_ACP_TRACE: tracePath, FAKE_ACP_MODES: modes.join(','), ...env }, ...(spec.spawned === undefined ? { profileModes: PROFILE_MODES } : spec.spawned) }),
    modeFor: AGENTS['acp-codex'].modeFor,
    ownMode: 'agent',
  }
  const adapter = new AcpAdapter(ctx, new Map([[PROVIDER, spec]]), { ownMode: () => ownMode, dshTools: () => false })
  adapter.diagnostics = new PermissionDiagnostics()
  let scopes
  await ctx.plugin({ name: 'test-agents', inject: ['tools'], apply(child) { scopes = child } })
  t.after(async () => {
    for (const live of adapter.live.values()) { try { live.run.child?.kill('SIGKILL') } catch {} }
    adapter.dispose()
    await ctx[Symbol.for('cordis.root')].fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  const id = 'chat'
  const session = createSession(id, undefined, { version: 4, id, createdAt: 0, isSeeded: false, cwd: dir })
  const agent = { session, status: 'idle', model: { current: () => ({ provider: 'acp-codex' }) } }
  const scope = createScope(scopes, agent)
  t.after(() => scope.dispose())
  agent.ctx = scope.ctx
  agents.set(id, agent)
  adapter.registerMirror(agent)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const { name, description, parameters } = adapter.tool
  session.append('request/header', { header: { config: { provider: PROVIDER, model: 'default' }, tools: [{ name, description, parameters }] } })
  const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'plain' }] }]
  const step = () => within((async () => {
    const chunks = []
    for await (const chunk of adapter.stream(markAgentLoopRequest({ provider: PROVIDER, model: 'default', sessionId: id, messages }))) chunks.push(chunk)
    return chunks
  })())
  const events = name => (existsSync(tracePath) ? readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.event === name) : [])
  return { adapter, id, step, events, spec }
}

for (const profiles of [true, false]) {
  for (const [level, expected] of [
    ['read-only', profiles ? READ : 'read-only'],
    ['workspace-write', profiles ? WRITE : 'workspace-write'],
    [FULL, 'agent-full-access'],
    ['auto', 'agent'],
  ]) test(`chat at ${level} with profiles ${profiles} takes ${expected}`, async t => {
    // Start in a different mode, so even Full access must send set-mode.
    const modes = ['default', ...MODES, ...(profiles ? [READ, WRITE] : [])]
    const w = await world(t, { level, modes })
    const chunks = await w.step()
    assert.notEqual(chunks.at(-1).reason.kind, 'error', JSON.stringify(chunks))
    assert.deepEqual(w.events('set-mode').map(row => row.modeId), [expected])
    const seen = w.adapter.diagnostics.read(w.id).modes
    assert.equal(seen.chosen, label(expected))
    assert.equal(seen.current, label(expected))
    assert.equal(seen.applied, true)
    if (profiles) {
      assert.ok(seen.offered.includes(label(READ)))
      assert.ok(seen.offered.includes(label(WRITE)))
      if (level === 'read-only' || level === 'workspace-write') assert.equal(seen.wanted[0], label(expected))
    }
  })
}

for (const level of ['read-only', 'workspace-write']) test(`a running ${level} chat keeps the profile its process started with`, async t => {
  const w = await world(t, { level, modes: ['default', ...MODES, READ, WRITE] })
  const expected = level === 'read-only' ? READ : WRITE
  assert.notEqual((await w.step()).at(-1).reason.kind, 'error')
  // A later spawn (another chat, a refused config, a replaced agent object) has no modes.
  w.spec.spawned = {}
  assert.notEqual((await w.step()).at(-1).reason.kind, 'error')
  assert.deepEqual(w.events('new-session').length, 1)
  assert.deepEqual(w.events('set-mode').map(row => row.modeId), [expected])
  assert.equal(w.adapter.diagnostics.read(w.id).modes.chosen, label(expected))
})

test('a refused own mode lands on the Workspace profile', async t => {
  const w = await world(t, { level: 'workspace-write', modes: MODES.concat(READ, WRITE), ownMode: () => true, env: { FAKE_ACP_REFUSE_MODES: 'agent' } })
  const chunks = await w.step()
  assert.notEqual(chunks.at(-1).reason.kind, 'error', JSON.stringify(chunks))
  assert.deepEqual(w.events('set-mode').map(row => row.modeId), [WRITE])
  assert.equal(w.adapter.diagnostics.read(w.id).ownMode.answer, 'refused')
})

test('a changed own-mode answer lands on the Workspace profile', async t => {
  let asks = 0
  const w = await world(t, { level: 'workspace-write', modes: MODES.concat(READ, WRITE), ownMode: () => ++asks === 1 })
  const chunks = await w.step()
  assert.notEqual(chunks.at(-1).reason.kind, 'error', JSON.stringify(chunks))
  assert.deepEqual(w.events('set-mode').map(row => row.modeId), ['agent', WRITE])
  assert.equal(w.adapter.diagnostics.read(w.id).ownMode.answer, 'changed')
})

test('diagnostics know both chat profiles in every mode field', () => {
  const diagnostics = new PermissionDiagnostics()
  const adapter = { agents: new Map([['acp-codex', {}]]), live: new Map() }
  const state = { provider: 'acp-codex', run: { alive: true, modes: { currentModeId: READ } } }
  adapter.live.set('chat', state)
  diagnostics.started('chat', adapter, AGENTS['acp-codex'], state)
  for (const mode of [READ, WRITE]) {
    state.run.modes.currentModeId = mode
    diagnostics.mode('chat', state, { wanted: [mode], offered: [READ, WRITE], chosen: mode })
    const seen = diagnostics.read('chat').modes
    assert.deepEqual(seen.wanted, [label(mode)])
    assert.deepEqual(seen.offered, [label(READ), label(WRITE)])
    assert.equal(seen.chosen, label(mode))
    assert.equal(seen.current, label(mode))
  }
})

test('Codex additions after the default and at EOF survive refresh', t => {
  const home = directory(t)
  const path = join(home, 'config.toml')
  const modes = ensureChatProfiles(home, { platform })
  const hex = modes['read-only'].slice(-32)
  const extra = '[mcp_servers.probe]\ncommand = "probe"\n\n[features]\nexample = true\n'
  const topKey = 'model = "probe-model"\n'
  const first = readFileSync(path, 'utf8').replace(/(default_permissions[^\n]*\n)/, `$1${topKey}`)
  writeFileSync(path, first + extra)
  assert.deepEqual(ensureChatProfiles(home, { platform }), modes)
  const refreshed = readFileSync(path, 'utf8')
  assert.ok(refreshed.includes(extra))
  assert.ok(refreshed.includes(topKey))
  assert.ok(refreshed.indexOf(topKey) < refreshed.indexOf('['))
  assert.equal(refreshed.match(/^default_permissions\s*=/gm).length, 1)
  for (const mode of ['read', 'workspace']) for (const suffix of ['', '.filesystem']) {
    assert.equal(refreshed.split(`[permissions.automagik-${mode}-${hex}${suffix}]`).length - 1, 1)
  }
  assert.deepEqual(ensureChatProfiles(home, { platform }), modes)
  assert.equal(readFileSync(path, 'utf8'), refreshed)
})

test('quoted table keys and a rewritten default keep the home suffix', t => {
  const home = directory(t)
  const path = join(home, 'config.toml')
  const original = chatProfilesConfig(home, HEX)
    .replace(`default_permissions = 'automagik-read-${HEX}'`, `  default_permissions = "automagik-read-${HEX}" # preserved id`)
    .replace(/\[permissions\.([^\].]+)(\.filesystem)?\]/g, (_, id, sub = '') => `[ "permissions" . '${id}' ${sub ? '. "filesystem"' : ''} ]`)
  writeFileSync(path, original)
  assert.deepEqual(ensureChatProfiles(home, { platform }), PROFILE_MODES)
  assert.equal(readFileSync(path, 'utf8'), chatProfilesConfig(home, HEX))
})

test('a leading BOM is removed and never written back', t => {
  const home = directory(t)
  const path = join(home, 'config.toml')
  writeFileSync(path, `\uFEFF${chatProfilesConfig(home, HEX)}`)
  assert.deepEqual(ensureChatProfiles(home, { platform }), PROFILE_MODES)
  assert.equal(readFileSync(path, 'utf8'), chatProfilesConfig(home, HEX))
})

for (const original of [
  'description = """\n[permissions.fake]\n"""\n',
  "description = '''\n[permissions.fake]\n'''\n",
  'permissions = { custom = {} }\n',
  'permissions.custom.filesystem = {}\n',
  '"permissions" . "custom" = {}\n',
  '\uFEFFdefault_permissions = "foreign"\n',
  `default_permissions = 'automagik-read-${HEX}'\npermissions = {}\n`,
]) test(`ambiguous config fails closed: ${JSON.stringify(original)}`, t => {
  const home = directory(t)
  const path = join(home, 'config.toml')
  writeFileSync(path, original)
  utimesSync(path, new Date(1000), new Date(1000))
  const logs = []
  assert.equal(ensureChatProfiles(home, { platform, log: line => logs.push(line) }), undefined)
  assert.equal(readFileSync(path, 'utf8'), original)
  assert.equal(statSync(path).mtimeMs, 1000)
  assert.deepEqual(logs, ['Codex chat permission profiles were not written: conflicting config'])
})

for (const value of ['foreign', `automagik-read-${HEX}`]) {
  test(`a nested default is preserved and never supplies the home suffix: ${value}`, t => {
    const home = directory(t)
    const path = join(home, 'config.toml')
    const nested = `[profiles.p]\ndefault_permissions = '${value}'\n`
    writeFileSync(path, nested)
    const modes = ensureChatProfiles(home, { platform })
    assert.ok(modes)
    assert.notEqual(modes['read-only'], READ)
    assert.ok(readFileSync(path, 'utf8').includes(nested))
    assert.deepEqual(ensureChatProfiles(home, { platform }), modes)
    assert.ok(readFileSync(path, 'utf8').includes(nested))
  })
}

for (const [wanted, chosen, strict, fallback] of [
  [[READ, 'read-only'], 'read-only', false, true],
  [[READ, 'read-only'], READ, false, undefined],
  [['agent-full-access', WRITE, 'workspace-write'], WRITE, true, undefined],
  [['agent-full-access', WRITE, 'workspace-write'], 'workspace-write', true, true],
  [['agent-full-access', WRITE, 'workspace-write'], 'agent-full-access', false, undefined],
  [['read-only'], 'read-only', false, undefined],
]) test(`diagnostics preserve the original ladder: ${wanted.join(',')} -> ${chosen}`, () => {
  const diagnostics = new PermissionDiagnostics()
  const adapter = { agents: new Map([['acp-codex', {}]]), live: new Map() }
  const unknown = `permission-profile:custom-${HEX}`
  const state = { provider: 'acp-codex', run: { alive: true, modes: { currentModeId: chosen } } }
  adapter.live.set('chat', state)
  diagnostics.started('chat', adapter, AGENTS['acp-codex'], state)
  diagnostics.mode('chat', state, { wanted, offered: [READ, WRITE, unknown], chosen })
  const record = diagnostics.read('chat')
  assert.equal(record.modes.fellToStrict, strict)
  assert.equal(record.modes.profileFallback, fallback)
  assert.equal(Object.hasOwn(record.modes, 'profileFallback'), fallback === true)
  assert.deepEqual(record.modes.offered, [label(READ), label(WRITE), 'other'])
  assert.equal(JSON.stringify(record).includes(HEX), false)
})

for (const isolated of [true, false]) test(`chat spawn returns its isolated home's modes: ${isolated}`, t => {
  const root = directory(t)
  const disposers = []
  const logs = []
  let adapter
  const ctx = {
    logger: { warn: line => logs.push(line), info() {} },
    llm: { registerAdapter: (_ids, value) => { adapter = value; return Object.assign(() => {}, { replace() {} }) } },
    agents: { list: () => [], get: () => undefined },
    get: () => undefined,
    on() {},
    provide() {},
    effect: setup => disposers.push(setup()),
  }
  t.after(() => { for (const dispose of disposers) dispose?.() })
  apply(ctx, { claude: true, codex: true, dshTools: false }, {
    store: { binOf: () => ({ path: FAKE, version: 'test' }), busy: () => false, update: async () => {}, dispose() {} },
    cliHome: isolated ? join(root, 'homes') : undefined,
    consentFile: join(root, 'consent.json'),
    find: name => ['claude', 'codex'].includes(name) ? process.execPath : undefined,
    signedIn: async () => false,
    account: async () => undefined,
    profileCheck: () => true,
  })
  const agent = adapter.agents.get('acp-codex')
  const claude = adapter.agents.get('acp-claude')
  assert.ok(agent)
  assert.equal(agent.profileModes, undefined)
  const catalog = agent.catalog.spec.spawn()
  assert.equal(catalog.profileModes, undefined)
  if (isolated) assert.equal(existsSync(join(catalog.env.CODEX_HOME, 'config.toml')), false)
  assert.equal(claude.spawn().profileModes, undefined)
  const launch = agent.spawn()
  if (!isolated || process.platform === 'win32') {
    assert.equal(launch.profileModes, undefined)
    return
  }
  const path = join(launch.env.CODEX_HOME, 'config.toml')
  const modes = launch.profileModes
  assert.match(modes['read-only'], /^permission-profile:automagik-read-[0-9a-f]{32}$/)
  assert.equal(Object.isFrozen(modes), true)
  assert.deepEqual(agent.spawn().profileModes, modes)
  writeFileSync(path, 'default_permissions = "foreign"\n')
  assert.equal(Object.hasOwn(agent.spawn(), 'profileModes'), false)
  assert.equal(readFileSync(path, 'utf8'), 'default_permissions = "foreign"\n')
  assert.equal(logs.filter(line => line.includes('conflicting config')).length, 1)
  writeFileSync(path, chatProfilesConfig(launch.env.CODEX_HOME, HEX))
  assert.deepEqual(agent.spawn().profileModes, PROFILE_MODES)
  assert.equal(agent.profileModes, undefined)
})

// Linux's sandbox re-executes Codex's own binary for every command (bwrap execvp): a profile
// that cannot read its folder runs no command at all.
test('the Codex executable folder is readable in all three chat profiles', { skip: process.platform === 'win32' }, t => {
  const root = realpathSync(directory(t))
  const bin = join(root, 'release', 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'codex'), '')
  const link = join(root, 'codex')
  symlinkSync(join(bin, 'codex'), link)
  assert.equal(codexRuntimeRoot(link), bin)
  // A packaged layout (codex-package.json beside bin/) is granted whole: codex-path holds rg.
  const layout = join(root, 'pkg', 'vendor', 'x86_64-unknown-linux-musl')
  mkdirSync(join(layout, 'bin'), { recursive: true })
  mkdirSync(join(layout, 'codex-path'))
  writeFileSync(join(layout, 'bin', 'codex'), '')
  writeFileSync(join(layout, 'codex-package.json'), '{}')
  assert.equal(codexRuntimeRoot(join(layout, 'bin', 'codex')), layout)
  // npm's launcher: the platform package it would start, never the whole node_modules.
  const modules = join(root, 'lib', 'node_modules')
  const launcher = join(modules, '@openai', 'codex', 'bin')
  mkdirSync(launcher, { recursive: true })
  writeFileSync(join(launcher, 'codex.js'), '')
  const native = join(modules, '@openai', 'codex-linux-x64')
  mkdirSync(join(native, 'vendor', 'x86_64-unknown-linux-musl', 'bin'), { recursive: true })
  writeFileSync(join(native, 'package.json'), '{"name":"@openai/codex-linux-x64","version":"0.0.0"}')
  writeFileSync(join(native, 'vendor', 'x86_64-unknown-linux-musl', 'bin', 'codex'), '')
  writeFileSync(join(native, 'vendor', 'x86_64-unknown-linux-musl', 'codex-package.json'), '{}')
  assert.equal(codexRuntimeRoot(join(launcher, 'codex.js'), { platform: 'linux', arch: 'x64' }), join(native, 'vendor', 'x86_64-unknown-linux-musl'))
  assert.equal(codexRuntimeRoot(join(launcher, 'codex.js'), { platform: 'linux', arch: 'arm64' }), undefined)
  assert.equal(codexRuntimeRoot(join(launcher, 'codex.js'), { platform: 'sunos', arch: 'x64' }), undefined)
  assert.equal(codexRuntimeRoot(join(root, 'missing')), undefined)
  assert.equal(codexRuntimeRoot(undefined), undefined)
  const home = join(root, 'home')
  const modes = ensureChatProfiles(home, { codexPath: link, platform: 'linux' })
  assert.ok(modes)
  const text = readFileSync(join(home, 'config.toml'), 'utf8')
  const sections = text.split(/^\[permissions\./m)
  for (const kind of ['read', 'workspace', 'gate']) {
    const profile = sections.find(section => section.startsWith(`automagik-${kind}-`) && section.split(']')[0].endsWith('.filesystem'))
    assert.ok(profile?.split('\n').includes(`'${bin}' = 'read'`), kind)
  }
  assert.equal(text.split('\n').filter(line => line === `'${bin}' = 'read'`).length, 3)
})

test('an unresolvable Codex executable keeps the legacy modes and writes nothing', t => {
  const home = join(directory(t), 'home')
  const logs = []
  assert.equal(ensureChatProfiles(home, { codexPath: join(home, 'no-codex'), platform: 'linux', log: line => logs.push(line) }), undefined)
  assert.equal(existsSync(join(home, 'config.toml')), false)
  assert.equal(logs.length, 1)
})

test('a profile Codex cannot run a command under keeps the legacy modes', t => {
  const home = join(directory(t), 'home')
  const logs = []
  const asked = []
  assert.equal(ensureChatProfiles(home, { platform: 'linux', log: line => logs.push(line), verify: id => { asked.push(id); return false } }), undefined)
  assert.match(asked[0], /^automagik-read-[0-9a-f]{32}$/)
  assert.equal(logs.length, 1)
  assert.ok(ensureChatProfiles(home, { platform: 'linux', verify: () => true }))
})

test('the profile check runs codex sandbox once per executable and profile', () => {
  const calls = []
  const run = (command, args, options) => { calls.push([command, args, options.cwd]); if (args.includes('bad')) throw new Error('exit 1') }
  assert.equal(canRunProfile('/x/codex', 'good', { cwd: '/h', env: {}, run }), true)
  assert.equal(canRunProfile('/x/codex', 'good', { cwd: '/h', env: {}, run }), true)
  assert.equal(canRunProfile('/x/codex', 'bad', { cwd: '/h', env: {}, run }), false)
  assert.deepEqual(calls, [['/x/codex', ['sandbox', '-P', 'good', '-C', '/h', '--', 'true'], '/h'], ['/x/codex', ['sandbox', '-P', 'bad', '-C', '/h', '--', 'true'], '/h']])
})

test('the server probe keeps the regular command and distinguishes bubblewrap startup denials', t => {
  const cwd = directory(t)
  const denial = 'bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.\n'
  const cases = [
    [{ status: 0 }, 'ready'],
    [{ status: 1, stderr: denial }, 'denied'],
    [{ status: 1, stderr: 'bwrap: Failed to make / slave: Permission denied\n' }, 'denied'],
    [{ status: 1, stderr: 'bwrap: Creating new namespace failed: nesting depth exceeded (ENOSPC)' }, undefined],
    [{ status: 1, stderr: 'profile not found' }, undefined],
    [{ status: 1, stderr: `${denial}Failed to execvp true: No such file or directory` }, undefined],
    [{ status: 101, stderr: 'Failed to execvp true: No such file or directory' }, undefined],
    [{ signal: 'SIGTERM', stderr: denial }, undefined],
    [{ error: { code: 'ETIMEDOUT' }, stderr: denial }, undefined],
    [{ error: { code: 'ENOBUFS' }, stderr: denial }, undefined],
  ]
  for (const [i, [response, verdict]] of cases.entries()) {
    const name = `profile-${i}`
    const run = t.mock.fn((command, args) => {
      assert.equal(command, '/fake/codex')
      assert.deepEqual(args, ['sandbox', '-P', name, '-C', cwd, '--', 'true'])
      return response
    })
    const probe = () => profiles.probeImageProfile('/fake/codex', name, { cwd, env: { PATH: '/bin' }, run })
    assert.equal(probe(), verdict)
    assert.equal(run.mock.callCount(), 1)
    assert.equal(probe(), verdict)
    assert.equal(run.mock.callCount(), verdict === undefined ? 2 : 1)
  }
})

test('a home an earlier build pointed at its own profile goes back to Codex read-only', t => {
  const home = directory(t)
  const path = join(home, 'config.toml')
  const earlier = chatProfilesConfig(home, HEX).replace("default_permissions = ':read-only'", `default_permissions = 'automagik-read-${HEX}'`)
  writeFileSync(path, `${earlier}[projects."/a"]\ntrust_level = "trusted"\n`)
  assert.deepEqual(ensureChatProfiles(home, { platform }), PROFILE_MODES)
  const config = readFileSync(path, 'utf8')
  assert.equal(config.includes(`default_permissions = 'automagik-read-${HEX}'`), false)
  assert.equal(config.split("default_permissions = ':read-only'").length - 1, 1)
  assert.ok(config.includes('[projects."/a"]'))
})
