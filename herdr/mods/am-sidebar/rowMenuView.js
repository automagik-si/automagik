// An agent row's right-click menu as a popup: rowMenu.js's steps drawn as Herdr draws its own
// agent menu, with its keyboard. The popup's code stops when it closes, so what takes longer
// than a moment is left as a request the shown sidebar runs (paneActions.js); quick things
// (copy, pin, unread, rename, show) are done here. Apache-2.0.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, closeOverlay, exec, hc, machines, openOverlay, panes, run, setShared, shared, terminals, theme, window } from "herdr";
import { MACHINE_EXEC_MS, honoursTimeout, runCli } from "./launch.js";
import { restoreDiscovery } from "./bots.js";
import { openBotForm, restartQueued } from "./create.js";
import { BOT_LABEL } from "./model.js";
import { agentKeyOfArgv, agentWordUnsure, resolveAgent } from "./models.js";
import { WORKER_OF_LABEL } from "./workers.js";
import { clickActionOf } from "./rows.js";
import { CHANGED, NOBODY, REQUESTS_KEY, askOf, claimOf, paneRestartArgs, pinOf, post, readFacts, refusalText, samePin, updateArgs, without } from "./paneActions.js";
import { MENU_WIDTH, ROW_HEIGHT, RULE_HEIGHT, TEXT_LINE, TEXT_PADDING, answerFlags, firstRow, machineOf, menuHeight, menuItems, menuKey, stepItems } from "./rowMenu.js";

/** Herdr's own unread marks, by terminal address. */
const UNREAD_KEY = "agents.unread";
/** localStorage: the bots the sidebar last found, so "Link as bot…" lists them at once. */
export const BOTS_SAVED = "bots.last";
const COPIED_MS = 700;
const CLAIM_MS = 100;
const NO_PIN = "This terminal could not be identified. Nothing was done.";
const NO_READ = "This terminal could not be checked. Nothing was done.";
/** "Manage bot…" and a stopped bot's rows that the existing bot popup does (create.js, one view each). */
const BOT_VIEWS = new Set(["start", "attach", "detach", "cancel-restart", "switch", "history", "delete"]);

