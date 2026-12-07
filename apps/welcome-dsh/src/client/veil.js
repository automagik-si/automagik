import { call } from './api.js'

// DSH mounts onboarding after the Sessions have loaded and the main one is blank. The
// welcome's table covers the workspace in the meantime and lifts when a dialog is up, when
// the host confirms both steps are done, or after VEIL_MS if onboarding never mounts.
export const VEIL_MS = 5000
const FADE_MS = 200
const HINT = 'automagik.welcome.onboarded:'
const hintKey = scope => HINT + (scope.location?.pathname ?? '')
const dialogSelector = '[aria-modal="true"]'

function hasOnboardingHint(scope) {
  try { return scope.localStorage?.getItem(hintKey(scope)) === '1' } catch { return false }
}

// This browser hint only controls startup paint. The host flags still gate the actual steps.
export function rememberOnboarding(state, scope = globalThis) {
  const done = state?.companionDone === true && state?.teamDone === true
  if (scope.omniDesktop === undefined) {
    try {
      if (done) scope.localStorage?.setItem(hintKey(scope), '1')
      else scope.localStorage?.removeItem(hintKey(scope))
    } catch {}
  }
  return done
}

export function installVeil({ doc = globalThis.document, scope = globalThis, request = call, wait = VEIL_MS, observe = (target, onChange) => {
  const observer = new MutationObserver(onChange)
  observer.observe(target, { childList: true, subtree: true, attributeFilter: ['aria-modal'] })
  return () => observer.disconnect()
} } = {}) {
  if (doc?.body == null) return () => {}
  const dialogUp = () => doc.querySelector(dialogSelector) !== null
  // Electron uses its existing veil on every load. A browser with a confirmed hint skips
  // it immediately and still rechecks state, so a reset clears the hint for the next load.
  let lift = () => {}
  let dispose = () => {}
  if (!dialogUp() && (scope.omniDesktop !== undefined || !hasOnboardingHint(scope))) {
    const veil = doc.createElement('div')
    veil.className = 'oai-overlay oai-veil'
    veil.setAttribute('aria-hidden', 'true')
    doc.body.append(veil)
    let removal
    const stop = observe(doc.body, () => { if (dialogUp()) lift() })
    const timer = setTimeout(() => lift(), wait)
    lift = () => {
      if (removal !== undefined) return
      stop()
      clearTimeout(timer)
      veil.classList.add('oai-veil-out')
      removal = setTimeout(() => veil.remove(), FADE_MS)
    }
    dispose = () => {
      stop()
      clearTimeout(timer)
      clearTimeout(removal)
      veil.remove()
    }
  }
  let active = true
  request('state').then(state => {
    if (active && rememberOnboarding(state, scope)) lift()
  }, () => { if (active) lift() })
  return () => { active = false; dispose() }
}
