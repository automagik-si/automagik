// On-demand quota probes for local ACP CLIs (Antigravity `agy -p /usage --output-format json`).
import { launchCommand, probeEnv, runProbeCommand } from './discover.js'

// Status output is private. Accept only the address on a recognized success line.
export async function agyAccount(cli, env, run = runProbeCommand) {
  const launch = launchCommand(cli, ['login', '--status'])
  const result = await run(launch.file, launch.args, {
    env: probeEnv({}, env), cwd: env.AUTOMAGIK_BOT_CLI_HOME, spawnOptions: launch.options,
  })
  if (!result.ok) return
  for (const output of [result.stdout, result.stderr]) {
    const match = /^(?:Signed in as|Logged in as|Authenticated as) ([\w.+%-]+@[\w.-]+\.[a-z]{2,63})(?: \([^()\r\n]+\))?\.?\r?$/im.exec(output)
    if (match && match[1].length <= 254) return { kind: 'account', email: match[1] }
  }
}

export function claudeQuota(info, now = Date.now()) {
  const type = info?.rateLimitType
  const label = type === 'seven_day_opus' ? 'Opus' : type === 'seven_day_sonnet' ? 'Sonnet' : undefined
  const window = type === 'five_hour' ? '5h' : type === 'seven_day' || label ? '7d' : undefined
  const used = info?.utilization
  if (typeof window !== 'string' || !Number.isFinite(used) || used < 0 || used > 1) return
  const resetAt = Number.isFinite(info.resetsAt) ? info.resetsAt * 1000 : undefined
  if (resetAt !== undefined && resetAt <= now) return
  return { window, ...(label && { label }), used: used * 100, resetAt }
}

const QUOTA_TTL_MS = 60_000
const USAGE_TIMEOUT_MS = 20_000
const textOrNull = value => typeof value === 'string' && value.trim() !== '' ? value.trim() : null

function resetTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null
  const time = Date.parse(value)
  return Number.isFinite(time) && time > 0 ? time : null
}

/**
 * Parse and fetch Antigravity quota via `agy -p /usage --output-format json`.
 * Supports both nested `groups[].buckets[]` and flat `groups[]` response formats.
 */
export async function probeAntigravityQuota(path, { signal, timeoutMs = USAGE_TIMEOUT_MS, env, version, runProbe = runProbeCommand } = {}) {
  const args = compareVersions(version, '1.5.22') >= 0 ? ['usage'] : ['-p', '/usage']
  const launch = launchCommand(path, [...args, '--output-format', 'json'])
  const result = await runProbe(launch.file, launch.args, {
    signal, timeoutMs, env: probeEnv({}, env), cwd: env?.AUTOMAGIK_BOT_CLI_HOME, spawnOptions: launch.options,
  })
  if (!result.ok) return { status: 'error', error: result.timedOut ? 'timeout' : 'probe-failed' }
  let entries
  try {
    entries = JSON.parse(result.stdout)?.command?.data?.groups
  } catch {
    return { status: 'error', error: 'invalid-response' }
  }
  if (!Array.isArray(entries)) return { status: 'error', error: 'invalid-response' }
  const groups = []
  const groupsByLabel = new Map()
  for (const entry of entries) {
    const nested = entry?.buckets !== undefined
    const buckets = nested ? entry.buckets : [entry]
    if (!Array.isArray(buckets)) return { status: 'error', error: 'invalid-response' }

    const label = textOrNull(entry?.label) ?? textOrNull(entry?.name)
    const description = textOrNull(entry?.description)
    let group = nested ? undefined : groupsByLabel.get(label)
    if (group === undefined) {
      group = { label, description, windows: [] }
      groups.push(group)
      if (!nested && label !== null) groupsByLabel.set(label, group)
    } else {
      group.description ??= description
    }
    for (const bucket of buckets) {
      const window = textOrNull(bucket?.window)
      if (window === null) return { status: 'error', error: 'invalid-response' }
      const disabled = bucket.disabled === true
      const fraction = bucket.remaining_fraction
      const remainingFraction = !disabled && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction : null
      group.windows.push({ window, remainingFraction, resetAt: resetTime(bucket.reset_time), disabled })
    }
  }
  return { status: 'ok', groups }
}

const quotaView = (result, fetchedAt = null) => ({
  status: result.status,
  fetchedAt,
  groups: result.groups ?? [],
  unsupportedReason: result.unsupportedReason ?? null,
  error: result.error ?? null,
})

export const unsupportedQuota = unsupportedReason => quotaView({ status: 'unsupported', unsupportedReason })

export function compareVersions(a, b) {
  const pa = String(a ?? '').split('.').map(n => Number.parseInt(n, 10) || 0)
  const pb = String(b ?? '').split('.').map(n => Number.parseInt(n, 10) || 0)
  const len = Math.max(pa.length, pb.length, 3)
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] ?? 0
    const db = pb[i] ?? 0
    if (da !== db) return da < db ? -1 : 1
  }
  return 0
}

export class QuotaProbes {
  constructor(now = Date.now, ttlMs = QUOTA_TTL_MS) {
    if (typeof now === 'object' && now !== null) {
      this.now = now.now ?? Date.now
      this.ttlMs = now.ttlMs ?? QUOTA_TTL_MS
    } else {
      this.now = now
      this.ttlMs = ttlMs
    }
    this.cache = new Map()
    this.inFlight = new Map()
  }

  read(route, { refresh = false, probe, version, minVersion } = {}) {
    if (minVersion !== undefined && (typeof version !== 'string' || compareVersions(version, minVersion) < 0)) {
      return Promise.resolve(unsupportedQuota(`requires CLI version >= ${minVersion}`))
    }
    const pending = this.inFlight.get(route)
    if (pending !== undefined) return pending.promise
    const cached = this.cache.get(route)
    if (!refresh && cached !== undefined && this.now() - cached.checkedAt < this.ttlMs) return cached.view

    const controller = new AbortController()
    const { signal } = controller
    const promise = Promise.resolve()
      .then(() => probe(signal))
      .catch(() => ({ status: 'error', error: 'probe-failed' }))
      .then((result) => {
        if (signal.aborted) return quotaView({ status: 'error', error: 'probe-failed' })
        const checkedAt = this.now()
        const view = quotaView(result, result.status === 'ok' ? checkedAt : null)
        this.cache.set(route, { checkedAt, view })
        return view
      })
      .finally(() => {
        if (this.inFlight.get(route)?.controller === controller) this.inFlight.delete(route)
      })
    this.inFlight.set(route, { controller, promise })
    return promise
  }

  invalidate(route) {
    this.cache.delete(route)
    this.inFlight.get(route)?.controller.abort()
    this.inFlight.delete(route)
  }
}
