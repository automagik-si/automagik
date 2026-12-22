// The Herdr functions this pack uses that Herdr 0.1.13, its oldest supported version, does not have.
// Importing one of them by name stops the whole mod from loading there, so every ported file asks
// here instead: a missing one answers as if the feature were off. No other file of this folder may
// name them in an import (test/floor-imports.test.mjs). Apache-2.0.
import * as herdr from "herdr";
import * as base from "gpui-base";

/** The layout's options ({} where layouts have none). */
export const layoutOptions = () => herdr.layoutOptions?.() ?? {};

/** Whether `herdr-app check` is running this mod, with no person and no live core to serve. */
export const checking = () => herdr.checking?.() ?? false;

/** Herdr's file picker, or null: the caller then offers a typed path. */
export const filePicker = () => herdr.pickFiles ?? null;

/** A list's scroll position, or null: the list still scrolls, it only can't be moved from code. */
export const scrollHandle = () => base.ScrollHandle?.new() ?? null;

/** `el` following `scroll`, where there is one. */
export const tracked = (el, scroll) => (scroll ? el.track_scroll(scroll) : el);
