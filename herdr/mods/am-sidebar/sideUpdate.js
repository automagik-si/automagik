// Automagik's own version, as the small step the sidebar's root menu, the footer's dot and the
// palette open: what is installed, a look or an install, and the "Update automatically" switch.
// Only the sidebar's updater checks and installs (updater.js); this shows its shared answer
// (STATE_KEY) and asks through REQUEST_KEY. An update is called done only when that state says
// so. Apache-2.0.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, closeOverlay, readTextFile, setShared, shared, theme } from "herdr";
import * as names from "./sideNames.js";
import { APPLY_STALE_MS, CHECK_STALE_MS, REQUEST_KEY, STATE_KEY } from "./updateCheck.js";

/** The overlay: this mod again, as the update step. am-footer names the same one. */
export const updateOverlay = () => ({ mod: "am-sidebar", kind: "popup", width: 280, height: 220, props: { side: "update" } });

/** A request the sidebar has not taken after this long is said to be unanswered. */
export const ANSWER_MS = 10_000;

const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const str = (v) => (typeof v === "string" && v !== "" ? v : null);

/**
 * What the step says and offers, from the updater's state, the request this step left and the
 * installed VERSION. Pure. { title, detail, action: { what, label, to } | null, auto: { on } | null }
 */
export function updateView({ state = null, request = null, version = null, now = 0 } = {}) {
  const s = obj(state), r = obj(request), busy = obj(s.busy), held = obj(s.auto);
  const current = str(version) ?? str(s.current);
  const name = current ? `Automagik ${current}` : "Automagik";
  const open = typeof r.at === "number" && s.request !== r.id && !(typeof s.at === "number" && s.at >= r.at);
  const waiting = open && now - r.at < ANSWER_MS;
  const live = typeof busy.since === "number" && now - busy.since < (busy.what === "apply" ? APPLY_STALE_MS : CHECK_STALE_MS);
  // The switch: null where updates are not this pack's to install (a checkout), as the last check said.
  const asked = waiting && r.what === "auto" && typeof r.on === "boolean";
  const auto = held.managed === true ? { on: asked ? r.on : held.on !== false } : null;
  const say = (title, detail = "", action = null) => ({ title, detail, action, auto });
  const check = (label = "Check now") => ({ what: "check", label });
  if ((live && busy.what === "apply") || (waiting && r.what === "apply")) {
    return say("Updating Automagik…", str(busy.to) ? `${current ?? "?"} → ${busy.to}. The replaced version is kept.` : "The replaced version is kept.");
  }
  if ((live && busy.what === "check") || (waiting && r.what === "check")) return say(name, "Looking for a newer version…");
  if (open && r.what !== "auto" && now - r.at < 120_000) {
    return say(name, "The Automagik sidebar did not answer. Is it in this layout?", check("Try again"));
  }
  if (s.kind === "off") return { ...say(name, "Update checks are off on this computer."), auto: null };
  const latest = s.kind === "update" ? str(obj(s.update).version) ?? str(s.latest) : null;
  if (latest && latest !== current) {
    const again = obj(s.notLoaded).version === latest ? `${latest} did not load last time. ` : "";
    return s.applyError
      ? say("Automagik update failed", `${again}${latest} was not installed: ${s.applyError}`, { what: "apply", label: "Try again", to: latest })
      : say(`Automagik ${latest} is ready`, `${again}You have ${current ?? "an unknown version"}. It is kept, so you can go back.`,
        { what: "apply", label: `Update to ${latest}`, to: latest });
  }
  if (s.kind === "retry") return say("Automagik update failed", `Could not check for updates: ${str(s.why) ?? "no answer"}`, check("Try again"));
  // A new version that did not load: still installed when the one before could not go back, else gone again.
  if (s.kind === "restore-failed") {
    const why = str(s.restoreError)?.replace(/^could not restore:\s*/, "");
    return say("Automagik update failed", `${str(s.current) ?? current ?? "The new version"} did not load, and the version before it could not be put back${why ? `: ${why}` : "."}`, check());
  }
  if (s.kind === "restored") {
    return say(name, `${str(obj(s.restore).failedVersion) ?? "The update"} did not load, so ${current ?? "the version before it"} was put back.`, check());
  }
  if (s.kind === "installed" && str(s.from)) return say(name, `Updated from ${s.from}.`, check());
  if (s.kind === "current" || s.kind === "update" || s.kind === "installed") return say(name, "Up to date.", check());
  return say(name, "Not checked yet.", check());
}

/**
 * Lines for under the switch (`on`: as it is drawn): the version it passes over, why an offered one
 * waits, and that the setting was not saved. The words am-status says in its tooltip (label.js). Pure.
 */
