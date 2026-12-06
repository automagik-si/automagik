import { byId } from './dom.js'

export function mountRefresh(load, render, describe) {
  const refresh = byId('refresh-feeds')
  const status = byId('feed-status')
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
      status.textContent = `${fresh ? 'GitHub catalogs' : 'Bundled catalogs'} · ${describe(current)}`
    } catch {
      status.textContent = current
        ? 'GitHub refresh unavailable. The current catalogs are still in use.'
        : 'Bundled catalogs could not be loaded. Reload the page or try refreshing from GitHub.'
    } finally {
      refresh.disabled = false
    }
  }

  refresh.addEventListener('click', () => update(true))
  return update(false)
}
