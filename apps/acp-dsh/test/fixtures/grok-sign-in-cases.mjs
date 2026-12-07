import { readFileSync } from 'node:fs'

export const grokLoginOutput = readFileSync(new URL(
  './grok-login-device-auth-stderr-1.0.104.redacted.txt', import.meta.url,
), 'utf8')
export const grokLoginUrl = grokLoginOutput.match(/https:\/\/\S+/)[0]
export const grokUserCode = grokLoginOutput.match(/^  ([A-Z0-9-]{4,64})$/m)[1]
export const grokLoginUrlWithoutCode = grokLoginUrl.split('?')[0]

const oldRedirect = '/loginDeepControl?challenge=M0fakeChallenge-000000000000000000000000000'
  + '&uuid=00000000-0000-4000-8000-000000000000&mode=login&redirectTarget=cli'
  + '&surface=grok-build&signInStarted=1'
export const cursorLoginUrl = 'https://cursor.com/api/auth/login?'
  + new URLSearchParams({ redirect_uri: oldRedirect, force_authkit: '1' })
const withQuery = query => `${grokLoginUrlWithoutCode}?${query}`
const linkWithCredentials = new URL(grokLoginUrl)
linkWithCredentials.username = 'ada'

export const invalidGrokLoginUrls = [
  ['Cursor sign-in', cursorLoginUrl],
  ['wrong scheme', grokLoginUrl.replace('https:', 'http:')],
  ['wrong host', grokLoginUrl.replace('accounts.x.ai', 'auth.x.ai')],
  ['wrong path', grokLoginUrl.replace('/oauth2/device', '/oauth2/other')],
  ['normalized path', grokLoginUrl.replace('/oauth2/', '/other/../oauth2/')],
  ['port', grokLoginUrl.replace('accounts.x.ai', 'accounts.x.ai:8443')],
  ['default port', grokLoginUrl.replace('accounts.x.ai', 'accounts.x.ai:443')],
  ['credentials', linkWithCredentials.href],
  ['empty credentials', grokLoginUrl.replace('accounts.x.ai', '@accounts.x.ai')],
  ['fragment', grokLoginUrl + '#'],
  ['whitespace', grokLoginUrl + '\n'],
  ['control', grokLoginUrl + '\u0000'],
  ['length', grokLoginUrl + '0'.repeat(2048)],
  ['extra key', grokLoginUrl + '&extra=1'],
  ['wrong key', withQuery(`code=${grokUserCode}`)],
  ['duplicate key', grokLoginUrl + `&user_code=${grokUserCode}`],
  ['empty code', withQuery('user_code=')],
  ['short code', withQuery('user_code=ABC')],
  ['long code', withQuery(`user_code=${'A'.repeat(65)}`)],
  ['lowercase code', withQuery(`user_code=${grokUserCode.toLowerCase()}`)],
  ['control in code', grokLoginUrl + '%0A'],
]
