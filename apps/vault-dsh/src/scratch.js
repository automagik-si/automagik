import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, statfs, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { vaultHome } from './clis/managed.js'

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

export async function stageScratch(sequence, work, { home = vaultHome(), env = process.env, systemTemp = tmpdir() }) {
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
