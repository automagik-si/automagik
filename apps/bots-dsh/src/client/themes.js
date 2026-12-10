import { RETIREMENT_ROOTS } from './hermes-retirement-css.js'
import { ACCENT_INKS, INKS, isHex, luminance } from './inks.js'
import { SHAPES, markupCache, maskCache } from './characters.js'
import { createSource } from './sources.js'
import { CLAY_CSS, CLAY_DARK, CLAY_LIGHT, clayShellTokens } from './clay.js'
import { STAGE_CSS, STAGE_DARK, STAGE_LIGHT, stageShellTokens } from './stage.js'

// -------------------------------------------------------------------------
// Themes. A theme names eight colors per mode; every `--bt-*` variable and the shell
// tokens derive from them, so a registered theme recolors the whole team UI.

const THEME_KEYS = ['bg', 'sidebar', 'bubble', 'card', 'text', 'user', 'userText', 'accent']
const THEMES = {
  // Automagik's look, direction C (stage.js): the team on a coloured stage, a flat cream
  // bench, hairlines and one lift; cyan is Omni and the Bots, magenta is you. The id stays
  // `deepseek` so saved choices keep it.
  deepseek: { label: 'Automagik', light: STAGE_LIGHT, dark: STAGE_DARK, css: STAGE_CSS, shell: stageShellTokens },
  // The earlier clay (clay.js): everything a bevelled piece of modelling clay.
  clay: { label: 'Clay', light: CLAY_LIGHT, dark: CLAY_DARK, css: CLAY_CSS, shell: clayShellTokens },
  mono: {
    label: 'Mono',
    light: { bg: '#ffffff', sidebar: '#f9f9f9', bubble: '#f0f0f0', card: '#ffffff', text: '#0d0d0d', user: '#0d0d0d', userText: '#ffffff', accent: '#0d0d0d' },
    dark: { bg: '#0f0f0f', sidebar: '#171717', bubble: '#242424', card: '#1c1c1c', text: '#f4f4f4', user: '#f4f4f4', userText: '#0f0f0f', accent: '#f4f4f4' },
  },
  paper: {
    label: 'Paper',
    light: { bg: '#faf9f5', sidebar: '#f3f0e8', bubble: '#ebe7dc', card: '#ffffff', text: '#1f1e1b', user: '#2b2a26', userText: '#faf9f5', accent: '#d97757' },
    dark: { bg: '#1f1e1b', sidebar: '#262521', bubble: '#34322d', card: '#2a2925', text: '#f3f0e8', user: '#f3f0e8', userText: '#1f1e1b', accent: '#e08a6d' },
  },
  moonlight: {
    label: 'Moonlight',
    light: { bg: '#f7f9fc', sidebar: '#eef2f8', bubble: '#e5ebf5', card: '#ffffff', text: '#121826', user: '#1e3a8a', userText: '#ffffff', accent: '#1e86ff' },
    dark: { bg: '#0b1020', sidebar: '#10172a', bubble: '#1a2340', card: '#141c33', text: '#e8edf7', user: '#3b6fd8', userText: '#ffffff', accent: '#4f9dff' },
  },
}
// Text on the accent: near-black or white, whichever has the higher WCAG contrast.
// (L + .05)² > 1.05 × (L(#141414) + .05) is "dark ink reads better".
const DARK_INK = '#141414'
const accentInk = accent => ((luminance(accent) + 0.05) ** 2 > 1.05 * (luminance(DARK_INK) + 0.05) ? DARK_INK : '#ffffff')
const rgba = (hex, alpha) => `rgba(${[1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16)).join(',')},${alpha})`
function themeVars(mode, dark, accent = mode.accent) {
  return {
    '--retirement-card': mode.card, '--retirement-bg': mode.bg, '--retirement-line': rgba(mode.text, 0.08), '--retirement-line-2': rgba(mode.text, 0.15),
    '--retirement-accent-ink': accentInk(accent), '--retirement-dialog': '24px', '--retirement-menu': '14px',
    '--retirement-warning': dark ? '#f4cc7e' : '#945e06', '--retirement-dot': dark ? '#f4bb43' : '#e39a1f',
    '--bt-ink': mode.text, '--bt-ink-2': rgba(mode.text, 0.6), '--bt-ink-3': rgba(mode.text, 0.36),
    '--bt-bubble': mode.bubble, '--bt-sidebar': mode.sidebar, '--bt-main': mode.bg, '--bt-card': mode.card,
    '--bt-line': rgba(mode.text, 0.08), '--bt-line-2': rgba(mode.text, 0.15),
    '--bt-hover': dark ? 'rgba(160,160,160,.12)' : 'rgba(119,119,119,.09)',
    '--bt-active': dark ? 'rgba(160,160,160,.2)' : 'rgba(119,119,119,.17)',
    '--bt-accent': accent, '--bt-accent-ink': accentInk(accent),
    '--bt-user': mode.user, '--bt-user-ink': mode.userText,
    '--bt-tag-bg': rgba(mode.text, dark ? 0.09 : 0.06), '--bt-tag-ink': rgba(mode.text, 0.58),
  }
}
const declarations = vars => Object.entries(vars).map(([name, value]) => `${name}:${value}`).join(';')
// A preset accent is saved as its light value; in dark mode it takes the preset's dark
// value, as Bot names do, so Charcoal does not vanish on a dark background. A custom
// accent is the same in both modes. A preset is matched the way Settings marks it.
const darkAccent = (accent) => {
  const ink = ACCENT_INKS.find(id => INKS[id][0] === accent)
  return ink === undefined ? accent : INKS[ink][1]
}
// `html body` outranks the base sheet's `body` rules without !important.
// A theme with its own sheet (the clay) takes a chosen accent as its cyan piece too.
const accentPieces = (theme, accent) => (theme.css && accent ? `
html body{--clay-cyan:color-mix(in srgb,${accent} 50%,#fff);--clay-cyan-ink:color-mix(in srgb,${accent} 35%,#000);--st-cyan:var(--clay-cyan);--st-cyan-ink:var(--clay-cyan-ink)}
html body[data-ds-dark-theme]{--clay-cyan:color-mix(in srgb,${darkAccent(accent)} 70%,#000);--clay-cyan-ink:color-mix(in srgb,${darkAccent(accent)} 20%,#fff);--st-cyan:var(--clay-cyan);--st-cyan-ink:var(--clay-cyan-ink)}` : '')
// Other themes publish their own colors on the body. Give the affected surfaces
// the Stage aliases they use, leaving any token supplied by that theme inherited.
const retirementAliases = theme => {
  // The muted ink is set on the surfaces themselves for every theme, Stage too: the landing page
  // is generated from the Stage tokens, so this one stays out of them.
  const muted = `html body ${RETIREMENT_ROOTS}{--retirement-muted:${rgba(theme.light.text, .72)}}
html body[data-ds-dark-theme] ${RETIREMENT_ROOTS}{--retirement-muted:${rgba(theme.dark.text, .72)}}`
  if (theme === THEMES.deepseek) return muted
  const clay = theme === THEMES.clay
  const aliases = {
    '--st-paper': 'var(--retirement-card)', '--st-raised': 'var(--bt-sidebar)', '--st-sunk': clay ? 'var(--clay-niche)' : 'var(--retirement-bg)',
    '--st-line': 'var(--retirement-line)', '--st-line-2': 'var(--retirement-line-2)',
    '--st-ring': clay ? 'var(--clay-ring)' : 'var(--bt-accent)',
    '--st-stage': clay ? 'linear-gradient(170deg,var(--clay-cyan),var(--clay-lilac),var(--clay-pink))' : 'linear-gradient(170deg,var(--bt-sidebar),var(--bt-bubble))',
    '--st-ok': 'var(--bt-green)', '--st-bad': 'var(--bt-danger)', '--st-warn': 'var(--retirement-warning)', '--st-warndot': 'var(--retirement-dot)',
    '--st-cyan': clay ? 'var(--clay-cyan)' : 'var(--bt-accent)', '--st-cyan-ink': clay ? 'var(--clay-cyan-ink)' : 'var(--retirement-accent-ink)',
    '--st-lilac': clay ? 'var(--clay-lilac)' : 'var(--bt-active)', '--st-lilac-ink': clay ? 'var(--clay-lilac-ink)' : 'var(--bt-ink)',
    '--st-lift': clay ? '0 10px 28px var(--clay-cast)' : 'var(--shadow-window,var(--bt-glass-shadow))',
    '--st-clay': clay ? '0 2px 8px var(--clay-cast)' : 'var(--bt-glass-shadow)',
    '--st-hollow': clay ? 'inset 0 2px 8px var(--clay-cast)' : 'var(--bt-glass-shadow)',
    '--st-r-dialog': 'var(--retirement-dialog)', '--st-r-menu': 'var(--retirement-menu)',
    '--bt-head-font': 'Fredoka,var(--bt-font)',
  }
  const provided = new Set([...String(theme.css ?? '').matchAll(/(--[\w-]+)\s*:/g)].map(match => match[1]))
  const missing = Object.fromEntries(Object.entries(aliases).filter(([token]) => !provided.has(token)))
  return `${muted}
html body ${RETIREMENT_ROOTS}{${declarations(missing)}}`
}
export const themeCss = (theme, accent) => `html body{${declarations(themeVars(theme.light, false, accent ?? theme.light.accent))}}
html body[data-ds-dark-theme]{${declarations(themeVars(theme.dark, true, darkAccent(accent) ?? theme.dark.accent))}}
${theme.css ?? ''}${accentPieces(theme, accent)}${retirementAliases(theme)}`
// DSH paints its own surfaces (the running "Deep diving" line, the stop and send buttons,
// its pages) from one blue scale; each step is drawn from the theme's accent instead, the
// light steps toward white and the dark ones toward black.
const SCALE = [[50, 8], [100, 14], [200, 22], [300, 36], [400, 62], [450, 82], [500, 100], [600, -20], [800, -55], [900, -70]]
const step = (accent, amount) => (amount === 100 ? accent : amount > 0 ? `color-mix(in srgb, ${accent} ${amount}%, white)` : `color-mix(in srgb, ${accent} ${100 + amount}%, black)`)
const accentScale = (lightAccent, darkAccent) => Object.fromEntries(SCALE.map(([name, amount]) => [`--dsw-static-deepseek-${name}`, { light: step(lightAccent, amount), dark: step(darkAccent, amount) }]))

