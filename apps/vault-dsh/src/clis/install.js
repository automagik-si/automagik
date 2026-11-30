import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { inflateRawSync } from 'node:zlib'
import { runSensitive } from '../bw/run.js'
import { supportedVersion as supportsBw } from '../bw/classify.js'
import { supportedVersion as supportsBws } from '../bws/classify.js'
import { cliTarget, launchCli, managedPath } from './managed.js'

const runFile = promisify(execFile)
const maximumArchive = 96 * 1024 * 1024
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const versionNumber = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/
const installs = new Map()
const refused = code => ({ ok: false, code })
const fail = code => { throw Object.assign(new Error(code), { installCode: code }) }
const lockFile = new URL('./bw-lock.json', import.meta.url)
const redirectCodes = new Set([301, 302, 303, 307, 308])

async function request(url, fetchAsset, signal) {
  let target = new URL(url)
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (target.protocol !== 'https:' || target.username || target.password) fail('network')
    const response = await fetchAsset(target.href, { signal, credentials: 'omit', redirect: 'manual' })
    if (!redirectCodes.has(response.status)) return response
    const next = response.headers.get('location')
    await response.body?.cancel()
    if (next === null) fail('network')
    target = new URL(next, target)
  }
  fail('network')
}

async function download(url, fetchAsset, signal) {
  try {
    const response = await request(url, fetchAsset, signal)
    if (!response.ok || response.url && new URL(response.url).protocol !== 'https:' || response.body === null
      || Number(response.headers.get('content-length')) > maximumArchive) fail('network')
    const chunks = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.byteLength
      if (size > maximumArchive) fail('network')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, size)
  } catch { fail('network') }
}

function digest(bytes, algorithm, encoding, expected) {
  if (createHash(algorithm).update(bytes).digest(encoding) !== expected) fail('checksum')
}

// The verified release ZIP is read as bytes. No archive member name is used as a write path.
function bwsExecutable(zip, bin) {
  let end = zip.length - 22
  while (end >= Math.max(0, zip.length - 65557)) {
    if (zip.readUInt32LE(end) === 0x06054b50 && end + 22 + zip.readUInt16LE(end + 20) === zip.length) break
    end--
  }
  if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50) fail('checksum')
  let entry = zip.readUInt32LE(end + 16)
  for (let index = 0; index < zip.readUInt16LE(end + 10); index++) {
    if (entry + 46 > end || zip.readUInt32LE(entry) !== 0x02014b50) fail('checksum')
    const nameLength = zip.readUInt16LE(entry + 28)
    const name = zip.toString('utf8', entry + 46, entry + 46 + nameLength)
    if (name === bin) {
      const offset = zip.readUInt32LE(entry + 42)
      const compressed = zip.readUInt32LE(entry + 20)
      const size = zip.readUInt32LE(entry + 24)
      if (size === 0 || size > maximumArchive || offset + 30 > entry || zip.readUInt32LE(offset) !== 0x04034b50) fail('checksum')
      const begin = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28)
      if (begin + compressed > entry) fail('checksum')
      const member = zip.subarray(begin, begin + compressed)
      const method = zip.readUInt16LE(entry + 10)
      const bytes = method === 0 ? member : method === 8 ? inflateRawSync(member, { maxOutputLength: size }) : undefined
      if (bytes?.length !== size) fail('checksum')
      return bytes
    }
    entry += 46 + nameLength + zip.readUInt16LE(entry + 30) + zip.readUInt16LE(entry + 32)
  }
  fail('checksum')
}

function packagePath(slot) {
  const names = slot.match(/@[^/]+\/[^/]+|[^/]+/g)
  if (!names?.every(name => packageName.test(name)) || names.join('/') !== slot) fail('checksum')
  return names.join('/node_modules/')
}

