// Bitwarden Secrets Manager on an Automagik Cloud workspace (RFC 0034 Q10 amendment, owner, 2026-12-06).
//
// Two things live here:
// - who may change the Secrets Manager token remotely on Cloud: only the team owner's authenticated
//   session, as the Cloud gate forwards it (x-automagik-principal with the `owner` role, for this
//   workspace). Everyone else is refused, an org admin included.
// - the one host action that sets Bitwarden up: Vault on, the pinned bws 2.1.0 fetched and checked
//   against its pinned sha256 (Vault's own installer), the Secrets Manager provider on, and the
//   provider answering. Each failure names its step and says why in plain words. A rerun skips
//   what is already done.
//
// Nothing here reads, holds or logs a token. On Cloud the token reaches the host only through the
// `vault-token-set` endpoint of POST /api/omni-ui with provider `bitwarden-secrets`, which channel.js admits
// for the Cloud owner and hands to `rt.vaultTokenAction` (secrets.js): audited, stored encrypted, never echoed.
import { refusal } from './refusal.js'

export const SECRETS_MANAGER = 'bitwarden-secrets'
export const VAULT_PLUGIN = '@automagik/vault-dsh'
export const PROVIDER_PLUGIN = '@automagik/vault-bitwarden-secrets-dsh'
// The endpoint names (bitwarden-setup; vault-token-set, vault-token-clear and vault-signout) stay literal in
// channel.js, so the caller inventory (test/caller-policy.test.js) reads every owner endpoint.
export const OWNER_ONLY = 'Only the team owner, signed in to this Automagik Cloud workspace, can change Bitwarden here.'

const ROLES = new Set(['owner', 'admin', 'member', 'guest'])
const identity = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/\p{Cc}/u.test(value)

export const cloudWorkspace = (env = process.env) => env.AUTOMAGIK_GATE_CLOUD_WORKSPACE?.trim() || undefined

// The person the gate forwarded, when the header is well formed; never trusted for a role by itself.
export function forwardedPrincipal(request) {
  const header = request?.headers?.get?.('x-automagik-principal')
  if (typeof header !== 'string' || header.length > 4096 || !/^[\w-]+$/.test(header)) return undefined
  try {
    const person = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'))
    if (!identity(person?.issuer) || !identity(person.subject) || !Array.isArray(person.roles)
      || person.roles.length === 0 || person.roles.length !== new Set(person.roles).size
      || !person.roles.every(role => ROLES.has(role))) return undefined
    return { issuer: person.issuer, subject: person.subject, roles: [...person.roles],
      ...(typeof person.workspace === 'string' ? { workspace: person.workspace } : {}) }
  } catch { return undefined }
}

// The team owner's Cloud session for this workspace, else undefined.
export function cloudOwner(request, env = process.env) {
  const workspace = cloudWorkspace(env)
  const person = workspace === undefined ? undefined : forwardedPrincipal(request)
  if (person === undefined || person.workspace !== workspace || !person.roles.includes('owner')) return undefined
  return { issuer: person.issuer, subject: person.subject }
}

// The audit's `route` and `who`: the forwarded person's issuer and subject, or `unknown`. Never a token.
export function auditWho(actor) {
  const route = actor?.route === 'cloud-owner' ? 'cloud-owner' : 'cloud-refused'
  return { route, who: typeof actor?.issuer === 'string' ? { issuer: actor.issuer, subject: actor.subject } : 'unknown' }
}

export const tokenAction = endpoint => endpoint === 'vault-token-set' ? 'set' : 'clear'

const STEPS = Object.freeze({
  manager: 'Check the plugin manager',
  vault: 'Turn on Vault',
  service: 'Start Vault',
  bws: 'Fetch bws 2.1.0',
  provider: 'Turn on Bitwarden Secrets Manager',
  ready: 'Start Bitwarden Secrets Manager',
})

// Vault's installer codes (apps/vault-dsh/src/clis/install.js), in plain words.
export const BWS_REASONS = new Map([
  ['checksum', 'the downloaded bws 2.1.0 did not match its pinned sha256, so it was refused and nothing was kept'],
  ['network', 'the bws 2.1.0 download from GitHub did not complete'],
  ['platform', 'there is no pinned bws 2.1.0 build for this system'],
  ['version', 'the downloaded bws did not report version 2.1.0, so it was not kept'],
  ['disk', 'bws could not be saved on this disk'],
  ['cancelled', 'the download was stopped before it finished'],
  ['refused', 'Vault did not accept the request'],
])

