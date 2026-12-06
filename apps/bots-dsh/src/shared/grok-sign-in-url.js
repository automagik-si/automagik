// Keep this rule in step with acp-dsh/src/host/login.js.
/* eslint-disable no-control-regex -- Reject controls in sign-in links. */
export function isGrokSignInUrl(value) {
  const exactKeys = (params, keys) => params.size === keys.length && keys.every(key => params.has(key))
  if (typeof value !== 'string' || value.length > 2048 || /[\s\p{Cc}#\\]/u.test(value)
    || !/^https:\/\/cursor\.com\/api\/auth\/login\?/i.test(value)) return false
  try {
    const outer = new URL(value)
    if (outer.pathname !== '/api/auth/login') return false
    const params = outer.searchParams
    if (!exactKeys(params, ['redirect_uri', 'force_authkit']) || params.get('force_authkit') !== '1') return false
    const redirect = params.get('redirect_uri')
    if (!redirect.startsWith('/loginDeepControl?') || /[\s\p{Cc}#\\]/u.test(redirect)) return false
    const inner = new URL(redirect, 'https://cursor.com')
    if (inner.origin !== 'https://cursor.com' || inner.pathname !== '/loginDeepControl') return false
    const query = inner.searchParams
    return exactKeys(query, ['challenge', 'uuid', 'mode', 'redirectTarget', 'surface', 'signInStarted'])
      && /^[A-Za-z0-9_-]{43}$/.test(query.get('challenge'))
      && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(query.get('uuid'))
      && query.get('mode') === 'login' && query.get('redirectTarget') === 'cli'
      && query.get('surface') === 'grok-build' && query.get('signInStarted') === '1'
  } catch {
    return false
  }
}
