import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { chmod, copyFile, mkdir, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

export const GROK_FEED = 'https://x.ai/cli/unified'
const OS = { linux: 'linux', darwin: 'macos', win32: 'windows' }
const ARCH = { x64: 'x86_64', arm64: 'aarch64' }
const PLATFORMS = new Set(Object.values(OS).flatMap(os => Object.values(ARCH).map(arch => `${os}-${arch}`)))
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const MAX_COMPRESSED = 512 * 1024 * 1024
const MAX_DECODED = 1024 * 1024 * 1024
const SIGNER = 'C=US, ST=Texas, L=Bastrop, O=X Corp., CN=X Corp.'
const SIGNATURE_COMMAND = '$s = Get-AuthenticodeSignature -LiteralPath $env:AUTOMAGIK_SIGNED_PATH; '
  + '[pscustomobject]@{ Status = [string]$s.Status; Subject = [string]$s.SignerCertificate.Subject; '
  + 'TimeStamper = [bool]$s.TimeStamperCertificate } | ConvertTo-Json -Compress'

export function grokPlatform({ platform = process.platform, arch = process.arch,
  musl = platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime } = {}) {
  if (!Object.hasOwn(OS, platform) || !Object.hasOwn(ARCH, arch) || musl) {
    throw new Error(`Grok Build does not support ${platform}/${arch}`)
  }
  return `${OS[platform]}-${ARCH[arch]}`
}

function withTimeout(signal, ms) {
  const deadline = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}

async function getGrokObject(name, { fetch, signal }) {
  const response = await fetch(`${GROK_FEED}/${name}`, { redirect: 'error', signal })
  if (response.status !== 200 || response.redirected || !response.body) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Grok Build's release feed could not provide ${name}`)
  }
  return response.body
}

async function readSmall(body, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of body) {
    size += chunk.byteLength
    if (size > limit) throw new Error("Grok Build's release feed response was too large")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8').replace(/\n$/, '')
}

export async function fetchGrokManifest(key, { signal, fetch = globalThis.fetch } = {}) {
  if (!PLATFORMS.has(key)) throw new Error('Grok Build has no release for this platform')
  const windows = key.startsWith('windows-')
  const request = { fetch, signal: withTimeout(signal, 15_000) }
  const version = await readSmall(await getGrokObject(windows ? 'latest-windows' : 'latest', request), 64)
  if (!VERSION.test(version) || version.includes('\n')) throw new Error("Grok Build's release version was unreadable")
  const name = `agent-host-${version}-${key}${windows ? '.exe' : ''}`
  const line = await readSmall(await getGrokObject(`${name}.sha256`, request), 256)
  const fields = line.split(/ +/)
  if (fields.length !== 2 || !/^[a-f0-9]{64}$/.test(fields[0]) || fields[1] !== name) {
    throw new Error("Grok Build's published checksum was unreadable")
  }
  return { version, sha256: fields[0], url: `${GROK_FEED}/${name}.gz` }
}

function limitBytes(limit, description, hash) {
  let size = 0
  return new Transform({
    transform(chunk, _encoding, done) {
      size += chunk.byteLength
      if (size > limit) return done(new Error(`Grok Build's ${description} download was too large`))
      hash?.update(chunk)
      done(null, chunk)
    },
  })
}

function systemEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR)$/i.test(key)))
}

function runFile(run, command, args, options) {
  return new Promise((resolve, reject) => {
    run(command, args, { windowsHide: true, maxBuffer: 16_384, encoding: 'utf8', ...options },
      (error, stdout) => error ? reject(error) : resolve(stdout))
  })
}

async function checkSignature(path, { run, signal }) {
  try {
    const text = await runFile(run, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SIGNATURE_COMMAND], {
      signal, timeout: 15_000, env: { ...systemEnvironment(process.env), AUTOMAGIK_SIGNED_PATH: path },
    })
    const result = JSON.parse(text)
    if (result.Status === 'Valid' && result.Subject === SIGNER && result.TimeStamper === true) return
  } catch {}
  throw new Error("Grok Build's Windows signature did not check out")
}

export async function installGrok(dir, spec, manifest, { signal, platform = process.platform,
  fetch = globalThis.fetch, run = execFile, maxCompressed = MAX_COMPRESSED, maxDecoded = MAX_DECODED } = {}) {
  const windows = platform === 'win32'
  const suffix = windows ? '.exe' : ''
  const bin = join(dir, 'bin')
  const name = `agent-host${suffix}`
  const path = join(bin, name)
  const launcher = join(bin, `${spec.cli}${suffix}`)
  const limited = withTimeout(signal, 15 * 60 * 1000)
  const hash = createHash('sha256')
  await mkdir(bin, { mode: 0o700 })
  try {
    const body = await getGrokObject(manifest.url.slice(GROK_FEED.length + 1), { fetch, signal: limited })
    await pipeline(Readable.fromWeb(body), limitBytes(maxCompressed, 'compressed'), createGunzip(),
      limitBytes(maxDecoded, 'decoded', hash), createWriteStream(path, { flags: 'wx', mode: 0o600 }),
      { signal: limited })
    if (hash.digest('hex') !== manifest.sha256) {
      throw new Error('Grok Build did not match its published checksum')
    }
    if (windows) await checkSignature(path, { run, signal: limited })
    limited.throwIfAborted()
    await chmod(path, 0o755)
    if (windows) await copyFile(path, launcher)
    else await symlink(name, launcher)
  } catch (error) {
    await rm(bin, { recursive: true, force: true })
    throw error
  }
}

export async function checkGrokVersion(bin, version, { scratch, signal, run = execFile, env = process.env } = {}) {
  const own = {
    ...systemEnvironment(env),
    HOME: scratch, USERPROFILE: scratch, GROK_HOME: join(scratch, '.grok'),
    GROK_DISABLE_AUTOUPDATER: '1',
  }
  try {
    const output = await runFile(run, bin, ['--no-auto-update', '--version'], {
      signal, timeout: 8000, cwd: scratch, env: own,
    })
    if (output.split(/\r?\n/, 1)[0].trim().split(/\s+/)[1] === version) return version
  } catch {}
  throw new Error('Grok Build did not pass its version check after installation')
}
