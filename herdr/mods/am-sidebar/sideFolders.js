// The folders' store: sideModel.js over Herdr's shared values. The sidebar, its menu and its naming
// dialog all change the folders the same way: load(), change the copy, save(). Apache-2.0.
import { shared, setShared, spaces } from "herdr";
import { KEY, PARENTS, changes, modelOf } from "./sideModel.js";

/** A folder menu's "New space here" ({ folder, at }), left for the sidebar that stays on screen. */
export const CREATE = "am.sidebar.create";

const idsNow = () => spaces().map((s) => s.id);

/** The folders now. `ids`: the open spaces' ids, when the caller has read them already. */
export const load = (ids = idsNow()) => modelOf(shared(KEY), shared(PARENTS), ids);

/** Writes what changed, and says whether anything did. */
export function save(m, ids = idsNow()) {
  const next = changes(m, shared(KEY), shared(PARENTS), ids);
  if (next.folders) setShared(KEY, next.folders);
  if (next.parents) setShared(PARENTS, next.parents);
  return Boolean(next.folders || next.parents);
}

/** One change: the copy, then the write. */
export function change(fn) {
  const m = load();
  fn(m);
  return save(m);
}
