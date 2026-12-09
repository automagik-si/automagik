import { isZeloReady, zeloRoute } from './inspect.js'

export function onRequest({ request, env = {}, fetchImpl }) {
  const route = zeloRoute(request, env, '/api/zelo/status.json', 'GET')
  return route.response ?? route.json({ live: isZeloReady(env, typeof fetchImpl === 'function') })
}
