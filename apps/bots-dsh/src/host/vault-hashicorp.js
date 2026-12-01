// Kept only so saved HashiCorp Vault mappings stay readable for deletion (RFC 0034, 2026-12-01). The provider left the Vault.
export const hashicorp = 'hashicorp-vault'
export const validHashicorpConnection = value => typeof value === 'string' && /^hv:[a-f0-9]{32}$/.test(value) && value.length === 35
const segments = value => value.split('/').every(part => part !== '' && part !== '.' && part !== '..')
export const validHashicorpMount = value => typeof value === 'string' && /^[A-Za-z0-9_.-][A-Za-z0-9_./-]{0,127}$/.test(value)
  && !/[^A-Za-z0-9_./-]/.test(value) && segments(value)
export const validHashicorpField = value => typeof value === 'string' && value.length >= 1 && value.length <= 128 && !value.includes('\0')
export const validHashicorpPath = (mount, path) => validHashicorpMount(mount) && typeof path === 'string' && path.length <= 400
  && path.isWellFormed() && !path.startsWith('-') && !path.includes('\0') && segments(path) && JSON.stringify([mount, path]).length <= 512

export function hashicorpItem(item) {
  if (typeof item !== 'string' || item.length > 512) return
  try {
    const parts = JSON.parse(item)
    if (Array.isArray(parts) && parts.length === 2 && validHashicorpPath(...parts) && JSON.stringify(parts) === item) return parts
  } catch {}
}
