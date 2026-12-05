import { boundedGet } from './bounded-get.js'
import { compareVersions } from './lane-verify.js'

export const SERVER_LANE_URL = 'https://github.com/automagik-si/automagik/releases/download/server-lane/server-image.json'
const IMAGE = 'ghcr.io/automagik-si/automagik-server'
const VERSION = /^\d+\.\d+\.\d+$/
const REVISION = /^[0-9a-f]{40}$/
let cached, pending

async function latestImage(fetch) {
  try {
    const record = JSON.parse(await boundedGet(fetch, SERVER_LANE_URL, {
      limit: 64 * 1024, signal: AbortSignal.timeout(8000), label: 'The server image record',
    }))
    if (record?.schema === 1 && record.image === IMAGE && typeof record.version === 'string' &&
      record.version.length <= 64 && VERSION.test(record.version) && typeof record.revision === 'string' && REVISION.test(record.revision)) {
      return { version: record.version, revision: record.revision }
    }
  } catch { /* Image availability is display-only. */ }
  return null
}

export async function imageStatus({ running, fresh, fetch = globalThis.fetch, now = Date.now }) {
  const unknown = { state: 'unknown', latest: null }
  if (!REVISION.test(running.revision)) return unknown
  const maxAge = fresh ? 60_000 : 30 * 60_000
  if (!cached || now() - cached.at >= maxAge) {
    pending ??= latestImage(fetch).then(record => { cached = { record, at: now() } }).finally(() => { pending = undefined })
    await pending
  }
  const { record } = cached
  if (!record) return unknown
  const order = compareVersions(record.version, running.automagik)
  if (!Number.isFinite(order)) return unknown
  const state = order > 0 ? 'newer' : order < 0 ? 'older' : record.revision === running.revision ? 'current' : 'rebuilt'
  return { state, latest: record.version }
}
