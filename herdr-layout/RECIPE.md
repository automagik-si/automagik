# automagik layout

The Herdr layout of the Automagik pack: one sidebar with your spaces in folders, and the agents and
bots under each, beside Herdr's own tabs and panes. It needs Herdr 0.1.19 or later and the pack, so
add the pack first: Herdr shows its own layout instead of one that names a mod missing from `mods/`
("needs mods that aren't here"). For that reason it names no mod that can ship off: the footer opens
the Automations and Accounts panels itself.

## What it shows

- **Sidebar, 268 px**: Herdr's top row (`sheet-side`, the search and the fold button), the Automagik
  sidebar (`am-sidebar`), and a 32 px footer (`am-footer`, compact): the machine, Bots, Mods, Work,
  Automations, Accounts and Settings, with a dot only while an Automagik update is out or failed.
- **Work**: Herdr's tab bar (`sheet-tabs`) with Back and Forward beside it (`am-back-forward`), the
  panes with Herdr's own headers (`sheet-pane`), and Herdr's Files and Changes panel, hidden until
  you open it.
- **Right-click in a terminal**: Herdr's menu with the Markdown files on screen (`am-markdown`).

It is Herdr's `main` layout 0.1.21 with the sidebar column, the Back and Forward block and the
terminal menu changed; `main`'s options (pane gaps, space marks, helpers) are kept. `am-tabs` and
`am-status` ship in the pack and are in no block here.

## Add it

1. Add the Automagik Herdr mod entry first:
   https://github.com/automagik-si/automagik/tree/dev/herdr
   On macOS or Linux with Node 22.7 or later, its install line
   ([herdr/README.md](https://github.com/automagik-si/automagik/blob/dev/herdr/README.md#install)) is:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/automagik-si/automagik/main/herdr/install.sh | bash
   ```

   That puts every mod this layout names in `~/.config/herdr-app/mods/`, and also puts this layout
   in `~/.config/herdr-app/layouts/automagik.json`.
2. If `~/.config/herdr-app/layouts/automagik.json` is still missing, copy this folder's
   `layouts/automagik.json` there.
3. Switch Herdr to it: `herdr-app do layout.switch '{"name":"automagik"}'`.
4. Check: `herdr-app status` names the layout `automagik`, and the Automagik sidebar shows on the
   left. Plain Herdr, or a status error naming missing mods, means step 1 was skipped or failed;
   do it, then switch again.

## Why its own folder

herdr.dev's crawler skips a whole repository when a herdr-mod entry folder holds `layouts/`
(RFC 0011), so the layout is not in `herdr/`. herdr.dev lists a layout only from its entry's
`layouts/<name>.json`, so the file is `layouts/automagik.json` here. The pack's release still
ships it: the tarball carries it as `layouts/automagik.json`, and `install.sh` puts it in
`~/.config/herdr-app/layouts/`.

## By hand

After step 1:

```bash
mkdir -p ~/.config/herdr-app/layouts
cp layouts/automagik.json ~/.config/herdr-app/layouts/
herdr-app do layout.switch '{"name":"automagik"}'
```

`preview.png` shows the sidebar the layout docked before this version; a new picture is still to come.
