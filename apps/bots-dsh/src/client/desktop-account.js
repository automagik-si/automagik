import { createElement as h, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDownIcon, SignInIcon } from './icons.js'
import { t } from './i18n.js'
import { updatePopoverPlacement } from './sidebar.js'

const ACCOUNT_URL = 'https://id.automagik.si/account'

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

function Avatar({ name, picture }) {
  const [failed, setFailed] = useState(false)
  const initials = name?.trim().split(/\s+/u).slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase() || 'A'
  return h('span', { className: 'bt-desk-account-avatar', 'aria-hidden': true },
    picture && !failed
      ? h('img', { src: picture, alt: '', referrerPolicy: 'no-referrer', onError: () => setFailed(true) })
      : initials)
}

function AccountMenu({ id, name, domain, status, trigger, busy, reason, signOut, close }) {
  const menu = useRef(null)
  useLayoutEffect(() => {
    const place = () => {
      const rect = trigger.current?.getBoundingClientRect()
      if (!rect) return
      const viewport = window.visualViewport
      const top = viewport?.offsetTop ?? 0
      const height = window.innerHeight
      const box = updatePopoverPlacement(rect, {
        width: viewport?.width ?? window.innerWidth, height,
        top, bottom: viewport ? top + viewport.height : height, left: viewport?.offsetLeft,
      })
      Object.assign(menu.current.style, {
        left: `${box.left}px`, top: box.top === undefined ? '' : `${box.top}px`,
        bottom: box.bottom === undefined ? '' : `${box.bottom}px`,
        maxWidth: `${box.maxWidth}px`, maxHeight: `${box.maxHeight}px`,
      })
    }
    place()
    window.addEventListener('resize', place)
    window.visualViewport?.addEventListener('resize', place)
    window.visualViewport?.addEventListener('scroll', place)
    menu.current.querySelector('[role="menuitem"]').focus()
    return () => {
      window.removeEventListener('resize', place)
      window.visualViewport?.removeEventListener('resize', place)
      window.visualViewport?.removeEventListener('scroll', place)
    }
  }, [trigger])
  const dismiss = useCallback(() => { close(); trigger.current?.focus() }, [close, trigger])
  useEffect(() => {
    const outside = event => {
      if (!menu.current?.contains(event.target) && !trigger.current?.contains(event.target)) close()
    }
    const escape = event => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      dismiss()
    }
    document.addEventListener('click', outside, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('click', outside, true)
      document.removeEventListener('keydown', escape, true)
    }
  }, [close, dismiss, trigger])

  const onKeyDown = event => {
    if (event.key === 'Tab') {
      dismiss()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    const items = [...menu.current.querySelectorAll('[role="menuitem"]:not([disabled])')]
    const current = items.indexOf(document.activeElement)
    const step = event.key === 'ArrowUp' ? -1 : 1
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + step + items.length) % items.length
    items[index]?.focus()
  }

  return createPortal(h('div', {
    className: 'bt-menu bt-desk-account-menu', ref: menu, id, role: 'menu',
    'aria-label': t('Automagik ID'), onKeyDown,
  },
  h('div', { className: 'bt-desk-account-header' },
    h('strong', { className: 'bt-desk-account-line', title: name }, name),
    domain ? h('span', { className: 'bt-desk-account-domain bt-desk-account-line', title: domain }, domain) : null,
    status.secureStore?.secure === false ? h('div', { className: 'bt-desk-account-note' }, t('This session ends when you close the app.')) : null),
  h('a', {
    className: 'bt-desk-account-link', role: 'menuitem', tabIndex: -1, onClick: dismiss,
    href: httpsUrl(status.accountUrl) ?? ACCOUNT_URL, target: '_blank', rel: 'noopener noreferrer',
  }, t('Manage account')),
  h('button', { type: 'button', role: 'menuitem', tabIndex: -1, disabled: busy, 'aria-busy': busy || undefined, onClick: signOut },
    busy ? t('Signing out…') : t('Sign out')),
  reason ? h('span', { className: 'bt-desk-account-note', role: 'status' }, t(reason)) : null), document.body)
}

