// Installs the .deb electron-updater downloaded (update.js mode 'deb'), through one pkexec prompt
// and without holding the app. electron-updater 6.8.10's DebUpdater.doInstall is not used: it
// blocks the main process while the prompt is up, takes gksudo or kdesudo before pkexec, and when
// its first command fails, a cancelled prompt included, it asks for the password again to run
// apt-get.
import { spawn as nodeSpawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'

// The one command that runs as root: $1 is the package, $2 its sha512 in hex. The download sits in
// a folder the person's programs can write, so root takes its own copy and checks that copy
// against the release's sha512 before anything installs. Until then the copy is root's alone, and only
// a plain file is taken: a link there could lead root to a file only root may read, and a pipe or a
// device would never end. Then apt's own user may read it. apt-get settles the package's
// dependencies before it unpacks, so a package that cannot install leaves the old one whole; it
// never removes another package, and needrestart does not restart the machine's services for it.
// pkexec clears the environment, so TMPDIR is unset there and PATH is its own.
const ROOT_STEP = `set -eu
umask 022
work=$(mktemp -d "\${TMPDIR:-/var/tmp}/automagik-update.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
[ -f "$1" ] && [ ! -L "$1" ] || { echo 'the package is not a plain file' >&2; exit 65; }
dd if="$1" of="$work/automagik.deb" bs=1M iflag=nofollow,nonblock status=none || { echo 'the package could not be copied' >&2; exit 65; }
printf '%s  %s\\n' "$2" "$work/automagik.deb" | sha512sum -c - >/dev/null || { echo 'the package is not the one that was downloaded' >&2; exit 65; }
chmod 644 "$work/automagik.deb"
chmod 755 "$work"
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1
if command -v apt-get >/dev/null 2>&1; then
  apt-get -o DPkg::Lock::Timeout=60 install -y --no-remove "$work/automagik.deb"
else
  dpkg -i "$work/automagik.deb"
fi`

// pkexec's own answers; any other code is the root step's.
const WHY = { 65: 'the package changed after it was checked', 126: 'the password prompt was cancelled', 127: 'no password prompt could be shown' }

/**
 * Installs `file` (whose sha512, base64 as in the update feed, is `sha512`) with one password
 * prompt: `{ ok: true }`, or `{ ok: false, why }` with nothing closed and nothing asked again.
 * What the package manager says goes to the file `log`, not through a pipe: an app that quits
 * meanwhile must not break an install under way. A prompt still waiting then goes with the app
 * (pkexec asks the kernel to end it with its parent).
 */
export function installDeb({ file, sha512, log, spawn = nodeSpawn }) {
  return new Promise((resolve) => {
    const hex = Buffer.from(String(sha512 ?? ''), 'base64').toString('hex')
    if (!file || hex.length !== 128) return resolve({ ok: false, why: 'no checked package to install' })
    let out = 'ignore'
    try { if (log) out = openSync(log, 'a') } catch {}
    try {
      const child = spawn('/usr/bin/pkexec', ['--disable-internal-agent', '/bin/sh', '-c', ROOT_STEP, 'automagik-update', file, hex], { stdio: ['ignore', out, out], detached: true })
      child.once('error', error => resolve({ ok: false, why: error?.message ?? String(error) }))
      child.once('exit', (code, signal) => resolve(code === 0 ? { ok: true } : { ok: false, why: WHY[code] ?? `the install ended with ${code ?? signal}` }))
    } catch (error) {
      resolve({ ok: false, why: error?.message ?? String(error) })
    } finally {
      if (out !== 'ignore') closeSync(out)
    }
  })
}
