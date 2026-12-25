// The sidebar's right-click menus, opened as a popup with props { side: "menu", menu, target, keys }:
//   "space":  a new agent there, Herdr's space actions, its color and icon, its project in a desktop
//             app, and moving it between folders. target { id, git, open: { path, dir, on } | null }
//   "folder": new space here, new subfolder, rename, color and icon, move, remove. target { id }
//   "root":   new agent, space or folder, on target { machine? } (else the shown space's), and the
//             pack's own version row, which opens sideUpdate.js.
// Folders are per machine: a space moves only among its own machine's folders.
// Up and down move, Enter runs, Esc closes. An agent's own menu is rowMenuView.js.
//
// Modified from herdr-powertools' spaces-sidebar/menu.js
// (https://github.com/stefanoginella/herdr-powertools, commit 9211d29), Copyright 2026
// Stefano Ginella, Apache-2.0. See NOTICE in this folder.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, props, closeOverlay, openOverlay, theme, keys, spaces, shared, setShared, window, readTextFile, appHome } from "herdr";
import { openBotForm } from "./create.js";
import { automagikRow } from "./paneActions.js";
import { STATE_KEY } from "./updateCheck.js";
import { scrollHandle, tracked } from "./sideHost.js";
import { formatShortcut } from "./sideShortcut.js";
import { appearanceOverlay, applyStyle, quickChoices, removeImport, styleFor } from "./sideAppearance.js";
import { customMark, ink, spaceTile } from "./sideMarks.js";
import { PALETTE, lettersOn, markFill } from "./sideColors.js";
import * as model from "./sideModel.js";
import { CREATE, change, load } from "./sideFolders.js";
import * as opening from "./sideOpen.js";
import * as external from "./sideApps.js";
import * as names from "./sideNames.js";
import { updateOverlay } from "./sideUpdate.js";

const MOD = "am-sidebar";
// Herdr's icons, and this mod's own.
const OWN = new Set(["open", "arrow-down"]);
const icon = (name) => (OWN.has(name) ? `mods/${MOD}/${name}.svg` : `mods/workspace-chrome/${name}.svg`);
const ROW = 31;
const MAX_HEIGHT = 560;
// More folders than this to move to, and their list scrolls.
const MANY = 7;

// Opens a menu. `keys`: space id -> what its place in the folders is remembered by.
export function openMenu(kind, target, keys) {
  openOverlay({ mod: MOD, kind: "popup", width: 236, height: MAX_HEIGHT, props: { side: "menu", menu: kind, target, keys } });
}

export function naming(p) {
  openOverlay({ mod: MOD, kind: "dialog", width: 440, height: 196, props: { side: "name", naming: p } });
}

// The new-agent menu for a space (null: the shown one), am-new-menu's; without that mod, the bot form.
export function newAgent(space = null, there = true) {
  if (there) openOverlay({ mod: "am-new-menu", kind: "popup", width: 250, height: 512, props: space ? { space } : {} });
  else openBotForm({ form: "create" });
}

// The key bound to a command (or to it for this space, `name:id`), for the hint on the right,
// written as Herdr's menus write it.
function shortcut(name, id) {
  const bound = keys().find((b) => b.section === "global" && (b.action === name || (id && b.action === `${name}:${id}`)))?.keys;
  return formatShortcut(bound, window()?.platform === "macos");
}

