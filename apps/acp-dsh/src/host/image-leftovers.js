import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

async function sweep(root, parts, pattern, kind, alive) {
  // Do not enter a linked profile root or follow a linked leftover to its destination.
  let dir = root
  for (const part of ['', ...parts]) {
    dir = part ? join(dir, part) : dir
    if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) return
  }
  const names = await readdir(dir).catch(() => [])
  await Promise.all(names.map(async name => {
    const match = pattern.exec(name)
    if (!match) return
    const pid = Number(match[1])
    if (!Number.isSafeInteger(pid) || pid > 0x7fffffff || alive(pid)) return
    const path = join(dir, name)
    const stat = await lstat(path).catch(() => undefined)
    if (stat?.isSymbolicLink() || stat?.[kind]()) {
      await rm(path, { recursive: stat.isDirectory(), force: true }).catch(() => {})
    }
  }))
}

export async function sweepImageLeftovers({ tmp, agyHomes = [], alive = processAlive }) {
  await Promise.all([
    sweep(tmp, [], /^automagik-(?:agy-)?image-([1-9]\d*)-[a-z0-9-]+$/i, 'isDirectory', alive),
    ...agyHomes.flatMap(home => [
      sweep(home, ['.gemini', 'antigravity-cli'], /^automagik-image-([1-9]\d*)-[a-z0-9-]+$/i, 'isDirectory', alive),
      sweep(home, ['.gemini', 'config', 'agents'], /^automagik-image-([1-9]\d*)-[a-z0-9-]+\.md$/i, 'isFile', alive),
    ]),
  ])
}
