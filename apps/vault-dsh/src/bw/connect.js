import { randomUUID } from 'node:crypto'
import { constants, statSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, statfs, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { vaultHome } from '../clis/managed.js'
import { envelope, supportedVersion } from './classify.js'
import { guid } from './fields.js'
import { runBw, startBw } from './run.js'

const address = /^[^\s@\0]+@[^\s@\0]+$/
const loginFailed = (code = 'login') => ({ ok: false, code })

export function validSession(key) {
  return typeof key === 'string' && /^(?:[A-Za-z0-9+/]{43}=|[A-Za-z0-9+/]{86}==)$/.test(key)
    && Buffer.from(key, 'base64').toString('base64') === key
}

export function sessionKey(result) {
  if (result.failure !== undefined || result.code !== 0 || result.stderr !== '') return undefined
  const key = result.stdout.replace(/\r?\n$/, '')
  if (validSession(key)) return key
}

export function withoutDataFileNotice(result, folder) {
  // @bitwarden/cli 2026.10.1 build/bw.js:94632
  const notice = 'Could not find data file, "' + join(folder, 'data.json') + '"; creating it instead.\n'
  return typeof result?.stderr === 'string' && result.stderr.startsWith(notice)
    ? { ...result, stderr: result.stderr.slice(notice.length) } : result
}

// @bitwarden/cli 2026.10.1 build/bw.js
export const prompts = Object.freeze({
  method: 'Two-step login method:', // :39047
  code: 'Two-step login code:', // :39077
  device: 'New device verification required. Enter OTP sent to login email:', // :39097
})
const refusedPrompts = [
  'Master password:', // :38938
  'Email address:', // :38914
  'client_id:', // :39203
  'client_secret:', // :39232
]
// Names from locales/en/messages.json, in the provider order at build/bw.js:67436-67463.
export const methodNames = Object.freeze([[0, 'Authenticator App'], [3, 'Yubico OTP Security Key'], [1, 'Email']])

export function plainText(stderr) {
  return stderr.replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[78]/g, '').replace(/\r/g, '\n')
}

export function readDemand(stderr, answered, folder) {
  const text = folder === undefined ? plainText(stderr)
    : plainText(withoutDataFileNotice({ stderr }, folder).stderr)
  if (refusedPrompts.some(prompt => text.includes(prompt))) return { kind: 'refused' }
  let kind, last = -1
  for (const [name, prompt] of Object.entries(prompts)) {
    const found = text.lastIndexOf(prompt)
    if (found > last) { kind = name; last = found }
  }
  if (kind === undefined || kind === answered) return undefined
  if (kind !== 'method') return { kind }
  const lines = text.slice(last + prompts.method.length).split('\n')
    .map(line => line.trim().replace(/^(?:❯|>)\s+/, ''))
  const end = lines.indexOf('Cancel') // build/bw.js:39041
  if (end === -1) return undefined
  const choices = lines.slice(0, end)
  const methods = methodNames.filter(([, name]) => choices.includes(name)).map(([method]) => method)
  return methods.length === 0 ? { kind: 'refused' } : { kind, methods }
}

const loginMessages = new Map([
  ['Two-step token is invalid. Try again.', 'wrong-code'], // build/bw.js:39085, :31383 propagates the server message
  ['invalid new device otp', 'wrong-code'], // build/bw.js:39104, :31383 propagates the server message
  ['Code is required.', 'wrong-code'], // build/bw.js:39082, :39102
  ['No providers available for this client.', 'unsupported'], // build/bw.js:39022
  ['Rate limit exceeded. Try again later.', 'rate'], // build/bw.js:31382
  ['Your session has timed out. Please go back and try logging in again.', 'expired'], // build/bw.js:38192, :31442
])

