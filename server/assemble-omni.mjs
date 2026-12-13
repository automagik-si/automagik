#!/usr/bin/env node
// Assemble the read-only Omni runtime (/opt/omni) in the omni-runtime Docker stage:
//
//   out/bun/bun          pinned Bun 1.4.4 binary verified against its exact sha256
//   out/sandbox/bin/     nats-server
//   out/sandbox/autopg/  embedded PostgreSQL launcher
//   out/sandbox/pgserve/bin/  pinned PostgreSQL binaries and libraries
//   out/sandbox/runtime/ @automagik/omni and its runtime dependencies (pruned, no vendor CLIs)
//   out/manifest.json    pinned Omni version, commit, autopg version, and Bun digest
//
// No workspace state, config, API key, database, or archive is placed in `out`. On first boot,
// server/omni-seed.mjs copies these files into /data/.omni and generates fresh per-workspace
// ports and credentials when embedded Omni autostart/preload is enabled.
import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, readlinkSync, unlinkSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { pruneNodeModules } from '../apps/desktop/scripts/prune-runtime.mjs'
import { pruneExtras } from './assemble.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')

export const OMNI_LANE_URL = 'https://github.com/automagik-si/omni/releases/download/omni-lane/channels.json'
export const BUN_VERSION = '1.4.4'
export const BUN_LINUX_X64 = Object.freeze({
  version: BUN_VERSION,
  url: `https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip`,
  zipSha256: 'bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c',
  sha256: '10702245766b225e70bbf6235fd6b47214fd94b4760d00ffaed8ab0df57ac235',
})

const MAX_LANE_BYTES = 2 * 1024 * 1024
const MAX_SIG_BYTES = 4 * 1024
const MAX_PACKAGE_BYTES = 256 * 1024 * 1024
const MAX_BUN_ZIP_BYTES = 256 * 1024 * 1024
const ARCHIVE_FILE = /\.(?:tgz|tar|tar\.gz|gz|xz|bz2|zip|7z|rar)$/i
const SHA256 = /^[0-9a-f]{64}$/
const COMMIT = /^[0-9a-f]{40}$/
const VERSION = /^\d+\.\d{6}\.\d+(?:-[0-9A-Za-z.]+)?$/

const say = (message) => console.log(`[assemble-omni] ${message}`)
const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex')

function argsOf(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i]
    if (!['--out', '--lane-url'].includes(name)) throw new Error(`unexpected argument: ${name}`)
    const value = argv[i + 1]
    if (value === undefined) throw new Error(`${name} needs a value`)
    args[name.slice(2)] = value
    i += 1
  }
  return args
}

function allowedHttpsUrl(value) {
  let url
  try { url = new URL(String(value ?? '').trim()) } catch { return null }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null
  return url.href
}

async function downloadBytes(fetchImpl, url, maxBytes, attempts = 3) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(180_000) })
      if (!response.ok) {
        const retryable = response.status >= 500
        throw Object.assign(new Error(`${url}: HTTP ${response.status}`), { retryable })
      }
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.byteLength > maxBytes) {
        throw Object.assign(new Error(`${url}: exceeds ${maxBytes} bytes`), { retryable: false })
      }
      return bytes
    } catch (error) {
      if (error?.retryable === false) throw error
      lastError = error
      if (attempt < attempts) await new Promise((done) => setTimeout(done, 500 * attempt))
    }
  }
  throw lastError
}

/** Verify Omni's signed channels manifest before parsing JSON. */
export function verifyChannelsLane(bytes, signature, keys) {
  const data = Buffer.from(bytes)
  const sig = Buffer.from(String(signature).trim(), 'base64')
  const signer = (Array.isArray(keys) ? keys : []).find((entry) => {
    try { return verify(null, data, createPublicKey(entry.publicKey), sig) } catch { return false }
  })
  if (!signer) throw new Error('omni channels.json signature does not match any pinned key')
  const lane = JSON.parse(data.toString('utf8'))
  if (!lane || typeof lane !== 'object' || Array.isArray(lane)
      || lane.schemaVersion !== 1 || lane.publisher !== 'omni' || lane.kind !== 'omni-channels'
      || lane.keyId !== signer.keyId || !Array.isArray(lane.releases)) {
    throw new Error('omni channels.json is malformed')
  }
  return lane
}

