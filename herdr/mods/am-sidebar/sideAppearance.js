// The Color & Icon dialog of one space or folder. Each choice applies at once.
// Modified from herdr-powertools' spaces-sidebar/appearance.js
// (https://github.com/stefanoginella/herdr-powertools, commit 9211d29), Copyright 2026
// Stefano Ginella, Apache-2.0. See NOTICE in this folder.

import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextareaState, Textarea, SliderState, Slider, SliderTrack, SliderIndicator, SliderThumb } from "gpui-base";
import { appHome, closeOverlay, exec, openOverlay, props, settings, shared, setShared, spaces, theme, window } from "herdr";
import { mkdir, unlink, readFile, writeFile } from "fs/promises";
import { filePicker } from "./sideHost.js";
import { pastedSvg } from "./sidePastedSvg.js";
import { sh } from "./sideSh.js";
import { folder as folderIn, folders } from "./sideModel.js";
import { load } from "./sideFolders.js";
import * as names from "./sideNames.js";
import { PALETTE, DEFAULT_COLOR, lettersOn, markFill } from "./sideColors.js";
import { spaceIconOverlay } from "./spaceIcon.js";
import { KEY as OLD_ICONS } from "./spaceIconModel.js";
import { ASSETS, EMOJI, ICON_GROUPS, SYMBOLS, isAsset, svgAsset, customMark, folderMark, spaceTile, letterMark } from "./sideMarks.js";

const COLORS = [...PALETTE, ...[
  "#f97316", "#ffbe38", "#a3e635", "#2dd4bf", "#38bdf8", "#818cf8",
  "#a855f7", "#e879f9", "#fb7185", "#ef4444", "#92400e", "#64748b",
  "#fed7aa", "#fef08a", "#a7f3d0", "#bae6fd", "#ddd6fe", "#fbcfe8",
  "#c2410c", "#b91c1c", "#7e22ce", "#047857", "#0369a1", "#4338ca",
  "#ffffff", "#cbd5e1", "#94a3b8", "#475569", "#334155", "#111827",
].map(hex => [hex, hex])];
const CHANNELS = ["#ef6464", "#4cc684", "#579dff"];

function hexCode(text) {
  const match = /^#?([a-f0-9]{6})$/i.exec(text.trim());
  return match ? "#" + match[1].toLowerCase() : null;
}

function update(key, id, value) {
  const next = { ...shared(key) };
  if (value) next[id] = value;
  else delete next[id];
  setShared(key, next);
}

const RECENT = "space.appearance.recent";
const LIMIT = 7;

export function quickChoices(field) {
  const values = shared(RECENT)?.[field] ?? [];
  const colors = field === "color";
  const valid = value => colors ? typeof value === "string" && (hexCode(value) === value || PALETTE.some(([k]) => k === value))
    : SYMBOLS.includes(value);
  const defaults = colors ? [...PALETTE.map(([key]) => key), "#f97316"]
    : ["folder", "layers", "terminal", "globe", "server", "gh", "docker"];
  return [...new Set([...values.filter(valid), ...defaults])].slice(0, LIMIT);
}

export function styleFor({ folder, id }) {
  return folder ? shared("space.folders.styles")?.[id] ?? {}
    : { color: shared("space.colors")?.[id], icon: shared("space.icons")?.[id] ?? shared(OLD_ICONS)?.[id] };
}

// The dialog for one space or folder. `target`: { id, folder, nested }.
export const appearanceOverlay = (target) => ({ mod: "am-sidebar", kind: "dialog", width: 400, height: 484, props: { side: "appearance", appearance: target } });

// Apply just the changed field so independent color and icon edits never overwrite each other.
export function applyStyle(target, patch) {
  const { folder, id } = target;
  if (folder ? !folderIn(load(), id) : !spaces().some(w => w.id === id)) return false;
  const before = styleFor(target);
  const { color, icon } = { ...before, ...patch };
  if (folder) update("space.folders.styles", id, color || icon ? { color, icon } : null);
  else {
    if ("color" in patch) update("space.colors", id, color);
    if ("icon" in patch) {
      update("space.icons", id, icon);
      // One icon per space: the older dialog's goes when this one is set or cleared.
      if (shared(OLD_ICONS)?.[id]) update(OLD_ICONS, id, null);
    }
  }
  const recent = { ...shared(RECENT) };
  for (const [field, value] of Object.entries(patch)) {
    if (!value || value === before[field] || (field === "icon" && !SYMBOLS.includes(value))) continue;
    recent[field] = [value, ...(recent[field] ?? []).filter(v => v !== value)].slice(0, LIMIT);
  }
  setShared(RECENT, recent);
  return true;
}

