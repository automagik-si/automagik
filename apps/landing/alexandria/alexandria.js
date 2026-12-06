import { byId } from './dom.js'

const pages = {
  home: async () => (await import('./overview.js')).mountHome(),
  models: async () => (await import('./models.js')).mountModels(),
  benchmarks: async () => (await import('./benchmarks.js')).mountBenchmarks(),
  calculator: async () => (await import('./calculator.js')).mountCalculator(),
  open: async () => (await import('./overview.js')).mountOpenBooks(),
}

const page = byId('main').dataset.alexPage
pages[page]().catch(() => {
  const status = byId(`${page}-status`) ?? byId('feed-status')
  if (!status) return
  status.textContent = 'This page could not load its bundled data. Reload the page to try again.'
  status.hidden = false
})
