// Used by serial tests with fixture environments. Restore process-wide state after every call.
export async function inProcessCommand(run, { cwd = process.cwd(), env = process.env } = {}) {
  const originalCwd = process.cwd();
  const originalEnv = { ...process.env };
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  let stdout = "", stderr = "";
  try {
    if (env !== process.env) {
      for (const key of Object.keys(process.env)) delete process.env[key];
      for (const [key, value] of Object.entries(env)) {
        if (value !== undefined) process.env[key] = value;
      }
    }
    process.chdir(cwd);
    // The isolated Node test runner also writes binary test events here.
    function capture(write, append) {
      return function (chunk, ...args) {
        if (typeof chunk !== "string") return write.call(this, chunk, ...args);
        append(chunk);
        const callback = args.find((arg) => typeof arg === "function");
        if (callback) process.nextTick(callback);
        return true;
      };
    }
    process.stdout.write = capture(stdoutWrite, (chunk) => { stdout += chunk; });
    process.stderr.write = capture(stderrWrite, (chunk) => { stderr += chunk; });
    return { code: await run(), stdout, stderr };
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
    process.chdir(originalCwd);
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, originalEnv);
  }
}
