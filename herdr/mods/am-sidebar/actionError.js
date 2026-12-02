// Strip program prefixes and stack frames while keeping the diagnostic and its recovery hints.
// Pure, shared by the CLI and sidebar. Apache-2.0.
export function actionError(error, action = "Start") {
  const text = String(error?.message ?? error ?? "").replace(/\x1b\[[0-9;]*m/g, "");
  if (/^Herdr ended am /.test(text)) {
    return `Herdr stopped the ${action.toLowerCase()} command before it finished. Check the panes before retrying from a terminal.`;
  }
  if (/^This Herdr ends the sidebar's programs at 30 s/.test(text)) {
    return /a restart on this computer /.test(text)
      ? "This Herdr cannot wait long enough for a restart with its helpers. Restart it from a terminal."
      : "This Herdr cannot wait long enough for a linked-machine restart. Restart it from a terminal.";
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !/^(?:at\s|\^|Node\.js\b)/.test(line));
  const cli = lines.findLastIndex((line) => /^am: /.test(line));
  const at = cli >= 0 ? cli : lines.findIndex((line) => /^(?:\w*Error): /.test(line));
  const reason = lines.slice(Math.max(0, at)).join("\n")
    .replace(/^(?:am: )?(?:\w*Error: )?/, "").trim();
  if (!reason) return `${action} failed.`;
  return /[.!?]$/.test(reason) ? reason : `${reason}.`;
}
