import assert from "node:assert/strict";
import test from "node:test";

import { LauncherCommandError, runLauncherCommand } from "../../src/launcher-command.js";

/** The process group and session a command printing its own stat line ran in, beside its pid. */
function processIds(stat: string): { pid: number; processGroup: number; session: number } {
  const fields = stat.trim().split(" ");
  return { pid: Number(fields[0]), processGroup: Number(fields[4]), session: Number(fields[5]) };
}

test("a launcher command leads a session of its own, out of reach of the terminal's Ctrl-C", async () => {
  const { pid, processGroup, session } = processIds((await runLauncherCommand("cat", ["/proc/self/stat"])).stdout);
  assert.deepEqual([processGroup, session], [pid, pid]);
});

test("a launcher command that Ctrl-C may end stays in the launcher's process group", async () => {
  const own = processIds((await runLauncherCommand("cat", [`/proc/${process.pid}/stat`])).stdout);
  const command = processIds((await runLauncherCommand("cat", ["/proc/self/stat"], { endsWithTerminalInterrupt: true })).stdout);
  assert.deepEqual([command.processGroup, command.session], [own.processGroup, own.session]);
});

test("a launcher command resolves with both streams under the given directory and environment", async () => {
  const result = await runLauncherCommand("/bin/sh", ["-c", 'pwd; echo "$PROBE" >&2'], { cwd: "/", env: { PROBE: "seen" } });
  assert.deepEqual(result, { stdout: "/\n", stderr: "seen\n" });
});

test("a launcher command that fails says how it ended and keeps what it said", async () => {
  const failures: Array<[string, () => Promise<unknown>, { message: RegExp; code?: string; stderr?: string }]> = [
    ["non-zero exit", () => runLauncherCommand("sh", ["-c", "echo no >&2; exit 3"]), { message: /exited with status 3$/, stderr: "no\n" }],
    ["signal", () => runLauncherCommand("sh", ["-c", "kill -INT $$"]), { message: /was ended by SIGINT$/ }],
    ["missing executable", () => runLauncherCommand("ensemble-no-such-command", []), { message: /ENOENT/, code: "ENOENT" }],
    ["time bound", () => runLauncherCommand("sleep", ["60"], { timeoutMs: 50 }), { message: /did not finish within 50ms$/ }],
    ["output bound", () => runLauncherCommand("yes", [], { maxOutputBytes: 1000 }), { message: /wrote more than 1000 bytes$/ }]
  ];
  for (const [name, run, expected] of failures) {
    await assert.rejects(run(), (error: unknown) => {
      assert.ok(error instanceof LauncherCommandError, name);
      assert.match(error.message, expected.message, name);
      assert.equal(error.code, expected.code, name);
      assert.equal(error.stderr, expected.stderr ?? "", name);
      return true;
    });
  }
});
