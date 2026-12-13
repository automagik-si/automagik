// Omni's welcome and Connect AI for DeepSeek Harness. The browser half (client.js) draws
// the onboarding steps; this host half keeps their done flags in the plugin's own
// settings entry, finds the AIs this computer has, and turns them on and off through
// DSH's settings, credentials and plugin manager. It adds no provider code: every sign-in
// is DSH's own (Claude: pi-ai's Pro/Max sign-in or an Anthropic key).
import z from '@deepseek-ai/schemastery'
import { watchRestart } from './src/host/restart.js'
import { watchBusy } from './src/host/busy.js'
import { install } from './src/host/endpoint.js'
import { createReleases } from './src/host/release-resolve.js'

export const name = 'omni-ai'
// `connection` serves the plugin's /api/omni-ai route to the browser.
export const inject = ['settings', 'credentials', 'connection']

// Live (volatile) fields, so ctx.settings can write them into the profile patch.
export const Config = z.object({
  companionDone: z.boolean().volatile(),
  teamDone: z.boolean().volatile(),
  companionName: z.string().volatile(),
  companionShape: z.string().volatile(),
  companionColor: z.string().volatile(),
  companionImage: z.string().volatile(),
  teamOmni: z.boolean().volatile(),
  teamGenie: z.boolean().volatile(),
  teamOmniAbilities: z.string().volatile(),
  welcomeDone: z.boolean().volatile(),
  connectAiDone: z.boolean().volatile(),
  // Legacy flag kept so saved settings from the retired migration step still validate.
  migrateDone: z.boolean().volatile(),
  connectOmniSkipped: z.boolean().volatile(),
  // LEGACY: written once by builds that hid Oh My Claude's starter hint; read by nothing now,
  // kept so a saved entry that has it still validates.
  starterSeeded: z.boolean().volatile(),
})

export function apply(ctx) {
  install(ctx, { releases: createReleases({ ctx }) })
  // For the desktop app's update while the person is away (src/host/busy.js).
  watchBusy(ctx)
  watchRestart(ctx)
}
