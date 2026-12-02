// The package can apply without Vault. Only the dependent child imports its provider.
export const name = 'vault-onepassword-dsh'

export function apply(ctx, config, { sdk } = {}) {
  ctx.plugin({
    name: 'vault-onepassword-waiting',
    inject: ['secretSources'],
    async apply(waiting) {
      const { name, inject, apply } = await import('./src/provider.js')
      const provider = waiting.plugin({ name, inject, apply: child => apply(child, config, { sdk }) })
      await provider.await()
    },
  })
}