async function unpackPackage(slot, [spec, integrity], index, { stage, fetchAsset, signal, platform, runPackageTool = runFile }) {
  const split = spec.lastIndexOf('@')
  const name = spec.slice(0, split)
  const version = spec.slice(split + 1)
  if (!packageName.test(name) || !versionNumber.test(version) || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) fail('checksum')
  const url = 'https://registry.npmjs.org/' + name + '/-/' + basename(name) + '-' + version + '.tgz'
  const bytes = await download(url, fetchAsset, signal)
  digest(bytes, 'sha512', 'base64', integrity.slice(7))
  const tar = platform === 'win32' ? join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe') : '/usr/bin/tar'
  const archive = join(stage, '.package-' + index)
  const target = join(stage, 'node_modules', packagePath(slot))
  await writeFile(archive, bytes, { flag: 'wx', mode: 0o600 })
  try {
    const options = { signal, windowsHide: true, timeout: 30000, maxBuffer: 12 * 1024 * 1024 }
    const { stdout } = await runPackageTool(tar, ['-tzf', archive], options)
    const paths = stdout.replace(/\r?\n$/, '').split(/\r?\n/)
    const [root] = paths[0].split('/', 1)
    if (!stdout.trim() || !root || root === '.' || root === '..') fail('checksum')
    const rootEntries = new Set()
    for (const [position, path] of paths.entries()) {
      const [memberRoot, ...components] = path.split('/')
      if (memberRoot !== root || path.includes('\\') || path.includes(':') || components.includes('..')) fail('checksum')
      // A trailing slash or dot component does not put the entry beneath the root.
      if (components.every(component => component === '' || component === '.')) rootEntries.add(position)
    }
    const listing = await runPackageTool(tar, ['-tvzf', archive], options)
    const types = listing.stdout.replace(/\r?\n$/, '').split(/\r?\n/)
    if (types.length !== paths.length || types.some((line, position) =>
      rootEntries.has(position) ? !line.startsWith('d') : !/^[-d]/.test(line))) fail('checksum')
    await mkdir(target, { recursive: true, mode: 0o700 })
    await runPackageTool(tar, ['-xzf', archive, '-C', target, '--strip-components', '1', '--no-same-owner', '--no-same-permissions'], options)
    const manifest = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'))
    if (manifest.name !== name || manifest.version !== version) fail('checksum')
  } finally {
    await unlink(archive)
  }
}

async function installBw(target, options) {
  const lock = options.bwLock ?? JSON.parse(await readFile(lockFile, 'utf8'))
  if (lock.version !== target.version || lock.packages['@bitwarden/cli']?.[0] !== '@bitwarden/cli@' + target.version) fail('checksum')
  // Each depth finishes before any nested node_modules directory is populated.
  const depths = Map.groupBy(Object.entries(lock.packages), ([slot]) => packagePath(slot).split('/node_modules/').length)
  let index = 0
  for (const [, group] of [...depths.entries()].sort(([left], [right]) => left - right)) {
    for (let start = 0; start < group.length; start += 6) {
      const steps = await Promise.allSettled(group.slice(start, start + 6)
        .map(([slot, pin]) => unpackPackage(slot, pin, index++, options)))
      const failed = steps.find(result => result.status === 'rejected')
      if (failed !== undefined) throw failed.reason
    }
  }
}

async function checkVersion(id, target, stage, signal, run) {
  const launch = launchCli(id, target, stage)
  if (id !== 'bw') {
    const result = await run(launch, ['--version'], { signal, cwd: stage })
    return supportsBws(result) === target.version
  }

  // The first bw invocation creates data.json even for --version.
  const appDataDir = await mkdtemp(join(dirname(stage), '.version-'))
  try {
    const result = await run(launch, ['--version'], { signal, cwd: stage, appDataDir })
    const notice = `Could not find data file, "${join(appDataDir, 'data.json')}"; creating it instead.\n`
    return result.code === 0 && (result.stderr === '' || result.stderr === notice)
      && result.stdout.trim() === target.version && supportsBw(target.version)
  } finally {
    await rm(appDataDir, { recursive: true, force: true })
  }
}

