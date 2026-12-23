import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { RunProgress } from "../../src/progress.js";
import {
  LEGACY_STATUS_FILENAME,
  StatusFileWriter,
  isStatusFileName,
  snapshotOwnerGone,
  statusFileName
} from "../../src/status-file.js";

import type { AdmissionView, BudgetView, ProgressSnapshot } from "../../src/progress.js";
import type { EngineName } from "../../src/types.js";

class StubBudget implements BudgetView {
  ceilings: Partial<Record<EngineName, number | null>> = { codex: null, claude: null, opencode: null };
  spent(): number {
    return 0;
  }
  remaining(): number {
    return Number.POSITIVE_INFINITY;
  }
}

/** A run with no ceiling whose admission holds nothing. */
const idleAdmission: AdmissionView = {
  ceiling: null,
  snapshot: () => ({ ceilingActive: 0, waiting: new Map() })
};

function newProgress(runId = "run-x"): RunProgress {
  let clock = 1_000;
  const progress = new RunProgress({ runId, budget: new StubBudget(), admission: idleAdmission, now: () => (clock += 1) });
  progress.registerEngine("codex", 4);
  progress.registerEngine("claude", 8);
  progress.registerEngine("opencode", 2);
  return progress;
}

async function waitForFile(file: string): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      return await readFile(file, "utf8");
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  throw new Error(`status file never appeared: ${file}`);
}

