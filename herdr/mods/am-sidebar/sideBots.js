// The bots of one project as the sidebar draws them, beside plain agents: pure (rows.js only), so
// `node --test` runs it. rows.js decides which bots are live and where they belong; this decides
// what is on screen: every running bot as a row, in category order, with a heading only where two
// or more categories have one running, and every other bot behind one folded "N stopped bots" row.
// Apache-2.0.
import { botFold, categoryFold, projectId, rankedTree } from "./rows.js";

/** The fold id of a project's stopped bots. Folded until the person opens it. */
export const stoppedFold = (tree) => `s:${projectId(tree)}`;

/** The folded row's words: "3 stopped bots", "1 stopped bot · 2 planned", "2 planned bots". */
export function stoppedText(stopped, planned) {
  const bots = (n) => (n === 1 ? "bot" : "bots");
  if (!stopped) return `${planned} planned ${bots(planned)}`;
  return `${stopped} stopped ${bots(stopped)}${planned ? ` · ${planned} planned` : ""}`;
}

/** The tree lines before each of `depths` (depth first): "├" or "└" last, "│" or "" above it. */
export function linesOf(depths) {
  const lastAt = (i, level) => {
    for (let j = i + 1; j < depths.length; j += 1) {
      if (depths[j] === level) return false;
      if (depths[j] < level) return true;
    }
    return true;
  };
  const above = [];
  return depths.map((depth, i) => {
    const last = lastAt(i, depth);
    above.length = depth;
    const lines = [...above, last ? "└" : "├"];
    above[depth] = last ? "" : "│";
    return lines;
  });
}

/**
 * One project tree's rows. `open`: Map<fold id, boolean> of the person's folds; `holds(node)`: whether
 * a bot that isn't counted live still holds a live terminal (its agent not seen in front yet): it is
 * drawn with the running ones, so its pane stays reachable.
 *
 * Each row: { kind: "bot", id, node, main, planned, stopped, depth } | { kind: "category", id, title,
 * sub, open } | { kind: "stopped", id, text, open } | { kind: "notice", id, text }. `depth` counts the
 * running leads above a bot; a member of a stopped lead stands where the lead would.
 */
export function botRows(tree, { open = new Map(), holds = () => false } = {}) {
  if (!tree) return [];
  const ranked = rankedTree(tree);
  const isOpen = (id, dflt) => (open.has(id) ? open.get(id) : dflt);
  const stopped = [];
  const walk = (node, depth, main = false) => {
    const planned = Boolean(node.planned);
    const runs = !planned && (Boolean(node.live) || Boolean(holds(node)));
    const row = { kind: "bot", id: botFold(node.bot.id), node, main, planned, stopped: !runs, depth: runs ? depth : 0 };
    if (!runs) stopped.push(row);
    return [...(runs ? [row] : []), ...(node.members ?? []).flatMap((m) => walk(m, runs ? depth + 1 : depth))];
  };
  const rows = [];
  if (!ranked.main && ranked.warnings.length) rows.push({ kind: "notice", id: `n:${projectId(tree)}`, text: ranked.warnings[0] });
  if (ranked.main) rows.push(...walk(ranked.main, 0, true));
  const groups = ranked.categories.map((c) => ({ c, bots: c.bots.flatMap((n) => walk(n, 0)) })).filter((g) => g.bots.length);
  for (const { c, bots } of groups) {
    const id = categoryFold(tree, c.id), shown = groups.length < 2 || isOpen(id, true);
    if (groups.length > 1) rows.push({ kind: "category", id, title: c.title, sub: c.sub ?? null, open: shown });
    if (shown) rows.push(...bots);
  }
  for (const n of ranked.uncategorised) rows.push(...walk(n, 0));
  if (stopped.length) {
    const id = stoppedFold(tree), shown = isOpen(id, false);
    const planned = stopped.filter((r) => r.planned).length;
    rows.push({ kind: "stopped", id, text: stoppedText(stopped.length - planned, planned), open: shown });
    if (shown) rows.push(...stopped);
  }
  return rows;
}
