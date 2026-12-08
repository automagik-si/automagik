import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { LIMITS, skillHash, skillName, skillPath } from './skill-library-rules.js'

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW = 0, O_NONBLOCK = 0, O_DIRECTORY = 0 } = fs.constants
const readFlags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK
const stat = path => fs.lstatSync(path, { bigint: true, throwIfNoEntry: false })
const owned = info => process.getuid === undefined || info.uid === BigInt(process.getuid())
const sameInode = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino
const stampOf = info => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode, info.uid, info.nlink].join(':')
const safeDir = (info, platform) => info?.isDirectory() && owned(info) &&
  (platform === 'win32' || !(info.mode & 0o077n))
const readOnlyFile = (info, platform) => info?.isFile() && owned(info) && info.nlink === 1n &&
  (platform === 'win32' ? !(info.mode & 0o200n) : (info.mode & 0o7777n) === 0o444n)
const changed = () => new Error('The skill folder changed')

export function skillFolderPath(root, name, hash) {
  if (!skillName(name) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error('Invalid skill folder name or hash')
  }
  return join(root, name, hash)
}

function expectedEntries(paths) {
  const entries = new Map([['', true]])
  for (const path of paths) {
    if (!skillPath(path)) throw new Error(`Unsafe skill path: ${path}`)
    const parts = path.split('/')
    for (let depth = 1; depth < parts.length; depth++) {
      const parent = parts.slice(0, depth).join('/')
      if (entries.get(parent) === false) throw changed()
      entries.set(parent, true)
    }
    if (entries.has(path)) throw changed()
    entries.set(path, false)
  }
  return entries
}

export function skillFolderStamp(path, paths) {
  try {
    const stamps = []
    for (const [entry, directory] of expectedEntries(paths)) {
      const info = stat(join(path, entry))
      if (!(directory ? info?.isDirectory() : info?.isFile())) return
      stamps.push(stampOf(info))
    }
    return stamps.join('\n')
  } catch { return undefined }
}

export function verifySkillFolder(path, hash, paths, { platform = process.platform } = {}) {
  try {
    const expected = expectedEntries(paths)
    const entries = []
    const stamps = []
    for (const [entry, directory] of expected) {
      const target = join(path, entry)
      const info = stat(target)
      if (directory) {
        if (!info?.isDirectory() || !owned(info) ||
            (platform !== 'win32' && (info.mode & 0o7777n) !== 0o555n)) return
        for (const child of fs.readdirSync(target)) {
          if (!expected.has(entry ? `${entry}/${child}` : child)) return
        }
      } else {
        if (!readOnlyFile(info, platform) || info.size > BigInt(LIMITS.file)) return
        const fd = fs.openSync(target, readFlags)
        try {
          const opened = fs.fstatSync(fd, { bigint: true })
          if (!readOnlyFile(opened, platform) || stampOf(opened) !== stampOf(info)) return
          const bytes = fs.readFileSync(fd)
          const live = stat(target)
          if (BigInt(bytes.length) !== info.size || !live || stampOf(live) !== stampOf(info)) return
          entries.push({ path: entry, bytes })
        } finally { fs.closeSync(fd) }
      }
      stamps.push(stampOf(info))
    }
    if (skillHash(entries) !== hash) return
    const canonical = fs.realpathSync.native(path)
    const stamp = stamps.join('\n')
    if (skillFolderStamp(path, paths) === stamp) return { path: canonical, stamp }
  } catch { return undefined }
}

export function writeSkillFolder(root, name, hash, entries, { platform = process.platform } = {}) {
  const target = skillFolderPath(root, name, hash)
  const dir = join(root, name)
  const paths = entries.map(entry => entry.path)
  const expected = expectedEntries(paths)
  const rootInfo = stat(root)
  if (!safeDir(rootInfo, platform)) throw new Error('The skill files root is unavailable')
  try { fs.mkdirSync(dir, { mode: 0o700 }) } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const dirInfo = stat(dir)
  if (!safeDir(dirInfo, platform)) throw new Error('The skill folder parent is unavailable')
  const checkParents = () => {
    const liveRoot = stat(root)
    if (!sameInode(rootInfo, liveRoot) || !safeDir(liveRoot, platform)) throw changed()
    const liveDir = stat(dir)
    if (!sameInode(dirInfo, liveDir) || !safeDir(liveDir, platform)) throw changed()
  }

  const temp = resolve(dir, `.${hash}.${randomUUID()}.tmp`)
  checkParents()
  fs.mkdirSync(temp, { mode: 0o700 })
  const tempInfo = stat(temp)
  try {
    if (!safeDir(tempInfo, platform)) throw changed()
    const dirs = [temp]
    for (const [entry, directory] of expected) {
      if (!entry || !directory) continue
      const folder = join(temp, entry)
      fs.mkdirSync(folder, { mode: 0o700 })
      dirs.push(folder)
    }
    for (const { path, bytes } of entries) {
      const file = resolve(temp, path)
      if (!file.startsWith(temp + sep)) throw new Error(`Unsafe skill path: ${path}`)
      const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
      try {
        fs.writeFileSync(fd, bytes)
        fs.fchmodSync(fd, 0o444)
      } finally { fs.closeSync(fd) }
    }
    for (const folder of dirs.reverse()) fs.chmodSync(folder, 0o555)
    if (!verifySkillFolder(temp, hash, paths, { platform }) || !sameInode(tempInfo, stat(temp))) throw changed()
    checkParents()
    if (stat(target)) removeSkillFolder(target, { platform })
    checkParents()
    fs.renameSync(temp, target)
    if (!sameInode(tempInfo, stat(target))) throw changed()
    const path = fs.realpathSync.native(target)
    const stamp = skillFolderStamp(target, paths)
    checkParents()
    if (!stamp) throw changed()
    return { path, stamp }
  } catch (error) {
    checkParents()
    if (sameInode(tempInfo, stat(temp))) removeSkillFolder(temp, { platform })
    throw error
  }
}

export function removeSkillFolder(path, { platform = process.platform } = {}) {
  const info = stat(path)
  if (!info) return
  if (info.isDirectory()) {
    if (platform !== 'win32' && O_DIRECTORY && O_NOFOLLOW) {
      const fd = fs.openSync(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
      try {
        if (!sameInode(info, fs.fstatSync(fd, { bigint: true }))) throw changed()
        fs.fchmodSync(fd, 0o700)
      } finally { fs.closeSync(fd) }
    } else fs.chmodSync(path, 0o700)
    if (!sameInode(info, stat(path))) throw changed()
    for (const name of fs.readdirSync(path)) {
      if (!sameInode(info, stat(path))) throw changed()
      removeSkillFolder(join(path, name), { platform })
    }
    if (!sameInode(info, stat(path))) throw changed()
    fs.rmdirSync(path)
  } else {
    if (platform === 'win32' && info.isFile() && !(info.mode & 0o200n)) {
      const fd = fs.openSync(path, readFlags)
      try {
        const opened = fs.fstatSync(fd, { bigint: true })
        if (!sameInode(info, opened) || !readOnlyFile(opened, platform)) throw changed()
        fs.fchmodSync(fd, 0o644)
      } finally { fs.closeSync(fd) }
    }
    if (!sameInode(info, stat(path))) throw changed()
    fs.unlinkSync(path)
  }
}