async function waitForSnapshot(file: string, predicate: (snapshot: ProgressSnapshot) => boolean): Promise<ProgressSnapshot> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const snapshot = JSON.parse(await readFile(file, "utf8")) as ProgressSnapshot;
      if (predicate(snapshot)) {
        return snapshot;
      }
    } catch {
      // The atomic rename may not have happened yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`status file never matched expectation: ${file}`);
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function writeProcStat(procDir: string, pid: number, startTicks: string): Promise<void> {
  const dir = path.join(procDir, String(pid));
  await mkdir(dir, { recursive: true });
  // Fields 3–21 precede starttime (field 22); the comm field carries a
  // space so the parser's last-close-paren split is what the fixture tests.
  const before = ["S", "1", "1", "1", "0", "-1", "4194560", "0", "0", "0", "0", "0", "0", "0", "0", "0", "20", "0", "1"];
  await writeFile(path.join(dir, "stat"), `${pid} (fa ke) ${before.join(" ")} ${startTicks} 0 0\n`);
}

/** A fake proc root holding one live process (pid 4242, start ticks 99999) and this process. */
async function fakeProcRoot(): Promise<{ procDir: string; host: string }> {
  const procDir = await mkdtemp(path.join(tmpdir(), "ensemble-status-proc-"));
  await writeProcStat(procDir, 4242, "99999");
  await writeProcStat(procDir, process.pid, "77777");
  return { procDir, host: hostname() };
}

test("the status file is named by the run, under the local-file convention", () => {
  assert.equal(statusFileName("0b6d4c2e-1111-4222-8333-444455556666"), "ensemble.0b6d4c2e-1111-4222-8333-444455556666.local.json");
  assert.equal(isStatusFileName("ensemble.run-a.local.json"), true);
  // The legacy single slot is recognised so a sweep can retire it; a bare
  // prefix-and-suffix with no run between them is not a status file.
  assert.equal(isStatusFileName(LEGACY_STATUS_FILENAME), true);
  assert.equal(isStatusFileName("ensemble..local.json"), false);
  assert.equal(isStatusFileName("ensemble.run-a.local.json.4242.1.tmp"), false);
  assert.equal(isStatusFileName("settings.local.json"), false);
});

test("ready waits for publication and the snapshot stays readable during replacement", { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-status-publication-"));
  const progress = newProgress();
  const initialRename = Promise.withResolvers<void>();
  const releaseInitial = Promise.withResolvers<void>();
  const updateRename = Promise.withResolvers<void>();
  const releaseUpdate = Promise.withResolvers<void>();
  let renames = 0;
  const writer = new StatusFileWriter({ progress, dir, heartbeatMs: 60_000, fileOperations: {
    rename: async (source, destination) => {
      renames += 1;
      if (renames === 1) {
        initialRename.resolve();
        await releaseInitial.promise;
      } else if (renames === 2) {
        updateRename.resolve();
        await releaseUpdate.promise;
      }
      await rename(source, destination);
    }
  } });
  try {
    let readySettled = false;
    const ready = writer.ready().then((published) => {
      readySettled = true;
      return published;
    });
    await initialRename.promise;
    await assert.rejects(access(writer.path), { code: "ENOENT" });
    assert.equal(readySettled, false, "readiness must wait for the initial rename");

    releaseInitial.resolve();
    assert.equal(await ready, true);
    const initial = JSON.parse(await readFile(writer.path, "utf8")) as ProgressSnapshot;
    assert.equal(initial.runId, progress.runId);
    assert.equal(initial.currentPhase, null);

    progress.setPhase("workflow-started");
    await updateRename.promise;
    assert.deepEqual(JSON.parse(await readFile(writer.path, "utf8")), initial);
    releaseUpdate.resolve();
    assert.equal(await writer.ready(), true);
    assert.equal(JSON.parse(await readFile(writer.path, "utf8")).currentPhase, "workflow-started");

    await writer.close();
    await assert.rejects(access(writer.path), { code: "ENOENT" });
  } finally {
    releaseInitial.resolve();
    releaseUpdate.resolve();
    await writer.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("ready drains a name change queued behind an older snapshot", { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-status-name-barrier-"));
  const progress = newProgress();
  const olderRename = Promise.withResolvers<void>();
  const releaseOlder = Promise.withResolvers<void>();
  const namedRename = Promise.withResolvers<void>();
  const releaseNamed = Promise.withResolvers<void>();
  let renames = 0;
  const writer = new StatusFileWriter({ progress, dir, heartbeatMs: 60_000, fileOperations: {
    rename: async (source, destination) => {
      renames += 1;
      if (renames === 2) {
        olderRename.resolve();
        await releaseOlder.promise;
      } else if (renames === 3) {
        namedRename.resolve();
        await releaseNamed.promise;
      }
      await rename(source, destination);
    }
  } });
  try {
    await writer.ready();
    progress.setPhase("loading");
    await olderRename.promise;
    progress.setWorkflow("named-workflow");
    let settled = false;
    const ready = writer.ready().then(() => { settled = true; });
    releaseOlder.resolve();
    await namedRename.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "the older snapshot cannot release the name barrier");
    assert.equal(JSON.parse(await readFile(writer.path, "utf8")).workflow, null);
    releaseNamed.resolve();
    await ready;
    assert.equal(JSON.parse(await readFile(writer.path, "utf8")).workflow, "named-workflow");
  } finally {
    releaseOlder.resolve();
    releaseNamed.resolve();
    await writer.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("ready settles where every write outlasts the heartbeat", { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-status-slow-"));
  const progress = newProgress();
  let slow = true;
  const writer = new StatusFileWriter({ progress, dir, heartbeatMs: 1, fileOperations: {
    // Each write finishes only after a heartbeat has queued the next one.
    rename: async (source, destination) => {
      if (slow) {
        await new Promise<void>((resolve) => {
          const stop = progress.onChange(() => { stop(); resolve(); });
        });
      }
      await rename(source, destination);
    }
  } });
  // The writer's own heartbeat does not keep the process alive.
  const alive = setInterval(() => {}, 1_000);
  try {
    assert.equal(await writer.ready(), true, "the run's first snapshot");
    progress.finish();
    assert.equal(await writer.ready(), true);
    assert.equal((JSON.parse(await readFile(writer.path, "utf8")) as ProgressSnapshot).state, "finished");
  } finally {
    slow = false;
    clearInterval(alive);
    progress.markChanged();
    await writer.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("every published snapshot carries the writer's own liveness evidence and the schema version", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-status-owner-"));
  const writer = new StatusFileWriter({ progress: newProgress(), dir });
  try {
    const raw = await waitForFile(writer.path);
    const published = JSON.parse(raw) as { schema: number; owner?: { host: string; pid: number; start_ticks: string | null } };
    assert.equal(published.schema, 5);
    // The pid + start-ticks discipline the archive manifest's owner block
    // uses: a poller refutes a snapshot a killed run left behind instead of
    // trusting cleanup-by-cooperation.
    assert.equal(published.owner?.pid, process.pid);
    assert.equal(typeof published.owner?.host, "string");
    // This writer is alive with matching evidence, so it is not refutable.
    assert.equal(await snapshotOwnerGone(published.owner), false);
  } finally {
    await writer.close();
  }
});

test("snapshotOwnerGone refutes a dead or reused pid and never guesses without evidence", async () => {
  const { procDir, host } = await fakeProcRoot();
  // Dead pid: no stat entry, and this process can read its own.
  assert.equal(await snapshotOwnerGone({ host, pid: 555_555, start_ticks: "12345" }, procDir), true);
  // Reused pid: alive, but with different start ticks than recorded.
  assert.equal(await snapshotOwnerGone({ host, pid: 4242, start_ticks: "11111" }, procDir), true);
  // Matching evidence: not gone.
  assert.equal(await snapshotOwnerGone({ host, pid: 4242, start_ticks: "99999" }, procDir), false);
  // No recorded ticks, another host, or absent owner: never a guess.
  assert.equal(await snapshotOwnerGone({ host, pid: 4242, start_ticks: null }, procDir), false);
  assert.equal(await snapshotOwnerGone({ host: "elsewhere", pid: 4242, start_ticks: "11111" }, procDir), false);
  assert.equal(await snapshotOwnerGone(undefined, procDir), false);
});

test("two runs in one directory are each visible for their own lifetime", async () => {
  // Each run's view is its own: a later run never overwrites an earlier run's,
  // and the first run to end never removes the other's file.
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-status-two-runs-"));
  const first = new StatusFileWriter({ progress: newProgress("run-first"), dir });
  const second = new StatusFileWriter({ progress: newProgress("run-second"), dir });

  const firstSnapshot = JSON.parse(await waitForFile(first.path)) as ProgressSnapshot;
  const secondSnapshot = JSON.parse(await waitForFile(second.path)) as ProgressSnapshot;
  assert.equal(firstSnapshot.runId, "run-first");
  assert.equal(secondSnapshot.runId, "run-second");
  assert.notEqual(first.path, second.path);

  await first.close();

  // The second run is untouched by the first's ending, and still live.
  assert.equal(await exists(first.path), false);
  assert.equal((JSON.parse(await readFile(second.path, "utf8")) as ProgressSnapshot).runId, "run-second");
  assert.deepEqual(await readdir(dir), [path.basename(second.path)]);

  await second.close();
  assert.deepEqual(await readdir(dir), []);
});

test("a new writer's startup sweep removes the files of runs whose owner is provably gone, and nothing else", async () => {
  const { procDir, host } = await fakeProcRoot();
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-status-sweep-"));
  const dead = path.join(dir, statusFileName("run-dead"));
  const live = path.join(dir, statusFileName("run-live"));
  const legacy = path.join(dir, LEGACY_STATUS_FILENAME);
  const noEvidence = path.join(dir, statusFileName("run-no-evidence"));
  const unparseable = path.join(dir, statusFileName("run-garbled"));
  const foreign = path.join(dir, "settings.local.json");
  // Temp files are judged by their writer pid against the same proc root:
  // 555555 has no stat entry, 4242 has one.
  const deadTemp = `${dead}.555555.3.tmp`;
  const liveTemp = `${live}.4242.1.tmp`;
  await Promise.all([
    // A SIGKILLed run's leftover: state "running", owner provably dead.
    writeFile(dead, `${JSON.stringify({ runId: "run-dead", state: "running", owner: { host, pid: 555_555, start_ticks: "1" } })}\n`),
    // A run still going: owner evidence matches the fake proc root.
    writeFile(live, `${JSON.stringify({ runId: "run-live", state: "running", owner: { host, pid: 4242, start_ticks: "99999" } })}\n`),
    // The pre-per-run single slot, left by a killed older runtime.
    writeFile(legacy, `${JSON.stringify({ runId: "run-old", state: "running", owner: { host, pid: 555_555, start_ticks: "1" } })}\n`),
    // No evidence and unparseable content are never this writer's to destroy.
    writeFile(noEvidence, `${JSON.stringify({ runId: "run-no-evidence", state: "running" })}\n`),
    writeFile(unparseable, "{not json\n"),
    writeFile(foreign, "{}\n"),
    // Temp files: attributable to a dead writer, or to a live one.
    writeFile(deadTemp, "half-written\n"),
    writeFile(liveTemp, "half-written\n")
  ]);

  const writer = new StatusFileWriter({ progress: newProgress("run-new"), dir, procDir });
  try {
    await waitForFile(writer.path);
  } finally {
    await writer.close();
  }

  const survivors = (await readdir(dir)).sort();
  assert.deepEqual(survivors, [
    path.basename(liveTemp),
    path.basename(live),
    path.basename(unparseable),
    path.basename(noEvidence),
    path.basename(foreign)
  ].sort());
});

test("temp sweep refutes reused pids by start ticks and retains unjudgeable files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-status-temp-sweep-"));
  const procDir = path.join(root, "proc");
  const dir = path.join(root, "status");
  await mkdir(dir);
  await writeProcStat(procDir, process.pid, "77777");
  await writeProcStat(procDir, 4242, "99999");
  const cases: Array<[string, boolean]> = [
    ["ensemble.dead.local.json.555555.12345.1.tmp", true],
    ["ensemble.reused.local.json.4242.11111.1.tmp", true],
    ["ensemble.live.local.json.4242.99999.1.tmp", false],
    ["ensemble.zero.local.json.4242.0.1.tmp", true],
    ["ensemble.big-ticks.local.json.4242.99999999999999999999.1.tmp", true],
    ["ensemble.unknown.local.json.555555.unknown.1.tmp", false],
    ["ensemble.malformed.local.json.555555.invalid.1.tmp", false],
    ["ensemble.unsafe-pid.local.json.99999999999999999999.1.1.tmp", false],
    ["settings.local.json.555555.12345.1.tmp", false],
    ["ensemble.legacy-dead.local.json.555555.1.tmp", true],
    ["ensemble.legacy-live.local.json.4242.1.tmp", false]
  ];
  try {
    await Promise.all(cases.map(([name]) => writeFile(path.join(dir, name), "incomplete")));
    const writer = new StatusFileWriter({ progress: newProgress("sweeper"), dir, procDir });
    try {
      assert.equal(await writer.ready(), true);
      for (const [name, removed] of cases) {
        assert.equal(await exists(path.join(dir, name)), !removed, name);
      }
    } finally {
      await writer.close();
    }

    // Without readable proc evidence, neither an absent pid nor start ticks
    // refute an owner. This includes a legacy pid-only temp name.
    await rm(procDir, { recursive: true });
    await Promise.all(cases.map(([name]) => writeFile(path.join(dir, name), "incomplete")));
    const blindWriter = new StatusFileWriter({ progress: newProgress("blind"), dir, procDir });
    try {
      assert.equal(await blindWriter.ready(), true);
      for (const [name] of cases) assert.equal(await exists(path.join(dir, name)), true, name);
    } finally {
      await blindWriter.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("atomic temp names carry the same start identity as the published owner", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-status-temp-identity-"));
  const procDir = path.join(root, "proc");
  await writeProcStat(procDir, process.pid, "77777");
  try {
    for (const ticks of ["77777", null]) {
      if (ticks === null) await rm(procDir, { recursive: true });
      const writes: string[] = [];
      const progress = newProgress(ticks ?? "unknown");
      const writer = new StatusFileWriter({ progress, dir: root, procDir, fileOperations: {
        writeFile: async (file, contents, encoding) => {
          const owner = JSON.parse(contents).owner as { pid: number; start_ticks: string | null };
          assert.equal(owner.start_ticks, ticks);
          assert.equal(file, `${path.join(root, statusFileName(progress.runId))}.${owner.pid}.${ticks ?? "unknown"}.${writes.length + 1}.tmp`);
          writes.push(file);
          await writeFile(file, contents, encoding);
        }
      } });
      try {
        assert.equal(await writer.ready(), true);
        progress.setPhase("next");
        await writer.ready();
        assert.equal(writes.length, 2);
      } finally {
        await writer.close();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("StatusFileWriter publishes a live snapshot and removes it on close", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-status-file-"));
  const progress = newProgress();
  const writer = new StatusFileWriter({ progress, dir });
  const file = writer.path;

  // The initial publish happens without close, so a watcher sees the run start.
  const initial = JSON.parse(await waitForFile(file)) as ProgressSnapshot;
  assert.equal(initial.runId, "run-x");
  assert.equal(initial.state, "running");
  assert.equal(initial.engines.codex?.cap, 4);

  const id = progress.queueAgent({ engine: "codex", label: "x", phase: null });
  progress.startAgent(id);
  progress.settleAgent(id, "done");
  const latest = await waitForSnapshot(file, (snapshot) => snapshot.totals.done === 1);
  assert.equal(latest.engines.codex?.done, 1);
  assert.equal(latest.totals.done, 1);

  await writer.close();

  assert.equal(await exists(file), false);
});

test("StatusFileWriter coalesces a burst of changes into the latest published state", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-status-file-"));
  const progress = newProgress();
  const writer = new StatusFileWriter({ progress, dir });
  const file = writer.path;

  // Fire many synchronous transitions; the writer must converge on the latest.
  const ids: number[] = [];
  for (let index = 0; index < 20; index += 1) {
    ids.push(progress.queueAgent({ engine: "codex", label: `a${index}`, phase: null }));
  }
  for (const id of ids) {
    progress.startAgent(id);
    progress.settleAgent(id, "done");
  }

  const latest = await waitForSnapshot(file, (snapshot) => snapshot.totals.done === 20);
  assert.equal(latest.totals.done, 20);
  assert.equal(latest.totals.active, 0);

  await writer.close();
  assert.equal(await exists(file), false);
});

test("StatusFileWriter routes write failures to onError and still closes", async () => {
  const blocker = path.join(await mkdtemp(path.join(tmpdir(), "ensemble-status-file-")), "blocker");
  await writeFile(blocker, "not a directory");
  // A file stands where a directory parent is needed: mkdir -p fails (ENOTDIR).
  const dir = path.join(blocker, "status");

  const errors: unknown[] = [];
  const writer = new StatusFileWriter({ progress: newProgress(), dir, onError: (error) => errors.push(error) });
  await writer.close();

  assert.ok(errors.length >= 1, "expected at least one write error");
});

test("StatusFileWriter heartbeat re-stamps a quiet run's snapshot", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-status-file-"));
  const progress = newProgress();
  const writer = new StatusFileWriter({ progress, dir, heartbeatMs: 5 });
  const file = writer.path;

  const first = JSON.parse(await waitForFile(file)) as ProgressSnapshot;
  // No progress activity at all — only the heartbeat may advance the stamp.
  const later = await waitForSnapshot(file, (candidate) => candidate.updatedAt > first.updatedAt);
  assert.ok(later.updatedAt > first.updatedAt);

  await writer.close();
});

test("a throwing error reporter cannot take the writer down", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-status-file-"));
  let reports = 0;
  const writer = new StatusFileWriter({
    progress: newProgress(),
    dir,
    fileOperations: {
      writeFile: async () => {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }
    },
    onError: () => {
      reports += 1;
      throw new Error("reporter failed");
    }
  });
  await writer.close();
  assert.ok(reports >= 1);
});

test("automatic status directories publish independent files and clean up", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-status-auto-"));
  const dir = path.join(root, "nested", "status");
  const first = new StatusFileWriter({ progress: newProgress("first"), dir, createDirectory: true });
  const second = new StatusFileWriter({ progress: newProgress("second"), dir, createDirectory: true });
  try {
    assert.equal(await first.ready(), true);
    assert.equal(await second.ready(), true);
    await first.close();
    await assert.rejects(access(first.path));
    assert.equal(JSON.parse(await readFile(second.path, "utf8")).runId, "second");
    await second.close();
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await Promise.all([first.close(), second.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

test("automatic status directory creation failures are reported without rejecting", async () => {
  const errors: unknown[] = [];
  const writer = new StatusFileWriter({
    progress: newProgress(), dir: "unused", createDirectory: true,
    fileOperations: { mkdir: async () => { throw new Error("creation refused"); } },
    onError: (error) => errors.push(error)
  });
  assert.equal(await writer.ready(), false);
  assert.match(String(errors[0]), /creation refused/);
  await writer.close();
});

test("a removed published status directory stays quiet and can resume publication", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-status-removed-"));
  const dir = path.join(root, ".claude");
  await mkdir(dir);
  const errors: unknown[] = [];
  const progress = newProgress();
  const writer = new StatusFileWriter({ progress, dir, onError: (error) => errors.push(error) });
  try {
    assert.equal(await writer.ready(), true);
    await rm(dir, { recursive: true });
    for (const phase of ["first", "second", "third"]) {
      progress.setPhase(phase);
      await writer.ready();
    }
    assert.deepEqual(errors, [], "a removed published directory must not flood stderr");
    assert.equal(await exists(dir), false, "publication must not recreate a removed namespace");
    await mkdir(dir);
    progress.setPhase("resumed");
    await writer.ready();
    assert.equal(JSON.parse(await readFile(writer.path, "utf8")).currentPhase, "resumed");
    await rm(dir, { recursive: true });
    await writer.close();
    assert.deepEqual(errors, [], "close must also tolerate a removed published directory");
  } finally {
    await writer.close();
    await rm(root, { recursive: true, force: true });
  }
});


test("a failed automatic directory creation reports once through updates and close", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-status-creation-refused-"));
  const blocker = path.join(root, "blocker");
  await writeFile(blocker, "not a directory");
  const errors: unknown[] = [];
  const progress = newProgress();
  const writer = new StatusFileWriter({ progress, dir: path.join(blocker, "status"), createDirectory: true,
    onError: (error) => errors.push(error) });
  try {
    assert.equal(await writer.ready(), false);
    assert.equal(errors.length, 1);
    for (const phase of ["first", "second", "third"]) {
      progress.setPhase(phase);
      await writer.ready();
    }
    await writer.close();
    assert.equal(errors.length, 1, "startup failure must not flood progress or shutdown diagnostics");
  } finally {
    await writer.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed initial write never publishes on subsequent progress changes", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-status-initial-write-"));
  const progress = newProgress();
  let writes = 0;
  const errors: unknown[] = [];
  const writer = new StatusFileWriter({ progress, dir, fileOperations: {
    writeFile: async (file, contents, encoding) => {
      writes += 1;
      if (writes === 1) {
        progress.setPhase("changed during initial publication");
        throw Object.assign(new Error("temporary disk failure"), { code: "ENOSPC" });
      }
      await writeFile(file, contents, encoding);
    }
  }, onError: (error) => errors.push(error) });
  try {
    assert.equal(await writer.ready(), false);
    for (const phase of ["first", "second", "third"]) {
      progress.setPhase(phase);
      await writer.ready();
    }
    assert.equal(await exists(writer.path), false, "an unannounced status file must not appear");
    assert.equal(writes, 1);
    assert.equal(errors.length, 1);
  } finally {
    await writer.close();
    await rm(dir, { recursive: true, force: true });
  }
});
