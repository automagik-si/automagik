import { CompanionStep } from './companion.js'
import { TeamStep } from './team.js'
import { INK_CSS } from './companion-art.js'
import { ONBOARD_CSS } from './onboard-css.js'
import { ConnectAiStep } from './connect-ai.js'
import { MIGRATE_CSS, MigrateStep } from './migrate.js'
import { STAGE_CSS } from './octopus.js'
import { announceStep } from './stage.js'
import { TERMINAL_CSS } from './terminal.js'
import { CLAY_ART_CSS } from './vendor/clay-art.js'
import { PRODUCT_LOCKUP_CSS } from './product-lockup.js'
import { installVeil } from './veil.js'
import { installLocale } from './i18n.js'
import { ACP_CSS, installAcpSection } from './acp-agents.js'
import { installOfficialInstall, installPowerSettings } from './power-shortcut.js'
import { startCloudRenewal } from './cloud-renew.js'

// Automagik's onboarding on DSH's settings.onboarding slot. The shell mounts one step at a
// time, in order; these come ahead of DSH's own welcome-notice (-100) and deepseek-official
// (0): create your companion, grow your team, then (with the Omni plugins and Omni on the
// team) the channels plugin's omni-connect (-250), the move from another tool (-230), then
// Connect AI.
const STEPS = [
  { id: 'omni-companion', order: -300, component: CompanionStep },
  { id: 'omni-team', order: -270, component: TeamStep },
  { id: 'omni-migrate', order: -230, component: MigrateStep },
  { id: 'omni-connect-ai', order: -200, component: ConnectAiStep },
]

function installStyles() {
  const style = document.createElement('style')
  style.dataset.omniAi = ''
  style.textContent = STAGE_CSS + ONBOARD_CSS + INK_CSS + CLAY_ART_CSS + PRODUCT_LOCKUP_CSS + TERMINAL_CSS + ACP_CSS + MIGRATE_CSS
  document.head.append(style)
  return () => style.remove()
}

export function apply(ctx) {
  // DSH activates the client entries before mounting the workspace. Cover it here, even if
  // slots and locale have yet to arrive, and wait for them only to register the steps.
  ctx.effect(installStyles, 'omni-ai: stage styles')
  ctx.effect(() => installVeil(), 'omni-ai: the table over DSH\'s first frame')
  ctx.inject(['slots', 'locale'], scope => {
    scope.effect(() => installLocale(scope.get('locale')), 'omni-ai: team step copy')
    // ui-settings declares the slot in its own apply, which may run after this one.
    for (const step of STEPS) {
      scope.effect(() => announceStep(step.id), `omni-ai: ${step.id} on the rail`)
      scope.slots.inject('settings.onboarding', () => scope.slots.register({ name: 'settings.onboarding', id: step.id, order: step.order }, step.component))
    }
    scope.effect(() => installAcpSection(scope), 'omni-ai: Claude Code and Codex in Settings')
  })
  // Each built-in Bot's power in its own settings, when the Bot team runs here.
  ctx.effect(() => installPowerSettings(), "omni-ai: power in each Bot's settings")
  ctx.effect(() => installOfficialInstall(), 'omni-ai: Omni and Genie install on the Apps page')
  ctx.effect(() => startCloudRenewal(), 'omni-ai: Cloud session renewal (contracts v2)')
}
