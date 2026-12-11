// A preload for fake hc. Check the CLI's actual deadline against a virtual reply time,
// then let the fake carry out the call before delivering the reply or timeout.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

export function runClock(file, elapsed, { args = ["run"], word, timeout = false, beforeRun = false, advance = false, after } = {}) {
  return {
    NODE_OPTIONS: `--import=${import.meta.url}`,
    HC_TEST_CLOCK: JSON.stringify({ file, elapsed, args, word, timeout, advance, after }),
    HC_TEST_CLOCK_SKIP_RUN: beforeRun ? "1" : "",
  };
}

if (process.env.HC_TEST_CLOCK) {
  const clock = JSON.parse(process.env.HC_TEST_CLOCK);
  const execFile = childProcess.execFile;
  const now = Date.now.bind(Date);
  let advanced = false;
  childProcess.execFile = function (command, args, options, callback) {
    if (basename(command) !== "hc") return execFile.apply(this, arguments);
    if (advanced) {
      options = { ...options, env: { ...(options.env ?? process.env), HC_TEST_CLOCK_OFFSET: String(clock.elapsed) } };
    }
    if (!clock.args.every((word, i) => args[i] === word)
        || (clock.word && !args.some((arg) => arg.includes(clock.word)))
        || (clock.after && !existsSync(clock.after))) {
      return execFile.call(this, command, args, options, callback);
    }
    if (!clock.advance && !(options.timeout > 0 && (clock.elapsed >= options.timeout) === clock.timeout)) {
      throw new Error(`hc ${args[0]} deadline ${options.timeout} disagrees with the reply at ${clock.elapsed} ms`);
    }
    // A clocked timeout is the clock's to deliver: the real bound is lifted, so a slow or
    // paused fake finishes its call first (the real kill left #1635's loser with no pane to find).
    const real = clock.timeout ? { ...options, timeout: 0 } : options;
    return execFile.call(this, command, args, real, (error, stdout, stderr) => {
      if (error) return callback(error, stdout, stderr);
      writeFileSync(clock.file, String(options.timeout));
      if (clock.advance && !advanced) {
        advanced = true;
        Date.now = () => now() + clock.elapsed;
      }
      if (clock.timeout) return callback(Object.assign(new Error("hc timed out"), { killed: true }), "", "");
      return callback(null, stdout, stderr);
    });
  };
  syncBuiltinESMExports();
}
