// The sidebar on screen: machines, folders and spaces, and under each space its bots, agents and
// helpers. main.js keeps the jobs, the forms and what a click does; this only draws, from the one
// snapshot main.js takes per render (`side.snap`), and changes the folders and folds.
//
// Click to switch, right-click for a menu (sideMenu.js on spaces and folders, rowMenuView.js on every
// agent and helper), drag to file a space or to order and nest a folder. The order is this view's own:
// Herdr's space order is never written.
//
// Modified from herdr-powertools' spaces-sidebar/main.js, itself after Herdr's `spaces` and
// `sheet-side` (https://github.com/stefanoginella/herdr-powertools, commit 9211d29), Copyright 2026
// Stefano Ginella, Apache-2.0. See NOTICE in this folder.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Button } from "gpui-base";
import { exec, hc, home, layout, notify, openOverlay, run, setAgentOrder, setShared, shared } from "herdr";
import { machineOf } from "./agyScan.js";
import { isDark } from "./characters.js";
import { REMOTE_PIN } from "./rowMenu.js";
import { openRowMenu } from "./rowMenuView.js";
import { machineAsksOf, machineAsksText, movedToTop, orderMachines, ownerQuestionOf, parentMarkText, placeTrees, projectId, spaceRowOrder } from "./rows.js";
import { appearanceOverlay } from "./sideAppearance.js";
import * as alias from "./sideAlias.js";
import { activityOf, helpersFold, kidStatus, nestedIn, openRow, pinnedFirst, urgent } from "./sideAgents.js";
import { agentRow, chevron, helperChoices, helperRow, unreadMark } from "./sideAgentRow.js";
import * as external from "./sideApps.js";
import { botRows, linesOf } from "./sideBots.js";
import { DEFAULT_COLOR, PALETTE, lettersOn, markFill } from "./sideColors.js";
import { CREATE, change, load } from "./sideFolders.js";
import { checking, layoutOptions, scrollHandle, tracked } from "./sideHost.js";
import { EMOJI, folderMark, letterMark, spaceTile } from "./sideMarks.js";
import { naming, newAgent, openMenu } from "./sideMenu.js";
import * as model from "./sideModel.js";
import * as names from "./sideNames.js";
import * as opening from "./sideOpen.js";
import { KEY as UNREAD, marks, settled } from "./sideUnread.js";
import { COLORS_KEY, KEY as OLD_ICONS, OLD_COLORS_KEY, TAKEN_COLORS_KEY, takeOldColors } from "./spaceIconModel.js";

/** The advisory text of the last accepted update, shared across sidebar copies until dismissed. */
export const UPDATE_ADVISORIES = "am.sidebar.update-advisories";
export const hasAdvisories = (notes) => Array.isArray(notes) && notes.length > 0
  && notes.every((note) => typeof note === "string" && note !== "");

// The folds of the agents under each space, and of the last group.
const FOLDED = "agents.folded";
const OTHERS = "other-projects";
// Narrower than this, the sidebar is a rail of icons.
const RAIL = 160;
const RAIL_CELL = 32;
// Indent of a folder's rows, and the top of a folder's header that means "before it" to a dragged space.
const INDENT = 14;
const BEFORE_ZONE = 8;
const MARK_SIZE = 18, MARK_GAP = 9;
// A space's name never shrinks below this, so a short one stays readable beside a long branch.
const SIDE_MIN = 48;

const icon = (name, size) => svg(`mods/workspace-chrome/${name}.svg`).size(size).flex_none();
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// Every mark at one depth shares both its center and the start of its label.
const markSlot = () => h_flex().relative().size(MARK_SIZE).flex_none().items_center().justify_center();
const railCell = (el) => h_flex().flex_none().justify_center().child(el);

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Whether the layout shows an agent block (`{ "agent": "focused" }`): the agent there is on screen itself.
const agentBlock = (node) => Boolean(node) && !node.hidden && (Boolean(node.content?.agent) || (node.children ?? []).some(agentBlock));

/** The sidebar's width in the layout, or null where the layout has no `sidebar` block with one. */
export const sidebarWidth = () => find(layout(), "sidebar")?.size?.px ?? null;

/** A space speaks up only when something in it needs you. */
export const glyph = (status) => (status === "blocked" || status === "done" ? "●" : "·");
export const tone = (t, status) => t[status] ?? t.unknown;

const stored = (key) => { try { return JSON.parse(localStorage.getItem(key) ?? "null"); } catch { return null; } };
const store = (key, value) => localStorage.setItem(key, JSON.stringify(value));

// A mark set on another, with a 1 px ring in the row's color around it.
function cutout(el, selected, t, radius) {
  const ring = div().rounded(radius).p(1).child(el);
  return div().rounded(radius).bg(t.chrome).child(selected ? ring.bg(t.selected) : ring);
}

// What a row says it waits on while names are hidden.
const ASKED = "a question";
const HIDDEN_NOTE = "There is a note about the last update. Show names to read it.";

export class SideView {
  // `side`: the sidebar (main.js), whose snapshot, bots, git and machines this draws.
  constructor(side) {
    this.side = side;
    this.drag = null; // what's pressed: { kind: "space" | "folder", id, on }
    this.over = null; // where it would land: { on: "space" | "folder" | "end", id?, folder?, pos? }
    this.hover = null; // the row, space or folder under the pointer, by its element id
    this.keys = {}; // space -> what its place in the folders is remembered by (projectKey)
    this.folded = new Set(stored(FOLDED) ?? []); // spaces whose agents are folded
    this.reconnecting = stored("machines.reconnecting") ?? {}; // a rebuilt machine being paired again
    for (const state of Object.values(this.reconnecting)) state.busy = false;
    this.missing = {}; // unread mark -> since when its terminal has been gone
    this.scroll = scrollHandle();
    this.activeAt = -1; // the active space's place among the list's children, -1 when not drawn
  }

  // ---- one render ----

  draw(cx, t) {
    const { side } = this;
    const snap = side.snap;
    this.t = t;
    this.dark = isDark(t.chrome);
    const px = sidebarWidth();
    this.width = px ?? Infinity;
    this.rail = px === null ? shared("am.sidebar.collapsed") === true : px < RAIL;
    this.hidden = names.hidden();
    this.takeRequests(cx);
    this.prepare();
    const list = this.sections();
    // agent.next / agent.prev follow the rows; ones not shown come after, in model order.
    setAgentOrder(this.order);
    const notes = this.rail ? null : shared(UPDATE_ADVISORIES);
    const advisories = hasAdvisories(notes) ? [this.advisoryRow(this.hidden ? [HIDDEN_NOTE] : notes)] : [];
    // Bring the active space into view when it, or its place in the list, changes.
    const active = snap.spaces.find((w) => w.active)?.id;
    if (this.activeAt >= 0) this.activeAt += advisories.length;
    if (active !== this.revealed || this.activeAt !== this.revealedAt) {
      this.revealed = active;
      this.revealedAt = this.activeAt;
      if (this.activeAt >= 0) this.scroll?.scroll_to_item(this.activeAt);
    }
    const on = this.here();
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(h_flex().id("spaces-head").h(30).flex_none().mt(1).mx(this.rail ? 0 : 8).px(this.rail ? 0 : 8).items_center()
        .text_size(11.5).font_medium().text_color(t.dim)
        .on_mouse_down("right", () => this.menu("root"))
        .when(this.rail, (el) => el.justify_center())
        .when(!this.rail, (el) => el.child(div().flex_1().child("Spaces"))
          .child(this.headButton("folder-new", "folder-plus", "New folder", () => naming({ title: "New folder", on }))))
        .child(this.headButton("space-new", "plus", "New space", () => run("space.new"))))
      // An id keeps the scroll position across renders (hover, live data).
      .child(tracked(v_flex().id("space-list").flex_1().min_h(0).px(this.rail ? 0 : 8).pb(4).overflow_y_scrollbar().mode("hover"), this.scroll)
        // A block above growing, or the window resizing, can push the active space out.
        .on_size_change((_size, cx) => { if (this.activeAt >= 0) { this.scroll?.scroll_to_item(this.activeAt); cx.notify(); } })
        // A drag ends where the button goes up, or when the pointer leaves the list: a release elsewhere
        // never reaches it, and must not turn the next one here into a drop.
        .on_hover((hovered, cx) => { if (!hovered && this.drag) { this.drag = null; this.over = null; cx.notify(); } })
        .on_mouse_up("left", (_e, cx) => { this.drag = null; this.over = null; cx.notify(); })
        .children([...advisories, ...list, this.tail()]));
  }

