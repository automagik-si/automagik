import { ensureCli } from './install.js'

// The one CLI entry a provider package may call. Only the cancellation signal crosses: the pins, the Bitwarden
// package lock and every other ensureCli option stay Vault's own (tests reach them through install.js).
export function ensureManagedCli(id, { signal } = {}) {
  return ensureCli(id, { signal })
}
