import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { AgentRun } from './acp.js'
import { AGENTS } from './agents.js'
import { HOME_ENV } from './cli-homes.js'
import { isAuthRequired } from './names.js'

const spec = AGENTS['acp-grok']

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
    sessionAuth: spec.sessionAuth,
    beforeSession: () => {
      if (!hasGrokAuthFile(env)) throw Object.assign(new Error('Authentication required'), { code: -32000 })
    },
  }
}

export async function grokSignedIn(cli, env, { Run = AgentRun } = {}) {
  let run
  try {
    const launch = grokLaunch(cli, env, { nativeOff: true })
    run = new Run({ ...launch, cwd: env[HOME_ENV], name: spec.name, startMs: 15_000, refuseTools: true })
    await run.start({ initializeOnly: true })
    return hasGrokAuthFile(env) ? true : 'outside'
  } catch (error) {
    return isAuthRequired(error) ? false : undefined
  } finally {
    run?.dispose()
  }
}
