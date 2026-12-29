// Changed from Herdr's `spaces` 0.1.7 by the Automagik Herdr pack (the am-sidebar mod);
// see the repository history for each change. Apache-2.0.
//
// The sidebar: every machine, folder and space, and under each space its bots and agents. This file
// keeps the jobs that run while Herdr is open (bot discovery, screens, git, updates, the meter), what
// a click does, and the dialogs and menus this mod opens as itself; sideView.js draws.

import { View, div, svg, image } from "gpui-kit";
import { spaces, machines, panes, agents, terminals, focused, run, openOverlay, exec, hc, theme, shared, setShared, watchFolder, window, nextCommand, readTextFile, writeTextFile, appHome, home, knownAgents, notify, props } from "herdr";
import * as fs from "fs/promises";
import { command } from "./argv.js";
import { AGY_APPS, AGY_SHAPES, agyCandidate } from "./agyPrompt.js";
import { AGY_LOCAL_LIMIT, AGY_PER_TICK, AGY_READ_LINES, AGY_READ_MS, AGY_REMOTE_LIMIT, AGY_SCAN_MS,
  crossJoined, heldKey, heldSpaces, machineOf, nextVisits, observe, resolvePane, stillCandidate,
  treeTerminals } from "./agyScan.js";
import { machineGate } from "./discover.js";
import { discoverProjects, discoverySnapshot, restoreDiscovery, watchProject, paneKeyOfFolder } from "./bots.js";
import { BOT_LABEL } from "./model.js";
import { BotForm, openBotForm } from "./create.js";
import { BOTS_SAVED, RowMenu, herdrIo, openRowMenu } from "./rowMenuView.js";
import { PaneRunner, RUNNING_KEY, runningText } from "./paneActions.js";
import { Appearance } from "./sideAppearance.js";
import { Menu } from "./sideMenu.js";
import { Naming } from "./sideNaming.js";
import { UpdateStep, updateOverlay } from "./sideUpdate.js";
import { SideView, UPDATE_ADVISORIES, hasAdvisories } from "./sideView.js";
import { SpaceIconDialog } from "./spaceIcon.js";
import { ensureTheme, themeSettled } from "./theme.js";
import { SHARED_RENAMES, carryShared } from "./migrate.js";
import { Updater } from "./updater.js";
import { METER_EVERY_MS, METER_FIRST_MS, meterBin, syncMeter, syncTargets, writeFleetRecord } from "./meter.js";
import { parseMarker } from "./release.js";
import { fleetPlan, meterScope } from "./meterFleet.js";
import { MACHINES_FIRST_MS, MACHINES_SHOWN_KEY, MACHINES_TICK_MS, STATE_FILE as MACHINES_STATE, failureNotice, parseState as parseMachines, startAccountsRetry, startCycle } from "./machineUpdates.js";
import { startBot, attachBot, botOfTerminal, ledgerBindings, modelTexts, remoteModelDefaults, sleepOf } from "./launch.js";
import { actionError } from "./actionError.js";
import { parseCommand } from "./launchArgs.js";
import { characterSvg, characterFile, inkOf } from "./characters.js";
import { workerClick, rowWorker, openWorkerTab } from "./workerTab.js";
import { liveFrom, liveOf, botTerminals, buildTree, knownBots, liveBots, nextWake, secondLine, modelTextsUpdate, argvToAsk, argvAfter, argvReader, clickActionOf, ledgerSessions, heldTerminals, listedKeyOf, readMachineOrder, programForApp, needsYouText, ownerQuestionOf, OWNER_QUESTION, RATE_LIMITED, rateLimitObservation } from "./rows.js";
import { rateLimitDialog } from "./restart.js";
import { dueRemoteProbes, remoteModelMachines } from "./modelsRemote.js";

// Agent naming, as in the agents mod.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
// `byTab`: each tab's panes that have a terminal, in panes() order (groupBy, once per render).
function lead(tab, byTab) {
  const mine = byTab.get(tab.id) ?? [];
  return mine.find(p => p.program?.agent) ?? mine.find(p => p.focused) ?? mine[0];
}
// How long the first look for bots waits for Herdr to list its spaces (about 0.3 s) before it goes without.
const NO_SPACES_MS = 1000;
// The spaces a look for bots goes by, as text: a space that comes, leaves or moves changes it, a name doesn't.
const placesOf = (sp) => JSON.stringify(sp.map((s) => [s.id, s.machine ?? null, s.folder ?? null]));
// The lookups a render joins its lists by, each built in one pass (never a search of a whole
// list per row): the first row for each key, as find() would pick it, or every row for each
// key in list order, as filter() would keep them.
function firstBy(list, key) {
  const out = new Map();
  for (const x of list) { const k = key(x); if (!out.has(k)) out.set(k, x); }
  return out;
}
function groupBy(list, key, keep = () => true) {
  const out = new Map();
  for (const x of list) {
    if (!keep(x)) continue;
    const k = key(x);
    const got = out.get(k);
    if (got) got.push(x); else out.set(k, [x]);
  }
  return out;
}
function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  const telling = live && live !== prog && !/^[~/]|^[A-Za-z]:\\/.test(live) && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return tab.name === prog && telling ? live : tab.name;
}
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}
// Each tab's first pane with a folder in `ps`: { i: its index there, cwd }.
function firstFolders(ps) {
  const out = new Map();
  ps.forEach((p, i) => { if (p.cwd && !out.has(p.tab)) out.set(p.tab, { i, cwd: p.cwd }); });
  return out;
}
// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane). `first`:
// firstFolders(ps), when the caller places several spaces: the first of the space's panes
// with a folder, in panes() order, is the one with the lowest index over its tabs.
function place(s, ps, first = firstFolders(ps)) {
  let at = null;
  for (const c of s.tabs ?? []) { const f = first.get(c.id); if (f && (!at || f.i < at.i)) at = f; }
  return at?.cwd || s.folder;
}
const where = (s, ps, first) => JSON.stringify([s.machine ?? null, place(s, ps, first)]);
// A terminals() row's folder as an absolute path ("~" is the home folder), or null.
function paneFolder(t) {
  const f = t?.cwd ?? t?.foreground?.cwd;
  if (typeof f !== "string") return null;
  const full = f === "~" || f.startsWith("~/") ? `${home()}${f.slice(1)}` : f;
  return full.startsWith("/") ? full : null;
}
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
const AGY_PROGRAM = { key: "antigravity", name: "Antigravity", icon: null, tint: false };
const SKIPPED = Symbol("agy read skipped");
// Character pictures (characters.js), under the app home outside mods/, by their path
// relative to the app home, as image() takes it.
const PETS = "am-sidebar-pets";
// The last bot discovery (bots.js discoverySnapshot), in the mod's localStorage: drawn at
// startup until the first discovery answers.
/** The sidebar's shared keys from before the rename: the old names migrate.js SHARED_RENAMES maps to these.
 *  Not "am.space.colors": the sidebar keeps "space.colors" itself again and only reads that one. */
const SHARED_NEW = ["am.sidebar.icons", "am.sidebar.projects", "am.sidebar.update-shown", "am.sidebar.theme-selected",
  "am.sidebar.collapsed"];
const SHARED_OLD = Object.keys(SHARED_RENAMES).filter((old) => SHARED_NEW.includes(SHARED_RENAMES[old]));
// This mod opened as one of its own popups or dialogs (props.side).
const SIDES = { menu: Menu, name: Naming, appearance: Appearance };