export function autoNotes(state, on) {
  const s = obj(state), skip = on ? str(obj(s.auto).skip) : null, held = on && s.kind === "update" ? str(s.autoHeld) : null;
  return [
    skip ? `${skip} was rolled back here: it waits for a newer release.` : null,
    held && !(skip && held.includes("was rolled back")) ? `Not installed yet: ${held}.` : null,
    str(s.autoError) ? `The setting was not saved: ${s.autoError}.` : null,
  ].filter(Boolean);
}

/** The updater's state for drawing while names are hidden: its reasons can name a layout or a folder. Pure. */
export function withoutReasons(state) {
  if (!state || typeof state !== "object") return state;
  const out = { ...state };
  for (const key of ["applyError", "why", "restoreError", "autoHeld", "autoError"]) if (str(out[key])) out[key] = "show names to read why";
  return out;
}

// What moves when a check or an install begins or ends: VERSION may be another one then.
const movedKey = () => { const s = obj(shared(STATE_KEY)); return JSON.stringify([s.at ?? null, obj(s.busy).id ?? null]); };

export class UpdateStep {
  constructor(p, cx) {
    this.p = p ?? {};
    this.version = null;
    this.seen = movedKey(); // the state the last VERSION read went with
    this.readVersion(cx);
    // The state changes redraw this; the timer ends "did not answer" on time, and reads VERSION again
    // after an install: Herdr may not reload this while it is open.
    cx.timer.every(1000, (cx) => {
      const key = movedKey();
      if (key !== this.seen) { this.seen = key; this.readVersion(cx); }
      cx.notify();
    });
    this.handle = cx.focus_handle?.() ?? null;
    this.handle?.focus();
  }

  readVersion(cx) {
    cx.spawn(async (cx) => {
      this.version = str((await readTextFile(`${appHome()}/mods/am-sidebar/VERSION`).catch(() => null))?.trim());
      cx.notify();
    });
  }

  ask(what, extra = {}) {
    const at = Date.now();
    setShared(REQUEST_KEY, { id: `${what}-${at}-${Math.random().toString(36).slice(2, 8)}`, what, at, ...extra });
  }

  render() {
    const t = theme();
    const state = names.hidden() ? withoutReasons(shared(STATE_KEY)) : shared(STATE_KEY);
    const v = updateView({ state, request: shared(REQUEST_KEY), version: this.version, now: Date.now() });
    const notes = v.auto ? autoNotes(state, v.auto.on) : [];
    // A long reason scrolls. The scroll area is a flex item, never size_full: in a popup, which is as
    // tall as its content, that one measures 0 (create.js render, #397).
    const root = v_flex().id("side-update").size_full().min_h(0).bg(t.popover).text_color(t.foreground).text_size(12.5);
    return (this.handle ? root.track_focus(this.handle) : root)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(this.p.overlay); cx.stop_propagation(); } })
      .child(div().id("side-update-body").flex_1().min_h(0).overflow_y_scroll().child(v_flex().p(14).gap(8)
        .child(div().id("side-update-title").text_size(14).font_semibold().child(v.title))
        .child(div().id("side-update-detail").min_w(0).whitespace_normal().text_color(t.muted).child(v.detail))
        .when(Boolean(v.action), (el) => el.child(h_flex().child(h_flex().id("side-update-action").h(30).px(12).items_center().rounded(7)
          .bg(t.solid).text_color(t.solid_foreground).cursor_pointer().hover((s) => s.opacity(0.88))
          .on_click((_e, cx) => { this.ask(v.action.what, v.action.to ? { to: v.action.to } : {}); cx?.notify(); }).child(v.action?.label ?? ""))))
        .child(div().flex_1())
        .when(Boolean(v.auto), (el) => el.child(h_flex().id("side-update-auto").items_center().gap(8).py(4).rounded(6).cursor_pointer()
          .tooltip(v.auto?.on ? "New versions install on their own. Click to turn off." : "New versions are only announced. Click to turn on.")
          .on_click((_e, cx) => { this.ask("auto", { on: !v.auto.on }); cx?.notify(); })
          .child(div().flex_1().child("Update automatically"))
          .child(h_flex().w(30).h(17).p(2).rounded(9).bg(v.auto?.on ? t.accent : t.input).when(Boolean(v.auto?.on), (s) => s.justify_end())
            .child(div().size(13).rounded(7).bg(t.background)))))
        .children(notes.map((note, i) => div().id(`side-update-note-${i}`).min_w(0).whitespace_normal().text_size(11.5).text_color(t.dim).child(note)))));
  }
}
