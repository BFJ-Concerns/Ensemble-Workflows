import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import test from "node:test";

import { LauncherCommandError, runLauncherCommand } from "../../src/launcher-command.js";

/** For a command expected to end by itself. */
const timeoutMs = 10_000;

/** The process group and session a command printing its own stat line ran in, beside its pid. */
function processIds(stat: string): { pid: number; processGroup: number; session: number } {
  const fields = stat.trim().split(" ");
  return { pid: Number(fields[0]), processGroup: Number(fields[4]), session: Number(fields[5]) };
}

test("a launcher command leads a session of its own, out of reach of the terminal's Ctrl-C", async () => {
  const { pid, processGroup, session } = processIds((await runLauncherCommand("cat", ["/proc/self/stat"], { timeoutMs })).stdout);
  assert.deepEqual([processGroup, session], [pid, pid]);
});

test("a launcher command that Ctrl-C may end stays in the launcher's process group", async () => {
  const own = processIds((await runLauncherCommand("cat", [`/proc/${process.pid}/stat`], { timeoutMs })).stdout);
  const command = processIds((await runLauncherCommand("cat", ["/proc/self/stat"], { timeoutMs, endsWithTerminalInterrupt: true })).stdout);
  assert.deepEqual([command.processGroup, command.session], [own.processGroup, own.session]);
});

test("a launcher command resolves with both streams under the given directory and environment", async () => {
  const result = await runLauncherCommand("/bin/sh", ["-c", 'pwd; echo "$PROBE" >&2'], { timeoutMs, cwd: "/", env: { PROBE: "seen" } });
  assert.deepEqual(result, { stdout: "/\n", stderr: "seen\n" });
});

test("a launcher command that fails says how it ended and keeps what it said", async () => {
  const failures: Array<[string, () => Promise<unknown>, { message: RegExp; code?: string; stderr?: string; cutShort?: boolean }]> = [
    ["non-zero exit", () => runLauncherCommand("sh", ["-c", "echo no >&2; exit 3"], { timeoutMs }), { message: /exited with status 3$/, stderr: "no\n" }],
    ["signal", () => runLauncherCommand("sh", ["-c", "kill -INT $$"], { timeoutMs }), { message: /was ended by SIGINT$/ }],
    ["missing executable", () => runLauncherCommand("ensemble-no-such-command", [], { timeoutMs }), { message: /ENOENT/, code: "ENOENT" }],
    ["time bound", () => runLauncherCommand("sleep", ["60"], { timeoutMs: 50 }), { message: /did not finish within 50ms$/, cutShort: true }],
    ["output bound", () => runLauncherCommand("yes", [], { timeoutMs, maxOutputBytes: 1000 }), { message: /wrote more than 1000 bytes$/, cutShort: true }]
  ];
  for (const [name, run, expected] of failures) {
    await assert.rejects(run(), (error: unknown) => {
      assert.ok(error instanceof LauncherCommandError, name);
      assert.match(error.message, expected.message, name);
      assert.equal(error.code, expected.code, name);
      assert.equal(error.stderr, expected.stderr ?? "", name);
      assert.equal(error.cutShort, expected.cutShort ?? false, name);
      return true;
    });
  }
});

/** The error a command cut short rejects with, and how long the call took to settle. */
async function cutShort(run: Promise<unknown>): Promise<{ error: LauncherCommandError; tookMs: number }> {
  const started = performance.now();
  const error = await run.then(() => assert.fail("the command was not cut short"), (reason: unknown) => reason);
  assert.ok(error instanceof LauncherCommandError);
  assert.equal(error.cutShort, true);
  return { error, tookMs: performance.now() - started };
}

/** A shell that says its pid on stderr and then ignores SIGTERM. */
const deafToTerminate = 'trap "" TERM; echo $$ >&2; while :; do sleep 0.2; done';

test("a launcher command that ignores SIGTERM is killed once it passes its time limit", async () => {
  const { error, tookMs } = await cutShort(runLauncherCommand("sh", ["-c", deafToTerminate], { timeoutMs: 500 }));
  assert.match(error.message, /did not finish within 500ms$/);
  assert.throws(() => process.kill(Number(error.stderr), 0), { code: "ESRCH" });
  assert.ok(tookMs >= 2_400, `killed after ${tookMs}ms, without its grace`);
  assert.equal(error.account, `sh did not finish within 500ms: ${error.stderr.trim()}`);
});

test("a launcher command that ignores SIGTERM is killed once it passes its output limit", async () => {
  const { error } = await cutShort(
    runLauncherCommand("sh", ["-c", 'trap "" TERM; echo $$ >&2; sleep 0.2; echo too much; while :; do sleep 0.2; done'], { timeoutMs: 60_000, maxOutputBytes: 8 })
  );
  assert.match(error.message, /wrote more than 8 bytes$/);
  assert.throws(() => process.kill(Number(error.stderr), 0), { code: "ESRCH" });
});

test("the wait for a launcher command settles when even SIGKILL does not end it", async (t) => {
  // Signals that go nowhere stand in for a process in an uninterruptible wait.
  const kill = t.mock.method(ChildProcess.prototype, "kill", () => true);
  const { error, tookMs } = await cutShort(runLauncherCommand("sleep", ["15"], { timeoutMs: 50 }));
  assert.deepEqual(kill.mock.calls.map((call) => call.arguments), [["SIGTERM"], ["SIGKILL"]]);
  assert.match(error.message, /did not finish within 50ms, and outlived SIGKILL by 1000ms$/);
  assert.ok(tookMs < 10_000, `settled after ${tookMs}ms`);
});
