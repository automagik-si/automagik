// The rename to am-* (D4, D12) as plain data: which old folder becomes which, and how a layout,
// a keys.json and a shared key follow it. Pure: no `herdr` and no `node:` imports, so the
// sidebar (its shared-key shim), migrateHome.mjs (the app-home side) and `node --test` share it.
// Old names stay readable for one release; removing them is the contract step (v0.4.0). Apache-2.0.

/**
 * `table[name]` only when `table` has it as its own entry: a name read from a person's file
 * (`toString`, `constructor`, `__proto__`) never reaches Object.prototype.
 */
export const own = (table, name) => (typeof name === "string" && Object.hasOwn(table, name) ? table[name] : undefined);

/** Old folder → its am-* folder. am-quota keeps its name. */
export const RENAMES = Object.freeze({
  "spaces-agents": "am-sidebar",
  "sidebar-chrome": "am-footer",
  "auto-tabs": "am-tabs",
  "new-menu-tui": "am-new-menu",
  "md-menu": "am-markdown",
  "mod-manager": "am-mods",
  automations: "am-automations",
});

/**
 * Folders another pack mod took in (Groups 5a, 5b): the mod that does their job now. Never a
 * folder rename: their state is not carried, a layout block naming them is reported, not rewritten,
 * and only the commands in KEY_RENAMES and the key sections in ABSORBED_SECTIONS follow them.
 */
export const ABSORBED = Object.freeze({ "space-icon": "spaces-agents", "markdown-browser": "md-menu" });
/** The absorbed mods whose `mod:<name>` key section moves to their new home (its panes are that mod's now). */
export const ABSORBED_SECTIONS = Object.freeze(["markdown-browser"]);
/** Commands that changed more than their folder name (old → the pre-rename name; RENAMES then applies). */
export const KEY_RENAMES = Object.freeze({ "markdown-browser.open": "md-menu.open" });
/** The sidebar's retired paste commands: a key that still runs one goes back to Herdr's own paste. */
export const RETIRED_COMMANDS = Object.freeze({ "am-sidebar.paste": "terminal.paste", "am-sidebar.paste_image": "terminal.paste_image" });

/**
 * Shared keys (Herdr's shared.json, which only Herdr writes) → their am.* names. Each mod's shim
 * reads the new key and, on first load, copies the old value in (carryShared); the old keys stay
 * in place for one release, so a rollback to v0.2 finds them as they were before the upgrade.
 */
export const SHARED_RENAMES = Object.freeze({
  "spaces-agents.icons": "am.sidebar.icons",
  "spaces-agents.projects": "am.sidebar.projects",
  "spaces-agents.update-shown": "am.sidebar.update-shown",
  "spaces-agents.theme-selected": "am.sidebar.theme-selected",
  "space.colors": "am.space.colors",
  "sidebar.collapsed": "am.sidebar.collapsed",
  "sidebar.width": "am.sidebar.width",
  "markdown-browser.slots": "am.markdown.slots",
  "markdown-browser.show": "am.markdown.show",
  "markdown-browser.last": "am.markdown.last",
  "mod-manager.installed": "am.mods.installed",
});

/** App-home paths copied (never moved) to their new name when the target is absent: [old, new, the folder it follows]. */
export const PATH_RENAMES = Object.freeze([
  ["spaces-agents-projects.json", "am-sidebar-projects.json", "spaces-agents"],
  ["data/mod-manager", "data/am-mods", "mod-manager"],
]);

/**
 * Herdr's own mods the pack ships a drop-in for (#387): Herdr's block → the pack's mod that does
 * its job and more. Never a rename: Herdr keeps its mod, keys.json never follows, and only a
 * layout that shows the pack (it names am-sidebar, or it is the pack's automagik.json, kept when
 * the person edited it, D8) gets the pack's in its place, and only while that mod is installed
 * and on, the layout places Herdr's exactly once and does not place the pack's already.
 */
export const DROP_INS = Object.freeze({ "workspace-status": "am-status" });
/** What each drop-in adds, for the line that says a layout got it. */
export const DROP_IN_GAINS = Object.freeze({ "am-status": "the status bar with the Automagik Herdr version, its update check and the auto-update switch" });
/** The mod whose block makes a layout one that shows the pack. */
const SIDEBAR = "am-sidebar";

/** The old name `table` maps to `name` (RENAMES, SHARED_RENAMES), or undefined: the one place old names live. */
export const renamedFrom = (table, name) => Object.keys(table).find((old) => table[old] === name);

