import { hydrateFeedsWithMeta } from './catalogs.js?v=156dcf17'
import { byId, renderLiveMetricsBadge } from './dom.js?v=156dcf17'

export function mountRefresh(load, render, describe, { alertId, hydrateSpecs, bundledTimestamp } = {}) {
  const refresh = byId('refresh-feeds')
  const status = byId('feed-status')
  const liveHost = byId('live-metrics-status')
  const alertEl = alertId ? byId(alertId) : null
  let current
  let manualFresh = false

  async function update(fresh) {
    if (fresh) manualFresh = true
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
      const ts = typeof bundledTimestamp === 'function' ? bundledTimestamp(current) : null
      if (liveHost && !fresh) renderLiveMetricsBadge(liveHost, { source: 'bundled', timestampUtc: ts })
      if (alertEl) {
        alertEl.textContent = ''
        alertEl.hidden = true
      }
      if (!fresh && hydrateSpecs) {
        const isSingle = typeof hydrateSpecs.feed === 'string' && typeof hydrateSpecs.valid === 'function'
        const specs = isSingle ? { __single__: hydrateSpecs } : hydrateSpecs
        hydrateFeedsWithMeta(specs).then(res => {
          if (!res || manualFresh || !current) return
          const merged = isSingle ? res.data.__single__ : { ...current, ...res.data }
          if (!merged) return
          try {
            render(merged)
            current = merged
            status.textContent = `Live Public Metrics DB · ${describe(current)}`
            if (liveHost) {
              renderLiveMetricsBadge(liveHost, { source: 'live', timestampUtc: res.meta.timestampUtc })
            }
          } catch {
            if (current) render(current)
          }
        }).catch(() => {})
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
