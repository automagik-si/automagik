// Sidebar copy for CLI diagnostics. The CLI and its refusal codes stay as they are.
import { actionError } from "./actionError.js";

const MODEL_UNAVAILABLE = "The saved model is unavailable. Choose a different model or use the default in Edit bot.";
const CHOSEN_SEAT = /^([\w./-]+) (is a worker|may be a worker still starting) on a chosen agent home(?: \([^\n]*\))?; it can't be a Bot's seat\./;

function duplicatePanes(panes) {
  return `More than one live pane is marked as this bot${panes ? ` (${panes})` : ""}. Inspect those panes before starting or restarting the bot.`;
}

function chosenHomeError(message) {
  const seat = CHOSEN_SEAT.exec(message);
  if (seat) {
    const worker = seat[2] === "is a worker" ? "is a worker using" : "may be a worker still starting with";
    return `Pane ${seat[1]} ${worker} a separate login. Open the bot's own pane or start it separately.`;
  }
  const address = /^(?:hc can't read |hc doesn't say whether )?([\w./-]+)[ ,]/.exec(message)?.[1];
  const parent = /\(under ([\w./-]+)\)|outlive ([\w./-]+)\./.exec(message);
  const parentAddress = parent?.[1] ?? parent?.[2];
  const helper = address ? `helper ${address}` : "a helper";
  const parentPane = parentAddress ? `its parent pane ${parentAddress}` : "the bot's pane";
  const check = address && parentAddress ? `Check ${address} and its parent ${parentAddress} before restarting.` : "Check the helper before restarting.";
  if (message.startsWith("hc can't read") || message.startsWith("hc doesn't say whether")) {
    return `Herdr couldn't confirm that ${helper}, which uses a separate login, would stay open. ${check}`;
  }
  const subject = helper[0].toUpperCase() + helper.slice(1);
  if (message.includes("outlive")) {
    return `${subject} may still be starting with a separate login, and Herdr couldn't confirm that it would stay open. ${check}`;
  }
  return `${subject} uses a separate login and would end with ${parentPane}. Let the helper finish or stop it before restarting.`;
}