const mac = () => window()?.platform === "macos";
const clean = (s) => String(s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();

/**
 * What `am-sidebar`'s rows know of the row a menu opened from, as rowMenu.js takes it. `p`:
 * { terminal, kind, bot, machine }, `bot` being a bot row's own details (main.js botDetails).
 */
export function rowOf(p) {
  const bot = p.bot ?? null;
  const terminal = p.terminal ?? bot?.focus ?? bot?.live ?? null;
  const all = terminals() ?? [];
  const t = all.find((x) => x?.address === terminal) ?? null;
  const a = (agents() ?? []).find((x) => x.address === terminal) ?? null;
  const pane = (panes() ?? []).find((x) => x.terminal === terminal) ?? null;
  const machine = p.machine ?? bot?.machine ?? machineOf(terminal);
  const focusedPane = all.find((x) => x?.address === bot?.terminal);
  const argv = t?.foreground?.argv, program = t?.program?.key ? t.program : a?.program;
  // A command that may name something else there doesn't say which agent runs; Herdr's own word does.
  const named = agentWordUnsure(argv) ? null : agentKeyOfArgv(argv);
  const front = named ?? program?.key ?? null;
  // The agent that runs, which a restart with another one or an edited bot makes differ from the bot's
  // saved one. Herdr's word for a program ("claude-code", "agy") is not always our key.
  // An agent that runs and that we don't know keeps its own key: the saved one isn't what runs.
  const unknown = Boolean(front && program?.agent);
  const agent = resolveAgent(front) ?? (unknown ? front : bot?.agent ?? front);
  return {
    kind: p.kind ?? (bot ? (terminal ? "bot" : "stopped") : "agent"), terminal,
    name: bot?.name ?? ((/^\d+$/.test(a?.tab_name ?? "") ? "" : clean(a?.tab_name)) || clean(a?.title) || t?.name || t?.program?.name || a?.program?.name || terminal || "This terminal"),
    agent: resolveAgent(agent) ?? agent,
    status: a?.status ?? (typeof t?.status === "string" ? t.status : t?.status?.state) ?? null,
    machine, offline: Boolean(machine && (bot?.stale || away(machine))), pinned: Boolean(a?.pinned),
    pinnable: Boolean(a), unread: Object.hasOwn(shared(UNREAD_KEY) ?? {}, terminal ?? ""),
    tab: pane?.tab ?? null, pane: pane?.pane ?? null, folder: t?.foreground?.cwd ?? t?.cwd ?? pane?.cwd ?? null,
    finder: mac() ? "Reveal in Finder" : "Open folder", computer: mac() ? "on this Mac" : "on this computer",
    created: bot?.focusCreated ?? bot?.liveCreated ?? t?.created_ms ?? null,
    // A stopped bot can take the focused pane when an agent runs there that no bot has.
    linkable: Boolean(focusedPane?.state === "live" && focusedPane.program?.agent && !focusedPane.labels?.[BOT_LABEL]
      && !focusedPane.labels?.[WORKER_OF_LABEL] && !bot?.focusedPaneBound && machineOf(focusedPane.address) === (machine ?? null)),
    planned: Boolean(bot?.planned), paired: Boolean(bot?.hermes && typeof bot.hermes === "object"),
    bound: Boolean(bot?.live), stoppable: Boolean(attachedPin(bot, terminal)), queued: false,
  };
}

/** The attach ledger's own pin of a bot's pane, when it is the pane this row shows. */
const attachedPin = (bot, terminal) => (bot?.deletePin && terminal && bot.deletePin.split("/").at(-2) === terminal.split("/").at(-1) ? bot.deletePin : null);

/** Whether Herdr can't read `machine` now (it is asleep, or its core is away). */
const away = (machine) => (machines() ?? []).some((m) => m.name === machine && m.layout === "unavailable");

/**
 * Opens the menu of one row. `kind`: "agent", "bot", "stopped" or "helper" (told from the rest
 * when left out); `bot`: a bot row's details; `step`: open at that step ("restart", "update").
 */
export function openRowMenu({ terminal = null, kind = null, bot = null, machine = null, step = null } = {}) {
  const props = { form: "row", terminal, kind, bot, machine, step };
  return openOverlay({ mod: "am-sidebar", kind: "popup", width: MENU_WIDTH, height: menuHeight(rowOf(props)), props });
}

/** The process ids under `pid`, on `machine` or here: [] for none, null when they can't be read. */
async function childrenOf(pid, machine) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const r = await exec("pgrep", ["-P", String(pid)], machine ? { on: machine } : {});
    const pids = String(r.stdout ?? "").split(/\s+/).filter(Boolean);
    if (r.code === 1 && !pids.length && !String(r.stderr ?? "").trim()) return [];
    return r.code === 0 && pids.length ? pids : null;
  } catch { return null; }
}

/** The live terminals that end with `address`, at any depth. */
function belowOf(address) {
  // A linked machine's terminal can name its parent by the bare id it has there (#231).
  const parentOf = (t) => (t.parent && !t.parent.includes("/") && machineOf(t.address) ? `${machineOf(t.address)}/${t.parent}` : t.parent);
  const live = (terminals() ?? []).filter((t) => t?.state === "live" && t.die_with_parent !== false);
  const out = [], seen = new Set([address]);
  for (const at of seen) for (const t of live) if (parentOf(t) === at && !seen.has(t.address)) { seen.add(t.address); out.push(t); }
  return out;
}

