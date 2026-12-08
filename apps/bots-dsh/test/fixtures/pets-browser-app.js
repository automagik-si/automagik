// Real Settings, card and studio layers with a synthetic pet library.
import { createElement as h, Fragment } from 'react'
import { SHELL_CSS } from '../../src/client/styles.js'
import { CHARACTER_SELECT_CSS } from '../../src/client/character-select.js'
import { PET_CSS } from '../../src/client/pet.js'
import { TITLE_HEADER_CSS } from '../../src/client/title-header.js'
import { SETTINGS_CARD_CSS, SettingsCard, setSettingsPages, settingsTarget } from '../../src/client/settings-card.js'
import { CONNECTORS_PAGE_CSS } from '../../src/client/connectors-page.js'
import { PAGE_ICONS, PageBoundary, SettingsDialog, SettingsPage } from '../../src/client/settings.js'
import { allThemes, themeCss } from '../../src/client/themes.js'

const { createRoot } = window.nativeSeeds['react-dom/client']
const style = document.createElement('style')
style.textContent = SHELL_CSS + CHARACTER_SELECT_CSS + PET_CSS + SETTINGS_CARD_CSS + CONNECTORS_PAGE_CSS + themeCss(allThemes().deepseek) + TITLE_HEADER_CSS
document.head.append(style)
setSettingsPages({ PAGE_ICONS, PageBoundary, SettingsPage })

const roster = { bots: [], rooms: [], byId: {}, roomsById: {}, prefs: {} }
const actions = {
  pets: async () => [{ source: 'team', id: 'test-pal', name: 'Test Pal', made: true, version: 2, sleep: true, rev: 'r1' }],
  closeSettings: () => { window.closes++ },
  openSettings() {},
  pluginSettings: () => [],
}
const root = createRoot(document.getElementById('root'))
window.closes = 0
window.mount = ({ view }) => root.render(h(Fragment, null,
  view === 'dialog' ? h(SettingsDialog, { page: 'pets', roster, actions, useUpdate: () => undefined })
    : h('div', { style: { width: 560 } }, h(SettingsCard, {
      target: settingsTarget({ page: 'pets' }, roster), roster, actions, startOpen: true,
    }))))
