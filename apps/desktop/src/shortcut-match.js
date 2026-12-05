// Layout-aware and AltGr-safe keyboard shortcut matching for focused child views and
// non-macOS window shortcuts.
const FUNCTION_CODE = /^F([1-9]|1[0-2])$/

export function isAltGrInput(input, platform = process.platform) {
  if (!input) return false
  if (input.key === 'AltGraph') return true
  if (Array.isArray(input.modifiers) && input.modifiers.some(m => String(m).toLowerCase() === 'altgraph')) return true
  return platform !== 'darwin' && Boolean(input.control) && Boolean(input.alt) && !input.meta
    && !FUNCTION_CODE.test(typeof input.code === 'string' ? input.code : '')
}

function matchesSurfaceLetter(input, letter, fallbackCode) {
  const key = typeof input.key === 'string' ? input.key.toLowerCase() : ''
  if (/^[a-z]$/.test(key)) return key === letter
  return input.code === fallbackCode
}

/**
 * Matches non-macOS Ctrl+W inside a focused window or Bot browser WebContentsView so the host
 * can close an active overlay or focused pane cleanly without hijacking AZERTY Ctrl+Z or AltGr.
 */
export function isNonDarwinCloseShortcut(input, platform = process.platform) {
  if (platform === 'darwin') return false
  if (!input || input.type !== 'keyDown' || input.isComposing || input.isAutoRepeat) return false
  if (isAltGrInput(input, platform)) return false
  if (!input.control || input.meta || input.alt || input.shift) return false
  return matchesSurfaceLetter(input, 'w', 'KeyW')
}