// Rows: { label, icon, act, hint?, rule? (a line above), many? (one of a list that may be long),
// quick? (a row of recent colors or icons) }
// and { section } (a heading, not a choice).
export function rows(p, apps, newMenu = true) {
  const tg = p.target ?? {};
  const m = load();
  const worktree = (action, size) => () => openOverlay({ mod: "worktree", kind: "dialog", ...size, props: { space: tg.id, action } });
  const target = { id: tg.id, folder: p.menu === "folder", nested: Boolean(tg.nested) };
  const appearance = () => [
    { label: "Color & Icon…", icon: "layers",
      act: () => openOverlay(appearanceOverlay(target)) },
    ...["color", "icon"].map(field => ({
      key: "quick-" + field, quick: field, items: quickChoices(field), target,
      act: value => applyStyle(target, { [field]: value }),
    })),
  ];
  const small = { width: 440, height: 260 };
  // Hide names: what the rows say; their acts use the real ones.
  const fake = names.hidden() ? names.folderNames(model.folders(m)) : null;
  // A folder as the lists name it: with the folders it is in ("Work / Clients").
  const shown = (id) => model.path(m, id, (g) => fake?.get(g.id) ?? g.name);
  if (p.menu === "space") {
    const at = model.folderOf(m, tg.id);
    const opts = { kids: tg.kids ?? [], keys: p.keys ?? {} };
    const move = (dest) => () => change((m) => model.file(m, tg.id, dest, opts));
    const actions = tg.open ? external.choices(apps, tg.open, { reveal: false }) : [];
    return [
      { label: "New coding agent…", icon: "plus", act: () => newAgent(tg.id, newMenu) },
      { label: "Rename", icon: "square-pen", rule: true, hint: shortcut("space.rename", tg.id), act: () => run("space.rename", { id: tg.id }) },
      ...(tg.git ? [
        { label: "New worktree", icon: "git-branch", act: worktree("new", small) },
        { label: "Open worktree", icon: "git-branch", act: worktree("open", { width: 560, height: 480 }) },
      ] : []),
      ...(tg.git === "linked" ? [{ label: "Remove worktree", icon: "git-branch", act: worktree("remove", small) }] : []),
      ...appearance(),
      ...actions.map(({ id, label }, i) => ({
        label, icon: "open", rule: i === 0, act: () => opening.request({ app: id, ...tg.open }),
      })),
      // A worktree space drawn under its repo's goes where that one goes.
      ...(tg.nested ? [] : [
        { section: "Move to", rule: true },
        ...model.foldersOn(m, model.machineOf(tg.id)).filter((f) => f.id !== at?.id).map((f) => ({ key: f.id, label: shown(f.id), icon: "folder", many: true, act: move({ folder: f.id }) })),
        // Out of a subfolder: into the folder holding it.
        ...(at ? [{ label: "Out of folder", icon: "minus", act: move(model.parentOf(m, at.id) ? { folder: model.parentOf(m, at.id) } : { folder: null, after: at.id }) }] : []),
        { label: "New folder…", icon: "folder-plus", act: () => naming({ title: "New folder", around: tg.id, ...opts }) },
      ]),
      { label: "Close", icon: "x", rule: true, hint: shortcut("space.close", tg.id), act: () => run("space.close", { id: tg.id }) },
    ];
  }
  if (p.menu === "folder") {
    const f = model.folder(m, tg.id);
    if (!f) return [];
    const up = model.parentOf(m, f.id);
    let outer = f.id; // the top-level folder it is in, for Top level: right after that one
    while (model.parentOf(m, outer)) outer = model.parentOf(m, outer);
    const moveTo = (dest) => () => change((m) => model.moveFolder(m, f.id, dest));
    // Any folder of its machine but itself, one inside it, and the one it is in now.
    const targets = model.foldersOn(m, f.on).filter((g) => g.id !== up && !model.within(m, g.id, f.id));
    const holds = f.spaces.length > 0 || model.subfolders(m, f.id).length > 0;
    return [
      { label: "New space here", icon: "plus", act: () => setShared(CREATE, { folder: f.id, at: Date.now() }) },
      { label: "New subfolder…", icon: "folder-plus", act: () => naming({ title: "New subfolder", parent: f.id, on: f.on }) },
      { label: "Rename", icon: "square-pen", act: () => naming({ title: "Rename folder", folder: f.id, value: f.name }) },
      ...appearance(),
      ...(targets.length || up ? [{ section: "Move to", rule: true }] : []),
      ...targets.map((g) => ({ key: g.id, label: shown(g.id), icon: "folder", many: true, act: moveTo({ into: g.id }) })),
      ...(up ? [{ label: "Top level", icon: "minus", act: moveTo({ after: outer }) }] : []),
      { label: "Remove folder", icon: "x", rule: true, hint: holds ? "contents stay" : "", remove: true, target, act: () => {
        change((m) => model.removeFolder(m, f.id));
        const styles = { ...shared("space.folders.styles") };
        if (styles[f.id]) {
          delete styles[f.id];
          setShared("space.folders.styles", styles);
        }
      } },
    ];
  }
  const on = tg.machine !== undefined ? tg.machine : spaces().find((s) => s.active)?.machine ?? null;
  const updating = automagikRow(shared(STATE_KEY));
  return [
    { label: "New coding agent…", icon: "plus", act: () => newAgent(null, newMenu) },
    { label: "New space", icon: "layers", hint: shortcut("space.new"), act: () => run("space.new", { machine: on ?? "" }) },
    { label: "New folder", icon: "folder-plus", hint: names.machine(on) ?? "", act: () => naming({ title: on ? `New folder on ${names.machine(on)}` : "New folder", on }) },
    // Opens the step even while an update runs: the switch and the state are there.
    { key: "automagik", label: updating.label, icon: "arrow-down", hint: updating.hint ?? "", dim: Boolean(updating.disabled), rule: true,
      act: () => openOverlay(updateOverlay()) },
  ];
}

export class Menu {
  init(cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.scroll = scrollHandle();
    this.newMenu = true;
    // am-new-menu can be removed or turned off: then the bot form opens instead.
    cx.spawn(async (cx) => {
      this.newMenu = await readTextFile(`${appHome()}/mods/am-new-menu/mod.json`).then((text) => text != null, () => false);
      cx.notify();
    });
    const p = props();
    if (p?.menu === "space" && p.target?.open && !p.target.open.on) cx.spawn(async (cx) => {
      this.apps = await external.load(p.target.open.on);
      cx.notify();
    });
  }

