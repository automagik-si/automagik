// Required desktop tools, installed beside the ACP adapters in Automagik's own home.
// Only official packages are requested, at the registry's latest non-prerelease version.
// The package manager checks tarball integrity; no dependency install script runs. We use
// the platform package's native executable directly, without writing global bins or settings.
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { batchSafe } from './batch-spawn.js'
import { cliIdOf, isExecutable, launchCommand, withProbeEnv } from './agents.js'
import { agyPlatform, checkAgyVersion, fetchAgyManifest, installAgy, renameRetry } from './agy-source.js'
import { CliHomes, HOME_ENV } from './cli-homes.js'
import { checkGrokVersion, fetchGrokManifest, grokPlatform, installGrok } from './grok-source.js'
import { AdapterStore, latestVersion, runInstall } from './install.js'

export const CLI_CHECK_EVERY_MS = 15 * 60 * 1000
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const folderOf = pkg => pkg.replace(/^@/, '').replace(/\//g, '__')
const writeJson = (file, value) => {
  const tmp = `${file}.${randomUUID()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, file)
}
export const clisHome = (env = process.env) => join(env.AUTOMAGIK_HOME || join(homedir(), '.automagik'), 'acp', 'clis')

export function compareCliVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    const delta = Number(a.split('.')[i]) - Number(b.split('.')[i])
    if (delta) return Math.sign(delta)
  }
  return 0
}

/** Only --version is read; this never starts login or runs an agent turn. */
export function cliVersion(path, { env = process.env, run = execFile, signal, platform = process.platform } = {}) {
  return new Promise(resolve => {
    try {
      const probeEnvVars = withProbeEnv({ ...env, DISABLE_UPDATES: '1' })
      const baseOptions = {
        env: probeEnvVars, cwd: env[HOME_ENV],
        signal, timeout: 8000, maxBuffer: 16_384, windowsHide: true,
      }
      const launch = platform === 'win32'
        ? launchCommand(path, ['--version'], { platform })
        : undefined
      const invocation = launch === undefined
        ? [path, ['--version'], baseOptions]
        : launch.options?.windowsVerbatimArguments
          ? batchSafe(path, ['--version'], baseOptions, platform)
          : [launch.file, launch.args, baseOptions]
      run(...invocation, (error, stdout) => {
        const version = String(stdout ?? '').trim().match(/^(?:claude(?: code)?|codex(?:-cli)?)?\s*(\d+\.\d+\.\d+)(?=\s|$)/i)?.[1]
        resolve(!error && VERSION.test(version ?? '') ? version : undefined)
      })
    } catch { resolve(undefined) }
  })
}

export function cliPlatform({ platform = process.platform, arch = process.arch, musl = platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime, translated } = {}) {
  if (platform === 'darwin' && arch === 'x64') {
    // A desktop started under Rosetta still needs ARM Claude: its x64 build requires AVX.
    if (translated === undefined) {
      try { translated = execFileSync('sysctl', ['-n', 'sysctl.proc_translated'], { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() === '1' } catch { translated = false }
    }
    if (translated) arch = 'arm64'
  }
  if (!['darwin', 'linux', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch)) throw new Error(`Claude Code and Codex do not support ${platform}/${arch}`)
  return { platform, arch, musl }
}

export function cliLayout(spec, version, platform = cliPlatform()) {
  const { platform: os, arch, musl } = platform
  const suffix = `${os}-${arch}`
  const exe = os === 'win32' ? '.exe' : ''
  // A CLI installed from its vendor's release manifest (agy-source.js) is its one binary.
  if (spec.cliInstall?.kind === 'manifest') return { bins: [join('bin', `${spec.cli}${exe}`)] }
  if (spec.key === 'claude') {
    const pkg = `@anthropic-ai/claude-code-${suffix}${os === 'linux' && musl ? '-musl' : ''}`
    return { pkg, dependency: version, bins: [join('node_modules', ...pkg.split('/'), `claude${exe}`)] }
  }
  const pkg = `@openai/codex-${suffix}`
  const triple = `${arch === 'x64' ? 'x86_64' : 'aarch64'}-${os === 'darwin' ? 'apple-darwin' : os === 'win32' ? 'pc-windows-msvc' : 'unknown-linux-musl'}`
  const root = join('node_modules', ...pkg.split('/'), 'vendor', triple)
  return { pkg, dependency: `npm:@openai/codex@${version}-${suffix}`, bins: [join(root, 'bin', `codex${exe}`), join(root, 'codex', `codex${exe}`)] }
}

export async function installCli(dir, spec, version, env, { signal, platform = cliPlatform(), run = runInstall } = {}) {
  // A desktop always supplies its own pnpm. Never borrow or mutate a person's global tools.
  if (!env.AUTOMAGIK_PNPM || !isExecutable(env.AUTOMAGIK_PNPM)) throw new Error('The desktop package manager is unavailable; restart Automagik and retry the CLI installation.')
  const layout = cliLayout(spec, version, platform)
  // The platform binary is an explicit dependency too: an optional-download failure must
  // fail this install, rather than publish a launcher that has nothing to run.
  writeJson(join(dir, 'package.json'), {
    name: 'automagik-required-cli', private: true,
    dependencies: { [spec.cliPackage]: version, [layout.pkg]: layout.dependency },
    pnpm: { supportedArchitectures: { os: [platform.platform], cpu: [platform.arch], libc: [platform.musl ? 'musl' : 'glibc'] } },
  })
  // Scope mappings in a user's npmrc must not redirect these official packages elsewhere.
  // This file belongs only to this staging directory; the person's npmrc stays untouched.
  writeFileSync(join(dir, '.npmrc'), 'registry=https://registry.npmjs.org\n@anthropic-ai:registry=https://registry.npmjs.org\n@openai:registry=https://registry.npmjs.org\n', { mode: 0o600 })
  await run(env.AUTOMAGIK_PNPM, ['install', '--prod', '--ignore-scripts', '--config.node-linker=hoisted', '--config.ignore-workspace=true', '--config.registry=https://registry.npmjs.org', `--config.userconfig=${join(dir, '.npmrc')}`, '--config.optional=true', '--reporter=silent'], {
    cwd: dir, env: { ...env, npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' }, signal,
  })
}

// Said by the store itself when anything but the person's click would install a manual CLI.
const manualRefusal = spec => Object.assign(new Error(
  `acp-install/manual: ${spec.defaultName} installs only when the person clicks Install`,
), { code: 'acp-install/manual' })

const MANUAL_SOURCES = {
  agy: { platform: agyPlatform, manifest: fetchAgyManifest, install: installAgy, version: checkAgyVersion },
  grok: { platform: grokPlatform, manifest: fetchGrokManifest, install: installGrok, version: checkGrokVersion },
}

export class CliStore extends AdapterStore {
  /**
   * `manifest`, `installManifest` and `manifestVersion` are the manual install's steps
   * (agy-source.js); tests hand fakes, so no unit test reaches the network.
   */
  constructor({ env = process.env, home = clisHome(env), latest = latestVersion,
    install = installCli, versionOf = cliVersion, versionEnv, platform,
    manifest = fetchAgyManifest, installManifest = installAgy, manifestVersion = checkAgyVersion,
    sources, ...options } = {}) {
    super({ ...options, home, env, latest, install })
    this.versionOf = versionOf
    this.sources = { ...MANUAL_SOURCES,
      agy: { ...MANUAL_SOURCES.agy, manifest, install: installManifest, version: manifestVersion },
      ...sources,
    }
    // One token per click on Install, taken by the manual install it licenses (installFromManifest).
    this.clicked = new Map()
    // Registry/package-manager environment stays separate. Only CLI queries use these homes.
    if (versionEnv === undefined) {
      this.versionHomes = new CliHomes(join(dirname(home), 'cli-homes'))
      versionEnv = spec => this.versionHomes.environment(spec.key, env)
    }
    this.versionEnv = versionEnv
    this.platform = platform
    this.external = new Map()
    this.selected = new Map()
    this.checked = new Map()
    this.rechecks = new Map()
  }

  binOf(pkg, spec) {
    const folder = join(this.home, folderOf(pkg))
    let versions
    try { versions = readdirSync(folder).filter(name => /^\d+\.\d+\.\d+-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(name)).map(directory => ({ directory, version: directory.split('-')[0] })) } catch { return undefined }
    // Publication is the atomic rename of a verified staging folder. Select the highest
    // completed version, so two desktop processes can never race a shared pointer backwards.
    versions.sort((a, b) => compareCliVersions(b.version, a.version))
    for (const { version, directory } of versions) {
      let layout
      try { layout = cliLayout(spec, version, this.platform ?? cliPlatform()) } catch { return undefined }
      const path = layout.bins.map(bin => join(folder, directory, bin)).find(isExecutable)
      if (path) return { path, version, managed: true }
    }
    return undefined
  }

  // Once a managed copy exists it is preferred over the person's own, for a manual CLI too.
  find(spec, external) {
    const id = cliIdOf(spec)
    if (spec.cliInstall?.managedOnly === true) return this.binOf(id, spec)
    const selected = this.selected.get(id)
    if (selected && isExecutable(selected.path) && (selected.managed || selected.path === external)) return selected
    // A restart while offline must not fall back to an older global CLI after a managed
    // upgrade. Reuse the verified managed copy until discovery can compare the user's CLI.
    return this.binOf(id, spec) ?? (external ? { path: external, managed: false } : undefined)
  }

  /**
   * A manual CLI (`cliInstall.manual`) installs only with `click: true`, the person's click on
   * Install: anything else is refused here, records no failure and reads no manifest.
   */
  ensure(spec, external, { force = false, click = false, allowed = () => true } = {}) {
    const id = cliIdOf(spec)
    if (spec.cliInstall?.manual === true) {
      if (click !== true) {
        if (spec.cliInstall.update !== true || !this.binOf(id, spec)) return Promise.reject(manualRefusal(spec))
        if (!allowed()) return Promise.resolve(this.binOf(id, spec))
        return this.ensureNow(id, spec, external, force, () => {
          if (this.quit.signal.aborted) return Promise.reject(new Error('install stopped: DSH is quitting'))
          return this.running.get(id) ?? this.track(id, this.updateFromManifest(id, spec, { allowed, force }))
        })
      }
      const token = {}
      if (!this.clicked.has(id)) this.clicked.set(id, new Set())
      this.clicked.get(id).add(token)
      return this.ensureNow(id, spec, external, force).finally(() => {
        const tokens = this.clicked.get(id)
        tokens?.delete(token)
        if (tokens?.size === 0) this.clicked.delete(id)
      })
    }
    return this.ensureNow(id, spec, external, force)
  }

  ensureNow(id, spec, external, force, check = () => this.update(id, spec, { force })) {
    this.external.set(id, external)
    const busy = this.running.get(id)
    if (force && busy) {
      // A plugin update can land after this job read the registry. Its required fresh check
      // must not disappear into that old promise. Coalesce triggers into one queued check;
      // once it starts, a later trigger may queue the next without concurrent downloads.
      const pending = this.rechecks.get(id)
      if (pending) return pending
      const next = busy.catch(() => {}).then(() => {
        this.rechecks.delete(id)
        return check()
      })
      this.rechecks.set(id, next)
      return next
    }
    return busy ?? check()
  }

  /** Removes what an install killed in the middle left in this CLI's folder (no click needed). */
  sweep(spec) {
    const id = cliIdOf(spec)
    if (id === undefined) return
    const folder = join(this.home, folderOf(id))
    if (!existsSync(folder)) return
    try { this.dropStale(folder) } catch {}
  }

  async updateNow(pkg, spec, force) {
    if (spec.cliInstall?.kind === 'manifest') return this.installFromManifest(pkg, spec)
    const existing = this.external.get(pkg)
    const selected = this.find(spec, existing)
    if (!force && selected && this.checked.get(pkg) && this.now() - this.checked.get(pkg) < CLI_CHECK_EVERY_MS) return selected
    const { signal } = this.quit
    const have = this.binOf(pkg, spec)
    const ownVersion = existing
      ? await this.versionOf(existing, { env: this.versionEnv(spec), signal }) : undefined
    if (signal.aborted) throw new Error('install stopped: DSH is quitting')
    // Compare verified local copies before touching the network. An offline restart must
    // retain the newer one in either direction: managed upgrade or newer personal CLI.
    const local = ownVersion && (!have || compareCliVersions(ownVersion, have.version) >= 0)
      ? { path: existing, version: ownVersion, managed: false } : have
    if (local) this.selected.set(pkg, local)
    const version = await this.latest(pkg, { signal })
    if (!VERSION.test(version)) throw new Error(`No stable release was returned for ${pkg}`)
    if (signal.aborted) throw new Error('install stopped: DSH is quitting')
    // A wrapper or future CLI may use output we cannot recognize. Do not claim it is
    // current: use a verified managed release while leaving the user's command untouched.
    if (local && compareCliVersions(local.version, version) >= 0) {
      this.checked.set(pkg, this.now())
      return local
    }
    const platform = this.platform ?? cliPlatform()
    const folder = join(this.home, folderOf(pkg))
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    this.dropStale(folder)
    const directory = `${version}-${randomUUID()}`
    const tmp = join(folder, `.install-${process.pid}-${this.now()}-${randomUUID()}`)
    mkdirSync(tmp, { mode: 0o700 })
    this.installing.add(tmp)
    try {
      await this.install(tmp, spec, version, this.env, { signal, platform })
      const bin = cliLayout(spec, version, platform).bins.find(bin => isExecutable(join(tmp, bin)))
      if (!bin) throw new Error(`${spec.defaultName} installed without a runnable native binary`)
      const actual = await this.versionOf(join(tmp, bin), { env: this.versionEnv(spec), signal })
      if (actual !== version) throw new Error(`${spec.defaultName} did not pass its version check after installation`)
      if (signal.aborted) throw new Error('install stopped: DSH is quitting')
      const concurrent = this.binOf(pkg, spec)
      if (concurrent && compareCliVersions(concurrent.version, version) > 0) {
        this.selected.set(pkg, concurrent)
        this.checked.set(pkg, this.now())
        return concurrent
      }
      // A unique version directory also makes two desktop profiles installing concurrently
      // safe: neither overwrites a binary another process may already be executing.
      renameSync(tmp, join(folder, directory))
      // Keep old versions: native CLIs can read their own executable throughout long sessions.
      const found = this.binOf(pkg, spec)
      this.selected.set(pkg, found)
      this.checked.set(pkg, this.now())
      this.log(`installed ${spec.defaultName} ${version}`)
      return found
    } finally {
      this.installing.delete(tmp)
      rmSync(tmp, { recursive: true, force: true })
    }
  }

  /**
   * A manual CLI's install, on the person's click only: the person's own copy, else one already
   * published, else its vendor's release manifest, download, sha512, `--version`, then the
   * atomic publish. It never compares versions and never updates: the CLI updates itself.
   */
  async installFromManifest(pkg, spec) {
    // The click's token, taken first: no later caller of update/updateNow is licensed by it.
    const tokens = this.clicked.get(pkg)
    const token = tokens?.values().next().value
    if (token === undefined) throw manualRefusal(spec)
    tokens.delete(token)
    const existing = spec.cliInstall.managedOnly === true ? undefined : this.external.get(pkg)
    if (existing) return { path: existing, managed: false }
    const have = this.binOf(pkg, spec)
    if (have) {
      this.selected.set(pkg, have)
      return have
    }
    return this.stageManifest(pkg, spec)
  }

  async updateFromManifest(pkg, spec, { allowed, force = false }) {
    const have = this.binOf(pkg, spec)
    if (!have || !allowed()) return have
    const checked = this.checked.get(pkg)
    if (!force && checked !== undefined && this.now() - checked < CLI_CHECK_EVERY_MS) return have
    const found = await this.stageManifest(pkg, spec, { allowed, have })
    if (allowed()) this.checked.set(pkg, this.now())
    return found
  }

  async stageManifest(pkg, spec, { allowed, have } = {}) {
    const { signal } = this.quit
    const source = this.sources[spec.cliInstall.id]
    const key = source.platform(this.platform ?? {})
    const platform = this.platform ?? cliPlatform()
    const os = platform.platform
    // First installs keep their staging and click semantics. Update checks read the
    // manifest before making a staging directory, and only stage a newer release.
    let manifest
    if (have) {
      manifest = await source.manifest(key, { signal })
      if (signal.aborted) throw new Error('install stopped: DSH is quitting')
      if (!allowed() || compareCliVersions(manifest.version, have.version) <= 0) return have
    }
    const folder = join(this.home, folderOf(pkg))
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    this.dropStale(folder)
    const tmp = join(folder, `.install-${process.pid}-${this.now()}-${randomUUID()}`)
    mkdirSync(tmp, { mode: 0o700 })
    this.installing.add(tmp)
    const removeTree = path => rmSync(path, { recursive: true, force: true, ...(os === 'win32' ? { maxRetries: 5, retryDelay: 200 } : {}) })
    try {
      manifest ??= await source.manifest(key, { signal })
      if (signal.aborted) throw new Error('install stopped: DSH is quitting')
      await source.install(tmp, spec, manifest, { signal, platform: os })
      if (signal.aborted) throw new Error('install stopped: DSH is quitting')
      const bin = cliLayout(spec, manifest.version, platform).bins.find(bin => isExecutable(join(tmp, bin)))
      if (!bin) throw new Error(`${spec.defaultName} installed without a runnable native binary`)
      // The version check runs in a scratch home inside the staging folder, removed before the
      // publish: the published folder holds only bin/.
      const scratch = join(tmp, 'home')
      mkdirSync(scratch, { mode: 0o700 })
      await source.version(join(tmp, bin), manifest.version, { signal, platform: os, scratch })
      if (signal.aborted) throw new Error('install stopped: DSH is quitting')
      removeTree(scratch)
      // Another desktop profile sharing this home may have published one meanwhile: use it.
      if (!have) {
        const concurrent = this.binOf(pkg, spec)
        if (concurrent) {
          this.selected.set(pkg, concurrent)
          return concurrent
        }
      }
      let published = !have
      const rename = (from, to) => {
        const concurrent = this.binOf(pkg, spec)
        if (!allowed()) return
        if (concurrent && compareCliVersions(concurrent.version, manifest.version) >= 0) return
        signal.throwIfAborted()
        renameSync(from, to)
        published = true
      }
      await renameRetry(tmp, join(folder, `${manifest.version}-${randomUUID()}`), {
        platform: os, ...(have ? { rename } : {}),
      })
      const found = this.binOf(pkg, spec)
      this.selected.set(pkg, found)
      if (published) this.log(`installed ${spec.defaultName} ${manifest.version}`)
      return found
    } finally {
      this.installing.delete(tmp)
      try { removeTree(tmp) } catch {}
    }
  }

  dispose() {
    super.dispose()
    this.versionHomes?.dispose()
  }
}
