import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import "../without-inherited-git-settings.js";
import { assertSalvageEnvelope, executablePath, hermeticEstateEnvironment } from "./estate-process.js";

const execFileAsync = promisify(execFile);
const launcher = path.resolve("plugin/skills/ensemble-workflow/scripts/ensemble.mjs");

for (const grouping of ["worker", "run"] as const) {
  test(`Ctrl-C pressed again and again while a run stops its worker ends it interrupted, with ${grouping} scope grouping`, { timeout: 60_000 }, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-terminal-interrupt-"));
    const bin = path.join(directory, "bin");
    const config = path.join(directory, "config", "ensemble");
    const workerReady = path.join(directory, "worker-ready");
    const confirming = path.join(directory, "confirming");
    const sealing = path.join(directory, "sealing");
    try {
      await mkdir(bin);
      await mkdir(config, { recursive: true });
      await writeFile(path.join(config, "config.json"), JSON.stringify({ schema_version: 1, opencode_models: { fixture: { provider_model: "fixture/model" } } }));
      await executable(path.join(bin, "opencode"), [
        'case " $* " in *" --version "*|*" session "*) echo fixture; exit 0;; esac',
        `printf '%s\\n' '{"type":"text","part":{"type":"text","text":"working"}}'`,
        `touch '${workerReady}'`,
        "exec sleep 120"
      ]);
      // Both commands the shutdown relies on announce themselves and then
      // dawdle, so an interrupt is certain to land while each one runs.
      await executable(path.join(bin, "systemctl"), [`touch '${confirming}'`, "sleep 0.3", `exec '${await executablePath("systemctl")}' "$@"`]);
      await executable(path.join(bin, "git"), [
        `if [ -e '${confirming}' ]; then touch '${sealing}'; sleep 0.2; fi`,
        `exec '${await executablePath("git")}' "$@"`
      ]);
      const script = path.join(directory, "workflow.js");
      await writeFile(script, `export const meta = { name: "terminal-interrupt" };\nreturn await agent("wait", { engine: "opencode", model: "fixture", maxAttempts: 1 });\n`);

      // A process group of its own stands in for the terminal's foreground
      // group: a signal to the group reaches what a terminal's Ctrl-C does.
      const child = spawn(process.execPath, [launcher, `--worker-scope=${grouping}`, script], {
        env: hermeticEstateEnvironment({
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
          XDG_CONFIG_HOME: path.join(directory, "config"),
          ENSEMBLE_RUN_RECORD: "1",
          ENSEMBLE_RUN_RECORD_DIR: path.join(directory, "records"),
          ENSEMBLE_STATUS: "off"
        }),
        stdio: ["ignore", "pipe", "pipe"],
        detached: true
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      let running = true;
      const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", () => { running = false; });
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
      const pressCtrlC = (): void => {
        try {
          process.kill(-child.pid!, "SIGINT");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      };
      let pressedWhileConfirming = 0;
      let pressedWhileSealing = 0;
      try {
        while (running && !(await exists(workerReady))) await pause(20);
        assert.ok(running, `the run ended before its worker started\n${stderr}`);
        pressCtrlC();
        while (running && !(await exists(sealing))) {
          if (await exists(confirming)) {
            pressCtrlC();
            pressedWhileConfirming += 1;
          }
          await pause(50);
        }
        // One press inside the archive's own commands; a launcher past its
        // terminal work has released its handlers and dies by a later one.
        if (running) {
          pressCtrlC();
          pressedWhileSealing += 1;
        }
      } finally {
        if (!(await exists(workerReady))) child.kill("SIGKILL");
      }
      const ended = await exit;

      assert.ok(pressedWhileConfirming > 0, `no interrupt landed while the stop was being confirmed\n${stderr}`);
      assert.equal(pressedWhileSealing, 1, stderr);
      assert.deepEqual(ended, { code: 130, signal: null }, stderr);
      assert.equal(assertSalvageEnvelope(stdout, "interrupted").error.kind, "WorkflowInterruptedError");
      const announced = /^\[sentinel\] will write (.+) when the run ends$/m.exec(stderr)?.[1];
      assert.ok(announced, stderr);
      const sentinel = JSON.parse(await readFile(announced, "utf8")) as { outcome: string; exit_code: number; teardown_error: unknown };
      assert.deepEqual([sentinel.outcome, sentinel.exit_code, sentinel.teardown_error], ["interrupted", 130, null]);
      const manifest = JSON.parse(await readFile(path.join(path.dirname(announced), "manifest.json"), "utf8")) as {
        status: string; git: { start: { head: string | null }; end: { head: string | null; dirty: boolean | null } };
      };
      assert.equal(manifest.status, "interrupted");
      assert.equal(manifest.git.end.head, manifest.git.start.head);
      assert.notEqual(manifest.git.end.head, null);
      assert.notEqual(manifest.git.end.dirty, null);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

for (const manager of ["a scope manager", "no scope manager"]) for (const press of ["Ctrl-C", "SIGTERM to the launcher alone"] as const) {
  test(`with ${manager}, a run ended by ${press} while a worker's worktree is being made leaves none of it and counts the worker cut short`, { timeout: 60_000 }, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-interrupt-"));
    const repo = path.join(directory, "repo");
    const installing = path.join(directory, "installing");
    const wroteBack = path.join(directory, "wrote-back");
    const git = async (...args: string[]): Promise<string> => (await execFileAsync("git", ["-C", repo, ...args])).stdout;
    try {
      await mkdir(repo);
      await git("init", "--quiet");
      await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "initial");
      await executable(path.join(repo, ".git", "hooks", "post-checkout"), [
        "mkdir node_modules", 'wd="$PWD"', "echo 'installing dependencies...'",
        // An install that works elsewhere with an environment of its own,
        // has lost its parent already, outlives an interrupt and then
        // writes the worktree back.
        `cd /; (env -i wd="$wd" sh -c 'trap "" INT; touch "${installing}"; sleep 3; mkdir -p "$wd/node_modules"; touch "${wroteBack}"' >/dev/null 2>&1 &)`,
        "sleep 60"
      ]);
      const script = path.join(directory, "workflow.js");
      await writeFile(script, `export const meta = { name: "worktree-interrupt" };\nreturn await agent("repair", { engine: "codex", isolation: "worktree" });\n`);
      const bin = path.join(directory, "bin");
      await mkdir(bin);
      if (manager === "no scope manager") await executable(path.join(bin, "busctl"), ["exit 1"]);
      const child = spawn(process.execPath, [launcher, script], {
        cwd: repo,
        env: hermeticEstateEnvironment({
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
          ENSEMBLE_RUN_RECORD: "1",
          ENSEMBLE_RUN_RECORD_DIR: path.join(directory, "records"),
          ENSEMBLE_STATUS: "off"
        }),
        stdio: ["ignore", "ignore", "pipe"],
        detached: true
      });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      let running = true;
      const exit = new Promise<number | null>((resolve) => child.once("close", (code) => { running = false; resolve(code); }));
      while (running && !(await exists(installing))) await pause(20);
      assert.ok(running, `the run ended before its worktree was being made\n${stderr}`);
      if (press === "Ctrl-C") {
        process.kill(-child.pid!, "SIGINT");
        await pause(30);
        if (running) process.kill(-child.pid!, "SIGINT");
      } else {
        child.kill("SIGTERM");
      }
      const interruptedAt = Date.now();
      assert.equal(await exit, press === "Ctrl-C" ? 130 : 143, stderr);
      await pause(interruptedAt + 3_500 - Date.now());

      assert.equal(await exists(wroteBack), false, "the install went on after the run ended");
      const reported = stderr.split("\n").filter((line) => line.startsWith("[worktree]"));
      if (manager === "a scope manager") assert.deepEqual(reported, []);
      else {
        assert.equal(reported.length, 1, stderr);
        assert.match(reported[0]!, /^\[worktree\] not certainly gone: .+: its making did not finish, and it was removed; no systemd user manager is reachable, so /);
      }
      assert.equal((await git("worktree", "list")).trim().split("\n").length, 1);
      assert.equal(await git("for-each-ref", "refs/heads/ensemble-workflows"), "");
      assert.equal(await exists(`${repo}.ensemble-workflows-worktrees`), false);
      const announced = /^\[sentinel\] will write (.+) when the run ends$/m.exec(stderr)?.[1];
      assert.ok(announced, stderr);
      const sentinel = JSON.parse(await readFile(announced, "utf8")) as { workers: unknown };
      assert.deepEqual(sentinel.workers, { cut_short: 1, done: 0, failed: 0, unsettled: 0 });
      const record = JSON.parse(await readFile(path.join(path.dirname(announced), "agents", "000001", "agent.json"), "utf8")) as {
        status: string; worktree: { state: string } | null; termination_cause: { kind: string; message: string };
      };
      assert.deepEqual([record.status, record.worktree?.state, record.termination_cause.kind],
        ["interrupted", manager === "a scope manager" ? undefined : "unknown", "run-interrupted"]);
      assert.doesNotMatch(record.termination_cause.message, /git/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

async function executable(file: string, lines: string[]): Promise<void> {
  await writeFile(file, `#!/bin/sh\n${lines.join("\n")}\n`);
  await chmod(file, 0o755);
}

function exists(file: string): Promise<boolean> {
  return access(file).then(() => true, () => false);
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
