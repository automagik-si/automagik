// Kept only so saved Windows Credential Manager mappings stay readable for deletion (RFC 0034, 2026-12-01). The provider left the Vault.
export const windowsCredential = 'windows-credential'
export const windowsConnection = 'current-user'
const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
export const windowsTarget = target => typeof target === 'string' && target.length >= 4 && target.length <= 256
  && target.isWellFormed() && !unsafe.test(target) && !target.includes('*')
  && !target.toUpperCase().startsWith('AUTOMAGIK-VAULT:')

// Include invariant lower- and upper-case matching as a conservative approximation of ordinal ignore-case.
export const mentionsWindowsTarget = (text, target) => text.toLowerCase().includes(target.toLowerCase())
  || text.toUpperCase().includes(target.toUpperCase())