function SignedIn({ status, busy, reason, signOut }) {
  const [open, setOpen] = useState(false)
  const trigger = useRef(null)
  const id = useId()
  const name = status.name || t('Automagik ID')
  const picture = httpsUrl(status.picture)
  const domain = status.verifiedDomain
  const close = useCallback(() => setOpen(false), [])
  return h('div', { className: 'bt-desk-account' },
    h('button', {
      type: 'button', className: 'bt-desk-account-row', ref: trigger, title: name,
      'aria-label': name, 'aria-haspopup': 'menu', 'aria-expanded': open, 'aria-controls': open ? id : undefined,
      onClick: () => setOpen(value => !value),
      onKeyDown: event => { if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true) } },
    },
    h(Avatar, { key: picture, picture, name: status.name }),
    h('span', { className: 'bt-desk-account-copy' },
      h('span', { className: 'bt-desk-account-line' }, name),
      domain ? h('span', { className: 'bt-desk-account-domain bt-desk-account-line', title: t('Verified domain: {domain}', { domain }) }, domain) : null),
    h('span', { className: 'bt-desk-account-chevron' }, h(ChevronDownIcon))),
    open ? h(AccountMenu, { id, name, domain, status, trigger, busy, reason, signOut, close }) : null)
}

function AccountControl({ bridge, status }) {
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

  if (status.signedIn === true) return h(SignedIn, {
    status, busy: pending === 'signOut', signOut: () => run('signOut'),
    reason: failure?.action === 'signOut' ? failure.text : null,
  })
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
  return bridge && status?.enabled === true ? h(AccountControl, { bridge, status }) : null
}

export const DESKTOP_ACCOUNT_CSS = `
.bt-desk-account{width:100%;min-width:0;grid-column:1/-1}
.bt-desk-account-row{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-height:36px;padding:4px 8px;border:1px solid var(--bt-line-2);border-radius:12px;background:var(--bt-card);color:var(--bt-ink);font:600 12px/16px var(--bt-font);text-align:left;cursor:pointer}
.bt-desk-account-sign-in{background:color-mix(in srgb,var(--bt-accent) 8%,var(--bt-card));color:var(--bt-accent);border-color:color-mix(in srgb,var(--bt-accent) 25%,transparent)}
.bt-desk-account-row:hover:not(:disabled),.bt-desk-account-row[aria-expanded=true]{background:var(--bt-hover)}
.bt-desk-account-row:disabled,.bt-desk-account-menu button:disabled{cursor:default;opacity:.65}
.bt-desk-account-row:focus-visible,.bt-desk-account-menu [role=menuitem]:focus-visible{outline:3px solid var(--st-ring,var(--bt-accent));outline-offset:2px}
.bt-desk-account-row>svg,.bt-desk-account-chevron{flex:none}
.bt-desk-account-chevron{display:flex;color:var(--bt-ink-2)}
.bt-desk-account-copy{display:block;flex:1;min-width:0}
.bt-desk-account-line{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-desk-account-avatar{display:grid;place-items:center;flex:none;width:26px;height:26px;overflow:hidden;border-radius:50%;background:var(--bt-hover);color:var(--bt-ink)}
.bt-desk-account-avatar img{width:100%;height:100%;object-fit:cover}
.bt-desk-account-domain,.bt-desk-account-hint,.bt-desk-account-note{color:var(--bt-ink-2);font:400 11px/15px var(--bt-font)}
.bt-desk-account-hint{padding:2px 8px 0}
.bt-menu.bt-desk-account-menu{width:280px;min-width:0;overflow:auto;background:var(--st-paper,var(--bt-card))}
.bt-desk-account-header{min-width:0;padding:6px 8px;border-bottom:1px solid var(--bt-line);color:var(--bt-ink);font-size:13px}
.bt-desk-account-header .bt-desk-account-note{margin-top:4px}
.bt-desk-account-menu>.bt-desk-account-note{padding:4px 8px}
.bt-desk-account-link{display:flex;align-items:center;min-height:30px;padding:6px 8px;box-sizing:border-box;border-radius:6px;color:var(--bt-accent);font:inherit;font-size:13px;line-height:18px;text-decoration:none}
.bt-desk-account-link:hover{background:var(--bt-hover)}
[class*="_collapsed"] .bt-desk-account-row{width:36px;max-width:100%;margin:auto;padding:0;justify-content:center}
[class*="_collapsed"] .bt-desk-account :is(.bt-desk-account-copy,.bt-desk-account-chevron,.bt-desk-account-hint){display:none}
`
