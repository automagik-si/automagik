// gpui-stub.mjs as a newer Herdr (0.1.21) is: with a ScrollHandle, refused while a mod is drawing.
export * from "./gpui-stub.mjs";
let drawing = false;
export const made = [];
export const ScrollHandle = { new: () => {
  if (drawing) throw new Error("ScrollHandle.new() cannot run during render; create state in init() or in an event handler and keep it on the view");
  made.push({ scroll_to_item() {} });
  return made.at(-1);
} };
export function drawn(render) { drawing = true; try { return render(); } finally { drawing = false; } }