export function loginOutcome(result) {
  // Interactive login draws prompts on stderr and sends its final envelope on stdout.
  const answer = envelope({ ...result, stderr: '' })
  if (answer?.success === true && validSession(answer.data?.raw)) return { ok: true, session: answer.data.raw } // build/bw.js:39188
  if (answer?.success !== false) return loginFailed()
  // build/bw.js:39155, locales/en/messages.json invalidMasterPasswordConfirmEmailAndHost
  if (answer.message.startsWith('Invalid master password. Confirm your email is correct and your account was created on ')) {
    return loginFailed('password')
  }
  const message = answer.message.replace(/^Error: (?=Your session has timed out\.)/, '') // build/bw.js:31442
  return loginFailed(loginMessages.get(message))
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
const euServer = 'https://vault.bitwarden.eu'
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

export function createBitwardenRunner({ bridge, launch, run = runBw, start = startBw,
  timers = globalThis, legTimeout = 120000, ...scratch }) {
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
  const subprocessFor = folder => ({
    parent: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^BITWARDENCLI_(?:APPDATA_DIR|DEBUG)$/i.test(key))),
    cwd: folder, resolveHelper: () => launch,
  })
  const redirectedState = () => stat(join(dirname(launch.file), 'bw-data'))

  function invoke(args, options = {}) {
    if (args[0] === 'login') return Promise.resolve({ failure: 'refused' })
    const job = previous.then(async () => {
      const kind = args[0]
      const { signal } = options
      if (signal?.aborted) return { failure: 'cancelled' }
      try {
        if (await redirectedState() !== undefined) return { failure: 'refused' }
        if (kind !== '--version' && changed()) return { failure: 'version' }
        const storage = bridge()
        if (storage === undefined && kind !== '--version') return { failure: 'unavailable' }
        const checkout = kind === '--version' ? undefined : await storage.checkout(options.review)
        const saved = checkout?.record
        const input = saved?.value?.data === undefined ? undefined : Buffer.from(saved.value.data, 'base64')
        if (input?.length > maximumState) return { failure: 'refused' }
        const { result, data } = await stageState(input, kind, async folder => {
          const subprocess = subprocessFor(folder)
          const before = entryIdentity()
          if (kind !== '--version' && verified !== undefined && before !== verified) return { result: { failure: 'version' } }
          const answer = await run(args, { ...options, dataDir: folder, sensitive: true }, subprocess)
          const result = input === undefined ? withoutDataFileNotice(answer, folder) : answer
          if (kind === '--version' && !signal?.aborted && result.failure === undefined && result.code === 0 && result.stderr === ''
            && supportedVersion(result.stdout.replace(/\r?\n$/, '')) && before !== 'missing' && entryIdentity() === before) verified = before
          if (signal?.aborted || result.failure !== undefined) return { result }
          return { result, data: result.code === 0 && kind !== '--version' ? await readState(folder) : undefined }
        }, scratch)
        if (signal?.aborted) return { failure: 'cancelled' }
        if (kind === 'logout') {
          if (saved !== undefined && !await storage.commit(checkout, undefined, signal)) return { failure: 'cancelled' }
          return result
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
  invoke.changed = () => verified === undefined || changed()
  invoke.login = function login({ email, password, server = 'us', review, signal: caller } = {}) {
    const controller = new AbortController()
    const signal = caller === undefined ? controller.signal : AbortSignal.any([caller, controller.signal])
    const identity = verified
    const cliChanged = () => invoke.changed() || identity !== verified
    let child, leg, demand, answered, method, wake, final, stopped

    function publish(value) {
      const resolve = wake
      wake = undefined
      resolve?.(value)
    }

    function stop(code) {
      stopped = code
      demand = undefined
      child.kill()
    }

    function startLeg() {
      leg = timers.setTimeout(() => stop('login'), legTimeout)
      leg.unref?.()
    }

    function send(kind, line) {
      if (demand?.kind !== kind || final !== undefined || stopped !== undefined || signal.aborted) return true
      if (cliChanged()) { stop('version'); return true }
      answered = kind
      demand = undefined
      startLeg()
      if (!child.write(line)) stop('login')
      return true
    }

    async function signIn(folder) {
      const subprocess = subprocessFor(folder)
      if (signal.aborted) return loginFailed()
      if (cliChanged()) return loginFailed('version')
      if (server === 'eu') {
        const config = withoutDataFileNotice(await run(['config', 'server', euServer],
          { dataDir: folder, response: false, timeout: 15000, signal }, subprocess), folder)
        // @bitwarden/cli 2026.10.1 build/bw.js:39782, :32144-32164
        if (config.failure !== undefined || config.code !== 0 || config.stderr !== '' || config.stdout !== 'Saved setting `config`.') {
          return loginFailed()
        }
      }
      if (signal.aborted) return loginFailed()
      if (cliChanged()) return loginFailed('version')
      try {
        child = start(['login', email, '--passwordenv', 'BW_PASSWORD'], { password, dataDir: folder, signal }, subprocess)
      } finally { password = undefined }
      let stderr = ''
      startLeg()
      child.onStderr(chunk => {
        if (stopped !== undefined || signal.aborted) return
        stderr += chunk
        if (Buffer.byteLength(stderr) > 64 * 1024) { stop('login'); return }
        const step = readDemand(stderr, answered, folder)
        if (step?.kind === 'refused') { stop('login'); return }
        if (step === undefined || demand !== undefined) return
        timers.clearTimeout(leg)
        demand = step
        publish(step)
      })
      const result = await child.done
      timers.clearTimeout(leg)
      demand = undefined
      stderr = ''
      if (stopped !== undefined || signal.aborted) return loginFailed(stopped)
      const outcome = loginOutcome(result)
      if (!outcome.ok) return outcome
      if (cliChanged()) return loginFailed('version')
      const account = bitwardenAccount(await run(['status'],
        { timeout: 10000, dataDir: folder, session: outcome.session, signal }, subprocess))
      const data = account === undefined ? undefined : await readState(folder)
      return data === undefined ? loginFailed() : { ...outcome, account, data }
    }

    // Login uses its own staged folder so status probes can run while a prompt waits.
    const done = (async () => {
      if (typeof email !== 'string' || email.length > 254 || email.startsWith('-') || !address.test(email)
        || typeof password !== 'string' || password.length === 0 || password.length > 4096 || password.includes('\0')
        || !['us', 'eu'].includes(server)) return loginFailed('refused')
      if (cliChanged()) return loginFailed('version')
      if (signal.aborted || await redirectedState() !== undefined) return loginFailed()
      if (cliChanged()) return loginFailed('version')
      const storage = bridge()
      if (storage === undefined) return loginFailed()
      const checkout = await storage.checkout(review)
      if (checkout.record !== undefined || signal.aborted) return loginFailed()
      const result = await stageState(undefined, 'login', signIn, scratch)
      if (!result.ok || signal.aborted) return signal.aborted ? loginFailed() : result
      const fresh = await storage.checkout()
      if (fresh.record !== undefined || signal.aborted) return loginFailed()
      const { account, session, data } = result
      const saved = await storage.commit(fresh,
        { account: account.identity, value: { data: data.toString('base64') }, updatedAt: Date.now() }, signal)
      return saved && !signal.aborted ? { ok: true, session, account } : loginFailed()
    })().catch(() => loginFailed()).then(result => {
      password = undefined
      timers.clearTimeout(leg)
      final = result
      publish(result)
      return result
    })
    return {
      done,
      next() {
        return final !== undefined || demand !== undefined ? Promise.resolve(final ?? demand)
          : new Promise(resolve => { wake = resolve })
      },
      choose(position) {
        if (demand === undefined) return true
        const offered = demand.methods?.[position - 1]
        if (!Number.isInteger(position) || offered === undefined) return false
        method = offered
        return send('method', String(position))
      },
      answer(text) {
        if (demand === undefined) return true
        if (demand.kind === 'method' || typeof text !== 'string') return false
        let code = text.trim()
        if (demand.kind === 'device') {
          if (!/^[A-Za-z0-9]{4,12}$/.test(code)) return false
        } else {
          code = code.replace(/[ -]/g, '')
          const digits = method !== 3 && /^\d{6,8}$/.test(code)
          const yubikey = (method === undefined || method === 3) && /^[cbdefghijklnrtuv]{44}$/i.test(code)
          if (!digits && !yubikey) return false
        }
        return send(demand.kind, code)
      },
      cancel: () => controller.abort(),
    }
  }
  return invoke
}
