import { validBlob } from './keychain/index.js'

export function normalizeServer(input) {
  if (input === 'us' || input === 'eu') return input
  if (typeof input !== 'string' || input.length > 512 || !/^https:\/\//i.test(input) || /[\s\p{Cc}"\\?#]/u.test(input)) return undefined
  try {
    const url = new URL(input)
    if (url.username || url.password || url.protocol !== 'https:' || input.slice(8).split('/')[0].includes('@')) return undefined
    const normalized = url.origin + url.pathname.replace(/\/+$/, '')
    return normalized.length <= 512 ? normalized : undefined
  } catch { return undefined }
}

const uuidPart = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
export const uuid = new RegExp('^' + uuidPart + '$', 'i')
const tokenPattern = new RegExp('^0\\.' + uuidPart + '\\.[A-Za-z0-9_+/-]+={0,2}:([A-Za-z0-9+/]+={0,2})$', 'i')
export function validToken(token) {
  if (typeof token !== 'string' || token.length > 2048 || /\s/.test(token)) return false
  const key = tokenPattern.exec(token)?.[1]
  if (key === undefined) return false
  const decoded = Buffer.from(key, 'base64')
  if (decoded.length !== 16) return false
  const canonical = decoded.toString('base64')
  return key === canonical || key === canonical.slice(0, -2)
}
export const validConnection = label => typeof label === 'string' && label.length > 0 && label.length <= 512
export function setRecord(input) {
  const { token, connection, server } = input ?? {}
  const normalized = normalizeServer(server)
  if (!validConnection(connection) || !validToken(token) || normalized === undefined) return undefined
  const credential = { token, server: normalized }
  const blob = Buffer.from(JSON.stringify({ v: 1, ...credential })).toString('base64')
  if (validBlob(blob)) return { credential, blob }
}
export const checkSetToken = input => setRecord(input) !== undefined

export function decodeLegacyToken(blob) {
  if (!validBlob(blob)) return undefined
  const value = parse(Buffer.from(blob, 'base64').toString('utf8'))
  return value?.v === 1 && validToken(value.token) && typeof value.server === 'string'
    && normalizeServer(value.server) === value.server ? { token: value.token, server: value.server } : undefined
}

function parse(text) {
  try { return JSON.parse(text) } catch { return undefined }
}
