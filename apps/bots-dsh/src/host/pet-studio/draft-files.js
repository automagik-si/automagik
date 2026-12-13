import { randomUUID } from 'node:crypto'
import { lstat, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DRAFT_LIMITS, refuse } from './constants.js'

export const LIMIT_MESSAGE = 'This draft has reached its 64 MiB storage limit.'

export async function entries(path) {
  try { return await readdir(path, { withFileTypes: true }) } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return []
  }
}

async function fileBytes(path) {
  try { return (await lstat(path)).size } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return 0
  }
}

async function diskBytes(path) {
  let size = 0
  for (const entry of await entries(path)) {
    const file = join(path, entry.name)
    size += entry.isDirectory() ? await diskBytes(file) : await fileBytes(file)
  }
  return size
}

export async function writePrivate(file, bytes) {
  const stage = file + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(stage, bytes, { mode: 0o600, flag: 'wx' })
    await rename(stage, file)
  } finally {
    await rm(stage, { force: true })
  }
}

export async function writeDraftFile(dir, file, bytes, limit = DRAFT_LIMITS.bytes) {
  if (await diskBytes(dir) + bytes.length - await fileBytes(file) > limit) {
    throw refuse(limit === DRAFT_LIMITS.bytes ? LIMIT_MESSAGE : 'Draft storage limit reached.')
  }
  await writePrivate(file, bytes)
}
