// An agent row's right-click menu as plain data: its rows for each kind of row, the one question
// Restart, Close or Stop may ask, the popup's height and the keyboard's steps. Nothing here
// reads Herdr or draws: rowMenuView.js draws it and paneActions.js runs what it asks for.
// Apache-2.0.

/** The menu's sizes (Herdr's own agent menu's, wider so the longest label fits). */
export const MENU_WIDTH = 236;
export const ROW_HEIGHT = 31;
export const RULE_HEIGHT = 9;
export const MENU_PADDING = 10;
export const TEXT_LINE = 17;
export const TEXT_PADDING = 8;
/** Letters that surely fit on one line of a step's text. Too few only makes the popup's limit taller. */
const LINE_LETTERS = 26;

/**
 * Whether `terminal.pin` is offered on another machine's rows. Herdr documents both it and
 * `pane.focus` as taking a terminal's address, and its own mods pass `machine/t7` to them.
 */
export const REMOTE_PIN = true;

/** The agents with an update command of their own, each confirmed with its `--help`. */
export const UPDATES = Object.freeze({
  claude: Object.freeze({ name: "Claude Code", command: Object.freeze(["claude", "update"]) }),
  codex: Object.freeze({ name: "Codex", command: Object.freeze(["codex", "update"]) }),
  antigravity: Object.freeze({ name: "Antigravity", command: Object.freeze(["agy", "update"]) }),
  grok: Object.freeze({ name: "Grok", command: Object.freeze(["grok", "update"]) }),
  omp: Object.freeze({ name: "omp", command: Object.freeze(["omp", "update"]) }),
  kimi: Object.freeze({ name: "Kimi", command: Object.freeze(["kimi", "upgrade"]) }),
});
export const canUpdate = (agent) => Object.hasOwn(UPDATES, agent ?? "");

const chrome = (name) => `mods/workspace-chrome/${name}.svg`;
const CLOSE_ICON = "mods/pane/close.svg";
const RULE = Object.freeze({ rule: true });
const row = (id, label, icon, more = {}) => ({ id, label, icon, ...more });
const back = (label) => row("back", label, chrome("chevron-left"), { title: true });
const text = (words) => ({ text: words });

/** The groups that hold something, with a rule between each two. */
function grouped(...groups) {
  const out = [];
  for (const group of groups) {
    const rows = group.filter(Boolean);
    if (!rows.length) continue;
    if (out.length) out.push(RULE);
    out.push(...rows);
  }
  return out;
}

/** A status word as the menu counts it: "idle", "working", "blocked", else "unknown". */
export function statusOf(word) {
  if (word === "idle" || word === "done") return "idle";
  if (word === "working") return "working";
  return word === "blocked" || word === "error" ? "blocked" : "unknown";
}

/** A terminal's address as its menu shows it: short on this computer, with its machine elsewhere. */
export const machineOf = (terminal) => (typeof terminal === "string" && terminal.includes("/") ? terminal.slice(0, terminal.lastIndexOf("/")) : null);

/**
 * The first step's rows. `row`: { kind: "agent" | "bot" | "stopped" | "helper", terminal, name,
 * agent (its key), status, machine (a linked one's name), shown (its made-up name, while names are hidden), offline, pinned, unread, tab (it has
 * one), folder, finder (what this computer calls its file manager), queued (a bot's restart
 * waits), planned, linkable (the focused pane a stopped bot can take), pinnable, stoppable (false:
 * a bot's pane with no attachment on record, which Stop would refuse) }.
 * A row that can't apply is left out, never shown disabled.
 */
