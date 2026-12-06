import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { AgentRun } from './acp.js'
import { AGENTS } from './agents.js'
import { HOME_ENV, releaseRun, trackRun } from './cli-homes.js'
import { runProbeCommand } from './discover.js'
import { isAuthRequired } from './names.js'

const spec = AGENTS['acp-grok']
const USAGE_REASONS = new Set(['unqualified', 'credit', 'timeout', 'exit', 'unrecognized'])

export const GROK_USAGE_RULE = () => ({ ok: false, why: 'unqualified' })
export const GROK_USAGE_TEXT = "Grok Build could not confirm that this message stays within your plan's included usage, so it was not sent."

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
    sessionAuth: spec.sessionAuth, privateStderr: true, ...(nativeOff ? { refuseTools: true } : {}),
    beforeSession: () => {
      if (!hasGrokAuthFile(env)) throw Object.assign(new Error('Authentication required'), { code: -32000 })
    },
  }
}

export async function grokSignedIn(cli, env, { Run = AgentRun } = {}) {
  let run
  try {
    const launch = grokLaunch(cli, env, { nativeOff: true })
    run = new Run({ ...launch, cwd: env[HOME_ENV], name: spec.name, startMs: 15_000 })
    await run.start({ initializeOnly: true })
    return hasGrokAuthFile(env) ? true : 'outside'
  } catch (error) {
    return isAuthRequired(error) ? false : undefined
  } finally {
    run?.dispose()
  }
}

export async function grokUsageCheck(cli, env, { signal, rule = GROK_USAGE_RULE, run = runProbeCommand } = {}) {
  const controller = new AbortController()
  let job
  const owned = {
    spec: { env },
    async stop() { controller.abort(); await job?.catch(() => {}) },
  }
  try {
    if (!hasGrokAuthFile(env)) return { ok: false, why: 'unrecognized' }
    trackRun(owned)
    job = run(cli, ['--no-auto-update', 'usage'], {
      cwd: env[HOME_ENV], env, maxOutputBytes: 16 * 1024, timeoutMs: 10_000,
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    })
    const result = await job
    if (result.timedOut) return { ok: false, why: 'timeout' }
    if (result.overflowed) return { ok: false, why: 'unrecognized' }
    if (!result.ok || controller.signal.aborted || signal?.aborted) return { ok: false, why: 'exit' }
    const reading = rule(result.stdout)
    if (reading?.ok === true) return { ok: true }
    return { ok: false, why: USAGE_REASONS.has(reading?.why) ? reading.why : 'unrecognized' }
  } catch {
    return { ok: false, why: 'unrecognized' }
  } finally {
    await releaseRun(owned)
  }
}
