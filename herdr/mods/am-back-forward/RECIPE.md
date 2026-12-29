# am-back-forward

Back and Forward buttons beside the tab bar: they return you to the tab, pane and side panel you left
when you switched spaces or jumped to an agent, even after a restart.

## What you see

Two 28 px buttons side by side, 76 px in all, at the right end of the tab bar's row: Back, then
Forward, each an 18 px chevron. A button is highlighted under the pointer when there is a visit to go
to, and dim when there is none. Right-click either one for **Recent workspaces**, a 260 px popup with
a row per open space you visited, latest first, a check mark on the shown one and the machine's name
beside a remote one. After ten rows it scrolls.

## How it behaves

- Showing another tab or space adds a visit. Focusing another pane, or opening, switching or closing
  the side panel, only updates what that visit comes back to.
- Back and Forward walk the visits, skip closed tabs, and put back the pane and the side panel.
  Choosing another tab after going back drops the forward visits.
- Up to 100 visits and 100 recent spaces are kept in the mod's `localStorage`, across restarts.
- While names are hidden (shared `names.hidden`), the popup shows made-up ones.
- **Go Back** and **Go Forward** are in the command palette.

## Shortcuts

The pack never edits `keys.json`. To step with Cmd+Shift+Left and Cmd+Shift+Right, add these two
lines under `"global"` in `~/.config/herdr-app/keys.json`:

```json
"cmd-shift-left": "am-back-forward.back",
"cmd-shift-right": "am-back-forward.forward"
```

If you used the `back-and-forward` mod before, change its two lines to these.

## Built from

One visible block; the pack's layout puts it right of the tab bar:

```json
{ "id": "back-forward", "type": "block", "size": { "px": 76 }, "content": { "mod": "am-back-forward" } }
```

`history.js` holds the history without Herdr imports, so it runs under `node`. `main.js` follows
`focused()` and the layout's `panel` and `panel-body` nodes on every render. A step runs
`space.select`, `tab.select` and `pane.focus`, then puts the panel back 300 ms later: the tab bar
restores each space's own panel right after a space switch, and the step's has to land after it.
A layout without `panel` and `panel-body` records no panel.

`checking()` is read off the `herdr` module, not imported by name, because Herdr before 0.1.21 has
no such export.

## Where it comes from

PostHog's MIT-licensed mod, by way of herdr-powertools.
[Upstream source](https://github.com/PostHog/herdr/tree/8b0be111696030a626c47f90dceb77a579d33768/back-forward) ·
[License](LICENSE) · [Notice](NOTICE)

## Done when

Focus the second pane of a split tab, switch spaces and press Back: the same pane has the focus. Press
Forward: the other space returns. Restart Herdr and press Back again. Right-click the dim Forward
button and choose the first space.
