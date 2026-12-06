/* Discreet bottom-right Privacy & AI notice.
   Zero cookies, zero backdrop, zero scroll lock, zero external requests.
   Dismissal is stored strictly in localStorage under automagik_privacy_notice_v1. */
(function () {
  'use strict'
  var KEY = 'automagik_privacy_notice_v1'
  var SVG_NS = 'http://www.w3.org/2000/svg'

  function isDismissed() {
    try {
      return window.localStorage.getItem(KEY) === '1'
    } catch (_) {
      return false
    }
  }

  function rememberDismissed() {
    try {
      window.localStorage.setItem(KEY, '1')
    } catch (_) {
      // Storage may be blocked in restricted browsing modes; dismiss for this view anyway.
    }
  }

  function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  }

  function isPrivacyPage() {
    var path = window.location && window.location.pathname ? window.location.pathname : ''
    return path === '/privacy' || path === '/privacy/' || path === '/privacy/index.html'
  }

  function createShieldIcon() {
    var svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('class', 'privacy-toast-icon')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('width', '16')
    svg.setAttribute('height', '16')
    svg.setAttribute('aria-hidden', 'true')
    svg.setAttribute('focusable', 'false')

    var path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', 'M12 3.2 19 6v5.4c0 4.4-3 7.8-7 9.4-4-1.6-7-5-7-9.4V6l7-2.8z')
    svg.appendChild(path)
    return svg
  }

  function mount(options) {
    if (typeof document === 'undefined' || !document.body) return null
    if (document.querySelector('[data-privacy-toast]')) return document.querySelector('[data-privacy-toast]')
    if (isDismissed()) return null

    var opts = options || {}
    var policyHref = typeof opts.policyHref === 'string' && opts.policyHref ? opts.policyHref : '/privacy/'

    var toast = document.createElement('aside')
    toast.className = 'privacy-toast'
    toast.setAttribute('data-privacy-toast', '')
    toast.setAttribute('role', 'region')
    toast.setAttribute('aria-label', 'Privacy & AI notice')

    var head = document.createElement('div')
    head.className = 'privacy-toast-head'

    var titleWrap = document.createElement('div')
    titleWrap.className = 'privacy-toast-title-wrap'
    titleWrap.appendChild(createShieldIcon())

    var title = document.createElement('span')
    title.className = 'privacy-toast-title'
    title.textContent = 'Privacy & AI'
    titleWrap.appendChild(title)
    head.appendChild(titleWrap)

    var closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'privacy-toast-close'
    closeBtn.setAttribute('aria-label', 'Dismiss privacy notice')
    closeBtn.textContent = '\u00d7'
    head.appendChild(closeBtn)

    var copy = document.createElement('p')
    copy.className = 'privacy-toast-copy'
    copy.textContent =
      'No ad or tracking cookies \u2014 only essential sign-in cookies when you log in. ' +
      "We don't sell data or train on your chats, and AI assistants are clearly labeled."

    var foot = document.createElement('div')
    foot.className = 'privacy-toast-foot'

    if (!isPrivacyPage()) {
      var link = document.createElement('a')
      link.className = 'privacy-toast-link'
      link.href = policyHref
      link.textContent = 'Privacy policy'
      foot.appendChild(link)
    } else {
      foot.className = 'privacy-toast-foot is-solo'
    }

    var okBtn = document.createElement('button')
    okBtn.type = 'button'
    okBtn.className = 'privacy-toast-ok'
    okBtn.textContent = 'Got it'
    foot.appendChild(okBtn)

    toast.appendChild(head)
    toast.appendChild(copy)
    toast.appendChild(foot)

    function restoreFocus() {
      var target = document.getElementById('main') || document.body
      if (!target || typeof target.focus !== 'function') return
      if (!target.hasAttribute('tabindex')) {
        target.setAttribute('tabindex', '-1')
        target.addEventListener(
          'blur',
          function () {
            target.removeAttribute('tabindex')
          },
          { once: true }
        )
      }
      try {
        target.focus({ preventScroll: true })
      } catch (_) {
        target.focus()
      }
    }

    var dismissed = false
    function dismiss() {
      if (dismissed) return
      dismissed = true
      var hadFocus = toast.contains(document.activeElement)
      rememberDismissed()
      if (hadFocus) restoreFocus()
      if (prefersReducedMotion()) {
        toast.remove()
        return
      }
      toast.classList.add('is-leaving')
      var done = false
      function cleanup() {
        if (done) return
        done = true
        toast.remove()
      }
      toast.addEventListener('transitionend', cleanup, { once: true })
      window.setTimeout(cleanup, 240)
    }

    closeBtn.addEventListener('click', dismiss)
    okBtn.addEventListener('click', dismiss)
    toast.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && toast.contains(document.activeElement)) {
        event.stopPropagation()
        dismiss()
      }
    })

    // Mount inside [data-family-page] when present so the family drawer marks the toast inert
    // along with the rest of the page; fall back to document.body on standalone sibling pages.
    var host = document.querySelector('[data-family-page]') || document.body
    host.appendChild(toast)
    return toast
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { mount() }, { once: true })
  } else {
    mount()
  }
})()