  // What a menu left for the sidebar that stays. Taken in a task, out of the draw: one copy gets it.
  takeRequests(cx) {
    if (checking()) return;
    if (shared(CREATE)) cx.spawn(async (cx) => {
      const request = shared(CREATE);
      if (!request) return;
      setShared(CREATE, null);
      const f = model.folder(load(), request.folder);
      if (f && Date.now() - request.at < 10000) this.newSpaceIn(f, cx);
    });
    if (opening.waiting()) cx.spawn(async () => {
      const r = opening.take();
      if (!r) return;
      const done = await external.open(r.app, r);
      if (done.error) notify({ title: done.title, body: done.error, level: "error" });
    });
  }

  // The lookups of one render, each built in one pass.
  prepare() {
    const { side } = this, { spaces, panes, agents, terminals, machines, focused } = side.snap;
    this.order = [];
    this.choices = helperChoices();
    this.foldHelpers = layoutOptions().helpers === "folded";
    this.layouts = new Map(machines.map((m) => [m.name, m.layout]));
    const all = marks();
    const { marks: unread, changed, wakeAt } = settled({ all, agents, terminals, pane: focused?.pane ?? null,
      ready: (m) => !m || this.layouts.get(m) === "ready", missing: this.missing, now: side.now });
    if (changed) setShared(UNREAD, unread);
    this.unread = unread;
    this.wakeAt = wakeAt; // main.js botTick redraws then
    this.activity = activityOf(side.agentList, terminals, unread);
    this.rowOf = new Map(side.agentList.map((a) => [a.address, a]));
    // The open row, of every row drawn: Herdr's agents, the sessions it does not list, the bots. Rows
    // go by the core's address; Herdr names a machine renamed in the app by its new one.
    const drawn = new Map([...side.agentList, ...side.extraList].map((a) => [a.address, a]));
    const at = openRow(focused, panes, { block: agentBlock(layout()), own: (x) => drawn.has(x) || side.botOf.has(x) });
    this.openAt = drawn.get(at)?.core ?? at;
    // An agent another row shows as its helper has no row of its own, unless it is pinned.
    this.nested = nestedIn(side.agentList.filter((a) => !a.pinned && !a.alias), side.byAddress, (x) => this.rowOf.has(x) || side.botOf.has(x));
    this.locations = side.locations();
    this.spaceIcons = shared("space.icons") ?? {};
    this.oldIcons = shared(OLD_ICONS) ?? {};
    this.styles = shared("space.folders.styles") ?? {};
    this.colors = this.colorsOf(spaces);
  }

  // Every space has a color: its own, the one the pack's older sidebar gave it, else the least used.
  colorsOf(spaces) {
    const had = shared(COLORS_KEY), seen = shared(TAKEN_COLORS_KEY);
    const { colors: next, taken } = takeOldColors(had, shared(OLD_COLORS_KEY), seen);
    const missing = spaces.filter((w) => !next[w.id] && w.name !== "~");
    const uses = new Map(PALETTE.map(([key]) => [key, 0]));
    const count = (c) => { if (uses.has(c)) uses.set(c, uses.get(c) + 1); };
    Object.values(next).forEach(count);
    for (const w of missing) {
      const c = PALETTE.reduce((best, [key]) => (uses.get(key) < uses.get(best) ? key : best), DEFAULT_COLOR);
      next[w.id] = c;
      taken[w.id] = { own: c, old: taken[w.id]?.old ?? null };
      count(c);
    }
    for (const [key, was, is] of [[COLORS_KEY, had, next], [TAKEN_COLORS_KEY, seen, taken]]) if (JSON.stringify(was) !== JSON.stringify(is)) setShared(key, is);
    return next;
  }

  // ---- menus, clicks and folders ----

  // The machine a new folder goes on when nothing else says: the shown space's.
  here() { return this.side.snap.spaces.find((w) => w.active)?.machine ?? null; }

  menu(kind, target = {}) { openMenu(kind, target, this.keys); }

  /** The palette's and the keys' commands: new-folder, fold-all, unfold-all. */
  command(name) {
    if (name === "new-folder") naming({ title: "New folder", on: this.here() });
    else change((m) => model.folders(m).forEach((f) => model.setFolded(m, f.id, name === "fold-all")));
  }

  setHover(id, cx, was) {
    const next = id ?? (this.hover === was ? null : this.hover);
    if (next === this.hover) return;
    this.hover = next;
    cx?.notify();
  }

  // A space's local project, for the apps its menu offers: its repo's top folder, else where it is.
  project(w, g) {
    const path = g?.top ?? this.locations.get(w.id).cwd;
    return path && !w.machine ? { path, dir: true, on: null } : null;
  }

  // What a space's place in the folders is remembered by: its repo, else its folder; nothing at home.
  projectKey(w, g, loc) {
    if (g?.repo) return `repo:${g.repo}`;
    const dir = (loc.cwd ?? "").replace(/\/+$/, "");
    if (!dir || (!w.named && w.name === "~") || (!w.machine && dir === home().replace(/\/+$/, ""))) return null;
    return `dir:${loc.key}`;
  }

  // The folder header's +: a new space in that machine's home folder, filed straight into the folder.
  // Through `herdr-app do`, which says the new space's id (run() says nothing). The folder unfolds.
  newSpaceIn(f, cx) {
    change((m) => model.setFolded(m, f.id, false));
    cx.spawn(async (cx) => {
      try {
        const on = f.on ?? null;
        const dir = on ? (await exec("sh", ["-c", 'printf %s "$HOME"'], { on, timeout: 15000 })).stdout.trim() : home();
        if (!dir) throw new Error(`no home folder on ${on}`);
        const r = await exec("herdr-app", ["do", "space.new", "--folder", dir, "--machine", on ?? ""], { timeout: 30000 });
        let said = null;
        try { said = JSON.parse(r.stdout); } catch {}
        if (!said?.space) throw new Error(said?.error || r.stderr.trim() || "no space was made");
        // A space on another machine is known by "<machine>/<id>" here.
        const id = on && model.machineOf(said.space) === null ? `${on}/${said.space}` : said.space;
        change((m) => model.moveSpace(m, id, { folder: f.id }));
      } catch (e) {
        notify({ title: "New space failed", body: String(e?.message ?? e), level: "error" });
      }
      cx.notify();
    });
  }

  // ---- drag and drop ----

  // Where a drop would land: a line on a row's top or bottom edge.
  line(edge, inset) {
    const el = div().absolute().left(inset).right(0).h(2).rounded(1).bg(this.t.accent);
    return edge === "top" ? el.top(0) : el.bottom(0);
  }

  aim(next, cx) {
    if (JSON.stringify(next) === JSON.stringify(this.over)) return;
    this.over = next;
    cx.notify();
  }

