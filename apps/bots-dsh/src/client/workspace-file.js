// Opening a file of a Session's workspace in DSH's right column, for other plugins
// (omni.openWorkspaceFile). The address is DSH's own `dsh-resource://file/session/…` grammar
// (@deepseek-ai/dsh-util-workspace-path sessionFileAddress), so the column's document preview
// claims it and reloads it when the file changes. Only a relative path inside the workspace is
// accepted: no absolute or drive path, no `..`, no control characters.

const PREFIX = 'dsh-resource://file/session/'
const CONTROL = /[\u0000-\u001f\u007f]/

// As DSH encodes a segment: component-encoded, with `:` kept literal.
const encodeSegment = segment => encodeURIComponent(segment).replace(/%3A/gi, ':')

/**
 * The address of a workspace-relative file read through one Session.
 * @param {string} sessionId - the Session whose workspace resolves the path.
 * @param {string} relPath - a path relative to that workspace, `/` or `\` separated.
 * @returns {string | null} the address, or null when either input is refused.
 */
export function sessionFileAddress(sessionId, relPath) {
  if (typeof sessionId !== 'string' || sessionId === '' || CONTROL.test(sessionId)) return null
  if (typeof relPath !== 'string' || CONTROL.test(relPath)) return null
  const path = relPath.replace(/\\/g, '/')
  if (path.startsWith('/')) return null
  const segments = path.split('/').filter(segment => segment !== '' && segment !== '.')
  if (segments.length === 0 || segments.includes('..')) return null
  // A drive is refused on the first segment kept, so `./C:/x` is refused as `C:/x` is; a colon
  // later in the path is an ordinary file name character.
  if (/^[A-Za-z]:/.test(segments[0])) return null
  try {
    return `${PREFIX}${encodeSegment(sessionId)}/${segments.map(encodeSegment).join('/')}`
  } catch {
    // A lone surrogate cannot be encoded.
    return null
  }
}

/**
 * openWorkspaceFile for the right column that `sidebar()` returns while the surface is up.
 * The opener answers true once the column took the address, and false, without throwing, for a
 * refused input, no column, or a column that would not open it.
 * @param {() => { openResource?: Function } | null | undefined} sidebar
 */
export function workspaceFileOpener(sidebar) {
  return function openWorkspaceFile(sessionId, relPath, options) {
    const address = sessionFileAddress(sessionId, relPath)
    if (address === null) return false
    let column
    try { column = sidebar() } catch { return false }
    if (typeof column?.openResource !== 'function') return false
    try {
      column.openResource(address, options)
      return true
    } catch {
      return false
    }
  }
}
