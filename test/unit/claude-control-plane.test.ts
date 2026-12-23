import { waitForCondition } from "../wait-for-condition.js";
import assert from "node:assert/strict";
import { access, appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { execFileSync, spawn } from "node:child_process";

import {
  ClaudeCliControlPlane,
  LEAN_START_FLAGS,
  WORKER_MARKER_VARIABLE
} from "../../src/claude-control-plane.js";
import { boundedEvidence } from "../../src/operator-diagnosis.js";
import { HOLD_SCOPE_ENV } from "../../src/holds.js";
import { SANDBOXED_WORKSPACE_VARIABLE } from "../../src/engine-environment.js";
import { ClaudeDispatchError, ClaudeRegistrationTimeoutError, failedTurnResultOf } from "../../src/errors.js";
import { SystemdWorkerScopes, containingSlice, type ScopePlacement, type WorkerScopes } from "../../src/worker-scopes.js";
import { ClaudeEngineAdapter, EngineRegistry } from "../../src/engines.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import type { RunRecordWriter, RuntimeAgentRecord } from "../../src/run-record.js";
import type { RuntimeEvent } from "../../src/types.js";
import { writeProcStat } from "../fixtures/proc-stat.js";
import { hermeticEstateEnvironment } from "../integration/estate-process.js";

// A scope the launching shell exports would join every worker's settings file.
delete process.env[HOLD_SCOPE_ENV];

// These fixtures exercise registration, placement and settings; editor transport
// is exercised with executable terminal stubs below.
class DeliveryStubControlPlane extends ClaudeCliControlPlane {
  override async steer() { return { submitted: true as const }; }
}

test("transcript discovery follows the configured Claude directory and explicit overrides", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "claude-transcript-config-"));
  const inherited = process.env.CLAUDE_CONFIG_DIR;
  try {
    const config = path.join(dir, "inherited");
    const declared = path.join(dir, "declared");
    const explicit = path.join(dir, "explicit-projects");
    const handle = { id: "private", sessionId: "private-session", name: "private", cwd: dir };
    const locations = [path.join(config, "projects"), path.join(declared, "projects"), explicit];
    for (const location of locations) {
      await mkdir(path.join(location, "project"), { recursive: true });
      // Discovery tests only file location; native content belongs to live proof.
      await writeFile(path.join(location, "project", `${handle.sessionId}.jsonl`), "");
    }
    process.env.CLAUDE_CONFIG_DIR = config;
    for (const [controlPlane, location] of [
      [new DeliveryStubControlPlane(), locations[0]],
      [new DeliveryStubControlPlane({ workerEnv: { CLAUDE_CONFIG_DIR: declared } }), locations[1]],
      [new DeliveryStubControlPlane({ projectsDir: explicit, workerEnv: { CLAUDE_CONFIG_DIR: declared } }), explicit]
    ] as const) {
      assert.equal(await controlPlane.transcriptPath(handle), path.join(location!, "project", `${handle.sessionId}.jsonl`));
    }
  } finally {
    if (inherited === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = inherited;
    await rm(dir, { recursive: true, force: true });
  }
});