const delay = (ms, signal) => new Promise(resolve => {
  const timer = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
})

export function createBitwardenSetup(rt, { ctx = rt.ctx, waitMs = 30_000, intervalMs = 250 } = {}) {
  let running

  const manager = () => {
    try { return ctx?.get?.('pluginManager') ?? undefined } catch { return undefined }
  }
  const failStep = (step, why) => refusal(`${STEPS[step]}: ${why}.`, { reason: `setup-${step}` })

  // One plugin present and on. Only a plugin this profile already carries is turned on: the setup
  // never installs a package from the network (the Cloud image ships Vault's packages, verified at build).
  async function ensurePlugin(step, name, title) {
    const service = manager()
    let rows
    try { rows = await service.listBundles() } catch { rows = undefined }
    if (!Array.isArray(rows)) throw failStep(step, 'the plugin manager did not list the installed plugins')
    const row = rows.find(bundle => bundle?.name === name)
    if (row === undefined || row.availability === 'missing' || row.installed === false) {
      throw failStep(step, `this Automagik does not carry the ${title} plugin; update Automagik, then run setup again`)
    }
    if (row.enabled === true && row.error === undefined) return 'already'
    let result
    try { result = await service.setBundleEnabled(name, true) } catch { result = undefined }
    if (result?.error !== undefined || !['applied', 'restart-required'].includes(result?.application)) {
      const code = typeof result?.error?.code === 'string' && /^[\w./-]{1,40}$/.test(result.error.code) ? ` (${result.error.code})` : ''
      throw failStep(step, `the plugin manager could not turn ${title} on${code}`)
    }
    if (result.application === 'restart-required') {
      throw failStep(step, `${title} is on, and Automagik must restart before it runs; restart, then run setup again`)
    }
    return 'done'
  }

  async function until(check, signal) {
    const deadline = Date.now() + waitMs
    for (;;) {
      const value = check()
      if (value !== undefined || signal?.aborted || Date.now() >= deadline) return value
      await delay(intervalMs, signal)
    }
  }

  async function run({ signal } = {}) {
    const steps = []
    const done = (step, state) => steps.push({ step, title: STEPS[step], state })
    const service = manager()
    if (typeof service?.listBundles !== 'function' || typeof service.setBundleEnabled !== 'function') {
      throw failStep('manager', 'this DSH has no plugin manager to turn the Vault plugins on')
    }
    done('manager', 'already')
    done('vault', await ensurePlugin('vault', VAULT_PLUGIN, 'Vault'))
    const vault = await until(() => rt.secretSourcesService?.(), signal)
    if (vault === undefined) throw failStep('service', 'Vault did not start in time; open Settings › Plugins to see why, then run setup again')
    done('service', 'already')
    if (typeof vault.ensureCli !== 'function') {
      throw failStep('bws', 'this Vault version cannot fetch bws for setup; update Automagik, then run setup again')
    }
    let fetched
    try { fetched = await vault.ensureCli({ id: 'bws', signal }) } catch { fetched = undefined }
    if (fetched?.ok !== true) throw failStep('bws', BWS_REASONS.get(fetched?.code) ?? 'the download could not be checked')
    done('bws', 'done')
    done('provider', await ensurePlugin('provider', PROVIDER_PLUGIN, 'Bitwarden Secrets Manager'))
    const ready = await until(() => {
      const current = rt.secretSourcesService?.()
      return Array.isArray(current?.providers) && current.providers.includes(SECRETS_MANAGER) ? true : undefined
    }, signal)
    if (ready !== true) {
      throw failStep('ready', 'the provider did not start in time; open Settings › Plugins to see why, then run setup again')
    }
    done('ready', 'already')
    return { ready: true, provider: SECRETS_MANAGER, steps }
  }

  return {
    // One run at a time: a second call while one runs gets the same answer.
    run(options) {
      running ??= run(options).finally(() => { running = undefined })
      return running
    },
  }
}
