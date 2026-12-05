# Vendored from DeepSeek-Bot

- Upstream: https://github.com/Fei2411/DS-Bot (`ds-bot/` directory; it was DeepSeek-Bot)
- Upstream commit: 4a7b55069ad300eae8be42a74f31bc170b40ead7 (main on 2026-10-27: release 0.2.3), merged over
  1bebe826f74e9a72cabafd3b80602b05af867b38 (0.2.1, merged 2026-10-23), itself over
  e13bc3419d2695a509520d850a07e63f05c34e07, the commit first vendored (0.1.7)
- License: Apache-2.0 (see `LICENSE`; upstream `NOTICE` kept alongside)
- Modified: this directory is the Omni UI for DeepSeek Harness, rebranded and reshaped from DS Bot.
  Upstream names, logos and palette are replaced. Now maintained as an **independent fork with selective
  upstream harvesting** (last subtree merge: commit `d4a0f8b3`, upstream `v0.3.6`). Apache-2.0 `LICENSE`
  and upstream `NOTICE` attributions remain intact alongside.

## How upstream comes in

Until `v0.3.6` (subtree merge `d4a0f8b3`), the directory was copied, not linked, so merges were built by
placing upstream's `ds-bot/` at `apps/bots-dsh` and resolving conflicts in a merge commit. Since then,
`apps/bots-dsh` operates as an independent fork with selective upstream harvesting (cherry-picking or
porting targeted upstream fixes while keeping Automagik's architecture clean). Apache-2.0 `LICENSE` and
upstream `NOTICE` attributions remain intact.

## Merged from upstream on 2026-10-28 (0.2.2 and 0.2.3)

Built as before: a101558 puts upstream's `ds-bot/` at 4a7b550 at `apps/bots-dsh` over a08fb11, whose
`apps/bots-dsh` is 1bebe826f's `ds-bot/` tree for tree.

Taken: Side chat (asides with follow-ups in the side panel; `/btw` stays a way in), the Bot browser plugins
(refs, script, task) with their approvals, site grants, holds, handoff card and screenshot repair, the avatar
library's store, memory saves that recover and failures that show, parts archived after their schedules move,
earlier parts readable without their agent, role and instruction change notices, the DSH default thinking level
for a new Bot, `list_bot_models`, `request_id` on `message_bot`, whole handoff results across restarts, replies
settled from the Session log after a reload, the group fixes (missed lines after a failed delivery, corrections
steered to busy members, the admin-passed notice, replies kept through compaction), "Not read yet" on steered
messages, the reinstall over an already-installed bundle, and the fold, composer, typography, focus and
scrollbar fixes.

Changed here: the browser is on by default, driven through `playwright-core` and the Chrome-family browser
already installed (`browser-default.js`), with its holds in the team view for windows without the panel; the
panel and `read_browser` are on only where a window has the bridge (dsh Desktop). The avatar library is the
"Yours" section of the character select, not upstream's tabbed editor.

Kept as ours: the restart pass in `resume.js` and its contract for other plugins (upstream's reconcile runs
inside it; a turn DSH closes as interrupted while reopening is still resumed), the account menu and the
channels footer seat (upstream removed its Connect button there), and the About row of the Automagik app
(upstream's own app bridge, `dsBotApp` updates, is not taken).

## The in-app Bot browser (2026-10-28)

Ported, not merged: upstream app's Bot views and CDP relay (`app/src/bot-views.mjs`, `app/src/bot-browser.mjs`
at 4a7b550) became the Automagik app's `apps/desktop/src/bot-views.js` and `bot-relay.js` (see the root
`NOTICE`). Of upstream's app bridge, only `dsBotApp.browser` (`views`, `forget`) is taken; its updates, data
location and cookie imports still are not.

Changed here: `browser.js` turns the panel on for the Automagik app (`AUTOMAGIK_APP_BROWSER`, constants.js)
without `read_browser`, and `browser-plugins.js` connects there through the app's relay as it does in
upstream's app (`DS_BOT_APP`). `session.js` and `mount.js` keep each Bot's tabs in its
`browser-profiles/<botId>` (`browser/tabs.js`, ours), bring them back when the browser opens with none, and
open a browser again after it went away (a killed Chrome, a dropped relay, a crashed page). In the app,
`bot-browsers.js` lists those tabs (`browserTabs` in the team view, channel.js) instead of saving tabs to or
restoring them from its own store, and `settings.js` calls `dsBotApp`'s data location and team workspace
only where the app offers them.

## Merged from upstream on 2026-10-23

Taken: side questions (`/btw`), group memory, the message layout settings (bubble width, flat
layout, thinking hidden by default), the running Bot's preview in the sidebar, the relay limit that
pauses a group instead of dropping calls, the editable purpose of a saved key, one right panel at a
time, phone and touch layouts, `show_view` views (charts, calculators, sandboxed views), the
`providers`, `thinking` and `feed` host modules, and the fixes for unreadable memory and secrets
files, inherited names such as `__proto__`, a stale `state.lock`, a Bot's photo path, and input
kept through a handoff.

Kept as Omni's: the package (`@automagik/bots-dsh`, Automagik's version, Bun, the DSH pin), its home,
route and plugin ids (`/api/omni-ui`, `omni-ui`; its home is now `$AUTOMAGIK_HOME/bots`), the brand (OmniMark, the
octopus, the palette, every "Omni" in the copy and in the Bots' prompts), the extension registry
other Omni plugins use (`extend.js`: tool cards, row badges, header buttons, endpoints), canvases,
the Tasks agent, "New conversation", Connect AI in the model menu, and the channels footer seat.
The desktop app counts as "the app" for updates and the Bot browser through `OMNI_CLIENT_ID`.

## Merged from upstream v0.3.6 (last subtree merge: `d4a0f8b3`)

This merge incorporates upstream commit `a66cc737cfb6c3d8a2597e748cded6cab1206dd3` (subtree merge
`d4a0f8b3`). Automagik names, routes, storage prefixes, service defaults and the `omni-ui:` namespace
remain as documented above; generated client and Office bundles are rebuilt by the lead after assembly.

Retired after `v0.3.6`: upstream's uninstalled `src/host/im` + `src/client/im-page.js` chat-app layer
(channels belong to Omni) and `src/host/local-agents` + `src/client/local-agents-page.js` local-agent
layer (local CLIs run through `acp-dsh`) have been removed cleanly. Apache-2.0 `LICENSE` and `NOTICE`
attributions remain intact.

Renamed after v0.3.6, the `ds-bot-office` and `ds-bot-goal` providers are now
`automagik-bots-office` and `automagik-bots-goal`. Office checks `AUTOMAGIK_BOTS_OFFICE_NODE`
first and falls back to `DS_BOT_OFFICE_NODE` if the new variable is unset, empty or points to a missing path.

The GitHub connector's User-Agent is now `automagik-bots` (was `ds-bot`). The subagent-asks prompt context id
is now `automagik-bots:subagent-asks` (was `ds-bot:subagent-asks`). Older Sessions keep the old id in their
stored runtime-context snapshots, and the chat's context view shows it as stored. Session restoration does
not look up providers by the stored id. When a child still qualifies for this context and its other sections
are unchanged, DSH sends one fresh snapshot under the new id on the child's next step.
