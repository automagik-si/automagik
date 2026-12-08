import { byId } from './dom.js?v=152e5618'

const pages = {
  home: async () => (await import('./overview.js?v=152e5618')).mountHome(),
  models: async () => (await import('./models.js?v=152e5618')).mountModels(),
  benchmarks: async () => (await import('./benchmarks.js?v=152e5618')).mountBenchmarks(),
  recipes: async () => (await import('./recipes.js?v=152e5618')).mountRecipes(),
  calculator: async () => (await import('./calculator.js?v=152e5618')).mountCalculator(),
  open: async () => (await import('./overview.js?v=152e5618')).mountOpenBooks(),
}

// The same key theme.js reads in the head before the first paint.
export const THEME_KEY = 'alexandria-theme'

// The Night / Day switch in the header. In Night it shows a warm sun and offers Day; in Day it
// shows a cool crescent and offers Night. The choice is kept for the next visit.
function mountThemeSwitch() {
  const button = byId('theme-switch')
  if (!button) return
  const root = document.documentElement
  const show = () => {
    const now = root.dataset.theme === 'day' ? 'day' : 'night'
    const next = now === 'day' ? 'Night' : 'Day'
    button.dataset.modeNow = now
    button.setAttribute('aria-label', `Switch to ${next} theme`)
    byId('theme-switch-label').textContent = next
  }
  button.addEventListener('click', () => {
    const next = root.dataset.theme === 'day' ? 'night' : 'day'
    root.dataset.theme = next
    try {
      localStorage.setItem(THEME_KEY, next)
    } catch {
      // Storage is blocked: the theme still changes for this page.
    }
    show()
  })
  show()
}

function mountNavMenus() {
  const menus = [...document.querySelectorAll('details.nav-menu')]
  if (!menus.length) return
  document.addEventListener('click', event => {
    for (const menu of menus) {
      if (menu.open && !menu.contains(event.target)) menu.open = false
    }
  })
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return
    for (const menu of menus) {
      if (menu.open) {
        menu.open = false
        menu.querySelector('summary')?.focus()
      }
    }
  })
}

mountThemeSwitch()
mountNavMenus()
const page = byId('main').dataset.alexPage
pages[page]().catch(() => {
  const status = byId(`${page}-status`) ?? byId('feed-status')
  if (!status) return
  status.textContent = 'This page could not load its bundled data. Reload the page to try again.'
  status.hidden = false
})
