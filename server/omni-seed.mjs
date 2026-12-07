// First-boot seeding of the read-only Omni runtime (/opt/omni) into the writable /data volume.
//
// Only activates on single-user workspaces that explicitly request pre-seeded embedded Omni
// (AUTOMAGIK_OMNI_AUTOSTART=1 or AUTOMAGIK_PRELOAD listing "omni") when no sandbox state or
// install intent exists yet under $OMNI_HOME/sandbox. Existing supervised sandboxes can get a
// missing PostgreSQL binary cache. Never overwrites existing Omni state or
// an existing omni.json link, copies real files (no absolute symlinks), picks free loopback
// ports, generates a fresh per-workspace API key, and writes automagik-supervised.json last so
// server/omni-supervisor.mjs starts Omni immediately.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from 'node:fs'
import net from 'node:net'
import { dirname, join } from 'node:path'
import { multiuserMode } from './profile-multiuser.mjs'

export const DEFAULT_OMNI_BUNDLE = '/opt/omni'
const VERSION = /^\d+\.\d+\.\d+(?:[-+][a-z0-9][a-z0-9.+-]*)?$/i
const SHA256 = /^[a-f0-9]{64}$/i
const PREFERRED_PORTS = Object.freeze({ api: 18882, pg: 15432, nats: 14222 })
const PGSERVE_BIN = join('pgserve', 'bin')
const SANDBOX_RUNTIME = ['bin', 'autopg', 'runtime', PGSERVE_BIN]

const sha256File = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

/** Whether embedded Omni pre-seeding is requested for this container boot. */
export function shouldSeedBundledOmni(env = process.env) {
  if (multiuserMode(env.AUTOMAGIK_MULTIUSER) !== 'off') return false
  const autostart = String(env.AUTOMAGIK_OMNI_AUTOSTART ?? '').trim()
  if (autostart === '0') return false
  if (autostart === '1') return true
  const rawPreload = String(env.AUTOMAGIK_PRELOAD ?? '').trim()
  if (!rawPreload) return false
  return rawPreload.split(',').some((part) => part.trim().toLowerCase() === 'omni')
}

function readBundleManifest(bundleRoot) {
  const manifestPath = join(bundleRoot, 'manifest.json')
  if (!lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile()) return null
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (manifest?.schemaVersion !== 1
      || typeof manifest.version !== 'string' || !VERSION.test(manifest.version)
      || typeof manifest.autopg !== 'string' || !manifest.autopg
      || typeof manifest.bun?.version !== 'string' || !VERSION.test(manifest.bun.version)
      || typeof manifest.bun?.sha256 !== 'string' || !SHA256.test(manifest.bun.sha256)) {
    throw new Error('invalid bundled Omni manifest')
  }
  const bunSrc = join(bundleRoot, 'bun', 'bun')
  if (!lstatSync(bunSrc, { throwIfNoEntry: false })?.isFile()) throw new Error('missing bundled Bun binary')
  for (const part of SANDBOX_RUNTIME) {
    if (!lstatSync(join(bundleRoot, 'sandbox', part), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`missing bundled Omni sandbox/${part}`)
    }
  }
  return {
    version: manifest.version,
    autopg: manifest.autopg,
    bun: { version: manifest.bun.version, sha256: manifest.bun.sha256.toLowerCase() },
    bunSrc,
  }
}

function ensureOwnedDir(dir, mode = 0o700) {
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (stat) {
    if (!stat.isDirectory() || stat.uid !== process.getuid()) throw new Error(`unexpected directory at ${dir}`)
    return
  }
  mkdirSync(dir, { recursive: true, mode })
}

