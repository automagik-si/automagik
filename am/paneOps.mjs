// `am pane restart`: a replacement for one terminal that isn't a bot's own (an agent someone
// started, a helper, a shell). hc has no restart, so it follows `am restart`'s order: check,
// start the new one, wait until it is up, and only then end the old one. Every refusal is a
// code. hc, the ledgers and the process table come in as `io`, so tests drive every order and
// failure without a core. Apache-2.0.

import { bareShellInForeground, unwrapKeep } from "./launchArgs.js";
import { agentArgv, agentKeyOfArgv, resumeArgs, resumesById, withoutResume } from "./models.js";
import { carriedLabels, commandArgv, doomedHelpers, helperArgs, helperCwd, paneCommand, paneSession, sessionId, takesWords, withoutPrompt } from "./restart.js";
import { BUSY, machineOf } from "./rowMenu.js";
import { paneFacts, samePin } from "./paneActions.js";

const base = (p) => String(p ?? "").split("/").pop().replace(/^-/, "");
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** What runs a script whose first line names it: the command line then starts with it. */
const RUNTIME = /^(node|bun|deno|ruby|python[\d.]*)$/;
/** A command up to and with the agent's executable: its runtime or `env` words too, none of its flags. */
const leadOf = (argv) => argv.slice(0, argv.length - agentArgv(argv).args.length);
/** Session labels: a new conversation gets none of the old one's. */
const SESSION_LABELS = ["agent.session", "revive.session", "revive.agent"];
/** Marks of one launch, never of the terminal's place or owner. */
const LAUNCH_LABELS = ["herdr.restart-launch"];
/** A shell that opens on the program and stays when it ends, as a program typed into a shell did. */
const KEPT = ["sh", "-c", '"$@"; exec "${SHELL:-sh}" -i', "sh"];

/**
 * How a terminal was launched: { before, program }. `before`: an `env K=V` prefix and a wrapper
 * that runs the words after it and leaves a shell (`zsh -lic '"$@"; exec "$0" -li' zsh …`, the
 * way Herdr starts an agent, and its `sh -c 'shell=${SHELL…'` form), kept as they are; `program`:
 * the words of the program itself, [] for none.
 */
