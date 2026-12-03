// Sidebar copy for CLI diagnostics. The CLI and its refusal codes stay as they are.
import { actionError } from "./actionError.js";

const MODEL_UNAVAILABLE = "The saved model is unavailable. Choose a different model or use the default in Edit bot.";
const TWO_PANES = "More than one live pane is marked as this bot. Inspect those panes before starting or restarting the bot.";
const SEPARATE_LOGIN = "A helper uses a separate login and would end with the bot's pane. Let the helper finish or stop it before restarting.";

function chosenHomeError(message) {
  if (message.startsWith("hc can't read") || message.startsWith("hc doesn't say whether")) {
    return "Herdr couldn't confirm that a helper using a separate login would stay open. Check the helper before restarting.";
  }
  if (message.includes("outlive")) {
    return "A helper may still be starting with a separate login, and Herdr couldn't confirm that it would stay open. Check the helper before restarting.";
  }
  if (message.includes("Bot's seat")) {
    const cause = message.includes("may be")
      ? "This pane may be a worker still starting with a separate login."
      : "This pane is a worker using a separate login.";
    return `${cause} Open the bot's own pane or start it separately.`;
  }
  return SEPARATE_LOGIN;
}

export function unlinkedStart(error) {
  const match = /^([\w./-]+) runs, but (?:its attach row wasn't written \(([\s\S]+?)\)|hc get gave no created_ms, so it has no attach row): attach it with am attach\b/.exec(error);
  if (!match) return null;
  const cause = match[2] ? ` (${match[2]})` : " because the pane's creation time is missing";
  return { terminal: match[1], message: `The bot is running, but its link couldn't be saved${cause}. Check the running pane, then use Copy link command to link it.` };
}

// A trailing instruction that consists of a command or flag can go. Keep the preceding
// diagnostic verbatim, including any flags it mentions, and keep a hint if it is all we have.
const COMMAND_HINT = /(?:^|(?<=[.!?])\s+|\n)(?:(?:Try|Run|Use|Copy|Check it with) (?:am|hc) [\w-]+\b|(?:Pass|Use|Add|Retry with) --[\w-]+\b)(?:(?![.!?]\s)[^\n])*$/i;

export function menuError(error, action, code) {
  const message = actionError(error, action);
  switch (code) {
    case "app-home":
      if (message.includes("has bindings in two app homes")) {
        return "This bot is linked in two app homes. Check both and use the app home that owns the bot before retrying.";
      }
      if (message.includes("has two live panes")) return TWO_PANES;
      if (message.includes("is attached to the live pane")) {
        return "This bot is already linked to a different live pane. Check both panes and use the one linked to the bot.";
      }
      return "This pane was started under another app home. Open Herdr with that app home and restart the bot there.";
    case "login":
      if (/launch (?:gives|proves) no Claude login/.test(message)) {
        return "The pane's original Claude login can't be confirmed. Open the app home that owns the conversation and link the pane there before restarting.";
      }
      if (message.includes("names a Claude login this restart can't reuse")) {
        return "The restart can't reuse the pane's Claude login. Open the app home that owns the conversation and link the pane there before restarting.";
      }
      return "This pane uses a different Claude login and the restart can't keep it. Open the app home that uses the pane's login and link the pane there before restarting.";
    case "duplicate": return TWO_PANES;
    case "chosen-home": return chosenHomeError(message);
    case "model-unavailable": return MODEL_UNAVAILABLE;
  }
  // These CLI refusals do not have a code. Match their diagnostic, not the command hint.
  if (/^--tree restarts .+ helpers, not theirs:/.test(message)) {
    return "Some helpers have helpers of their own that would stop and stay stopped. Let them finish before restarting the bot and its helpers.";
  }
  if (/--tree can't check .+'s helpers?\./.test(message)) {
    return "Herdr couldn't check one or more helpers. Check the helper panes before restarting the bot and its helpers.";
  }
  if (/^Can't read where .+'s Claude session runs \(hc get /.test(message)) {
    return "Herdr couldn't read the focused Claude pane's session folder. Focus a pane in this bot's project and try linking it again.";
  }
  const lookupFailure = /^hc get [\w./-]+ failed(?::\s*([\s\S]*))?/.exec(message);
  if (lookupFailure) {
    const detail = lookupFailure[1]?.replace(/\.$/, "");
    return `Herdr couldn't read the pane${detail ? ` (${detail})` : ""}. Check that the pane is still open and reachable before retrying.`;
  }
  if (/^hc get (?:[\w./-]+ )?gave no created_ms/.test(message)) {
    return "Herdr couldn't confirm the pane's identity because its creation time is missing. Check the pane before retrying.";
  }
  if (/^[\w./-]+ started, but hc get gave no created_ms/.test(message)) {
    return message.endsWith("it was ended.")
      ? "Herdr started the pane but closed it because its creation time was missing. Check the linked machine before starting the bot again."
      : "Herdr couldn't confirm the new pane's identity or close it. Check for the new pane and close it before starting the bot again.";
  }
  const pin = /^.+ is pinned to (.+), which .+ doesn't list; pass --model or --no-model\.?$/.exec(message);
  if (pin) return `The bot's agent doesn't list the saved model ${pin[1]}. Choose another model or use the default in Edit bot.`;
  if (/chosen agent home.*can't be a Bot's seat\./.test(message)) return chosenHomeError(message);
  return message.replace(COMMAND_HINT, "").trim() || message;
}

export function restartWarning(warnings) {
  if (!warnings.length) return null;
  const lines = warnings.map((warning) => {
    const resume = /^No (.+?) session id was known for [^,]+, so .* resumes the latest conversation in .*\.\s+No other bot's .*restart again with --fresh\./.exec(warning);
    if (resume) {
      const agent = resume[1];
      return `Herdr couldn't identify this bot's ${agent} conversation. ${agent} resumes the latest conversation in that folder. If it isn't this bot's, use New conversation.`;
    }
    if (/^--force: .* (?:ends|end) with (?:its parent|their parents) and .* run again\.$/.test(warning)) {
      return "Helpers of the bot's helpers stopped with their parents. Start them again if they're still needed.";
    }
    return warning;
  });
  return `Restarted. ${lines.join("\n")}`;
}
