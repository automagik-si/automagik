// agy's own local sign-in page (agy 1.5.31, checked 2026-12-15): asked to sign in over ACP
// (`authenticate` with `oauth-personal`), agy no longer hands its browser opener Google's link.
// It hands it `http://127.0.0.1:<port>/onboarding?login=true&acpOnboarding=1` (1.6.3, checked
// 2026-12-29, with `&useWebSocket=false` after it), a page its own
// local server serves on this computer, whose "Continue with Google" button calls that server's
// `Login` RPC; only then does agy hand the opener Google's link. The app shows no page of agy's:
// when the stand-in opener hands over that exact page (isAgyOnboardingUrl), acp-dsh presses the
// button itself (pressAgyOnboarding) and waits for Google's link as before, which must still pass
// isSignInUrl (agents.js) to be shown. Nothing but that loopback address is ever contacted, and
// nothing it answers is kept, logged or shown: the page's CSRF token is used once, for that call.
//
// agy gives the page's token only to a page load: a request marked as a script's
// (`Sec-Fetch-Mode: cors`, which fetch() always adds) gets the page with an empty token. So the
// page is read with node:http, as a plain GET with no such header.
import { request } from 'node:http'

// The page agy hands over: 127.0.0.1 (the host agy names), an explicit port of 1024 or above, the
// `/onboarding` path and a query that starts with these two. agy adds flags of its own after them
// (1.6.3 adds `useWebSocket=false`, and refusing it left the sign-in with no link), so up to eight
// plain `name=word` pairs may follow: nothing encoded, no address, no fragment. The page is only
// ever read from this computer, whatever flags it carries.
const ONBOARDING = /^http:\/\/(127\.0\.0\.1):(\d{4,5})\/onboarding\?login=true&acpOnboarding=1(?:&[A-Za-z][A-Za-z0-9_]{0,31}=[A-Za-z0-9_-]{0,32}){0,8}$/
// The page's own token for its RPCs (`window.__APP_CONFIG__ = { …, "csrfToken": "<uuid>", … }`).
const CSRF = /"csrfToken"\s*:\s*"([A-Za-z0-9_-]{8,128})"/
// What the page's button calls: the language server's Login RPC, Connect JSON, no parameters
// (a personal Google account, as `oauth-personal` asks).
export const AGY_LOGIN_RPC = '/exa.language_server_pb.LanguageServerService/Login'
const PAGE_LIMIT = 64 * 1024
/** Why an attempt ended when agy handed over an address this version does not know (login.js's causes). */
export const UNKNOWN_LINK_CAUSE = 'sign-in link not known'
const PAGE_MS = 5_000

/**
 * Whether `value` is agy's own local sign-in page, as its opener is handed it.
 * @param {unknown} value
 */
export function isAgyOnboardingUrl(value) {
  if (typeof value !== 'string' || value.length > 512) return false
  const match = ONBOARDING.exec(value)
  if (!match) return false
  const port = Number(match[2])
  return port >= 1024 && port <= 65535
}

const failure = word => Object.assign(new Error(`agy's sign-in page: ${word}`), { word })

// The page, at most PAGE_LIMIT bytes of it, by a plain GET on 127.0.0.1 (no Sec-Fetch header, no
// compression asked), within `ms`; only a 200 with no content encoding is read.
function readPage(port, path, { signal, ms }) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', signal, timeout: ms,
      headers: { accept: 'text/html', 'cache-control': 'no-store' } }, (res) => {
      if (res.statusCode !== 200 || res.headers['content-encoding'] !== undefined) {
        res.resume()
        reject(failure('page'))
        return
      }
      const chunks = []
      let size = 0
      res.on('data', (chunk) => {
        chunks.push(chunk)
        size += chunk.length
        if (size >= PAGE_LIMIT) res.destroy()
      })
      res.on('close', () => resolve(Buffer.concat(chunks).subarray(0, PAGE_LIMIT).toString('utf8')))
      res.on('error', () => reject(failure('page')))
    })
    req.on('timeout', () => req.destroy(failure('page')))
    req.on('error', () => reject(failure('page')))
    req.end()
  })
}

/**
 * Presses "Continue with Google" on agy's local sign-in page `url` (isAgyOnboardingUrl): reads
 * the page's CSRF token, then calls its Login RPC on the same loopback origin. The call stays
 * open while agy waits for the person (it answers when the sign-in ends), so it is not awaited:
 * this resolves once the call is sent, and `signal` ends it with the attempt. Rejects with an
 * Error whose `word` is a fixed class (`not-onboarding`, `page`, `no-token`), never with what
 * the page said.
 * @param {string} url
 * @param {{ signal?: AbortSignal, pageMs?: number }} [options]
 */
export async function pressAgyOnboarding(url, { signal, pageMs = PAGE_MS } = {}) {
  if (!isAgyOnboardingUrl(url)) throw failure('not-onboarding')
  const { port, pathname, search, origin } = new URL(url)
  let text = await readPage(Number(port), `${pathname}${search}`, { signal, ms: pageMs })
  const token = CSRF.exec(text)?.[1]
  text = undefined
  if (token === undefined) throw failure('no-token')
  if (signal?.aborted) throw failure('page')
  // Not awaited: agy answers it only when the sign-in ends, and the call stays open until then
  // (or until `signal` ends the attempt), as the page's own does. Its answer is never read.
  const body = '{}'
  const req = request({ host: '127.0.0.1', port: Number(port), path: AGY_LOGIN_RPC, method: 'POST', signal,
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-codeium-csrf-token': token, origin } },
  res => res.resume())
  req.on('error', () => {})
  req.end(body)
}