/** paneActions.js's calls, through Herdr. `sleep`: a timer of the caller's. */
export const herdrIo = ({ sleep, offline = () => false }) => ({
  hc: (args) => hc(args), exec: (program, args) => exec(program, args), sleep, offline, now: () => Date.now(), log: (e) => console.error(e?.stack ?? e),
  children: childrenOf, below: belowOf,
  screen: async (terminal) => { try { const r = await hc(["read", terminal]); return r.code === 0 ? r.stdout : null; } catch { return null; } },
  // A Herdr that ends programs at 30 s could cut an action in half: nothing is started on one.
  cli: async (args) => {
    if (!(await honoursTimeout())) return { code: 1, out: { ok: false, refused: "old-herdr" } };
    const { code, out } = await runCli(args, { timeout: MACHINE_EXEC_MS });
    return { code, out };
  },
  opener: (what, folder) => (what === "reveal" ? [mac() ? "open" : "xdg-open", [folder]]
    : mac() ? ["open", ["-b", "com.microsoft.VSCode", folder]] : ["code", [folder]]),
});

export class RowMenu {
  constructor(p, cx) {
    this.p = p;
    this.row = rowOf(p);
    // Opened at a step: that step is the first one, and Esc leaves from it.
    this.first = p.step === "fresh" ? "restart" : ["restart", "update", "close", "stop", "manage"].includes(p.step) ? p.step : "menu";
    this.step = "menu";
    this.facts = null; // why the step's question is asked
    this.say = null; // why nothing was done
    this.version = null;
    this.chosen = null; // the row (its id) run last
    this.doing = null; // the same row while its answer is awaited
    this.copied = false;
    this.fresh = p.step === "fresh"; // a restart on a new conversation
    this.turn = 0; // a step left behind: its late answer changes nothing
    this.io = herdrIo({ sleep: (ms) => new Promise((done) => cx.timer.after(ms, () => done())) });
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.at = firstRow(this.items());
    // The pin is of the terminal as the menu opened; only the core's own id has to be asked for.
    this.pin = Promise.resolve(attachedPin(p.bot, this.row.terminal) ?? this.readPin(cx));
    if (this.row.kind === "bot" && !this.row.machine) cx.spawn(async (cx) => {
      this.row.queued = await restartQueued(p.bot, this.row.terminal, this.row.created);
      if (this.row.queued && this.step === "menu" && !this.doing) this.moved(cx);
    });
    if (this.first !== "menu") this.choose(this.first, cx);
  }

  async readPin(cx) {
    const { terminal, machine, created } = this.row;
    if (!terminal) return null;
    try {
      const r = await hc(machine ? ["machine", "ls", "--json"] : ["server", "status", "--json"]);
      const out = r.code === 0 ? JSON.parse(r.stdout) : null;
      const linked = machine ? out?.machines?.find((m) => m.name === machine) : null;
      if (linked && linked.state !== "connected" && !this.row.offline) { this.row.offline = true; if (this.step === "menu") this.moved(cx); }
      return pinOf({ core: machine ? linked?.id : out?.core?.id, terminal, created_ms: created });
    } catch { return null; }
  }

  items() { return stepItems(this.step, this.row, { facts: this.facts, version: this.version, say: this.say }); }

  /** The step's rows changed: the first one that acts is selected again. */
  moved(cx) { this.at = firstRow(this.items()); cx.notify(); }

  to(step, cx, { facts = null, say = null } = {}) {
    Object.assign(this, { step, facts, say, doing: null });
    this.moved(cx);
  }

  close() { this.turn += 1; closeOverlay(this.p.overlay); }

  back(cx) {
    this.turn += 1;
    this.fresh = false;
    if (this.step === "menu" || this.step === this.first || this.first !== "menu") return this.close();
    return this.to("menu", cx);
  }

