// The package can apply without Vault. Only the dependent child imports its provider.
export const name = 'vault-bitwarden-secrets-dsh'

export function apply(ctx) {
  ctx.plugin({
    name: 'vault-bitwarden-secrets-waiting',
    inject: ['secretSources'],
    async apply(waiting) {
      const provider = waiting.plugin(await import('@automagik/vault-dsh/bitwarden-secrets'))
      await provider.await()
    },
  })
}
