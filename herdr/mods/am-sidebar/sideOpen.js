// A menu's request to open a project in an app: the menu closes at once, so the sidebar that stays takes it.
// Modified from herdr-powertools' spaces-sidebar/open.js
// (https://github.com/stefanoginella/herdr-powertools, commit 9211d29), Copyright 2026
// Stefano Ginella, Apache-2.0. See NOTICE in this folder.

import { shared, setShared } from "herdr";

const KEY = "am.sidebar.open";
// A request older than this was left by a window that closed before taking it.
const FRESH = 10000;

export function request(r) {
  setShared(KEY, { ...r, at: Date.now() });
}

export const waiting = () => Boolean(shared(KEY));

// The waiting request, taken: nobody else gets it.
export function take() {
  const r = shared(KEY);
  if (!r) return null;
  setShared(KEY, null);
  return Date.now() - (r.at ?? 0) < FRESH ? r : null;
}
