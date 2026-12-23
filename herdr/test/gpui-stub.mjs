// A stand-in for gpui-kit and gpui-base, enough to run create.js's form under `node --test`:
// every element is a node that records its id, text children, click handler, tooltip and
// opacity; any style method returns the element itself. `when` and `map` run their callback
// as gpui does. Not Herdr: the form's look is checked live.
export const nodes = new Map(); // id -> node, of the tree index() last walked

/** What a real Herdr refuses, off by default: `buttons`, the mouse buttons it knows (0.1.13: no back or forward). */
export const refuses = { buttons: null };

function element(kind, arg) {
  const node = { kind, arg, kids: [], props: {}, calls: [] }; // calls: every other builder call
  const api = {
    child: (c) => { node.kids.push(c); return proxy; },
    children: (cs) => { node.kids.push(...cs); return proxy; },
    content: (c) => { node.kids.push(c); return proxy; },
    trigger: (c) => { node.kids.push(c); return proxy; },
    when: (cond, fn) => (cond ? fn(proxy) : proxy),
    map: (fn) => fn(proxy),
    id: (x) => { node.id = x; return proxy; },
    on_click: (h) => { node.click = h; return proxy; },
    tooltip: (x) => { node.props.tooltip = x; return proxy; },
    on_mouse_down: (b, h) => {
      if (refuses.buttons && !refuses.buttons.includes(b)) throw new Error(`\`${b}\` is not a mouse button`);
      node.calls.push(["on_mouse_down", b, h]); return proxy;
    },
    opacity: (x) => { node.props.opacity = x; return proxy; },
    text_color: (x) => { node.props.color = x; return proxy; },
  };
  const proxy = new Proxy(node, {
    get(_t, prop) {
      if (prop === "__node") return node;
      if (prop === "then" || typeof prop === "symbol") return undefined;
      return api[prop] ?? ((...args) => { node.calls.push([prop, ...args]); return proxy; });
    },
  });
  if (kind === "button" || kind === "popover") api.id(arg);
  return proxy;
}

/** Fills `nodes` with every element under `root` that has an id (only what is drawn). */
export function index(root) {
  nodes.clear();
  const walk = (x) => {
    const node = x?.__node;
    if (!node) return;
    if (node.id !== undefined) nodes.set(node.id, node);
    node.kids.forEach(walk);
  };
  walk(root);
  return root;
}

/** Every element under `root` (depth first). */
export function all(root) {
  const out = [];
  const walk = (x) => { const node = x?.__node; if (!node) return; out.push(node); node.kids.forEach(walk); };
  walk(root);
  return out;
}

/** Every text inside an element, in order. */
export function textOf(x) {
  if (x === null || x === undefined || typeof x === "boolean") return "";
  if (typeof x === "string" || typeof x === "number") return String(x);
  const node = x.__node ?? x;
  return (node.kids ?? []).map(textOf).filter(Boolean).join(" ");
}

export const div = () => element("div");
export const svg = (path) => element("svg", path);
export const image = (path) => element("image", path);
export const h_flex = () => element("h_flex");
export const v_flex = () => element("v_flex");
export class View {}
export const Button = { new: (id) => element("button", id) };
// A rendered Markdown body: its text is a child, so textOf/index find it like any other element.
export class TextView { static markdown(_id, text) { return element("markdown").child(String(text)); } }
export const Popover = { new: (id) => element("popover", id) };
// A placed bar: its arg is the scroll area it pairs with by name, not an id of its own, so
// index() keeps the area under that name.
export const Scrollbar = { new: (id) => element("scrollbar", id), horizontal: (id) => element("scrollbar-x", id), vertical: (id) => element("scrollbar-y", id) };
export const Input = { new: (state) => element("input", state) };
export const Textarea = { new: (state) => element("textarea", state) };

function textState({ value = "" } = {}) {
  let v = value;
  const on = {};
  return {
    value: () => v,
    set_value: (x) => { v = String(x); },
    on: (event, h) => { on[event] = h; return true; },
    type: (x, cx) => { v = x; on.change?.(null, cx); }, // a test typing into the field
    set_auto_grow() {}, set_rows() {}, set_selected_range() {}, focus() {}, release: () => true,
  };
}
export const InputState = { new: textState };
export const TextareaState = { new: textState };
// The Color & Icon dialog's sliders. No ScrollHandle: Herdr 0.1.13 has none either (gpui-stub-new.mjs has one).
export const SliderState = { new: () => { let v = 0; return { value: () => v, set_value: (x) => { v = x; }, on: () => true }; } };
export const Slider = { new: (state) => element("slider", state) };
export const SliderTrack = { new: (state) => element("slider-track", state) };
export const SliderIndicator = { new: (state) => element("slider-indicator", state) };
export const SliderThumb = { new: (state) => element("slider-thumb", state) };
