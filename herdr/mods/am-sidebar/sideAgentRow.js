// The rows under a space: an agent (a bot is one too, with its small mark) and an agent's helpers.
// A row draws what sideView.js worked out; its right-click is always this pack's menu (rowMenuView.js).
//
// Modified from herdr-powertools' spaces-sidebar/agent-row.js, itself after Herdr's sheet-side
// (https://github.com/stefanoginella/herdr-powertools, commit 9211d29), Copyright 2026
// Stefano Ginella, Apache-2.0. See NOTICE in this folder.

import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { run, shared, setShared } from "herdr";
import { duration } from "./sideAgents.js";
import { toggle as toggleUnread } from "./sideUnread.js";

// Agent address -> helpers folded (true) or shown (false), as the person last chose; the same key as
// herdr-powertools' sidebar. Read again at each click: another window may have changed it.
export const HELPERS = "agents.helpersFolded";
export function helperChoices() {
  const value = shared(HELPERS);
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

const toggleHelpers = (address, folded) => (_e, cx) => {
  cx?.stop_propagation();
  setShared(HELPERS, { ...helperChoices(), [address]: !folded });
  cx?.notify();
};

export const chevron = (folded) => svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none();

// The fold chevron; folded, the count too, colored by the most urgent helper. Forced open by one that
// needs you, it is only a sign.
function fold(t, address, { folded, forced, count, top }) {
  return h_flex().id(`fold-${address}`).gap(2).flex_none().items_center().text_size(11.5)
    .text_color(folded ? (t[top] ?? t.dim) : t.dim)
    .when(!forced, (el) => el.h(18).px(3).rounded(4).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(folded ? "Show helpers" : "Hide helpers").on_click(toggleHelpers(address, folded)))
    .child(chevron(folded))
    .when(folded, (el) => el.child(String(count)));
}

const action = (t, id, tip, icon, act) => div().id(id).flex_none().p(2).rounded(4).text_color(t.dim).cursor_pointer()
  .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
  .on_click((_e, cx) => { cx?.stop_propagation(); act(); cx?.notify(); })
  .child(svg(icon).size(13));

/** The mark of an idle agent, which marks it unread, or of a marked one, which marks it read. */
export function unreadMark(t, address, status, unread, dot) {
  return h_flex().id(`mark-${address}`).size(20).mx(-3).flex_none().items_center().justify_center().rounded(10).cursor_pointer()
    .hover((s) => s.bg(t.hover)).tooltip(unread ? "Mark as read" : "Mark as unread")
    .on_click((_e, cx) => { cx?.stop_propagation(); toggleUnread(address, status); cx?.notify(); })
    .child(dot);
}

/**
 * An agent's row. `o`:
 *   id, address         the element's id; the terminal its helpers and actions belong to (null: none)
 *   pic, bot            its program's icon; a bot's own small mark
 *   name, color, bold   what it says
 *   tags                small elements after the name (a warning, a duplicate, a wrong parent)
 *   machine, tip        the machine it is on, and the tooltip
 *   since, now          when it last changed (ms; 0: unknown)
 *   focused, dim        drawn selected; drawn faint
 *   hovered, setHovered whether the pointer is on it, and how the caller keeps that
 *   pinned, pane        for pin (undefined: not offered) and close (null: not offered)
 *   helpers             sideAgents.js helpersFold()
 *   mark                its status, at the end
 *   onClick, onMenu     click, and right-click
 *   pl                  its left padding
 */
export function agentRow(t, o) {
  const { id, address, pic, bot = null, name, color, bold = false, tags = [], machine = null, tip = "", since = 0, now = 0,
    focused = false, dim = false, hovered = false, setHovered, pinned, pane = null, helpers = null, mark, onClick, onMenu, pl } = o;
  const canFold = Boolean(address) && helpers?.count > 0;
  return h_flex().id(id).h(30).pl(pl).pr(8).gap(7).rounded(7).flex_none().items_center()
    .when(dim, (el) => el.opacity(0.55))
    .when(focused, (el) => el.bg(t.selected))
    .when(!focused, (el) => el.hover((s) => s.bg(t.hover)))
    .cursor_pointer().tooltip(tip)
    .on_hover((on, cx) => { setHovered(on ? id : null, id); cx.notify(); })
    .on_click((_e, cx) => onClick(cx))
    .on_mouse_down("right", () => onMenu())
    // The icon folds the helpers too, unless one needs you.
    .when(Boolean(pic), (el) => el.child(div().id(`agent-fold-${address ?? id}`).flex_none()
      .when(canFold && !helpers.forced, (el) => el.on_click(toggleHelpers(address, helpers.folded))).child(pic)))
    .when(Boolean(bot), (el) => el.child(bot))
    .child(h_flex().flex_1().min_w(0).items_center().gap(5)
      .child(div().min_w(0).truncate().text_color(color).when(bold, (el) => el.font_semibold()).child(name))
      .children(tags))
    .when(Boolean(machine), (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child(machine)))
    .when(canFold, (el) => el.child(fold(t, address, helpers)))
    .when(hovered && pinned !== undefined, (el) => el.child(action(t, `pin-${address}`, pinned ? "Unpin" : "Pin to the top",
      `mods/workspace-chrome/${pinned ? "pin-off" : "pin"}.svg`,
      // The row moves away from under the pointer, and no hover-out comes.
      () => { run("terminal.pin", { terminal: address, pinned: !pinned }); setHovered(null, id); })))
    .when(hovered && Boolean(pane) && !pinned, (el) => el.child(action(t, `close-${address}`, "Close", "mods/workspace-chrome/x.svg",
      () => { run("pane.close", { pane }); setHovered(null, id); })))
    .when(!hovered && since > 0, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(duration(now - Math.min(since, now)))))
    .child(mark);
}

/**
 * A helper's row, under its agent. `o`: { id, lines (the tree lines before it), pic, name, more (small,
 * after the name), machine, focused, bold, mark, onClick, onMenu, pl }.
 */
export function helperRow(t, o) {
  const { id, lines, pic, name, more = "", machine = null, focused = false, bold = false, mark, onClick, onMenu, pl } = o;
  return h_flex().id(id).pl(pl).pr(8).rounded(7).h(26).flex_none().items_center().text_size(12.5)
    .when(focused, (el) => el.bg(t.selected))
    .hover((s) => s.bg(t.hover)).cursor_pointer()
    .on_click((_e, cx) => onClick(cx))
    .on_mouse_down("right", () => onMenu())
    .children(lines.map((l) => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
      .when(Boolean(l), (el) => el.border_l(1.5).border_color(t.input))
      .when(l === "└" || l === "├", (el) => el.border_b(1.5).rounded_bl(6))))
    .when(Boolean(pic), (el) => el.child(div().mr(8).flex_none().child(pic)))
    .child(div().flex_1().min_w(0).truncate().text_color(focused || bold ? t.foreground : t.muted)
      .when(bold, (el) => el.font_semibold()).child(name))
    .when(Boolean(more), (el) => el.child(div().flex_none().max_w(110).truncate().mr(6).text_size(10).text_color(t.dim).child(more)))
    .when(Boolean(machine), (el) => el.child(div().flex_none().mr(6).text_size(10).text_color(t.dim).child(machine)))
    .child(mark);
}