export default class Spaces extends View {
  init(given, cx) {
    // The rename shim (D12): the sidebar's shared keys live under am.*; an install from before
    // the rename has them under the old names, copied over once here (the old ones stay).
    carryShared(shared, setShared, SHARED_OLD);
    // Opened as a dialog (New bot, Edit, Attach as bot…): the form only, no sidebar.
    const p = props() ?? given;
    if (p?.form === "row") { this.form = new RowMenu(p, cx); return; } // an agent row's menu
    if (p?.form) { this.form = new BotForm(p, cx); return; }
    if (p?.side === "update") { this.form = new UpdateStep(p, cx); return; } // Automagik's version (sideUpdate.js)
    if (SIDES[p?.side]) { this.form = new SIDES[p.side](); this.form.init(cx); return; }
    if (p?.spaceIcon) { this.form = new SpaceIconDialog(p, cx); return; } // a space's icon (spaceIcon.js)
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Set(); // local repos' git folders
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.machines = [];
    this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]"));
    this.machineOrder = readMachineOrder(localStorage.getItem("machines.order"));
    this.refreshMachines(cx);
    this.sideView(); // made here: Herdr refuses to make its scroll position while drawing
    // Hermes reports no status to the core: read its screen for the question footer.
    this.screen = {}; // terminal address -> "blocked" | null
    cx.timer.every(2500, (cx) => this.scanHermes(cx));
    // Antigravity fires no hook while it waits at its folder-trust or file-access question
    // (RFC 0042). Its screen is read on a timer and gates of its own, apart from Hermes's.
    this.startAgy(cx);
    cx.timer.every(15000, cx => {
      this.refreshMachines(cx); this.loadExtra(cx); this.refreshBots(cx); this.loadModelTexts(cx); this.lookForNewMenu(cx);
      if (!themeSettled()) this.applyTheme(cx); // Herdr may list a copied theme only later
      this.petsFailed.clear(); // a picture whose write failed is tried again at the next render
    });
    // `git status` walks the whole tree, on another machine a process there:
    // only when its answer could have changed (see `due`).
    cx.timer.every(250, (cx) => { this.checkNew(cx); this.botTick(cx); this.updater.request(); this.paneRunner.tick(); });
    // Restart, Update, Close and Stop from a row's menu (paneActions.js): the menu's popup is
    // gone once it closes, so this sidebar takes what it asked for and runs it.
    this.paneRunner = new PaneRunner({ get: shared, set: setShared, notify, spawn: (fn) => cx.spawn(async () => { await fn(); }),
      changed: () => { this.refreshBots(cx); cx.notify(); },
      io: herdrIo({ sleep: sleepOf(cx), offline: (name) => this.machines.some((m) => m.name === name && m.state !== "connected") }) });
    // Updates (A14, updater.js): a look FIRST_CHECK_MS after load, then every CHECK_EVERY_MS; a
    // failed look is "no update", tried again after RETRY_MS, never an error. A newer verified
    // release installs on its own while "Install updates automatically" is on (the default). The
    // status bar (am-status) shows the answer and asks for a look, an install or the switch
    // (REQUEST_KEY). The timers are this init's: a reload (the install's own swap) stops them.
    this.updater = new Updater({ exec, get: shared, set: setShared, notify, appHome: appHome(),
      onAdvisories: (notes) => {
        const next = hasAdvisories(notes) ? notes : null;
        if (next || shared(UPDATE_ADVISORIES) != null) setShared(UPDATE_ADVISORIES, next);
      },
      readText: (path) => readTextFile(path), writeText: (path, text, before) => writeTextFile(path, text, before),
      after: (ms, fn) => cx.timer.after(ms, () => fn()), spawn: (fn) => cx.spawn(async () => { await fn(); }) });
    // The Automagik theme, selected once (theme.js): now, then on the 15-second timer until done.
    this.applyTheme(cx);
    this.updater.start();
    // usagemeter (Group 6c): `usagemeter sync` METER_FIRST_MS after load, then every
    // METER_EVERY_MS while Herdr is open, one run at a time (meter.js). No LaunchAgent, no daemon.
    this.meter = { busy: false };
    cx.timer.after(METER_FIRST_MS, (cx) => this.meterTick(cx));
    // Every linked machine follows the signed lanes (#954, machineUpdates.js): one cycle of
    // `automagik-herdr machines update` an hour, started apart and never waited for; its record
    // is read at each look, and a machine that was not updated is said once.
    cx.timer.after(MACHINES_FIRST_MS, (cx) => this.machinesTick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const { name: c, args } = parseCommand(await nextCommand());
        if (["new-bot", "edit", "start", "attach", "refresh", "show", "row-menu", "new-folder", "fold-all", "unfold-all", "update"].includes(c)) {
          // A throw here must not end this loop (every command would stop).
          try {
            // A result's own button: its terminal, or its row's menu at the question to answer.
            if (c === "show") { if (args.terminal) this.focusOrPeek(args.terminal); }
            else if (c === "update") openOverlay(updateOverlay());
            else if (["new-folder", "fold-all", "unfold-all"].includes(c)) this.sideView().command(c);
            else if (c === "row-menu") { if (args.terminal) this.openMenuOf(args.terminal, args.step ?? null); }
            else await this.botCommand(c, args, cx);
          } catch (e) {
            console.error(e?.stack ?? e);
            notify({ title: "Bots", body: actionError(e, c === "start" ? "Start" : "Bot action"), level: "error" });
          }
        }
        cx.notify();
      }
    });
    // Names for terminals listed though they report no status: sidebar-agents.json in the
    // app home (outside mods/, so saving it reloads nothing), by full address ({name,
    // program, tab}). Read now and on the 15-second timer.
    this.extra = {};
    this.loadExtra(cx);
    this.lookForNewMenu(cx);
    // Bot definitions (bots.js): every project with a .herdr/bots.json, read now, on the
    // 15-second timer (another machine's) and on a change under a local project's .herdr/.
    // Until the first discovery answers, the last one saved (BOTS_SAVED) is drawn.
    try { this.bots = restoreDiscovery(localStorage.getItem(BOTS_SAVED)); } catch { this.bots = []; }
    this.botsSeen = JSON.stringify(this.bots); // the last result, as text: re-render only on a change
    this.botsRun = 0; // the latest discovery started
    this.botsShown = 0; // the discovery drawn last: an older one answering after it is dropped
    this.botWatch = new Map(); // local project key -> the token of its one watcher
    this.botsBusy = 0; // discoveries running
    // Herdr lists its spaces a moment after init: with none yet, the first discovery waits for them
    // (checkNew), or it would find no bot and the next one came with the 15-second timer.
    this.botsBy = Date.now() + NO_SPACES_MS;
    const now = spaces();
    if (now.length) this.refreshBots(cx, now);
    cx.timer.every(15000, (cx) => this.scanRateLimits(cx));
    // The bots (rows.js, sideBots.js): the folds made this session (fold id -> open), the trees drawn last, the terminals drawn as bots (left out of the space's
    // own agent rows), the pictures known to be on disk, and when the next idle bot falls
    // asleep (one wake-up then, on the 250 ms timer below). The bot rows take no keyboard
    // focus: a focus target in the sidebar would take typing from the terminal on a click
    // (shipped mods track focus only on overlays).
    this.open = new Map();
    this.trees = [];
    this.waiting = new Map(); // space id -> the text of a stopped pane's needs-owner question
    this.botOf = new Map(); // terminal address -> bot id
    // The attach ledger's bindings (automagik-herdr whois --all), polled with the bot
    // discovery: the rows follow the ledger, never a pane's bot= label. Null until the CLI
    // answers (an older CLI has no --all), and then the labels draw the rows.
    this.ledger = null;
    // The same map from the ledger alone (no label fallback): Start, Attach, Detach and the
    // spaceless project's Start follow this, never a label (#1875). Null when the ledger can't
    // answer: the labels are then the only answer, as before.
    this.bound = null;
    this.ledgerSeen = null;
    this.ledgerBusy = false;
    this.pets = new Set();
    this.petsWanted = new Map(); // file -> { look, pose, dark }
    this.petsFailed = new Set();
    this.wakeAt = null;
    // #1557: each live Claude seat's pane tail, read for Claude Code's rate-limit dialog on the
    // 15-second sweep below (address -> { question, resets_at?, created_ms }), and the cursor
    // that keeps one look at a handful of seats.
    this.rateLimited = new Map();
    this.rateLimitCursor = 0;
    this.rateLimitBusy = false;
    // The model a bot row shows (A12, rows.js secondLine): the agents' own config files, read
    // now and on the 15-second timer, and each live bot pane's foreground command line by
    // address ({ argv, created }), read with hc get after each bot discovery when terminals()
    // didn't carry it.
    this.modelTexts = {};
    this.modelDefaults = {}; // rows.js modelDefaultsFrom(this.modelTexts), parsed once per change
    this.argvOf = new Map();
    this.remoteDefaults = {}; // machine -> its agents' default models ({}: none read there), #2097
    this.remoteSeen = new Map(); // machine -> the defaults last read there, as JSON
    this.remoteAt = new Map(); // machine -> when it was last read (modelsRemote.js dueRemoteProbes)
    this.remoteBusy = new Set();
    // Each live bot pane's project key on this computer (automagik#227: by project and id), by
    // address ({ cwd, created, key }), read after each bot discovery and when the bot panes
    // change (readPaneKeys).
    this.paneKeys = new Map();
    // Workers whose tab is on its way (openWorker): a second click waits for it.
    this.opening = new Set();
    this.loadModelTexts(cx);
    // #1557: the first rate-limit look, after this.rateLimited exists (the timer above repeats it).
    this.scanRateLimits(cx);
    // Hermes's own icon from the program table (its process shows as Python).
    this.hermes = { key: "hermes", name: "Hermes", icon: "icons/hermes.svg", tint: true };
    cx.spawn(async (cx) => {
      try { this.known = await knownAgents(); this.hermes = this.known.find((a) => a.key === "hermes" && a.icon) ?? this.hermes; } catch {}
      cx.notify();
    });
  }

  // The core terminal behind a pane: by address; else, for a machine renamed in the app
  // whose terminals still carry its old name (server/t2 behind host-b/t2), the one with
  // the same local id and the core's own herdr.tab label for that pane's tab.
  // Looked up in maps prepareAgents builds from this.all (byAddress, remoteByLocal, machineNames).
  coreTerminal(p) {
    if (!p?.terminal) return null;
    const exact = this.byAddress.get(p.terminal);
    if (exact || !p.terminal.includes("/")) return exact ?? null;
    const local = (id) => (id ?? "").split("/").pop();
    this.machineNames ??= new Set(this.snap.machines.map((m) => m.name).filter(Boolean));
    const hits = (this.remoteByLocal.get(local(p.terminal))?.get(local(p.tab)) ?? [])
      .filter((k) => !this.machineNames.has(k.address.split("/")[0]));
    return hits.length === 1 ? hits[0] : null;
  }

  // The maps coreTerminal reads, from this render's terminals(): the first terminal per
  // address, and the remote ones by local id, then by their core's herdr.tab label.
  indexTerminals() {
    const local = (id) => (id ?? "").split("/").pop();
    this.byAddress = firstBy(this.all, (k) => k.address);
    this.remoteByLocal = new Map();
    for (const k of this.all) {
      const tab = k.labels?.["herdr.tab"];
      if (typeof k.address !== "string" || !k.address.includes("/") || typeof tab !== "string") continue;
      const id = local(k.address);
      if (!this.remoteByLocal.has(id)) this.remoteByLocal.set(id, new Map());
      const byTab = this.remoteByLocal.get(id);
      if (byTab.has(tab)) byTab.get(tab).push(k); else byTab.set(tab, [k]);
    }
    this.machineNames = null; // read on the first renamed-machine lookup of this render
    // kids(): each terminal's live children, in terminals() order.
    this.children = groupBy(this.all, (k) => k.parent, (k) => k.state === "live");
  }

  // This render's terminals(), first row per address.
  reportOf(address) { return this.byAddress?.get(address)?.report ?? null; }

  // The spaces holding a pane with a pending owner question (rows.js ownerQuestionOf), by space id:
  // the first question's text. Read from this
  // render's terminals() and panes(), so the space's dot and the row's chip come from one hc
  // read and clear together.
  ownerSpaces() {
    const tabs = new Map(this.snap.spaces.flatMap((s) => (s.tabs ?? []).map((c) => [c.id, s])));
    const out = new Map();
    for (const p of this.snap.panes ?? []) {
      const s = tabs.get(p.tab);
      if (!s || out.has(s.id)) continue;
      const t = this.byAddress?.get(p.terminal);
      const text = ownerQuestionOf(t, t?.status, this.now);
      if (text) out.set(s.id, text);
    }
    return out;
  }

  // Agents agents() misses because of that rename: their pane joins no terminal there.
  // Shown with the core's own reported status; never one that reports nothing.
  aliased(ps) {
    const listed = new Set(this.agentList.map((a) => a.address));
    const listedPanes = new Set(this.agentList.map((a) => a.pane));
    const spaceOf = new Map(this.snap.spaces.flatMap((s) => (s.tabs ?? []).map((c) => [c.id, s])));
    return ps.flatMap((p) => {
      if (!p.terminal || listed.has(p.terminal) || listedPanes.has(p.pane)) return [];
      const k = this.coreTerminal(p);
      if (!k || k.address === p.terminal || k.state !== "live" || !k.report?.app) return [];
      if (!["working", "blocked", "idle", "done"].includes(k.status)) return [];
      const s = spaceOf.get(p.tab);
      const app = k.report.app;
      const program = programForApp(app, this.known) ?? p.program;
      return [{ alias: true, core: k.address, address: p.terminal, pane: p.pane, tab: p.tab, status: k.status, app,
        program, focused: p.focused, title: p.title, space: s?.id, space_name: s?.name ?? "", seq: 0 }];
    });
  }

  startAgy(cx) {
    cx.timer.every(AGY_SCAN_MS, (cx) => this.scanAgy(cx));
  }

  armed() { return (this.agyShapes ?? AGY_SHAPES).length > 0; }

  agyAppList() { return this.agyApps ?? AGY_APPS; }

  heldOf(address) {
    const h = this.agyHeld?.get(address);
    return h ? { address, question: h.question } : null;
  }

  clearAgy(address) {
    this.agyObs?.delete(address);
    const gen = (this.agyGen ??= new Map());
    gen.set(address, (gen.get(address) ?? 0) + 1);
  }

  // A render can see a terminal change while a read is in flight, even its first read.
  agyHeldNow() {
    this.agyHeld = new Map();
    if (!this.armed()) return;
    const apps = this.agyAppList();
    for (const [address, entry] of this.agyObs ?? []) {
      if (!stillCandidate(this.byAddress.get(address), entry.created, apps)) this.clearAgy(address);
      else if (entry.held) this.agyHeld.set(address, entry.held);
    }
    for (const [address, pending] of this.agyPending ?? []) {
      if (!stillCandidate(this.byAddress.get(address), pending.created, apps)) this.clearAgy(address);
    }
  }

  // Hermes terminals agents() leaves out (they report no status): live, with a pane,
  // and Hermes by their argv, never by a title. Their status is unknown, never guessed.
  // Name: sidebar-agents.json's, else the tab's name, else the pane's title.
  extras(ps) {
    const listed = new Set(this.agentList.map((a) => a.address));
    const listedPanes = new Set(this.agentList.map((a) => a.pane));
    const tabs = new Map(this.snap.spaces.flatMap((s) => s.tabs ?? []).map((c) => [c.id, c]));
    const armed = this.armed(), apps = this.agyAppList();
    const rows = ps.flatMap((p) => {
      if (!p.terminal || listed.has(p.terminal) || listedPanes.has(p.pane)) return [];
      const core = this.coreTerminal(p);
      const term = core?.state === "live" ? core : null;
      const agy = armed && agyCandidate(term, apps) === true;
      if (!agy && command(term?.argv) !== "hermes") return [];
      const e = this.extra[p.terminal];
      const named = e?.name && (!e.tab || e.tab === p.tab) ? e.name : null;
      if (agy) return [{ extra: true, agy: true, core: term.address, address: p.terminal, pane: p.pane,
        tab: p.tab, named, status: term.status ?? null, program: programForApp("agy", this.known) ?? AGY_PROGRAM, focused: p.focused }];
      return [{ extra: true, hermes: true, address: p.terminal, pane: p.pane, tab: p.tab, named,
        status: this.screen?.[p.terminal] ?? null, program: this.hermes, focused: p.focused }];
    });
    // A tab's name says which only when it holds one of them.
    const perTab = {};
    const tabKey = (r) => (r.agy ? "agy" : "hermes") + "\u0000" + r.tab;
    for (const r of rows) {
      const key = tabKey(r);
      perTab[key] = (perTab[key] ?? 0) + 1;
    }
    for (const r of rows) {
      const tab = tabs.get(r.tab)?.name;
      const tabName = tab && !/^\d+$/.test(tab) && perTab[tabKey(r)] === 1 ? tab : null;
      const p = this.paneById.get(r.pane);
      r.name = r.named ?? tabName ?? (clean(p?.title) || tab || r.program.name);
    }
    return rows;
  }

  // The agents mod's status marks. `report` is herdr-core's status object for the row's
  // terminal; a blocked mark names a permission when it says so. `owner` is the pane's
  // needs-owner question: a stopped agent waiting on the person draws its own Question chip,
  // apart from the blocked chip, its tooltip carrying what it asks.
  status(t, a, report = null, owner = null, held = null, rate = null) {
    const color = t[a.status] ?? t.dim;
    // #1557: the rate-limit chip, beside (never instead of) the core status the row keeps.
    if (a.status === "rate-limited") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold()
      .text_color(t.blocked).flex().items_center()
      .tooltip(rate?.resets_at
        ? `Rate-limited until ${rate.resets_at}. am keeps this pane and rechecks one minute after reset.`
        : "Rate-limited. am keeps this pane and rechecks for recovery.")
      .child(RATE_LIMITED);
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (a.status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child(needsYouText(report))
      .when(Boolean(held), (el) => el.id(`needs-${held.address}`).tooltip(held.question));
    if (owner) return div().flex_none().px(6).h(18).rounded(5).bg(t.ansi3 + "26").text_size(10.5).font_semibold().text_color(t.ansi3)
      .flex().items_center().tooltip(`Waiting on you: ${owner}`).child(OWNER_QUESTION);
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  // What a menu's action is doing to this terminal now ("Restarting…"), in its mark's place.
  runs(t, terminal) {
    const text = runningText(this.running, terminal, this.now ?? Date.now());
    return text ? div().flex_none().text_size(10.5).text_color(t.muted).child(text) : null;
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  kids(addr, lines = []) {
    // A terminal drawn as a bot is placed by its definition only, never as someone's child.
    const kids = (this.children.get(addr) ?? []).filter((k) => !this.botOf.has(k.address));
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [{ k, lines: [...lines, last ? "└" : "├"] }, ...this.kids(k.address, [...lines, last ? "" : "│"])];
    });
  }

  // A space's plain agents (none drawn as a bot), in agents() order, each with its
  // sub-agents: spaceRowOrder's `agents`.
  // this.agentsByTab (prepareAgents): each tab's agents with their index in that order, so a
  // space's agents across its tabs are merged back into it.
  spaceAgents(w) {
    const tabs = new Set((w.tabs ?? []).map((c) => c.id));
    const asBot = (a) => this.botOf.has(a.address) || (a.core && this.botOf.has(a.core));
    const mine = [...tabs].flatMap((id) => this.agentsByTab.get(id) ?? []).sort((x, y) => x.i - y.i).map((x) => x.a);
    return mine.filter((a) => !asBot(a)).map((a) => ({
      terminal: a.core ?? a.address, a,
      subs: this.kids(a.core ?? a.address).map(({ k, lines }) => ({ terminal: k.address, depth: lines.length - 1, k, lines })),
    }));
  }

  // The agents list's grouped-view name: a tab someone named or the agent's own
  // title; an automatic tab number only when two of a space's rows would read the same.
  prepareAgents() {
    this.all = this.snap.terminals;
    this.running = shared(RUNNING_KEY);
    this.indexTerminals();
    const ps = this.snap.panes;
    this.paneById = firstBy(ps, (p) => p.pane);
    this.agentList = this.snap.agents;
    this.agentList = [...this.agentList, ...this.aliased(ps)];
    this.listed = new Map(this.agentList.map((a) => [a.address, a.status]));
    this.extraList = this.extras(ps);
    this.agentsByTab = groupBy([...this.agentList, ...this.extraList].map((a, i) => ({ a, i })), (x) => x.a.tab);
    const tabs = firstBy(this.snap.spaces.flatMap((s) => s.tabs ?? []), (tab) => tab.id);
    const byTab = groupBy(ps, (p) => p.tab, (p) => p.terminal);
    const label = (a) => {
      const tab = tabs.get(a.tab);
      return tab ? title(tab, lead(tab, byTab)) : a.title || a.program?.name || "";
    };
    const labels = new Map(this.agentList.map((a) => [a.address, label(a)]));
    const detail = new Map(this.agentList.map((a) => [a.address, /^\d+$/.test(labels.get(a.address)) ? null : labels.get(a.address)]));
    const seen = {};
    for (const a of this.agentList) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of this.agentList) if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, labels.get(a.address));
    // Two of a space's rows still reading the same (one tab's split): each its own title.
    for (const a of this.agentList) {
      const d = detail.get(a.address), own = clean(a.title);
      if (d != null && own && seen[`${a.space_name}\u0000${d}`] > 1) detail.set(a.address, own);
    }
    this.agentName = (a) => {
      const l = labels.get(a.address);
      return detail.get(a.address) ?? (/^\d+$/.test(l) ? a.program?.name || l : l);
    };
  }

  // ---- The bot view (Group 3): each project's bots as the approved mockup draws them ----

  // Live bots, poses and trees from this render's terminals() (rows.js decides; no hc get
  // here: terminals() carries program.agent, status, status_ms and created_ms on this host;
  // a command line it lacks comes from readBotArgv, read off the drawing path, and counts
  // for liveness too: the program table can say shell while the agent runs). The attach
  // ledger's bindings, when readLedger has them, name the panes they bind at their current
  // generation; the labels name every other pane (#1875), and `this.bots` lets a binding that
  // kept the bare terminal meet the snapshot's `<machine>/<terminal>` address. `drawable` leaves
  // planned bots out: their node never draws a pane, so a label on one is a plain agent row.
  prepareBots() {
    const now = this.now ?? Date.now();
    const known = knownBots(this.bots);
    const drawable = liveBots(this.bots);
    const keyOf = listedKeyOf(this.bots, this.paneKeyReader());
    const readArgv = argvReader(this.argvOf);
    // Resolve the ledger once per draw. The held lookup reuses those sessions and groups
    // terminal candidates by bot so building each card never scans the terminal history.
    const sessions = ledgerSessions(this.ledger, this.all, this.bots, keyOf);
    this.heldTerminal = heldTerminals(this.all, sessions, keyOf);
    const live = liveFrom(this.all, drawable, readArgv, keyOf, this.ledger, this.bots, { sessions });
    // The ledger alone, for the actions the ledger owns: a live label that no row names is a
    // status and a focus, never an attachment (Start, Attach, Detach, persistence). When the
    // CLI can't answer at all there is no ledger to own them, and the labels stand, as before.
    this.bound = this.ledger == null ? null
      : liveFrom(this.all, drawable, readArgv, keyOf, this.ledger, this.bots, { labels: false, sessions });
    // The bot panes as readPaneKeys asks for them: a new one, or one in another folder, is
    // read on the next tick (botTick), not only after the next discovery.
    this.paneSig = JSON.stringify(this.all.filter((k) => k.state === "live" && !String(k.address).includes("/") && known.has(k.labels?.[BOT_LABEL]))
      .map((k) => [k.address, k.created_ms ?? null, paneFolder(k)]));
    this.botOf = botTerminals(this.all, drawable, this.ledger, this.bots, keyOf, sessions);
    this.trees = buildTree({ projects: this.bots, live, children: this.children, now, rateLimited: this.rateLimited });
    this.wakeAt = nextWake(live, now);
  }

  // Name only an unnamed tab whose first terminal is a defined bot. The app persists
  // named=true; the set also covers renders before that document change comes back.
  nameBotTabs() {
    this.namedBotTabs ??= new Set();
    const first = firstBy(this.snap.panes.filter((p) => p.terminal), (p) => p.tab);
    const bots = firstBy(this.bots.flatMap((p) => p.file?.bots ?? []), (b) => b.id);
    for (const space of this.snap.spaces) for (const tab of space.tabs ?? []) {
      if (tab.named !== false || this.namedBotTabs.has(tab.id)) continue;
      const terminal = this.coreTerminal(first.get(tab.id));
      const bot = bots.get(this.botOf.get(terminal?.address) ?? terminal?.labels?.[BOT_LABEL]);
      if (!bot) continue;
      run("tab.rename", { id: tab.id, name: bot.name });
      this.namedBotTabs.add(tab.id);
    }
  }

  // Copies the Automagik themes into the app home when absent, and selects them the first
  // time only (theme.js). Never an error to the person: it is tried again on the timer, and
  // each distinct failure goes to the mod's log once (not every 15 s tick, never a notice).
  applyTheme(cx) {
    if (this.themeBusy) return;
    this.themeBusy = true;
    this.themeWhys ??= new Set();
    cx.spawn(async () => {
      let why = null;
      try { ({ why } = await ensureTheme()); } catch (e) { why = String(e?.message ?? e); }
      if (why && !this.themeWhys.has(why)) {
        this.themeWhys.add(why);
        try { console.log(`Automagik theme: ${why}`); } catch {}
      }
      this.themeBusy = false;
    });
  }

  // One due `usagemeter sync` through Herdr's exec, here and then on each connected linked machine
  // the person agreed to (meterScope "all", or one a meter install --machine put it on), then the next look.
  // Where the person agreed to usagemeter at all (scope all or local), the same run asks each of
  // those machines for its bot-tag coverage and writes the fleet record (RFC 0026 (e)).
  meterTick(cx) {
    cx.spawn(async (cx) => {
      let wait = METER_EVERY_MS;
      try {
        let scope = null, owned = [];
        try {
          const record = parseMarker(await readTextFile(`${appHome()}/automagik-herdr/installed-by-install.sh`));
          scope = meterScope(record);
          owned = Object.keys(record?.usagemeterOn ?? {});
        } catch {}
        const machines = syncTargets(this.machines, scope, owned);
        const plan = fleetPlan(this.machines, scope, owned);
        const fleet = scope === "all" || scope === "local" ? { disconnected: plan.disconnected, outOfScope: plan.outOfScope,
          write: (text) => writeFleetRecord({ exec, writeText: writeTextFile, appHome: appHome(), text }) } : null;
        ({ wait } = await syncMeter({ exec, bin: meterBin(home()), get: shared, set: setShared, state: this.meter, machines, sleep: sleepOf(cx), fleet }));
      } catch {}
      cx.timer.after(wait, (cx) => this.meterTick(cx));
    });
  }

  // The linked machines' updates (#954): what the last cycle could not update, said once, then a
  // cycle when one is due (startCycle: one an hour across sidebar copies).
  machinesTick(cx) {
    cx.spawn(async (cx) => {
      try {
        let text = null;
        try { text = await readTextFile(`${appHome()}/automagik-herdr/${MACHINES_STATE}`); } catch {}
        const { sig, notice } = failureNotice(parseMachines(text ?? ""), shared(MACHINES_SHOWN_KEY) ?? null);
        if (sig !== (shared(MACHINES_SHOWN_KEY) ?? "")) setShared(MACHINES_SHOWN_KEY, sig);
        if (notice) notify({ ...notice, timeout: 15000 });
        const app = appHome();
        const cycle = await startCycle({ exec, cli: `${app}/mods/am-sidebar/bin/automagik-herdr`, get: shared, set: setShared });
        if (cycle.started) await startAccountsRetry({ exec, appHome: app, readText: readTextFile });
      } catch {}
      cx.timer.after(MACHINES_TICK_MS, (cx) => this.machinesTick(cx));
    });
  }

  // On the 250 ms timer: one redraw when the next idle bot reaches its asleep mark, and the
  // character pictures the last render asked for, written once each.
  botTick(cx) {
    if (this.wakeAt !== null && Date.now() >= this.wakeAt) { this.wakeAt = null; cx.notify(); }
    // An unread mark whose terminal is gone falls due.
    if (this.view?.wakeAt && Date.now() >= this.view.wakeAt) { this.view.wakeAt = null; cx.notify(); }
    if (this.petsWanted.size && !this.petsBusy) this.writePets(cx);
    if (this.paneSig !== undefined && this.paneSig !== this.paneSigRead && !this.paneKeysBusy) {
      this.paneSigRead = this.paneSig;
      this.readPaneKeys(cx);
    }
  }

  // A character picture is a file under the app home outside mods/ (a write inside a mod
  // folder reloads it, DESIGN Decision 8), drawn by its path relative to the app home
  // (image() draws nothing for an absolute path on this host). Written when absent or stale.
  writePets(cx) {
    const wanted = [...this.petsWanted];
    this.petsWanted.clear();
    this.petsBusy = true;
    cx.spawn(async (cx) => {
      try {
        await fs.mkdir(`${appHome()}/${PETS}`, { recursive: true });
        for (const [file, { look, pose, dark }] of wanted) {
          const path = `${appHome()}/${PETS}/${file}`;
          const svg = characterSvg(look.character, look.colour, pose, dark);
          try {
            const had = await fs.readFile(path, "utf8").catch(() => null);
            if (had !== svg) await fs.writeFile(path, svg);
            this.pets.add(file);
          } catch (e) { this.petsFailed.add(file); this.petsTrouble(e); }
        }
      } catch (e) { for (const [file] of wanted) this.petsFailed.add(file); this.petsTrouble(e); }
      this.petsBusy = false;
      cx.notify();
    });
  }

  // Pictures that can't be written: said once (the first failure), naming the folder; they
  // are tried again on the 15-second timer either way.
  petsTrouble(e) {
    if (this.petsWarned) return;
    this.petsWarned = true;
    notify({ title: "Bots", level: "warning", timeout: 15000,
      body: `Couldn't write bot pictures in ${appHome()}/${PETS} (${e?.message ?? e}). Bots show without them until it works; it is tried again every 15 seconds.` });
  }

  // A bot's character in its pose; until its file is written, an empty box the same size.
  pet(bot, pose, size, dark) {
    const look = bot.look ?? {};
    const file = characterFile(look.character, look.colour, pose, dark);
    if (!this.pets.has(file)) {
      if (!this.petsFailed.has(file)) this.petsWanted.set(file, { look, pose, dark });
      return div().size(size).flex_none();
    }
    const pic = image(`${PETS}/${file}`).size(size).flex_none();
    // Needs you: Herdr's own motion, a small bob.
    return pose === "needs-you" ? div().relative().flex_none().child(pic).loop("top", { from: 0, to: -2, period: 700 }) : pic;
  }

  // The coding agent a bot's icon shows: the live pane's program, else the one the bot runs.
  botProgram(node) { return node.program ?? (this.known ?? []).find((k) => k.key === node.bot.agent) ?? null; }

  programIcon(program, size, t) { return icon(program, size, t.foreground); }

  inkOf(bot, dark) { return inkOf(bot.look?.colour, dark); }

  // A terminal row's click: its pane when it has one, else a peek (a parked seat has no pane).
  focusOrPeek(terminal) {
    const { command, args } = clickActionOf(terminal, panes());
    run(command, args);
  }

  // A helper, worker or live bot row's click (workerTab.js rowWorker): its pane; else a tab
  // after its bot's (a bot row: its hc parent's) tab, once per terminal while that tab is on
  // its way; else a peek.
  openWorker(r, cx) {
    const w = rowWorker(r);
    if (!w) return;
    const plan = workerClick({ ...w, panes: panes(), spaces: spaces() });
    if (plan.kind !== "open") return this.focusOrPeek(w.terminal);
    if (this.opening.has(w.terminal)) return;
    this.opening.add(w.terminal);
    cx.spawn(async (cx) => {
      const sleep = (ms) => new Promise((done) => cx.timer.after(ms, () => done()));
      try { await openWorkerTab(plan, { run, panes, spaces, hc, sleep, notify }); } finally { this.opening.delete(w.terminal); }
    });
  }

  // The status and click target of a bot, including a terminal it holds before an agent shows.
  botTerminal(n, tree) {
    if (n.live) return n.live.terminal;
    if (n.planned) return null;
    return this.heldTerminal(n.bot.id, { key: n.project ?? tree.key, machine: tree.machine });
  }

  // The session a bot row was drawn with (#1875): its terminal address and generation
  // (created_ms). A click re-reads terminals(), never this render's snapshot, and runs only
  // while that same pane, in the same generation, is still live. A reused address is another
  // session: the action is unavailable (the next render corrects the row). An unknown
  // generation on either side is not evidence of reuse, as in rows.js.
  sessionStill(session) {
    if (!session?.terminal) return false;
    const t = terminals().find((k) => k?.address === session.terminal);
    if (!t || t.state !== "live") return false;
    if (!Number.isSafeInteger(session.created_ms) || !Number.isSafeInteger(t.created_ms)) return true;
    return session.created_ms === t.created_ms;
  }

  // A bot row's menu. `focus` is the pane its click goes to, a label-only one included (#1875);
  // Unlink and Stop follow the ledger when it answers, and a label-only live pane hides Start.
  openBotMenu(n, tree, step = null) {
    const b = n.bot, live = n.live, planned = Boolean(n.planned);
    const project = { key: n.project ?? tree.key, machine: tree.machine ?? null };
    const created = (address) => (address ? this.byAddress.get(address)?.created_ms ?? null : null);
    const held = live || planned ? null : this.heldTerminal(b.id, project);
    const auth = this.ledger == null ? live : liveOf(this.bound, project, b.id);
    const authHeld = this.ledger == null ? held : this.heldTerminal(b.id, project, { labels: false });
    const attached = auth?.terminal ?? authHeld ?? null;
    const attachedCreated = auth?.created_ms ?? created(authHeld);
    const focus = live?.terminal ?? held ?? null;
    const deleteBinding = this.ledger?.find((row) => row.state === "live" && row.bot === b.id
      && row.project === project.key && row.address === attached && row.created_ms === attachedCreated);
    const terminal = focused()?.terminal ?? null;
    const running = planned ? null : focus ?? attached;
    openRowMenu({ terminal: running, kind: running ? "bot" : "stopped", machine: project.machine, step, bot: {
      bot: b.id, name: b.name, planned, project: project.key,
      machine: project.machine, stale: Boolean(tree.stale), hermes: b.hermes ?? null, agent: b.agent ?? null, model: b.model ?? null,
      agyMode: b.agyMode ?? null,
      terminal, focusedPaneBound: this.ledger?.some((row) => row.state === "live" && row.address === terminal),
      live: attached, liveCreated: attachedCreated,
      deletePin: deleteBinding ? `${deleteBinding.core}/${deleteBinding.terminal}/${deleteBinding.created_ms}` : null,
      focus, focusCreated: live?.created_ms ?? created(held),
      helpers: (n.helpers ?? []).map((h) => ({ terminal: h.terminal, name: h.name ?? null })) } });
  }

  // The menu of whichever row `terminal` is drawn as (a result's button, another mod's menu).
  openMenuOf(terminal, step) {
    const inTree = (tree) => {
      const nodes = [tree.main, ...tree.categories.flatMap((c) => c.bots), ...tree.uncategorised].filter(Boolean);
      for (const n of nodes) { if (this.botTerminal(n, tree) === terminal) return n; nodes.push(...(n.members ?? [])); }
      return null;
    };
    for (const tree of this.trees) { const n = inTree(tree); if (n) return this.openBotMenu(n, tree, step); }
    return openRowMenu({ terminal, kind: "agent", machine: machineOf(terminal), step });
  }

  // What a bot's row says and does: its terminal (one it holds before its agent is seen in front
  // counts), status, picture and click. The session is this render's; the click reads it again.
  botFacts(n, tree) {
    const live = n.live, terminal = this.botTerminal(n, tree);
    const held = n.planned ? null : this.heldOf(terminal);
    const status = held ? "blocked" : n.rateLimited ? "rate-limited" : n.status === "error" ? "blocked" : n.status;
    const session = live ?? (terminal ? { terminal, created_ms: this.byAddress.get(terminal)?.created_ms ?? null } : null);
    const onClick = (cx) => {
      if (!this.sessionStill(session)) return;
      if (live) this.openWorker({ kind: "bot", node: n }, cx);
      else this.focusOrPeek(terminal);
    };
    return { live, terminal, held, status, pose: held ? "needs-you" : n.pose, onClick };
  }

  // A bot's role and model, in its row's tooltip.
  botSecond(r, tree) {
    return secondLine({ kind: r.planned ? "planned" : r.main ? "main" : "bot", node: r.node }, tree, { texts: this.modelTexts,
      defaults: this.modelDefaults, remoteDefaults: this.remoteDefaults, argvOf: (a) => this.argvOf.get(a)?.argv ?? null });
  }

  // The bot a spaceless project's Start starts: its main bot, on this computer, not attached in
  // the ledger. A live label alone is not an attachment (#1875); a ledger-confirmed pane that is
  // held (no agent in front yet: the `sh -c` wrapper or a shell) is, as on the bot's card, whose
  // menu offers Detach. With no ledger answer at all, the label still says it runs, as before.
  startable(tree) {
    const n = tree.main;
    const project = { key: tree.key, machine: tree.machine };
    const attached = this.ledger == null ? n?.live
      : (n ? liveOf(this.bound, project, n.bot.id)
        ?? this.heldTerminal(n.bot.id, project, { labels: false }) : null);
    return !tree.machine && n && !n.planned && !attached ? n.bot : null;
  }

  startFromRow(bot, cx) {
    cx.spawn(async (cx) => {
      try { await this.botCommand("start", { bot }, cx); } catch (e) {
        console.error(e?.stack ?? e);
        notify({ title: "Bots", body: actionError(e, "Start"), level: "error" });
      }
    });
  }

  checkNew(cx) {
    const now = Date.now();
    // Each key once per tick, as in render.
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes(), machines());
    if (due.size) this.refreshGit(due, cx);
    // The first discovery, once Herdr has listed its spaces (or has none); later one for spaces that
    // changed, never beside one that still runs: a slow machine's older answer could land last.
    if (this.botsRun === 0 ? sp.length || now >= this.botsBy : this.botsBusy === 0 && this.botsFor !== placesOf(sp)) this.refreshBots(cx, sp);
    if (sp.some((s) => !this.shown.has(s.id))) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps, ms) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of ms) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  scanHermes(cx) {
    const rows = (this.extraList ?? []).filter((a) => a.extra && a.hermes);
    if (!rows.length || this.scanning) return;
    this.scanning = true;
    cx.spawn(async (cx) => {
      try {
        const next = {};
        await Promise.all(rows.map(async (a) => {
          try {
            const r = await hc(["read", a.address]);
            if (r.code !== 0) return;
            const tail = r.stdout.split("\n").slice(-14).join("\n");
            // Hermes's clarify/ask footer: "0/1 answered · ↑/↓ select · Enter confirm".
            next[a.address] = /\d+\/\d+ answered\b.*(select|confirm)/.test(tail) ? "blocked" : null;
          } catch {}
        }));
        const changed = JSON.stringify(next) !== JSON.stringify(this.screen);
        this.screen = next;
        if (changed) cx.notify();
      } finally { this.scanning = false; }
    });
  }

  // #1557: each live Claude seat's pane tail, read for Claude Code's rate-limit dialog (the
  // same text rule the CLI uses, restart.js rateLimitDialog): a handful per 15-second sweep,
  // never a loop. The address -> { question, resets_at?, created_ms } map is what rows.js marks
  // a bot row with, so the sidebar draws "Rate limited" beside the core status. It never types.
  scanRateLimits(cx) {
    if (this.rateLimitBusy) return;
    const bots = new Map((this.bots ?? []).flatMap((p) => (p.file?.bots ?? []).map((b) => [b.id, b])));
    const seats = terminals().filter((t) => t.state === "live" && Number.isSafeInteger(t.created_ms) && !String(t.address).includes("/")
      && bots.get(t.labels?.[BOT_LABEL])?.agent === "claude" && t.status?.state !== "working");
    if (!seats.length) {
      if (this.rateLimited.size) { this.rateLimited.clear(); cx.notify(); }
      return;
    }
    const start = this.rateLimitCursor % seats.length;
    const ask = [...seats.slice(start), ...seats.slice(0, start)].slice(0, 8);
    this.rateLimitCursor = (start + ask.length) % seats.length;
    this.rateLimitBusy = true;
    cx.spawn(async (cx) => {
      let changed = false;
      try {
        const homes = new Set([appHome(), ...(this.bots ?? []).filter(p => !p.machine).map(p => `${p.key}/.herdr/app-home`)]);
        const readRows = async (home, file, field) => {
          try {
            const value = JSON.parse(await readTextFile(`${home}/automagik-herdr/${file}.json`));
            const rows = field ? value[field] : value;
            return Array.isArray(rows) ? rows : [];
          } catch { return []; }
        };
        const [captures, saved] = await Promise.all([
          Promise.all(ask.map(async t => {
            try {
              const r = await hc(["read", t.address]);
              if (r.code === 0) return rateLimitDialog(r.stdout);
            } catch {}
            return null;
          })),
          Promise.all([...homes].map(async home => {
            const [queue, attention] = await Promise.all([
              readRows(home, "queued-restarts"), readRows(home, "attention", "items"),
            ]);
            return [...queue.filter(row => row?.episode), ...attention.filter(row => row?.kind === "rate-limit" && row.open)];
          })),
        ]);
        const live = new Map(terminals().filter(t => t.state === "live").map(t => [t.address, t]));
        const episodes = saved.flat();
        for (const [i, t] of ask.entries()) {
          const next = rateLimitObservation(t, live.get(t.address), captures[i], episodes);
          if (next === undefined) continue;
          const prev = this.rateLimited.get(t.address) ?? null;
          if (JSON.stringify(prev) !== JSON.stringify(next)) {
            if (next) this.rateLimited.set(t.address, next); else this.rateLimited.delete(t.address);
            changed = true;
          }
        }
        const seatsNow = new Set(seats.map(t => t.address));
        for (const [address, observed] of this.rateLimited) {
          if (seatsNow.has(address) && live.has(address) && (live.get(address).created_ms ?? null) === observed.created_ms) continue;
          this.rateLimited.delete(address);
          changed = true;
        }
      } finally { this.rateLimitBusy = false; }
      if (changed) cx.notify();
    });
  }

  scanAgy(cx) {
    if (!this.armed() || this.agyScanning) return;
    const apps = this.agyAppList(), shapes = this.agyShapes ?? AGY_SHAPES;
    const fresh = terminals();
    const recs = firstBy(fresh, (k) => k.address);
    const names = new Set(machines().map((m) => m.name).filter(Boolean));
    const obs = (this.agyObs ??= new Map()), gen = (this.agyGen ??= new Map());
    // The fresh core records say which terminals can be read. The last render says
    // which have a row, in drawn order, and which pane aliases still need that join.
    const candidates = new Set([...recs.values()].filter((k) => stillCandidate(k, k.created_ms, apps)).map((k) => k.address));
    const list = [...(this.agyPlace ?? new Map()).keys()].filter((address) => {
      if (!candidates.has(address)) return false;
      const via = this.agyVia?.get(address);
      return !via || resolvePane(fresh, via.terminal, via.tab, names)?.address === address;
    });
    const shown = new Set(list);
    let changed = false;
    for (const [address, entry] of obs) {
      if (shown.has(address) && recs.get(address).created_ms === entry.created) continue;
      if (entry.held) changed = true;
      this.clearAgy(address);
    }
    for (const address of gen.keys()) if (!recs.has(address)) gen.delete(address);
    const { visit, next } = nextVisits(list, this.agyCursor ?? 0, AGY_PER_TICK);
    this.agyCursor = next;
    if (changed) cx.notify();
    if (!visit.length) return;
    const pending = (this.agyPending ??= new Map());
    // Register even queued visits so a render can clear them before dispatch.
    for (const address of visit) pending.set(address, { created: recs.get(address).created_ms, g: gen.get(address) ?? 0 });
    this.agyScanning = true;
    cx.spawn(async (cx) => {
      try {
        await Promise.all(visit.map(async (address) => {
          const { created, g } = pending.get(address), machine = machineOf(address);
          let outcome = { ok: false };
          try {
            const r = await this.agyGate(machine).call(() => {
              // A queued visit may get its slot after the terminal stopped being agy.
              if ((gen.get(address) ?? 0) !== g
                || !stillCandidate(terminals().find((k) => k.address === address), created, apps)) return SKIPPED;
              return hc(["read", address, "--lines", String(AGY_READ_LINES)]);
            }, { sleep: sleepOf(cx), remote: Boolean(machine) });
            if (r === SKIPPED) outcome = { skipped: true };
            else if (r?.code === 0 && typeof r.stdout === "string") outcome = { ok: true, text: r.stdout };
          } catch {}
          pending.delete(address);
          this.applyAgy(address, created, g, outcome, apps, shapes, cx);
        }));
      } finally { this.agyScanning = false; }
    });
  }

  agyGate(machine) {
    const gates = (this.agyGates ??= new Map()), key = machine ?? "";
    if (!gates.has(key)) gates.set(key, machineGate(machine ? AGY_REMOTE_LIMIT : AGY_LOCAL_LIMIT, AGY_READ_MS));
    return gates.get(key);
  }

  applyAgy(address, created, g, outcome, apps, shapes, cx) {
    if ((this.agyGen?.get(address) ?? 0) !== g) return;
    const rec = terminals().find((k) => k.address === address);
    const before = this.agyObs.get(address);
    if (!stillCandidate(rec, created, apps)) {
      this.clearAgy(address);
      if (before?.held) cx.notify();
      return;
    }
    if (outcome.skipped) return;
    const after = observe(before, outcome, created, shapes);
    this.agyObs.set(address, after);
    if (heldKey(before) !== heldKey(after)) cx.notify();
  }

  // The rename map: an absent file is an empty map; one that can't be read or parsed
  // (mid-save, say), or isn't a JSON object, keeps the last map until the next look.
  loadExtra(cx) {
    cx.spawn(async (cx) => {
      let text;
      try { text = await readTextFile(`${appHome()}/sidebar-agents.json`); } catch { return; }
      if (text === this.extraText) return;
      let map;
      try { map = text === null ? {} : JSON.parse(text); } catch { return; }
      if (map === null || typeof map !== "object" || Array.isArray(map)) return;
      this.extraText = text;
      this.extra = map;
      cx.notify();
    });
  }

  // Bot commands (A10). Herdr hands nextCommand() only the name, so arguments come after
  // it as JSON or key=value when a caller can send them; bare, they act on the focused pane.
  async botCommand(c, args, cx) {
    if (c === "refresh") return this.refreshBots(cx);
    if (c === "new-bot") return openBotForm({ form: "create" });
    const terminal = args.terminal ?? focused()?.terminal ?? null;
    // The focused pane's bot is the attach ledger's answer (automagik-herdr whois), never its label.
    const bot = args.bot ?? (terminal && c !== "attach" ? await botOfTerminal(terminal) : null);
    const title = { edit: "Edit bot", start: "Start bot", attach: "Attach as bot" }[c];
    if (c === "attach" && !terminal) return notify({ title, body: "Focus the pane to attach first.", level: "warning" });
    // Attach with no bot named: the picker, for the pane.
    if (c === "attach" && !args.bot) return openBotForm({ form: "attach", terminal, known: this.knownLocal() });
    // No bot named and the focused pane isn't one: the Bots list, to pick one.
    if (!bot) return openBotForm({ form: "pick", known: this.knownAll() }, "popup");
    if (c === "edit") return openBotForm({ form: "edit", bot });
    // A bot's project: looked up by its id (ids are random, so it is one project).
    const has = (q) => !q.machine && q.file.bots.some((b) => b.id === bot);
    const project = this.bots.find(has) ?? (await discoverProjects()).find(has);
    if (!project) return notify({ title, body: `No project on this computer defines ${bot}.`, level: "warning" });
    // Start opens a space on the project when none is open (sleepOf: to wait for it).
    const r = c === "start" ? await startBot(project.key, bot, { sleep: sleepOf(cx) }) : await attachBot(project.key, bot, terminal);
    if (r.refused) notify({ title, body: r.refused, level: "warning", timeout: 12000 });
    this.refreshBots(cx);
  }

  // This computer's projects as the sidebar last found them (#74's first paint, then each
  // discovery): the pick and attach lists draw them at once and refresh behind (#85).
  knownLocal() {
    return (this.bots ?? []).filter((q) => !q.machine).map((q) => ({ key: q.key, machine: null, file: q.file }));
  }

  // Every project the sidebar knows, linked machines' too (the Bots list).
  knownAll() {
    return (this.bots ?? []).map((q) => ({ key: q.key, machine: q.machine ?? null, file: q.file }));
  }

  // A discovery's lists are drawn as they come (this computer's projects first, each other
  // machine as it answers); one still running when the next starts is drawn until a newer
  // one has been (a discovery longer than the 15-second timer still shows).
  refreshBots(cx, sp = spaces()) {
    const run = ++this.botsRun;
    this.botsFor = placesOf(sp); // the spaces this one is for: checkNew starts another once they differ
    this.botsBusy += 1;
    cx.spawn(async (cx) => {
      const sleep = (ms) => new Promise((done) => cx.timer.after(ms, () => done()));
      const show = (found) => {
        if (run < this.botsShown) return;
        this.botsShown = run;
        const seen = JSON.stringify(found);
        if (seen === this.botsSeen) return;
        this.botsSeen = seen;
        this.bots = found;
        this.loadRemoteModels(cx);
        cx.notify();
      };
      let found;
      try { found = await discoverProjects({ sleep, onUpdate: show, at: sp }); } catch { return; } finally { this.botsBusy -= 1; }
      if (run < this.botsShown) return;
      // For the footer's Bots tab (am-footer): whether there is a bot the Bot settings list
      // can configure, this computer's or an answering linked machine's (not one drawn
      // from the last run of Herdr while its machine is away). Set only on a change.
      const defined = found.some((p) => (!p.machine || !p.stale) && p.file?.bots?.length > 0);
      if (shared("bots.defined") !== defined) setShared("bots.defined", defined);
      const local = new Set(found.filter((p) => !p.machine).map((p) => p.key));
      for (const key of this.botWatch.keys()) if (!local.has(key)) this.botWatch.delete(key);
      for (const key of local) {
        if (this.botWatch.has(key)) continue;
        const token = {};
        this.botWatch.set(key, token);
        cx.spawn(async (cx) => {
          await watchProject(key, () => this.botWatch.get(key) === token, () => this.refreshBots(cx));
          if (this.botWatch.get(key) === token) this.botWatch.delete(key);
        });
      }
      show(found);
      try {
        const saved = discoverySnapshot(found);
        if (saved !== this.botsSaved) { this.botsSaved = saved; localStorage.setItem(BOTS_SAVED, saved); }
      } catch {}
      this.readBotArgv(cx);
      this.readPaneKeys(cx);
      this.readLedger(cx);
    });
  }

  // The project key of a pane's folder as readPaneKeys found it for the same pane (created_ms)
  // in the same folder, else null (counts for every project: paneCounts). rows.js listedKeyOf
  // keeps it only for a listed project defining the pane's bot (prepareBots).
  paneKeyReader() {
    return (t) => {
      const e = this.paneKeys.get(t?.address);
      return e && e.created === (t.created_ms ?? null) && e.cwd === paneFolder(t) ? e.key : null;
    };
  }

  // automagik#227: the project key of each live pane on this computer labelled with a known bot
  // (bots.js paneKeyOfFolder: git's main checkout, cached a minute), asked after each discovery,
  // and when the bot panes change (botTick), never while drawing; a pane gone is dropped. A
  // remote pane, or one with no folder, is never asked: it has no key, so it counts as before.
  // Redraws on a change only.
  readPaneKeys(cx) {
    if (this.paneKeysBusy) return;
    const known = knownBots(this.bots);
    const rows = terminals().filter((t) => t?.state === "live" && typeof t.address === "string" && !t.address.includes("/")
      && known.has(t.labels?.[BOT_LABEL]));
    const here = new Set(rows.map((t) => t.address));
    let changed = false;
    for (const a of [...this.paneKeys.keys()]) if (!here.has(a)) { this.paneKeys.delete(a); changed = true; }
    const ask = rows.map((t) => ({ address: t.address, created: t.created_ms ?? null, cwd: paneFolder(t) })).filter((r) => r.cwd);
    if (!ask.length) { if (changed) cx.notify(); return; }
    this.paneKeysBusy = true;
    cx.spawn(async (cx) => {
      try {
        for (const r of ask) {
          const key = await paneKeyOfFolder(r.cwd);
          const old = this.paneKeys.get(r.address);
          if (!old || old.key !== key || old.cwd !== r.cwd || old.created !== r.created) changed = true;
          this.paneKeys.set(r.address, { ...r, key });
        }
      } catch {} finally { this.paneKeysBusy = false; }
      if (changed) cx.notify();
    });
  }

  // The agents' config files (models.js configPaths) for each bot's default model, parsed
  // here once per change (rows.js modelTextsUpdate), never per row drawn; redraw on a change only.
  loadModelTexts(cx) {
    cx.spawn(async (cx) => {
      let texts;
      try { texts = await modelTexts(); } catch { return; }
      const next = modelTextsUpdate(this.modelTextsSeen, texts);
      if (!next) return;
      this.modelTextsSeen = next.seen;
      this.modelTexts = next.texts;
      this.modelDefaults = next.defaults;
      cx.notify();
    });
    this.loadRemoteModels(cx);
  }

  // #2097: the default models on each connected linked machine that has a bot of an agent with
  // a file default (modelsRemote.js remoteModelMachines), found there with one exec so only the
  // models cross the link. A machine is read when it joins that set (it connects, or gets such a
  // bot) and then once a minute (REMOTE_MODEL_EVERY_MS), one read at a time; asked on each bots
  // or machines refresh, so a new machine needn't wait for the timer. An unreadable machine is
  // kept as "no default" ({}), so its rows show no model rather than this computer's. Never
  // while drawing; redraw on a change only.
  loadRemoteModels(cx) {
    const want = remoteModelMachines(this.bots, this.machines);
    for (const m of [...this.remoteAt.keys()]) if (!want.has(m)) this.remoteAt.delete(m);
    for (const m of Object.keys(this.remoteDefaults)) {
      if (want.has(m) || this.machines.some((k) => k.name === m)) continue;
      delete this.remoteDefaults[m]; this.remoteSeen.delete(m);
    }
    const now = Date.now();
    for (const machine of dueRemoteProbes(want, this.remoteAt, now)) {
      if (this.remoteBusy.has(machine)) continue;
      this.remoteBusy.add(machine);
      this.remoteAt.set(machine, now);
      cx.spawn(async (cx) => {
        try {
          const defaults = (await remoteModelDefaults(machine)) ?? {};
          const seen = JSON.stringify(defaults);
          if (seen === this.remoteSeen.get(machine)) return;
          this.remoteSeen.set(machine, seen);
          this.remoteDefaults = { ...this.remoteDefaults, [machine]: defaults };
          cx.notify();
        } finally { this.remoteBusy.delete(machine); }
      });
    }
  }

  // A12: each live bot pane's foreground command line, for the model it runs. rows.js
  // argvToAsk picks the panes: labelled with a known bot, no `foreground.argv` in the row, not
  // read already for the same pane (created_ms), three at most. Asked after each discovery
  // (on load, the 15-second timer and a .herdr change), never while drawing. A failed or empty
  // ask keeps what was read before, else marks the pane read (rows.js argvAfter); a pane gone
  // is dropped.
  readBotArgv(cx) {
    if (this.argvBusy) return;
    const rows = terminals();
    const { ask, gone, next } = argvToAsk(rows, knownBots(this.bots), this.argvOf, 3, this.argvCursor ?? 0);
    this.argvCursor = next;
    let changed = gone.length > 0;
    for (const a of gone) this.argvOf.delete(a);
    if (!ask.length) { if (changed) cx.notify(); return; }
    const createdOf = new Map(rows.map((k) => [k.address, k.created_ms ?? null]));
    this.argvBusy = true;
    cx.spawn(async (cx) => {
      try {
        for (const address of ask) {
          let get = null;
          try {
            const r = await hc(["get", address, "--json"]);
            if (r.code === 0) get = JSON.parse(r.stdout);
          } catch {}
          const entry = argvAfter(this.argvOf.get(address), get, createdOf.get(address));
          if (JSON.stringify(entry.argv) !== JSON.stringify(this.argvOf.get(address)?.argv)) changed = true;
          this.argvOf.set(address, entry);
        }
      } finally { this.argvBusy = false; }
      if (changed) cx.notify();
    });
  }

  // The attach ledger's bindings (automagik-herdr whois --all, #223), read with each bot
  // discovery: a pane relabelled with another bot is drawn as the bot the ledger binds it to,
  // and the row's click focuses that pane. A CLI that can't answer (no --all yet) keeps the
  // last answer, else null, and the labels draw the rows. Redraws on a change only.
  readLedger(cx) {
    if (this.ledgerBusy) return;
    this.ledgerBusy = true;
    cx.spawn(async (cx) => {
      let changed = false;
      try {
        const rows = await ledgerBindings();
        if (rows !== null) {
          const seen = JSON.stringify(rows);
          if (seen !== this.ledgerSeen) {
            this.ledgerSeen = seen;
            this.ledger = rows;
            changed = true;
          }
        }
      } catch {} finally { this.ledgerBusy = false; }
      if (changed) cx.notify();
    });
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
      this.sideView().machinesRead(this.machines);
      this.loadRemoteModels(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        for (const key of keys) await this.check(key, cx);
      }
      const used = new Set(Object.values(this.git).filter(Boolean).map((g) => JSON.parse(g.repo)).filter(([on]) => !on).map(([, repo]) => repo));
      for (const repo of this.watching) if (!used.has(repo)) this.watching.delete(repo);
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // No optional locks: a status that touched the index would wake the watch again.
      const r = await exec("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch"], { cwd, on });
      if (r.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.stderr)) this.unsure.add(key);
        this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
      const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on });
      const repo = common.stdout.trim();
      const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
      const info = { name, top: top.stdout.trim(), branch: null, ahead: 0, behind: 0, repo: JSON.stringify([on, repo]), linked: repo !== `${top.stdout.trim()}/.git` };
      for (const line of r.stdout.split("\n")) {
        if (line.startsWith("# branch.head ")) info.branch = line.slice(14);
        else if (line.startsWith("# branch.ab ")) {
          const [a, b] = line.slice(12).split(" ");
          info.ahead = Math.abs(parseInt(a, 10)) || 0;
          info.behind = Math.abs(parseInt(b, 10)) || 0;
        }
      }
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    this.watching.add(repo);
    cx.spawn(async (cx) => {
      try {
        while (this.watching.has(repo)) {
          await watchFolder(repo);
          const mine = JSON.stringify([null, repo]);
          if (this.watching.has(repo)) this.refreshGit(Object.keys(this.git).filter((k) => this.git[k]?.repo === mine), cx);
        }
      } catch { this.watching.delete(repo); }
    });
  }

  // Whether am-new-menu is there for "New coding agent" (else the bot form opens).
  lookForNewMenu(cx) {
    cx.spawn(async () => {
      this.newMenu = await readTextFile(`${appHome()}/mods/am-new-menu/mod.json`).then((text) => text != null, () => true);
    });
  }

  // Where each space is now: space id -> { cwd, key }, the key naming the place for `this.git`.
  locations() {
    const { spaces: sp, panes: ps } = this.snap, first = firstFolders(ps);
    return new Map(sp.map((w) => [w.id, { cwd: place(w, ps, first), key: where(w, ps, first) }]));
  }

  // A space made while this runs is drawn once its git is known, or after a moment.
  showReady(locations) {
    const now = Date.now();
    for (const { id } of this.snap.spaces) {
      if (!this.shown.has(id) && (locations.get(id).key in this.git || now - (this.born[id] ??= now) > 1500)) this.shown.add(id);
    }
  }

  // The view supplies the space of each status target, including tabless children.
  placeAgy(drawn, at, rest, byId) {
    const place = new Map(), via = new Map();
    this.agyPlace = place;
    this.agyVia = via;
    this.agyHeldSpaces = null;
    if (!this.armed()) return;
    const keep = (address) => !crossJoined(this.byAddress.get(address));
    const put = (address, space) => {
      if (!place.has(address) && keep(address)) place.set(address, space);
    };
    const putTree = (tree, space) => {
      for (const address of treeTerminals(tree, (n) => this.botTerminal(n, tree), keep)) put(address, space);
    };
    for (const w of drawn) {
      for (const { terminal, a, subs } of this.spaceAgents(w)) {
        put(terminal, w.id);
        if (a.core && a.core !== a.address) via.set(a.core, { terminal: a.address, tab: a.tab });
        // A remote child joined under a bare parent id is drawn on the wrong machine.
        // Skip it and its subtree here, leaving the existing rows alone.
        let skipDepth = Infinity;
        for (const sub of subs) {
          if (sub.depth > skipDepth) continue;
          skipDepth = Infinity;
          if (keep(sub.terminal)) put(sub.terminal, w.id);
          else skipDepth = sub.depth;
        }
      }
      if (at.has(w.id)) putTree(byId.get(at.get(w.id)), w.id);
    }
    for (const id of rest) putTree(byId.get(id), null);
    if (this.agyHeld.size) this.agyHeldSpaces = heldSpaces(place, this.agyHeld);
  }

  sideView() { return this.view ??= new SideView(this); }

  compact({ w }, t) { return this.sideView().compact(w, t); }

  // Herdr closes the overlay this is drawn in: a menu or a dialog drops the pictures it replaced.
  // An agent row's menu only stops waiting: its own close() asks Herdr to close the overlay again.
  close() {
    if (this.form instanceof RowMenu) { this.form.turn += 1; return undefined; }
    return this.form?.close?.();
  }

  render(cx) {
    if (this.form) return this.form.render(cx);
    // Each Herdr snapshot key read once per render (each read copies the whole key) and drawn
    // from by every row: the main thread is the only one, so it can't change during a render.
    // A click reads it again (the snapshot of that moment), never this one.
    this.snap = { spaces: spaces(), panes: panes(), terminals: terminals(), agents: agents(), machines: machines(), focused: focused() };
    // One clock per render: a label's age and an idle bot's sleep use the same now.
    this.now = Date.now();
    this.prepareAgents();
    this.prepareBots();
    this.agyHeldNow();
    this.nameBotTabs();
    // The spaces a stopped pane's needs-owner label marks, read once from this render's snapshot.
    this.waiting = this.ownerSpaces();
    return this.sideView().draw(cx, theme());
  }
}