/** Extract a single named file from a standard ZIP buffer (supports stored and deflate). */
export function extractZipFile(zipBuffer, wantedSuffix) {
  let eocd = -1
  const minOffset = Math.max(0, zipBuffer.length - 65557)
  for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd === -1) throw new Error('invalid ZIP: missing end of central directory')
  const cdOffset = zipBuffer.readUInt32LE(eocd + 16)
  const cdCount = zipBuffer.readUInt16LE(eocd + 10)
  let pos = cdOffset
  for (let i = 0; i < cdCount; i += 1) {
    if (zipBuffer.readUInt32LE(pos) !== 0x02014b50) throw new Error('invalid ZIP central directory entry')
    const method = zipBuffer.readUInt16LE(pos + 10)
    const compSize = zipBuffer.readUInt32LE(pos + 20)
    const nameLen = zipBuffer.readUInt16LE(pos + 28)
    const extraLen = zipBuffer.readUInt16LE(pos + 30)
    const commentLen = zipBuffer.readUInt16LE(pos + 32)
    const localOffset = zipBuffer.readUInt32LE(pos + 42)
    const name = zipBuffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen
    if (!name.endsWith(wantedSuffix)) continue
    if (zipBuffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('invalid ZIP local header')
    const localNameLen = zipBuffer.readUInt16LE(localOffset + 26)
    const localExtraLen = zipBuffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const compressed = zipBuffer.subarray(dataStart, dataStart + compSize)
    if (method === 0) return Buffer.from(compressed)
    if (method === 8) return inflateRawSync(compressed)
    throw new Error(`unsupported ZIP compression method ${method}`)
  }
  throw new Error(`ZIP archive does not contain ${wantedSuffix}`)
}

async function resolveVerifiedBun(targetPath, fetchImpl) {
  for (const candidate of ['/usr/local/bin/bun', process.execPath]) {
    if (!candidate || !existsSync(candidate)) continue
    const bytes = readFileSync(candidate)
    if (sha256Of(bytes) === BUN_LINUX_X64.sha256) {
      copyFileSync(candidate, targetPath)
      chmodSync(targetPath, 0o755)
      say(`using verified local Bun ${BUN_VERSION} (${BUN_LINUX_X64.sha256.slice(0, 12)})`)
      return targetPath
    }
  }
  say(`downloading pinned Bun ${BUN_VERSION} linux-x64 release`)
  const zip = await downloadBytes(fetchImpl, BUN_LINUX_X64.url, MAX_BUN_ZIP_BYTES)
  if (sha256Of(zip) !== BUN_LINUX_X64.zipSha256) {
    throw new Error('bun-linux-x64.zip sha256 mismatch')
  }
  const bunBytes = extractZipFile(zip, '/bun')
  if (sha256Of(bunBytes) !== BUN_LINUX_X64.sha256) {
    throw new Error('extracted bun binary sha256 mismatch')
  }
  writeFileSync(targetPath, bunBytes, { mode: 0o755 })
  chmodSync(targetPath, 0o755)
  say(`verified downloaded Bun ${BUN_VERSION} (${BUN_LINUX_X64.sha256.slice(0, 12)})`)
  return targetPath
}

export function stripForbiddenFiles(root) {
  const links = []
  const bundle = realpathSync(root)
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) {
        if (isAbsolute(readlinkSync(full))) throw new Error(`absolute symlink forbidden in Omni bundle: ${full}`)
        links.push(full)
        continue
      }
      if (stat.isDirectory()) {
        visit(full)
      } else if (stat.isFile() && (entry.name.endsWith('.d.ts') || ARCHIVE_FILE.test(entry.name))) {
        rmSync(full, { force: true })
      }
    }
  }
  visit(bundle)
  // Check links after all pruning so link chains and forward references resolve correctly.
  for (const link of links) {
    let target
    try {
      target = realpathSync.native(link)
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error
      unlinkSync(link)
      continue
    }
    if (target !== bundle && !target.startsWith(`${bundle}${sep}`)) {
      throw new Error(`external symlink forbidden in Omni bundle: ${link}`)
    }
  }
}