export const shellTokens = ({ light, dark, shell }, accent) => ({
  ...(typeof shell === 'function' ? shell({ light, dark }) : {}),
  ...accentScale(accent ?? light.accent, darkAccent(accent) ?? dark.accent),
  '--dsw-alias-label-deep-diving': { light: `color-mix(in srgb, ${accent ?? light.accent} 78%, ${light.text})`, dark: `color-mix(in srgb, ${darkAccent(accent) ?? dark.accent} 82%, ${dark.text})` },
  '--dsw-alias-label-deep-diving-shimmer': { light: `color-mix(in srgb, ${accent ?? light.accent} 35%, ${light.bg})`, dark: `color-mix(in srgb, ${darkAccent(accent) ?? dark.accent} 45%, ${dark.bg})` },
  '--dsw-alias-bg-base': { light: light.bg, dark: dark.bg },
  '--dsw-specific-sidebar-fill': { light: light.sidebar, dark: dark.sidebar },
  '--dsw-specific-input-major': { light: light.bg, dark: dark.sidebar },
  '--dsw-alias-label-primary': { light: light.text, dark: dark.text },
  '--dsw-alias-label-secondary': { light: rgba(light.text, 0.74), dark: rgba(dark.text, 0.74) },
  '--dsw-alias-label-tertiary': { light: rgba(light.text, 0.6), dark: rgba(dark.text, 0.6) },
})