export function splitLaunch(argv) {
  const words = Array.isArray(argv) && argv.every((w) => typeof w === "string") ? argv : [];
  let at = 0;
  for (;;) {
    if (base(words[at]) === "env") {
      let next = at + 1;
      while (next < words.length && (ASSIGNMENT.test(words[next]) || words[next].startsWith("-"))) {
        next += words[next] === "-u" || words[next] === "--unset" ? 2 : 1;
      }
      if (next >= words.length) break;
      at = next;
      continue;
    }
    const script = words[at + 2];
    const wraps = SHELLS.has(base(words[at])) && /^-[a-z]*c$/.test(words[at + 1] ?? "") && words.length > at + 4
      && (/^\s*"\$@"\s*;/.test(script) || (/^\s*shell=\$\{SHELL/.test(script) && script.includes('"$@"')));
    if (!wraps) break;
    at += 4;
  }
  return { before: words.slice(0, at), program: words.slice(at) };
}

/** A shell and its flags only, with nothing to run: `zsh -l`, `bash`. */
const plainShell = (argv) => argv.length > 0 && SHELLS.has(base(argv[0])) && argv.slice(1).every((w) => /^-[^c]*$/.test(w));

/**
 * What runs again for a terminal the pack didn't start: { agent, argv, ownPath, mode, session }, or
 * { refused: "no-command" | "no-session" }. The person's own words stay as they were, with only
 * the agent's resume words replaced: a restart never changes how an agent may act. An agent
 * typed into a shell runs again in a shell that stays. `session`: the id known for it, null for
 * none, which is asked about (`fresh`) and never guessed from its folder's latest.
 */
export function relaunchPlan({ get, agents, session = null, fresh = false }) {
  const front = unwrapKeep(get?.foreground?.argv);
  const running = agentKeyOfArgv(front, agents);
  const { before, program } = splitLaunch(get?.argv);
  const typed = plainShell(program) || !program.length;
  if (!running && (typed || bareShellInForeground(get))) {
    // A shell, whatever ran in it. One left by an agent that ended is a shell now, not that agent
    // again. hc gives a terminal started with no command the machine's own shell: so does this.
    const argv = typed ? get?.argv : get.foreground.argv;
    return { agent: null, argv: Array.isArray(argv) ? [...argv] : [], ownPath: true, mode: "fresh", session: null };
  }
  const shell = typed ? null : paneCommand({ argv: program })?.shell;
  const launched = typed ? null : agentKeyOfArgv(program, agents) ?? (shell === undefined ? null : running);
  // The program in front is another than the launch's: which of the two to run isn't known.
  if (running && launched && running !== launched) return { refused: "no-command" };
  const agent = running ?? launched;
  if (!agent) return { agent: null, argv: [...get.argv], ownPath: true, mode: "fresh", session: null };
  const id = fresh || !resumesById(agent) ? null : session;
  if (!fresh && !id) return { refused: "no-session" };
  const resume = id ? resumeArgs(agent, id) : [];
  const mode = id ? "resume" : "fresh";
  if (shell !== undefined && !typed) {
    // An hc template's own command line: it takes the resume words only where a shell would.
    if (resume.length && !takesWords(shell)) return { refused: "no-session" };
    return { agent, argv: [...before, ...commandArgv({ shell }, resume)], ownPath: before.length > 0, mode, session: id };
  }
  // Only what follows the agent can hold a prompt or resume words: a script's path with a blank in it is neither.
  const ran = typed ? front : program, start = leadOf(ran);
  let own = [...start, ...withoutPrompt(withoutResume(agent, [start.at(-1), ...ran.slice(start.length)])).slice(1)];
  if (typed) {
    // A full path in front may name the version that was replaced: the agent's own command finds the new one.
    const { args } = agentArgv(own), lead = leadOf(own), run = leadOf(agents[agent]?.run ?? []);
    const runtime = (w) => RUNTIME.test(base(w));
    // The same program or a runtime in front of both: only that word is spelled as configured, and the script that ran
    // stays. The configured one may be relative to another folder, and a runtime alone doesn't say that an agent ran.
    const alike = base(own[0]) === base(run[0]) || (runtime(own[0]) && runtime(run[0]));
    // Else the whole configured command, if what ran is the agent alone or a script of it with its runtime
    // (`/usr/bin/bun /h/.bun/bin/omp`): any other word in front is the person's. An option in the configured command may
    // take the word after it (`env -C /work/codex node …`) and a relative path another folder: then what ran is kept.
    const agentsOwn = lead.length === 1 || (lead.length === 2 && runtime(lead[0]) && lead[1].startsWith("/"));
    const plain = agentKeyOfArgv(run, agents) === agent && !run.some((w) => w.startsWith("-") || /^[^/]+\//.test(w));
    if (own[0]?.startsWith("/") && alike) own = [run[0], ...own.slice(1)];
    else if (own[0]?.startsWith("/") && agentsOwn && plain) own = [...run, ...args];
    return { agent, argv: [...KEPT, ...own, ...resume], ownPath: false, mode, session: id };
  }
  return { agent, argv: [...before, ...own, ...resume], ownPath: before.length > 0, mode, session: id };
}

/** The labels the replacement gets: every one of the old terminal's, less those of one launch or conversation. */
export function replacementLabels(get, { fresh = false, session = null } = {}) {
  const labels = { ...(get?.labels ?? {}), ...carriedLabels(get) };
  for (const k of [...LAUNCH_LABELS, ...(fresh ? SESSION_LABELS : [])]) delete labels[k];
  if (session && !fresh) labels["agent.session"] = session;
  return labels;
}

/** A free hc name for the replacement: names are unique among live terminals, and the old one still has its own. */
export function replacementName(name, taken) {
  if (typeof name !== "string" || !name) return null;
  const stem = name.replace(/-r\d+$/, "").slice(0, 28);
  for (let n = 2; n < 100; n += 1) if (!taken.has(`${stem}-r${n}`)) return `${stem}-r${n}`;
  return null;
}

/** Where the replacement shows: its tab, a tab of its own in the same space, or nowhere. */
export const placeOf = (labels) => (labels?.["herdr.tab"] ? "tab" : labels?.["herdr.space"] ? "space" : "none");

/**
 * The session a plain agent's terminal runs now, or null. `record`: Claude Code's own record of
 * the process in front (io.sessionRecord), which counts only for that very process, started
 * after the terminal was; then the label, which a new conversation may have left behind.
 */
export function sessionInFront(get, agent, record) {
  const started = record?.startedAt;
  if (agent === "claude" && record && record.pid === get?.foreground?.pid && Number.isSafeInteger(started) && started >= (get.created_ms ?? Infinity)) {
    const id = sessionId(record.sessionId);
    if (id) return id;
  }
  return paneSession(get, agent);
}

const refuse = (code, more = {}) => ({ ok: false, refused: code, ...more });

/**
 * Restarts `terminal` when it is still the one `pin` names. Nothing starts and nothing ends on a
 * refusal: { ok: false, refused, reasons?, helpers?, program? }. `check`: only say whether it can
 * go. `force`: end what is busy too. `fresh`: a new conversation. On success { ok: true,
 * terminal, replaced, gone: true, place, mode, warnings }.
 * `io`: { self, core(), get(t) (null: no such terminal; a throw: hc didn't answer), below(t) (the
 * live terminals under it), children(get), screen(t), bound(get), protects(get, below), agents,
 * record(get), known(get, agent), worker(get) (a worker's own plan, or null), path(argv, cwd), names(), run(args),
 * up(t, { agent, created_ms }), end(t, { before, below }), moved(old, get, plan), prepare(plan), sleep }.
 */
export async function restartPane({ terminal, pin, check = false, force = false, fresh = false }, io) {
  let old, core;
  try { [old, core] = [await io.get(terminal), await io.core()]; } catch { return refuse("unanswered"); }
  const same = (get) => get?.state === "live" && samePin(pin, get) && pin === `${core}/${get.address.split("/").at(-1)}/${get.created_ms}`;
  if (!same(old)) return refuse("pane-changed");
  if (io.self && [old.address, old.name].includes(io.self)) return refuse("own-pane");
  if (await io.bound(old)) return refuse("bot-pane");

  const look = async (get) => {
    const below = await io.below(get.address);
    const shell = bareShellInForeground(get);
    const [children, screen] = [shell ? await io.children(get) : null, shell ? null : await io.screen(get.address)];
    return { below, facts: paneFacts(get, { children, screen, below }) };
  };
  let seen;
  try { seen = await look(old); } catch { return refuse("unanswered"); }
  if (await io.protects(old, seen.below)) return refuse("chosen-home");

  // Everything there is to ask is asked at once: what is busy, and a conversation that can't be kept.
  const worker = await io.worker(old, { fresh });
  const agent = agentKeyOfArgv(unwrapKeep(old.foreground?.argv), io.agents) ?? agentKeyOfArgv(splitLaunch(old.argv).program, io.agents);
  const session = agent && !worker ? sessionInFront(old, agent, await io.record(old)) ?? await io.known(old, agent) : null;
  let plan = worker ?? relaunchPlan({ get: old, agents: io.agents, session, fresh });
  const reasons = [...(force ? [] : seen.facts.reasons)];
  if (plan.refused === "no-session") reasons.push("no-session");
  else if (plan.refused) return refuse(plan.refused, plan.detail ? { detail: plan.detail } : {});
  if (reasons.length) return refuse(reasons.find((r) => BUSY.includes(r)) ?? reasons[0], { reasons, helpers: seen.facts.helpers, program: seen.facts.program });
  const cwd = plan.cwd ?? helperCwd({ get: old, realpath: io.realpath });
  if (!cwd) return refuse("no-command");
  const labels = plan.labels ? replacementLabels({ labels: plan.labels }, { fresh: plan.mode === "fresh" && Boolean(plan.agent), session: plan.session })
    : replacementLabels(old, { fresh: plan.mode === "fresh" && Boolean(plan.agent), session: plan.session });
  const place = placeOf(labels);
  if (check) return { ok: true, check: true, terminal, place, mode: plan.mode, helpers: seen.facts.helpers };

  const warnings = [];
  let command;
  try { command = await io.prepare(plan, cwd); } catch (e) { return refuse("start-failed", { detail: String(e?.message ?? e) }); }
  const parent = old.parent && machineOf(old.parent) === machineOf(old.address) ? old.parent : null;
  const args = helperArgs({ name: replacementName(old.name, await io.names()), cwd, labels, parent, ...command,
    outlive: old.die_with_parent === false, quiet: old.notify === false, keep: Boolean(old.keep) });
  let address = null, created = null;
  try { ({ address, created_ms: created } = await io.run(args)); } catch (e) { return refuse("start-failed", { detail: String(e?.message ?? e) }); }
  if (!address) return refuse("start-failed");
  const undo = async (code, more = {}) => {
    const ended = await io.end(address, { before: null, below: [] }).catch(() => false);
    return refuse(code, { ...more, ...(ended ? {} : { left: address }) });
  };
  let up;
  try { up = await io.up(address, { agent: plan.agent, created_ms: created }); } catch (e) { return undo("start-failed", { detail: String(e?.message ?? e) }); }
  if (up?.state !== "live") return undo("start-failed", up?.why ? { detail: up.why } : {});

  // The old one is read again: a turn that began meanwhile is not cut, and another program that
  // took its address is never ended.
  let now;
  try {
    now = await io.get(terminal);
    if (same(now)) {
      const again = await look(now);
      if (await io.bound(now)) return undo("bot-pane");
      if (await io.protects(now, again.below)) return undo("chosen-home");
      const more = doomedHelpers(again.below).length > seen.facts.helpers;
      if (more || (!force && again.facts.reasons.length)) {
        const why = again.facts.reasons.length ? again.facts.reasons : ["helpers"];
        return undo(why.find((r) => BUSY.includes(r)) ?? why[0], { reasons: why, helpers: again.facts.helpers, program: again.facts.program });
      }
      seen = again;
    } else if (now?.state === "live") return undo("pane-changed");
  } catch { return undo("unanswered"); }

  const ended = now?.state === "live" ? await io.end(terminal, { before: now, below: seen.below }).catch(() => false) : true;
  let left = null;
  if (!ended) {
    try { left = await io.get(terminal); } catch { left = old; }
  }
  if (same(left)) return refuse("old-still-running", { terminal: address, replaced: terminal });
  try { warnings.push(...(await io.moved(old, up.get, plan) ?? [])); } catch (e) { warnings.push(String(e?.message ?? e)); }
  return { ok: true, terminal: address, replaced: terminal, gone: true, place, mode: plan.mode, warnings: [...(plan.warnings ?? []), ...warnings] };
}