export function unlinkedStart(error) {
  const match = /^([\w./-]+) runs, but (?:its attach row wasn't written \(([\s\S]+?)\)|hc get gave no created_ms, so it has no attach row): attach it with am attach\b/.exec(error);
  if (!match) return null;
  const cause = match[2] ? ` (${plainCause(match[2])})` : " because the pane's creation time is missing";
  return { terminal: match[1], message: `The bot is running in pane ${match[1]}, but its link couldn't be saved${cause}. Check the running pane, then use Copy link command to link it.` };
}

function plainCause(cause) {
  return cause
    .replace(/(["'])(?:~?\/|[A-Za-z]:[\\/])[^\n]*?\1/g, "a folder")
    .replace(/(?<![\w./-])(?:~?\/|[A-Za-z]:[\\/])[^\s"'`),;]+/g, "a folder")
    .replace(/\bb-[a-z2-7]{10}\b/g, "a bot")
    .replace(/(?<![\w-])--[\w-]+/g, "an option")
    .replace(/\s+/g, " ").trim();
}

export function interruptedCommand(action) {
  return `Herdr stopped the ${action.toLowerCase()} command before it finished. Check the panes before retrying from a terminal.`;
}

const STOP_REFUSALS = {
  "app-home": "This bot is linked in two app homes. Check both before stopping it.",
  "chosen-home": "A worker in this pane or under it uses a separate login. Let the worker finish before stopping the bot.",
  "helpers-unverified": "Couldn't verify the bot's helpers. Check the panes before trying again.",
  "kill-failed": "Couldn't stop the bot's pane. Check it before trying again.",
  "ledger-disagreement": "The two machines disagree about the pane's link. Check it on both machines before stopping.",
  "own-pane": "Stop the bot from a pane that will stay open.",
  "pane-changed": "The bot's pane changed. Reopen its menu to try again.",
  "pane-owner": "This pane or one of its helpers may belong to another bot. Check the panes before stopping.",
  "roster-changed": "The bot list changed. Reopen the bot's menu to try again.",
  "runtime-missing": "Install Node 22.7 or later or Bun on the bot's machine, then try again.",
  "unbound-pane": "Another pane carries this bot's name but isn't linked to it. Stop that pane in its own terminal.",
};

export const FORCE_STOP_REFUSALS = ["working", "blocked", "status-unknown", "shell-has-children", "shell-children-unverified"];

export function stopRefusal({ refused, error, helpers, helper, paneAction } = {}) {
  if (paneAction === "stopped") return "The pane stopped, but its link couldn't be cleared. Check the bot's pane before trying again.";
  const subject = typeof helper === "string" && /^(?:[\w.-]+\/)?t\d+$/.test(helper) ? `Helper ${helper}` : "The bot";
  switch (refused) {
    case "machine-unreachable":
    case "launch-folder-unverified":
      return menuError(error, "Stop", refused);
    case "working": return `${subject} is working. Stopping it now will interrupt its work.`;
    case "blocked": return `${subject} is waiting for an answer. Stopping it now will interrupt its work.`;
    case "status-unknown": return `${subject} may still be working. Check its pane before stopping.`;
    case "shell-has-children": return "The shell has child processes. Stopping it now will interrupt them.";
    case "shell-children-unverified": return "Couldn't check the shell's child processes. Check its pane before stopping.";
    case "helpers":
      if (Number.isSafeInteger(helpers) && helpers > 0) return `${helpers} helper pane${helpers === 1 ? "" : "s"} will also stop.`;
      break;
    case "detach-failed": return "Couldn't clear the bot's link. Check its pane before trying again.";
  }
  return Object.hasOwn(STOP_REFUSALS, refused) ? STOP_REFUSALS[refused]
    : "Couldn't confirm the stop. Check the bot and its pane before trying again.";
}

// A trailing instruction that consists of a command or flag can go. Keep the preceding
// diagnostic verbatim, including any flags it mentions, and keep a hint if it is all we have.
const COMMAND_HINT = /(?:^|(?<=[.!?])\s+|\n)(?:(?:Try|Run|Use|Copy|Check it with) (?:am|hc) [\w-]+\b|(?:Pass|Use|Add|Retry with) --[\w-]+\b)(?:(?![.!?]\s)[^\n])*$/i;

export function menuError(error, action, code) {
  const message = actionError(error, action);
  switch (code) {
    case "machine-unreachable": {
      const match = /^([\w.-]+) can't be reached: ([\s\S]+)$/.exec(message);
      const where = match ? match[1] : "the linked machine";
      const reason = match ? plainCause(match[2]).replace(/\.$/, "").trimEnd() : "";
      const why = reason ? ` (${reason})` : "";
      return `Herdr couldn't reach ${where}${why}. Check the connection and try again.`;
    }
    case "start-deadline": {
      const shell = message.includes(", stays, with only its shell). Start it from a terminal:")
        ? " The space Herdr opened stays open with only its shell." : "";
      return `Herdr ran out of time before it could start the bot.${shell} Start it from a terminal.`;
    }
    case "launch-folder-unverified": {
      const pane = /^(?:[\w.-]+\/)?t\d+(?='s launch folder)/.exec(message)?.[0];
      return `Herdr couldn't confirm where ${pane ? `pane ${pane}` : "the pane"} was started. Check the pane before trying again.`;
    }
    case "attached": {
      const pane = / is attached to ((?:[\w.-]+\/)?t\d+) \(since /.exec(message)?.[1];
      return `This bot is already linked to ${pane ? `pane ${pane}` : "a pane"}. Unlink it before linking a different pane.`;
    }
    case "attachment": {
      if (action === "Link pane") return "The focused pane is already linked to another bot. Unlink that bot first.";
      const pane = /^(?:[\w.-]+\/)?t\d+(?= is attached to bot )/.exec(message)?.[0];
      return pane ? `Pane ${pane} is already linked to another bot. Check its link before restarting.`
        : "Herdr couldn't confirm that the pane is linked to this bot. Check its link before trying again.";
    }
    case "app-home": {
      if (message.includes("has bindings in two app homes")) {
        return "This bot is linked in two app homes. Check both and use the app home that owns the bot before retrying.";
      }
      const panes = / has two live panes: ([\w./-]+) in the selected app home, and ([\w./-]+) carrying its label\./.exec(message);
      if (panes) return duplicatePanes(`${panes[1]}, ${panes[2]}`);
      const binding = / is attached to the live pane ([\w./-]+) in .+, not ([\w./-]+);/.exec(message);
      if (binding) {
        return `This bot is already linked to live pane ${binding[1]}. Check ${binding[1]} and ${binding[2]} and use the pane linked to the bot.`;
      }
      if (action === "Link pane") {
        return "This bot is already linked in its project's app home. Open Herdr with that app home to manage the link.";
      }
      const pane = /^([\w./-]+) belongs to a different HERDR_APP_HOME/.exec(message)?.[1];
      return `${pane ? `Pane ${pane}` : "This pane"} was started under another app home. Open Herdr with that app home and restart the bot there.`;
    }
    case "login": {
      const recovered = /^([\w./-]+): (the selected Claude login differs from its launch|its launch gives no Claude login) in the recovered app home\./.exec(message);
      if (recovered) {
        const cause = recovered[2].startsWith("its launch")
          ? `Herdr couldn't confirm which Claude login the bot last used in pane ${recovered[1]} in its own app home.`
          : `The bot last ran under a different Claude login in its own app home (pane ${recovered[1]}).`;
        return `${cause} Open that app home to restart it or to change its account there.`;
      }
      const pane = /^([\w./-]+):/.exec(message)?.[1];
      const login = pane ? `Claude login for pane ${pane}` : "pane's Claude login";
      if (/launch (?:gives|proves) no Claude login/.test(message)) {
        return `The ${pane ? `original ${login}` : "pane's original Claude login"} can't be confirmed. Open the app home that owns the conversation and link the pane there before restarting.`;
      }
      if (message.includes("names a Claude login this restart can't reuse")) {
        return `The restart can't reuse the ${login}. Open the app home that owns the conversation and link the pane there before restarting.`;
      }
      return `${pane ? `Pane ${pane}` : "This pane"} uses a different Claude login and the restart can't keep it. Open the app home that uses the pane's login and link the pane there before restarting.`;
    }
    case "duplicate": return duplicatePanes(/ has duplicate live labels in ([\w./-]+(?:, [\w./-]+)*);/.exec(message)?.[1]);
    case "chosen-home": return chosenHomeError(message);
    case "model-unavailable": return MODEL_UNAVAILABLE;
  }
  // These CLI refusals do not have a code. Match their diagnostic, not the command hint.
  const nested = /^--tree restarts ([\w./-]+)'s helpers, not theirs: (.+?) would end with (?:its parent|their parents)/.exec(message);
  if (nested) {
    const helpers = nested[2].replaceAll(/ \(under ([\w./-]+)\)/g, " under $1");
    return `Some helpers of ${nested[1]} have helpers of their own that would stop and stay stopped (${helpers}). Let them finish before restarting the bot and its helpers.`;
  }
  const unread = /^(.*): --tree can't check ([\w./-]+)'s helpers?\./s.exec(message);
  if (unread) {
    const helpers = Array.from(unread[1].matchAll(/(?:^|; )hc get ([\w./-]+) (?:failed|printed no JSON)/g), (match) => match[1]);
    return `Herdr couldn't check one or more helpers of ${unread[2]}${helpers.length ? ` (${helpers.join(", ")})` : ""}. Check the helper panes before restarting the bot and its helpers.`;
  }
  const focused = /^Can't read where ([\w./-]+)'s Claude session runs \(hc get /.exec(message);
  if (focused) {
    return `Herdr couldn't read the session folder for focused Claude pane ${focused[1]}. Focus a pane in this bot's project and try linking it again.`;
  }
  const lookupFailure = /^hc get ([\w./-]+) failed: (.+)$/s.exec(message);
  if (lookupFailure) {
    const detail = lookupFailure[2].replace(/\.$/, "");
    return `Herdr couldn't read pane ${lookupFailure[1]} (${detail}). Check that the pane is still open and reachable before retrying.`;
  }
  const missingTime = /^hc get (?:([\w./-]+) gave no created_ms;|gave no created_ms for ([\w./-]+)\.)/.exec(message);
  if (missingTime) {
    return `Herdr couldn't confirm pane ${missingTime[1] ?? missingTime[2]}'s identity because its creation time is missing. Check the pane before retrying.`;
  }
  const started = /^([\w./-]+) started, but hc get gave no created_ms/.exec(message);
  if (started) {
    return message.endsWith("it was ended.")
      ? `Herdr started pane ${started[1]} but closed it because its creation time was missing. Check the linked machine before starting the bot again.`
      : `Herdr couldn't confirm the identity of pane ${started[1]} or close it. Check for that pane and close it before starting the bot again.`;
  }
  const pin = /^.+ is pinned to "(.+)", which isn't (?:a .+ model this computer lists|on .+'s .+ model list)\. Pick one with am edit /.exec(message)
    ?? /^.+ is pinned to (.+), which .+ doesn't list; pass --model or --no-model\.?$/.exec(message);
  if (pin) return `The bot's agent doesn't list the saved model ${pin[1]}. Choose another model or use the default in Edit bot.`;
  if (CHOSEN_SEAT.test(message)) return chosenHomeError(message);
  if (action === "Cancel queued restart" && /^More than one queued bot matches .+; use --project\.$/.test(message)) {
    return "More than one restart is queued for this bot. Check the queued restarts before canceling.";
  }
  return message.replace(COMMAND_HINT, "").trim() || message;
}

export function linkWarnings({ hookWritten, warnings } = {}) {
  if (!hookWritten) return warnings;
  return warnings?.map((warning) => warning.includes("'s briefing hook was added while its Claude session was running. If its next prompt brings no briefing,")
    ? "The briefing hook was added while the pane was running. If the next prompt brings no briefing, choose Restart from the bot's menu."
    : warning);
}

export function restartWarning(warnings) {
  if (!warnings.length) return null;
  const lines = warnings.map((warning) => {
    const resume = /^No (.+?) session id was known for ([\w./-]+), so ([\w./-]+) resumes the latest conversation in .*\.\s+No other bot's .*restart again with --fresh\./.exec(warning);
    if (resume) {
      const agent = resume[1];
      return `Herdr couldn't identify this bot's ${agent} conversation in pane ${resume[2]}. Pane ${resume[3]} resumes the latest conversation in that folder. If it isn't this bot's, use New conversation.`;
    }
    const ended = /^--force: (.+?) (?:ends|end) with (?:its parent|their parents) and (?:isn't|aren't) run again\.$/.exec(warning);
    if (ended) {
      const helpers = ended[1].replaceAll(/ \(under ([\w./-]+)\)/g, " under $1");
      return `Helpers of the bot's helpers stopped with their parents (${helpers}). Start them again if they're still needed.`;
    }
    return warning;
  });
  return `Restarted. ${lines.join("\n")}`;
}
