// Kept only so saved Proton Pass mappings stay readable for deletion (RFC 0034, 2026-12-01). The provider left the Vault.
export const protonPass = 'proton-pass'
export const validProtonItem = item => typeof item === 'string' && item.length === 177
  && /^[A-Za-z0-9_-]{86}==\/[A-Za-z0-9_-]{86}==$/.test(item)
export const PROTON_FIELDS = new Set(['username', 'email', 'password', 'note', 'cardholder_name', 'number',
  'verification_number', 'expiration_date', 'pin', 'ssid', 'private_key'])
