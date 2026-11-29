// Loaded only by the fake core's login environment. Keep ps off the host's process table.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

function processRows() {
  const token = JSON.parse(process.argv[1])[3];
  const processes = process.env.HC_FAKE_REPORT_PROCESSES.replaceAll("<token>", token)
    .replaceAll("<helper>", String(process.pid)).split("\n");
  processes.push("7000 1 Ss core");
  if (!process.env.HC_FAKE_REPORT_PROCESSES.includes("<helper>")) {
    processes.push(`${process.pid} 7000 S report-helper`);
  }
  return processes;
}

const birth = (pid) => pid === "7003" ? process.env.HC_FAKE_REPORT_BIRTH ?? "100" : "100";
const execFile = childProcess.execFile;
childProcess.execFile = function (program, args, opts, callback) {
  if (program !== "/bin/ps") return execFile(program, args, opts, callback);
  assert.deepEqual(args, ["-axww", "-o", "pid=", "-o", "ppid=", "-o", "stat=",
    "-o", "lstart=", "-o", "command="]);
  const rows = processRows().map((row) => row.replace(
    /^(\d+ \d+ \S+) /, (prefix, fields) => {
      const second = birth(fields.split(" ")[0]) === "100" ? "00" : "01";
      return `${fields} Thu Jan  1 00:00:${second} 1970 `;
    }));
  queueMicrotask(() => callback(null, rows.join("\n"), ""));
};
const readFile = fs.readFileSync;
fs.readFileSync = function (path, ...args) {
  const pid = typeof path === "string" && /^\/proc\/(\d+)\/stat$/.exec(path)?.[1];
  if (!pid) return readFile(path, ...args);
  const row = processRows().find((line) => line.startsWith(pid + " "));
  if (!row) return readFile(path, ...args);
  const [, parent, state] = row.split(" ");
  return `${pid} (fixture) ${state[0]} ${parent} ${"0 ".repeat(17)}${birth(pid)} 0\n`;
};
const spawn = childProcess.spawn;
childProcess.spawn = function (program, args, options) {
  const child = spawn(program, args, options);
  if (options?.detached && process.env.HC_FAKE_EXEC_CHILD) {
    writeFileSync(process.env.HC_FAKE_EXEC_CHILD, child.pid + "\n");
  }
  return child;
};
syncBuiltinESMExports();