export function menuItems(r) {
  const remote = Boolean(r.machine);
  const update = canUpdate(r.agent) ? row("update", `Update ${UPDATES[r.agent].name}…`, chrome("panel-bottom")) : null;
  const copy = r.terminal ? row("copy", "Copy address", chrome("files"), { hint: remote ? "" : r.terminal }) : null;
  const pin = r.terminal && (r.pinnable ?? true) && (!remote || REMOTE_PIN)
    ? r.pinned ? row("unpin", "Unpin", chrome("pin-off")) : row("pin", "Pin to the top", chrome("pin")) : null;
  const manage = row("manage", "Manage bot…", chrome("settings"), { more: true });
  if (r.offline) {
    return grouped([text(`${r.shown ?? r.machine} is offline`)], [copy, pin], [r.kind === "bot" || r.kind === "stopped" ? manage : null]);
  }
  if (r.kind === "stopped") {
    return grouped([r.planned ? null : row("start", "Start", chrome("plus"))], [manage],
      [r.linkable && !r.planned ? row("attach", "Link focused pane", chrome("branch")) : null]);
  }
  const restart = r.kind === "bot" && r.queued ? row("cancel-restart", "Cancel queued restart", chrome("clock"))
    : row("restart", "Restart", chrome("spinner"));
  if (r.kind === "helper") {
    return grouped([row("show", "Show", chrome("monitor")), r.terminal ? restart : null], [copy],
      [row("close", "Close", CLOSE_ICON)]);
  }
  // Only an idle agent can be marked: a working one says so itself when it ends.
  const read = r.unread ? row("read", "Mark as read", chrome("circle-check"))
    : statusOf(r.status) === "idle" ? row("unread", "Mark as unread", chrome("circle-check")) : null;
  return grouped(
    [restart, update],
    [read, pin, r.tab ? row("rename", "Rename tab", chrome("square-pen")) : null],
    [copy, !remote && r.folder ? row("open", "Open in VS Code", chrome("panel-right")) : null,
      !remote && r.folder ? row("reveal", r.finder ?? "Reveal in Finder", chrome("folder")) : null],
    [r.kind === "bot" ? manage : remote ? null : row("link", "Link as bot…", chrome("branch"))],
    [r.kind !== "bot" ? row("close", "Close", CLOSE_ICON) : r.stoppable === false ? null : row("stop", "Stop bot", chrome("square"))],
  );
}

/** "Manage bot…": what a bot needs rarely. A paired Hermes bot keeps its one agent and conversation. */
export function manageItems(r) {
  const head = [back(r.name)];
  if (r.offline) return grouped(head, [row("history", "History…", chrome("file-text"))]);
  const running = r.kind === "bot";
  return grouped(head, [
    running && !r.paired && !r.queued ? row("fresh", "New conversation", chrome("plus")) : null,
    r.planned || r.paired || r.queued ? null : row("switch", "Switch agent or model…", chrome("git-compare")),
    row("edit", "Edit bot…", chrome("square-pen")),
    row("history", "History…", chrome("file-text")),
  ], [
    running && r.bound ? row("detach", "Unlink pane", chrome("minus")) : null,
    row("delete", "Delete bot…", CLOSE_ICON),
  ]);
}

/** Why an action has to ask first, in the order the question names them. */
export const BUSY = Object.freeze(["blocked", "working", "status-unknown", "shell-has-children"]);
const ASKS = new Set([...BUSY, "helpers", "no-session", "pinned"]);
/** Whether every reason is one the menu can ask about (any other is an answer, not a question). */
export const askable = (reasons) => reasons.length > 0 && reasons.every((r) => ASKS.has(r));

const VERBS = {
  restart: { title: "Restart", doing: "Restarting", now: "Restart now" },
  close: { title: "Close", doing: "Closing", now: "Close now" },
  stop: { title: "Stop", doing: "Stopping", now: "Stop now" },
};

/** The reasons as one text. `facts`: { reasons, helpers, program }. */
export function questionText(what, { reasons = [], helpers = 0, program = null } = {}) {
  const { doing } = VERBS[what];
  const lines = {
    blocked: "It is waiting for your answer. The question is lost.",
    working: `It is working. ${doing} now cuts its turn.`,
    "status-unknown": `It may be working. ${doing} now cuts its turn.`,
    "shell-has-children": `${program || "A program"} is still running here.`,
    "no-session": "This agent cannot resume. Restart starts a new conversation.",
    pinned: "It is pinned to the top.",
    helpers: helpers === 1 ? "1 helper will end too." : `${helpers} helpers will end too.`,
  };
  return [...BUSY, "no-session", "pinned", "helpers"].filter((r) => reasons.includes(r)).map((r) => lines[r]).join(" ");
}

/**
 * The one question before a Restart, Close or Stop (`what`) that would cost something. The first
 * row is the safe one, and the view selects it. `queue`: this restart can wait for the bot's turn.
 */
