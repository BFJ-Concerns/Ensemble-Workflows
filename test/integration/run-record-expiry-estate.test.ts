import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, open as openFile, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { expireRunRecords } from "../../src/run-record-expiry.js";
import { hermeticEstateEnvironment, runNode } from "./estate-process.js";

const bundledCliPath = path.resolve("plugin/skills/ensemble-workflow/scripts/ensemble.mjs");
const DAY_MS = 24 * 60 * 60 * 1000;

test("a run clears expired records of finished runs and leaves open ones alone", { timeout: 60_000 }, async (t) => {
  const estate = await openEstate(t);
  const finished = await estate.finishedRun();
  const unrecorded = await estate.finishedRun({ ENSEMBLE_RUN_RECORD: "off" });
  const recent = await estate.finishedRun();
  // The open runs clear nothing themselves, so only the run below can.
  const open = await estate.openRun({ ENSEMBLE_RUN_RECORD_RETENTION_DAYS: "off" });
  const openUnrecorded = await estate.openRun({ ENSEMBLE_RUN_RECORD: "off", ENSEMBLE_RUN_RECORD_RETENTION_DAYS: "off" });
  await age(recent, 29);
  for (const directory of [finished, unrecorded, open.directory, openUnrecorded.directory]) {
    await age(directory, 31);
  }

  const sweep = await estate.runUntilGone([finished, unrecorded]);
  assert.equal(sweep.code, 0, sweep.stderr);
  assert.equal(JSON.parse(sweep.stdout), "gone", sweep.stderr);
  assert.match(sweep.stderr, /^\[run-record-expiry\] removed 2 records .*30 days.*ENSEMBLE_RUN_RECORD_RETENTION_DAYS/m);
  assert.equal((JSON.parse(await readFile(path.join(recent, "manifest.json"), "utf8")) as { status: string }).status, "complete");

  // The open runs still have their directories, and end as any run does.
  await access(path.join(open.directory, "manifest.json"));
  await access(openUnrecorded.directory);
  for (const run of [open, openUnrecorded]) {
    await run.release();
    const sentinel = JSON.parse(await readFile(path.join(run.directory, "completion-sentinel.json"), "utf8")) as { outcome: string };
    assert.equal(sentinel.outcome, "complete");
  }
  assert.deepEqual(await readdir(path.join(estate.store, "runs", ".expired")), []);
});

test("the retention setting keeps records for longer, or for good", { timeout: 60_000 }, async (t) => {
  const estate = await openEstate(t);
  const older = await estate.finishedRun();
  const old = await estate.finishedRun();
  await age(older, 91);
  await age(old, 31);

  const kept = await estate.runUntilGone([older], { ENSEMBLE_RUN_RECORD_RETENTION_DAYS: "off" }, 1_000);
  assert.equal(JSON.parse(kept.stdout), "still there", kept.stderr);
  assert.doesNotMatch(kept.stderr, /run-record-expiry/);

  const longer = await estate.runUntilGone([older], { ENSEMBLE_RUN_RECORD_RETENTION_DAYS: "90" });
  assert.equal(JSON.parse(longer.stdout), "gone", longer.stderr);
  await access(path.join(old, "manifest.json"));

  // The same record goes under the default, so it was the setting that kept it.
  const byDefault = await estate.runUntilGone([old]);
  assert.equal(JSON.parse(byDefault.stdout), "gone", byDefault.stderr);
});

test("a run that dies after a wait longer than the period keeps its record for the whole period from when it was found dead", { timeout: 60_000 }, async (t) => {
  const estate = await openEstate(t);
  // Killed in a project nothing runs in again, so only the clearing of the
  // whole store ever finds it dead.
  const killed = await estate.openRun({}, await estate.project("deserted"));
  await killed.kill();
  await age(killed.directory, 31);

  for (let sweep = 0; sweep < 2; sweep += 1) {
    assert.deepEqual(await estate.sweep(), { removed: 0, failure: null });
    assert.equal(await statusOf(killed.directory), "abandoned");
  }

  await age(killed.directory, 29);
  assert.deepEqual(await estate.sweep(), { removed: 0, failure: null });
  await age(killed.directory, 31);
  assert.deepEqual(await estate.sweep(), { removed: 1, failure: null });
  await assert.rejects(access(killed.directory), { code: "ENOENT" });
});