// Only remove generated copies that no current mark still uses. A tinted
// SVG and its full-color version refer to the same file.
export async function removeImport(icon) {
  const path = icon?.tint ?? icon;
  if (!isAsset(path)) return;
  const uses = value => (value?.tint ?? value) === path;
  if (Object.values(shared("space.icons") ?? {}).some(uses)) return;
  if (Object.values(shared("space.folders.styles") ?? {}).some(style => uses(style?.icon))) return;
  await unlink(appHome() + "/" + path).catch(() => {});
}

function automatic(id) {
  const colors = { ...shared("space.colors") };
  delete colors[id];
  const used = Object.values(colors);
  const count = token => used.filter(c => c === token).length;
  return PALETTE.reduce((best, [key]) => count(key) < count(best) ? key : best, DEFAULT_COLOR);
}

// The file picker can return files outside the home readable with fs/promises.
// Only the generated asset name goes into shared state.
class IconError extends Error {}

async function newAsset(ext) {
  await mkdir(appHome() + "/" + ASSETS, { recursive: true });
  return ASSETS + "/" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) + "." + ext;
}

// Both pickFiles() and appHome() return native Windows paths in WSL mode.
async function linuxPath(path) {
  const result = await exec("wslpath", ["-u", path]);
  const converted = result.stdout.trimEnd();
  if (result.code !== 0 || !converted.startsWith("/")) throw new IconError("Could not convert the image path for WSL.");
  return converted;
}

async function importIcon(path) {
  const ext = /\.(svg|png|jpe?g)$/i.exec(path)?.[1].toLowerCase();
  if (!ext) throw new IconError("Choose an SVG, PNG or JPEG file.");
  const asset = await newAsset(ext);
  const local = appHome() + "/" + asset;
  let dest = local;
  if (window()?.platform === "windows" && settings()?.wsl) {
    path = await linuxPath(path);
    dest = await linuxPath(dest);
  }
  const result = await sh(["-c", `
    [ -f "$1" ] && [ -s "$1" ] || exit 1
    [ "$(wc -c < "$1")" -le 2097152 ] || exit 2
    case "$3" in
      svg) ;;
      png) [ "$(od -An -tx1 -N8 "$1" | tr -d '[:space:]')" = 89504e470d0a1a0a ] || exit 1 ;;
      *) [ "$(od -An -tx1 -N3 "$1" | tr -d '[:space:]')" = ffd8ff ] || exit 1 ;;
    esac
    cp "$1" "$2"
  `, "icon", path, dest, ext]);
  if (result.code === 2) throw new IconError("Choose an image up to 2 MB.");
  if (result.code !== 0) throw Error("Could not import this image.");
  if (ext === "svg") {
    // Read the copy inside the app home, even when the source is outside it.
    try {
      const original = await readFile(local, "utf8");
      const code = pastedSvg(original, 2 * 1024 * 1024);
      if (!code) throw new IconError("Choose a complete, self-contained SVG.");
      if (code !== original) await writeFile(local, code);
    } catch (error) {
      await removeImport(asset);
      throw error;
    }
  }
  return asset;
}

export class Appearance {
  init() {
    const { appearance, overlay } = props();
    this.target = appearance;
    this.overlay = overlay;
    this.imports = new Set();
    this.request = 0;
    const style = styleFor(appearance);
    this.icon = style.icon;
    this.group = Object.keys(ICON_GROUPS).find(key => ICON_GROUPS[key].includes(this.icon)) ?? "Symbols";
    this.color = style.color;
    this.hex = InputState.new({ placeholder: "#RRGGBB" });
    // A single-line Input removes pasted line breaks, joining SVG attributes or coordinates.
    this.emoji = TextareaState.new({ placeholder: "Paste emoji or SVG", rows: 1 });
    this.sliders = CHANNELS.map(() => SliderState.new({ max: 255 }));
    this.showColor(this.color);
    if (EMOJI.test(this.icon)) this.emoji.set_value(this.icon);
    this.hex.on("change", (_, cx) => {
      const code = hexCode(this.hex.value());
      if (code && code !== hexCode(this.fill())) this.setColor(code, true);
      cx.notify();
    });
    this.emoji.on("focus", () => {
      const end = this.emoji.value().length;
      if (end) this.emoji.set_selected_range({ start: 0, end });
    });
    this.emoji.on("change", (_, cx) => this.inputIcon(this.emoji.value().trim(), cx));
    for (const slider of this.sliders) {
      slider.on("change", (_, cx) => {
        const code = "#" + this.sliders.map(s => Math.round(s.value()).toString(16).padStart(2, "0")).join("");
        if (code !== hexCode(this.fill()) || !hexCode(this.hex.value())) {
          this.dragging = true;
          this.color = code;
          this.hex.set_value(code);
        }
        cx.notify();
      });
      // Only the final color belongs in recent choices.
      slider.on("release", () => {
        if (this.dragging) this.setColor(this.color);
      });
    }
    const done = () => { if (!this.busy && !this.problem()) closeOverlay(this.overlay); };
    this.hex.on("submit", done);
    this.emoji.on("submit", done);
  }