  close() {
    return removeImport(this.replaced);
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    const list = rows(p, this.apps, this.newMenu);
    const choices = list.filter((r) => r.act);
    const at = Math.max(0, choices.findIndex(r => (r.key ?? r.label) === this.selected));
    const active = choices[at];
    const column = this.column ?? 0;
    const choose = (row, index = column) => {
      if (row.quick || row.remove) {
        const old = styleFor(row.target).icon;
        if (row.remove || row.quick === "icon") this.replaced = old;
        row.act(row.items?.[index]);
        closeOverlay(p.overlay);
      } else {
        closeOverlay(p.overlay);
        row.act();
      }
    };
    const quickRow = row => {
      const { color, icon: symbol } = styleFor(row.target);
      const folder = row.target.folder;
      const fill = folder && !color ? t.muted : markFill(t, color, !folder && lettersOn());
      const colors = row.quick === "color";
      return h_flex().h(ROW).flex_none().items_center().justify_between().px(5)
        .children(row.items.map((item, j) => {
          const selected = (colors ? color : symbol) === item;
          const bg = colors ? markFill(t, item, !folder && lettersOn()) : fill;
          return h_flex().id(row.key + j).size(28).rounded(6).items_center().justify_center()
            .border_1().border_color(active === row && column === j ? t.accent : "#00000000")
            .when(selected && !colors, el => el.bg(t.selected))
            .cursor_pointer().hover(s => s.bg(t.hover)).tooltip(colors ? PALETTE.find(([key]) => key === item)?.[1] ?? item : item)
            .on_click(() => choose(row, j))
            .child(colors ? h_flex().size(17).rounded(5).bg(bg).items_center().justify_center()
              .when(selected, el => el.child(svg(icon("check")).size(12).text_color(ink(bg))))
              : folder ? customMark(item, fill, 16) : spaceTile(item, fill));
        }));
    };
    const draw = (r, i) => r.quick ? quickRow(r) :
      v_flex()
        .flex_none()
        .when(Boolean(r.rule), (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
        .child(r.section
          ? div().px(8).pt(3).pb(4).text_size(11).text_color(t.dim).child(r.section)
          : h_flex()
            .id(`mi-${i}`)
            .h(ROW)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .justify_between()
            .text_color(t.foreground)
            .when(choices[at] === r, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click(() => choose(r))
            .child(svg(icon(r.icon)).size(14).flex_none().text_color(t.muted))
            .child(div().flex_1().min_w(0).truncate().when(Boolean(r.dim), (el) => el.text_color(t.dim)).child(r.label))
            .child(div().max_w(112).truncate().text_size(11).text_color(t.dim).child(r.hint ?? "")));
    // Keep the root content-sized. Usually only the folder list needs to scroll. Several
    // projects with services can fill the menu on their own, so scroll all rows together then.
    const first = list.findIndex((r) => r.many);
    const many = list.filter((r) => r.many);
    const tall = list.reduce((h, r) => h + (r.rule ? 9 : 0) + (r.section ? 24 : ROW), 10);
    const long = tall - Math.max(0, many.length - MANY) * ROW > MAX_HEIGHT;
    let parts;
    if (long) {
      parts = [tracked(v_flex().id("mi-list").h(MAX_HEIGHT - 10), this.scroll).overflow_y_scrollbar().children(list.map(draw))];
    } else if (many.length > MANY) {
      parts = [
        ...list.slice(0, first).map(draw),
        tracked(v_flex().id("mi-folders").flex_none().h(MANY * ROW), this.scroll).overflow_y_scrollbar().children(many.map((r, j) => draw(r, first + j))),
        ...list.slice(first + many.length).map((r, j) => draw(r, first + many.length + j)),
      ];
    } else {
      parts = list.map(draw);
    }
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down" || e.key === "up") {
          const next = choices[(at + (e.key === "down" ? 1 : -1) + choices.length) % choices.length];
          this.selected = next?.key ?? next?.label;
          if (!next?.quick) this.column = 0;
          if (long) this.scroll?.scroll_to_item(list.indexOf(next));
          else if (next?.many && many.length > MANY) this.scroll?.scroll_to_item(many.indexOf(next));
        } else if (active?.quick && (e.key === "left" || e.key === "right")) {
          const n = active.items.length;
          this.column = (column + (e.key === "right" ? 1 : n - 1)) % n;
        } else if (e.key === "enter") {
          if (active) choose(active);
        } else if (e.key === "escape") {
          closeOverlay(p.overlay);
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(parts);
  }
}
