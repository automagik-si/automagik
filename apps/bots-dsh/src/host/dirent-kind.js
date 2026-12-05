// Filesystems without `d_type` (NFS, SMB, FUSE, overlayfs, older XFS, etc.)
// report dirents as DT_UNKNOWN, where `isSymbolicLink()`, `isDirectory()` and
// `isFile()` all return false. Fall back to `lstat` (without following links)
// only when all three predicates return false.
import { lstatSync, readdirSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'

export function direntKindSync(dir, entry, { lstat: statFn = lstatSync } = {}) {
  let isSymbolicLink = entry?.unknownType === true ? false : entry.isSymbolicLink?.() === true
  let isDirectory = entry?.unknownType === true ? false : entry.isDirectory?.() === true
  let isFile = entry?.unknownType === true ? false : entry.isFile?.() === true
  if (!isSymbolicLink && !isDirectory && !isFile) {
    try {
      const info = statFn(join(dir, entry.name))
      isSymbolicLink = info.isSymbolicLink()
      isDirectory = info.isDirectory()
      isFile = info.isFile()
    } catch {
      return { name: entry.name, isSymbolicLink: false, isDirectory: false, isFile: false }
    }
  }
  return { name: entry.name, isSymbolicLink, isDirectory, isFile }
}

export async function direntKind(dir, entry, { lstat: statFn = lstat } = {}) {
  let isSymbolicLink = entry?.unknownType === true ? false : entry.isSymbolicLink?.() === true
  let isDirectory = entry?.unknownType === true ? false : entry.isDirectory?.() === true
  let isFile = entry?.unknownType === true ? false : entry.isFile?.() === true
  if (!isSymbolicLink && !isDirectory && !isFile) {
    try {
      const info = await statFn(join(dir, entry.name))
      isSymbolicLink = info.isSymbolicLink()
      isDirectory = info.isDirectory()
      isFile = info.isFile()
    } catch {
      return { name: entry.name, isSymbolicLink: false, isDirectory: false, isFile: false }
    }
  }
  return { name: entry.name, isSymbolicLink, isDirectory, isFile }
}

export function readDirWithFallbackSync(dir, { readdirSync: listFn = readdirSync } = {}) {
  try {
    return listFn(dir, { withFileTypes: true })
  } catch (error) {
    try {
      return listFn(dir).map(name => ({ name, unknownType: true }))
    } catch {
      throw error
    }
  }
}

export async function readDirWithFallback(dir, { readdir: listFn = readdir } = {}) {
  try {
    return await listFn(dir, { withFileTypes: true })
  } catch (error) {
    try {
      const names = await listFn(dir)
      return names.map(name => ({ name, unknownType: true }))
    } catch {
      throw error
    }
  }
}
