import { createBitwardenSecrets } from './adapter.js'
import { runBws } from './run.js'
import { ensureManagedCli } from '@automagik/vault-dsh/clis/ensure'

export const name = 'vault-bitwarden-secrets'
export const inject = ['secretSources']

export async function apply(ctx, _config, { ensure = ensureManagedCli, run = runBws } = {}) {
  const service = ctx.get('secretSources')
  const controller = new AbortController()
  let unregister
  ctx.effect(() => () => {
    controller.abort()
    return unregister?.()
  })
  const installed = await ensure('bws', { signal: controller.signal })
  if (controller.signal.aborted) return
  if (!installed.ok) throw new Error(installed.code)
  const runManaged = (args, limits) => run(args, { ...limits, launch: installed.launch })
  unregister = service.register('bitwarden-secrets', createBitwardenSecrets(service.config, { managed: true, run: runManaged }))
}
