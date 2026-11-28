// The package can apply without Vault. Only the dependent child imports its provider.
export const name = 'vault-bitwarden-dsh'

export function apply(ctx) {
  ctx.plugin({
    name: 'vault-bitwarden-waiting',
    inject: ['secretSources'],
    async apply(waiting) {
      const provider = waiting.plugin(await import('@automagik/vault-dsh/bitwarden'))
      await provider.await()
    },
  })
}
