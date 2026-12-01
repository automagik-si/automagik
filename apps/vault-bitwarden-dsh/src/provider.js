import { createVault } from './adapter.js'
import { createBitwardenRunner } from './connect.js'
import { sweepBitwardenScratch } from '@automagik/vault-dsh/scratch'
import { ensureManagedCli } from '@automagik/vault-dsh/clis/ensure'

export const name = 'vault-bitwarden'
export const inject = ['secretSources']

export async function apply(ctx, _config, { ensure = ensureManagedCli, create = createVault, sweep = sweepBitwardenScratch, run: child, start } = {}) {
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
