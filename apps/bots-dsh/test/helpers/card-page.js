import { renderVaultSettings } from '../fixtures/vault-settings-render.mjs'

export function cardPage({ call, beforeRender }) {
  const page = async () => {
    const roster = { byId: {}, bots: [], ...await call('state') }
    await beforeRender?.(roster)
    const settings = renderVaultSettings({ roster, call,
      after: async operation => {
        const result = await operation
        Object.assign(roster, await call('state'))
        return result
      },
      run: async operation => { try { await operation; return true } catch { return false } },
    })
    await settings.ready()
    return settings
  }
  return page
}