  // The button went up on a row: a drop where the drag was aimed, else a click on what was pressed.
  release(cx, click) {
    const d = this.drag, o = this.over;
    this.drag = null;
    this.over = null;
    if (d && o) this.drop(d, o);
    else if (d && click) click(d);
    cx?.notify();
  }

  drop(d, o) {
    change((m) => {
      if (d.kind === "folder") return model.moveFolder(m, d.id, o.on === "end" ? {} : o.pos === "into" ? { into: o.id } : { [o.pos]: o.id });
      const dest = o.on === "end" ? { folder: null }
        : o.on === "space" ? { folder: o.folder, [o.pos]: o.id }
        : o.pos === "into" ? { folder: o.id, start: true }
        : { folder: null, [o.pos]: o.id };
      return model.file(m, d.id, dest, { keys: this.keys });
    });
  }

  // Where a drag over a space's row (or a row under it) would land. Only within its machine's part.
  aimAt(w, at, pos, cx) {
    const d = this.drag;
    let next = null;
    if (d.on !== (w.machine ?? null)) next = null;
    else if (d.kind === "folder") {
      // Over a loose space: beside it. Over another folder's spaces: after that folder.
      if (!at.folder) next = { on: "space", id: w.id, folder: null, pos };
      else if (!model.within(this.tree, at.folder, d.id)) next = { on: "folder", id: at.folder, pos: "after" };
    } else if (d.id !== w.id) next = { on: "space", id: w.id, folder: at.folder, pos };
    this.aim(next, cx);
  }

  // ---- the list ----

  // The sidebar top to bottom, from the folders: [{ w, g }] for a space, [{ f, subs, members }] for a
  // folder. Nothing is written here: filing is always the person's.
  arrange() {
    const { side } = this, sp = side.snap.spaces;
    const gitOf = (w) => side.git[this.locations.get(w.id).key] ?? null;
    side.showReady(this.locations);
    const byId = new Map(sp.filter((w) => side.shown.has(w.id)).map((w) => [w.id, { w, g: gitOf(w) }]));
    this.keys = Object.fromEntries(sp.map((w) => [w.id, this.projectKey(w, gitOf(w), this.locations.get(w.id))]));
    const m = this.tree = load(sp.map((w) => w.id));
    const build = (f) => ({ f, subs: model.subfolders(m, f.id).map(build), members: f.spaces.map((id) => byId.get(id)).filter(Boolean) });
    return m.root.flatMap((e) => {
      if (typeof e === "string") return byId.has(e) ? [byId.get(e)] : [];
      return model.parentOf(m, e.id) === null ? [build(e)] : [];
    });
  }

  // The spaces in the order they are drawn, folded folders' included.
  static drawn(top) {
    return top.flatMap((e) => (e.f ? [...SideView.drawn(e.subs), ...e.members.map((r) => r.w)] : [e.w]));
  }

  sections() {
    const { side, t, rail } = this;
    const top = this.arrange();
    const every = (e) => (e.f ? [e.f, ...e.subs.flatMap(every)] : []);
    this.fakeFolders = this.hidden ? names.folderNames(top.flatMap(every)) : null;
    // A project's bots go under the first of its spaces drawn; one with no space goes in the last group.
    const drawn = SideView.drawn(top);
    const { at, rest } = placeTrees(drawn.map((w) => w.id), side.trees);
    this.byProject = new Map(side.trees.map((tree) => [projectId(tree), tree]));
    this.treeAt = at;
    side.placeAgy(drawn, at, rest, this.byProject);
    const remote = [...new Set([...drawn.map((w) => w.machine).filter(Boolean), ...side.machines.map((m) => m.name), ...Object.keys(this.reconnecting)])].sort();
    this.activeAt = -1;
    const out = [];
    const add = (rows) => {
      const i = rows.findIndex((r) => r.reveal);
      if (i >= 0) this.activeAt = out.length + i;
      out.push(...rows.map((r) => r.el));
    };
    const plain = (el) => ({ el });
    if (!remote.length) {
      const mine = this.section(top);
      add(mine.length || !this.loading(null) ? mine : [plain(this.loadingRow(null))]);
    } else {
      const machines = orderMachines([null, ...remote], side.machineOrder ?? []);
      for (const m of machines) {
        const machine = side.machines.find((k) => k.name === m) ?? this.reconnecting[m]?.machine;
        add([plain(this.machineRow(m, machine, m !== machines[0]))]);
        if (!rail && this.rebuilt(m, machine)) continue;
        if (!rail && machine?.state === "needs_login") add([plain(this.loginRow(m))]);
        if (side.folded.has(m)) continue;
        const mine = this.section(top, m);
        add(mine.length ? mine : [plain(this.loading(m) ? this.loadingRow(m) : this.emptyMachineRow(m))]);
      }
    }
    if (rest.length) add(this.others(rest.map((id) => this.byProject.get(id))).map(plain));
    return out;
  }

  // One machine's part (`only`; all of it when there is one machine): its folders and its loose spaces.
  // Returns [{ el, reveal }]: `reveal` marks what to bring into view for the active space.
  section(top, only) {
    const { rail } = this;
    const mine = (r) => only === undefined || (r.w.machine ?? null) === only;
    const out = [];
    // `closes`: the folders whose last row this space's last row is.
    const block = (r, f, depth, closes) => {
      const below = this.under(r.w, 8 + INDENT * depth + MARK_SIZE + MARK_GAP);
      const place = { folder: f?.id ?? null, depth };
      out.push({ el: rail ? railCell(this.compact(r.w, this.t)) : this.spaceRow(r, { ...place, last: !below.length, closes: below.length ? [] : closes }), reveal: r.w.active });
      below.forEach((el, k) => {
        const last = k === below.length - 1;
        out.push({ el: rail ? el : this.underRow(el, r.w, { ...place, last, closes: last ? closes : [] }, k) });
      });
    };
    // Every space a folder holds, its subfolders' too: what a folded folder speaks for.
    const inside = (e) => [...e.subs.flatMap(inside), ...e.members.filter(mine).map((r) => r.w)];
    const folder = (e, depth, closes) => {
      const members = e.members.filter(mine), all = inside(e);
      out.push({ el: this.folderRow(e.f, all, depth), reveal: e.f.folded && all.some((w) => w.active) });
      if (e.f.folded) return;
      if (!members.length && !e.subs.length) {
        if (!rail) out.push({ el: this.emptyFolderRow(e.f, depth) });
        return;
      }
      const shut = [e.f.id, ...closes];
      e.subs.forEach((s, j) => folder(s, depth + 1, !members.length && j === e.subs.length - 1 ? shut : []));
      members.forEach((r, j) => block(r, e.f, depth + 1, j === members.length - 1 ? shut : []));
    };
    for (const e of top) {
      if (!e.f) { if (mine(e)) block(e, null, 0, []); }
      else if (e.f.on === (only ?? null)) folder(e, 0, []);
    }
    return out;
  }

  // ---- machines ----

  loading(m) {
    const { side } = this, state = this.layouts.get(m);
    return state === "loading" || (!state && side.machines.some((k) => k.name === m && k.state === "connected"))
      || side.snap.spaces.some((w) => (w.machine ?? null) === m && !side.shown.has(w.id));
  }

  loadingRow(m) {
    return h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(this.rail ? 0 : 8).items_center()
      .when(this.rail, (el) => el.justify_center()).text_size(12).text_color(this.t.dim).child(this.rail ? "…" : "Loading…");
  }