/**
 * The shim (D12): for each old key in `olds`, when its am.* key holds nothing yet and the old one
 * holds something, the value is copied over. Returns the keys copied. Never removes the old key.
 */
export function carryShared(shared, setShared, olds = Object.keys(SHARED_RENAMES)) {
  const carried = [];
  for (const old of olds) {
    const now = own(SHARED_RENAMES, old);
    if (!now || shared(now) != null) continue;
    const value = shared(old);
    if (value == null) continue;
    setShared(now, value);
    carried.push(now);
  }
  return carried;
}

/**
 * Which old names a reference may be rewritten from, and to what (references follow ownership):
 * an old folder that is gone from mods/ and whose successor is there and in the ownership record.
 * `owned`: the record's folders; `present(name)`: whether mods/<name> exists (a link counts).
 * Returns `{ active: {old: new}, kept: string[] }`; `kept` lists old folders still in mods/ (the
 * person's, or not renamed yet), whose references stay.
 */
export function activeRenames(owned, present) {
  const mine = (name) => Boolean(name) && owned.has(name) && present(name);
  const active = {};
  const kept = [];
  for (const old of [...Object.keys(RENAMES), ...Object.keys(ABSORBED)]) {
    // The record listing both names: update.mjs held the old folder for a layout it cannot move
    // (#432), so everything it can move still follows the rename. A person's own stays theirs.
    if (present(old) && !(owned.has(old) && mine(own(RENAMES, old)))) { kept.push(old); continue; }
    const step = own(RENAMES, old) ?? own(ABSORBED, old);
    const target = mine(own(RENAMES, step)) ? own(RENAMES, step) : mine(step) ? step : null;
    if (target) active[old] = target;
  }
  return { active, kept };
}

/** `action` (a keys.json value) with an old mod name moved onto `active`'s; null when it names none. */
export function renameAction(action, active) {
  if (typeof action !== "string") return null;
  const open = /^mod\.open:(.+)$/.exec(action);
  if (open) return own(RENAMES, open[1]) && own(active, open[1]) ? `mod.open:${own(active, open[1])}` : null;
  const dot = action.indexOf(".");
  if (dot <= 0) return null;
  const mod = action.slice(0, dot);
  const to = own(active, mod);
  if (!to) return null;
  const renamed = own(KEY_RENAMES, action);
  if (renamed) return `${to}${renamed.slice(renamed.indexOf("."))}`;
  return own(RENAMES, mod) ? `${to}${action.slice(dot)}` : null;
}

/** A keys.json section (`mod:<name>`) moved onto `active`'s name, or null. */
export function renameSection(section, active) {
  const m = /^mod:(.+)$/.exec(section);
  if (!m || !own(active, m[1])) return null;
  return own(RENAMES, m[1]) || ABSORBED_SECTIONS.includes(m[1]) ? `mod:${own(active, m[1])}` : null;
}

/** The mod a reference names: a mod id, `mod.open:<mod>`, a `mod:<mod>` section or `<mod>.<command>`. */
export function modOfRef(value) {
  if (typeof value !== "string") return null;
  return /^mod\.open:(.+)$/.exec(value)?.[1] ?? /^mod:(.+)$/.exec(value)?.[1] ?? (value.includes(".") ? value.slice(0, value.indexOf(".")) : value);
}

/** The old mod a reference names, or null. */
export function oldModOf(value) {
  const name = modOfRef(value);
  return Object.hasOwn(RENAMES, name ?? "") || Object.hasOwn(ABSORBED, name ?? "") ? name : null;
}

/** The mod a journalled edit points at once applied (a layout edit's id, a key edit's action or section). */
export function editTarget(edit) {
  if (typeof edit?.after === "string") return edit.after;
  const after = edit?.after;
  if (!after || typeof after !== "object") return null;
  if (after.section !== edit.before?.section) return modOfRef(after.section);
  // A paste command moved to Herdr's own is still the sidebar's edit: it stands while the sidebar does.
  return Object.values(RETIRED_COMMANDS).includes(after.action) ? SIDEBAR : modOfRef(after.action);
}

const isNode = (n) => n !== null && typeof n === "object" && !Array.isArray(n);

