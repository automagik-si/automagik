// Separate leaf so models.js can read failoverCrosses without closing fallback.js -> model-state.js -> ... -> models.js.
import { crossesHarness } from '../shared/routes.js'

const ref = route => `${route.provider}/${route.model}`
// A failover may never move a conversation to another harness (RFC 0030, Q7). A local CLI the
// team carries (`local-*`) runs its own agent, so any provider change from or to one counts too,
// although routes.js files it under DSH's harness.
const localCli = provider => typeof provider === 'string' && provider.startsWith('local-')
export const failoverCrosses = (from, to) => crossesHarness(ref(from), ref(to))
  || ((localCli(from?.provider) || localCli(to?.provider)) && from?.provider !== to?.provider)
