// The Plugins page owns navigation, activation and configuration.
export function vaultClient({ createElement: h }) {
  const packages = [
    ['@automagik/vault-dsh', 'Vault'],
    ['@automagik/vault-bitwarden-dsh', 'Bitwarden'],
    ['@automagik/vault-bitwarden-secrets-dsh', 'Bitwarden Secrets Manager'],
    ['@automagik/vault-onepassword-dsh', '1Password'],
  ]
  function Vaults({ openPackage }) {
    return h('ul', null, ...packages.map(([name, label]) =>
      h('li', { key: name }, h('button', { type: 'button', onClick: () => openPackage(name) }, label))))
  }
  return {
    inject: ['slots'],
    apply(ctx) {
      ctx.slots.inject('plugins.tab', () => ctx.slots.register({
        name: 'plugins.tab', id: 'automagik-vault', label: () => 'Password vaults',
      }, Vaults))
    },
  }
}