test("a record from another host is kept and left as it is", { timeout: 60_000 }, async (t) => {
  const estate = await openEstate(t);
  const elsewhere = await estate.openRun({}, await estate.project("shared"));
  await elsewhere.kill();
  // Its process is gone from this machine, which says nothing of the other.
  const manifestPath = path.join(elsewhere.directory, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { owner: { host: string } };
  manifest.owner.host = "another-host.invalid";
  await writeFile(manifestPath, JSON.stringify(manifest));
  await age(elsewhere.directory, 400);

  assert.deepEqual(await estate.sweep(), { removed: 0, failure: null });
  assert.equal(await statusOf(elsewhere.directory), "in-progress");
});

test("a removal that fails is reported without failing the run, and a later run finishes it", {
  timeout: 60_000,
  skip: process.getuid?.() === 0 ? "root can delete from a directory that refuses writes" : false
}, async (t) => {
  const estate = await openEstate(t);
  const record = await estate.finishedRun();
  // The record can be moved out of its place, but not deleted.
  const stubborn = path.join(record, "stubborn");
  await mkdir(stubborn);
  await writeFile(path.join(stubborn, "file"), "");
  await age(record, 31);
  await chmod(stubborn, 0o500);

  const expired = path.join(estate.store, "runs", ".expired");
  const failed = await estate.runUntilGone([record]);
  const [leftover, ...others] = await readdir(expired);
  assert.ok(leftover, failed.stderr);
  await chmod(path.join(expired, leftover, "stubborn"), 0o700);
  assert.deepEqual(others, []);
  assert.equal(failed.code, 0, failed.stderr);
  assert.equal(JSON.parse(failed.stdout), "gone", failed.stderr);
  assert.match(failed.stderr, /^\[run-record-expiry\] could not clear .*(EACCES|EPERM)/m);

  // What is left has the form an interrupted removal leaves: part of a
  // record, already out of its place.
  const next = await estate.runUntilGone([path.join(expired, leftover)]);
  assert.equal(next.code, 0, next.stderr);
  assert.equal(JSON.parse(next.stdout), "gone", next.stderr);
  assert.doesNotMatch(next.stderr, /could not clear/);
});

for (const { name, leftRunning, interrupt } of [
  { name: "a signal", leftRunning: "", interrupt: true },
  { name: "a process.exit the script left behind", leftRunning: "setInterval(() => process.exit(7), 5);", interrupt: false }
]) {
  test(`${name} while a finished run waits for the clearing leaves its exit code alone`, { timeout: 60_000 }, async (t) => {
    const estate = await openEstate(t);
    // An old record whose manifest is a pipe: the clearing stops at it until
    // the test closes its end.
    const record = path.join(estate.store, "runs", "cwd", "0".repeat(24), "held");
    await mkdir(record, { recursive: true });
    const pipe = path.join(record, "manifest.json");
    await promisify(execFile)("mkfifo", [pipe]);
    await age(record, 31);

    const run = await estate.openRun({}, process.cwd(), leftRunning);
    const held = await openOncePipeIsRead(pipe);
    try {
      await run.letFinish();
      const sentinelPath = path.join(run.directory, "completion-sentinel.json");
      while (((await readJson(sentinelPath)) as { outcome?: string } | null)?.outcome !== "complete") await delay(10);
      // Long enough for the run to be waiting on nothing but the clearing.
      for (let round = 0; round < 25; round += 1) {
        if (interrupt) run.interrupt();
        await delay(20);
      }
    } finally {
      await held.close();
    }
    assert.deepEqual(await run.closed, { code: 0, signal: null });
  });
}

/** Opens a pipe for writing once something is reading it; opening one nobody reads is refused. */
async function openOncePipeIsRead(pipe: string) {
  for (;;) {
    try {
      return await openFile(pipe, constants.O_WRONLY | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENXIO") throw error;
      await delay(10);
    }
  }
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function statusOf(runDirectory: string): Promise<string> {
  return (JSON.parse(await readFile(path.join(runDirectory, "manifest.json"), "utf8")) as { status: string }).status;
}

/** Dates a run's directory as it would stand had its last write been that long ago. */
async function age(directory: string, days: number): Promise<void> {
  const then = new Date(Date.now() - days * DAY_MS);
  await utimes(directory, then, then);
}

function announcedDirectory(stderr: string): string {
  const announced = /^\[sentinel\] will write (.+)\/completion-sentinel\.json when the run ends$/m.exec(stderr);
  assert.ok(announced?.[1], stderr);
  return announced[1];
}

async function openEstate(t: { after(cleanup: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-record-expiry-"));
  const children = new Set<ReturnType<typeof spawn>>();
  t.after(async () => {
    for (const child of children) child.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  });
  const store = path.join(root, "records");
  const project = async (name: string): Promise<string> => {
    const directory = path.join(root, name);
    await mkdir(directory, { recursive: true });
    return directory;
  };
  const environment = (overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv => hermeticEstateEnvironment({
    ENSEMBLE_RUN_RECORD_DIR: store,
    ENSEMBLE_STATUS: "0",
    XDG_DATA_HOME: path.join(root, "data"),
    ...overrides
  });
  const script = async (name: string, body: string): Promise<string> => {
    const file = path.join(root, name);
    await writeFile(file, `export const meta = { name: "record-expiry" };\n${body}\n`);
    return file;
  };
  const finishes = await script("finishes.mjs", `return "finished";`);
  const waitsForGone = await script("waits-for-gone.mjs", `
    const { existsSync } = await import("node:fs");
    const deadline = Date.now() + args.withinMs;
    while (args.paths.some((path) => existsSync(path))) {
      if (Date.now() > deadline) return "still there";
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return "gone";`);
  let opened = 0;

  return {
    store,
    project,
    /** One whole clearing by the default period, which a run may end before finishing. */
    sweep() {
      return expireRunRecords({ storeDir: store, retentionDays: 30, observer: { pid: process.pid, runUuid: "later-run" } });
    },
    async finishedRun(overrides: NodeJS.ProcessEnv = {}): Promise<string> {
      const run = await runNode([bundledCliPath, finishes], environment(overrides), 30_000);
      assert.equal(run.code, 0, run.stderr);
      return announcedDirectory(run.stderr);
    },
    runUntilGone(paths: string[], overrides: NodeJS.ProcessEnv = {}, withinMs = 20_000) {
      return runNode([bundledCliPath, "--json-args", JSON.stringify({ paths, withinMs }), waitsForGone], environment(overrides), 30_000);
    },
    /** A run whose script has started and ends only once released. */
    async openRun(overrides: NodeJS.ProcessEnv = {}, cwd = process.cwd(), beforeReturn = "") {
      const name = `open-${opened += 1}`;
      const file = await script(`${name}.mjs`, `
        const { existsSync } = await import("node:fs");
        console.error("script started");
        while (!existsSync(${JSON.stringify(path.join(root, name))})) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        ${beforeReturn}
        return "released";`);
      const child = spawn(process.execPath, [bundledCliPath, file], { cwd, env: environment(overrides), stdio: ["ignore", "ignore", "pipe"] });
      children.add(child);
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once("close", (code, signal) => {
        children.delete(child);
        resolve({ code, signal });
      }));
      const letFinish = () => writeFile(path.join(root, name), "");
      let stderr = "";
      await new Promise<void>((resolve, reject) => {
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk;
          if (stderr.includes("script started")) resolve();
        });
        void closed.then(() => reject(new Error(`the run ended before its script started:\n${stderr}`)));
      });
      return {
        directory: announcedDirectory(stderr),
        closed,
        letFinish,
        interrupt(): void {
          child.kill("SIGTERM");
        },
        async release(): Promise<void> {
          await letFinish();
          await closed;
        },
        async kill(): Promise<void> {
          child.kill("SIGKILL");
          await closed;
        }
      };
    }
  };
}
