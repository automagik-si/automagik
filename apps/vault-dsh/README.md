# Vault for DeepSeek Harness

Vault provides the encrypted store. Bitwarden, Bitwarden Secrets Manager and 1Password are separate plugins that connect to it. In Automagik, turn on Vault before choosing a provider in Settings → Plugins.

Bitwarden: see [its README](../vault-bitwarden-dsh/README.md).

Bitwarden Secrets Manager: see [its README](../vault-bitwarden-secrets-dsh/README.md).

1Password: see [its README](../vault-onepassword-dsh/README.md).

1Password, HashiCorp Vault, Proton Pass, Secret Service (GNOME Keyring), macOS Keychain and Windows Credential Manager are
not part of this package. Each can return as its own provider plugin. Mappings saved with them in an earlier version stay
listed in Settings › Secrets as unavailable until you delete them; a Bot cannot use them.

The host-only `secretSources` v1 service provides `status`, `unlock`, `lock`, `read`,
`listItems` and `prepareQuit`. The `providers` property lists the registered providers.
`status()` defaults to Bitwarden, and `status({ provider })` checks the named provider.
Run `bun run harness` to install the pinned test harness and `bun run test` to run the
fake-CLI tests.

The subpath exports `./run`, `./lifecycle`, `./keychain`, `./scratch`, `./secrets-manager-token`, `./clis/ensure` and `./clis/versions` exist for `@automagik/vault-bitwarden-dsh` and `@automagik/vault-bitwarden-secrets-dsh` at the same version. They are not a stable API.