export function questionItems(what, r, facts) {
  const { title, now } = VERBS[what];
  const reasons = facts.reasons ?? [];
  const cancel = row("cancel", "Cancel", null);
  const go = row("now", now, what === "restart" ? chrome("spinner") : CLOSE_ICON);
  const wait = what === "restart" && r.kind === "bot" && !reasons.includes("blocked") && !reasons.includes("helpers")
    && (reasons.includes("working") || reasons.includes("status-unknown"));
  const rows = reasons.includes("blocked") ? [row("show", "Show the question", chrome("monitor")), go, cancel]
    : wait ? [row("when-idle", "When it is idle", chrome("clock")), go, cancel]
      : [cancel, go];
  return grouped([back(`${title} ${r.name}?`), text(questionText(what, facts))], rows);
}

/** What "now" passes on: `force` ends what is busy, `fresh` starts a new conversation. */
export function answerFlags(facts) {
  const reasons = facts?.reasons ?? [];
  return { force: reasons.some((r) => BUSY.includes(r) || r === "helpers"), fresh: reasons.includes("no-session"),
    helpers: reasons.includes("helpers") ? facts.helpers ?? 0 : 0 };
}

/** Update's step. `version`: null while it is read, "" when it can't be. */
export function updateItems(r, version = null) {
  const name = UPDATES[r.agent]?.name ?? "agent";
  const where = r.machine ? `on ${r.shown ?? r.machine}` : r.computer ?? "on this computer";
  const has = version === null ? `Reading the version ${where}…` : version ? `${version} ${where}.` : `Its version ${where} could not be read.`;
  return grouped([back(`Update ${name}`), text(`${has} Running agents keep it until they restart.`)], [
    row("update-now", "Update", chrome("panel-bottom")),
    row("update-restart", "Update, then restart this one", chrome("spinner")),
  ]);
}

/** A step that only says something: why nothing was done. */
export const sayItems = (title, words) => grouped([back(title), text(words)], [row("cancel", "OK", null)]);

/** The rows of `step` for `r`. */
export function stepItems(step, r, { facts = null, version = null, say = null } = {}) {
  if (say) return sayItems(r.name, say);
  if (step === "manage") return manageItems(r);
  if (step === "update") return updateItems(r, version);
  if (facts && Object.hasOwn(VERBS, step)) return questionItems(step, r, facts);
  return menuItems(r);
}

/** The lines a step's text takes, counted high rather than low. */
export function textLines(words) {
  let lines = 1, used = 0;
  for (const word of String(words).split(" ")) {
    const size = word.length;
    if (used && used + 1 + size > LINE_LETTERS) { lines += 1; used = 0; }
    lines += Math.floor(Math.max(0, size - 1) / LINE_LETTERS);
    used += (used ? 1 : 0) + size;
  }
  return lines;
}

/** One step's height: its padding, rows, rules and text. */
export const itemsHeight = (items) => items.reduce((sum, i) => sum
  + (i.rule ? RULE_HEIGHT : i.text !== undefined ? TEXT_PADDING + TEXT_LINE * textLines(i.text) : ROW_HEIGHT), MENU_PADDING);

/**
 * The popup's height: Herdr takes it as the most it may be, once, when it opens. So it is the
 * tallest step this row can come to, and no step depends on the popup growing.
 */
export function menuHeight(r) {
  const all = { reasons: ["blocked", "no-session", "pinned", "helpers", "shell-has-children"], helpers: 99, program: "a-long-program-name" };
  return Math.max(...[menuItems({ ...r, unread: true }), manageItems({ ...r, bound: true }), updateItems(r, "0000.00.00-prerelease"),
    ...Object.keys(VERBS).map((what) => questionItems(what, r, all))].map(itemsHeight));
}

const runs = (items) => items.flatMap((item, i) => (item.id ? [i] : []));

/** The row a step opens on: its first one that acts, never the way back. */
export function firstRow(items) {
  const at = runs(items);
  return at.find((i) => items[i].id !== "back") ?? at[0] ?? -1;
}

/**
 * A key on a step: { at } moves (↑ and ↓ wrap over rules and text), { run } runs a row's id,
 * { back: true } goes back a step and { close: true } leaves from the first one. Null: not ours.
 */
export function menuKey(key, items, at, first = true) {
  const rows = runs(items);
  if (key === "escape") return first ? { close: true } : { back: true };
  if (!rows.length) return null;
  const now = rows.indexOf(at);
  if (key === "down") return { at: rows[(now + 1) % rows.length] };
  if (key === "up") return { at: rows[now <= 0 ? rows.length - 1 : now - 1] };
  if (key === "enter") return items[at]?.id ? { run: items[at].id } : null;
  return null;
}
