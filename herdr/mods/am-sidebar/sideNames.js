// Hide names (shared `names.hidden`): what is drawn changes, never an id, an order or a comparison.
// Modified from herdr-powertools' spaces-sidebar/names.js
// (https://github.com/stefanoginella/herdr-powertools, commit 9211d29), Copyright 2026
// Stefano Ginella, Apache-2.0. See NOTICE in this folder.

import { shared } from "herdr";
import * as alias from "./sideAlias.js";

export const hidden = () => shared("names.hidden") === true;

// Every folder's made-up name, by id, none the same as another's: given in the order of their ids,
// so the same folders get the same names in the sidebar and in the menus.
export function folderNames(folders) {
  const out = new Map(), taken = new Set();
  for (const f of [...folders].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const n = alias.folder(f.name, taken);
    taken.add(n);
    out.set(f.id, n);
  }
  return out;
}

// The rest, each the real name when names are shown.
export const space = (name) => (hidden() ? alias.project(name) : name);
export const machine = (name) => (name && hidden() ? alias.machine(name) : name);
export const repo = (name) => (hidden() ? alias.project(name) : name);
export const branch = (name) => (hidden() ? alias.branch(name) : name);
