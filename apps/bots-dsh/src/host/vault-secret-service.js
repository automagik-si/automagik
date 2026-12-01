// Kept only so saved Secret Service mappings stay readable for deletion (RFC 0034, 2026-12-01). The provider left the Vault.
export const GNOME_PROVIDER_ID = 'secret-service'
export const secretServiceCreated = created => typeof created === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(created)
  && BigInt(created) <= 0xffffffffffffffffn

export function secretServiceItem(item) {
  if (typeof item !== 'string' || item.length > 512) return
  try {
    const parts = JSON.parse(item)
    if (!Array.isArray(parts) || parts.length !== 3 || JSON.stringify(parts) !== item) return
    const [path, created, digest] = parts
    if (typeof path === 'string' && /^\/org\/freedesktop\/secrets\/collection\/[A-Za-z0-9_]+\/[A-Za-z0-9_]+$/.test(path)
      && secretServiceCreated(created) && typeof digest === 'string' && /^[a-f0-9]{32}$/.test(digest)) return parts
  } catch {}
}
