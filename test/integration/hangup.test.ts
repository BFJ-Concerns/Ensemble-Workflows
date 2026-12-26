import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import "../without-inherited-git-settings.js";
import { waitForCondition } from "../wait-for-condition.js";
import { assertSalvageEnvelope, executablePath, findOnlyFile, hermeticEstateEnvironment } from "./estate-process.js";

const launcher = path.resolve("plugin/skills/ensemble-workflow/scripts/ensemble.mjs");
const codexFixture = path.resolve("test/fixtures/codex/recording-app-server.mjs");

/** What a run leaves for whoever comes back to it. */
interface RunRecords {
  sentinel: { outcome: string; exit_code: number; workers: unknown; teardown_error: unknown };
  manifest: { status: string };
  result: { status: string; exit_code: number; value: unknown };
}

interface Caller {
  directory: string;
  /** Holds the script of `heldWorkflow` back until `letGo()`. */
  letGo(): Promise<void>;
  /** The launcher's pid, once the script is running. */
  launcherPid(): Promise<number>;
  records(): Promise<RunRecords>;
  start(command: string, args: string[]): { child: ChildProcess; ended: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> };
}

async function withCaller(run: (caller: Caller) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-hangup-"));
  const store = path.join(directory, "records");
  const bin = path.join(directory, "bin");
  const children: ChildProcess[] = [];
  const pid = (): Promise<number> => readFile(path.join(directory, "launcher-pid"), "utf8").then(Number, () => Number.NaN);
  try {
    await mkdir(bin);
    await writeFile(path.join(bin, "codex"), `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
if (process.argv[2] === "app-server") writeFileSync(${JSON.stringify(path.join(directory, "server-pid"))}, String(process.pid));
await import(${JSON.stringify(codexFixture)});
`);
    await chmod(path.join(bin, "codex"), 0o755);
    const env = hermeticEstateEnvironment({
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      ENSEMBLE_CODEX_SCHEMA_CLI: await executablePath("codex"),
      ENSEMBLE_RUN_RECORD: "1",
      ENSEMBLE_RUN_RECORD_DIR: store,
      ENSEMBLE_STATUS: "off",
      XDG_DATA_HOME: path.join(directory, "data"),
      // A suite started under nohup must not pass that on to these callers.
      _: undefined
    });
    await run({
      directory,
      letGo: () => writeFile(path.join(directory, "go"), ""),
      launcherPid: async () => {
        await waitForCondition(async () => !Number.isNaN(await pid()), "the script to start", 30_000);
        return pid();
      },
      records: async () => {
        await waitForCondition(() => findOnlyFile(store, "completion-sentinel.json").then(() => true, () => false), "the run to end", 30_000);
        const read = async (name: string): Promise<never> => JSON.parse(await readFile(await findOnlyFile(store, name), "utf8")) as never;
        return { sentinel: await read("completion-sentinel.json"), manifest: await read("manifest.json"), result: await read("result.json") };
      },
      start: (command, args) => {
        const child = spawn(command, args, { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] });
        children.push(child);
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
        return {
          child,
          ended: new Promise((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
          })
        };
      }
    });
  } finally {
    for (const child of children) child.kill("SIGKILL");
    const left = await pid();
    if (!Number.isNaN(left)) {
      try { process.kill(left, "SIGKILL"); } catch { /* It ended, as it should have. */ }
    }
    await rm(directory, { recursive: true, force: true });
  }
}

/** A script with a worker either side of a wait that `letGo()` ends. */
async function heldWorkflow(directory: string): Promise<string> {
  const file = path.join(directory, "held.js");
  await writeFile(file, `export const meta = { name: "held" };
const fs = await import("node:fs/promises");
const worker = session({ engine: "codex", label: "worker", maxAttempts: 1 });
const before = await worker.send("before");
await fs.writeFile("launcher-pid", String(process.pid));
while (!(await fs.access("go").then(() => true, () => false))) {
  log("still here");
  await new Promise((resolve) => setTimeout(resolve, 20));
}
const after = await worker.send("after");
return { before, after };
`);
  return file;
}

const answers = { before: "worker-ok", after: "worker-ok" };

test("a hangup ends a run as an interruption, with its workers stopped and its records written", { timeout: 60_000 }, async () => {
  await withCaller(async ({ directory, launcherPid, records, start }) => {
    const run = start(process.execPath, [launcher, await heldWorkflow(directory)]);
    process.kill(await launcherPid(), "SIGHUP");
    const { code, signal, stdout, stderr } = await run.ended;

    assert.deepEqual({ code, signal }, { code: 129, signal: null }, stderr);
    assert.equal(assertSalvageEnvelope(stdout, "interrupted", [
      { id: 1, engine: "codex", label: "worker", phase: null, output: "worker-ok" }
    ]).error.message, "Workflow interrupted by SIGHUP");
    const { sentinel, manifest, result } = await records();
    assert.deepEqual([sentinel.outcome, sentinel.exit_code, sentinel.teardown_error], ["interrupted", 129, null]);
    assert.equal(manifest.status, "interrupted");
    assert.deepEqual([result.status, result.exit_code], ["interrupted", 129]);
    const server = Number(await readFile(path.join(directory, "server-pid"), "utf8"));
    assert.throws(() => process.kill(server, 0), { code: "ESRCH" }, "the worker's app-server outlived the run");
  });
});

