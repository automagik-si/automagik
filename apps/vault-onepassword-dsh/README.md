# 1Password

Connect a service account and import selected secrets. This plugin needs Vault
installed and on. Use a read-only 1Password service account scoped to the vaults
you want to import. Only items with a password or a credential are listed.

Imported copies stay in the encrypted secret store after you sign out. To delete
the copies from a source, open **Settings › Secrets › Imported secrets** and
select **Remove**.

The release tarball bundles the 1Password SDK and its WASM core. The SDK runs in
a worker that verifies the installed SDK files before loading them.
