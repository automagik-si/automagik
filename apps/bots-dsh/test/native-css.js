// Evaluate only the shipped module metadata. Asset URLs are irrelevant to layout.
import { runInNewContext } from 'node:vm'

export function nativeCss(bundle) {
  const sheets = []
  const load = entry => {
    for (const style of Object.values(entry.meta?.().stylesheets ?? {})) {
      sheets.push(style.text({ asset: () => '' }))
    }
  }
  runInNewContext(bundle, { window: { __ModuleLoader__: { load } } })
  return sheets
}
