import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { runInNewContext } from 'node:vm'

// Extract the token plugin's real serializer and verifier. The optional login
// ledger, device metadata and Host transport are outside the cookie contract.
export function browserAuth(source) {
  const start = source.indexOf('//#region lib/types/browser-auth.js')
  const end = source.indexOf('//#endregion', start)
  if (start < 0 || end < start) throw new Error('Missing BrowserAuth in the pinned authentication plugin')
  const BrowserAuth = runInNewContext(`${source.slice(start, end)}\nBrowserAuth`, {
    Buffer, URL, Headers, Date, createHash, createHmac, randomBytes, timingSafeEqual,
    process: { env: process.env },
    credentialKey: (namespace, key) => `${namespace}:${key}`,
    BROWSER_DEVICE_HINTS: '', readBrowserDeviceDetails: () => ({ kind: 'desktop' }),
  })
  return new BrowserAuth({}, randomBytes(32), 30)
}