test("a run whose terminal is closed ends as an interruption, though nothing it prints can arrive", { timeout: 60_000 }, async () => {
  await withCaller(async ({ directory, launcherPid, records, start }) => {
    const terminal = openTerminal(start, `exec ${quoted(process.execPath, launcher, await heldWorkflow(directory))}`);
    await launcherPid();
    terminal.close();

    const { sentinel, manifest, result } = await records();
    assert.deepEqual([sentinel.outcome, sentinel.exit_code, sentinel.teardown_error], ["interrupted", 129, null]);
    assert.equal(manifest.status, "interrupted");
    assert.deepEqual([result.status, result.exit_code], ["interrupted", 129]);
  });
});

test("a run started under nohup keeps its worker and goes on when its terminal is closed", { timeout: 60_000 }, async () => {
  await withCaller(async ({ directory, launcherPid, letGo, records, start }) => {
    // The shell leads the terminal's session, so closing the terminal ends
    // it, and its end hangs up everything in the foreground. `env -u _` is a
    // command between nohup and the launcher, which hides nohup's name.
    const terminal = openTerminal(start, `nohup env -u _ ${quoted(process.execPath, launcher, await heldWorkflow(directory))} > out 2> log; true`);
    await launcherPid();
    terminal.close();
    await terminal.closed;
    await new Promise((resolve) => setTimeout(resolve, 300));
    await letGo();

    const { sentinel, manifest, result } = await records();
    assert.deepEqual([sentinel.outcome, sentinel.exit_code], ["complete", 0]);
    assert.equal(manifest.status, "complete");
    assert.deepEqual(result.value, answers);
    assert.deepEqual(JSON.parse(await readFile(path.join(directory, "out"), "utf8")), answers);
  });
});

test("a run started under nohup finishes the worktree it was making when its terminal is closed", { timeout: 60_000 }, async () => {
  await withCaller(async ({ directory, letGo, records, start }) => {
    const git = (...args: string[]) => execFileSync("git", ["-C", directory, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args]);
    git("init", "--quiet");
    git("commit", "--quiet", "--allow-empty", "-m", "initial");
    const making = path.join(directory, "making");
    const go = path.join(directory, "go");
    await writeFile(path.join(directory, ".git", "hooks", "post-checkout"),
      `#!/bin/sh\ntouch ${quoted(making)}\nwhile [ ! -e ${quoted(go)} ]; do sleep 0.05; done\n`, { mode: 0o755 });
    const script = path.join(directory, "worktree.js");
    await writeFile(script, `export const meta = { name: "worktree" };
await (await import("node:fs/promises")).writeFile("launcher-pid", String(process.pid));
return await agent("work", { engine: "codex", isolation: "worktree", maxAttempts: 1 });
`);
    const terminal = openTerminal(start, `nohup ${quoted(process.execPath, launcher, script)} > out 2> log; true`);
    await waitForCondition(() => access(making).then(() => true, () => false), "git to be making the worktree", 30_000);
    terminal.close();
    await terminal.closed;
    await new Promise((resolve) => setTimeout(resolve, 300));
    await letGo();

    assert.equal((await records()).sentinel.outcome, "complete");
    assert.equal(JSON.parse(await readFile(path.join(directory, "out"), "utf8")), "worker-ok");
  });
});

for (const { caller, command } of [
  { caller: "nohup, from a shell with no terminal", command: (run: string) => `nohup ${run}` },
  { caller: "a script that ignores hangups", command: (run: string) => `trap '' HUP; ${run}; exit $?` }
]) {
  test(`a hangup changes nothing for a run started by ${caller}`, { timeout: 60_000 }, async () => {
    await withCaller(async ({ directory, launcherPid, letGo, records, start }) => {
      const run = start("bash", ["-c", command(quoted(process.execPath, launcher, await heldWorkflow(directory)))]);
      process.kill(await launcherPid(), "SIGHUP");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await letGo();
      const { code, signal, stdout, stderr } = await run.ended;

      assert.deepEqual({ code, signal }, { code: 0, signal: null }, stderr);
      assert.deepEqual(JSON.parse(stdout), answers);
      assert.equal((await records()).sentinel.outcome, "complete");
    });
  });
}

/** A shell command on a terminal of its own. `close()` takes the terminal away, as closing its window or losing its connection does. */
function openTerminal(start: Caller["start"], command: string): { close(): void; closed: Promise<unknown> } {
  const { child } = start("script", ["--quiet", "--flush", "--command", command, "/dev/null"]);
  const closed = new Promise((resolve) => child.once("exit", resolve));
  return { close: () => { child.kill("SIGKILL"); }, closed };
}

function quoted(...words: string[]): string {
  return words.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
}
