// Local process interface only. Never put a probe on a public listener.
import { accessConfig } from './gate-access.mjs'
import { cloudConfig } from './gate-cloud.mjs'
import { pinOrigin } from './gate.mjs'
import { DshCredentials } from './gate-upstream.mjs'
import { multiuserMode } from './profile-multiuser.mjs'

export function checkCloud(env) {
  if (env.AUTOMAGIK_GATE_ENABLED !== '1' || accessConfig(env) || !cloudConfig(env)) {
    throw new Error('Cloud mode required')
  }
  pinOrigin(env.AUTOMAGIK_GATE_ORIGIN)
  const port = Number(env.AUTOMAGIK_GATE_PORT || 3082)
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 3081 ||
    multiuserMode(env.AUTOMAGIK_GATE_MULTIUSER) === 'invalid') throw new Error('Invalid gate settings')
}

export async function checkGate(env, credentials = new DshCredentials()) {
  checkCloud(env)
  // Never allow a cached cookie to hide a stale or missing launch file.
  await credentials.mint()
}

if (import.meta.main) {
  try {
    if (process.argv[2] === 'settings') checkCloud(process.env)
    else if (process.argv[2] === 'health') await checkGate(process.env)
    else throw new Error('Expected settings or health')
  } catch {
    console.error('Gate check failed')
    process.exitCode = 1
  }
}
