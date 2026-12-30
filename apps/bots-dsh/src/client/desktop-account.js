import { createElement as h, useEffect, useState } from 'react'
import { SignInIcon } from './icons.js'
import { t } from './i18n.js'

const ACCOUNT_URL = 'https://id.automagik.si/account'

// The Desktop's Automagik ID sign-in. Signed out, it is one button above Channels. Signed in, the
// person and their account's actions are in the bar's one settings row (sidebar.js AccountLauncher).

/** The Desktop's display-only account status. A pushed status wins over the initial read. */
export function useDesktopAccount(fallback) {
  const bridge = globalThis.omniDesktop?.account ?? fallback ?? null
  const [snapshot, setSnapshot] = useState(null)
  useEffect(() => {
    if (!bridge) return undefined
    let live = true
    let heard = false
    const off = bridge.subscribe(status => {
      heard = true
      if (live) setSnapshot({ bridge, status })
    })
    bridge.status().then(status => {
      if (live && !heard) setSnapshot({ bridge, status })
    }, () => {})
    return () => { live = false; off?.() }
  }, [bridge])
  return { bridge, status: bridge && snapshot?.bridge === bridge ? snapshot.status : null }
}

function httpsUrl(value) {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value)) return null
  const url = URL.parse(value)
  return url?.protocol === 'https:' && !url.username && !url.password ? url.href : null
}

export function Avatar({ name, picture }) {
  const [failed, setFailed] = useState(false)
  const initials = name?.trim().split(/\s+/u).slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase() || 'A'
  return h('span', { className: 'bt-desk-account-avatar', 'aria-hidden': true },
    picture && !failed
      ? h('img', { src: picture, alt: '', referrerPolicy: 'no-referrer', onError: () => setFailed(true) })
      : initials)
}

/** What Automagik ID calls a person who gave no name (apps/id admission.ts): not a name to show. */
const NO_NAME = 'Automagik user'

/**
 * The signed-in person as the bar shows them, or null when nobody is signed in: `name` is their
 * name, else their address; `detail` is a second line that adds something to it.
 */
export function personOf(status) {
  if (status?.enabled !== true || status.signedIn !== true) return null
  const given = typeof status.name === 'string' ? status.name.trim() : ''
  const named = given !== '' && given !== NO_NAME ? given : null
  const domain = status.verifiedDomain || null
  const name = named ?? status.email ?? t('My account')
  return {
    name, domain, picture: httpsUrl(status.picture),
    detail: named ? domain ?? status.email ?? null : status.email ? null : domain,
    // A session no secure store keeps ends with the app.
    temporary: status.secureStore?.secure === false,
    accountUrl: httpsUrl(status.accountUrl) ?? ACCOUNT_URL,
  }
}

/** One sign-in or sign-out at a time, with its progress and why the last one failed. */
export function useAccountActions(bridge) {
  const [pending, setPending] = useState(null)
  const [failure, setFailure] = useState(null)
  const run = async action => {
    if (pending) return
    setPending(action)
    setFailure(null)
    const fallback = action === 'signIn' ? t('Sign-in failed. Try again.') : t('Sign-out failed. Try again.')
    try {
      // The preload checks user activation before invoking IPC. Make the call here,
      // in the click handler, before awaiting anything.
      const result = await bridge[action]()
      if (!result?.ok && !result?.cancelled) setFailure({ action, text: result?.reason || fallback })
    } catch (error) {
      setFailure({ action, text: error?.reason || fallback })
    } finally {
      setPending(null)
    }
  }
  return { pending, failure, run }
}

function SignIn({ bridge, status }) {
  const { pending, failure, run } = useAccountActions(bridge)
  const busy = pending === 'signIn'
  const label = busy ? t('Signing in…') : t('Sign in with Automagik ID')
  const reason = failure?.action === 'signIn' ? failure.text : status.reason
  return h('div', { className: 'bt-desk-account' },
    h('button', {
      type: 'button', className: 'bt-desk-account-row bt-desk-account-sign-in', title: label,
      'aria-label': label, 'aria-busy': busy || undefined, disabled: pending !== null, onClick: () => run('signIn'),
    }, h(SignInIcon), h('span', { className: 'bt-desk-account-copy bt-desk-account-line' }, label)),
    reason ? h('div', { className: 'bt-desk-account-hint bt-desk-account-line', role: 'status', title: t(reason) }, t(reason)) : null)
}

export function DesktopAccount() {
  const { bridge, status } = useDesktopAccount()
  return bridge && status?.enabled === true && status.signedIn !== true ? h(SignIn, { bridge, status }) : null
}

export const DESKTOP_ACCOUNT_CSS = `
.bt-desk-account{width:100%;min-width:0;grid-column:1/-1}
.bt-desk-account-row{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-height:36px;padding:4px 8px;border:1px solid var(--bt-line-2);border-radius:12px;background:var(--bt-card);color:var(--bt-ink);font:600 12px/16px var(--bt-font);text-align:left;cursor:pointer}
.bt-desk-account-sign-in{background:color-mix(in srgb,var(--bt-accent) 8%,var(--bt-card));color:var(--bt-accent);border-color:color-mix(in srgb,var(--bt-accent) 25%,transparent)}
.bt-desk-account-row:hover:not(:disabled){background:var(--bt-hover)}
.bt-desk-account-row:disabled{cursor:default;opacity:.65}
.bt-desk-account-row:focus-visible{outline:3px solid var(--st-ring,var(--bt-accent));outline-offset:2px}
.bt-desk-account-row>svg{flex:none}
.bt-desk-account-copy{display:block;flex:1;min-width:0}
.bt-desk-account-line{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-desk-account-avatar{display:grid;place-items:center;flex:none;width:26px;height:26px;overflow:hidden;border-radius:50%;background:var(--bt-hover);color:var(--bt-ink)}
.bt-desk-account-avatar img{width:100%;height:100%;object-fit:cover}
.bt-desk-account-hint{padding:2px 8px 0}
[class*="_collapsed"] .bt-desk-account-row{width:36px;max-width:100%;margin:auto;padding:0;justify-content:center}
[class*="_collapsed"] .bt-desk-account :is(.bt-desk-account-copy,.bt-desk-account-hint){display:none}
`
