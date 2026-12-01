// Kept only so saved macOS Keychain mappings stay readable for deletion (RFC 0034, 2026-12-01). The provider left the Vault.
export const keychain = 'macos-keychain'
export const keychainConnection = 'login-keychain'

const login = '/Library/Keychains/login.keychain-db'
// oxlint-disable-next-line eslint(no-control-regex) -- C0 and C1 are forbidden in an identity.
const forbiddenName = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u
const validName = value => typeof value === 'string' && value.length >= 1 && value.length <= 128
  && value.isWellFormed() && !forbiddenName.test(value)

export function keychainItem(item) {
  if (typeof item !== 'string' || item.length > 512) return
  try {
    const parts = JSON.parse(item)
    if (!Array.isArray(parts) || parts.length !== 3) return
    const [path, service, account] = parts
    if (typeof path === 'string' && path.isWellFormed() && !path.includes('\0') && path.startsWith('/') && path.endsWith(login)
      && validName(service) && validName(account) && JSON.stringify(parts) === item) return parts
  } catch {}
}
