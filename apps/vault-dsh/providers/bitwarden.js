import { createVault } from '../src/bw/adapter.js'
import { createBitwardenRunner, sweepBitwardenScratch } from '../src/bw/connect.js'
import { ensureCli } from '../src/clis/install.js'

export const name = 'vault-bitwarden'
export const inject = ['secretSources']

export async function apply(ctx, _config, { ensure = ensureCli, create = createVault, sweep = sweepBitwardenScratch, run: child, start } = {}) {
  const service = ctx.get('secretSources')
  const controller = new AbortController()
  let unregister
  ctx.effect(() => () => {
    controller.abort()
    return unregister?.()
  })
  const installed = await ensure('bw', { signal: controller.signal })
  if (controller.signal.aborted) return
  if (!installed.ok) throw new Error(installed.code)
  await sweep()
  if (controller.signal.aborted) return
  const run = createBitwardenRunner({ launch: installed.launch, bridge: () => service.bitwardenStorage, run: child, start })
  unregister = service.register('bitwarden', create(service.config, { run, managed: true }))
}