function backfillPgserveBin(bundleRoot, sandbox) {
  const target = join(sandbox, PGSERVE_BIN)
  if (lstatSync(target, { throwIfNoEntry: false }) ||
      !['sandbox.json', 'automagik-supervised.json'].every(name =>
        lstatSync(join(sandbox, name), { throwIfNoEntry: false })?.isFile())) return false

  const pgserve = dirname(target)
  ensureOwnedDir(pgserve)
  const staging = mkdtempSync(join(pgserve, '.bin-seed-'))
  const stagedBin = join(staging, 'bin')
  try {
    cpSync(join(bundleRoot, 'sandbox', PGSERVE_BIN), stagedBin, { recursive: true, verbatimSymlinks: true })
    if (lstatSync(target, { throwIfNoEntry: false })) return false
    renameSync(stagedBin, target)
    return true
  } catch (error) {
    // Another seed may have published the directory while this copy was in progress.
    if (['EEXIST', 'ENOTEMPTY'].includes(error.code) && lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return false
    throw error
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function writeAtomicPrivate(path, content, mode = 0o600) {
  ensureOwnedDir(dirname(path), 0o700)
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, content, { mode, flag: 'wx' })
    chmodSync(temp, mode)
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

function probePort(port) {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref()
    server.once('error', () => resolve(null))
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address()
      const chosen = typeof addr === 'object' && addr ? addr.port : null
      server.close(() => resolve(chosen))
    })
  })
}

async function pickFreePorts(preferred = PREFERRED_PORTS) {
  const used = new Set()
  const allocate = async (wanted) => {
    if (Number.isInteger(wanted) && !used.has(wanted)) {
      const got = await probePort(wanted)
      if (got !== null) { used.add(got); return got }
    }
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const got = await probePort(0)
      if (got !== null && !used.has(got)) { used.add(got); return got }
    }
    throw new Error('could not allocate a free loopback port for Omni')
  }
  return {
    api: await allocate(preferred.api),
    pg: await allocate(preferred.pg),
    nats: await allocate(preferred.nats),
  }
}

/**
 * Seed /data/.omni from the read-only bundled Omni runtime when enabled and uninitialized.
 * Also writes $AUTOMAGIK_BOTS_HOME/omni.json (0600) if absent so Omni channels connect on boot.
 */
