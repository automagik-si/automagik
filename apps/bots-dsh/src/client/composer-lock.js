// The composer lock (header.js's agent switch, cells.js's Remote Hermes history): a leaf module,
// so both can use it without importing each other.

// The conversation pane a header node belongs to: the nearest ancestor holding the content of
// this Session, never the whole document, so a split pane on another chat stays usable.
export function paneOf(node, sessionId) {
  for (let at = node?.parentElement; at; at = at.parentElement) {
    const content = [...at.querySelectorAll('[data-conversation-content][data-conversation-session]')]
      .find(item => item.dataset.conversationSession === sessionId)
    if (content !== undefined) return content
  }
  return undefined
}

// Locks the composer cards in `pane`, again whenever DSH draws one anew, and puts `placeholder`
// (when given) on the pane alone. `busy: false` is a lock that is no work in progress (a read-only
// view). Returns the release.
export function lockComposer(pane, placeholder, { busy = true } = {}) {
  const apply = () => {
    for (const card of pane.querySelectorAll('[data-composer-card]')) {
      // React drops a boolean inert; the empty string sets the attribute (browser-pane.js).
      if (card.getAttribute('inert') !== '') card.setAttribute('inert', '')
      if (busy && card.getAttribute('aria-busy') !== 'true') card.setAttribute('aria-busy', 'true')
    }
  }
  apply()
  if (placeholder !== undefined) pane.style.setProperty('--bt-placeholder', JSON.stringify(placeholder))
  const Observer = pane.ownerDocument?.defaultView?.MutationObserver ?? globalThis.MutationObserver
  const observer = typeof Observer === 'function' ? new Observer(apply) : undefined
  observer?.observe(pane, { childList: true, subtree: true })
  return () => {
    observer?.disconnect()
    for (const card of pane.querySelectorAll('[data-composer-card]')) {
      card.removeAttribute('inert')
      if (busy) card.removeAttribute('aria-busy')
    }
    if (placeholder !== undefined) pane.style.removeProperty('--bt-placeholder')
  }
}
