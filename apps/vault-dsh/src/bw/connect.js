import { randomUUID } from 'node:crypto'
import { constants, statSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, statfs, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { vaultHome } from '../clis/managed.js'
import { envelope } from './classify.js'
import { guid } from './fields.js'
import { runBw } from './run.js'

const loginMethods = new Set([0, 1, 3])
const address = /^[^\s@\0]+@[^\s@\0]+$/
const noSession = code => ({ ok: false, code })

export function sessionKey(result) {
  if (result.failure !== undefined || result.code !== 0 || result.stderr !== '') return undefined
  const key = result.stdout.replace(/\r?\n$/, '')
  if (!/^(?:[A-Za-z0-9+/]{43}=|[A-Za-z0-9+/]{86}==)$/.test(key)) return undefined
  if (Buffer.from(key, 'base64').toString('base64') === key) return key
}

export function withoutDataFileNotice(result, folder) {
  // @bitwarden/cli 2026.10.1 build/bw.js:94632
  const notice = 'Could not find data file, "' + join(folder, 'data.json') + '"; creating it instead.\n'
  return typeof result?.stderr === 'string' && result.stderr.startsWith(notice)
    ? { ...result, stderr: result.stderr.slice(notice.length) } : result
}

// @bitwarden/cli 2026.10.1 build/bw.js:39057, :39082, :39102
const twoStepPrompt = /^(?:Code is required\.|Login failed\. No provider selected\.)\s*$/
function loginFailure(result, withCode) {
  if (result.failure === 'refused') return 'refused'
  if (result.failure === 'cancelled') return 'locked'
  if (!withCode && result.code === 1 && twoStepPrompt.test(result.stderr ?? '')) return 'code'
  return 'login'
}

export async function loginBitwarden({ email, password, code, method, signal } = {}, run = runBw) {
  if (typeof email !== 'string' || email.length > 254 || email.startsWith('-') || !address.test(email)
    || typeof password !== 'string' || password.length === 0 || password.length > 4096 || password.includes('\0')) return noSession('refused')
  const codeFormat = method === 3 ? /^[cbdefghijklnrtuv]{44}$/i : /^\d{6,8}$/
  if (code !== undefined && (typeof code !== 'string' || !codeFormat.test(code) || !loginMethods.has(method))) return noSession('code')
  const args = ['login', email, '--passwordenv', 'BW_PASSWORD']
  if (code !== undefined) args.push('--method', String(method), '--code', code)
  args.push('--raw')
  const withCode = code !== undefined
  try {
    const result = await run([...args], { password, signal, response: false, sensitive: true, timeout: 30000 })
    const session = sessionKey(result)
    return session === undefined ? noSession(loginFailure(result, withCode)) : { ok: true, session }
  } finally {
    password = undefined
    if (code !== undefined) args[args.indexOf('--code') + 1] = ''
    code = undefined
  }
}

const maximumState = 32 * 1024 * 1024
const temporaryName = /^automagik-bw-[a-zA-Z0-9]{6}$/
const markerName = '.automagik-owner'
const tmpfs = 0x01021994
const activeScratch = new Set()
const sweeps = new Map()

function privateOwner(stat, directory) {
  return (directory ? stat?.isDirectory() : stat?.isFile() && stat.nlink === 1)
    && (process.getuid === undefined || stat.uid === process.getuid())
    && (process.platform === 'win32' || (stat.mode & 0o777) === (directory ? 0o700 : 0o600))
}

async function stat(path) {
  try { return await lstat(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

async function runtimeRoot(env, systemTemp) {
  if (process.platform === 'linux' && isAbsolute(env.XDG_RUNTIME_DIR ?? '')) {
    const parent = env.XDG_RUNTIME_DIR
    if (privateOwner(await stat(parent), true) && await realpath(parent) === parent
      && (await statfs(parent)).type === tmpfs) return parent
  }
  return realpath(systemTemp)
}

function alive(pid) {
  try { process.kill(pid, 0); return true }
  catch (error) { return error.code !== 'ESRCH' }
}

async function clearOwned(folder, proof) {
  const info = await stat(folder)
  if (info === undefined) return
  if (!privateOwner(info, true) || await realpath(folder) !== folder
    || !privateOwner(await stat(join(folder, markerName)), false)
    || await readFile(join(folder, markerName), 'utf8') !== proof) throw new Error('disk')
  await rm(folder, { recursive: true })
}

export function sweepBitwardenScratch({ home = vaultHome() } = {}) {
  if (sweeps.has(home)) return sweeps.get(home)
  const job = sweepScratch(home).finally(() => sweeps.delete(home))
  sweeps.set(home, job)
  return job
}

async function sweepScratch(home) {
  const index = join(home, 'bw-scratch')
  const info = await stat(index)
  if (info === undefined) return
  if (!privateOwner(info, true)) throw new Error('disk')
  for (const name of await readdir(index)) {
    if (!/^[0-9a-f-]{36}$/.test(name)) continue
    const entry = join(index, name)
    if (!privateOwner(await stat(entry), false)) continue
    let record
    try { record = JSON.parse(await readFile(entry, 'utf8')) } catch { continue }
    if (!Number.isSafeInteger(record?.pid) || record.pid < 1 || typeof record.folder !== 'string'
      || !isAbsolute(record.folder) || !temporaryName.test(basename(record.folder))
      || (record.pid === process.pid ? activeScratch.has(name) : alive(record.pid))) continue
    await clearOwned(record.folder, name)
    await unlink(entry)
  }
}

async function stageState(data, sequence, work, { home = vaultHome(), env = process.env, systemTemp = tmpdir() }) {
  const index = join(home, 'bw-scratch')
  await mkdir(index, { recursive: true, mode: 0o700 })
  if (!privateOwner(await stat(index), true)) throw new Error('disk')
  const folder = await mkdtemp(join(await runtimeRoot(env, systemTemp), 'automagik-bw-'))
  const owner = randomUUID()
  activeScratch.add(owner)
  const entry = join(index, owner)
  let indexed = false
  try {
    await writeFile(join(folder, markerName), owner, { mode: 0o600, flag: 'wx' })
    const marker = await open(entry, 'wx', 0o600)
    try {
      await marker.writeFile(JSON.stringify({ folder, pid: process.pid, sequence }))
      await marker.sync()
      indexed = true
    } finally { await marker.close() }
    if (process.platform !== 'win32') {
      const directory = await open(index, 'r')
      try { await directory.sync() } finally { await directory.close() }
    }
    if (data !== undefined) await writeFile(join(folder, 'data.json'), data, { mode: 0o600, flag: 'wx' })
    return await work(folder)
  } finally {
    try {
      if (indexed) {
        await clearOwned(folder, owner)
        await unlink(entry)
      } else {
        // Before the durable record there is no plaintext state in this directory.
        await rm(folder, { recursive: true, force: true })
        await unlink(entry).catch(() => {})
      }
    } finally { activeScratch.delete(owner) }
  }
}

async function readState(folder) {
  const file = join(folder, 'data.json')
  const entry = await stat(file)
  if (entry === undefined) return undefined
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > maximumState
    || process.getuid !== undefined && entry.uid !== process.getuid()) throw new Error('disk')
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = await handle.stat()
    if (opened.ino !== entry.ino || opened.dev !== entry.dev || opened.size !== entry.size) throw new Error('disk')
    const bytes = await handle.readFile()
    if (bytes.length !== entry.size) throw new Error('disk')
    return bytes
  } finally { await handle.close() }
}

const defaultServer = 'https://vault.bitwarden.com'
export function bitwardenAccount(result) {
  const state = envelope(result)?.data?.template
  if (typeof state?.userId !== 'string' || !guid(state.userId) || !['locked', 'unlocked'].includes(state.status)) return undefined
  try {
    const origin = new URL(state.serverUrl === null ? defaultServer : state.serverUrl)
    if (origin.protocol !== 'https:' || origin.username || origin.password) return undefined
    return { identity: 'bw:' + origin.origin + '#' + state.userId.toLowerCase(),
      ...(typeof state.userEmail === 'string' && state.userEmail.length <= 254 ? { email: state.userEmail } : {}) }
  } catch { return undefined }
}

export function createBitwardenRunner({ bridge, launch, run = runBw, ...scratch }) {
  let previous = Promise.resolve()
  // Credentials go only to the CLI file that answered the last version check.
  const entryIdentity = () => {
    if (launch === undefined) return 'missing'
    try {
      const entry = launch.node ? launch.prefix[0] ?? launch.file : launch.file
      const info = statSync(entry, { bigint: true })
      return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
    } catch { return 'missing' }
  }
  let verified
  const changed = () => verified !== undefined && entryIdentity() !== verified
  function invoke(args, options = {}) {
    const job = previous.then(async () => {
      const kind = args[0]
      const { signal } = options
      if (signal?.aborted) return { failure: 'cancelled' }
      try {
        if (await stat(join(dirname(launch.file), 'bw-data')) !== undefined) return { failure: 'refused' }
        if (kind !== '--version' && changed()) return { failure: 'version' }
        const storage = bridge()
        if (storage === undefined && kind !== '--version') return { failure: 'unavailable' }
        const checkout = kind === '--version' ? undefined : await storage.checkout(options.review)
        const saved = checkout?.record
        const input = saved?.value?.data === undefined ? undefined : Buffer.from(saved.value.data, 'base64')
        if (input?.length > maximumState) return { failure: 'refused' }
        const { result, data, account } = await stageState(input, kind, async folder => {
          const parent = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^BITWARDENCLI_(?:APPDATA_DIR|DEBUG)$/i.test(key)))
          const subprocess = { parent, cwd: folder, resolveHelper: () => launch }
          const before = entryIdentity()
          if (kind !== '--version' && verified !== undefined && before !== verified) return { result: { failure: 'version' } }
          const answer = await run(args, { ...options, dataDir: folder, sensitive: true }, subprocess)
          if (kind === '--version' && answer.code === 0 && entryIdentity() === before) verified = before
          const result = input === undefined ? withoutDataFileNotice(answer, folder) : answer
          if (signal?.aborted || result.failure !== undefined) return { result }
          const loginSession = kind === 'login' ? sessionKey(result) : undefined
          const account = loginSession === undefined ? undefined
            : bitwardenAccount(await run(['status'], { timeout: 10000, dataDir: folder, session: loginSession, signal }, subprocess))
          return { result, account, data: result.code === 0 && kind !== '--version' ? await readState(folder) : undefined }
        }, scratch)
        if (signal?.aborted) return { failure: 'cancelled' }
        if (kind === 'logout') {
          if (saved !== undefined && !await storage.commit(checkout, undefined, signal)) return { failure: 'cancelled' }
          return result
        }
        if (kind === 'login') {
          if (result.code !== 0) return result
          if (account === undefined || data === undefined || !await storage.commit(checkout,
            { account: account.identity, value: { data: data.toString('base64') }, updatedAt: Date.now() }, signal)) return { failure: 'refused' }
          return { ...result, account }
        }
        if (data !== undefined && saved !== undefined && !data.equals(input)
          && !await storage.commit(checkout, { account: saved.account, value: { data: data.toString('base64') }, updatedAt: Date.now() }, signal)) {
          return { failure: 'cancelled' }
        }
        return result
      } catch { return { failure: 'unavailable' } }
    })
    previous = job.then(() => {}, () => {})
    return job
  }
  invoke.identity = entryIdentity
  return invoke
}
