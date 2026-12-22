// `sh` on every computer: on Windows, outside WSL, Git's own sh.exe with its quoting undone.
// Modified from herdr-powertools' spaces-sidebar/sh.js
// (https://github.com/stefanoginella/herdr-powertools, commit 9211d29), Copyright 2026
// Stefano Ginella, Apache-2.0. See NOTICE in this folder.

import { exec, settings, window } from "herdr";

const BOOT = 'PATH="/usr/bin:$PATH"; MSYS_NO_PATHCONV=1; MSYS2_ARG_CONV_EXCL="*"; '
  + 'export PATH MSYS_NO_PATHCONV MSYS2_ARG_CONV_EXCL; '
  + 'b=${1# }; shift; for a do shift; a=${a# }; set -- "$@" "${a//"$b"_/"$b"}"; done; exec sh "$@"';
const windowsArgs = (args) => [" \\", ...args.map((a) => ` ${String(a).replaceAll("\\", "\\_")}`)];

// Git's sh.exe on this computer, once found: then for the whole run of the mod.
let found = null;

async function works(path) {
  try {
    return (await exec(path, ["-c", "exit 0"], { timeout: 10000 })).code === 0;
  } catch {
    return false;
  }
}

async function search() {
  const places = [];
  try {
    // "C:/Program Files/Git/mingw64/libexec/git-core": Git's folder is three up.
    const r = await exec("git", ["--exec-path"], { timeout: 10000 });
    const at = r.code === 0 ? r.stdout.trim().replace(/\\/g, "/") : "";
    const root = at.replace(/\/[^/]+\/libexec\/git-core\/?$/i, "");
    if (root && root !== at) places.push(`${root}/usr/bin/sh.exe`, `${root}/bin/sh.exe`);
  } catch { /* no git on the PATH */ }
  places.push("C:/Program Files/Git/usr/bin/sh.exe", "C:/Program Files (x86)/Git/usr/bin/sh.exe");
  for (const p of places) if (await works(p)) return p;
  return null;
}

// Whether `exec` needs Git's shell for this call.
export const needsGit = (on) => !on && window()?.platform === "windows" && !settings()?.wsl;

export async function sh(args, options = {}) {
  if (!needsGit(options.on)) return exec("sh", args, options);
  // Each call awaits its own search until one finds the shell (Git may be installed later): a
  // search shared by every call, left waiting by a copy of the mod that closed, might never end.
  // Without a shell this rejects as `exec` does ("program not found"), so callers keep their
  // fallbacks.
  found ??= await search();
  if (!found) return exec("sh", args, options);
  return exec(found, ["-c", BOOT, "sh", ...windowsArgs(args)], options);
}