  fill() {
    const t = theme();
    if (this.target.folder && !this.color) return t.dim.slice(0, 7);
    return markFill(t, this.color, !this.target.folder && lettersOn()).slice(0, 7);
  }

  setColor(token, typing = false) {
    this.dragging = false;
    this.showColor(token, typing);
    applyStyle(this.target, { color: token });
  }

  showColor(token, typing = false) {
    this.color = token;
    const hex = this.fill();
    if (!typing) this.hex.set_value(hex);
    this.sliders.forEach((s, i) => s.set_value(parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16)));
  }

  setIcon(icon, typing = false) {
    this.request++;
    const old = this.icon?.tint ?? this.icon;
    if (!applyStyle(this.target, { icon })) return;
    if (isAsset(old)) this.imports.add(old);
    this.icon = icon;
    this.error = null;
    if (!typing) this.emoji.set_value("");
  }

  inputIcon(text, cx) {
    if (text.startsWith("<")) this.paste(text, cx);
    else if (text && EMOJI.exec(text)?.[0] === text) this.setIcon(text, true);
    else if (!text && EMOJI.test(this.icon)) this.setIcon(null, true);
    else {
      this.request++;
      this.error = text ? "Paste one emoji or a complete SVG." : null;
    }
    cx.notify();
  }

  paste(text, cx) {
    const code = pastedSvg(text);
    if (!code) {
      this.request++;
      this.error = "Paste a complete, self-contained SVG.";
      return;
    }
    this.importImage(cx, async () => {
      const asset = await newAsset("svg");
      await writeFile(appHome() + "/" + asset, code);
      return asset;
    });
  }

  pick(cx) {
    const pickFiles = filePicker();
    // An older Herdr has no file picker: the older dialog takes a dropped file or a typed path.
    if (!pickFiles) return this.older();
    this.importImage(cx, async () => {
      const [file] = await pickFiles({ prompt: "Choose an icon", multiple: false }) ?? [];
      return file ? importIcon(file) : null;
    });
  }

  // The older icon dialog (spaceIcon.js): emoji by name, .ico files, a dropped or typed path. Spaces only.
  older() {
    closeOverlay(this.overlay);
    openOverlay(spaceIconOverlay(this.target.id));
  }

  importImage(cx, read) {
    const request = ++this.request;
    this.busy = request;
    this.error = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const asset = await read();
        if (asset) {
          this.imports.add(asset);
          if (request === this.request) this.setIcon(asset);
        }
      } catch (e) {
        if (request === this.request) this.error = e instanceof IconError ? e.message : "Could not import this image.";
      }
      if (request === this.busy) this.busy = null;
      cx.notify();
    });
  }

  async close() {
    this.request++;
    await Promise.all([...this.imports].map(removeImport));
  }

  problem() {
    if (!hexCode(this.hex.value())) return "Enter six hex digits, like #FF5733.";
    return this.error;
  }

  preview(t) {
    const { folder, id, nested } = this.target;
    const m = load();
    const label = folder ? (names.hidden() ? names.folderNames(folders(m)).get(id) : folderIn(m, id)?.name)
      : names.space(spaces().find(w => w.id === id)?.name ?? "");
    const fill = this.fill();
    const emoji = !folder && !nested && !lettersOn() && !this.icon && EMOJI.exec(label)?.[0];
    const mark = folder ? folderMark(t, this, 16, t.dim)
      : this.icon ? spaceTile(this.icon, fill)
      : emoji ? customMark(emoji, fill, 18)
      : nested ? customMark("git-branch", t.dim, 16)
      : lettersOn() ? div().size(18).child(letterMark(label, fill))
      : div().size(12).rounded(4).bg(fill);
    return h_flex().h(36).px(10).gap(9).items_center().rounded(7).bg(t.chrome)
      .child(mark).child(div().truncate().child(emoji ? label.slice(emoji.length).trimStart() : label ?? ""));
  }

  render() {
    const t = theme(), problem = this.problem();
    const path = svgAsset(this.icon);
    const button = (label, action, primary = false) => h_flex().id(label).px(10).h(30).rounded(7).items_center()
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .cursor_pointer().hover(s => s.opacity(0.82)).on_click((_, cx) => { action(cx); cx.notify(); }).child(label);
    const input = (state, width) => (state === this.emoji ? Textarea.new(state).py(6) : Input.new(state)).w(width).h(30).px(8).rounded(6).border_1().border_color(t.input).bg(t.background);
    const grid = (items, columns, draw) => v_flex().gap(4).children(
      Array.from({ length: Math.ceil(items.length / columns) }, (_, i) =>
        h_flex().justify_between().children(items.slice(i * columns, (i + 1) * columns).map(draw))));
    const tile = (key, selected, action) => h_flex().id(key).size(28).rounded(7).items_center().justify_center()
      .border_1().border_color(selected ? t.accent : "#00000000").cursor_pointer().hover(s => s.bg(t.hover))
      .on_click((_, cx) => { action(); cx.notify(); });
    return v_flex().size_full().p(18).gap(8).bg(t.popover).text_color(t.foreground).text_size(12)
      .child(h_flex().items_center().justify_between()
        .child(div().font_semibold().text_size(15).child("Color & Icon"))
        .child(div().text_color(t.dim).child("Esc")))
      .child(this.preview(t))
      .child(grid(COLORS, 12, ([token, name]) =>
        tile(token, token === this.color, () => this.setColor(token)).tooltip(name)
          .child(div().size(20).rounded(6).bg(markFill(t, token, !this.target.folder && lettersOn())))))
      .child(h_flex().gap(14).items_center()
        .child(v_flex().flex_1().children(this.sliders.map((state, i) =>
          Slider.new(state).child(SliderTrack.new(state).flex().items_center().h(20).w_full().child(
            SliderIndicator.new(state).relative().w_full().h(5).rounded(3).bg(t.input)
              .range_style(s => s.rounded(3).bg(CHANNELS[i]))
              .child(SliderThumb.new(state).size(12).rounded(6).bg(CHANNELS[i]).ml(-6).mt(-4)))))))
        .child(div().size(30).rounded(7).bg(this.fill()))
        .child(input(this.hex, 94)))
      .child(h_flex().gap(4).children(Object.keys(ICON_GROUPS).map(key =>
        h_flex().id("icons-" + key).h(24).flex_1().items_center().justify_center().rounded(6)
          .text_color(key === this.group ? t.foreground : t.muted)
          .when(key === this.group, el => el.bg(t.selected))
          .cursor_pointer().hover(s => s.bg(t.hover))
          .on_click((_, cx) => { this.group = key; cx.notify(); }).child(key))))
      .child(grid(ICON_GROUPS[this.group], 12, key => tile(key, key === this.icon, () => this.setIcon(key))
        .tooltip(key).child(customMark(key, key === this.icon ? this.fill() : t.muted, 16))))
      .child(h_flex().justify_between().child(button("Default icon", () => this.setIcon(null)))
        .child(input(this.emoji, 138))
        .when(Boolean(filePicker()) || !this.target.folder, el => el.child(button(this.busy ? "Choosing…" : "Choose file…", cx => this.pick(cx)))))
      .child(path && !problem
        ? div().id("tint-svg").text_color(t.accent).cursor_pointer()
          .on_click((_, cx) => { this.setIcon(this.icon.tint ? path : { tint: path }); cx.notify(); })
          .child(this.icon.tint ? "Use original SVG colors" : this.target.folder ? "Tint SVG with selected color" : "Match SVG to tile contrast")
        : div().text_color(problem ? t.ansi1 : t.dim).text_size(11)
          .child(problem || "Emoji and SVG, PNG or JPEG files keep their colors."))
      .child(div().flex_1())
      .child(h_flex().gap(8).items_center()
        .child(button("Reset to default", () => {
          this.setIcon(null);
          this.setColor(this.target.folder ? null : automatic(this.target.id));
        }))
        .when(!this.target.folder, el => el.child(button("Find emoji…", () => this.older())))
        .child(div().flex_1())
        .child(button("Done", () => { if (!this.busy) closeOverlay(this.overlay); }, true)
          .when(Boolean(this.busy), el => el.opacity(0.5))));
  }
}
