// Keep this rule in step with acp-dsh/src/host/login.js.
/* eslint-disable no-control-regex -- Reject controls in sign-in links. */
const GROK_DEVICE_URLS = ['accounts.x.ai/oauth2/device']
const GROK_USER_CODE = /^[A-Z0-9-]{4,64}$/

export function isGrokSignInUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\p{Cc}#\\]/u.test(value)) return false
  // Check the printed authority and path before URL parsing can normalize them.
  const address = /^https:\/\/([^/?]+)(\/[^?]*)/i.exec(value)
  if (!address || !GROK_DEVICE_URLS.includes(address[1].toLowerCase() + address[2])) return false
  try {
    const { search, searchParams } = new URL(value)
    return !search || (searchParams.size === 1
      && GROK_USER_CODE.test(searchParams.get('user_code') ?? ''))
  } catch {
    return false
  }
}
