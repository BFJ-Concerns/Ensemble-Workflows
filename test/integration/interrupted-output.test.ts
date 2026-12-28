import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { waitForCondition } from "../wait-for-condition.js";
import { findOnlyFile, hermeticEstateEnvironment } from "./estate-process.js";

const launcher = path.resolve("plugin/skills/ensemble-workflow/scripts/ensemble.mjs");

/** Far more than a pipe holds, so most of it is still the launcher's when the run has ended. */
const answer = "x".repeat(8 * 1024 * 1024);

interface UnreadRun {
  child: ChildProcess;
  ended: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/** Runs `body` to the point where its sentinel says it ended as `outcome` and nobody has read its output. */
async function withUnreadRun(body: string, outcome: string, check: (run: UnreadRun) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-interrupted-output-"));
  let child: ChildProcess | undefined;
  try {
    const records = path.join(directory, "records");
    const script = path.join(directory, "workflow.mjs");
    await writeFile(script, `export const meta = { name: "unread-output" };\n${body}\n`);
    child = spawn(process.execPath, [launcher, script], {
      cwd: directory,
      env: hermeticEstateEnvironment({ ENSEMBLE_RUN_RECORD: "1", ENSEMBLE_RUN_RECORD_DIR: records, ENSEMBLE_STATUS: "off", _: undefined }),
      stdio: ["ignore", "pipe", "ignore"]
    });
    const running = child;
    const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      running.once("error", reject);
      running.once("exit", (code, signal) => resolve({ code, signal }));
    });
    await waitForCondition(async () => {
      const sentinel = await findOnlyFile(records, "completion-sentinel.json").catch(() => null);
      return sentinel !== null && (JSON.parse(await readFile(sentinel, "utf8")) as { outcome: string }).outcome === outcome;
    }, `the sentinel to say ${outcome}`, 30_000);
    await check({ child, ended });
  } finally {
    child?.kill("SIGKILL");
    await rm(directory, { recursive: true, force: true });
  }
}

async function readAll(child: ChildProcess): Promise<string> {
  let text = "";
  for await (const chunk of child.stdout!.setEncoding("utf8")) text += chunk as string;
  return text;
}

/** Long enough for a launcher that a signal ends to have ended. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 200));

for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const) {
  test(`${signal} while a finished run's result is still being read leaves it whole`, { timeout: 60_000 }, async () => {
    await withUnreadRun(`return "x".repeat(${answer.length});`, "complete", async ({ child, ended }) => {
      child.kill(signal);
      await pause();
      child.kill(signal);
      const printed = await readAll(child);

      assert.deepEqual(await ended, { code: 0, signal: null });
      assert.equal(printed.length, answer.length + 3);
      assert.ok(JSON.parse(printed) === answer, "the result printed is not the one returned");
    });
  });
}

test("a signal while a failed run's envelope is still being read leaves it whole, with the run's own exit code", { timeout: 60_000 }, async () => {
  await withUnreadRun(`throw new Error("x".repeat(${answer.length}));`, "failed", async ({ child, ended }) => {
    child.kill("SIGTERM");
    await pause();
    const envelope = JSON.parse(await readAll(child)) as { partial: boolean; reason: string };

    assert.deepEqual(await ended, { code: 1, signal: null });
    assert.deepEqual([envelope.partial, envelope.reason], [true, "failed"]);
  });
});

for (const { left, statement } of [
  { left: "a process.exit", statement: "process.exit(7)" },
  { left: "an exception", statement: 'throw new Error("too late")' }
]) {
  test(`${left} the script left behind does not cut short a result still being read`, { timeout: 60_000 }, async () => {
    // Every timer after the sentinel's write lands while the result is unread.
    const body = `const fs = await import("node:fs");
const ended = () => fs.globSync("records/**/completion-sentinel.json").length > 0;
const watch = setInterval(() => { if (ended()) { clearInterval(watch); setTimeout(() => { ${statement}; }, 50); } }, 10);
return "x".repeat(${answer.length});`;
    await withUnreadRun(body, "complete", async ({ child, ended }) => {
      await pause();
      const printed = await readAll(child);

      assert.deepEqual(await ended, { code: 0, signal: null });
      assert.ok(JSON.parse(printed) === answer, "the result printed is not the one returned");
    });
  });
}

test("a launcher still writing its result ends when whoever was reading has gone", { timeout: 60_000 }, async () => {
  await withUnreadRun(`return "x".repeat(${answer.length});`, "complete", async ({ child, ended }) => {
    child.kill("SIGTERM");
    await pause();
    child.stdout!.destroy();
    assert.deepEqual(await ended, { code: 0, signal: null });
  });
});