  rebuilt(m, machine) {
    return Boolean(this.reconnecting[m]) || (machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? ""));
  }

  toggleMachine(m, cx) {
    const { folded } = this.side;
    if (folded.has(m)) folded.delete(m); else folded.add(m);
    store("machines.folded", [...folded]);
    cx.notify();
  }

  // A folded machine's panes waiting on the person (rows.js machineAsksOf), as one chip beside the
  // connection dot; its tooltip lists each "space: text".
  machineChip(m) {
    const { side, t } = this;
    const asks = machineAsksOf({ spaces: side.snap.spaces.map((w) => ({ ...w, name: names.space(w.name ?? "") })), panes: side.snap.panes ?? [],
      machine: m, terminalOf: (p) => side.coreTerminal(p), heldOf: (a) => side.heldOf(a), now: side.now });
    const text = machineAsksText(asks);
    if (!text) return null;
    // Each is "space: question"; a made-up space name has no colon.
    const line = (x) => (this.hidden ? `${x.slice(0, x.indexOf(": "))}: ${ASKED}` : x);
    const color = asks.blocked.length ? t.blocked : t.ansi3;
    const tip = [...asks.blocked.map((x) => `Permission \u00b7 ${line(x)}`), ...asks.owner.map((x) => `Waiting on you \u00b7 ${line(x)}`)].join("\n");
    return div().id(`machine-asks-${m ?? "local"}`).flex_none().px(6).h(18).rounded(5).bg(color + "26").text_size(10.5)
      .font_semibold().text_color(color).flex().items_center().tooltip(tip).child(text);
  }

  // A machine's header: click folds it, right-click opens the root menu for it. Hovered, every header
  // but the first can move to the top; the order is this person's (localStorage machines.order).
  machineRow(m, machine, movable) {
    const { side, t, rail } = this, id = m ?? "local";
    const connected = !m || machine?.state === "connected";
    const login = machine?.state === "needs_login", rebuilt = this.rebuilt(m, machine), repair = this.reconnecting[m];
    const label = names.machine(m) ?? "This computer";
    const state = (machine?.state ?? "asleep").replace(/_/g, " ");
    const failed = repair?.error && this.unsaid(repair.error, "Couldn't connect."); // it can name the machine
    const dot = div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim);
    const mark = icon(m ? "server" : "monitor", 13);
    const small = (el) => el.flex_none().px(4).rounded(4).hover((s) => s.bg(t.hover).text_color(t.foreground));
    const head = h_flex().id(`machine-${id}`).h(26).flex_none().gap(7).items_center().text_size(11).text_color(t.dim)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_hover((over, cx) => this.setHover(over ? `machine-${id}` : null, cx, `machine-${id}`))
      .on_mouse_down("right", () => this.menu("root", { machine: m }))
      .on_click((_e, cx) => (rail && login ? run("app.settings", { section: "machines" }) : this.toggleMachine(m, cx)));
    if (rail) return railCell(head.mt(4).w(RAIL_CELL).justify_center().rounded(6)
      .tooltip(login ? `${label} needs a login` : m ? `${label} · ${state}` : label)
      .child(div().relative().flex_none().child(mark)
        .when(Boolean(m), (el) => el.child(div().absolute().right(-3).bottom(-2).child(dot)))));
    const top = small(div().id(`machine-top-${id}`)).child("↑");
    const asks = side.folded.has(m) ? this.machineChip(m) : null;
    return head.px(8)
      .when(machine?.keeps_running_after_logout === false, (el) => el.child(div().id(`machine-logout-${m}`).flex_none().text_color(t.blocked)
        .tooltip("Agents stop when you disconnect. Click for the fix.")
        .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }); }).child("⚠")))
      .child(mark)
      .child(div().flex_1().min_w(0).truncate().child(label))
      // Always there at the same size, so hovering changes no layout; pressable only while hovered.
      .when(movable, (el) => el.child(this.hover !== `machine-${id}` ? top.opacity(0) : top.tooltip("Move to top").on_click((_e, cx) => {
        cx.stop_propagation();
        side.machineOrder = movedToTop(side.machineOrder ?? [], m);
        store("machines.order", side.machineOrder);
        cx.notify();
      })))
      .when(!connected && !rebuilt && !login, (el) => el.child(div().flex_none().child(state)))
      .when(rebuilt, (el) => el.child(div().flex_none().max_w(140).truncate().child(failed || "rebuilt ·"))
        .child(div().id(`machine-connect-${m}`).flex_none().text_color(repair?.error ? t.blocked : t.muted).hover((s) => s.text_color(t.foreground))
          .tooltip(failed || "This machine was rebuilt or replaced. Click to connect to the new one.")
          .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
          .child(repair?.busy ? "Connecting…" : "Connect")))
      .when(connected, (el) => el.child(small(div().id(`machine-add-${id}`)).tooltip("New space there")
        .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", m ? { machine: m } : {}); }).child("+")))
      .when(Boolean(asks), (el) => el.child(asks))
      .child(dot)
      .child(chevron(side.folded.has(m)));
  }

  // A machine that asks for a login: the command, with a Copy (the real one, even while names are hidden).
  loginRow(m) {
    const { t } = this, command = `hc machine login ${m}`, shownCommand = `hc machine login ${names.machine(m)}`;
    return v_flex().id(`machine-login-${m}`).px(8).pb(6).gap(3).flex_none()
      .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
      .child(h_flex().gap(5).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(shownCommand))
        .child(div().id(`machine-login-copy-${m}`).flex_none().px(5).py(2).rounded(4).text_size(11).text_color(t.foreground).bg(t.raised)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(command); this.copied = command; cx.notify(); })
          .child(this.copied === command ? "Copied" : "Copy")));
  }

  emptyMachineRow(m) {
    const { t, rail } = this;
    const el = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().gap(7).items_center().rounded(7).text_size(12).text_color(t.dim)
      .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click(() => run("space.new", m ? { machine: m } : {})).child(icon("plus", 12));
    return rail ? railCell(el.w(RAIL_CELL).justify_center().tooltip(`New space on ${names.machine(m) ?? "this computer"}`))
      : el.px(8).child("New space there");
  }

  // Pairs a rebuilt machine again under its name: removed, then added as it was. Asked for by a click.
  reconnect(machine, cx) {
    const { name } = machine;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    const keep = () => store("machines.reconnecting", this.reconnecting);
    Object.assign(state, { busy: true, error: null });
    keep();
    cx.notify();
    cx.spawn(async (cx) => {
      const ask = async (args) => {
        const r = await hc([...args, "--json"]);
        if (r.code === 0) return;
        let error = null;
        try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
        throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
      };
      try {
        if (!state.removed) { await ask(["machine", "rm", name]); state.removed = true; keep(); }
        await ask(["machine", "add", ...(machine.via ? ["--via"] : []), machine.target, "--name", name,
          ...(machine.session ? ["--session", machine.session] : []), ...(machine.temporary ? ["--temp"] : [])]);
        this.side.folded.delete(name);
        store("machines.folded", [...this.side.folded]);
        delete this.reconnecting[name];
      } catch (e) { Object.assign(state, { error: String(e.message ?? e), busy: false }); }
      keep();
      this.side.refreshMachines(cx);
    });
  }

  /** Machines that answer again: their reconnect record has served, unless it is still running. */
  machinesRead(machines) {
    const served = machines.filter((m) => m.state === "connected" && this.reconnecting[m.name] && !this.reconnecting[m.name].busy);
    if (!served.length) return;
    for (const m of served) delete this.reconnecting[m.name];
    store("machines.reconnecting", this.reconnecting);
  }

  // ---- folders ----

  // A folder's header: click folds, drag reorders or nests it, a space dropped on it goes in. Folded, it
  // speaks for its spaces: how many, and a mark when one needs you. Hovered, a + makes a space in it.
  folderRow(f, inside, depth = 0) {
    const { t, rail, drag, over } = this, id = `folder-${f.id}`;
    const style = this.styles[f.id], indent = INDENT * depth;
    const aimed = over?.on === "folder" && over.id === f.id, into = aimed && over.pos === "into";
    const loud = f.folded ? ["blocked", "done"].find((s) => inside.some((w) => this.statusOf(w) === s)) : null;
    const active = f.folded && inside.some((w) => w.active);
    const toggle = () => change((m) => model.setFolded(m, f.id, !f.folded));
    const open = () => this.menu("folder", { id: f.id });
    const label = this.fakeFolders?.get(f.id) ?? f.name;
    const alarm = () => div().flex_none().text_color(tone(t, loud)).child(glyph(loud));
    if (rail) return railCell(h_flex().id(id).relative().w(RAIL_CELL).h(26).rounded(6).justify_center().items_center()
      .tooltip(f.folded && inside.length ? `${label} · ${inside.length}` : label)
      .when(active, (el) => el.bg(t.selected)).when(!active, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(toggle).on_mouse_down("right", open)
      .child(folderMark(t, style, 13, f.folded ? t.muted : t.dim))
      .when(Boolean(loud), (el) => el.child(alarm().absolute().right(5))));
    return h_flex().relative().id(id).h(28).flex_none().pl(8 + indent).pr(8).gap(MARK_GAP).items_center().rounded(7)
      .text_color(active ? t.foreground : t.muted)
      .when(into, (el) => el.bg(t.selected)).when(!into, (el) => el.hover((s) => s.bg(t.hover)))
      .when(Boolean(over) && drag?.kind === "folder" && drag.id === f.id, (el) => el.opacity(0.5))
      .when(aimed && over.pos === "before", (el) => el.child(this.line("top", indent)))
      .when(aimed && over.pos === "after" && f.folded, (el) => el.child(this.line("bottom", indent)))
      .on_mouse_down("left", () => { this.drag = { kind: "folder", id: f.id, on: f.on }; this.over = null; })
      .on_mouse_move((e, cx) => {
        const d = this.drag;
        if (!d) return;
        const y = e.local_position?.y ?? 0, h = e.bounds?.height ?? 0;
        let next = null;
        // Only among one machine's folders. A folder never goes into itself or a folder inside it.
        if (d.on !== f.on) next = null;
        else if (d.kind === "folder") {
          if (!model.within(this.tree, f.id, d.id)) next = { on: "folder", id: f.id, pos: y < h * 0.3 ? "before" : y > h * 0.7 && f.folded ? "after" : "into" };
        } else next = { on: "folder", id: f.id, pos: y < BEFORE_ZONE && model.parentOf(this.tree, f.id) === null ? "before" : "into" };
        this.aim(next, cx);
      })
      .on_mouse_up("left", (_e, cx) => this.release(cx, (d) => { if (d.kind === "folder" && d.id === f.id) toggle(); }))
      .on_mouse_down("right", open)
      .on_hover((over, cx) => this.setHover(over ? id : null, cx, id))
      .child(markSlot().child(folderMark(t, style, 14, active ? t.muted : t.dim)))
      .child(div().flex_1().min_w(0).truncate().font_medium().child(label))
      .when(Boolean(loud), (el) => el.child(alarm()))
      .when(f.folded && inside.length > 0, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(String(inside.length))))
      .when(this.hover === id && !drag, (el) => el.child(this.plus(`folder-new-${f.id}`,
        f.on ? `New space in ${label}, on ${names.machine(f.on)}` : `New space in ${label}`, (cx) => this.newSpaceIn(f, cx))))
      .child(chevron(f.folded).text_color(t.dim));
  }

  // An open folder with nothing in it: somewhere to drop the first space.
  emptyFolderRow(f, depth = 0) {
    const { t, over } = this;
    const aimed = over?.on === "folder" && over.id === f.id;
    return h_flex().relative().id(`folder-empty-${f.id}`).h(24).flex_none().pl(8 + INDENT * (depth + 1) + MARK_SIZE + MARK_GAP).pr(8)
      .items_center().rounded(7).text_size(11.5).text_color(t.dim)
      .when(aimed && over.pos === "into", (el) => el.bg(t.selected))
      .when(aimed && over.pos === "after", (el) => el.child(this.line("bottom", 0)))
      .on_mouse_move((_e, cx) => {
        const d = this.drag;
        if (d) this.aim(d.on !== f.on || (d.kind === "folder" && model.within(this.tree, f.id, d.id)) ? null : { on: "folder", id: f.id, pos: "into" }, cx);
      })
      .on_mouse_up("left", (_e, cx) => this.release(cx))
      .on_mouse_down("right", () => this.menu("folder", { id: f.id }))
      .child("No spaces");
  }

  // The room under the list: a drop there goes last, out of every folder. Right-click: the root menu.
  tail() {
    return div().relative().id("spaces-tail").flex_1().min_h(18)
      .when(this.over?.on === "end", (el) => el.child(this.line("top", 0)))
      .on_mouse_move((_e, cx) => { if (this.drag) this.aim({ on: "end" }, cx); })
      .on_mouse_up("left", (_e, cx) => this.release(cx))
      .on_mouse_down("right", () => this.menu("root"));
  }

  // ---- a space ----

  // `at`: { folder, depth, last: its own last row, closes: the folders that row is the last of }.
  spaceRow({ w, g }, at) {
    const { t, drag, over, side } = this, id = `space-${w.id}`;
    const inset = INDENT * at.depth, letters = lettersOn();
    const aimed = over?.on === "space" && over.id === w.id;
    const sessions = this.activity.get(w.id)?.count ?? 0;
    const status = this.statusOf(w);
    const mark = this.iconOf(w), fill = markFill(t, this.colors[w.id], letters);
    const label = names.space(w.name);
    // With dots, a leading emoji is the mark and leaves the name.
    const emoji = !mark && !letters ? EMOJI.exec(label)?.[0] : null;
    const owner = side.waiting?.get(w.id) ?? null, held = side.agyHeldSpaces?.get(w.id) ?? null;
    const canFold = this.folded.has(w.id) || at.last === false;
    const compact = this.width - inset < 230;
    return v_flex().relative().id(id).pl(8 + inset).pr(8).h(30).flex_none().justify_center().rounded(7)
      .when(w.active, (el) => el.bg(t.selected)).when(!w.active, (el) => el.hover((s) => s.bg(t.hover)))
      .when(Boolean(over) && drag?.kind === "space" && drag.id === w.id, (el) => el.opacity(0.5))
      .when(aimed && over.pos === "before", (el) => el.child(this.line("top", inset)))
      .when(aimed && over.pos === "after" && at.last, (el) => el.child(this.line("bottom", inset)))
      .when(over?.on === "folder" && over.pos === "after" && at.closes.includes(over.id), (el) => el.child(this.line("bottom", 0)))
      .on_mouse_down("left", () => { this.drag = { kind: "space", id: w.id, on: w.machine ?? null }; this.over = null; })
      .on_mouse_move((e, cx) => { if (this.drag) this.aimAt(w, at, (e.local_position?.y ?? 0) < (e.bounds?.height ?? 0) / 2 ? "before" : "after", cx); })
      .on_mouse_up("left", (_e, cx) => this.release(cx, (d) => { if (d.id === w.id) run("space.select", { id: w.id }); }))
      .on_mouse_down("right", () => this.menu("space", { id: w.id, git: g ? (g.linked ? "linked" : "main") : null, open: this.project(w, g) }))
      .on_hover((on, cx) => this.setHover(on ? id : null, cx, id))
      .child(h_flex().gap(MARK_GAP).items_center()
        .child(this.press(markSlot().id(`space-icon-${w.id}`).tooltip("Color & icon"), () => openOverlay(appearanceOverlay({ id: w.id, folder: false })))
          .child(mark ? spaceTile(mark, fill) : letters ? letterTile(label, fill)
            : emoji ? div().text_size(13).child(emoji) : div().size(12).rounded(4).bg(fill))
          .when(sessions > 0, (el) => el.child(this.badge(sessions, status, w.active, !letters && !mark))))
        .child(div().flex_initial().min_w(compact ? 32 : SIDE_MIN).truncate().text_color(w.active ? t.foreground : t.muted)
          .child(emoji ? label.slice(emoji.length).trimStart() : label))
        .when(Boolean(held), (el) => el.child(this.dot(`needs-space-${w.id}`, t.blocked, `Needs you: ${this.unsaid(held)}`)))
        .when(Boolean(owner) && !held, (el) => el.child(this.dot(`owner-${w.id}`, t.ansi3, `Waiting on you: ${this.unsaid(owner)}`)))
        .child(g ? this.gitTail(g, w, compact) : div().flex_1())
        .when(this.hover === id && !drag, (el) => el.child(this.plus(`space-add-${w.id}`, "New coding agent here", () => newAgent(w.id, side.newMenu !== false))))
        .when(canFold, (el) => el.child(this.agentsFold(w))));
  }

  dot(id, color, tip) { return div().id(id).size(6).rounded(3).flex_none().bg(color).tooltip(tip); }

  // A space's own mark: the Color & Icon dialog's, else the older icon dialog's, else none (a letter).
  iconOf(w) { return this.spaceIcons[w.id] ?? (typeof this.oldIcons[w.id] === "string" ? { kind: "image", file: this.oldIcons[w.id] } : this.oldIcons[w.id]) ?? null; }

  // The space's most urgent state: Herdr's own, its agents' and helpers', and a question read off a screen.
  statusOf(w) {
    if (this.side.agyHeldSpaces?.has(w.id)) return "blocked";
    return urgent(w.status, this.activity?.get(w.id)?.status);
  }

  // A control inside a row: its press neither begins a drag nor selects or folds the row.
  press(el, action) {
    return el.cursor_pointer().on_mouse_down("left", (_e, cx) => cx?.stop_propagation())
      .on_click((_e, cx) => { cx?.stop_propagation(); action(cx); });
  }

  plus(id, tip, action) {
    return this.press(h_flex().id(id).size(18).mx(-3).flex_none().rounded(4).items_center().justify_center().text_color(this.t.dim)
      .hover((s) => s.bg(this.t.hover).text_color(this.t.foreground)).tooltip(tip), action).child(icon("plus", 12));
  }

  agentsFold(w) {
    const folded = this.folded.has(w.id);
    return this.press(h_flex().id(`agents-fold-${w.id}`).size(18).mr(-4).flex_none().rounded(4).items_center().justify_center().text_color(this.t.dim)
      .hover((s) => s.bg(this.t.hover).text_color(this.t.foreground)).tooltip(folded ? "Show agents" : "Hide agents"), (cx) => {
      if (folded) this.folded.delete(w.id); else this.folded.add(w.id);
      store(FOLDED, [...this.folded]);
      cx?.notify();
    }).child(chevron(folded));
  }

  // How many agents a space has, on its mark's corner, in the color of the most urgent one.
  badge(n, status, selected, beside) {
    const { t } = this, loud = ["blocked", "done", "working"].includes(status);
    const count = h_flex().h(11).min_w(11).px(n > 9 ? 2 : 0).rounded(6).items_center().justify_center()
      .when(loud, (el) => el.bg(tone(t, status))).when(!loud, (el) => el.border_1().border_color(t.dim))
      .text_size(8.5).font_semibold().text_color(loud ? t.chrome : t.foreground).child(String(n));
    return div().absolute().when(!beside, (el) => el.top(-5).right(-6)).when(beside, (el) => el.top(-4).left(11))
      .flex_none().child(cutout(count, selected, t, 7));
  }

  // Only what's unusual, after the name: "herdr · spike ↑2 ↓1". The repo or branch goes when the name
  // already says it, and master/main go: nearly every space is on one. The tooltip says it all.
  gitTail(g, w, compact) {
    const { t } = this, raw = g.branch ?? "detached";
    const full = w.name.toLowerCase(), emoji = EMOJI.exec(w.name)?.[0];
    const label = emoji ? w.name.slice(emoji.length).trim().toLowerCase() : full;
    const same = (s) => [full, label].includes(s.toLowerCase());
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const where = [same(g.name) ? "" : names.repo(g.name), branch && names.branch(branch)].filter(Boolean).join(" · ");
    const counts = [g.ahead > 0 ? `↑${g.ahead}` : "", g.behind > 0 ? `↓${g.behind}` : ""].filter(Boolean).join(" ");
    return h_flex().flex_auto().min_w(where && !compact ? SIDE_MIN : 0).when(compact, (el) => el.overflow_hidden())
      .justify_end().items_center().text_size(11.5).text_color(t.dim)
      .when(Boolean(where || counts), (el) => el.child(h_flex().id(`git-${w.id}`).min_w(0).gap(5).items_center()
        .tooltip([`${names.repo(g.name)} · ${names.branch(raw)}`, counts].filter(Boolean).join(" "))
        .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().child(where)))
        .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`↑${g.ahead}`)))
        .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`↓${g.behind}`)))));
  }

  // A space on the rail: its mark, its name in a tooltip, and its state last.
  compact(w, t) {
    const label = names.space(w.name), mark = this.iconOf(w), letters = lettersOn();
    const fill = markFill(t, this.colors[w.id], letters), emoji = letters ? null : EMOJI.exec(label)?.[0];
    const owner = this.side.waiting?.get(w.id) ?? null, held = this.side.agyHeldSpaces?.get(w.id) ?? null;
    const status = this.statusOf(w), quiet = !owner || status === "blocked" || held;
    return h_flex().id(`space-${w.id}`).relative().w(RAIL_CELL).h(26).rounded(6).justify_center().items_center().cursor_pointer()
      .when(w.active, (el) => el.bg(t.selected)).when(!w.active, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => run("space.select", { id: w.id }))
      .on_mouse_down("right", () => this.menu("space", { id: w.id }))
      .tooltip([label, held ? `Needs you: ${this.unsaid(held)}` : owner ? `Waiting on you: ${this.unsaid(owner)}` : null].filter(Boolean).join(" · "))
      .child(mark ? spaceTile(mark, fill) : letters ? letterTile(label, fill)
        : emoji ? div().text_size(14).child(emoji) : div().size(14).rounded(5).bg(fill))
      .child(div().absolute().right(2).text_size(10).text_color(quiet ? tone(t, status) : t.ansi3).child(glyph(quiet ? status : "done")));
  }

  // ---- under a space ----

  // A row under space `w`: a drag over it aims after the space, and the drop line goes under its last row.
  underRow(el, w, at, k) {
    const { over } = this, aimed = over?.on === "space" && over.id === w.id;
    return div().relative().id(`under-${w.id}-${k}`).flex_none()
      .when(aimed && over.pos === "after" && at.last, (el) => el.child(this.line("bottom", INDENT * at.depth)))
      .when(over?.on === "folder" && over.pos === "after" && at.closes.includes(over.id), (el) => el.child(this.line("bottom", 0)))
      .on_mouse_move((_e, cx) => { if (this.drag) this.aimAt(w, at, "after", cx); })
      .on_mouse_up("left", (_e, cx) => this.release(cx))
      .child(el);
  }

  // A space's rows: its project's bots, then its plain agents, pinned ones first, each with its helpers.
  // Its agents' order (agent.next) is the drawn one, whether or not they are folded.
  under(w, pl) {
    const { side } = this;
    const tree = this.byProject.get(this.treeAt.get(w.id)) ?? null;
    const plain = spaceRowOrder({ tree, agents: side.spaceAgents(w).filter((x) => !this.nested.has(x.a.address)), open: side.open })
      .filter((d) => d.kind === "agent" && !d.sub).map((d) => d.agent);
    const rows = [...(tree ? this.botBlock(tree, pl) : []),
      ...pinnedFirst(plain, (x) => Boolean(x.a.pinned)).flatMap((x) => this.plainAgent(x, pl))];
    return this.folded.has(w.id) ? [] : rows;
  }

  // The status mark at a row's end. `a` carries the drawn status; `row` is its terminals() row.
  mark(address, status, { row = null, held = null, rate = null } = {}) {
    const { side, t } = this;
    const busy = side.runs(t, address);
    if (busy) return busy;
    const unread = status === "idle" && Boolean(this.unread[address]);
    const question = ownerQuestionOf(row ?? undefined, status, side.now), asks = Boolean(question);
    const el = side.status(t, { status: unread ? "done" : status }, side.reportOf(address), question && this.unsaid(question),
      held && { ...held, question: this.unsaid(held.question) }, rate);
    // Only a listed agent settles its mark; a question outranks it.
    return this.rowOf.has(address) && status === "idle" && !asks ? unreadMark(t, address, status, unread, el) : el;
  }

  // Helpers' rows under a row at `pl`, unless folded. `helpers`: [{ address, lines, name, ... }].
  helperRows(helpers, fold, pl) {
    const rows = helpers.map((h) => {
      if (this.rowOf.has(h.address)) this.order.push(h.address);
      if (fold.folded) return null;
      if (this.rail) return this.railAgent(h.address, h.program, h.name, h.status, h.held, h.onClick, h.onMenu);
      const bold = h.status === "blocked" || h.status === "done";
      return helperRow(this.t, { id: h.id, lines: h.lines, pic: this.side.programIcon(h.program, 14, this.t) ?? icon("terminal", 14).text_color(this.t.dim),
        name: this.said(h.name, h.program), more: h.more, machine: h.machine, focused: this.openAt === h.address, bold,
        mark: this.mark(h.address, h.status, { row: h.row, held: h.held }), onClick: h.onClick, onMenu: h.onMenu, pl: pl + 4 });
    });
    return rows.filter(Boolean);
  }

  // What a row says, made up while names are hidden (a program's own name stays).
  said(name, program) { return this.hidden ? alias.label(name, program?.name) : name; }

  // Free text (a question, a warning, a note) can hold any name: while names are hidden, `plain` instead.
  unsaid(text, plain = ASKED) { return this.hidden ? plain : text; }

  plainAgent({ terminal, a, subs }, pl) {
    const { side, t } = this;
    if (!a.extra) this.order.push(a.address);
    const held = side.heldOf(terminal), status = held ? "blocked" : a.status;
    const kids = subs.map(({ k, lines }) => {
      const on = side.heldOf(k.address), st = on ? "blocked" : kidStatus(k, side.listed);
      return { id: `sub-${k.address}`, address: k.address, lines, program: k.program, name: k.name || k.template || k.program?.name || k.address,
        more: "", machine: null, status: st, held: on, row: k,
        onClick: () => side.focusOrPeek(k.address),
        onMenu: () => openRowMenu({ terminal: k.address, kind: "helper", machine: machineOf(k.address) }) };
    });
    const helpers = helpersFold(terminal, kids.map((k) => k.status), this.choices, this.foldHelpers);
    // Not in agents() (no status, or a renamed machine): agent.focus wouldn't know it; its pane does.
    const onClick = () => (a.extra || a.alias ? run("pane.focus", { pane: a.pane }) : side.focusOrPeek(a.address));
    const onMenu = () => openRowMenu({ terminal, kind: "agent", machine: machineOf(terminal) });
    const name = a.extra ? a.name : side.agentName(a);
    const machine = a.address.includes("/") ? names.machine(a.address.split("/")[0]) : null;
    const below = this.helperRows(kids, helpers, pl);
    if (this.rail) return [this.railAgent(terminal, a.program, name, status, held, onClick, onMenu), ...below];
    const id = `ag-${a.address}`;
    const mark = a.extra && !status
      ? div().id(`unknown-${a.address}`).size(7).mx(3).flex_none().rounded(4).bg(t.unknown).tooltip("No status reported")
      : this.mark(terminal, status, { row: side.byAddress.get(terminal), held });
    const own = !a.extra && !a.alias, open = this.openAt === terminal;
    // Helpers end with their agent: then the × asks first, as the menu's Close does.
    const onClose = !own || status !== "idle" || !a.pane ? null
      : helpers.count > 0 ? () => openRowMenu({ terminal, kind: "agent", machine: machineOf(terminal), step: "close" })
        : () => run("pane.close", { pane: a.pane });
    return [agentRow(t, { id, address: terminal, pic: side.programIcon(a.program, 15, t), name: this.said(name, a.program),
      color: status === "idle" && !open ? t.muted : t.foreground, bold: status === "done" || (status === "idle" && Boolean(this.unread[a.address])),
      machine, tip: [this.said(name, a.program), machine].filter(Boolean).join(" · "),
      since: typeof a.since === "number" ? a.since : 0, now: side.now, focused: open,
      hovered: this.hover === id, setHovered: (next, was) => this.setHover(next, null, was),
      pinned: own && (!machine || REMOTE_PIN) ? Boolean(a.pinned) : undefined, onClose,
      helpers, mark, onClick, onMenu, pl }), ...below];
  }

  // An agent on the rail: its program's icon and its state; every one stays reachable.
  railAgent(address, program, name, status, held, onClick, onMenu) {
    const { side, t } = this;
    const loud = status === "blocked" || status === "done" || (status === "idle" && this.unread[address]);
    return railCell(h_flex().id(`rail-agent-${address}`).relative().w(RAIL_CELL).h(26).rounded(6).flex_none().items_center().justify_center().cursor_pointer()
      .when(this.openAt === address, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
      .tooltip([this.said(name, program), held?.question && this.unsaid(held.question)].filter(Boolean).join(" · "))
      .on_click((_e, cx) => onClick(cx)).on_mouse_down("right", () => onMenu())
      .child(side.programIcon(program, 13, t) ?? icon("terminal", 13).text_color(t.dim))
      .child(div().absolute().right(2).text_size(10).text_color(loud ? tone(t, status === "idle" ? "done" : status) : status === "working" ? t.working : t.dim)
        .child(glyph(loud ? "done" : status))));
  }

  // ---- bots ----

  // A project's bots as rows, dimmed while its machine hasn't confirmed them since Herdr started.
  botBlock(tree, pl) {
    const { side, t, rail } = this;
    const rows = botRows(tree, { open: side.open, holds: (n) => side.botTerminal(n, tree) !== null });
    return rows.flatMap((r) => {
      if (r.kind === "bot") return r.stopped && rail ? [] : this.bot(r, tree, pl + 14 * r.depth);
      if (rail) return [];
      if (r.kind === "notice") return [h_flex().id(`row-${r.id}`).h(24).flex_none().pl(pl).pr(8).items_center().text_size(11).text_color(t.dim)
        .child(div().flex_1().min_w(0).truncate().child(`${names.space(base(tree.key))}: ${r.text === "no main bot" ? r.text : this.unsaid(r.text, "its bots need a look")}`))];
      const category = r.kind === "category", title = category && this.hidden ? alias.folder(r.title) : r.title;
      return [this.foldRow(`row-${r.id}`, category ? title : r.text, r.open, pl, () => side.open.set(r.id, !r.open), r.sub && this.unsaid(r.sub, ""), category)];
    });
  }

  // A small row that folds what is under it: a category, the stopped bots, the other projects.
  foldRow(id, label, open, pl, act, sub = null, heading = false) {
    const { t } = this;
    return h_flex().id(id).h(24).flex_none().pl(pl).pr(8).gap(7).items_center().rounded(7).text_size(11.5).text_color(t.dim).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { act(); cx?.notify(); })
      .child(div().flex_none().when(heading, (el) => el.font_semibold().text_color(t.muted)).child(label))
      .child(div().flex_1().min_w(0).truncate().child(sub ?? ""))
      .child(chevron(!open));
  }

  // A bot: an agent row with the bot's name in its ink and its small character beside the program's
  // icon. Its role and model are in the tooltip. A stopped one opens its menu, where Start is.
  bot(r, tree, pl) {
    const { side, t } = this, n = r.node, b = n.bot;
    const facts = side.botFacts(n, tree);
    const { live, terminal, held } = facts;
    if (live) this.order.push(live.terminal);
    const kids = this.botHelpers(r);
    const helpers = helpersFold(terminal, kids.map((k) => k.status), this.choices, this.foldHelpers);
    const onMenu = () => side.openBotMenu(n, tree);
    const onClick = terminal ? facts.onClick : onMenu;
    const program = side.botProgram(n);
    const below = this.helperRows(kids, helpers, pl);
    const pet = side.pet(b, facts.pose, r.stopped ? 14 : 16, this.dark);
    if (this.rail) return [this.railAgent(terminal, program, b.name, facts.status, held, onClick, onMenu), ...below];
    const id = `row-${r.id}`, a = this.rowOf.get(live?.terminal), second = side.botSecond(r, tree);
    const machine = tree.machine ? names.machine(tree.machine) : null;
    const tag = (key, color, tip, text) => div().id(key).flex_none().text_size(10).text_color(color).tooltip(tip).child(text);
    const tags = [
      live?.duplicate ? tag(`dup-${b.id}`, t.blocked, "More than one pane carries this bot; the newest counts", "×2") : null,
      n.parentMark ? tag(`parent-${b.id}`, t.muted, this.unsaid(parentMarkText(n.parentMark), "Its hc parent is not its lead's pane"), "↑") : null,
      n.warning ? tag(`warn-${b.id}`, t.blocked, this.unsaid(n.warning, "This bot's setup needs a look"), "!") : null,
      r.planned ? tag(`wave-${b.id}`, t.dim, (b.planned.note && this.unsaid(b.planned.note, "Planned")) || "Planned", `Wave ${b.planned.wave}`) : null,
    ].filter(Boolean);
    const mark = live || held
      ? this.mark(terminal, live ? facts.status : "blocked", { row: live ? side.byAddress.get(terminal) : null, held, rate: n.rateLimited ?? null })
      : div().w(13).flex_none();
    return [agentRow(t, { id, address: terminal, pic: side.programIcon(program, 15, t) ?? icon("terminal", 15).text_color(t.dim), bot: pet,
      name: this.said(b.name), color: r.stopped ? t.muted : side.inkOf(b, this.dark), bold: r.main || facts.status === "done", tags,
      machine: r.main ? machine : null, tip: [this.said(b.name), this.hidden ? null : second, machine].filter(Boolean).join(" · "),
      since: typeof a?.since === "number" ? a.since : 0, now: side.now,
      focused: Boolean(terminal) && this.openAt === terminal, dim: r.stopped || Boolean(tree.stale),
      hovered: this.hover === id, setHovered: (next, was) => this.setHover(next, null, was),
      pinned: a && (!machineOf(a.address) || REMOTE_PIN) ? Boolean(a.pinned) : undefined, helpers, mark, onClick, onMenu, pl }), ...below];
  }

  botHelpers(r) {
    const { side } = this, list = r.node.helpers ?? [], lines = linesOf(list.map((h) => h.depth));
    return list.map((h, i) => {
      const held = side.heldOf(h.terminal), status = held ? "blocked" : kidStatus({ address: h.terminal, status: h.status }, side.listed);
      return { id: `row-h:${h.terminal}`, address: h.terminal, lines: lines[i], program: h.program, name: h.name,
        more: this.hidden ? "" : [h.template, h.model, h.effort].filter(Boolean).join(" · "),
        machine: h.terminal.includes("/") ? names.machine(h.terminal.split("/")[0]) : null, status, held, row: side.byAddress.get(h.terminal),
        onClick: (cx) => side.openWorker({ kind: "helper", helper: h, owner: r.node.bot.id, ownerTerminal: r.node.live?.terminal ?? null }, cx),
        onMenu: () => openRowMenu({ terminal: h.terminal, kind: "helper", machine: machineOf(h.terminal) }) };
    });
  }

  // The projects with bots and no open space, last. Start opens a space on the project's main bot.
  others(trees) {
    const { side, t, rail } = this;
    const start = (b, cx) => side.startFromRow(b.id, cx);
    if (rail) return trees.map((tree) => {
      const b = side.startable(tree), main = tree.main;
      const held = main && !main.planned && side.heldOf(side.botTerminal(main, tree));
      return railCell(h_flex().id(`project-${projectId(tree)}`).w(RAIL_CELL).h(26).rounded(6).flex_none().justify_center().items_center().hover((s) => s.bg(t.hover))
        .tooltip([main ? this.said(main.bot.name) : null, names.space(base(tree.key))].filter(Boolean).join(" · "))
        .when(Boolean(b), (el) => el.cursor_pointer().on_click((_e, cx) => start(b, cx)))
        .when(Boolean(main), (el) => el.on_mouse_down("right", () => side.openBotMenu(main, tree)))
        .child(main ? side.pet(main.bot, held ? "needs-you" : main.pose, 18, this.dark) : icon("folder", 13).text_color(t.dim)));
    });
    const open = side.open.get(OTHERS) ?? true;
    const head = this.foldRow(OTHERS, "Other projects", open, 8, () => side.open.set(OTHERS, !open), null, true);
    if (!open) return [head];
    return [head, ...trees.flatMap((tree) => {
      const b = side.startable(tree), id = projectId(tree);
      return [h_flex().id(`project-${id}`).h(28).flex_none().px(8).gap(MARK_GAP).items_center().text_size(12).text_color(t.dim)
        .child(markSlot().child(icon("folder", 13)))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(names.space(base(tree.key))))
        .when(Boolean(tree.machine), (el) => el.child(div().flex_none().text_size(10).child(names.machine(tree.machine))))
        .when(Boolean(b), (el) => el.child(div().id(`project-start-${id}`).flex_none().px(7).py(1).rounded(999).border_1().border_color(t.border)
          .text_size(11).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => start(b, cx)).child("Start"))), ...this.botBlock(tree, 8 + MARK_SIZE + MARK_GAP)];
    })];
  }

  // ---- small parts ----

  headButton(id, name, tip, action) {
    const { t } = this;
    return h_flex().id(id).size(26).flex_none().items_center().justify_center().rounded(7).text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(tip).on_click(action).child(icon(name, 15));
  }

  advisoryRow(notes) {
    const { t } = this;
    return v_flex().id("update-advisories").flex_none().self_stretch().min_w(0).mb(6).p(8).gap(6).rounded(8)
      .bg(t.raised).text_color(t.foreground).text_size(12)
      .child(Button.new("dismiss-update-advisories").self_end().h(22).px(6).rounded(5).cursor_pointer()
        .hover((s) => s.bg(t.hover)).accessibility_label("Dismiss update advisories")
        .on_click(() => setShared(UPDATE_ADVISORIES, null)).child("Dismiss"))
      .children(notes.map((note) => div().w_full().min_w(0).whitespace_normal().child(note)));
  }
}

const letterTile = (label, fill) => div().size(MARK_SIZE).flex_none().child(letterMark(label, fill));
