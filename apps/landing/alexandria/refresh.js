import { byId } from './dom.js?v=280fc226'

export function mountRefresh(load, render, describe, { alertId } = {}) {
  const refresh = byId('refresh-feeds')
  const status = byId('feed-status')
  const alertEl = alertId ? byId(alertId) : null
  let current

  async function update(fresh) {
    refresh.disabled = true
    if (fresh) status.textContent = 'Checking GitHub for updated receipts…'
    try {
      const next = await load(fresh)
      try {
        render(next)
      } catch (error) {
        if (current) render(current)
        throw error
      }
      current = next
      const source = fresh ? 'GitHub catalogs' : 'Bundled catalogs'
      status.textContent = `${source} · ${describe(current)}`
      if (alertEl) {
        alertEl.textContent = ''
        alertEl.hidden = true
      }
    } catch {
      const message = current
        ? 'GitHub refresh unavailable. The current catalogs are still in use.'
        : 'Bundled catalogs could not be loaded. Reload the page or try refreshing from GitHub.'
      status.textContent = message
      if (alertEl && !current) {
        alertEl.textContent = message
        alertEl.hidden = false
      }
    } finally {
      refresh.disabled = false
    }
  }

  refresh.addEventListener('click', () => update(true))
  return update(false)
}
