import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, normalize, relative, sep } from 'node:path'
import { HOME_ENV } from './cli-homes.js'

const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex')
const JPEG_MAGIC = Buffer.from('ffd8ff', 'hex')

export function grokSavedPath(tool) {
  if (tool?.imageTool === true && typeof tool.rawOutput?.path === 'string' && tool.rawOutput.path !== '') {
    return tool.rawOutput.path
  }
}

export async function grokImageOf(run, tool) {
  const env = run?.spec?.env
  const home = env?.[HOME_ENV]
  const cwd = run?.spec?.cwd
  const sessionId = run?.sessionId
  if (typeof home !== 'string' || home === '' || env.HOME !== home || env.GROK_HOME !== join(home, '.grok') ||
      typeof cwd !== 'string' || cwd === '' || typeof sessionId !== 'string' ||
      !/^[A-Za-z0-9._-]{1,128}$/.test(sessionId) || sessionId === '.' || sessionId === '..') {
    return { why: 'unreadable' }
  }
  const path = grokSavedPath(tool)
  if (typeof path !== 'string' || path.length > 4096 || path.includes('\0') || !isAbsolute(path) || path !== normalize(path)) {
    return { why: 'unreadable' }
  }
  let file
  try {
    const rel = relative(join(env.GROK_HOME, 'sessions'), path)
    const parts = rel.split(sep)
    const [cwdKey, session, folder, filename] = parts
    if (rel.includes(sep === '/' ? '\\' : '/') || parts.length !== 4 || cwdKey !== encodeURIComponent(cwd) ||
        session !== sessionId || folder !== 'images' || filename === '' || filename === '.' ||
        filename === '..' || /[/\\]/.test(filename)) {
      return { why: 'unreadable' }
    }

    const stat = await lstat(path)
    if (stat.isSymbolicLink()) return { why: 'unreadable' }
    if (!stat.isFile()) return { why: 'not-image' }

    const realHome = await realpath(home)
    const realGrokHome = await realpath(env.GROK_HOME)
    const realPath = await realpath(path)
    if (realGrokHome !== join(realHome, '.grok') ||
        realPath !== join(realGrokHome, 'sessions', cwdKey, session, 'images', filename)) {
      return { why: 'unreadable' }
    }

    file = await open(realPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const opened = await file.stat()
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return { why: 'unreadable' }
    if (opened.size === 0) return { why: 'not-image' }
    // Load the image helpers after ACP initialization: image.js subclasses AgentRun.
    const { MAX_IMAGE_BYTES } = await import('./image.js')
    if (opened.size > MAX_IMAGE_BYTES) return { why: 'too-large' }

    const magic = Buffer.alloc(8)
    const header = await file.read(magic, 0, magic.length, 0)
    const mimeType = header.bytesRead === magic.length && magic.equals(PNG_MAGIC) ? 'image/png'
      : header.bytesRead >= JPEG_MAGIC.length && magic.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC) ? 'image/jpeg'
        : undefined
    if (mimeType === undefined) return { why: 'not-image' }

    const bytes = Buffer.alloc(opened.size + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length === 0) return { why: 'not-image' }
    if (length > MAX_IMAGE_BYTES) return { why: 'too-large' }
    const base64 = bytes.subarray(0, length).toString('base64')
    const { decodeImage } = await import('./agent-image.js')
    return decodeImage({ mimeType, base64 }, MAX_IMAGE_BYTES) ? { base64, mimeType } : { why: 'not-image' }
  } catch {
    return { why: 'unreadable' }
  } finally {
    await file?.close().catch(() => {})
  }
}