/**
 * A parsed layout with `content.mod` and the root's `terminal_menu` moved onto `active`'s names.
 * Returns `{ layout, edits, left }` (edits: `{pointer, id, field, before, after}`; left: `{mod, ref}`
 * for each old name met but not rewritten), or null when the structure is not a layout (a root object whose
 * `children`, where present, are arrays of objects). `dropIns` (DROP_INS' entries whose mod is
 * installed and on) then swap Herdr's block for the pack's in a layout that shows the pack (`pack`:
 * it is the pack's automagik.json); those edits carry `dropIn: true`. `held` lists `{from, to, count}`
 * for a drop-in left out because the layout places Herdr's block more than once (which one is
 * the person's to say), so the install and the update can say why the pack's is missing.
 */
export function rewriteLayout(parsed, active, { dropIns = {}, pack = false } = {}) {
  if (!isNode(parsed)) return null;
  const layout = JSON.parse(JSON.stringify(parsed));
  const edits = [];
  const left = new Map();
  const blocks = [];
  const visit = (node, pointer) => {
    if (!isNode(node)) return false;
    if (node.children !== undefined && !Array.isArray(node.children)) return false;
    const mod = isNode(node.content) ? node.content.mod : undefined;
    if (typeof mod === "string") {
      blocks.push({ node, pointer });
      if (own(RENAMES, mod) && own(active, mod)) {
        node.content.mod = own(active, mod);
        edits.push({ pointer: `${pointer}/content/mod`, id: node.id ?? null, field: "content.mod", before: mod, after: own(active, mod) });
      } else if (oldModOf(mod)) left.set(mod, oldModOf(mod));
    }
    return (node.children ?? []).every((child, i) => visit(child, `${pointer}/children/${i}`));
  };
  if (!visit(layout, "")) return null;
  const menu = layout.terminal_menu;
  if (typeof menu === "string") {
    if (own(RENAMES, menu) && own(active, menu)) {
      layout.terminal_menu = own(active, menu);
      edits.push({ pointer: "/terminal_menu", id: layout.id ?? null, field: "terminal_menu", before: menu, after: own(active, menu) });
    } else if (oldModOf(menu)) left.set(menu, oldModOf(menu));
  }
  const placing = (mod) => blocks.filter((b) => b.node.content.mod === mod);
  const held = [];
  if (pack || placing(SIDEBAR).length) {
    for (const [from, to] of Object.entries(DROP_INS)) {
      const at = placing(from);
      if (own(dropIns, from) !== to || at.length === 0 || placing(to).length) continue;
      if (at.length > 1) { held.push({ from, to, count: at.length }); continue; }
      at[0].node.content.mod = to;
      edits.push({ pointer: `${at[0].pointer}/content/mod`, id: at[0].node.id ?? null, field: "content.mod", before: from, after: to, dropIn: true });
    }
  }
  return { layout, edits, held, left: [...left].map(([ref, mod]) => ({ mod, ref })) };
}

/**
 * A parsed keys.json (`{section: {key: action}}`) with every action and `mod:<old>` section moved
 * onto `active`'s names. A key whose new place is taken stays where it is (the person's binding
 * wins). Returns `{ keys, edits, left }` (edits: `{before: {section, key, action}, after: {…}}`),
 * or null when it is not that shape. Values that are not strings are left as they are.
 */
export function rewriteKeys(parsed, active, retired = {}) {
  if (!isNode(parsed) || !Object.values(parsed).every(isNode)) return null;
  const keys = JSON.parse(JSON.stringify(parsed));
  const edits = [];
  const left = new Map();
  for (const section of Object.keys(parsed)) {
    const toSection = renameSection(section, active) ?? section;
    if (toSection === section && oldModOf(section)) left.set(section, oldModOf(section));
    for (const [key, action] of Object.entries(parsed[section])) {
      const renamed = renameAction(action, active) ?? action;
      const toAction = own(retired, renamed) ?? renamed;
      if (toAction === action && oldModOf(action)) left.set(action, oldModOf(action));
      if (toSection === section && toAction === action) continue;
      if (key === "__proto__") { left.set(`${section} ${key}`, oldModOf(action) ?? oldModOf(section)); continue; }
      if (toSection !== section && keys[toSection]?.[key] !== undefined) { left.set(`${section} ${key}`, oldModOf(section)); continue; }
      if (toSection !== section) delete keys[section][key];
      (keys[toSection] ??= {})[key] = toAction;
      edits.push({ before: { section, key, action }, after: { section: toSection, key, action: toAction } });
    }
    if (toSection !== section && Object.keys(keys[section]).length === 0) delete keys[section];
  }
  return { keys, edits, left: [...left].map(([ref, mod]) => ({ mod, ref })) };
}
