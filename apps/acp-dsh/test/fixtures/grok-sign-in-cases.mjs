import { readFileSync } from 'node:fs'

export const grokLoginUrl = readFileSync(new URL(
  './grok-login-device-auth-stderr-2.0.13.redacted.txt', import.meta.url,
), 'utf8').match(/https:\/\/\S+/)[0]

function outer(change) {
  const url = new URL(grokLoginUrl)
  change(url.searchParams)
  return url.href
}

function inner(change) {
  return outer(params => {
    const nested = new URL(params.get('redirect_uri'), 'https://cursor.com')
    change(nested.searchParams)
    params.set('redirect_uri', nested.pathname + nested.search)
  })
}

const redirectTo = value => outer(params => params.set('redirect_uri', value))

export const invalidGrokLoginUrls = [
  ['wrong scheme', grokLoginUrl.replace('https:', 'http:')],
  ['wrong host', grokLoginUrl.replace('cursor.com', 'cursor.example.test')],
  ['wrong path', grokLoginUrl.replace('/api/auth/login', '/api/auth/other')],
  ['port', grokLoginUrl.replace('cursor.com', 'cursor.com:8443')],
  ['default port', grokLoginUrl.replace('cursor.com', 'cursor.com:443')],
  ['credentials', grokLoginUrl.replace('cursor.com', 'user@cursor.com')],
  ['fragment', grokLoginUrl + '#'],
  ['whitespace', grokLoginUrl + '\n'],
  ['control', grokLoginUrl + '\u0000'],
  ['length', grokLoginUrl + '0'.repeat(2048)],
  ['extra outer key', outer(params => params.set('extra', '1'))],
  ['bad outer flag', outer(params => params.set('force_authkit', '0'))],
  ['extra inner key', inner(params => params.set('extra', '1'))],
  ['encoded // in redirect', redirectTo('//cursor.com/loginDeepControl?')],
  ['other redirect origin', redirectTo('https://example.test/loginDeepControl?')],
  ['wrong redirect path', outer(params => params.set('redirect_uri',
    params.get('redirect_uri').replace('/loginDeepControl', '/other')))],
  ['nested fragment', outer(params => params.set('redirect_uri', `${params.get('redirect_uri')}#`))],
]

for (const [edit, keys] of [
  [outer, ['redirect_uri', 'force_authkit']],
  [inner, ['challenge', 'uuid', 'mode', 'redirectTarget', 'surface', 'signInStarted']],
]) {
  for (const key of keys) {
    invalidGrokLoginUrls.push(
      [`missing ${key}`, edit(params => params.delete(key))],
      [`duplicate ${key}`, edit(params => params.append(key, params.get(key)))],
    )
  }
}

for (const [key, bad] of [
  ['challenge', 'a'.repeat(42)], ['challenge', '+'.repeat(43)], ['uuid', 'NOT-A-UUID'],
  ['mode', 'signup'], ['redirectTarget', 'web'], ['surface', 'other'], ['signInStarted', '0'],
]) invalidGrokLoginUrls.push([`invalid ${key}`, inner(params => params.set(key, bad))])