export function normalizeBundlePermissions(path) {
  const stat = lstatSync(path)
  if (stat.isDirectory()) {
    chmodSync(path, 0o755)
    for (const name of readdirSync(path)) normalizeBundlePermissions(join(path, name))
  } else if (stat.isFile()) {
    chmodSync(path, (stat.mode & 0o111) ? 0o755 : 0o644)
  }
}

export function sandboxAutopgVersion(sandboxMeta) {
  const version = sandboxMeta?.autopg
  if (typeof version !== 'string' || !version.trim()) {
    throw new Error('Omni sandbox metadata lacks an autopg version')
  }
  return version
}

export function assembleSandboxRuntime(buildSandbox, sandbox) {
  const pgserveBin = join('pgserve', 'bin')
  if (!lstatSync(join(buildSandbox, pgserveBin), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('Omni sandbox install is missing pgserve/bin')
  }
  for (const part of ['bin', 'autopg', 'runtime', pgserveBin]) {
    cpSync(join(buildSandbox, part), join(sandbox, part), { recursive: true, verbatimSymlinks: true })
  }

  const runtimeModules = join(sandbox, 'runtime', 'node_modules')
  // Vendor CLIs and nested archives never ship in the server image.
  rmSync(join(runtimeModules, '@anthropic-ai'), { recursive: true, force: true })
  rmSync(join(runtimeModules, '@automagik', 'omni', 'dist', 'market'), { recursive: true, force: true })
  const pruned = pruneNodeModules(runtimeModules)
  const extras = pruneExtras(runtimeModules)
  stripForbiddenFiles(sandbox)

  const cache = join(sandbox, pgserveBin)
  const cacheKeys = readdirSync(cache, { withFileTypes: true })
  const ready = cacheKeys.some(key => key.isDirectory() && ['.version', 'bin/initdb', 'bin/postgres'].every(file =>
    statSync(join(cache, key.name, file), { throwIfNoEntry: false })?.isFile()))
  if (!ready) throw new Error('Omni bundle pgserve/bin is missing a PostgreSQL cache with .version, bin/initdb and bin/postgres')
  say(`pruned Omni runtime: ${pruned.files} package files, ${extras.files} test/example files`)
}

export async function assembleOmni({
  out,
  laneUrl = OMNI_LANE_URL,
  welcomePkgPath = join(REPO, 'apps', 'welcome-dsh', 'package.json'),
  keysPath = join(REPO, 'apps', 'welcome-dsh', 'src', 'host', 'publisher-keys.json'),
  fetch: fetchImpl = globalThis.fetch,
}) {
  const pin = JSON.parse(readFileSync(welcomePkgPath, 'utf8'))?.automagik?.omni
  if (!pin || !VERSION.test(pin.version) || !COMMIT.test(pin.commit)) {
    throw new Error('apps/welcome-dsh/package.json lacks a valid automagik.omni pin')
  }
  const keys = JSON.parse(readFileSync(keysPath, 'utf8'))?.omni
  if (!Array.isArray(keys) || keys.length === 0) throw new Error('publisher-keys.json lacks omni keys')

  say(`verifying Omni ${pin.version} (${pin.commit.slice(0, 8)}) from signed omni-lane`)
  const laneBytes = await downloadBytes(fetchImpl, laneUrl, MAX_LANE_BYTES)
  const sigBytes = await downloadBytes(fetchImpl, `${laneUrl}.sig`, MAX_SIG_BYTES)
  const lane = verifyChannelsLane(laneBytes, sigBytes.toString('utf8'), keys)
  const release = lane.releases.find((entry) => entry?.version === pin.version)
  if (!release) throw new Error(`omni-lane does not list pinned Omni ${pin.version}`)
  if (release.commit !== pin.commit) {
    throw new Error(`omni-lane commit ${release.commit} does not match pinned ${pin.commit}`)
  }
  const pkg = release.package
  const pkgUrl = allowedHttpsUrl(pkg?.url)
  if (!pkgUrl || pkg?.name !== `automagik-omni-${pin.version}.tgz` || !SHA256.test(pkg?.sha256 ?? '')
      || !Number.isSafeInteger(pkg?.size) || pkg.size <= 0 || pkg.size > MAX_PACKAGE_BYTES) {
    throw new Error(`omni-lane package metadata for ${pin.version} is invalid`)
  }
  const pkgBytes = await downloadBytes(fetchImpl, pkgUrl, MAX_PACKAGE_BYTES)
  if (pkgBytes.byteLength !== pkg.size) {
    throw new Error(`${pkg.name}: ${pkgBytes.byteLength} bytes, expected ${pkg.size}`)
  }
  if (sha256Of(pkgBytes) !== pkg.sha256) {
    throw new Error(`${pkg.name}: sha256 mismatch against signed omni-lane`)
  }
  say(`verified ${pkg.name} (${pkgBytes.byteLength} bytes, sha256=${pkg.sha256.slice(0, 12)})`)

  const work = mkdtempSync(join(tmpdir(), 'automagik-omni-build-'))
  try {
    const bunBin = await resolveVerifiedBun(join(work, 'bun'), fetchImpl)
    const tarball = join(work, pkg.name)
    writeFileSync(tarball, pkgBytes, { mode: 0o644 })
    const extracted = join(work, 'cli')
    mkdirSync(extracted, { recursive: true })
    execFileSync('tar', ['-xzf', tarball, '-C', extracted], { stdio: 'inherit' })
    const cli = join(extracted, 'package', 'bin', 'omni')
    const buildHome = join(work, 'omni-home')
    const buildSandbox = join(buildHome, 'sandbox')
    mkdirSync(buildHome, { recursive: true })

    say(`installing Omni ${pin.version} sandbox into temporary build home`)
    const installEnv = {
      ...process.env,
      HOME: work,
      OMNI_HOME: buildHome,
      DO_NOT_TRACK: '1',
      npm_config_fund: 'false',
      npm_config_audit: 'false',
      npm_config_update_notifier: 'false',
    }
    execFileSync(bunBin, [cli, 'install', '--sandbox', '--home', buildSandbox, '--package', `file:${tarball}`, '--no-start', '--json'], {
      cwd: work,
      env: installEnv,
      stdio: 'inherit',
    })

    const sandboxMeta = JSON.parse(readFileSync(join(buildSandbox, 'sandbox.json'), 'utf8'))
    const autopgVersion = sandboxAutopgVersion(sandboxMeta)

    rmSync(out, { recursive: true, force: true })
    mkdirSync(join(out, 'bun'), { recursive: true })
    mkdirSync(join(out, 'sandbox'), { recursive: true })
    copyFileSync(bunBin, join(out, 'bun', 'bun'))
    chmodSync(join(out, 'bun', 'bun'), 0o755)
    assembleSandboxRuntime(buildSandbox, join(out, 'sandbox'))

    const manifest = {
      schemaVersion: 1,
      version: pin.version,
      commit: pin.commit,
      autopg: autopgVersion,
      bun: { version: BUN_LINUX_X64.version, sha256: BUN_LINUX_X64.sha256 },
    }
    writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 })
    normalizeBundlePermissions(out)
    say(`ready: Omni ${manifest.version}, autopg ${manifest.autopg}, Bun ${manifest.bun.version}`)
    return manifest
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = argsOf(process.argv.slice(2))
    if (!args.out) throw new Error('usage: bun assemble-omni.mjs --out /opt/omni [--lane-url <url>]')
    await assembleOmni({ out: resolve(args.out), ...(args['lane-url'] ? { laneUrl: args['lane-url'] } : {}) })
  } catch (error) {
    console.error(`assemble-omni: ${error?.stack ?? error}`)
    process.exit(1)
  }
}
