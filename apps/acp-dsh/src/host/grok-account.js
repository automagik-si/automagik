import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { AgentRun, isUnanswered } from './acp.js'
import { AGENTS } from './agents.js'
import { HOME_ENV } from './cli-homes.js'
import { isAuthRequired } from './names.js'

const spec = AGENTS['acp-grok']
const USAGE_REASONS = new Set(['credit', 'team', 'timeout', 'refused', 'unrecognized'])
const USAGE_TIMEOUT_MS = 20_000
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const unrecognized = () => ({ ok: false, why: 'unrecognized' })
const refused = () => ({ ok: false, why: 'refused' })

function resultOf(reply) {
  if (!object(reply) || Object.hasOwn(reply, 'error')) return undefined
  return Object.hasOwn(reply, 'result') ? reply.result : reply
}

// The 1.0.45 billing shape omits zero-valued fields in proto3 JSON.
function amountOf(amount) {
  if (amount === undefined || (object(amount) && Object.keys(amount).length === 0)) return 0
  if (object(amount) && Number.isFinite(amount.val) && amount.val >= 0) return amount.val
}

export function GROK_USAGE_RULE({ auth, billing, topup }) {
  const config = resultOf(billing)?.config
  const ruleReply = resultOf(topup)
  if (!object(auth) || !object(config) || !object(ruleReply)
    || Object.hasOwn(ruleReply, 'raw') || Object.hasOwn(ruleReply, 'error')) return unrecognized()

  const { currentPeriod, billingPeriodEnd, prepaidBalance, onDemandCap } = config
  if (![currentPeriod?.end, billingPeriodEnd].some(end => typeof end === 'string' && end !== '')) {
    return unrecognized()
  }
  const prepaid = amountOf(prepaidBalance)
  const cap = amountOf(onDemandCap)
  const { rule } = ruleReply
  if (prepaid === undefined || cap === undefined || (rule !== undefined && !object(rule))
    || (rule?.enabled !== undefined && typeof rule.enabled !== 'boolean')) return unrecognized()

  if (auth.team_name || auth.is_team_principal === true) return { ok: false, why: 'team' }
  if (auth.backend_billed === true || auth.auth_mode === 'ApiKey') return refused()
  if (prepaid > 0 || cap > 0 || rule?.enabled === true) return { ok: false, why: 'credit' }
  return { ok: true }
}

export const GROK_USAGE_TEXT = "Grok Build could not confirm that this message stays within your plan's included usage, so it was not sent."
export const GROK_BILLING_TEXT = 'Grok Build blocks messages when prepaid credit, Auto Top-up, pay-as-you-go, or team billing is active (see grok.com/dashboard/billing).'

export function hasGrokAuthFile(env) {
  const home = env?.[HOME_ENV]
  if (typeof home !== 'string' || env.GROK_HOME !== join(home, '.grok')) return false
  try {
    const auth = join(env.GROK_HOME, 'auth.json')
    return statSync(auth).isFile() && realpathSync(auth) === join(realpathSync(home), '.grok', 'auth.json')
  } catch {
    return false
  }
}

export function grokLaunch(command, env, { nativeOff = false } = {}) {
  if (typeof env?.[HOME_ENV] !== 'string' || env.HOME !== env[HOME_ENV]) {
    throw new Error('Grok Build needs its own home in this installation and could not start.')
  }
  return {
    command, args: [...(nativeOff ? spec.offLaunchArgs : spec.launch.args)], env,
    modesOptional: true, sessionMeta: { yoloMode: false, autoMode: false },
    sessionAuth: spec.sessionAuth, privateStderr: true, ...(nativeOff ? { refuseTools: true } : {}),
    beforeSession: () => {
      if (!hasGrokAuthFile(env)) throw Object.assign(new Error('Authentication required'), { code: -32000 })
    },
  }
}

export async function grokAccount(cli, env, Run = AgentRun) {
  let account
  const onGrokAccount = meta => {
    if (meta.auth_mode === 'ApiKey') {
      account = { kind: 'key' }
      return
    }
    const label = value => typeof value === 'string' && /^[\p{L}\p{N} ._+&()-]{1,40}$/u.test(value)
      && !/(?:token|secret|bearer|api.?key|xai-|sk-|[\w-]{25})/i.test(value) && value.trim()
    const org = label(meta.team_name)
    const plan = label(meta.subscription_tier)
    const email = typeof meta.email === 'string' && meta.email.length <= 254
      && /^[\w.+%-]+@[\w.-]+\.[a-z]{2,63}$/i.test(meta.email) && meta.email
    if (email || org || plan) account = { kind: 'account', ...(email && { email }), ...(org && { org }), ...(plan && { plan }) }
  }
  if (await grokSignedIn(cli, env, { Run, onGrokAccount }) === true) return account
}

export async function grokSignedIn(cli, env, { Run = AgentRun, onGrokAccount } = {}) {
  let run
  try {
    const launch = grokLaunch(cli, env, { nativeOff: true })
    run = new Run({ ...launch, ...(onGrokAccount && { onGrokAccount }), cwd: env[HOME_ENV], name: spec.name, startMs: 15_000 })
    await run.start({ initializeOnly: true })
    return hasGrokAuthFile(env) ? true : 'outside'
  } catch (error) {
    return isAuthRequired(error) ? false : undefined
  } finally {
    run?.dispose()
  }
}

export async function grokUsageCheck(run, { signal, rule = GROK_USAGE_RULE } = {}) {
  if (!hasGrokAuthFile(run.spec.env)) return unrecognized()
  let replies
  try {
    replies = await run.held(() => Promise.allSettled([
      run.conn.readGrokBilling('_x.ai/billing'),
      run.conn.readGrokBilling('_x.ai/auto-topup-rule'),
    ]), { ms: USAGE_TIMEOUT_MS, signal, what: 'reading Grok Build billing' })
  } catch (error) {
    run.dispose()
    return isUnanswered(error) ? { ok: false, why: 'timeout' } : refused()
  }
  const [billing, topup] = replies
  if (billing.status !== 'fulfilled' || topup.status !== 'fulfilled' || signal?.aborted) return refused()
  try {
    const reading = rule({ auth: run.grokAuthMeta, billing: billing.value, topup: topup.value })
    if (reading?.ok === true) return { ok: true }
    return USAGE_REASONS.has(reading?.why) ? { ok: false, why: reading.why } : unrecognized()
  } catch {
    return unrecognized()
  }
}