export async function seedBundledOmni({
  env = process.env,
  omniHome,
  botsHome,
  bundleRoot = DEFAULT_OMNI_BUNDLE,
  now = () => new Date().toISOString(),
  allocatePorts = pickFreePorts,
  log = console.log,
  warn = console.warn,
} = {}) {
  if (!shouldSeedBundledOmni(env)) return { seeded: false, reason: 'disabled' }
  const bundle = readBundleManifest(bundleRoot)
  if (!bundle) return { seeded: false, reason: 'no-bundle' }

  ensureOwnedDir(omniHome, 0o700)
  const sandbox = join(omniHome, 'sandbox')
  const sandboxStat = lstatSync(sandbox, { throwIfNoEntry: false })
  if (sandboxStat) {
    if (!sandboxStat.isDirectory() || sandboxStat.uid !== process.getuid()) {
      throw new Error(`unexpected directory at ${sandbox}`)
    }
    if (readdirSync(sandbox).length > 0) {
      if (backfillPgserveBin(bundleRoot, sandbox)) {
        log?.(`omni seed: backfilled pgserve/bin in existing sandbox at ${sandbox}`)
        return { seeded: false, reason: 'already-present', backfilledPgserve: true }
      }
      return { seeded: false, reason: 'already-present' }
    }
  }

  const bunDir = join(omniHome, 'automagik-bun', `${bundle.bun.version}-${bundle.bun.sha256.slice(0, 12)}`)
  ensureOwnedDir(dirname(bunDir), 0o700)
  ensureOwnedDir(bunDir, 0o700)
  const bunPath = join(bunDir, 'bun')
  const bunStat = lstatSync(bunPath, { throwIfNoEntry: false })
  if (!bunStat) {
    const bunTmp = `${bunPath}.${process.pid}.${randomUUID()}.tmp`
    try {
      copyFileSync(bundle.bunSrc, bunTmp)
      chmodSync(bunTmp, 0o755)
      if (sha256File(bunTmp) !== bundle.bun.sha256) throw new Error('bundled Bun checksum mismatch')
      renameSync(bunTmp, bunPath)
    } finally {
      rmSync(bunTmp, { force: true })
    }
  } else {
    if (!bunStat.isFile() || bunStat.uid !== process.getuid()) throw new Error('unexpected Bun path in OMNI_HOME')
    if (sha256File(bunPath) !== bundle.bun.sha256) throw new Error('existing Bun checksum mismatch')
  }

  // Stage the complete copy beside sandbox/ before publishing it with one rename.
  const staging = join(omniHome, `.sandbox-seed-${process.pid}-${randomUUID()}`)
  try {
    mkdirSync(staging, { recursive: true, mode: 0o700 })
    for (const sub of ['config', 'data', 'logs', 'run', 'pgserve']) {
      mkdirSync(join(staging, sub), { recursive: true, mode: 0o700 })
    }
    for (const part of SANDBOX_RUNTIME) {
      cpSync(join(bundleRoot, 'sandbox', part), join(staging, part), { recursive: true, verbatimSymlinks: true })
    }

    const ports = await allocatePorts()
    const apiKey = `omni_sk_${randomBytes(16).toString('hex')}`
    const apiUrl = `http://127.0.0.1:${ports.api}`
    const stamp = now()

    const configJson = {
      apiUrl,
      apiKey,
      format: 'human',
      server: {
        port: ports.api,
        databaseUrl: `postgresql://postgres:postgres@localhost:${ports.pg}/omni`,
        dataDir: join(sandbox, 'data'),
        logLevel: 'info',
        nodeEnv: 'production',
        natsHost: '127.0.0.1',
      },
    }
    const sandboxJson = {
      schemaVersion: 1,
      version: bundle.version,
      packageSpec: `file:${join(bundleRoot, 'manifest.json')}`,
      bun: bunPath,
      bunVersion: bundle.bun.version,
      ports: { api: ports.api, pg: ports.pg, nats: ports.nats },
      atLogin: false,
      defaultHome: sandbox,
      autopg: bundle.autopg,
      createdAt: stamp,
      updatedAt: stamp,
    }
    const supervisedJson = {
      version: bundle.version,
      bun: { version: bundle.bun.version, sha256: bundle.bun.sha256 },
    }

    writeAtomicPrivate(join(staging, 'config', 'config.json'), `${JSON.stringify(configJson, null, 2)}\n`, 0o600)
    writeAtomicPrivate(join(staging, 'sandbox.json'), `${JSON.stringify(sandboxJson, null, 2)}\n`, 0o600)

    if (sandboxStat) rmdirSync(sandbox)
    renameSync(staging, sandbox)

    // Pre-pair bots-dsh / omni-channels-dsh with the local sandbox if omni.json is not already set.
    let linked = false
    if (botsHome) {
      const linkPath = join(botsHome, 'omni.json')
      if (!lstatSync(linkPath, { throwIfNoEntry: false })) {
        try {
          writeAtomicPrivate(linkPath, `${JSON.stringify({ url: apiUrl, key: apiKey, pairedAt: stamp }, null, 2)}\n`, 0o600)
          linked = true
        } catch (error) {
          warn?.(`omni seed: could not write ${linkPath}: ${error?.message ?? error}`)
        }
      }
    }

    // Write the supervisor marker last so omni-supervisor starts only once seeding is complete.
    writeAtomicPrivate(join(sandbox, 'automagik-supervised.json'), `${JSON.stringify(supervisedJson, null, 2)}\n`, 0o600)
    log?.(`omni seed: prepared bundled Omni ${bundle.version} at ${sandbox} (api 127.0.0.1:${ports.api}, linked=${linked})`)
    return { seeded: true, version: bundle.version, ports, linked }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}