export function versionParent(launch, appDataDir, env = process.env) {
  return { ...env, ...(launch.node ? {
    ELECTRON_RUN_AS_NODE: '1', BITWARDENCLI_APPDATA_DIR: appDataDir, NODE_NO_WARNINGS: '1',
  } : {}) }
}

function runVersion(launch, args, { signal, cwd, appDataDir }) {
  const parent = versionParent(launch, appDataDir)
  return runSensitive(args, { timeout: 15000, sensitive: false, signal }, () => launch, { parent, cwd })
}

async function claim(path, signal) {
  const dir = await mkdtemp(join(dirname(path), '.claim-'))
  const file = join(dir, 'owner')
  try {
    await writeFile(file, String(process.pid), { mode: 0o600, flag: 'wx' })
    for (;;) {
      try {
        await link(file, path)
        const owner = await lstat(file)
        return async () => {
          const current = await lstat(path)
          if (owner.dev === current.dev && owner.ino === current.ino) await unlink(path)
        }
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        const before = await lstat(path).catch(() => undefined)
        if (!before?.isFile()) { await delay(100, undefined, { signal }); continue }
        const pid = Number(await readFile(path, 'utf8').catch(() => ''))
        if (Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, 0) }
          catch (failure) {
            const after = await lstat(path).catch(() => undefined)
            if (failure.code === 'ESRCH' && before.dev === after?.dev && before.ino === after?.ino) await unlink(path)
          }
        }
        await delay(100, undefined, { signal })
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
}

async function install(id, target, options) {
  const { fetch: fetchAsset = globalThis.fetch, unpack = bwsExecutable, run = runVersion, platform = process.platform } = options
  const signal = AbortSignal.any([AbortSignal.timeout(180000), ...(options.signal ? [options.signal] : [])])
  const folder = dirname(target.dir)
  let release
  let stage
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 })
    release = await claim(join(folder, '.install.lock'), signal)
    signal.throwIfAborted()
    const previous = managedPath(id, options)
    if (previous !== undefined) return { ok: true, launch: previous }
    stage = await mkdtemp(join(folder, '.install-'))
    if (id === 'bw') await installBw(target, { stage, fetchAsset, signal, platform, bwLock: options.bwLock, runPackageTool: options.runPackageTool })
    else {
      const bytes = await download(target.asset.url, fetchAsset, signal)
      digest(bytes, 'sha256', 'hex', target.asset.sha256)
      const executable = await unpack(bytes, target.bin)
      await writeFile(join(stage, target.bin), executable, { mode: 0o700, flag: 'wx' })
    }
    if (!await checkVersion(id, target, stage, signal, run)) fail('version')
    signal.throwIfAborted()
    await writeFile(join(stage, '.installed'), target.version, { mode: 0o600, flag: 'wx' })
    await rename(stage, target.dir)
    stage = undefined
    return { ok: true, launch: launchCli(id, target) }
  } catch (error) {
    return refused(signal.aborted ? 'cancelled' : error.installCode ?? 'disk')
  } finally {
    if (stage !== undefined) await rm(stage, { recursive: true, force: true }).catch(() => {})
    if (release !== undefined) await release().catch(() => {})
  }
}

export async function ensureCli(id, options = {}) {
  const target = cliTarget(id, options)
  if (target === undefined) return refused('platform')
  // A replacement fiber waits for the old invocation to unwind, then retries under its own signal.
  const pending = installs.get(target.dir)
  if (pending !== undefined) {
    const result = await pending
    if (result.code !== 'cancelled' || options.signal?.aborted) return result
    return ensureCli(id, options)
  }
  const operation = install(id, target, options).finally(() => installs.delete(target.dir))
  installs.set(target.dir, operation)
  return operation
}