// Other plugins add character shapes and themes through `window.dshBot`, or queue
// calls on `window.omniUiQueue` before this plugin loads. A shape draws only its
// body; the eyes are cut out where `eyes.at` says, so it gets every state motion free.
const customThemes = {}
export const registry = createSource(0)
const isPoint = point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite)
export function registerShape(id, shape) {
  if (typeof id !== 'string' || !/^[a-z][\w-]{0,31}$/.test(id)) throw new Error('Shape ids are lowercase words')
  if (typeof shape?.body !== 'function' || typeof shape.body('#000') !== 'string') throw new Error('A shape needs body(paint) returning SVG markup')
  const at = shape.eyes?.at
  if (!Array.isArray(at) || at.length !== 2 || !at.every(isPoint)) throw new Error('A shape needs eyes.at: two [x, y] points')
  const size = Number.isFinite(shape.size) && shape.size > 0 ? shape.size : 100
  const pick = (key, fallback) => (Number.isFinite(shape.eyes[key]) ? shape.eyes[key] : fallback)
  const eyes = at.map(([x, y]) => [x, y, pick('w', size * 0.1), pick('h', size * 0.23), pick('tilt', -27)])
  const previous = SHAPES[id]
  SHAPES[id] = {
    label: String(shape.label ?? id),
    size,
    body: shape.body,
    eyes,
    ...(typeof shape.wrap === 'string' ? { wrap: shape.wrap } : {}),
  }
  const refresh = () => {
    markupCache.clear()
    maskCache.delete(id)
    registry.set(value => value + 1)
  }
  refresh()
  return () => {
    if (previous) SHAPES[id] = previous
    else delete SHAPES[id]
    refresh()
  }
}
export function registerTheme(id, theme) {
  if (typeof id !== 'string' || !/^[a-z][\w-]{0,31}$/.test(id)) throw new Error('Theme ids are lowercase words')
  for (const mode of ['light', 'dark']) {
    for (const key of THEME_KEYS) if (!isHex(theme?.[mode]?.[key])) throw new Error(`Theme ${mode}.${key} must be a #rrggbb color`)
  }
  const previous = customThemes[id]
  customThemes[id] = { label: String(theme.label ?? id), light: theme.light, dark: theme.dark, css: typeof theme.css === 'string' ? theme.css : '' }
  registry.set(value => value + 1)
  return () => {
    if (previous) customThemes[id] = previous
    else delete customThemes[id]
    registry.set(value => value + 1)
  }
}
export const allThemes = () => ({ ...THEMES, ...customThemes })

// How chat messages are drawn; a value the plugin does not know reads as the default.
// A width is a percent of the column: the bubbles' in either layout, the text's in the
// flat one.
export const MESSAGE_WIDTH = { min: 50, max: 100, step: 5 }
const percent = (value, initial) => (Number.isInteger(value) && value >= MESSAGE_WIDTH.min && value <= MESSAGE_WIDTH.max ? value : initial)
export const layoutOf = prefs => (prefs?.layout === 'flat' ? 'flat' : 'bubble')
export const thinkingShown = prefs => prefs?.thinking === true
export const widthOf = prefs => percent(prefs?.width, 80)
export const flatWidthOf = prefs => percent(prefs?.flatWidth, 100)