test("opening delivery loads a multi-megabyte first user turn through the editor with empty dispatch stdin", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-opening-"));
  try {
    const stub = await installValveStubs(dir);
    await rm(stub.transcript);
    await writeFile(stub.claude, `#!/usr/bin/env node
      import { writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args[0] === "--bg") {
        const chunks = [];
        for await (const chunk of process.stdin) chunks.push(chunk);
        writeFileSync(${JSON.stringify(path.join(dir, "stdin"))}, Buffer.concat(chunks));
        writeFileSync(${JSON.stringify(path.join(dir, "argv"))}, JSON.stringify(args));
      }
      if (args[0] === "agents") console.log(JSON.stringify([
        { ...${JSON.stringify({ ...stub.handle, kind: "background", status: "idle", state: "done" })}, pid: process.pid }
      ]));
    `);
    const prompt = "café £ Ω 中文 😀;\n".repeat(100_000) + "tail";
    assert.ok(Buffer.byteLength(prompt) > 2_000_000);
    const plane = new ClaudeCliControlPlane({ claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0 });
    const handle = await plane.dispatch({ prompt, name: stub.handle.name, cwd: dir });
    try {
      assert.equal(await readFile(path.join(dir, "stdin"), "utf8"), "");
      const args = JSON.parse(await readFile(path.join(dir, "argv"), "utf8")) as string[];
      assert.ok(args.every(arg => Buffer.byteLength(arg) < 1024));
      const entries = (await readFile(stub.transcript, "utf8")).trim().split("\n").map(row => JSON.parse(row) as { type: string; message: { content: string } });
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?.type, "user");
      assert.equal(entries[0]?.message.content, prompt);
    } finally { await plane.stop(handle); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a declared worker environment reaches the dispatched claude child, above inheritance", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-worker-env-"));
  try {
    const envPath = path.join(dir, "observed-env.json");
    const stubPath = path.join(dir, "claude-stub.mjs");
    const sessionId = "00000000-0000-4000-8000-000000000003";
    const name = "worker-env-probe";
    await writeFile(
      stubPath,
      `#!/usr/bin/env node
        import { readFile, writeFile } from "node:fs/promises";
        const args = process.argv.slice(2);
        if (args[0] === "--bg") {
          await writeFile(${JSON.stringify(envPath)}, JSON.stringify({
            base: process.env.ANTHROPIC_BASE_URL ?? null,
            inherited: process.env.ENSEMBLE_TEST_INHERITED ?? null
          }));
          process.exit(0);
        }
        if (args[0] === "agents" && args[1] === "--json") {
          // Registration acknowledges the completed child observation.
          try { JSON.parse(await readFile(${JSON.stringify(envPath)}, "utf8")); }
          catch { process.stdout.write("[]"); process.exit(0); }
          process.stdout.write(JSON.stringify([{
            id: "env-1",
            sessionId: ${JSON.stringify(sessionId)},
            name: ${JSON.stringify(name)},
            kind: "background",
            pid: process.pid,
            cwd: ${JSON.stringify(dir)},
            status: "busy",
            state: "working"
          }]));
        }
        process.exit(0);
      `
    );
    await chmod(stubPath, 0o755);

    // The declared value must win over an inherited one for the same name,
    // and an undeclared inherited variable must still pass through.
    // Save-and-restore, not delete: a pre-existing value on the invoking
    // machine must survive this test for later tests in the process.
    const savedBase = process.env.ANTHROPIC_BASE_URL;
    const savedInherited = process.env.ENSEMBLE_TEST_INHERITED;
    process.env.ANTHROPIC_BASE_URL = "https://inherited.example";
    process.env.ENSEMBLE_TEST_INHERITED = "still-here";
    try {
      const controlPlane = new DeliveryStubControlPlane({
        claudeBin: stubPath,
        projectsDir: dir,
        dispatchTimeoutMs: 1_000,
        workerEnv: { ANTHROPIC_BASE_URL: "https://declared.example" }
      });
      await controlPlane.dispatch({ prompt: "hello", name, cwd: dir });
    } finally {
      restoreEnv("ANTHROPIC_BASE_URL", savedBase);
      restoreEnv("ENSEMBLE_TEST_INHERITED", savedInherited);
    }

    const observed = JSON.parse(await readFile(envPath, "utf8")) as { base: string | null; inherited: string | null };
    assert.equal(observed.base, "https://declared.example");
    assert.equal(observed.inherited, "still-here");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the run's own environment-layer settings are withheld from every claude child, while the rest inherits and declarations still win", async () => {
  // Any control-plane child can start Claude Code's per-user daemon, which
  // outlives the run and serves every later session on the machine. The
  // run's record and status directories (and their sibling settings) must
  // not become the daemon's; an unrelated inherited variable still passes,
  // and an operator's explicit declaration of one of those names is still
  // injected — the declaration is their word, the withholding is the
  // harness's default.
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-run-scoped-env-"));
  try {
    const envPath = path.join(dir, "observed-env.json");
    const settingsCopyPath = path.join(dir, "settings-copy.json");
    const stubPath = path.join(dir, "claude-stub.mjs");
    const sessionId = "00000000-0000-4000-8000-000000000013";
    const name = "run-scoped-env-probe";
    await writeFile(
      stubPath,
      `#!/usr/bin/env node
        import { copyFile, readFile, writeFile } from "node:fs/promises";
        const args = process.argv.slice(2);
        if (args[0] === "--bg") {
          await writeFile(${JSON.stringify(envPath)}, JSON.stringify({
            recordDir: process.env.ENSEMBLE_RUN_RECORD_DIR ?? null,
            record: process.env.ENSEMBLE_RUN_RECORD ?? null,
            statusDir: process.env.ENSEMBLE_STATUS_DIR ?? null,
            concurrency: process.env.ENSEMBLE_CONCURRENCY_CLAUDE ?? null,
            holdScope: process.env.ENSEMBLE_HOLD_SCOPE ?? null,
            inherited: process.env.ENSEMBLE_TEST_INHERITED ?? null
          }));
          await copyFile(args[args.indexOf("--settings") + 1], ${JSON.stringify(settingsCopyPath)});
          process.exit(0);
        }
        if (args[0] === "agents" && args[1] === "--json") {
          // The final capture acknowledges that every observed artefact is complete.
          try { JSON.parse(await readFile(${JSON.stringify(settingsCopyPath)}, "utf8")); }
          catch { process.stdout.write("[]"); process.exit(0); }
          process.stdout.write(JSON.stringify([{
            id: "run-scoped-1",
            sessionId: ${JSON.stringify(sessionId)},
            name: ${JSON.stringify(name)},
            kind: "background",
            pid: process.pid,
            cwd: ${JSON.stringify(dir)},
            status: "busy",
            state: "working"
          }]));
        }
        process.exit(0);
      `
    );
    await chmod(stubPath, 0o755);
    // Force roster reads before capture and with an incomplete artefact.
    assert.deepEqual(JSON.parse(execFileSync(stubPath, ["agents", "--json"], { encoding: "utf8" })), []);
    await writeFile(settingsCopyPath, '{"env":');
    assert.deepEqual(JSON.parse(execFileSync(stubPath, ["agents", "--json"], { encoding: "utf8" })), []);

    const saved = Object.fromEntries(
      ["ENSEMBLE_RUN_RECORD_DIR", "ENSEMBLE_RUN_RECORD", "ENSEMBLE_STATUS_DIR", "ENSEMBLE_CONCURRENCY_CLAUDE", "ENSEMBLE_HOLD_SCOPE", "ENSEMBLE_TEST_INHERITED"].map(
        (key) => [key, process.env[key]]
      )
    );
    process.env.ENSEMBLE_RUN_RECORD_DIR = path.join(dir, "relocated-store");
    process.env.ENSEMBLE_RUN_RECORD = "on";
    process.env.ENSEMBLE_STATUS_DIR = path.join(dir, "relocated-status");
    process.env.ENSEMBLE_CONCURRENCY_CLAUDE = "3";
    process.env.ENSEMBLE_HOLD_SCOPE = "lead-session-42";
    process.env.ENSEMBLE_TEST_INHERITED = "still-here";
    try {
      const controlPlane = new DeliveryStubControlPlane({
        claudeBin: stubPath,
        projectsDir: dir,
        dispatchTimeoutMs: 1_000,
        workerEnv: { ENSEMBLE_STATUS_DIR: path.join(dir, "declared-status") }
      });
      await controlPlane.dispatch({ prompt: "hello", name, cwd: dir });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        restoreEnv(key, value);
      }
    }

    assert.deepEqual(JSON.parse(await readFile(envPath, "utf8")), {
      recordDir: null,
      record: null,
      statusDir: path.join(dir, "declared-status"),
      concurrency: null,
      holdScope: null,
      inherited: "still-here"
    });
    // The hold scope's contract is inheritance by every nested invocation,
    // so it reaches the worker session by the settings file instead —
    // beneath the machine's declarations, above nothing else.
    assert.deepEqual(JSON.parse(await readFile(settingsCopyPath, "utf8")), {
      worktree: { bgIsolation: "none" },
      env: {
        ENSEMBLE_HOLD_SCOPE: "lead-session-42",
        ENSEMBLE_STATUS_DIR: path.join(dir, "declared-status"),
        [WORKER_MARKER_VARIABLE]: name
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the settings file carries the run's resolved hold scope: an explicit scope outranks the inherited variable, and none resolves from the environment", async () => {
  // The hold scope's contract is inheritance by every nested invocation,
  // and `resolveHoldScope` gives the `--hold-scope` flag (or `holdScope`
  // option) precedence over `ENSEMBLE_HOLD_SCOPE`. The control plane is
  // handed that resolved value; it must never re-read the variable itself,
  // because a scope the launcher took from the flag exists nowhere in the
  // environment — the settings file would then carry the wrong scope, or
  // none, and a lead listing its own scope would never see the worker's
  // nested holds.
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-hold-scope-"));
  try {
    const stubPath = path.join(dir, "claude-stub.mjs");
    const sessionId = "00000000-0000-4000-8000-000000000014";
    await writeFile(
      stubPath,
      `#!/usr/bin/env node
        import { copyFile, readFile } from "node:fs/promises";
        const args = process.argv.slice(2);
        if (args[0] === "--bg") {
          const name = args[args.indexOf("--name") + 1];
          await copyFile(args[args.indexOf("--settings") + 1], ${JSON.stringify(dir)} + "/settings-" + name + ".json");
          process.exit(0);
        }
        if (args[0] === "agents" && args[1] === "--json") {
          // The stub registers whichever dispatch asked last: one session
          // name per control plane below, so each dispatch finds its own.
          const name = process.env.ENSEMBLE_TEST_ROSTER_NAME;
          // The final capture acknowledges that every observed artefact is complete.
          try { JSON.parse(await readFile(${JSON.stringify(dir)} + "/settings-" + name + ".json", "utf8")); }
          catch { process.stdout.write("[]"); process.exit(0); }
          process.stdout.write(JSON.stringify([{
            id: "hold-scope-1",
            sessionId: ${JSON.stringify(sessionId)},
            name,
            kind: "background",
            pid: process.pid,
            cwd: ${JSON.stringify(dir)},
            status: "busy",
            state: "working"
          }]));
        }
        process.exit(0);
      `
    );
    await chmod(stubPath, 0o755);

    const savedScope = process.env.ENSEMBLE_HOLD_SCOPE;
    const savedRoster = process.env.ENSEMBLE_TEST_ROSTER_NAME;
    process.env.ENSEMBLE_HOLD_SCOPE = "lead-session-42";
    const settingsFor = async (name: string, holdScope: string | null | undefined): Promise<Record<string, unknown>> => {
      process.env.ENSEMBLE_TEST_ROSTER_NAME = name;
      // Force roster reads before capture and with an incomplete artefact.
      assert.deepEqual(JSON.parse(execFileSync(stubPath, ["agents", "--json"], { encoding: "utf8" })), []);
      await writeFile(path.join(dir, `settings-${name}.json`), '{"env":');
      assert.deepEqual(JSON.parse(execFileSync(stubPath, ["agents", "--json"], { encoding: "utf8" })), []);
      const controlPlane = new DeliveryStubControlPlane({
        claudeBin: stubPath,
        projectsDir: dir,
        dispatchTimeoutMs: 1_000,
        ...(holdScope !== undefined ? { holdScope } : {})
      });
      await controlPlane.dispatch({ prompt: "hello", name, cwd: dir });
      return (JSON.parse(await readFile(path.join(dir, `settings-${name}.json`), "utf8")) as { env: Record<string, unknown> }).env;
    };
    try {
      // Explicit wins: the flag's scope, not the variable's, reaches the session.
      assert.deepEqual(await settingsFor("explicit-scope", "flag-scope-7"), {
        ENSEMBLE_HOLD_SCOPE: "flag-scope-7",
        [WORKER_MARKER_VARIABLE]: "explicit-scope"
      });
      // No explicit input: the control plane resolves as a bare invocation would.
      assert.deepEqual(await settingsFor("inherited-scope", undefined), {
        ENSEMBLE_HOLD_SCOPE: "lead-session-42",
        [WORKER_MARKER_VARIABLE]: "inherited-scope"
      });
      // The shared scope, resolved by the caller: nothing is delivered, even
      // though this process's own variable names a scope.
      assert.deepEqual(await settingsFor("shared-scope", null), {
        [WORKER_MARKER_VARIABLE]: "shared-scope"
      });
    } finally {
      restoreEnv("ENSEMBLE_HOLD_SCOPE", savedScope);
      restoreEnv("ENSEMBLE_TEST_ROSTER_NAME", savedRoster);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the first dispatch sweeps settings directories whose owning launcher is provably gone and keeps every other", async () => {
  // A launcher killed by SIGKILL or crashed never reaches stop(), so its
  // per-dispatch settings directory outlives it. Each directory carries the
  // launcher's owner evidence beside the settings file; the next control
  // plane's first dispatch removes the ones whose owner is provably gone,
  // under the run manifest's own judgement — a live owner's directory, an
  // unrelated directory, and one with no readable owner record (a
  // concurrent launcher between its mkdtemp and its owner write looks
  // exactly like that) are left exactly as found.
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-settings-sweep-"));
  const tempRoot = path.join(dir, "tmp");
  const proc = path.join(dir, "proc");
  await mkdir(tempRoot);
  await writeProcStat(proc, process.pid, "1111");
  try {
    const stubPath = path.join(dir, "claude-stub.mjs");
    const sessionId = "00000000-0000-4000-8000-000000000014";
    const name = "sweep-probe";
    await writeFile(
      stubPath,
      `#!/usr/bin/env node
        const args = process.argv.slice(2);
        if (args[0] === "agents" && args[1] === "--json") {
          process.stdout.write(JSON.stringify([{
            id: "sweep-1",
            sessionId: ${JSON.stringify(sessionId)},
            name: ${JSON.stringify(name)},
            kind: "background",
            pid: process.pid,
            cwd: ${JSON.stringify(dir)},
            status: "busy",
            state: "working"
          }]));
        }
        process.exit(0);
      `
    );
    await chmod(stubPath, 0o755);
    const host = hostname();
    const leftover = async (basename: string, owner: object | null): Promise<string> => {
      const leftoverDir = path.join(tempRoot, basename);
      await mkdir(leftoverDir, { mode: 0o700 });
      await writeFile(path.join(leftoverDir, "settings.json"), `${JSON.stringify({ env: { [WORKER_MARKER_VARIABLE]: basename } })}\n`);
      if (owner !== null) {
        await writeFile(path.join(leftoverDir, "owner.json"), `${JSON.stringify(owner)}\n`);
      }
      return leftoverDir;
    };
    const deadOwner = await leftover("ensemble-claude-env-dead-aaaaaa", { pid: 999999, start_ticks: "3333", host });
    const reusedPid = await leftover("ensemble-claude-env-reused-bbbbbb", { pid: process.pid, start_ticks: "9999", host });
    const liveOwner = await leftover("ensemble-claude-env-live-cccccc", { pid: process.pid, start_ticks: "1111", host });
    const foreignHost = await leftover("ensemble-claude-env-foreign-dddddd", { pid: 999999, start_ticks: "3333", host: `${host}-elsewhere` });
    const noOwner = await leftover("ensemble-claude-env-legacy-eeeeee", null);
    const unrelated = path.join(tempRoot, "someone-elses-dir");
    await mkdir(unrelated);

    const savedTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = tempRoot;
    try {
      const controlPlane = new DeliveryStubControlPlane({
        claudeBin: stubPath,
        projectsDir: dir,
        dispatchTimeoutMs: 1_000,
        procDir: proc
      });
      const handle = await controlPlane.dispatch({ prompt: "hello", name, cwd: dir });

      const survivors = (await readdir(tempRoot)).sort();
      const ownDir = survivors.find((entry) => entry.startsWith(`ensemble-claude-env-${name}-`));
      assert.ok(ownDir, "this dispatch's own directory exists");
      assert.deepEqual(
        survivors.filter((entry) => entry !== ownDir),
        [path.basename(liveOwner), path.basename(foreignHost), path.basename(noOwner), path.basename(unrelated)].sort(),
        "provably-dead directories go; live, foreign-host, ownerless and unrelated ones stay"
      );
      for (const gone of [deadOwner, reusedPid]) {
        await assert.rejects(access(gone), gone);
      }
      // This dispatch's own directory carries the evidence a later sweep judges by.
      const owner = JSON.parse(await readFile(path.join(tempRoot, ownDir, "owner.json"), "utf8")) as {
        pid: number;
        start_ticks: string | null;
        host: string;
      };
      assert.deepEqual(owner, { pid: process.pid, start_ticks: "1111", host });
      assert.equal((await stat(path.join(tempRoot, ownDir, "owner.json"))).mode & 0o777, 0o600);
      await controlPlane.stop(handle);
      await assert.rejects(access(path.join(tempRoot, ownDir)), "stop() still removes the whole directory");
    } finally {
      restoreEnv("TMPDIR", savedTmpdir);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a declared worker environment rides a per-dispatch settings file to the worker session", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-settings-env-"));
  try {
    const argvPath = path.join(dir, "dispatch-argv.json");
    const settingsCopyPath = path.join(dir, "settings-copy.json");
    const stubPath = path.join(dir, "claude-stub.mjs");
    const sessionId = "00000000-0000-4000-8000-000000000004";
    const name = "settings-env-probe";
    await writeFile(
      stubPath,
      `#!/usr/bin/env node
        import { copyFile, readFile, writeFile } from "node:fs/promises";
        const args = process.argv.slice(2);
        if (args[0] === "--bg") {
          await writeFile(${JSON.stringify(argvPath)}, JSON.stringify(args));
          // The daemon reads the settings file while starting the session;
          // copy it here so the test can inspect content that outlives stop().
          const flag = args.indexOf("--settings");
          if (flag !== -1) {
            await copyFile(args[flag + 1], ${JSON.stringify(settingsCopyPath)});
          }
          process.exit(0);
        }
        if (args[0] === "agents" && args[1] === "--json") {
          // The final capture acknowledges that every observed artefact is complete.
          try { JSON.parse(await readFile(${JSON.stringify(settingsCopyPath)}, "utf8")); }
          catch { process.stdout.write("[]"); process.exit(0); }
          process.stdout.write(JSON.stringify([{
            id: "settings-1",
            sessionId: ${JSON.stringify(sessionId)},
            name: ${JSON.stringify(name)},
            kind: "background",
            pid: process.pid,
            cwd: ${JSON.stringify(dir)},
            status: "busy",
            state: "working"
          }]));
        }
        process.exit(0);
      `
    );
    await chmod(stubPath, 0o755);
    // Force roster reads before capture and with an incomplete artefact.
    assert.deepEqual(JSON.parse(execFileSync(stubPath, ["agents", "--json"], { encoding: "utf8" })), []);
    await writeFile(settingsCopyPath, '{"env":');
    assert.deepEqual(JSON.parse(execFileSync(stubPath, ["agents", "--json"], { encoding: "utf8" })), []);

    const declared = { ANTHROPIC_BASE_URL: "https://declared.example", ANTHROPIC_AUTH_TOKEN: "sentinel-token" };
    const controlPlane = new DeliveryStubControlPlane({
      claudeBin: stubPath,
      projectsDir: dir,
      dispatchTimeoutMs: 1_000,
      workerEnv: declared
    });
    const handle = await controlPlane.dispatch({ prompt: "hello", name, cwd: dir });

    // The flag was passed and the file carried exactly the declared env block
    // plus the dispatch's ownership tag — the harness writes only its own
    // declarations, never a merge of the operator's settings (Claude Code's
    // own additive layering does the merge).
    const dispatchArgv = JSON.parse(await readFile(argvPath, "utf8")) as string[];
    const flagIndex = dispatchArgv.indexOf("--settings");
    assert.notEqual(flagIndex, -1);
    const settingsPath = dispatchArgv[flagIndex + 1]!;
    assert.deepEqual(JSON.parse(await readFile(settingsCopyPath, "utf8")), {
      worktree: { bgIsolation: "none" },
      env: { ...declared, [WORKER_MARKER_VARIABLE]: name }
    });

    // The file holds credentials: private file in a private directory, and it
    // lives exactly as long as the session — present while live, gone on stop().
    const fileMode = (await stat(settingsPath)).mode & 0o777;
    assert.equal(fileMode, 0o600);
    const dirMode = (await stat(path.dirname(settingsPath))).mode & 0o777;
    assert.equal(dirMode, 0o700);
    await controlPlane.stop(handle);
    await assert.rejects(access(settingsPath));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an undeclared worker environment still dispatches with the ownership tag and placement setting", async () => {
  // The settings file is written on every dispatch now: the tag is what lets
  // stop() reap the worker's surviving descendants, and an untagged worker
  // would be an unowned one. With no environment declared, the env block
  // carries only the tag, beside the per-session placement setting.
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-no-settings-"));
  try {
    const argvPath = path.join(dir, "dispatch-argv.json");
    const stubPath = path.join(dir, "claude-stub.mjs");
    const sessionId = "00000000-0000-4000-8000-000000000005";
    const name = "no-settings-probe";
    await writeFile(
      stubPath,
      `#!/usr/bin/env node
        import { writeFile } from "node:fs/promises";
        const args = process.argv.slice(2);
        if (args[0] === "--bg") {
          await writeFile(${JSON.stringify(argvPath)}, JSON.stringify(args));
          process.exit(0);
        }
        if (args[0] === "agents" && args[1] === "--json") {
          process.stdout.write(JSON.stringify([{
            id: "no-settings-1",
            sessionId: ${JSON.stringify(sessionId)},
            name: ${JSON.stringify(name)},
            kind: "background",
            pid: process.pid,
            cwd: ${JSON.stringify(dir)},
            status: "busy",
            state: "working"
          }]));
        }
        process.exit(0);
      `
    );
    await chmod(stubPath, 0o755);

    const controlPlane = new DeliveryStubControlPlane({
      claudeBin: stubPath,
      projectsDir: dir,
      dispatchTimeoutMs: 1_000
    });
    await controlPlane.dispatch({ prompt: "hello", name, cwd: dir });

    const dispatchArgv = JSON.parse(await readFile(argvPath, "utf8")) as string[];
    const flagIndex = dispatchArgv.indexOf("--settings");
    assert.notEqual(flagIndex, -1);
    assert.deepEqual(JSON.parse(await readFile(dispatchArgv[flagIndex + 1]!, "utf8")), {
      worktree: { bgIsolation: "none" },
      env: { [WORKER_MARKER_VARIABLE]: name }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a strip's deny rules and removal variables join the per-dispatch settings file", async () => {
  // Capability stripping rides the same single-purpose file as the
  // worker environment: deny rules union additively across settings layers
  // and beat every allow, so carrying only this dispatch's rules never
  // touches the operator's own permission configuration. A removal
  // variable lands over the declared worker environment, so a declaration
  // cannot give a stripped worker the tool back.
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-deny-rules-"));
  try {
    const argvPath = path.join(dir, "dispatch-argv.json");
    const stubPath = path.join(dir, "claude-stub.mjs");
    const sessionId = "00000000-0000-4000-8000-000000000014";
    const name = "deny-rules-probe";
    await writeFile(
      stubPath,
      `#!/usr/bin/env node
        import { writeFile } from "node:fs/promises";
        const args = process.argv.slice(2);
        if (args[0] === "--bg") {
          await writeFile(${JSON.stringify(argvPath)}, JSON.stringify(args));
          process.exit(0);
        }
        if (args[0] === "agents" && args[1] === "--json") {
          process.stdout.write(JSON.stringify([{
            id: "deny-rules-1",
            sessionId: ${JSON.stringify(sessionId)},
            name: ${JSON.stringify(name)},
            kind: "background",
            pid: process.pid,
            cwd: ${JSON.stringify(dir)},
            status: "busy",
            state: "working"
          }]));
        }
        process.exit(0);
      `
    );
    await chmod(stubPath, 0o755);

    const controlPlane = new DeliveryStubControlPlane({
      claudeBin: stubPath,
      projectsDir: dir,
      dispatchTimeoutMs: 1_000,
      workerEnv: { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "" }
    });
    await controlPlane.dispatch({
      prompt: "hello",
      name,
      cwd: dir,
      permissionDenyRules: ["Skill", "Task", "Agent", "ListAgents", "SendMessage", "Workflow", "advisor"],
      settingsEnv: { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1" }
    });

    const dispatchArgv = JSON.parse(await readFile(argvPath, "utf8")) as string[];
    const flagIndex = dispatchArgv.indexOf("--settings");
    assert.notEqual(flagIndex, -1);
    assert.deepEqual(JSON.parse(await readFile(dispatchArgv[flagIndex + 1]!, "utf8")), {
      worktree: { bgIsolation: "none" },
      env: { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1", [WORKER_MARKER_VARIABLE]: name },
      permissions: { deny: ["Skill", "Task", "Agent", "ListAgents", "SendMessage", "Workflow", "advisor"] }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stop reaps a surviving process tagged with the dispatch's marker", async (context) => {
  // The failure this closes: descendants of a daemon-hosted worker reparent
  // to the user session when the worker dies, and nothing in the harness
  // could reach them. The tag inherits through every spawn, so stop() can.
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-reap-"));
  try {
    const stubPath = path.join(dir, "claude-stub.mjs");
    const sessionId = "00000000-0000-4000-8000-000000000006";
    // stop() looks for the tag across the whole machine, so it is this run's alone.
    const name = path.basename(dir);
    await writeFile(
      stubPath,
      `#!/usr/bin/env node
        const args = process.argv.slice(2);
        if (args[0] === "agents" && args[1] === "--json") {
          process.stdout.write(JSON.stringify([{
            id: "reap-1",
            sessionId: ${JSON.stringify(sessionId)},
            name: ${JSON.stringify(name)},
            kind: "background",
            pid: process.pid,
            cwd: ${JSON.stringify(dir)},
            status: "busy",
            state: "working"
          }]));
        }
        process.exit(0);
      `
    );
    await chmod(stubPath, 0o755);

    // Two descendants as the worker would have left them: alive, and
    // carrying the dispatch tag they inherited through the settings-file env
    // block. The second ignores SIGTERM, so it exercises the escalation —
    // which must re-establish identity by re-scan (a pid can be reused
    // during the grace period) before SIGKILL.
    const straggler = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      env: hermeticEstateEnvironment({ [WORKER_MARKER_VARIABLE]: name }),
      stdio: "ignore"
    });
    const readyPath = path.join(dir, "stubborn-ready");
    const stubborn = spawn(
      process.execPath,
      [
        "-e",
        `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); require("node:fs").writeFileSync(${JSON.stringify(readyPath)}, "ready");`
      ],
      {
        env: hermeticEstateEnvironment({ [WORKER_MARKER_VARIABLE]: name }),
        stdio: "ignore"
      }
    );
    const exited = new Promise<void>((resolve) => straggler.once("exit", () => resolve()));
    const stubbornExited = new Promise<void>((resolve) => stubborn.once("exit", () => resolve()));
    context.after(async () => {
      straggler.kill("SIGKILL");
      stubborn.kill("SIGKILL");
      await Promise.all([exited, stubbornExited]);
    });
    await new Promise<void>((resolve) => straggler.once("spawn", () => resolve()));
    // The child publishes this marker after installing its TERM handler.
    // Exhausting the hang guard must fail here, before stop() can send TERM.
    await waitForCondition(
      async () => (await readFile(readyPath, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      })) === "ready",
      "the surviving process to install its SIGTERM handler",
      60_000,
      25
    );

    const controlPlane = new DeliveryStubControlPlane({
      claudeBin: stubPath,
      projectsDir: dir,
      dispatchTimeoutMs: 1_000,
      reapGraceMs: 100
    });
    const handle = await controlPlane.dispatch({ prompt: "hello", name, cwd: dir });
    await controlPlane.stop(handle);

    await exited;
    await stubbornExited;
    assert.equal(straggler.exitCode === null ? straggler.signalCode : straggler.exitCode, "SIGTERM");
    assert.equal(stubborn.signalCode, "SIGKILL");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * A tmux stub's view of its own invocation. The valve names its private
 * server before every command (`-S <socket>`, plus `-f <config>` when it
 * starts the server), so a stub strips those global options to read the
 * command itself as `command`.
 */
const TMUX_STUB_COMMAND = `
  const command = process.argv.slice(2);
  while (command[0] === "-S" || command[0] === "-f") command.splice(0, 2);
`;


test("every launched claude child sees the workspace declared sandboxed, above a machine declaration, and the settings file never carries it", async () => {
  // The declaration is what lifts Claude Code's trust gate for a scratch
  // directory, a sibling checkout, or a worktree, so it must reach the
  // dispatching process whatever the parent environment says — and it is
  // harness bookkeeping, not worker configuration, so the per-dispatch
  // settings file (the worker session's surface) carries only the declared
  // environment and the ownership tag.
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-sandboxed-"));
  try {
    const sessionId = "00000000-0000-4000-8000-000000000021";
    const stubPath = path.join(dir, "claude-stub.mjs");
    // Every invocation — dispatch, roster query, stop, rm — appends what it
    // saw, so the assertion covers each child the control plane launches
    // and not only the dispatch.
    await writeFile(
      stubPath,
      `#!/usr/bin/env node
        import { appendFile, readFile, writeFile } from "node:fs/promises";
        const args = process.argv.slice(2);
        const probe = process.env.ENSEMBLE_TEST_ROSTER_NAME;
        await appendFile(${JSON.stringify(dir)} + "/children-" + probe + ".jsonl", JSON.stringify({
          child: args[0],
          sandboxed: process.env[${JSON.stringify(SANDBOXED_WORKSPACE_VARIABLE)}] ?? null
        }) + "\\n");
        if (args[0] === "--bg") {
          const settings = await readFile(args[args.indexOf("--settings") + 1], "utf8");
          await writeFile(${JSON.stringify(dir)} + "/observed-" + probe + ".json", JSON.stringify({
            settings: JSON.parse(settings)
          }));
          process.exit(0);
        }
        if (args[0] === "agents" && args[1] === "--json") {
          // The final capture acknowledges that every observed artefact is complete.
          try { JSON.parse(await readFile(${JSON.stringify(dir)} + "/observed-" + probe + ".json", "utf8")); }
          catch { process.stdout.write("[]"); process.exit(0); }
          process.stdout.write(JSON.stringify([{
            id: "sandboxed-1",
            sessionId: ${JSON.stringify(sessionId)},
            name: probe,
            kind: "background",
            pid: process.pid,
            cwd: ${JSON.stringify(dir)},
            status: "busy",
            state: "working"
          }]));
        }
        process.exit(0);
      `
    );
    await chmod(stubPath, 0o755);

    const observe = async (name: string, workerEnv: Record<string, string>) => {
      process.env.ENSEMBLE_TEST_ROSTER_NAME = name;
      // Force roster reads before capture and with an incomplete artefact.
      assert.deepEqual(JSON.parse(execFileSync(stubPath, ["agents", "--json"], { encoding: "utf8" })), []);
      await writeFile(path.join(dir, `observed-${name}.json`), '{"env":');
      assert.deepEqual(JSON.parse(execFileSync(stubPath, ["agents", "--json"], { encoding: "utf8" })), []);
      // Keep direct fixture probes out of the control-plane child observations.
      await rm(path.join(dir, `children-${name}.jsonl`));
      const controlPlane = new DeliveryStubControlPlane({ claudeBin: stubPath, projectsDir: dir, dispatchTimeoutMs: 1_000, workerEnv });
      const handle = await controlPlane.dispatch({ prompt: "hello", name, cwd: dir });
      await controlPlane.stop(handle);
      const children = (await readFile(path.join(dir, `children-${name}.jsonl`), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { child: string; sandboxed: string | null });
      const settings = JSON.parse(await readFile(path.join(dir, `observed-${name}.json`), "utf8")) as {
        settings: { env: Record<string, string> };
      };
      return { children, settings: settings.settings };
    };
    // The parent deliberately does not carry the variable: the declaration
    // must be the harness's, not an inheritance the test happened to have.
    const savedSandboxed = process.env[SANDBOXED_WORKSPACE_VARIABLE];
    const savedRosterName = process.env.ENSEMBLE_TEST_ROSTER_NAME;
    delete process.env[SANDBOXED_WORKSPACE_VARIABLE];
    try {
      const plain = await observe("sandboxed-plain", { ANTHROPIC_BASE_URL: "https://declared.example" });
      // Dispatch, the roster queries around it, stop, and rm all saw the
      // declaration — and nothing the control plane launched went without it.
      const seen = new Set(plain.children.map((child) => child.child));
      for (const child of ["--bg", "agents", "stop", "rm"]) {
        assert.ok(seen.has(child), `the control plane launched no '${child}' child`);
      }
      for (const child of plain.children) {
        assert.equal(child.sandboxed, "1", `the '${child.child}' child did not see the declaration`);
      }
      assert.deepEqual(plain.settings.env, {
        ANTHROPIC_BASE_URL: "https://declared.example",
        [WORKER_MARKER_VARIABLE]: "sandboxed-plain"
      });

      // A machine declaration of the same name does not switch the lift off:
      // bookkeeping lands last, as the ownership tag does.
      const overridden = await observe("sandboxed-overridden", { [SANDBOXED_WORKSPACE_VARIABLE]: "0" });
      assert.ok(overridden.children.every((child) => child.sandboxed === "1"));
    } finally {
      restoreEnv(SANDBOXED_WORKSPACE_VARIABLE, savedSandboxed);
      restoreEnv("ENSEMBLE_TEST_ROSTER_NAME", savedRosterName);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** Real helper execution behind a scripted terminal and native transcript. */
async function installValveStubs(dir: string, mode = "exact") {
  const claude = path.join(dir, "claude stub.mjs");
  const tmux = path.join(dir, "tmux-stub.mjs");
  const project = path.join(dir, "project");
  await mkdir(project);
  const transcript = path.join(project, "valve-session.jsonl");
  // A matching old row must never acknowledge a new delivery.
  await writeFile(transcript, JSON.stringify({ type: "user", message: { content: "old" } }) + "\n");
  const dialog = path.join(dir, "dialog-open");
  if (mode.startsWith("blocked")) await writeFile(dialog, "");
  // The name tags the session's processes, so one test's are never another's.
  const handleName = path.basename(dir);
  const handle = { id: "valve-1", sessionId: "valve-session", name: handleName, cwd: dir };
  await writeFile(path.join(dir, "vi"), `#!/bin/sh\n${mode === "other-editor" ? "trap '' TERM\n" : ""}while :; do sleep 0.1; done\n`, { mode: 0o755 });
  const sessionPid = path.join(dir, "session.pid");
  await writeFile(claude, `#!/usr/bin/env node
    import { existsSync, readFileSync } from "node:fs";
    if (process.argv[2] === "agents") process.stdout.write(JSON.stringify([
      { ...${JSON.stringify({ ...handle, kind: "background" })},
        state: existsSync(${JSON.stringify(dialog)}) || ${JSON.stringify(mode)} === "empty" ? "blocked" : "working",
        status: existsSync(${JSON.stringify(dialog)}) ? "waiting" : "idle",
        waitingFor: existsSync(${JSON.stringify(dialog)}) ? "input needed" : undefined,
        pid: existsSync(${JSON.stringify(sessionPid)}) ? Number(readFileSync(${JSON.stringify(sessionPid)}, "utf8")) : process.pid }
    ]));
  `, { mode: 0o755 });
  await writeFile(tmux, `#!/usr/bin/env node
    import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
    import { execFileSync, spawn } from "node:child_process";
    import path from "node:path";
    ${TMUX_STUB_COMMAND}
    const root = path.dirname(process.argv[3]);
    const state = path.join(root, "test-state.json");
    const target = path.join(root, "edited.txt");
    const mode = ${JSON.stringify(mode)};
    // The recording of the terminal is no step of the delivery, so it is not
    // listed as one. tmux undoubles '#' and '%' before the shell sees them.
    const recorder = path.join(root, "test-recorder.sh");
    if (command[0] === "pipe-pane") {
      writeFileSync(recorder, command.at(-1).replaceAll("##", "#").replaceAll("%%", "%"));
    }
    const draw = text => execFileSync("sh", ["-c", readFileSync(recorder, "utf8")], { input: text });
    const attached = existsSync(state) ? JSON.parse(readFileSync(state, "utf8")).attachments : 0;
    // A notice as Claude Code 2.1.357 draws it without colour. It shows no
    // second copy while one is up, so a new attachment's first drawing can be
    // the only one that carries it.
    const unstartable = "\\x1b[H\\r\\x1b[2C\\x1b[19BCouldn't\\x1b[12Gopen\\x1b[17GDangling:\\x1b[27GENOENT: no such file or directory, posix_spawn '/bin\u2026\\x1b[24;1H";
    const missing = "\\x1b[H\\r\\x1b[5C\\x1b[19BCouldn't\\x1b[15Gopen\\x1b[20GCode-missing:\\x1b[34GExecutable\\x1b[45Gnot\\x1b[49Gfound\\x1b[55Gin\\x1b[58G$PATH: \\"code-missing\\"\\x1b[24;1H";
    const unconfigured = "\\x1b[H\\r\\x1b[30C\\x1b[19BNo\\x1b[34Geditor\\x1b[41Gis\\x1b[44Gconfigured.\\x1b[56GSet\\x1b[60G$EDITOR or $VISUAL.\\x1b[1B\u2500\u2500";
    if (command[0] === "pipe-pane") {
      if (attached === 2 && mode === "editor-unstartable") draw(unstartable);
      if (attached === 2 && mode === "window-editor-missing") draw(missing);
      if (attached === 2 && mode.startsWith("no-editor")) draw(unconfigured);
      process.exit(0);
    }
    // The line as Claude Code 2.1.357 draws it on lending the terminal, and
    // as it draws it on taking the terminal back with colour and without.
    // An editor with a window of its own is not lent the terminal, and the
    // line is drawn for it only once.
    const waiting = "                     Save and close the editor to continue\u2026\\x1b[K\\r\\x1b[1B\u2500\u2500\u2500\u2500\\x1b[24;1H\\x1b[?1004l";
    const lent = waiting + "\\x1b[?2004l\\x1b[0m\\x1b[?25h";
    const prompt = "\\x1b[?1004h\\x1b[H\\r\\x1b[60C\\x1b[19B\u25d0\\x1b[63Gmedium\\r\\x1b[1B\u2500\u2500\u2500\u2500\\r\\x1b[1B\u276f\u00a0\\x1b[7m \\x1b[27m\\x1b[K";
    const cleared = "\\x1b[?1049h\\x1b[2J\\x1b[H";
    const back = cleared + "\\x1b[21C\\x1b[1B\\x1b[38;5;248m\\x1b[3mSave and close the editor to continue\u2026" + prompt;
    const colourlessBack = cleared + "\\x1b[21C\\x1b[1BSave\\x1b[27Gand\\x1b[31Gclose\\x1b[37Gthe\\x1b[41Geditor\\x1b[48Gto\\x1b[51Gcontinue\u2026" + prompt;
    appendFileSync(${JSON.stringify(path.join(dir, "calls.jsonl"))}, JSON.stringify({
      argv: process.argv.slice(2), env: {
        base: process.env.ANTHROPIC_BASE_URL, token: process.env.ANTHROPIC_AUTH_TOKEN,
        sandboxed: process.env.CLAUDE_CODE_SANDBOXED
      }
    }) + "\\n");
    const step = command[0] === "new-session" ? "attach" : command.at(-1);
    if (mode === step) { console.error("delivery refused"); process.exit(1); }
    if (command[0] === "new-session") {
      const attachments = (existsSync(state) ? JSON.parse(readFileSync(state, "utf8")).attachments : 0) + 1;
      writeFileSync(state, JSON.stringify({ editor: process.env.VISUAL, attachments }));
    }
    if (command[0] === "capture-pane") {
      if (mode === "editor-missing-pane-gone") {
        console.error("no server running");
        process.exit(1);
      }
      console.log(mode === "window-draft" ? "     Save and close the editor to continue\u2026" : "Input needed");
    }
    // Claude Code taking its prompt somewhere other than the valve's helper.
    if (step === "C-g" && (mode === "editor-unstartable" || (mode === "brief-editor-once" && JSON.parse(readFileSync(state, "utf8")).attachments === 1))) {
      draw(lent + (mode === "brief-editor-once" ? colourlessBack : back));
      process.exit(0);
    }
    if (step === "C-g" && mode.startsWith("no-editor") && attached === 1) draw(unconfigured);
    if (step === "C-g" && mode === "no-editor-once" && attached === 2) {
      // The helper is slow to start while the first attachment's notice shows.
      draw(lent);
      const { editor } = JSON.parse(readFileSync(state, "utf8"));
      spawn("sh", ["-c", 'sleep 3; exec "$0" "$1"', editor, target], { detached: true, stdio: "ignore" }).unref();
      process.exit(0);
    }
    if (step === "C-g" && (mode === "window-editor-missing" || (mode === "window-editor-once" && attached === 1))) {
      draw(waiting + prompt);
      process.exit(0);
    }
    if (step === "C-g" && mode === "wrapped-editor") {
      draw(lent);
      writeFileSync(${JSON.stringify(path.join(dir, "open-editor"))}, "");
      process.exit(0);
    }
    const launch = ${JSON.stringify(path.join(dir, "launch.json"))};
    const launched = existsSync(launch) ? JSON.parse(readFileSync(launch, "utf8")) : null;
    if (step === "C-g" && launched?.model !== "fallback" && (mode.startsWith("no-editor") || mode === "other-editor" ||
      (mode === "other-editor-once" && JSON.parse(readFileSync(state, "utf8")).attachments === 1))) {
      if (!mode.startsWith("no-editor")) spawn(${JSON.stringify(path.join(dir, "vi"))}, ["+1", ${JSON.stringify(path.join(dir, "claude-prompt-0b1c-2d.md"))}], {
        detached: true, stdio: "ignore", env: { ...process.env, [${JSON.stringify(WORKER_MARKER_VARIABLE)}]: launched?.name ?? ${JSON.stringify(handleName)} }
      }).unref();
      process.exit(0);
    }
    if ((step === "Escape" && mode !== "blocked-late") || (step === "kill-server" && mode === "blocked-late")) rmSync(${JSON.stringify(dialog)}, { force: true });
    if (step === "C-g" && mode !== "editor-missing-pane-gone" && !existsSync(${JSON.stringify(dialog)})) {
      const { editor } = JSON.parse(readFileSync(state, "utf8"));
      const [file, ...args] = editor.split(" ");
      execFileSync(file, [...args, target]);
      draw(lent + back);
      appendFileSync(${JSON.stringify(path.join(dir, "copied.jsonl"))}, JSON.stringify({
        text: readFileSync(target, "utf8"), mode: statSync(path.join(root, "prompt.txt")).mode & 0o777,
        editorMode: statSync(path.join(root, "editor.cjs")).mode & 0o777, root
      }) + "\\n");
    }
    // An Enter that Claude Code is slow to handle leaves the prompt as it was
    // until it has been looked at once.
    const clean = () => writeFileSync(target, readFileSync(target, "utf8").replaceAll("\u200b", ""));
    if (step === "C-g" && mode === "kept-late" && existsSync(path.join(root, "entered"))) clean();
    if (step === "Enter" && mode.startsWith("kept")) {
      writeFileSync(path.join(root, "entered"), "");
      if (mode === "kept") clean();
    } else if (step === "Enter") {
      const text = readFileSync(target, "utf8");
      writeFileSync(target, "");
      if ((mode === "notification" || mode === "notification-missing")) appendFileSync(${JSON.stringify(transcript)}, JSON.stringify({
        type: "user", origin: { kind: "task-notification" }, message: { content: "<task-notification>background task complete</task-notification>" }
      }) + "\\n");
      const row = (mode === "missing" || mode === "notification-missing") ? { type: "assistant", message: { content: "unrelated" } } :
        { type: "user", message: { content: mode === "mismatch" ? text + "changed" : text } };
      appendFileSync(${JSON.stringify(transcript)}, JSON.stringify(row) + "\\n");
    }
  `, { mode: 0o755 });
  return { claude, tmux, handle, transcript };
}

for (const mode of ["blocked", "blocked-late", "empty"] as const) {
  test(`reply valve cancels native input before opening the editor: ${mode}`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-blocked-"));
    try {
      const stub = await installValveStubs(dir, mode);
      const control = new ClaudeCliControlPlane({
        claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir,
        valveAttachSettleMs: 0, valveDeliveryTimeoutMs: 200
      });
      // The valve types the caller's closed-input text only when it closed
      // a request itself, and reports the request it closed.
      const result = await control.steer(stub.handle, "old", { onInputClosed: (closed) => `closed: ${closed}` });
      const calls = (await readFile(path.join(dir, "calls.jsonl"), "utf8")).trim().split("\n")
        .map(line => JSON.parse(line) as { argv: string[] });
      const keys = calls.slice(1).map(call => call.argv.at(-1));
      if (mode !== "blocked-late") {
        assert.deepEqual(result, mode === "blocked" ? { submitted: true, closedInput: "input needed" } : { submitted: true });
        assert.deepEqual(keys, [...(mode === "blocked" ? ["Escape"] : []), "C-g", "Enter", "kill-server"]);
        const rows = (await readFile(stub.transcript, "utf8")).trim().split("\n");
        assert.equal(JSON.parse(rows.at(-1)!).message.content, mode === "blocked" ? "closed: input needed" : "old");
      } else {
        assert.equal(result.submitted, false);
        assert.equal(result.closedInput, "input needed", "Escape reached the dialog before the roster cleared");
        await assert.rejects(access(path.join(dir, "dialog-open")), { code: "ENOENT" });
        if (!result.submitted) assert.match(result.reason, /blocked input did not clear within 200ms; pane showed: Input needed/);
        assert.deepEqual(keys, ["Escape", "ensemble-valve-valve-1-1", "kill-server"]);
        assert.deepEqual(calls.at(-2)?.argv.slice(2), ["capture-pane", "-p", "-t", "ensemble-valve-valve-1-1"]);
      }
      await assert.rejects(access(path.dirname(calls[0]!.argv[1]!)));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

for (const mode of ["kept", "kept-late"] as const) {
  test(`a message Claude Code cleaned and kept in its prompt was not submitted, and is cleared from it: ${mode}`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-kept-"));
    try {
      const stub = await installValveStubs(dir, mode);
      const control = new ClaudeCliControlPlane({
        claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0, valveDeliveryTimeoutMs: 3_000
      });
      const outcome = await control.steer(stub.handle, "zero\u200bwidth");
      assert.equal(outcome.submitted, false);
      assert.equal(outcome.submitted ? undefined : outcome.keptText, "zerowidth");
      const looks = (await readFile(path.join(dir, "copied.jsonl"), "utf8")).trim().split("\n")
        .map(line => (JSON.parse(line) as { text: string }).text);
      assert.deepEqual(looks, ["zero\u200bwidth", ...(mode === "kept" ? ["zerowidth"] : ["zero\u200bwidth", "zerowidth"]), ""]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

for (const text of ["zero\u200bwidth", "plain"]) {
  test(`a submitted message is reported so, its prompt looked at only for an unseen character: ${JSON.stringify(text)}`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-looked-"));
    try {
      const stub = await installValveStubs(dir);
      const control = new ClaudeCliControlPlane({
        claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0, valveDeliveryTimeoutMs: 1_000
      });
      assert.deepEqual(await control.steer(stub.handle, text), { submitted: true });
      const keys = (await readFile(path.join(dir, "calls.jsonl"), "utf8")).trim().split("\n")
        .map(line => (JSON.parse(line) as { argv: string[] }).argv.at(-1)).slice(1);
      assert.deepEqual(keys, ["C-g", "Enter", ...(text === "plain" ? [] : ["C-g"]), "kill-server"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

for (const mode of ["attach", "C-g", "Enter", "editor-missing-pane-gone"] as const) {
  test(`reply valve reports ${mode} failure and removes its private files`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-failure-"));
    try {
      const stub = await installValveStubs(dir, mode);
      const control = new ClaudeCliControlPlane({
        claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir,
        valveAttachSettleMs: 0, valveDeliveryTimeoutMs: 50
      });
      const result = await control.steer(stub.handle, "old");
      assert.equal(result.submitted, false);
      if (!result.submitted) {
        assert.match(result.reason, mode === "editor-missing-pane-gone"
          ? /prompt editor did not finish copying within 50ms; pane capture failed: no server running; an editor other than the one Ensemble set ends this way too/
          : /delivery refused/);
      }
      const calls = (await readFile(path.join(dir, "calls.jsonl"), "utf8")).trim().split("\n")
        .map(line => JSON.parse(line) as { argv: string[] });
      assert.equal(calls.at(-1)?.argv.at(-1), "kill-server");
      await assert.rejects(access(path.dirname(calls[0]!.argv[1]!)));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

/** A script's command line as a refusal quotes it: cut to a bound, which a long temporary directory passes on its own. */
const quotedCommand = (...argv: string[]): string => `(${boundedEvidence(["/bin/sh", ...argv].join(" "), 200)})`;
const openDraftAccount = (...argv: string[]): string =>
  `an editor is already open on the session's prompt ${quotedCommand(...argv)}; Ensemble left it open and typed nothing. Closing it lets the message through`;

test("a prompt Claude Code opens in another editor is taken back by attaching again, and an earlier draft is left open", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-other-editor-"));
  let draft: ReturnType<typeof spawn> | undefined;
  try {
    const stub = await installValveStubs(dir, "other-editor-once");
    draft = spawn(path.join(dir, "vi"), ["+1", path.join(dir, "claude-prompt-draft.md")], {
      stdio: "ignore", env: { ...process.env, [WORKER_MARKER_VARIABLE]: stub.handle.name }
    });
    const drafting = draft;
    await waitForCondition(async () => (await processesNaming(path.join(dir, "claude-prompt-draft.md"))).length > 0, "the draft's editor did not start");
    const control = new ClaudeCliControlPlane({
      claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0
    });
    const started = Date.now();
    assert.deepEqual(await control.steer(stub.handle, "whole turn"), { submitted: true });
    assert.ok(Date.now() - started < 15_000, "the valve waited out its delivery bound");
    const rows = (await readFile(stub.transcript, "utf8")).trim().split("\n");
    assert.equal(JSON.parse(rows.at(-1)!).message.content, "whole turn");
    const calls = (await readFile(path.join(dir, "calls.jsonl"), "utf8")).trim().split("\n")
      .map(line => (JSON.parse(line) as { argv: string[] }).argv);
    assert.deepEqual(calls.map(argv => argv.includes("new-session") ? "attach" : argv.includes("capture-pane") ? "read-screen" : argv.at(-1)),
      ["attach", "read-screen", "C-g", "kill-server", "attach", "C-g", "Enter", "kill-server"]);
    assert.deepEqual(await processesNaming(path.join(dir, "claude-prompt-0b1c-2d.md")), [], "the other editor was left running");
    assert.equal(drafting.exitCode ?? drafting.signalCode, null, "an editor open before the delivery was closed");
  } finally {
    draft?.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});

test("a window editor somebody has open on the prompt is named at once, before any key is sent", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-window-draft-"));
  let draft: ReturnType<typeof spawn> | undefined;
  try {
    const stub = await installValveStubs(dir, "window-draft");
    draft = spawn(path.join(dir, "vi"), ["+1", path.join(dir, "claude-prompt-draft.md")], {
      stdio: "ignore", env: { ...process.env, [WORKER_MARKER_VARIABLE]: stub.handle.name }
    });
    const drafting = draft;
    await waitForCondition(async () => (await processesNaming(path.join(dir, "claude-prompt-draft.md"))).length > 0, "the draft's editor did not start");
    const control = new ClaudeCliControlPlane({
      claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0
    });
    const started = Date.now();
    const result = await control.steer(stub.handle, "never submitted");
    assert.ok(Date.now() - started < 15_000, "the valve waited out its delivery bound");
    assert.ok(!result.submitted);
    assert.equal(result.otherEditor, true);
    assert.equal(result.reason, openDraftAccount(path.join(dir, "vi"), "+1", path.join(dir, "claude-prompt-draft.md")));
    const calls = (await readFile(path.join(dir, "calls.jsonl"), "utf8")).trim().split("\n")
      .map(line => (JSON.parse(line) as { argv: string[] }).argv);
    assert.ok(calls.every(argv => !argv.includes("send-keys")), "keys were sent at somebody's draft");
    assert.equal(drafting.exitCode ?? drafting.signalCode, null, "somebody's editor was closed");
  } finally {
    draft?.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});

for (const [mode, account] of [
  ["other-editor", /^Claude Code opened an editor other than the one Ensemble set for the prompt \(.*\), and did so again .*restarting Claude Code's daemon cleared it/],
  ["editor-unstartable", /^Claude Code came back from its prompt editor without the one Ensemble set having run \(it said: Couldn't open Dangling: ENOENT: .*\), and did so again .*restarting Claude Code's daemon cleared it/],
  ["window-editor-missing", /^Claude Code came back from its prompt editor without the one Ensemble set having run \(it said: Couldn't open Code-missing: Executable not found in \$PATH: "code-missing"\), and did so again .*restarting Claude Code's daemon cleared it/],
  ["no-editor", /^Claude Code found no prompt editor to open, although Ensemble had set one, and did so again .*restarting Claude Code's daemon cleared it/]
] as const) {
  test(`a prompt that never reaches the copy helper is refused as such before the delivery bound: ${mode}`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-no-helper-"));
    try {
      const stub = await installValveStubs(dir, mode);
      const control = new ClaudeCliControlPlane({
        claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0, reapGraceMs: 200
      });
      const started = Date.now();
      const result = await control.steer(stub.handle, "never submitted");
      assert.ok(Date.now() - started < 15_000, "the valve waited out its delivery bound");
      assert.ok(!result.submitted);
      assert.equal(result.otherEditor, true);
      assert.match(result.reason, account);
      if (mode === "other-editor") {
        assert.ok(result.reason.includes(quotedCommand(path.join(dir, "vi"), "+1", path.join(dir, "claude-prompt-0b1c-2d.md"))), result.reason);
      }
      assert.deepEqual(await processesNaming(path.join(dir, "claude-prompt-0b1c-2d.md")), [], "the other editor was left running");
      assert.doesNotMatch(await readFile(stub.transcript, "utf8"), /never submitted/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

for (const mode of ["brief-editor-once", "window-editor-once"] as const) test(`a prompt whose editor came and went is taken back by attaching again: ${mode}`, async () => {
  // Seen from the terminal alone: no process can be read here. The socket
  // path is one tmux would rewrite as a format and a date.
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-brief-editor-"));
  const saved = process.env.TMUX_TMPDIR;
  try {
    process.env.TMUX_TMPDIR = path.join(dir, "it's-#S-%Y");
    await mkdir(process.env.TMUX_TMPDIR);
    const stub = await installValveStubs(dir, mode);
    const control = new ClaudeCliControlPlane({
      claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0, procDir: path.join(dir, "no-proc")
    });
    const started = Date.now();
    assert.deepEqual(await control.steer(stub.handle, "whole turn"), { submitted: true });
    assert.ok(Date.now() - started < 15_000, "the valve waited out its delivery bound");
    const calls = (await readFile(path.join(dir, "calls.jsonl"), "utf8")).trim().split("\n")
      .map(line => (JSON.parse(line) as { argv: string[] }).argv);
    assert.deepEqual(calls.map(argv => argv.includes("new-session") ? "attach" : argv.at(-1)),
      ["attach", "C-g", "kill-server", "attach", "C-g", "Enter", "kill-server"]);
    assert.ok(calls[0]![1]!.startsWith(process.env.TMUX_TMPDIR), "the delivery did not use the directory under test");
  } finally {
    restoreEnv("TMUX_TMPDIR", saved);
    await rm(dir, { recursive: true, force: true });
  }
});

test("a notice left from the first attachment does not condemn a copy helper that is slow to start", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-slow-helper-"));
  try {
    const stub = await installValveStubs(dir, "no-editor-once");
    const control = new ClaudeCliControlPlane({ claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0 });
    assert.deepEqual(await control.steer(stub.handle, "whole turn"), { submitted: true });
    const rows = (await readFile(stub.transcript, "utf8")).trim().split("\n");
    assert.equal(JSON.parse(rows.at(-1)!).message.content, "whole turn");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("an editor that hides the prompt file is known by the session's terminal, and nothing else on the session is closed", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-wrapped-editor-"));
  let session: ReturnType<typeof spawn> | undefined;
  try {
    const stub = await installValveStubs(dir, "wrapped-editor");
    // A session on a terminal of its own, with a tool of the worker's beside
    // the editors it opens: the tool does not read the terminal.
    const sleeper = path.join(dir, "sleeper");
    await writeFile(sleeper, "#!/bin/sh\nwhile :; do sleep 0.1; done\n", { mode: 0o755 });
    const body = path.join(dir, "session.mjs");
    await writeFile(body, `
      import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
      import { spawn } from "node:child_process";
      spawn(${JSON.stringify(sleeper)}, ["worker-tool"], { stdio: "ignore" });
      setInterval(() => {
        if (!existsSync(${JSON.stringify(path.join(dir, "open-editor"))})) return;
        rmSync(${JSON.stringify(path.join(dir, "open-editor"))});
        spawn(${JSON.stringify(sleeper)}, ["wrapped-editor"], { stdio: "inherit" });
      }, 20);
      writeFileSync(${JSON.stringify(path.join(dir, "session.pid.part"))}, String(process.pid));
      renameSync(${JSON.stringify(path.join(dir, "session.pid.part"))}, ${JSON.stringify(path.join(dir, "session.pid"))});
    `);
    session = spawn("script", ["-qefc", `exec '${process.execPath}' '${body}'`, "/dev/null"], { stdio: ["pipe", "ignore", "ignore"] });
    await waitForCondition(() => fileExists(path.join(dir, "session.pid")), "the session did not start");
    await waitForCondition(async () => (await processesNaming(`${sleeper}\0worker-tool`)).length > 0, "the worker's tool did not start");
    const control = new ClaudeCliControlPlane({
      claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0, reapGraceMs: 200
    });
    const started = Date.now();
    const result = await control.steer(stub.handle, "never submitted");
    assert.ok(Date.now() - started < 15_000, "the valve waited out its delivery bound");
    assert.ok(!result.submitted);
    assert.equal(result.otherEditor, true);
    assert.ok(result.reason.startsWith(
      `Claude Code opened an editor other than the one Ensemble set for the prompt ${quotedCommand(sleeper, "wrapped-editor")}, and did so again`), result.reason);
    assert.deepEqual(await processesNaming(`${sleeper}\0wrapped-editor`), [], "the other editor was left running");
    assert.equal((await processesNaming(`${sleeper}\0worker-tool`)).length, 1, "the worker's own tool was closed");
    assert.equal(session.exitCode ?? session.signalCode, null, "the session was closed");
  } finally {
    for (const pid of await processesNaming(path.join(dir, "sleeper"))) process.kill(pid, "SIGKILL");
    session?.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});

test("an editor somebody has open in the session's terminal is named at once, without attaching to it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-terminal-draft-"));
  let session: ReturnType<typeof spawn> | undefined;
  try {
    const stub = await installValveStubs(dir);
    // A session whose own terminal is lent to vi, as Ctrl+G at an attached
    // terminal leaves it.
    const vi = path.join(dir, "vi");
    await writeFile(vi, "#!/bin/sh\nwhile :; do sleep 0.1; done\n", { mode: 0o755 });
    const body = path.join(dir, "session.mjs");
    await writeFile(body, `
      import { renameSync, writeFileSync } from "node:fs";
      import { spawn } from "node:child_process";
      spawn(${JSON.stringify(vi)}, ["claude-prompt-draft.md"], { stdio: "inherit" });
      setInterval(() => {}, 1000);
      writeFileSync(${JSON.stringify(path.join(dir, "session.pid.part"))}, String(process.pid));
      renameSync(${JSON.stringify(path.join(dir, "session.pid.part"))}, ${JSON.stringify(path.join(dir, "session.pid"))});
    `);
    session = spawn("script", ["-qefc", `exec '${process.execPath}' '${body}'`, "/dev/null"], { stdio: ["pipe", "ignore", "ignore"] });
    await waitForCondition(() => fileExists(path.join(dir, "session.pid")), "the session did not start");
    await waitForCondition(async () => (await processesNaming(`${vi}\0claude-prompt-draft.md`)).length > 0, "the draft's editor did not start");
    const control = new ClaudeCliControlPlane({
      claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0
    });
    const started = Date.now();
    const result = await control.steer(stub.handle, "never submitted");
    assert.ok(Date.now() - started < 15_000, "the valve waited out its delivery bound");
    assert.ok(!result.submitted);
    assert.equal(result.otherEditor, true);
    assert.equal(result.reason, openDraftAccount(vi, "claude-prompt-draft.md"));
    const calls = (await readFile(path.join(dir, "calls.jsonl"), "utf8").catch(() => "")).trim();
    assert.doesNotMatch(calls, /new-session|send-keys/, "the valve attached to a session whose terminal is lent out");
    assert.equal((await processesNaming(`${vi}\0claude-prompt-draft.md`)).length, 1, "somebody's editor was closed");
  } finally {
    for (const pid of await processesNaming(path.join(dir, "vi"))) process.kill(pid, "SIGKILL");
    session?.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});

test("a background notification between attach and receipt does not acknowledge or corrupt delivery", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-notification-"));
  try {
    const stub = await installValveStubs(dir, "notification");
    const control = new ClaudeCliControlPlane({
      claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0
    });
    assert.deepEqual(await control.steer(stub.handle, "new input"), { submitted: true });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("literal command-record XML is accepted as exact ordinary text", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-literal-"));
  try {
    const stub = await installValveStubs(dir);
    const control = new ClaudeCliControlPlane({
      claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0
    });
    const message = "<command-message>check</command-message>\n<command-name>/check</command-name>\n<command-args>literal fixture</command-args>";
    assert.deepEqual(await control.steer(stub.handle, message), { submitted: true });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("concurrent multi-megabyte follow-ups use private editors, exact receipts and no payload argv", async () => {
  const dirs = await Promise.all([0, 1].map(() => mkdtemp(path.join(tmpdir(), "ensemble-valve-large-"))));
  const declared = { ANTHROPIC_BASE_URL: "https://declared.example", ANTHROPIC_AUTH_TOKEN: "declared-token", TMUX_TMPDIR: "/declared-root" };
  try {
    const roots = await Promise.all(dirs.map(async (dir, index) => {
      const stub = await installValveStubs(dir);
      const control = new ClaudeCliControlPlane({
        claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, workerEnv: declared,
        valveAttachSettleMs: 0
      });
      const message = `${index}:` + "café £ Ω 中文 😀;\n- data\n/slash inside\n".repeat(60_000) + "end";
      assert.ok(Buffer.byteLength(message) > 2_000_000);
      assert.deepEqual(await control.steer(stub.handle, message), { submitted: true });
      const copied = JSON.parse((await readFile(path.join(dir, "copied.jsonl"), "utf8")).trim()) as { text: string; mode: number; editorMode: number; root: string };
      assert.equal(copied.text, message);
      assert.equal(copied.mode, 0o600);
      assert.equal(copied.editorMode, 0o700);
      const calls = (await readFile(path.join(dir, "calls.jsonl"), "utf8")).trim().split("\n")
        .map(line => JSON.parse(line) as { argv: string[]; env: { base: string; token: string; sandboxed: string } });
      for (const call of calls) {
        assert.ok(call.argv.every(arg => Buffer.byteLength(arg) < 8192));
        for (const value of Object.values(declared)) assert.ok(call.argv.every(arg => !arg.includes(value)));
        assert.equal(call.argv[1], path.join(copied.root, "tmux.sock"));
      }
      assert.deepEqual(calls[0]?.env, { base: declared.ANTHROPIC_BASE_URL, token: declared.ANTHROPIC_AUTH_TOKEN, sandboxed: "1" });
      assert.deepEqual(calls.slice(1).map(call => call.argv.at(-1)), ["C-g", "Enter", "kill-server"]);
      await assert.rejects(access(copied.root));
      return copied.root;
    }));
    assert.notEqual(roots[0], roots[1]);
  } finally { await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))); }
});

test("the prompt valve passes the Claude attach command as separate tmux arguments", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-attach-argv-"));
  try {
    const stub = await installValveStubs(dir);
    const control = new ClaudeCliControlPlane({
      claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0
    });
    assert.deepEqual(await control.steer(stub.handle, "fixture prompt"), { submitted: true });
    const [first] = (await readFile(path.join(dir, "calls.jsonl"), "utf8")).split("\n");
    const { argv } = JSON.parse(first!) as { argv: string[] };
    assert.equal(argv[4], "new-session");
    assert.deepEqual(argv.slice(8), ["--", stub.claude, "attach", stub.handle.id]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a real private tmux server gives Claude its editor despite login shell overrides", async (t) => {
  try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); }
  catch { t.skip("tmux is not installed"); return; }
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-valve-real-"));
  const savedShell = process.env.SHELL;
  try {
    const shell = path.join(dir, "operator-shell");
    await writeFile(shell, '#!/bin/sh\nexport VISUAL=/bin/false EDITOR=/bin/false\nexec /bin/sh "$@"\n', { mode: 0o755 });
    process.env.SHELL = shell;
    const stub = await installValveStubs(dir);
    const stallEditor = path.join(dir, "stall-editor");
    const claude = path.join(dir, "claude stub;");
    await writeFile(claude, `#!/usr/bin/env node
      import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
      import { execFileSync } from "node:child_process";
      if (process.argv[2] === "agents") {
        console.log(JSON.stringify([${JSON.stringify({ ...stub.handle, status: "idle", state: "working", kind: "background" })}]));
      } else if (process.argv[2] === "attach" && process.argv[3] === ${JSON.stringify(stub.handle.id)}) {
        writeFileSync(${JSON.stringify(path.join(dir, "attach-env"))}, JSON.stringify({
          token: process.env.ANTHROPIC_AUTH_TOKEN, sandboxed: process.env.CLAUDE_CODE_SANDBOXED,
          visual: process.env.VISUAL, editor: process.env.EDITOR
        }));
        process.stdin.setRawMode(true);
        process.stdin.on("data", chunk => {
          if (chunk.includes(7)) {
            if (existsSync(${JSON.stringify(stallEditor)})) {
              process.stdout.write("\\x1b[31mWaiting for input\\x1b[0m\\nChoose an option\\n");
              return;
            }
            const [file, ...args] = process.env.VISUAL.split(" ");
            execFileSync(file, [...args, ${JSON.stringify(path.join(dir, "edited.txt"))}]);
          }
          if (chunk.includes(13)) appendFileSync(${JSON.stringify(stub.transcript)}, JSON.stringify({ type: "user", message: { content: readFileSync(${JSON.stringify(path.join(dir, "edited.txt"))}, "utf8") } }) + "\\n");
        });
      }
    `, { mode: 0o755 });
    const controlOptions = {
      claudeBin: claude, projectsDir: dir,
      workerEnv: { ANTHROPIC_AUTH_TOKEN: "declared-token" }, valveAttachSettleMs: 1_500
    };
    const control = new ClaudeCliControlPlane(controlOptions);
    const message = "é😀\nwhole turn";
    const result = await control.steer(stub.handle, message);
    const { token, sandboxed, visual, editor } = JSON.parse(await readFile(path.join(dir, "attach-env"), "utf8"));
    assert.match(visual, /\/editor\.cjs$/);
    assert.equal(editor, visual);
    assert.deepEqual({ token, sandboxed }, { token: "declared-token", sandboxed: "1" });
    assert.deepEqual(result, { submitted: true });
    const transcript = await readFile(stub.transcript, "utf8");
    const rows = transcript.trim().split("\n");
    assert.equal(JSON.parse(rows.at(-1)!).message.content, message);

    await writeFile(stallEditor, "");
    const stalledControl = new ClaudeCliControlPlane({ ...controlOptions, valveDeliveryTimeoutMs: 1_000 });
    assert.deepEqual(await stalledControl.steer(stub.handle, "will time out"), {
      submitted: false,
      reason: "prompt editor did not finish copying within 1000ms; pane showed: Waiting for input Choose an option; " +
        "an editor other than the one Ensemble set ends this way too when it stays open where Ensemble cannot see it: " +
        "another terminal attaching to the session can cause that"
    });
    assert.equal(await readFile(stub.transcript, "utf8"), transcript);
    await waitForCondition(async () => (await processesNaming(claude)).length === 0, "private attach client survived cleanup");
  } finally {
    restoreEnv("SHELL", savedShell);
    await rm(dir, { recursive: true, force: true });
  }
});

test("a dispatch Claude Code refuses is a ClaudeDispatchError naming the directory, the declaration, and Claude Code's own text", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-refused-"));
  try {
    const stubPath = path.join(dir, "claude-stub.mjs");
    await writeFile(
      stubPath,
      `#!/usr/bin/env node
        const args = process.argv.slice(2);
        if (args[0] === "--bg") {
          // Two lines and a colour reset, as a CLI's stderr may well carry.
          process.stderr.write("Workspace not trusted.\\nRun \`claude\` in /declared/project once and accept the trust prompt, then retry.\\u001b[0m\\n");
          process.exit(1);
        }
        if (args[0] === "agents" && args[1] === "--json") {
          process.stdout.write("[]");
        }
        process.exit(0);
      `
    );
    await chmod(stubPath, 0o755);

    const controlPlane = new DeliveryStubControlPlane({ claudeBin: stubPath, projectsDir: dir, dispatchTimeoutMs: 1_000 });
    await assert.rejects(
      () => controlPlane.dispatch({ prompt: "hello", name: "refused-probe", cwd: dir }),
      (error: unknown) => {
        assert.ok(error instanceof ClaudeDispatchError);
        // The operator reads the directory, sees the lift was declared, and
        // gets Claude Code's words whole — the remedy is in the environment.
        assert.ok(error.message.includes(`dispatch command failed for worker 'refused-probe' in ${dir} `), error.message);
        assert.match(error.message, new RegExp(`declared sandboxed via ${SANDBOXED_WORKSPACE_VARIABLE}`));
        // Engine-controlled text on a one-line operator surface: flattened,
        // control-stripped, bounded — so the run's failure is one clean line.
        assert.match(error.message, /Workspace not trusted\. Run `claude` in \/declared\/project once and accept the trust prompt, then retry\./);
        assert.match(error.message, /dispatch exit 1/);
        assert.equal((failedTurnResultOf(error)?.diagnostics?.claudeLaunch as { command: { exitCode: number } }).command.exitCode, 1);
        assert.ok(!error.message.includes("\n") && !error.message.includes("\u001b"), "the refusal must be one clean line");
        return true;
      }
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const home of ["relative", "absolute", "default", "empty"] as const) {
  test(`missing bypass consent gives an executable command for the resolved ${home} Claude home`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-consent-"));
    try {
      const workerCwd = path.join(dir, "worker-worktree");
      await mkdir(workerCwd);
      const workerHome = path.join(dir, "worker home");
      const selected = home === "relative"
        ? path.relative(process.cwd(), path.join(dir, "relative-home"))
        : path.join(dir, "Claude's $home `literal` ; config");
      const configDir = home === "default" || home === "empty"
        ? path.join(workerHome, ".claude") : path.resolve(selected);
      const stubPath = path.join(dir, "Claude's command.mjs");
      await writeFile(stubPath, `#!/usr/bin/env node
        if (process.argv[2] === "--bg") {
          process.stderr.write("--bg with bypassPermissions requires accepting the disclaimer first. Run " +
            "claude --dangerously-skip-permissions once interactively.");
          process.exit(1);
        }
        if (process.argv[2] === "agents") process.stdout.write("[]");
        if (process.argv[2] === "--dangerously-skip-permissions") {
          process.stdout.write(JSON.stringify(process.env.CLAUDE_CONFIG_DIR));
        }
      `);
      await chmod(stubPath, 0o755);
      const inheritedConfig = process.env.CLAUDE_CONFIG_DIR;
      delete process.env.CLAUDE_CONFIG_DIR;
      let controlPlane: DeliveryStubControlPlane;
      try {
        controlPlane = new DeliveryStubControlPlane({
          claudeBin: stubPath, projectsDir: dir,
          workerEnv: { HOME: workerHome, ...(home === "default" ? {} : { CLAUDE_CONFIG_DIR: home === "empty" ? "" : selected }) }
        });
      } finally {
        if (inheritedConfig !== undefined) process.env.CLAUDE_CONFIG_DIR = inheritedConfig;
      }
      try {
        await assert.rejects(
          () => controlPlane.dispatch({ prompt: "hello", name: "consent-probe", cwd: workerCwd }),
          (error: unknown) => {
            assert.ok(error instanceof ClaudeDispatchError);
            assert.ok(error.message.includes("lacks bypass-permissions consent"));
            assert.ok(error.message.includes(configDir.replaceAll("'", "'\\''")));
            assert.doesNotMatch(error.message, /Run claude --dangerously-skip-permissions/);
            assert.equal(error.message.match(/--dangerously-skip-permissions/g)?.length, 1);
            const command = error.message.split("Run interactively: ")[1]?.replace(/; then retry\.$/, "");
            assert.ok(command);
            // Run from another ordinary shell directory with a different home.
            const output = execFileSync("/bin/sh", ["-c", command], {
              cwd: dir, env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: path.join(dir, "wrong-home") }, encoding: "utf8"
            });
            assert.equal(JSON.parse(output), configDir);
            return true;
          }
        );
      } finally { await controlPlane.close(); }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("a dispatch the daemon accepted but never registered is a registration timeout, not a refusal", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-unregistered-"));
  try {
    const stubPath = path.join(dir, "claude-stub.mjs");
    await writeFile(
      stubPath,
      `#!/usr/bin/env node
        const args = process.argv.slice(2);
        if (args[0] === "agents" && args[1] === "--json") {
          process.stdout.write("[]");
        }
        process.exit(0);
      `
    );
    await chmod(stubPath, 0o755);

    const controlPlane = new DeliveryStubControlPlane({ claudeBin: stubPath, projectsDir: dir, dispatchTimeoutMs: 50 });
    await assert.rejects(
      () => controlPlane.dispatch({ prompt: "hello", name: "unregistered-probe", cwd: dir }),
      (error: unknown) => {
        // Claude Code did not decline — `claude --bg` returned — so this is
        // the engine's operational failure (spent and retried by the loop),
        // never the pre-spawn refusal.
        assert.ok(error instanceof ClaudeRegistrationTimeoutError);
        assert.ok(!(error instanceof ClaudeDispatchError));
        // The whole line, compared as text: a path is not a pattern, and a
        // temp root with a dot in it must not change what the test proves.
        assert.ok(error.message.startsWith(`dispatched session 'unregistered-probe' in ${dir} did not start within 50ms`));
        assert.equal((failedTurnResultOf(error)?.diagnostics?.claudeLaunch as { command: { exitCode: number } }).command.exitCode, 0);
        return true;
      }
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


/** Pids whose command line mentions `text`; a process that exits mid-scan is passed over. */
async function processesNaming(text: string): Promise<number[]> {
  const pids: number[] = [];
  for (const entry of await readdir("/proc").catch(() => [] as string[])) {
    if (/^\d+$/.test(entry) && (await readFile(path.join("/proc", entry, "cmdline"), "utf8").catch(() => "")).includes(text)) {
      pids.push(Number(entry));
    }
  }
  return pids;
}

function fileExists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false
  );
}

function restoreEnv(name: string, saved: string | undefined): void {
  if (saved === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = saved;
  }
}

test("every claude process the control plane starts is launched through the scope manager", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-control-plane-"));
  try {
    const stubPath = path.join(dir, "claude-stub.mjs");
    const sessionId = "00000000-0000-4000-8000-00000000000a";
    const name = "scoped-launch-probe";
    await writeFile(
      stubPath,
      `#!/usr/bin/env node
        const args = process.argv.slice(2);
        if (args[0] === "--bg") {
          for await (const chunk of process.stdin) void chunk;
          process.exit(0);
        }
        if (args[0] === "agents" && args[1] === "--json") {
          process.stdout.write(JSON.stringify([{
            id: "scoped-1",
            sessionId: ${JSON.stringify(sessionId)},
            name: ${JSON.stringify(name)},
            kind: "background",
            pid: process.pid,
            cwd: ${JSON.stringify(dir)},
            status: "busy",
            state: "working"
          }]));
        }
        process.exit(0);
      `
    );
    await chmod(stubPath, 0o755);

    // A manager that records what it is asked to launch and then launches it
    // itself: the control plane must never reach spawn directly, since the
    // manager is what keeps a supervisor these commands may start outside
    // the launcher's box.
    const launched: { file: string; args: string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
    const scopes: WorkerScopes = {
      slice: null,
      async place() {
        return { kind: "unavailable" as const };
      },
      async launch(file, args, options) {
        launched.push({ file, args: [...args], env: options.env });
        return spawn(file, [...args], options);
      },
      async stop() { return { kind: "stopped" }; },
      async close() {}
    };
    const controlPlane = new DeliveryStubControlPlane({
      claudeBin: stubPath,
      projectsDir: dir,
      dispatchTimeoutMs: 1_000,
      scopes
    });
    const handle = await controlPlane.dispatch({ prompt: "hello", name, cwd: dir });
    await controlPlane.stop(handle);

    const commands = launched.filter((entry) => entry.file === stubPath).map((entry) => entry.args.slice(0, 2).join(" "));
    assert.ok(commands.includes("--bg --name"), `dispatch was not launched through the scope manager: ${JSON.stringify(commands)}`);
    assert.ok(commands.includes("agents --json"), `roster query was not launched through the scope manager: ${JSON.stringify(commands)}`);
    assert.ok(commands.includes("stop scoped-1"), `stop was not launched through the scope manager: ${JSON.stringify(commands)}`);
    assert.ok(commands.includes("rm scoped-1"), `rm was not launched through the scope manager: ${JSON.stringify(commands)}`);
    // The narrowed environment the control plane composes is what the manager launches with.
    for (const entry of launched) {
      assert.equal(entry.env?.[SANDBOXED_WORKSPACE_VARIABLE], "1");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a session is placed while `claude --bg` still runs, once the roster names its pid, and placed again when the pid changes", async () => {
  await sessionPlacement("worker");
});

test("run grouping places the first and replacement Claude PIDs in the shared run group", async () => {
  await sessionPlacement("run");
});

async function sessionPlacement(workerScope: "worker" | "run"): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-control-plane-"));
  const first = spawn("sleep", ["300"], { stdio: "ignore" });
  const replacement = spawn("sleep", ["300"], { stdio: "ignore" });
  let background: ReturnType<typeof spawn> | undefined;
  try {
    const stubPath = path.join(dir, "claude-stub.mjs");
    const releasePath = path.join(dir, "release-bg");
    const bgExitedPath = path.join(dir, "bg-exited");
    const queriesPath = path.join(dir, "roster-queries");
    const replacementPath = path.join(dir, "replacement-pid");
    const settingsPathFile = path.join(dir, "settings-path");
    const settingsReadyPath = path.join(dir, "settings-ready");
    const lateSettingsPath = path.join(dir, "late-settings.json");
    const sessionId = "00000000-0000-4000-8000-00000000000b";
    const name = "placement-probe";
    const group = workerScope === "run" ? "run" : name;
    // `claude --bg` holds until the test releases it, as the real command
    // outlives the session's registration by seconds. The roster counts its
    // queries and answers the first two without a pid — the row registers
    // before the supervisor reports its process — then names the first
    // process, until a replacement pid is named. Count-based, not timed: the
    // control plane necessarily sees the row without a pid before it can see
    // one with it, however quickly or slowly it polls. Every bound below is
    // a ceiling on a hang, never a deadline the product must meet: the
    // fixture runs real subprocesses and files for each roster read, and a
    // busy machine is given minutes before anything is judged. The hold's
    // own ceiling fails the command rather than returning as if released.
    await writeFile(
      stubPath,
      `#!/usr/bin/env node
        import { access, readFile, writeFile } from "node:fs/promises";
        const args = process.argv.slice(2);
        const exists = (file) => access(file).then(() => true, () => false);
        if (args[0] === "--bg") {
          for await (const chunk of process.stdin) void chunk;
          const settingsPath = args[args.indexOf("--settings") + 1];
          await writeFile(${JSON.stringify(settingsPathFile)}, settingsPath);
          // Publish only after the settings-path capture is complete.
          await writeFile(${JSON.stringify(settingsReadyPath)}, "");
          const deadline = Date.now() + 120_000;
          while (!(await exists(${JSON.stringify(releasePath)}))) {
            if (Date.now() >= deadline) {
              await writeFile(${JSON.stringify(bgExitedPath)}, "not released within 120 s");
              process.stderr.write("held claude --bg: not released within 120 s\\n");
              process.exit(1);
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          // Read only after dispatch has returned and the test releases us.
          const settings = await readFile(settingsPath, "utf8").then(
            (text) => ({ settings: JSON.parse(text) }),
            (error) => ({ error: error.code })
          );
          await writeFile(${JSON.stringify(lateSettingsPath)}, JSON.stringify(settings));
          await writeFile(${JSON.stringify(bgExitedPath)}, "");
          process.exit(0);
        }
        if (args[0] === "agents" && args[1] === "--json") {
          const queries = Number(await readFile(${JSON.stringify(queriesPath)}, "utf8").catch(() => "0")) + 1;
          await writeFile(${JSON.stringify(queriesPath)}, String(queries));
          const replacement = await readFile(${JSON.stringify(replacementPath)}, "utf8").then((text) => Number(text.trim())).catch(() => null);
          const pid = replacement ?? (queries > 2 ? ${first.pid} : null);
          process.stdout.write(JSON.stringify([{
            id: "placed-1",
            sessionId: ${JSON.stringify(sessionId)},
            name: ${JSON.stringify(name)},
            kind: "background",
            cwd: ${JSON.stringify(dir)},
            status: "busy",
            state: "working",
            ...(pid === null ? {} : { pid })
          }]));
        }
        process.exit(0);
      `
    );
    await chmod(stubPath, 0o755);

    const placed: { group: string; pids: number[]; bgStillRunning: boolean; rosterQueries: number }[] = [];
    const scopes: WorkerScopes = {
      slice: "agents.slice",
      async place(group, pids): Promise<ScopePlacement> {
        placed.push({
          group,
          pids: [...pids],
          bgStillRunning: !(await fileExists(bgExitedPath)),
          rosterQueries: Number(await readFile(queriesPath, "utf8"))
        });
        return { kind: "placed", unit: `ensemble-test-${group}.scope`, pids };
      },
      async launch(file, args, options) {
        const child = spawn(file, [...args], options);
        if (args[0] === "--bg") background = child;
        return child;
      },
      async stop() { return { kind: "stopped" }; },
      async close() {}
    };
    const controlPlane = new DeliveryStubControlPlane({
      claudeBin: stubPath,
      projectsDir: dir,
      dispatchTimeoutMs: 60_000,
      placementSettleMs: 60_000,
      // This witness controls turn polling; the idle-watch witness is separate.
      placementWatchIntervalMs: 600_000,
      workerScope,
      scopes
    });
    const dispatching = controlPlane.dispatch({ prompt: "hello", name, cwd: dir });
    // Placed before `claude --bg` is released: the roster was read while the
    // command still ran, and read again until it named the pid.
    await waitForCondition(() => placed.length > 0, "the session to be placed while `claude --bg` was still running", 90_000, 25);
    assert.equal(placed[0]!.bgStillRunning, true, "the session was placed only after `claude --bg` returned");
    assert.ok(placed[0]!.rosterQueries >= 3, `the roster was read ${placed[0]!.rosterQueries} time(s) before placement; the two pid-less answers were never seen`);
    assert.equal(await fileExists(bgExitedPath), false, "placement waited for the held background command");
    await waitForCondition(() => fileExists(settingsReadyPath), "the background command to finish writing its settings path", 60_000, 25);
    const settingsPath = await readFile(settingsPathFile, "utf8");
    assert.equal(await fileExists(settingsPath), true, "registration removed the live session's settings");
    await writeFile(releasePath, "");
    await waitForCondition(() => fileExists(bgExitedPath), "`claude --bg` to return once released", 60_000, 25);
    assert.equal(await readFile(bgExitedPath, "utf8"), "", "`claude --bg` returned on its own ceiling, not on release");
    const lateSettings = JSON.parse(await readFile(lateSettingsPath, "utf8")) as { error?: string; settings?: { env: Record<string, string> } };
    assert.equal(lateSettings.error, undefined, "the background command lost settings after early registration");
    assert.equal(lateSettings.settings?.env[WORKER_MARKER_VARIABLE], name);
    assert.equal(await fileExists(settingsPath), true, "background-command completion removed the live session's settings");

    assert.deepEqual(
      placed.map(({ group, pids }) => ({ group, pids })),
      [{ group, pids: [first.pid] }],
      "the session was not placed once its pid was named"
    );
    assert.deepEqual(controlPlane.placementOf(await dispatching), { kind: "placed", unit: `ensemble-test-${group}.scope`, pids: [first.pid] });

    const handle = await dispatching;

    // The same pid again places nothing more; a new pid is placed again.
    await controlPlane.poll(handle);
    assert.equal(placed.length, 1);
    await writeFile(replacementPath, `${replacement.pid}\n`);
    const status = await controlPlane.poll(handle);
    assert.equal(status.present, true);
    assert.deepEqual(placed.at(-1)?.pids, [replacement.pid], "the replacement pid was not placed");
    assert.equal(placed.length, 2);
    assert.equal(placed.at(-1)?.group, group);
    await controlPlane.stop(handle);
    assert.equal(await fileExists(settingsPath), false, "stopping the session retained its settings");
  } finally {
    background?.kill("SIGKILL");
    first.kill("SIGKILL");
    replacement.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
}


test("refused Claude placement retries during registration and at the same polled pid, reporting refusal and recovery", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-refused-placement-"));
  const first = spawn("sleep", ["infinity"], { stdio: "ignore" });
  const replacement = spawn("sleep", ["infinity"], { stdio: "ignore" });
  const slice = containingSlice(await readFile("/proc/self/cgroup", "utf8"));
  const manager = new SystemdWorkerScopes({ slice, label: `retry-${process.pid}` });
  let releaseMove!: () => void;
  const released = new Promise<void>((resolve) => { releaseMove = resolve; });
  let thirdAttempt!: () => void;
  const retried = new Promise<void>((resolve) => { thirdAttempt = resolve; });
  let calls = 0;
  let dispatching: ReturnType<ClaudeCliControlPlane["dispatch"]> | undefined;
  let plane: ClaudeCliControlPlane | undefined;
  try {
    const stub = path.join(dir, "claude.mjs");
    const replacementPath = path.join(dir, "replacement");
    const name = "retry-probe";
    await writeFile(stub, `#!/usr/bin/env node
      import { readFile } from "node:fs/promises";
      if (process.argv[2] === "--bg") {
        for await (const chunk of process.stdin) void chunk;
      } else if (process.argv[2] === "agents") {
        const pid = await readFile(${JSON.stringify(replacementPath)}, "utf8").then(Number).catch(() => ${first.pid});
        process.stdout.write(JSON.stringify([{ id: "retry-1", sessionId: "retry-session", name: ${JSON.stringify(name)}, kind: "background", cwd: ${JSON.stringify(dir)}, pid, status: "busy", state: "working" }]));
      }
    `);
    await chmod(stub, 0o755);
    const scopes: WorkerScopes = {
      slice,
      launch: async (file, args, options) => spawn(file, [...args], options),
      stop: manager.stop.bind(manager),
      close: manager.close.bind(manager),
      async place(group, pids) {
        calls += 1;
        // Supply only the transient refusal. Recovery is an actual move by
        // systemd, checked against the live processes' kernel cgroup files.
        if (calls <= 2 || calls === 4) return { kind: "refused", reason: "controlled manager refusal" };
        if (calls === 3) { thirdAttempt(); await released; }
        return manager.place(group, pids);
      }
    };
    const events: RuntimeEvent[] = [];
    plane = new DeliveryStubControlPlane({ claudeBin: stub, projectsDir: dir, scopes, placementSettleMs: 60_000, placementWatchIntervalMs: 600_000, onEvent: (event) => events.push(event) });
    dispatching = plane.dispatch({ prompt: "hello", name, cwd: dir });
    assert.equal(await Promise.race([dispatching.then(() => "dispatch settled"), retried.then(() => "placement retried")]), "placement retried",
      "dispatch treated the first refused placement as final");
    assert.equal(events.length, 1, "identical refusals repeated the notice");
    assert.equal(events[0]?.method, "claude/workerScopePlacement");
    assert.equal(events[0]?.params.reason, "controlled manager refusal");
    const unit = manager.unitFor(name);
    assert.ok(!(await readFile(`/proc/${first.pid}/cgroup`, "utf8")).trim().endsWith(`/${unit}`));
    releaseMove();
    const handle = await dispatching;
    assert.ok((await readFile(`/proc/${first.pid}/cgroup`, "utf8")).trim().endsWith(`/${unit}`), "registration retry left the process outside its worker scope");
    await plane.poll(handle);
    assert.equal(calls, 3, "a successfully placed pid was moved again");

    await writeFile(replacementPath, String(replacement.pid));
    await plane.poll(handle);
    assert.equal(plane.placementOf(handle)?.kind, "refused");
    assert.ok(!(await readFile(`/proc/${replacement.pid}/cgroup`, "utf8")).trim().endsWith(`/${unit}`));
    await plane.poll(handle);
    assert.ok((await readFile(`/proc/${replacement.pid}/cgroup`, "utf8")).trim().endsWith(`/${unit}`), "same-pid poll did not recover refused placement");
    assert.deepEqual(events.map((event) => event.params.kind), ["refused", "placed", "refused", "placed"]);
    assert.equal(events.at(-1)?.params.unit, unit);
    assert.equal(events.at(-1)?.params.pid, replacement.pid);
    assert.equal(events.at(-1)?.params.sessionId, handle.sessionId);
    await plane.poll(handle);
    assert.equal(calls, 5);
  } finally {
    releaseMove();
    const handle = await dispatching?.catch(() => undefined);
    if (handle) await plane?.stop(handle);
    first.kill("SIGKILL");
    replacement.kill("SIGKILL");
    await manager.close();
    await rm(dir, { recursive: true, force: true });
  }
});


test("owned idle sessions re-place replacement PIDs without turn polling", async () => {
  for (const workerScope of ["worker", "run"] as const) {
    const dir = await mkdtemp(path.join(tmpdir(), "ensemble-idle-placement-"));
    const first = spawn("sleep", ["infinity"], { stdio: "ignore" });
    const replacement = spawn("sleep", ["infinity"], { stdio: "ignore" });
    const slice = containingSlice(await readFile("/proc/self/cgroup", "utf8"));
    const manager = new SystemdWorkerScopes({ slice, label: `idle-${process.pid}-${path.basename(dir)}` });
    let plane: ClaudeCliControlPlane | undefined;
    let handle: Awaited<ReturnType<ClaudeCliControlPlane["dispatch"]>> | undefined;
    try {
      const stub = path.join(dir, "claude.mjs");
      const pidFile = path.join(dir, "pid");
      await writeFile(pidFile, String(first.pid));
      await writeFile(stub, `#!/usr/bin/env node
        import { readFile } from "node:fs/promises";
        if (process.argv[2] === "--bg") { for await (const chunk of process.stdin) void chunk; }
        if (process.argv[2] === "agents") {
          const pid = Number(await readFile(${JSON.stringify(pidFile)}, "utf8"));
          process.stdout.write(JSON.stringify([{id:"idle-session", sessionId:"idle-session", name:"idle-worker", kind:"background", cwd:${JSON.stringify(dir)}, pid, status:"idle", state:"done"}]));
        }
      `);
      await chmod(stub, 0o755);
      plane = new DeliveryStubControlPlane({ claudeBin: stub, projectsDir: dir, scopes: manager, workerScope });
      handle = await plane.dispatch({ prompt: "hello", name: "idle-worker", cwd: dir });
      const unit = manager.unitFor(workerScope === "run" ? "run" : "idle-worker");
      assert.ok((await readFile(`/proc/${first.pid}/cgroup`, "utf8")).trim().endsWith(`/${unit}`));
      assert.ok(!(await readFile(`/proc/${replacement.pid}/cgroup`, "utf8")).trim().endsWith(`/${unit}`));
      await writeFile(pidFile, String(replacement.pid));
      // No poll(), steer() or turn runs here. Only the owned background watch
      // can discover the new roster PID and move this actual process.
      await waitForCondition(async () => {
        const group = await readFile(`/proc/${replacement.pid}/cgroup`, "utf8");
        const placement = plane!.placementOf(handle!);
        return group.trim().endsWith(`/${unit}`) && placement?.kind === "placed" && placement.pids.includes(replacement.pid!);
      }, "the idle-session watch to place the replacement process", 60_000, 25);
      assert.ok((await readFile(`/proc/${replacement.pid}/cgroup`, "utf8")).trim().endsWith(`/${unit}`), "idle replacement stayed outside its worker scope");
    } finally {
      if (plane && handle) await plane.stop(handle);
      await manager.close();
      first.kill("SIGKILL"); replacement.kill("SIGKILL");
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("unavailable scope placement still waits for a PID before accepting registration", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-no-scope-registration-"));
  try {
    const queries = path.join(dir, "queries");
    const stub = path.join(dir, "claude.mjs");
    await writeFile(stub, `#!/usr/bin/env node
      import { readFile, writeFile } from "node:fs/promises";
      if (process.argv[2] === "--bg") { for await (const chunk of process.stdin) void chunk; }
      if (process.argv[2] === "agents") {
        const count = Number(await readFile(${JSON.stringify(queries)}, "utf8").catch(() => "0")) + 1;
        await writeFile(${JSON.stringify(queries)}, String(count));
        process.stdout.write(JSON.stringify([{kind:"background", name:"no-scope", id:"no-scope", sessionId:"no-scope-session", status:"done", state:"idle", ...(count > 1 ? {pid:process.pid} : {})}]));
      }
    `);
    await chmod(stub, 0o755);
    const plane = new DeliveryStubControlPlane({ claudeBin: stub, projectsDir: dir });
    const handle = await plane.dispatch({ prompt: "hello", name: "no-scope", cwd: dir });
    assert.ok(Number(await readFile(queries, "utf8")) >= 2, "a PID-less seed was accepted as a running session");
    await plane.stop(handle);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const mode of ["seed", "pid", "zero-without-pid"] as const) {
  test(`a ${mode} roster row cannot hide a failed launch or its evidence`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ensemble-launch-evidence-"));
    try {
      const stub = path.join(dir, "claude.mjs");
      const seen = path.join(dir, "seen");
      const calls = path.join(dir, "calls");
      const capture = path.join(dir, "settings-path");
      const removed = path.join(dir, "removed");
      const row = { kind: "background", name: "failed-launch", id: "failed", sessionId: "failed-session", cwd: dir };
      await writeFile(stub, `#!/usr/bin/env node
        import { access, appendFile, readFile, writeFile } from "node:fs/promises";
        const args = process.argv.slice(2);
        if (args[0] === "--bg") {
          await writeFile(${JSON.stringify(capture)}, args[args.indexOf("--settings") + 1]);
          const deadline = Date.now() + 30_000;
          while (!(await access(${JSON.stringify(seen)}).then(() => true, () => false))) {
            if (Date.now() >= deadline) process.exit(99);
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          console.log("backgrounded failed"); console.error("spawn E2BIG");
          process.exit(${mode === "zero-without-pid" ? 0 : 42});
        }
        if (args[0] === "agents") {
          await writeFile(${JSON.stringify(seen)}, "seen");
          const removed = await access(${JSON.stringify(removed)}).then(() => true, () => false);
          console.log(JSON.stringify(removed ? [] : [{ ...${JSON.stringify(row)}, ${mode === "pid" ? "pid: process.pid" : ""} }]));
        }
        if (args[0] === "logs") console.log("worker crashed: E2BIG");
        if (args[0] === "rm") await writeFile(${JSON.stringify(removed)}, "removed");
        if (["stop", "rm"].includes(args[0])) await appendFile(${JSON.stringify(calls)}, args.join(" ") + "\\n");
      `, { mode: 0o755 });
      const plane = new ClaudeCliControlPlane({ claudeBin: stub, projectsDir: dir, dispatchTimeoutMs: 50 });
      await assert.rejects(plane.dispatch({ prompt: "payload", name: row.name, cwd: dir }), error => {
        assert.ok(error instanceof Error);
        assert.ok(mode === "zero-without-pid" ? error instanceof ClaudeRegistrationTimeoutError : error instanceof ClaudeDispatchError);
        assert.equal((failedTurnResultOf(error)?.diagnostics?.claudeLaunch as { command: { exitCode: number } }).command.exitCode, mode === "zero-without-pid" ? 0 : 42);
        const evidence = failedTurnResultOf(error)?.diagnostics?.claudeLaunch;
        assert.ok(evidence && typeof evidence === "object");
        assert.match(JSON.stringify(evidence), /backgrounded failed/);
        assert.match(JSON.stringify(evidence), /worker crashed: E2BIG/);
        assert.match(JSON.stringify(evidence), /failed-session/);
        return true;
      });
      assert.equal(await fileExists(await readFile(capture, "utf8")), false, "failed launch retained its settings");
      assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n"), ["stop failed", "rm failed"]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test("dispatch resolves a submitted opening even when its native receipt differs", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-opening-mismatch-"));
  try {
    const stub = await installValveStubs(dir, "mismatch");
    await writeFile(stub.transcript, "");
    const plane = new ClaudeCliControlPlane({ claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0 });
    const handle = await plane.dispatch({ prompt: "original", name: stub.handle.name, cwd: dir });
    try { assert.match(await readFile(stub.transcript, "utf8"), /originalchanged/); }
    finally { await plane.stop(handle); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a PID-less launch advances the declared fallback once and archives its launch account", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-launch-fallback-"));
  let runtime: EnsembleRuntime | undefined;
  try {
    const stub = await installValveStubs(dir);
    await writeFile(stub.transcript, "");
    const state = path.join(dir, "launch.json");
    await writeFile(stub.claude, `#!/usr/bin/env node
      import { readFile, unlink, writeFile } from "node:fs/promises";
      const args = process.argv.slice(2);
      if (args[0] === "--bg") {
        await writeFile(${JSON.stringify(state)}, JSON.stringify({ name: args[args.indexOf("--name") + 1], model: args[args.indexOf("--model") + 1] }));
        console.log("backgrounded valve-1");
      }
      if (args[0] === "agents") {
        const state = await readFile(${JSON.stringify(state)}, "utf8").then(JSON.parse).catch(() => null);
        console.log(JSON.stringify(state === null ? [] : [{
          ...${JSON.stringify({ ...stub.handle, kind: "background", status: "idle", state: "done" })},
          name: state.name, ...(state.model === "fallback" ? { pid: process.pid } : {})
        }]));
      }
      if (args[0] === "logs") console.log("cold spawn E2BIG");
      if (args[0] === "rm") await unlink(${JSON.stringify(state)});
    `);
    // The scripted terminal supplies a completed native reply only after
    // the product has actually delivered the fallback's opening turn.
    await appendFile(stub.tmux, `
      if (step === "Enter") appendFileSync(${JSON.stringify(stub.transcript)}, JSON.stringify({
        type: "assistant", message: { content: [{ type: "text", text: "answer" }], stop_reason: "end_turn", model: "fallback" }
      }) + "\\n");
    `);
    const plane = new ClaudeCliControlPlane({ claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, dispatchTimeoutMs: 50, valveAttachSettleMs: 0 });
    const records: RuntimeAgentRecord[] = [];
    runtime = new EnsembleRuntime({ cwd: dir, defaultMaxAttempts: 1, engines: new EngineRegistry([new ClaudeEngineAdapter({ controlPlane: plane, config: { pollIntervalMs: 1 } })]) });
    runtime.setRunRecorder({
      recordAttemptStart: async () => {}, recordAttemptEnd: async () => {},
      recordAgent: async (record: RuntimeAgentRecord) => { records.push(structuredClone(record)); }
    } as unknown as RunRecordWriter);
    assert.equal(await runtime.agent("payload", { engine: "claude", model: "primary", fallback: [{ engine: "claude", model: "fallback" }], maxAttempts: 1 }), "answer");
    const record = records.at(-1)!;
    assert.equal(record.attempts.length, 2);
    assert.deepEqual(record.attempts.map(attempt => attempt.chainDecision), ["advanced", null]);
    assert.equal(record.attempts[0]?.failure?.kind, "claude-registration-timeout");
    assert.match(JSON.stringify(record.attempts[0]?.diagnostics), /cold spawn E2BIG/);
    assert.equal(record.attempts[0]?.workerExit, null, "the dispatch command is distinct from the native worker process");
  } finally {
    await runtime?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an opening Claude Code took to another editor fails under its own kind and advances the fallback chain", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-other-editor-fallback-"));
  let runtime: EnsembleRuntime | undefined;
  try {
    const stub = await installValveStubs(dir, "other-editor");
    await writeFile(stub.transcript, "");
    const state = path.join(dir, "launch.json");
    await writeFile(stub.claude, `#!/usr/bin/env node
      import { readFile, unlink, writeFile } from "node:fs/promises";
      const args = process.argv.slice(2);
      if (args[0] === "--bg") await writeFile(${JSON.stringify(state)}, JSON.stringify({ name: args[args.indexOf("--name") + 1], model: args[args.indexOf("--model") + 1] }));
      if (args[0] === "agents") {
        const state = await readFile(${JSON.stringify(state)}, "utf8").then(JSON.parse).catch(() => null);
        console.log(JSON.stringify(state === null ? [] : [{
          ...${JSON.stringify({ ...stub.handle, kind: "background", status: "idle", state: "done" })}, name: state.name, pid: process.pid
        }]));
      }
      if (args[0] === "rm") await unlink(${JSON.stringify(state)});
    `);
    await appendFile(stub.tmux, `
      if (step === "Enter") appendFileSync(${JSON.stringify(stub.transcript)}, JSON.stringify({
        type: "assistant", message: { content: [{ type: "text", text: "answer" }], stop_reason: "end_turn", model: "fallback" }
      }) + "\\n");
    `);
    const plane = new ClaudeCliControlPlane({ claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0, reapGraceMs: 200 });
    const records: RuntimeAgentRecord[] = [];
    runtime = new EnsembleRuntime({ cwd: dir, defaultMaxAttempts: 1, engines: new EngineRegistry([new ClaudeEngineAdapter({ controlPlane: plane, config: { pollIntervalMs: 1 } })]) });
    runtime.setRunRecorder({
      recordAttemptStart: async () => {}, recordAttemptEnd: async () => {},
      recordAgent: async (record: RuntimeAgentRecord) => { records.push(structuredClone(record)); }
    } as unknown as RunRecordWriter);
    assert.equal(await runtime.agent("payload", { engine: "claude", model: "primary", fallback: [{ engine: "claude", model: "fallback" }], maxAttempts: 1 }), "answer");
    const [first, second] = records.at(-1)!.attempts;
    assert.equal(first?.failure?.kind, "claude-prompt-editor");
    assert.match(first?.failure?.message ?? "", /Claude Code opened an editor other than the one Ensemble set/);
    assert.deepEqual(first?.classification, { class: "availability", rule: "claude.prompt-editor" });
    assert.equal(first?.chainDecision, "advanced");
    assert.equal(second?.failure ?? null, null);
  } finally {
    await runtime?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an opening Claude Code cleaned and kept in its prompt settles the call and leaves the chain alone", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-kept-opening-"));
  let runtime: EnsembleRuntime | undefined;
  try {
    const stub = await installValveStubs(dir, "kept");
    await writeFile(stub.transcript, "");
    const launches = path.join(dir, "launches.jsonl");
    const removed = path.join(dir, "removed");
    await writeFile(stub.claude, `#!/usr/bin/env node
      import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args[0] === "--bg") appendFileSync(${JSON.stringify(launches)}, JSON.stringify({ name: args[args.indexOf("--name") + 1], model: args[args.indexOf("--model") + 1] }) + "\\n");
      if (args[0] === "rm") writeFileSync(${JSON.stringify(removed)}, "");
      if (args[0] === "agents") console.log(JSON.stringify(!existsSync(${JSON.stringify(launches)}) || existsSync(${JSON.stringify(removed)}) ? [] : [{
        ...${JSON.stringify({ ...stub.handle, kind: "background", status: "idle", state: "done" })}, pid: process.pid,
        name: JSON.parse(readFileSync(${JSON.stringify(launches)}, "utf8").trim().split("\\n").at(-1)).name
      }]));
    `);
    const plane = new ClaudeCliControlPlane({ claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0, reapGraceMs: 200 });
    const records: RuntimeAgentRecord[] = [];
    runtime = new EnsembleRuntime({ cwd: dir, defaultMaxAttempts: 3, engines: new EngineRegistry([new ClaudeEngineAdapter({ controlPlane: plane, config: { pollIntervalMs: 1 } })]) });
    runtime.setRunRecorder({
      recordAttemptStart: async () => {}, recordAttemptEnd: async () => {},
      recordAgent: async (record: RuntimeAgentRecord) => { records.push(structuredClone(record)); }
    } as unknown as RunRecordWriter);
    assert.equal(await runtime.agent("one line\nzero\u200bwidth", { engine: "claude", model: "primary", fallback: [{ engine: "claude", model: "fallback" }] }), null);
    const attempts = records.at(-1)!.attempts;
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.failure?.kind, "claude-prompt-altered");
    assert.match(attempts[0]?.failure?.message ?? "", /^the opening prompt holds U\+200B \(zero-width space\) at line 2, column 5 of the prompt/);
    assert.deepEqual(attempts[0]?.classification, { class: "unclassified", rule: "claude.prompt-altered" });
    assert.deepEqual((await readFile(launches, "utf8")).trim().split("\n").map(line => (JSON.parse(line) as { model: string }).model), ["primary"]);
    await access(removed);
  } finally {
    await runtime?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a rejected opening retains output and spend already present before its receipt failed", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-opening-spend-"));
  let runtime: EnsembleRuntime | undefined;
  try {
    const stub = await installValveStubs(dir, "mismatch");
    await writeFile(stub.transcript, "");
    await appendFile(stub.tmux, `
      if (step === "Enter") appendFileSync(${JSON.stringify(stub.transcript)}, JSON.stringify({
        type: "assistant", message: { model: "paid-model", stop_reason: "tool_use",
          content: [{type:"text", text:"already working"}],
          usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 9 }
        }
      }) + "\\n");
    `);
    const nameFile = path.join(dir, "dispatch-name");
    await writeFile(stub.claude, `#!/usr/bin/env node
      import { readFileSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args[0] === "--bg") writeFileSync(${JSON.stringify(nameFile)}, args[args.indexOf("--name") + 1]);
      if (args[0] === "agents") {
        const name = (() => { try { return readFileSync(${JSON.stringify(nameFile)}, "utf8"); } catch { return null; } })();
        console.log(JSON.stringify(name === null ? [] : [{
          ...${JSON.stringify({ ...stub.handle, kind: "background", status: "idle", state: "done" })}, name, pid: process.pid
        }]));
      }
    `);
    const records: RuntimeAgentRecord[] = [];
    const plane = new ClaudeCliControlPlane({ claudeBin: stub.claude, tmuxBin: stub.tmux, projectsDir: dir, valveAttachSettleMs: 0 });
    runtime = new EnsembleRuntime({ cwd: dir, defaultMaxAttempts: 1, engines: new EngineRegistry([new ClaudeEngineAdapter({ controlPlane: plane })]) });
    runtime.setRunRecorder({
      recordAttemptStart: async () => {}, recordAttemptEnd: async () => {},
      recordAgent: async (record: RuntimeAgentRecord) => { records.push(structuredClone(record)); }
    } as unknown as RunRecordWriter);
    assert.equal(await runtime.agent("payload", { engine: "claude", maxAttempts: 1, fallback: [{ engine: "claude", model: "unused" }] }), null);
    const attempt = records.at(-1)?.attempts[0];
    assert.equal(attempt?.rawOutput, "already working");
    assert.equal(attempt?.tokenUsageEvents[0]?.total.totalTokens, 159);
    assert.equal(records.at(-1)?.resolvedModel, "paid-model");
    assert.equal(attempt?.failure?.kind, "claude-delivery-error");
    assert.deepEqual(attempt?.classification, { class: "unclassified", rule: "claude.delivery" });
    assert.equal(records.at(-1)?.attempts.length, 1, "a differing receipt advanced the fallback chain");
  } finally {
    await runtime?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a launch whose cleanup is refused resolves its owned session with the original launch account", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-launch-cleanup-refused-"));
  try {
    const stub = path.join(dir, "claude.mjs");
    const settings = path.join(dir, "settings-path");
    const name = "cleanup-refused";
    await writeFile(stub, `#!/usr/bin/env node
      import { writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args[0] === "--bg") {
        writeFileSync(${JSON.stringify(settings)}, args[args.indexOf("--settings") + 1]);
        console.error("launch failed after registration"); process.exit(42);
      }
      if (args[0] === "agents") console.log(JSON.stringify([{
        id:"owned", sessionId:"owned-session", name:${JSON.stringify(name)}, kind:"background", pid:process.pid
      }]));
      if (["stop", "rm"].includes(args[0])) process.exit(1);
    `, { mode: 0o755 });
    const plane = new ClaudeCliControlPlane({ claudeBin: stub, projectsDir: dir });
    const handle = await plane.dispatch({ prompt: "payload", name, cwd: dir });
    assert.equal(handle.sessionId, "owned-session");
    assert.match(JSON.stringify(handle.launchFailure?.diagnostics), /launch failed after registration/);
    assert.equal((handle.launchFailure?.diagnostics.claudeLaunch as { cleanupConfirmed: boolean }).cleanupConfirmed, false);
    assert.match(handle.launchFailure?.message ?? "", /dispatch exit 42.*launch failed after registration/);
    assert.equal(await fileExists(await readFile(settings, "utf8")), true, "an owned session lost its settings before teardown");
    await plane.stop(handle);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a tool-surface probe fixes its provider route in settings, carries deny rules and tears down its session", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-surface-probe-"));
  const argvPath = path.join(dir, "argv.json");
  const stub = path.join(dir, "claude.mjs");
  const settings: Array<{ env: Record<string, string>; permissions?: { deny: string[] } }> = [];
  const actionsPath = path.join(dir, "actions");
  const removedPath = path.join(dir, "removed");
  await writeFile(stub, `#!/usr/bin/env node
    import { readFileSync, writeFileSync, appendFileSync, existsSync, rmSync } from "node:fs";
    const args = process.argv.slice(2);
    if (args[0] === "--bg") {
      writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(args));
      rmSync(${JSON.stringify(removedPath)}, { force: true });
    }
    if (args[0] === "stop" || args[0] === "rm") appendFileSync(${JSON.stringify(actionsPath)}, args[0] + "\\n");
    if (args[0] === "rm") writeFileSync(${JSON.stringify(removedPath)}, "");
    if (args[0] === "agents") {
      let launch; try { launch = JSON.parse(readFileSync(${JSON.stringify(argvPath)}, "utf8")); } catch {}
      console.log(JSON.stringify(launch && !existsSync(${JSON.stringify(removedPath)}) ? [{ id: "surface", sessionId: "surface-session", kind: "background",
        name: launch[launch.indexOf("--name") + 1], cwd: ${JSON.stringify(dir)}, pid: process.pid, state: "done", status: "idle" }] : []));
    }
  `);
  await chmod(stub, 0o755);
  class CaptureSubmission extends ClaudeCliControlPlane {
    override async steer(_handle: unknown, prompt: string) {
      const args = JSON.parse(await readFile(argvPath, "utf8")) as string[];
      const file = args[args.indexOf("--settings") + 1]!;
      const config = JSON.parse(await readFile(file, "utf8")) as typeof settings[number];
      settings.push(config);
      if (config.env.ANTHROPIC_BASE_URL?.startsWith("http://127.0.0.1:")) {
        await fetch(`${config.env.ANTHROPIC_BASE_URL}/v1/messages`, {
          method: "POST", headers: { "content-type": "application/json", "user-agent": "claude-cli/2.1.fixture" },
          body: JSON.stringify({ tools: [{ name: "Read" }], messages: [{ role: "user", content: prompt }] })
        });
      }
      return { submitted: true as const };
    }
  }
  const plane = new CaptureSubmission({ claudeBin: stub, reapGraceMs: 0, workerEnv: {
    ANTHROPIC_BASE_URL: "https://worker.invalid", DECLARED_VALUE: "kept", CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "0",
    CLAUDE_CODE_USE_BEDROCK: "0", CLAUDE_CODE_USE_VERTEX: "0", CLAUDE_CODE_USE_FOUNDRY: "0"
  } });
  try {
    const surface = await plane.probeToolSurface({ cwd: dir, lean: true, permissionDenyRules: ["Agent"], settingsEnv: { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1", CLAUDE_CODE_USE_FOUNDRY: "1" }, signal: AbortSignal.timeout(10_000) });
    const leanArgv = JSON.parse(await readFile(argvPath, "utf8")) as string[];
    const leanFlag = leanArgv.indexOf("--safe-mode");
    assert.notEqual(leanFlag, -1);
    assert.deepEqual(leanArgv.slice(leanFlag, leanFlag + LEAN_START_FLAGS.length), [...LEAN_START_FLAGS]);
    assert.equal(surface.cliVersion, "2.1.fixture");
    assert.deepEqual(surface.tools, [{ name: "Read", exposure: "loaded" }]);
    assert.equal(await readFile(actionsPath, "utf8"), "stop\nrm\n");
    assert.equal(settings[0]?.env.DECLARED_VALUE, "kept");
    for (const key of ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) {
      assert.equal(settings[0]?.env[key], "0", `probe settings must override ${key} in every inherited settings layer`);
    }
    assert.equal(settings[0]?.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL, "1");
    assert.deepEqual(settings[0]?.permissions?.deny, ["Agent"]);
    const handle = await plane.dispatch({ cwd: dir, name: "unstripped", prompt: "ordinary" });
    const ordinaryArgv = JSON.parse(await readFile(argvPath, "utf8")) as string[];
    assert.equal(ordinaryArgv.includes("--safe-mode"), false);
    await plane.stop(handle);
    assert.equal(settings[1]?.env.ANTHROPIC_BASE_URL, "https://worker.invalid");
    assert.equal(settings[1]?.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL, "0");
    assert.equal(settings[1]?.permissions, undefined);
    const standing = "Standing line one.\nStanding line two.";
    const leanHandle = await plane.dispatch({ cwd: dir, name: "lean-standing", prompt: "ordinary", lean: true, appendSystemPrompt: standing });
    const leanStandingArgv = JSON.parse(await readFile(argvPath, "utf8")) as string[];
    assert.ok(leanStandingArgv.includes("--safe-mode"));
    assert.equal(leanStandingArgv[leanStandingArgv.indexOf("--append-system-prompt") + 1], standing);
    assert.equal(ordinaryArgv.includes("--append-system-prompt"), false);
    await plane.stop(leanHandle);
  } finally { await plane.close(); await rm(dir, { recursive: true, force: true }); }
});

test("a probe refuses provider switches before launching a session and honours an already aborted signal", async () => {
  const switched = new ClaudeCliControlPlane({ claudeBin: "must-not-be-launched", workerEnv: { CLAUDE_CODE_USE_BEDROCK: "1" } });
  const request = { cwd: process.cwd(), permissionDenyRules: [], settingsEnv: {}, signal: AbortSignal.timeout(1_000) };
  await assert.rejects(switched.probeToolSurface(request), /cannot override CLAUDE_CODE_USE_BEDROCK/);
  await assert.rejects(switched.probeToolSurface({ ...request, signal: AbortSignal.abort(new Error("stopped")) }), /stopped/);
});

test("a cancelled probe retains ownership of a session registering after the native command ends", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-probe-cancel-"));
  const stub = path.join(dir, "claude.mjs");
  const started = path.join(dir, "started");
  const registered = path.join(dir, "registered");
  const actions = path.join(dir, "actions");
  await writeFile(stub, `#!/usr/bin/env node
    import { readFileSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
    const args = process.argv.slice(2);
    if (args[0] === "--bg") {
      writeFileSync(${JSON.stringify(started)}, JSON.stringify(args));
      setInterval(() => undefined, 1000);
    }
    if (args[0] === "agents") {
      let launch; try { launch = JSON.parse(readFileSync(${JSON.stringify(registered)}, "utf8")); } catch {}
      console.log(JSON.stringify(launch ? [{ id: "late", sessionId: "late-session", kind: "background",
        name: launch[launch.indexOf("--name") + 1], cwd: ${JSON.stringify(dir)}, pid: process.pid, state: "working", status: "busy" }] : []));
    }
    if (args[0] === "stop" || args[0] === "rm") appendFileSync(${JSON.stringify(actions)}, args[0] + "\\n");
    if (args[0] === "rm") rmSync(${JSON.stringify(registered)}, { force: true });
  `);
  await chmod(stub, 0o755);
  const abort = new AbortController();
  const plane = new DeliveryStubControlPlane({ claudeBin: stub, dispatchTimeoutMs: 2_000, reapGraceMs: 0 });
  try {
    const pending = plane.probeToolSurface({ cwd: dir, permissionDenyRules: [], settingsEnv: {}, signal: abort.signal });
    const rejected = assert.rejects(pending, /probe cancelled/);
    await waitForCondition(async () => access(started).then(() => true, () => false), "the probe launch to start", 5_000);
    abort.abort(new Error("probe cancelled"));
    await rejected;
    // The supervisor can register an already accepted request after the
    // command and its caller have both ended. The control plane owns it.
    await writeFile(registered, await readFile(started, "utf8"));
    await plane.close();
    assert.match(await readFile(actions, "utf8"), /stop\nrm\n/);
    await assert.rejects(access(registered), { code: "ENOENT" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a lean dispatch adds safe mode and an ordinary dispatch adds nothing", async (context) => {
  for (const lean of [true, false]) {
    await context.test(lean ? "lean" : "ordinary", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-lean-"));
      try {
        const argvPath = path.join(dir, "dispatch-argv.json");
        const stubPath = path.join(dir, "claude-stub.mjs");
        const sessionId = "00000000-0000-4000-8000-000000000032";
        const name = "lean-probe";
        await writeFile(
          stubPath,
          `#!/usr/bin/env node
            import { writeFile } from "node:fs/promises";
            const args = process.argv.slice(2);
            if (args[0] === "--bg") {
              await writeFile(${JSON.stringify(argvPath)}, JSON.stringify(args));
              process.exit(0);
            }
            if (args[0] === "agents" && args[1] === "--json") {
              process.stdout.write(JSON.stringify([{
                id: "lean-1",
                sessionId: ${JSON.stringify(sessionId)},
                name: ${JSON.stringify(name)},
                kind: "background",
                cwd: ${JSON.stringify(dir)},
                status: "busy",
                state: "working"
              }]));
            }
            process.exit(0);
          `
        );
        await chmod(stubPath, 0o755);
        const controlPlane = new ClaudeCliControlPlane({ claudeBin: stubPath, projectsDir: dir, dispatchTimeoutMs: 1_000 });
        const handle = await controlPlane.dispatch({ prompt: "hello", name, cwd: dir, ...(lean ? { lean: true } : {}) });
        const argv = JSON.parse(await readFile(argvPath, "utf8")) as string[];
        const flagIndex = argv.indexOf("--safe-mode");
        if (lean) {
          assert.notEqual(flagIndex, -1);
          assert.deepEqual(argv.slice(flagIndex, flagIndex + LEAN_START_FLAGS.length), [...LEAN_START_FLAGS]);
        } else {
          assert.equal(flagIndex, -1);
          assert.equal(argv.includes("--strict-mcp-config"), false);
        }
        await controlPlane.stop(handle);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

test("an unexecutable Claude command names its resolved path before the sandbox note", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-unexecutable-"));
  const executable = path.join(dir, "claude");
  await writeFile(executable, "#!/nonexistent-ensemble-interpreter\n");
  await chmod(executable, 0o755);
  const controlPlane = new DeliveryStubControlPlane({
    claudeBin: executable, projectsDir: dir
  });
  try {
    await assert.rejects(controlPlane.dispatch({ prompt: "hello", name: "unexecutable-probe", cwd: dir }), (error: unknown) => {
      assert.ok(error instanceof ClaudeDispatchError);
      assert.ok(error.message.startsWith(`Cannot execute '${executable}'; check the Claude installation or PATH.`), error.message);
      assert.match(error.message, /workspace declared sandboxed/);
      return true;
    });
  } finally {
    await controlPlane.close();
    await rm(dir, { recursive: true, force: true });
  }
});