  /** Runs one of the step's rows, by its id. */
  choose(id, cx) {
    if (id === "back") return this.back(cx);
    if (id === "cancel") return this.close();
    if (this.doing || this.copied) return null;
    this.chosen = id;
    const { row } = this, { bot } = this.p;
    if (BOT_VIEWS.has(id)) return this.leave(() => openBotForm({ ...bot, form: "menu", view: id }, "popup"));
    switch (id) {
      case "manage": return this.to("manage", cx);
      case "update": return this.openUpdate(cx);
      case "restart": case "close": case "stop": return this.ask(id, cx);
      case "fresh": this.fresh = true; return this.ask("restart", cx);
      case "now": return this.send(this.step, cx, this.flags());
      case "when-idle": return this.send("restart", cx, { queue: true, fresh: this.fresh });
      case "update-now": case "update-restart": return this.send("update", cx, { then: id === "update-restart" });
      case "open": case "reveal": return this.send(id, cx, { folder: row.folder });
      case "copy": return this.copy(row.terminal, cx);
      case "show": return this.leave(() => { const { command, args } = clickActionOf(row.terminal, panes()); run(command, args); });
      case "pin": case "unpin": return this.leave(() => run("terminal.pin", { terminal: row.terminal, pinned: id === "pin" }));
      case "unread": case "read": return this.leave(() => {
        const marks = { ...(shared(UNREAD_KEY) ?? {}) };
        if (id === "read") delete marks[row.terminal]; else marks[row.terminal] = { left: false };
        setShared(UNREAD_KEY, marks);
      });
      case "rename": return this.leave(() => run("tab.rename", { id: row.tab }));
      case "link": return this.leave(() => openBotForm({ form: "attach", terminal: row.terminal, known: savedProjects() }, "popup"));
      case "edit": return this.leave(() => openBotForm({ form: "edit", bot: bot.bot, project: bot.project, machine: bot.machine ?? null }));
      default: return null;
    }
  }

  leave(act) { this.close(); act(); }

  copy(text, cx) {
    cx.write_to_clipboard(text);
    this.copied = true;
    cx.notify();
    cx.timer.after(COPIED_MS, () => this.close());
  }

  flags() {
    const flags = answerFlags(this.facts);
    return { ...flags, fresh: flags.fresh || this.fresh };
  }

