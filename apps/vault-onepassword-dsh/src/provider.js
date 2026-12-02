import { createOnePassword } from './adapter.js'

export const name = 'vault-onepassword-service'
export const inject = ['secretSources']

export function apply(ctx, _config, { sdk } = {}) {
  const service = ctx.get('secretSources')
  if (typeof service.checkToken !== 'function') return
  const unregister = service.register('onepassword-service', createOnePassword(service.config, { sdk }))
  ctx.effect(() => unregister)
}