  request(what, pin, more = {}) {
    const { row } = this, { bot } = this.p;
    return { id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`, what, terminal: row.terminal, pin, machine: row.machine ?? null, name: row.name,
      agent: row.agent, bot: row.kind === "bot" ? bot.bot : null, project: row.kind === "bot" ? bot.project : null,
      force: false, fresh: false, queue: false, helpers: 0, then: false, folder: null, pinned: false, ...more, at: Date.now() };
  }

  /** Awaits `work` for `what`; its answer is used only while the menu still waits for it. */
  wait(what, cx, work) {
    const turn = this.turn += 1;
    this.doing = this.chosen;
    cx.notify();
    cx.spawn(async (cx) => {
      let next;
      try { next = await work(cx); } catch (e) { console.error(e?.stack ?? e); next = () => this.to(what, cx, { say: NO_READ }); }
      if (this.turn !== turn) return;
      next?.();
    });
  }

  // Restart, Close and Stop: a look at the terminal first. Nothing to lose: it is asked for at
  // once. Else one question, and what can't be asked is said.
  ask(what, cx) {
    this.wait(what, cx, async (cx) => {
      const pin = await this.pin;
      const say = (words) => () => this.to(what, cx, { say: words });
      if (!pin) return say(NO_PIN);
      const request = this.request(what, pin, { fresh: this.fresh, pinned: what === "close" && this.row.pinned });
      let facts;
      if (what === "restart" && !request.bot) {
        const { out } = await this.io.cli(paneRestartArgs(request, { check: true }));
        facts = out?.ok ? { reasons: [] } : askOf(out);
        if (!facts) return say(refusalText(out?.refused, request) ?? NO_READ);
      } else {
        const pane = await readFacts(request, this.io);
        if (pane.state === "gone") return say(`${this.row.name} is already closed.`);
        if (pane.state !== "live") return say(NO_READ);
        if (!samePin(pin, pane.get)) return say(CHANGED);
        ({ facts } = pane);
      }
      if (!facts.reasons.length) return () => this.send(what, cx, { fresh: this.fresh });
      return () => this.to(what, cx, { facts });
    });
  }

  openUpdate(cx) {
    this.version = null;
    this.to("update", cx);
    const turn = this.turn += 1;
    cx.spawn(async (cx) => {
      const { out } = await this.io.cli([...updateArgs({ agent: this.row.agent, machine: this.row.machine }), "--check"]);
      if (this.turn !== turn || this.step !== "update") return;
      const refused = out?.refused ? refusalText(out.refused, this.row) : null;
      if (refused) return this.to("update", cx, { say: refused });
      this.version = typeof out?.before === "string" ? out.before : "";
      cx.notify();
    });
  }

  // Leaves the request and closes once a sidebar took it. Nobody took it: it is withdrawn, so
  // nothing can run it later, and the menu says that nothing was done.
  send(what, cx, more) {
    this.wait(what, cx, async (cx) => {
      const pin = what === "update" && !more.then ? null : await this.pin;
      if (!pin && !["update", "open", "reveal"].includes(what)) return () => this.to(what, cx, { say: NO_PIN });
      const request = this.request(what, pin, more);
      setShared(REQUESTS_KEY, post(shared(REQUESTS_KEY), request));
      for (;;) {
        const claim = claimOf(shared(REQUESTS_KEY), request, Date.now());
        if (claim === "taken") return () => this.close();
        if (claim === "nobody") {
          setShared(REQUESTS_KEY, without(shared(REQUESTS_KEY), request.id));
          return () => this.to(what, cx, { say: NOBODY });
        }
        await this.io.sleep(CLAIM_MS);
      }
    });
  }

  key(e, cx) {
    const items = this.items();
    const act = menuKey(e.key, items, this.at, this.step === "menu" || this.step === this.first);
    if (!act) return;
    cx.stop_propagation?.(); // Herdr closes a popup at Esc itself: a step back is ours
    if (act.at !== undefined) { this.at = act.at; cx.notify(); } else if (act.run) this.choose(act.run, cx);
    else if (act.close) this.close();
    else this.back(cx);
  }

  /** A row's words now: what it is waiting for, or that the address was copied. */
  label(item) {
    if (item.id === "copy" && this.copied) return "Copied";
    return item.id === this.doing ? "One moment…" : item.label;
  }

  render() {
    const t = theme();
    const items = this.items();
    return v_flex().id("menu").track_focus(this.handle).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8).text_color(t.foreground)
      .on_key_down((e, cx) => this.key(e, cx))
      .children(items.map((item, i) => {
        if (item.rule) return div().flex_none().mx(7).my((RULE_HEIGHT - 1) / 2).h(1).bg(t.border);
        if (item.text !== undefined) return div().flex_none().px(8).py(TEXT_PADDING / 2).line_height(TEXT_LINE).whitespace_normal().text_color(t.muted).child(item.text);
        return h_flex().id(`mi-${item.id}`).flex_none().h(ROW_HEIGHT).px(8).gap(9).rounded(7).items_center().justify_between().cursor_pointer()
          .when(i === this.at, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.at = i; this.choose(item.id, cx); })
          .child(item.icon ? svg(item.icon).size(14).flex_none().text_color(t.muted) : div().size(14).flex_none())
          .child(div().flex_1().min_w(0).truncate().when(Boolean(item.title), (el) => el.font_semibold()).child(this.label(item)))
          .when(Boolean(item.hint) && !this.copied, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(item.hint)))
          .when(Boolean(item.more), (el) => el.child(svg("mods/workspace-chrome/chevron-right.svg").size(12).flex_none().text_color(t.dim)));
      }));
  }
}

/** This computer's projects as the sidebar last saved them, for the Link list's first paint. */
function savedProjects() {
  try {
    return restoreDiscovery(localStorage.getItem(BOTS_SAVED)).filter((q) => !q.machine).map((q) => ({ key: q.key, machine: null, file: q.file }));
  } catch { return []; }
}
