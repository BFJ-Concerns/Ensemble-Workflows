import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { access, glob, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import "../without-inherited-git-settings.js";
import { DIGEST_RECIPE } from "../../src/canonical-document.js";
import { programNameFor, runEnsembleCli as runCli } from "../../src/cli.js";
import { CompletionSentinel } from "../../src/completion-sentinel.js";
import { hermeticEstateEnvironment } from "../integration/estate-process.js";
import { EngineRegistry, OpenCodeEngineAdapter } from "../../src/engines.js";
import { openTurnAccount } from "../../src/opencode-engine.js";
import { AppServerExitedError, AppServerSystemError, ClaudeDispatchError, CodexSubstrateRefusedError, EngineShutdownError, InvalidAgentOptionValueError, StopUnconfirmedError } from "../../src/errors.js";
import { HoldManager, enumerateHolds } from "../../src/holds.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { createOpenCodeModelRegistry } from "../../src/opencode-model-registry.js";
import { Scheduler } from "../../src/scheduler.js";
import { TokenBudget } from "../../src/budget.js";
import { isStatusFileName, StatusFileWriter } from "../../src/status-file.js";
import { ChainEngine, claudeRefusal } from "./chain-engine-fakes.js";
import { waitForCondition } from "../wait-for-condition.js";
import { holdWorkflowDeadline } from "../workflow-deadline-hold.js";

import type { ProgressSnapshot } from "../../src/progress.js";

import type { EngineAdapter, EngineAttemptResult, EngineInvocation, EngineTurnOptions } from "../../src/engines.js";
import type { Budget, EngineName, RuntimeEvent, RuntimeOptions, TurnResult } from "../../src/types.js";

const execFileAsync = promisify(execFile);

/**
 * The CLI under this process's environment without the machine's own
 * configuration, which can add lines to stderr. A test that needs a
 * configuration passes an environment of its own.
 */
function runEnsembleCli(...[args, options = {}]: Parameters<typeof runCli>): ReturnType<typeof runCli> {
  return runCli(args, { env: { ...process.env, XDG_CONFIG_HOME: "/definitely/absent" }, ...options });
}

class CaptureStream extends Writable {
  chunks: string[] = [];

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(chunk.toString());
    callback();
  }

  text(): string {
    return this.chunks.join("");
  }
}

class InterruptOnSentinelAnnouncementStream extends CaptureStream {
  #interrupted = false;

  override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (!this.#interrupted && /\[sentinel\] will write \S+ when the run ends\n/.test(chunk.toString())) {
      this.#interrupted = true;
      // This is the former startup gap: stderr is publishing the supervisor's
      // only handle, so the signal arrives before any later CLI setup can arm
      // interruption handling.
      process.emit("SIGINT");
    }
    super._write(chunk, encoding, callback);
  }
}

function withoutLocationAnnouncements(stderr: string): string {
  const announcement = /^\[sentinel\] will write \S+\/completion-sentinel\.json when the run ends\n/gm;
  const matches = stderr.match(announcement) ?? [];
  assert.equal(matches.length, 1, `expected exactly one completion-sentinel announcement, got:\n${stderr}`);
  const withoutSentinel = stderr.replace(announcement, "");
  const runRecordAnnouncement = /^\[run-record-archive\] .+\n/gm;
  const runRecordMatches = withoutSentinel.match(runRecordAnnouncement) ?? [];
  assert.equal(runRecordMatches.length, 1, `expected exactly one run-record announcement, got:\n${stderr}`);
  const statusAnnouncement = /^\[status-file\] .+\n/gm;
  assert.equal((stderr.match(statusAnnouncement) ?? []).length, 1);
  return withoutSentinel.replace(runRecordAnnouncement, "").replace(statusAnnouncement, "");
}

function announcedRunRecord(stderr: string): { run_id: string; archive_path: string } {
  const lines = stderr.split("\n").filter((line) => line.startsWith("[run-record-archive] "));
  assert.equal(lines.length, 1, `expected exactly one run-record announcement, got:\n${stderr}`);
  return JSON.parse(lines[0]!.slice("[run-record-archive] ".length)) as { run_id: string; archive_path: string };
}

test("startup run IDs join status to archives for both CLI forms, with recording on or off", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-public-id-"));
  try {
    await execFileAsync("git", ["init", "--quiet", directory]);
    const nested = path.join(directory, "nested");
    const linked = path.join(directory, "linked");
    await mkdir(nested);
    await symlink(nested, linked);
    const script = path.join(nested, "workflow.js");
    await writeFile(script, 'export const meta = { name: "public-run-id" }; return "done";');
    const namespace = createHash("sha256").update(await realpath(directory)).digest("hex").slice(0, 24);
    for (const recording of [true, false]) {
      for (const argv of [[script], ["agent", "--engine", "codex", "hello"]]) {
        const stderr = new CaptureStream();
        const runtime = fixedEngineRuntime(new FixedResponseEngine("codex", "done"));
        const code = await runEnsembleCli(argv, {
          cwd: linked, stdout: new CaptureStream(), stderr,
          runRecordDir: recording ? path.join(directory, "records") : null,
          env: { XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data") },
          createRuntime: async () => runtime
        });
        assert.equal(code, 0, stderr.text());
        const statusLines = stderr.text().split("\n").filter((line) => line.startsWith("[status-file] "));
        assert.equal(statusLines.length, 1);
        const status = JSON.parse(statusLines[0]!.slice("[status-file] ".length));
        const expectedId = `cwd:${namespace}:${runtime.progress.runId}`;
        assert.equal(status.run_id, expectedId);
        assert.equal(path.basename(status.status_path), `ensemble.${runtime.progress.runId}.local.json`);
        if (recording) {
          const archive = announcedRunRecord(stderr.text());
          const manifest = JSON.parse(await readFile(path.join(archive.archive_path, "manifest.json"), "utf8"));
          assert.equal(archive.run_id, expectedId);
          assert.equal(manifest.run_id, expectedId);
        } else {
          assert.doesNotMatch(stderr.text(), /\[run-record-archive\]/);
        }
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("caller identity links each workflow archive to its invoking session", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-caller-identity-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "caller-identity", task: { ledger: "unchanged" } };
      return await agent("record me", { engine: "codex" });
    `
  );

  const cases = [
    { name: "environment", argv: [script], env: { ENSEMBLE_CALLER_IDENTITY: "session:environment" }, expected: "session:environment" },
    {
      name: "flag wins over environment",
      argv: ["--caller-identity", "session:flag", script],
      env: { ENSEMBLE_CALLER_IDENTITY: "session:environment" },
      expected: "session:flag"
    },
    { name: "neither", argv: [script], env: {}, expected: null }
  ];

  try {
    for (const entry of cases) {
      const store = path.join(directory, `${entry.name.replaceAll(" ", "-")}-records`);
      const stderr = new CaptureStream();
      const exitCode = await runEnsembleCli(entry.argv, {
        cwd: directory,
        stdout: new CaptureStream(),
        stderr,
        runRecordDir: store,
        env: { XDG_CONFIG_HOME: path.join(directory, "missing-config"), ...entry.env },
        createRuntime: async (options) => fixedEngineRuntime(new FixedResponseEngine("codex", "done"), 1, options)
      });

      assert.equal(exitCode, 0, stderr.text());
      const announced = announcedRunRecord(stderr.text());
      const manifest = JSON.parse(await readFile(path.join(announced.archive_path, "manifest.json"), "utf8")) as {
        run_id: string;
        caller_identity: string | null;
        meta: { task: unknown };
      };
      assert.equal(manifest.run_id, announced.run_id);
      assert.equal(manifest.caller_identity, entry.expected);
      assert.deepEqual(manifest.meta.task, { ledger: "unchanged" });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ensemble agent accepts caller identity and records it separately from its task", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-agent-caller-identity-"));
  const store = path.join(directory, "records");
  const stderr = new CaptureStream();
  try {
    const exitCode = await runEnsembleCli(
      ["agent", "--engine=codex", "--task=ledger-task", "--caller-identity=session:agent", "prompt"],
      {
        cwd: directory,
        stdout: new CaptureStream(),
        stderr,
        runRecordDir: store,
        env: { XDG_CONFIG_HOME: path.join(directory, "missing-config"), ENSEMBLE_CALLER_IDENTITY: "session:environment" },
        createRuntime: async (options) => fixedEngineRuntime(new FixedResponseEngine("codex", "done"), 1, options)
      }
    );

    assert.equal(exitCode, 0, stderr.text());
    const announced = announcedRunRecord(stderr.text());
    const manifest = JSON.parse(await readFile(path.join(announced.archive_path, "manifest.json"), "utf8")) as {
      caller_identity: string | null;
      meta: { task: unknown };
    };
    assert.equal(manifest.caller_identity, "session:agent");
    assert.equal(manifest.meta.task, "ledger-task");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the launcher announces the sentinel path before workers spawn and writes it on success", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-sentinel-"));
  const runRecordDir = path.join(directory, "records");
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "sentinel-success" };
      await agent("observe ordering", { engine: "codex" });
      return "ok";
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  // The ordering property is pinned by observation, not by code position:
  // the worker dispatch itself records whether the announcement had already
  // reached stderr when the first agent() ran.
  let announcedBeforeFirstAgent: boolean | null = null;
  const runtime = fakeRuntime();
  runtime.agent = (async (prompt: string) => {
    announcedBeforeFirstAgent ??= /\[sentinel\] will write /.test(stderr.text());
    return prompt;
  }) as unknown as EnsembleRuntime["agent"];
  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir,
    createRuntime: async () => runtime
  });

  assert.equal(announcedBeforeFirstAgent, true, "the sentinel path must be announced before the first worker runs");

  assert.equal(exitCode, 0, stderr.text());
  const announced = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/);
  assert.ok(announced, "sentinel path must be announced on stderr at startup");
  const sentinelPath = announced[1]!;
  assert.equal(path.basename(sentinelPath), "completion-sentinel.json");
  // The sentinel lands under the run's own directory in the store, beside
  // the archive a supervisor would read next.
  assert.ok(sentinelPath.startsWith(path.join(runRecordDir, "runs")));
  const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
    outcome: string;
    exit_code: number;
    ended_at: string;
    manifest: { sha256?: string; unavailable?: string };
    integrity: { algorithm: string; sentinel_sha256: string };
  };
  assert.equal(sentinel.outcome, "complete");
  assert.equal(sentinel.exit_code, 0);
  assert.ok(sentinel.ended_at.length > 0);

  // The sentinel attests the sealed manifest from outside it, so the
  // manifest's own digest is checkable against a second file.
  const manifest = JSON.parse(
    await readFile(path.join(path.dirname(sentinelPath), "manifest.json"), "utf8")
  ) as { integrity: { manifest_sha256: string } };
  assert.equal(sentinel.manifest.sha256, manifest.integrity.manifest_sha256);
  // Both files verify under one recipe: the digest of the payload with its
  // own digest field null, canonicalised.
  assert.equal(manifest.integrity.manifest_sha256, selfDigest(manifest, "integrity", "manifest_sha256"));
  assert.equal(sentinel.integrity.sentinel_sha256, selfDigest(sentinel, "integrity", "sentinel_sha256"));
});

function selfDigest(document: unknown, block: string, field: string): string {
  const copy = JSON.parse(JSON.stringify(document)) as Record<string, Record<string, unknown>>;
  copy[block]![field] = null;
  return createHash("sha256").update(canonicalJson(copy)).digest("hex");
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value), null, 2);
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJson);
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([key, entryValue]) => [key, sortJson(entryValue)]));
  }
  return value;
}

test("a SIGINT delivered as the sentinel path is announced still writes the interrupted envelope", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-sentinel-startup-interrupt-"));
  const runRecordDir = path.join(directory, "records");
  const script = path.join(directory, "workflow.js");
  await writeFile(script, `export const meta = { name: "sentinel-startup-interrupt" }; return "unreached";`);

  const stdout = new CaptureStream();
  const stderr = new InterruptOnSentinelAnnouncementStream();
  try {
    const exitCode = await runEnsembleCli([script], {
      cwd: directory,
      stdout,
      stderr,
      runRecordDir,
      createRuntime: async () => fakeRuntime()
    });

    // A signal-stopped run exits by the shell convention (128 + the signal
    // number), and every durable surface records that same code.
    assert.equal(exitCode, 130);
    assert.deepEqual(JSON.parse(stdout.text()), {
      partial: true,
      reason: "interrupted",
      error: { kind: "WorkflowInterruptedError", message: "Workflow interrupted by SIGINT" },
      completed: []
    });
    const announced = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/);
    assert.ok(announced, "the interrupted run must retain the announced sentinel path");
    const sentinel = JSON.parse(await readFile(announced[1]!, "utf8")) as { outcome: string; exit_code: number };
    assert.equal(sentinel.outcome, "interrupted");
    assert.equal(sentinel.exit_code, 130);
    // An ending before source delivery cannot archive source it never received.
    assert.deepEqual((sentinel as { manifest?: unknown }).manifest, { unavailable: "recording-start-failed" });
    await assert.rejects(access(path.join(path.dirname(announced[1]!), "result.json")), { code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the sentinel is written even when durable recording is disabled ambiently", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-sentinel-off-"));
  const configHome = path.join(directory, "config");
  const dataHome = path.join(directory, "data");
  await mkdir(path.join(configHome, "ensemble"), { recursive: true });
  // Recording off, but the store's location still resolves: the sentinel is
  // supervision surface, not archive.
  await writeFile(
    path.join(configHome, "ensemble", "config.json"),
    JSON.stringify({ schema_version: 1, run_record: { enabled: false } })
  );
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "sentinel-recording-off" };
      return "ok";
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    env: { XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: dataHome },
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 0, stderr.text());
  const announced = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/);
  assert.ok(announced, "recording off must not remove the supervisor's wake signal");
  const sentinelPath = announced[1]!;
  assert.ok(sentinelPath.startsWith(path.join(dataHome, "ensemble")));
  const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
    outcome: string;
    manifest: { unavailable?: string };
  };
  assert.equal(sentinel.outcome, "complete");
  // No archive: the run directory exists for the sentinel alone, and the
  // attestation says why there is no digest rather than omitting it.
  assert.deepEqual(sentinel.manifest, { unavailable: "recording-disabled" });
  await assert.rejects(access(path.join(path.dirname(sentinelPath), "manifest.json")));
});

test("the sentinel identifies an archive that failed to start while recording was enabled", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-record-start-failure-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(script, `export const meta = { name: "record-start-failure" }; return "ok";`);
  let sentinelPath: string | undefined;
  const stderr = new CaptureStream();
  const originalWrite = stderr.write.bind(stderr);
  stderr.write = ((chunk: string) => {
    const announced = chunk.match(/^\[sentinel\] will write (\S+) when the run ends\n$/);
    if (announced) {
      sentinelPath = announced[1]!;
      // A real archive-start failure: the writer cannot replace this directory
      // with its args.json file, while the neighbouring sentinel remains writable.
      mkdirSync(path.join(path.dirname(sentinelPath), "args.json"), { recursive: true });
    }
    return originalWrite(chunk);
  }) as typeof stderr.write;

  try {
    const exitCode = await runEnsembleCli([script], {
      cwd: directory,
      stdout: new CaptureStream(),
      stderr,
      runRecordDir: path.join(directory, "records"),
      createRuntime: async () => fakeRuntime()
    });
    assert.equal(exitCode, 1);
    assert.ok(sentinelPath);
    const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
      outcome: string;
      manifest: { unavailable?: string };
      error: { kind: string; message: string } | null;
    };
    assert.deepEqual(sentinel.manifest, { unavailable: "recording-start-failed" });
    assert.equal(sentinel.outcome, "failed");
    assert.equal(sentinel.error?.kind, "RunRecordStartError");
    await assert.rejects(access(path.join(path.dirname(sentinelPath), "manifest.json")));
    // The operator reads one cause-first line, never a stack into the bundle.
    const lines = stderr.text().split("\n");
    assert.ok(
      lines.some((line) => line.startsWith("the durable run record could not start under ")),
      `expected a one-line record-start diagnosis, got:\n${stderr.text()}`
    );
    assert.equal(lines.filter((line) => /^\s+at /.test(line)).length, 0, `stack frames on stderr:\n${stderr.text()}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the sentinel carries each terminal outcome the launcher can handle", async () => {
  // Failure and timeout, driven through the same terminal finally as
  // success; interruption shares that path (the SIGINT test above proves the
  // interrupted envelope reaches it).
  const cases = [
    {
      name: "failed",
      source: `export const meta = { name: "sentinel-failed" };\nthrow new Error("boom");`,
      argv: (script: string) => [script],
      outcome: "failed"
    },
    {
      name: "timed-out",
      source: `export const meta = { name: "sentinel-timeout" };\nawait agent("hang", { engine: "codex" });`,
      argv: (script: string) => ["--timeout=50", script],
      outcome: "timed-out"
    }
  ] as const;

  for (const terminal of cases) {
    const directory = await mkdtemp(path.join(tmpdir(), `ensemble-cli-sentinel-${terminal.name}-`));
    const runRecordDir = path.join(directory, "records");
    const script = path.join(directory, "workflow.js");
    await writeFile(script, terminal.source);

    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const exitCode = await runEnsembleCli(terminal.argv(script), {
      cwd: directory,
      stdout,
      stderr,
      runRecordDir,
      createRuntime: async () => (terminal.name === "timed-out" ? hangingRuntime() : fakeRuntime())
    });

    assert.equal(exitCode, 1);
    const announced = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/);
    assert.ok(announced, `${terminal.name}: sentinel path must be announced`);
    const sentinel = JSON.parse(await readFile(announced[1]!, "utf8")) as { outcome: string; exit_code: number };
    assert.equal(sentinel.outcome, terminal.outcome, terminal.name);
    assert.equal(sentinel.exit_code, 1, terminal.name);
  }
});

test("a store the launcher cannot create refuses the invocation before any run artefact, in one line", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-sentinel-unwritable-"));
  // A file where the store directory should be: the store can hold neither
  // the archive nor the sentinel, so the launcher refuses the invocation at
  // its acceptance boundary rather than starting a run it cannot account
  // for — no sentinel announced, nothing on stdout, exit 2.
  const runRecordDir = path.join(directory, "store-blocker");
  await writeFile(runRecordDir, "not a directory");
  const script = path.join(directory, "workflow.js");
  await writeFile(script, `export const meta = { name: "sentinel-unwritable" }; return "ok";`);

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  let runtimeCreated = false;
  try {
    const exitCode = await runEnsembleCli([script], {
      cwd: directory,
      stdout,
      stderr,
      runRecordDir,
      createRuntime: async () => {
        runtimeCreated = true;
        return fakeRuntime();
      }
    });

    assert.equal(exitCode, 2);
    assert.equal(stdout.text(), "");
    assert.equal(runtimeCreated, false);
    assert.doesNotMatch(stderr.text(), /\[sentinel\]/);
    const lines = stderr.text().split("\n").filter((line) => line.length > 0);
    assert.equal(lines.length, 1, stderr.text());
    assert.ok(lines[0]!.includes(`cannot create entries in ${runRecordDir}`), stderr.text());
    assert.match(lines[0]!, /run record store \(from the runRecordDir option=.*\): ENOTDIR/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a workflow body's process.exit is a handled failed ending with envelope, sealed record, and sentinel", async () => {
  // The body runs in the launcher's own process, so `process.exit` would
  // end it with the record in-progress and no sentinel — the two artefacts
  // a supervisor and the reaper read. The call is intercepted and
  // settled as the run's failure: the script returned nothing.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-process-exit-"));
  const runRecordDir = path.join(directory, "records");
  const script = path.join(directory, "workflow.js");
  await writeFile(script, `export const meta = { name: "process-exit" };\nprocess.exit(0);\nreturn "unreached";`);
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitBefore = process.exit;
  try {
    const exitCode = await runEnsembleCli([script], {
      cwd: directory,
      stdout,
      stderr,
      runRecordDir,
      createRuntime: async () => fakeRuntime()
    });

    assert.equal(exitCode, 1, "an exit the script requested is not a success the run recorded");
    assert.equal(process.exit, exitBefore, "the interception is released with the run");
    const envelope = JSON.parse(stdout.text()) as { partial: boolean; reason: string; error: { kind: string; message: string } };
    assert.equal(envelope.partial, true);
    assert.equal(envelope.reason, "failed");
    assert.equal(envelope.error.kind, "WorkflowProcessExitError");
    assert.match(envelope.error.message, /process\.exit\(0\)/);
    const announced = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/);
    assert.ok(announced, stderr.text());
    const sentinel = JSON.parse(await readFile(announced[1]!, "utf8")) as {
      outcome: string;
      exit_code: number;
      error: { kind: string } | null;
    };
    assert.equal(sentinel.outcome, "failed");
    assert.equal(sentinel.exit_code, 1);
    assert.equal(sentinel.error?.kind, "WorkflowProcessExitError");
    const manifest = JSON.parse(await readFile(path.join(path.dirname(announced[1]!), "manifest.json"), "utf8")) as {
      status: string;
      ended_at: string | null;
      exit_code: number;
    };
    assert.equal(manifest.status, "failed");
    assert.ok(manifest.ended_at !== null, "the record is sealed, never left in-progress for the reaper");
    // One cause-first line for the operator; the stack that would point
    // into the launcher stays off stderr.
    assert.ok(
      stderr.text().split("\n").some((line) => line.startsWith("Workflow script called process.exit(0);")),
      stderr.text()
    );
    assert.equal(stderr.text().split("\n").filter((line) => /^\s+at /.test(line)).length, 0, stderr.text());
  } finally {
    process.exit = exitBefore;
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI prints result JSON to stdout and logs to stderr", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "cli" };
      log("hello stderr");
      return { args };
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli([script, "a", "b"], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir: null,
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 0);
  assert.equal(stdout.text(), "{\"args\":[\"a\",\"b\"]}\n");
  assert.equal(stderr.text(), "hello stderr\n");
});

for (const mode of ["workflow", "agent"] as const) {
  for (const [state, phrase] of [
    ["unchanged", "unchanged and removed"],
    ["uncommitted", "uncommitted"],
    ["committed", "committed"],
    ["committed-and-uncommitted", "committed with uncommitted edits"]
  ]) {
    test(`${mode} CLI reports a ${state} worktree explicitly`, async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-worktree-state-"));
      try {
        const script = path.join(directory, "workflow.js");
        await writeFile(script, 'export const meta = { name: "worktree-state" }; return "ok";');
        const runtime = fakeRuntime();
        runtime.onEvent = (listener) => {
          listener({
            method: "worktree/finished",
            params: {
              path: "/repo/worktree with spaces",
              branch: "ensemble-workflows/worker",
              state,
              changed: state !== "unchanged",
              removed: state === "unchanged"
            },
            receivedAt: 0
          });
          return () => {};
        };
        const stdout = new CaptureStream();
        const stderr = new CaptureStream();
        const argv = mode === "workflow" ? [script]
          : ["agent", "--engine=codex", "--isolation=worktree", "work"];
        const exitCode = await runEnsembleCli(argv, {
          cwd: directory, stdout, stderr, runRecordDir: null,
          createRuntime: async () => runtime
        });
        assert.equal(exitCode, 0, stderr.text());
        assert.equal(stderr.text(), mode === "workflow" && state === "unchanged" ? ""
          : `[worktree] ${phrase} /repo/worktree with spaces (ensemble-workflows/worker)\n`);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
}

test("CLI says which attempt made each worktree and whether it holds the answer", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-worktree-attribution-"));
  const refused = { agentId: 1, label: "repair", engine: "agy", model: "gemini", attempt: 1 };
  const answering = { agentId: 1, label: "repair", engine: "zcode", model: "gateway/luna", attempt: 2 };
  const tree = { path: "/repo/w", branch: "b", state: "committed", changed: true, removed: false };
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["worktree/finished", { ...tree, madeBy: refused, answeredBy: null },
      "committed /repo/w (b): made by agent 1 (repair) attempt 1 on agy/gemini; does not hold the answer"],
    ["worktree/finished", { ...tree, madeBy: answering, answeredBy: answering },
      "committed /repo/w (b): made by agent 1 (repair) attempt 2 on zcode/gateway/luna; holds the answer"],
    ["worktree/finished", { ...tree, madeBy: refused, answeredBy: answering },
      "committed /repo/w (b): made by agent 1 (repair) attempt 1 on agy/gemini; holds the answer, from attempt 2 on zcode/gateway/luna"],
    ["worktree/finished", { ...tree, madeBy: { ...refused, label: null, model: null }, answeredBy: { ...answering, agentId: 3, attempt: 1 } },
      "committed /repo/w (b): made by agent 1 attempt 1 on agy; holds the answer, from agent 3 attempt 1 on zcode/gateway/luna"],
    ["worktree/finished", { ...tree, state: "unchanged", changed: false, removed: true, madeBy: refused, answeredBy: refused },
      "unchanged and removed /repo/w (b): made by agent 1 (repair) attempt 1 on agy/gemini"],
    ["worktree/finalisationFailed", { path: "/repo/w", branch: "b", message: "git failed", madeBy: refused, answeredBy: null },
      "finalisation failed for /repo/w (b): git failed; made by agent 1 (repair) attempt 1 on agy/gemini; does not hold the answer"],
    ["worktree/leftBehind", { path: "/repo/w", branch: "b", remains: "the branch b", unseen: null, madeBy: { ...refused, attempt: null }, answeredBy: null },
      "left behind /repo/w (b): its making did not finish, and this could not be removed: the branch b; " +
        "made for agent 1 (repair) on agy/gemini, which recorded no attempt in it"]
  ];
  try {
    const runtime = fakeRuntime();
    runtime.onEvent = (listener) => {
      for (const [method, params] of cases) listener({ method, params, receivedAt: 0 });
      return () => {};
    };
    const stderr = new CaptureStream();
    assert.equal(await runEnsembleCli(["agent", "--engine=codex", "--isolation=worktree", "work"], {
      cwd: directory, stdout: new CaptureStream(), stderr, runRecordDir: null, createRuntime: async () => runtime
    }), 0);
    assert.deepEqual(stderr.text().trimEnd().split("\n"), cases.map(([, , line]) => `[worktree] ${line}`));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI names the commit of a detached finished worktree", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-detached-worktree-"));
  try {
    const runtime = fakeRuntime();
    runtime.onEvent = (listener) => {
      listener({ method: "worktree/finished", params: {
        path: "/repo/worker", branch: null, tipCommit: "abc123", state: "committed", changed: true, removed: false
      }, receivedAt: 0 });
      return () => {};
    };
    const stderr = new CaptureStream();
    assert.equal(await runEnsembleCli(["agent", "--engine=codex", "--isolation=worktree", "work"], {
      cwd: directory, stdout: new CaptureStream(), stderr, runRecordDir: null, createRuntime: async () => runtime
    }), 0);
    assert.equal(stderr.text(), "[worktree] committed /repo/worker (detached at abc123)\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI names a held opencode session that could not be deleted, and the command that clears it", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-opencode-session-"));
  const prevented = `the store is locked ${"x".repeat(1_000)}`;
  try {
    const runtime = fakeRuntime();
    runtime.onEvent = (listener) => {
      listener({ method: "opencode/sessionNotDeleted", params: openTurnAccount("ses_a", false, prevented), receivedAt: 0 });
      return () => {};
    };
    const stderr = new CaptureStream();
    assert.equal(await runEnsembleCli(["agent", "--engine=codex", "work"], {
      cwd: directory, stdout: new CaptureStream(), stderr, runRecordDir: null, createRuntime: async () => runtime
    }), 0);
    assert.equal(stderr.text(), "[opencode] opencode session ses_a: opencode did not record that its turn ended and it could not be deleted: " +
      `${prevented}. opencode's background service may resume it when it next starts, unless ` +
      "`opencode --standalone session delete ses_a` is run first\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI reports a worktree finalisation failure through the operator log", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-worktree-finalisation-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "worktree-finalisation" };
      return "ok";
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const runtime = fakeRuntime();
  runtime.onEvent = (listener) => {
    listener({
      method: "worktree/finalisationFailed",
      params: {
        agentId: 1,
        path: "/missing/worktree",
        branch: "ensemble-workflows/recover-me",
        message: "git status failed: ENOENT"
      },
      receivedAt: 0
    });
    return () => {};
  };

  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir: null,
    createRuntime: async () => runtime
  });

  assert.equal(exitCode, 0);
  assert.equal(stdout.text(), "\"ok\"\n");
  assert.equal(
    stderr.text(),
    "[worktree] finalisation failed for /missing/worktree (ensemble-workflows/recover-me): git status failed: ENOENT\n"
  );
});

test("CLI passes parsed JSON as args when --json-args is set", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-json-args-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "cli-json-args" };
      return { args, isArray: Array.isArray(args) };
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli([`--json-args={"items":["a","b"],"count":2}`, script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir: null,
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 0);
  assert.equal(stdout.text(), "{\"args\":{\"items\":[\"a\",\"b\"],\"count\":2},\"isArray\":false}\n");
  assert.equal(stderr.text(), "");
});

test("CLI separates --json-args from its malformed-JSON diagnostic", async () => {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  let runtimeCreations = 0;

  const exitCode = await runEnsembleCli(["--json-args", "{", "workflow.js"], {
    stdout,
    stderr,
    createRuntime: async () => {
      runtimeCreations += 1;
      return fakeRuntime();
    }
  });

  assert.equal(exitCode, 2);
  assert.equal(stdout.text(), "");
  assert.equal(
    stderr.text(),
    "No run was started and nothing was recorded. --json-args: the argument must contain valid JSON: Expected property name or '}' in JSON at position 1 (line 1 column 2)\n"
  );
  // The flag must not run into the sentence with no separator.
  assert.doesNotMatch(stderr.text(), /--json-args the argument must contain valid JSON:/);
  assert.doesNotMatch(stderr.text(), /Usage: ensemble/);
  assert.equal(runtimeCreations, 0);
});

test("CLI refuses over-deep JSON args before a run begins, inline and from a file", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-deep-json-args-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(script, `export const meta = { name: "deep-json-args" }; return "ok";`);
  const nested = (shape: "array" | "object" | "mixed", depth: number): string => {
    let value = "0";
    for (let level = 0; level < depth; level += 1) {
      value = shape === "array" || (shape === "mixed" && level % 2 === 0) ? `[${value}]` : `{"child":${value}}`;
    }
    return value;
  };

  try {
    const cases = [
      { shape: "object", form: "file", depth: 4_000 },
      ...(["array", "object", "mixed"] as const).flatMap((shape) =>
        (["inline", "file"] as const).map((form) => ({ shape, form, depth: 257 }))
      )
    ] as const;
    for (const { shape, form, depth } of cases) {
      const source = nested(shape, depth);
      const input = path.join(directory, `${shape}.json`);
      if (form === "file") await writeFile(input, source);
      const stdout = new CaptureStream();
      const stderr = new CaptureStream();
      let runtimeCreations = 0;
      const recordDir = path.join(directory, `${shape}-${form}-records`);
      const exitCode = await runEnsembleCli(["--json-args", form === "inline" ? source : `@${input}`, script], {
        cwd: directory,
        stdout,
        stderr,
        runRecordDir: recordDir,
        createRuntime: async () => {
          runtimeCreations += 1;
          return fakeRuntime();
        }
      });

      assert.equal(exitCode, 2, `${shape}/${form}: ${stderr.text()}`);
      assert.equal(stdout.text(), "");
      assert.equal(stderr.text(), "No run was started and nothing was recorded. --json-args exceeds maximum nesting depth of 256\n");
      assert.equal(runtimeCreations, 0);
      await assert.rejects(access(recordDir));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI accepts JSON args at the nesting limit", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-json-args-limit-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(script, `
    export const meta = { name: "json-args-limit" };
    let depth = 0;
    let value = args;
    while (Array.isArray(value)) { depth += 1; value = value[0]; }
    return depth;
  `);
  const source = `${"[".repeat(256)}0${"]".repeat(256)}`;
  try {
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const exitCode = await runEnsembleCli(["--json-args", source, script], {
      cwd: directory,
      stdout,
      stderr,
      runRecordDir: null,
      createRuntime: async () => fakeRuntime()
    });
    assert.equal(exitCode, 0, stderr.text());
    assert.equal(stdout.text(), "256\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI reads parsed JSON args from an @file path", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-json-args-file-"));
  const script = path.join(directory, "workflow.js");
  const payload = path.join(directory, "payload.json");
  await writeFile(
    script,
    `
      export const meta = { name: "cli-json-args-file" };
      return { args, isArray: Array.isArray(args) };
    `
  );
  await writeFile(payload, JSON.stringify({ brief: "Analyse the API's quirks (part 2)", rounds: 3 }));

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli(["--json-args", "@payload.json", script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir: null,
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 0);
  assert.equal(
    stdout.text(),
    `{"args":{"brief":"Analyse the API's quirks (part 2)","rounds":3},"isArray":false}\n`
  );
  assert.equal(stderr.text(), "");
});

test("ensemble agent preserves a stdin prompt and accepts the same schema inline or from a file", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-agent-schema-"));
  const schema = {
    type: "object",
    required: ["answer"],
    additionalProperties: false,
    properties: {
      answer: { type: "string", enum: ["validated"] }
    }
  };
  await writeFile(path.join(directory, "schema.json"), JSON.stringify(schema));
  const prompt = " \t\nQuote-heavy: 'single' \"double\" $HOME `ticks`\nsecond line\\n\n \t";
  const engine = new FixedResponseEngine("codex", JSON.stringify({ answer: "validated" }));

  const inlineStdout = new CaptureStream();
  const inlineStderr = new CaptureStream();
  const inlineExit = await runEnsembleCli(
    ["agent", "--engine=codex", `--schema=${JSON.stringify(schema)}`, prompt],
    {
      cwd: directory,
      stdout: inlineStdout,
      stderr: inlineStderr,
      createRuntime: async (options) => fixedEngineRuntime(engine, 1, options)
    }
  );

  const fileStdout = new CaptureStream();
  const fileStderr = new CaptureStream();
  const fileExit = await runEnsembleCli(["agent", "--engine=codex", "--schema=@schema.json"], {
    cwd: directory,
    stdin: Readable.from([prompt]),
    stdout: fileStdout,
    stderr: fileStderr,
    createRuntime: async (options) => fixedEngineRuntime(engine, 1, options)
  });

  assert.equal(inlineExit, 0, inlineStderr.text());
  assert.equal(fileExit, 0, fileStderr.text());
  assert.equal(inlineStdout.text(), '{"answer":"validated"}\n');
  assert.equal(fileStdout.text(), inlineStdout.text());
  assert.deepEqual(engine.prompts, [prompt, prompt]);
});

test("ensemble agent resolves run-wide concurrency through ambient settings", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-agent-ambient-"));
  const configHome = path.join(directory, "config");
  const configFile = path.join(configHome, "ensemble", "config.json");
  await mkdir(path.dirname(configFile), { recursive: true });
  await writeFile(
    configFile,
    JSON.stringify({
      schema_version: 1,
      agent_ceiling: 7,
      concurrency: { codex: 3 }
    })
  );
  const observed: RuntimeOptions[] = [];

  const exitCode = await runEnsembleCli(
    ["agent", "--engine=codex", "--agent-ceiling=2", "use ambient settings"],
    {
      cwd: directory,
      env: { XDG_CONFIG_HOME: configHome },
      stdout: new CaptureStream(),
      stderr: new CaptureStream(),
      runRecordDir: null,
      createRuntime: async (options = {}) => {
        observed.push(options);
        return fakeRuntime();
      }
    }
  );

  assert.equal(exitCode, 0);
  assert.equal(observed[0]?.agentCeiling, 2);
  assert.deepEqual(observed[0]?.concurrencyCaps, { codex: 3 });
});

test("ensemble agent preserves successful schema-validated null stdout equivalence", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-agent-null-"));
  const script = path.join(directory, "workflow.js");
  const schema = { type: ["null", "string"] };
  await writeFile(
    script,
    `
      export const meta = { name: "validated-null-script" };
      return await agent("return null", {
        engine: "codex",
        schema: ${JSON.stringify(schema)}
      });
    `
  );

  const scriptedStdout = new CaptureStream();
  const scriptedStderr = new CaptureStream();
  const scriptedExit = await runEnsembleCli([script], {
    cwd: directory,
    stdout: scriptedStdout,
    stderr: scriptedStderr,
    createRuntime: async (options) =>
      fixedEngineRuntime(new FixedResponseEngine("codex", "null"), 1, options)
  });

  const directStdout = new CaptureStream();
  const directStderr = new CaptureStream();
  const directExit = await runEnsembleCli(
    ["agent", "--engine=codex", `--schema=${JSON.stringify(schema)}`, "return null"],
    {
      cwd: directory,
      stdout: directStdout,
      stderr: directStderr,
      createRuntime: async (options) =>
        fixedEngineRuntime(new FixedResponseEngine("codex", "null"), 1, options)
    }
  );

  assert.equal(scriptedExit, 0, scriptedStderr.text());
  assert.equal(directExit, 0, directStderr.text());
  assert.equal(scriptedStdout.text(), "null\n");
  assert.equal(directStdout.text(), scriptedStdout.text());
});

test("ensemble agent makes a missing worker result a failed terminal run with a sentinel", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-agent-no-dispatch-"));
  const runRecordDir = path.join(directory, "records");
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  // This runtime returns the value a collapsed direct-agent workflow used to
  // print as a clean `null`, but supplies no completed-worker evidence. The
  // launcher must make that absence supervisor-legible rather than treating
  // it as the valid schema-null result covered above.
  const runtime = fakeRuntime();
  runtime.agent = (async () => null) as unknown as EnsembleRuntime["agent"];

  const exitCode = await runEnsembleCli(["agent", "--engine=codex", "missing worker result"], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir,
    createRuntime: async () => runtime
  });

  assert.equal(exitCode, 1);
  assert.equal(
    stdout.text(),
    '{"partial":true,"reason":"failed","error":{"kind":"SingleAgentFailedError","message":"Agent failed without producing a result"},"completed":[]}\n'
  );
  assert.match(stderr.text(), /Agent failed without producing a result/);
  const announced = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/);
  assert.ok(announced, "a no-dispatch failure must retain the announced wake signal");
  const sentinel = JSON.parse(await readFile(announced[1]!, "utf8")) as {
    schema_version: number;
    kind: string;
    outcome: string;
    exit_code: number;
    workers: unknown;
    error: { kind: string; message: string } | null;
    teardown_error: { kind: string; message: string } | null;
    manifest: unknown;
    integrity: { algorithm: string; sentinel_sha256: string };
    ended_at: string;
  };
  const sealed = JSON.parse(
    await readFile(path.join(path.dirname(announced[1]!), "manifest.json"), "utf8")
  ) as { integrity: { manifest_sha256: string } };
  assert.deepEqual(sentinel, {
    schema_version: 4,
    kind: "completion_sentinel",
    outcome: "failed",
    exit_code: 1,
    // This runtime is injected and carries no progress model, so the
    // launcher observed no worker tally — null says so rather than
    // publishing a zeroed one it did not measure.
    workers: null,
    error: {
      kind: "SingleAgentFailedError",
      message: "Agent failed without producing a result"
    },
    // The run failed, and its teardown still ended cleanly.
    teardown_error: null,
    // A failed run still seals its archive, so the sentinel can attest it.
    manifest: { sha256: sealed.integrity.manifest_sha256 },
    integrity: { algorithm: "sha256", recipe: DIGEST_RECIPE, sentinel_sha256: sentinel.integrity.sentinel_sha256 },
    ended_at: sentinel.ended_at
  });
  assert.equal(sentinel.integrity.sentinel_sha256, selfDigest(sentinel, "integrity", "sentinel_sha256"));
});

test("ensemble agent turns schema retry exhaustion into a failed-run envelope", async () => {
  const schema = {
    type: "object",
    required: ["answer"],
    properties: { answer: { type: "string" } }
  };
  const engine = new FixedResponseEngine("codex", "not JSON");
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli(
    ["agent", "--engine=codex", `--schema=${JSON.stringify(schema)}`, "return JSON"],
    {
      stdout,
      stderr,
      createRuntime: async () => fixedEngineRuntime(engine, 2)
    }
  );

  assert.equal(exitCode, 1);
  const envelope = JSON.parse(stdout.text());
  assert.deepEqual(envelope.error, { kind: "invalid-json", message: "agent output did not contain parseable JSON" });
  assert.doesNotMatch(stdout.text(), /^null/m);
  assert.match(stderr.text(), /agent output did not contain parseable JSON/);
  assert.equal(engine.attempts, 2);
});

test("ensemble agent honours --max-attempts and rejects invalid values before any worker runs", async () => {
  // An engine that always returns empty text exhausts the attempt budget, so
  // the attempt count observed at the engine is the flag's honoured value —
  // the run's default (3) would show three attempts.
  const engine = new FixedResponseEngine("codex", "");
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli(["agent", "--engine=codex", "--max-attempts=2", "empty answers"], {
    stdout,
    stderr,
    createRuntime: async (options) => fixedEngineRuntime(engine, 3, options)
  });

  assert.equal(exitCode, 1);
  assert.equal(engine.attempts, 2);

  // The rejection path: an invalid value is a usage error before worker
  // creation — exit 2, one clean line, nothing dispatched.
  const rejectedEngine = new FixedResponseEngine("codex", "never reached");
  const rejectedStdout = new CaptureStream();
  const rejectedStderr = new CaptureStream();
  const rejectedExit = await runEnsembleCli(["agent", "--engine=codex", "--max-attempts=0", "prompt"], {
    stdout: rejectedStdout,
    stderr: rejectedStderr,
    createRuntime: async (options) => fixedEngineRuntime(rejectedEngine, 3, options)
  });

  assert.equal(rejectedExit, 2);
  assert.equal(rejectedEngine.attempts, 0);
  assert.match(rejectedStderr.text(), /--max-attempts value must be a positive integer; got 0/);
  assert.doesNotMatch(rejectedStderr.text(), /Usage: ensemble/);
  assert.doesNotMatch(rejectedStderr.text(), /at .*\(/, "usage errors print without a stack trace");
});

test("ensemble agent threads --strip to the worker and rejects unknown capabilities cleanly", async () => {
  // The fixed codex stub declares no capability table, so the runtime's
  // warning is the proof that the flag reached agent() rather than being
  // swallowed by the parser.
  const engine = new FixedResponseEngine("codex", "ran as usual");
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli(["agent", "--engine=codex", "--strip=skills", "prompt"], {
    stdout,
    stderr,
    createRuntime: async (options) => fixedEngineRuntime(engine, 3, options)
  });

  assert.equal(exitCode, 0);
  assert.equal(stdout.text(), '"ran as usual"\n');
  assert.match(stderr.text(), /^\[unsupported\] agent 1 on codex runs with its skills, which it asked to strip: /m);

  // The parser's own rejection: an unknown capability is a usage error
  // before worker creation — exit 2, one clean line, nothing dispatched.
  const rejectedEngine = new FixedResponseEngine("codex", "never reached");
  const rejectedStdout = new CaptureStream();
  const rejectedStderr = new CaptureStream();
  const rejectedExit = await runEnsembleCli(["agent", "--engine=codex", "--strip=shells", "prompt"], {
    stdout: rejectedStdout,
    stderr: rejectedStderr,
    createRuntime: async (options) => fixedEngineRuntime(rejectedEngine, 3, options)
  });

  assert.equal(rejectedExit, 2);
  assert.equal(rejectedEngine.attempts, 0);
  assert.match(rejectedStderr.text(), /--strip must name a capability from: skills, agents; got shells/);
  assert.doesNotMatch(rejectedStderr.text(), /at .*\(/, "usage errors print without a stack trace");
});

test("the workflow --strip tuning flag reaches the runtime as the run-wide strip", async () => {
  const captured: unknown[] = [];
  const engine = new FixedResponseEngine("codex", "done");
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-cli-strip-"));
  try {
    const workflowPath = path.join(dir, "strip.workflow.js");
    await writeFile(
      workflowPath,
      'export const meta = { name: "strip-probe", description: "run-wide strip" };\nreturn await agent("go", { engine: "codex" });\n'
    );
    const exitCode = await runEnsembleCli(["--strip", "agents", workflowPath], {
      stdout,
      stderr,
      createRuntime: async (options = {}) => {
        captured.push(options.strip);
        return fixedEngineRuntime(engine, 3, options);
      }
    });
    assert.equal(exitCode, 0);
    assert.deepEqual(captured, [["agents"]]);
    // The fixed engine declares no capability table, so the warning is proof
    // that the run-wide strip reached agent() itself.
    assert.match(stderr.text(), /^\[unsupported\] agent 1 on codex runs with its agents, /m);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensemble agent --identity prints the identified envelope and still fails on exhaustion", async () => {
  // Success: stdout matches agent()'s identified return contract exactly.
  const engine = new FixedResponseEngine("codex", "done");
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli(
    ["agent", "--engine=codex", "--identity", "--label=finder", "--phase=hunt", "go"],
    {
      stdout,
      stderr,
      createRuntime: async (options) => fixedEngineRuntime(engine, 1, options)
    }
  );
  assert.equal(exitCode, 0, stderr.text());
  assert.deepEqual(JSON.parse(stdout.text()), {
    label: "finder", phase: "hunt", output: "done", failure: null,
    answeredBy: { engine: "codex", model: null, family: null }
  });

  // Exhaustion: the envelope's null output is still the failure signal —
  // exit 1 with the partial envelope, never `{output: null}` at exit 0.
  const exhaustedEngine = new FixedResponseEngine("codex", "not JSON");
  const exhaustedStdout = new CaptureStream();
  const exhaustedStderr = new CaptureStream();
  const exhaustedExit = await runEnsembleCli(
    [
      "agent",
      "--engine=codex",
      "--identity",
      "--max-attempts=1",
      "--schema",
      '{"type":"object","additionalProperties":false,"required":["answer"],"properties":{"answer":{"type":"string"}}}',
      "go"
    ],
    {
      stdout: exhaustedStdout,
      stderr: exhaustedStderr,
      createRuntime: async (options) => fixedEngineRuntime(exhaustedEngine, 1, options)
    }
  );
  assert.equal(exhaustedExit, 1);
  const envelope = JSON.parse(exhaustedStdout.text()) as { partial?: boolean };
  assert.equal(envelope.partial, true);
});

test("ensemble agent persists label and phase in the durable record", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-agent-parity-"));
  const runRecordDir = path.join(directory, "records");
  const engine = new FixedResponseEngine("claude", "done");
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli(
    ["agent", "--engine=claude", "--label=reviewer-a", "--phase=verification", "check the patch"],
    {
      cwd: directory,
      stdout,
      stderr,
      runRecordDir,
      createRuntime: async (options) => fixedEngineRuntime(engine, 1, options)
    }
  );

  assert.equal(exitCode, 0, stderr.text());
  assert.equal(stdout.text(), '"done"\n');
  const records = [];
  for await (const record of glob(path.join(runRecordDir, "runs/**/agents/000001/agent.json"))) {
    records.push(record);
  }
  assert.equal(records.length, 1);
  const record = JSON.parse(await readFile(records[0]!, "utf8")) as {
    label: string | null;
    phase: string | null;
    fallback: unknown;
    answered_by: { entry: number; engine: string; model: string | null } | null;
  };
  assert.equal(record.label, "reviewer-a");
  assert.equal(record.phase, "verification");
  // A direct agent declares no chain, and the record says which target
  // answered even so: its own (entry -1).
  assert.equal(record.fallback, null);
  assert.deepEqual(record.answered_by, { entry: -1, engine: "claude", model: null });
});

test("the archive records the effort the engine actually served, beside the effort that was asked for", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-agent-effort-"));
  const runRecordDir = path.join(directory, "records");
  // The request and the service can disagree; the archive must not let the
  // request stand in for what ran.
  const engine = new FixedResponseEngine("codex", "done", { model: "gpt-5.6-terra", effort: "medium" });
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli(["agent", "--engine=codex", "--effort=low", "think"], {
    cwd: directory,
    stdout: new CaptureStream(),
    stderr,
    runRecordDir,
    createRuntime: async (options) => fixedEngineRuntime(engine, 1, options)
  });

  assert.equal(exitCode, 0, stderr.text());
  const records = [];
  for await (const record of glob(path.join(runRecordDir, "runs/**/agents/000001/agent.json"))) {
    records.push(record);
  }
  assert.equal(records.length, 1);
  const record = JSON.parse(await readFile(records[0]!, "utf8")) as {
    effort: string | null;
    resolved_effort: string | null;
    attempts: Array<{ resolved_effort: string | null }>;
  };
  assert.equal(record.effort, "low");
  assert.equal(record.resolved_effort, "medium");
  assert.equal(record.attempts[0]?.resolved_effort, "medium");
});

test("the retired --fallback-model flag names its script-side replacement, and a misplaced flag is still a placement error", async () => {
  let runtimeCreations = 0;
  for (const flag of [["--fallback-model=sonnet"], ["--fallback-model", "sonnet"]]) {
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const exitCode = await runEnsembleCli(["agent", "--engine=claude", ...flag, "prompt"], {
      stdout,
      stderr,
      createRuntime: async () => {
        runtimeCreations += 1;
        return fakeRuntime();
      }
    });
    assert.equal(exitCode, 2);
    assert.equal(stdout.text(), "");
    assert.equal(
      stderr.text(),
      "No run was started and nothing was recorded. --fallback-model was retired; use --fallback with a JSON fallback chain instead.\n"
    );
    assert.equal(runtimeCreations, 0);
  }

  const malformedStderr = new CaptureStream();
  const malformedExit = await runEnsembleCli(
    ["agent", "--engine=claude", "prompt", "--max-attempts"],
    {
      stdout: new CaptureStream(),
      stderr: malformedStderr,
      createRuntime: async () => {
        runtimeCreations += 1;
        return fakeRuntime();
      }
    }
  );

  assert.equal(malformedExit, 2);
  assert.equal(runtimeCreations, 0);
  // The placement scan runs first: a flag after the prompt is named as a
  // misplacement with its remedy, before parseArgs could misread it.
  assert.match(malformedStderr.text(), /Flag --max-attempts appears after the agent prompt/);
  assert.doesNotMatch(malformedStderr.text(), /\n\s+at /);
});

test("--timeout above the 32-bit timer bound is a usage error, not a platform surprise", async () => {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli(["--timeout=2147483648", "workflow.js"], { stdout, stderr });

  assert.equal(exitCode, 2);
  assert.match(stderr.text(), /--timeout value must be at most 2147483647 milliseconds; got 2147483648/);
  assert.doesNotMatch(stderr.text(), /Usage: ensemble/);

  // The bound is inclusive: the maximum representable delay is accepted (and
  // then the invocation is rejected on the missing script, which is the next
  // check in line — still exit 2, but for the script, not the flag).
  const boundaryStderr = new CaptureStream();
  const boundaryExit = await runEnsembleCli(["--timeout=2147483647", "no-such-workflow.js"], {
    stdout: new CaptureStream(),
    stderr: boundaryStderr
  });
  assert.equal(boundaryExit, 2);
  assert.doesNotMatch(boundaryStderr.text(), /--timeout value/);
  assert.match(boundaryStderr.text(), /Could not read workflow script/);
});

test("invalid --schema identifies its inline or resolved file source before creating a runtime", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-schema-refusal-"));
  try {
    await writeFile(path.join(directory, "answer.json"), JSON.stringify({ properties: 42 }));
    for (const engine of ["codex", "claude"]) {
      for (const [schema, source, location, remedy] of [
        ['{"type":123}', "the inline argument", "#/type", /"array", "boolean", "integer", "null", "number", "object", "string"/],
        ["@answer.json", path.join(directory, "answer.json"), "#/properties", /replace this value with a JSON object/]
      ] as const) {
        const stdout = new CaptureStream();
        const stderr = new CaptureStream();
        let created = false;
        const exitCode = await runEnsembleCli(["agent", "--engine", engine, "--schema", schema, "hello"], {
          cwd: directory,
          stdout,
          stderr,
          createRuntime: async () => { created = true; return fakeRuntime(); }
        });
        assert.equal(exitCode, 2);
        assert.equal(created, false);
        assert.equal(stdout.text(), "");
        assert.ok(stderr.text().startsWith(`No run was started and nothing was recorded. --schema from ${source}:`), stderr.text());
        assert.ok(stderr.text().includes(`at ${location}:`), stderr.text());
        assert.match(stderr.text(), remedy);
        assert.equal(stderr.text().split("\n").length, 2);
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ensemble agent reports option mistakes as stack-free usage errors", async () => {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli(["agent", "--unknown", "prompt"], {
    stdin: Readable.from([]),
    stdout,
    stderr
  });

  assert.equal(exitCode, 2);
  assert.equal(stdout.text(), "");
  assert.match(stderr.text(), /Unknown option "--unknown"/);
  assert.doesNotMatch(stderr.text(), /Usage: ensemble/, "a named-option rejection is one line, not a usage dump");
  assert.doesNotMatch(stderr.text(), /\n\s+at /);
});

test("ensemble agent names an invalid --engine value without repeating the flag", async () => {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  let runtimeCreations = 0;

  const exitCode = await runEnsembleCli(["agent", "--engine=nope", "prompt"], {
    stdin: Readable.from([]),
    stdout,
    stderr,
    createRuntime: async () => {
      runtimeCreations += 1;
      return fakeRuntime();
    }
  });

  assert.equal(exitCode, 2);
  assert.equal(stdout.text(), "");
  assert.equal(stderr.text(), "No run was started and nothing was recorded. --engine must be codex, claude, opencode, agy, or zcode; got nope\n");
  // The flag name must not be doubled, nor the separator a comma:
  // "--engine engine must be codex, claude, opencode, or zcode, got nope".
  assert.doesNotMatch(stderr.text(), /--engine engine must be codex, claude, opencode, or zcode, got nope/);
  assert.doesNotMatch(stderr.text(), /Usage: ensemble/);
  assert.equal(runtimeCreations, 0);
});

test("CLI renders named value mistakes in the must-be-got register without usage", async () => {
  const cases = [
    {
      argv: ["agent", "--engine=codex", "--isolation=sandbox", "prompt"],
      stderr: "--isolation must be worktree; got sandbox\n"
    },
    {
      // This deliberately reaches parseEngineName: an unknown map key is an
      // engine-name mistake, not an invalid budget value.
      argv: ["--budget=bogus=1", "workflow.js"],
      stderr: "--budget engine must be codex, claude, opencode, agy, or zcode; got bogus\n"
    },
    {
      argv: ["--budget=codex=-1", "workflow.js"],
      stderr: "--budget value must be a non-negative integer; got -1\n"
    },
    {
      argv: ["--concurrency=codex=0", "workflow.js"],
      stderr: "--concurrency value must be a positive integer; got 0\n"
    },
    {
      argv: ["--agent-ceiling=0", "workflow.js"],
      stderr: "--agent-ceiling value must be a positive integer or null; got 0\n"
    },
    {
      argv: ["--timeout=soon", "workflow.js"],
      stderr: "--timeout value must be a positive integer of milliseconds; got soon\n"
    },
    {
      argv: ["agent", "--engine=codex", "--max-attempts=0", "prompt"],
      stderr: "--max-attempts value must be a positive integer; got 0\n"
    }
  ];

  for (const entry of cases) {
    const stderr = new CaptureStream();
    const exitCode = await runEnsembleCli(entry.argv, {
      stdin: Readable.from([]),
      stdout: new CaptureStream(),
      stderr,
      createRuntime: async () => fakeRuntime()
    });

    assert.equal(exitCode, 2);
    assert.equal(stderr.text(), `No run was started and nothing was recorded. ${entry.stderr}`);
    assert.doesNotMatch(stderr.text(), /Usage: ensemble/);
  }
});

test("ensemble agent rejects misplaced tuning flags, duplicate scalar flags, and blank prompts before runtime creation", async () => {
  const cases = [
    {
      argv: ["--timeout", "1000", "agent", "--engine=codex", "prompt"],
      diagnostic: "ensemble: Run option --timeout must come after agent: ensemble agent --timeout 1000 --engine <engine> <prompt>"
    },
    {
      argv: ["agent", "--engine=codex", "prompt", "--timeout", "1000"],
      diagnostic: "ensemble: Tuning flag --timeout appears after the agent prompt; put tuning flags before the prompt"
    },
    {
      argv: ["agent", "--engine=codex", "--agent-ceiling=1", "--agent-ceiling=null", "prompt"],
      diagnostic: "Option --agent-ceiling may only be specified once"
    },
    {
      argv: ["agent", "--engine=codex", " \t "],
      diagnostic: "ensemble agent requires a prompt argument or a non-empty prompt on stdin"
    }
  ];

  for (const entry of cases) {
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    let runtimeCreations = 0;
    const exitCode = await runEnsembleCli(entry.argv, {
      stdin: Readable.from([]),
      stdout,
      stderr,
      createRuntime: async () => {
        runtimeCreations += 1;
        return fakeRuntime();
      }
    });

    assert.equal(exitCode, 2);
    assert.equal(stdout.text(), "");
    assert.equal(stderr.text(), `No run was started and nothing was recorded. ${entry.diagnostic}\n`);
    assert.equal(runtimeCreations, 0);
  }
});

test("ensemble agent accepts a dash-leading prompt after --", async () => {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli(["agent", "--engine=codex", "--", "--timeout"], {
    stdin: Readable.from([]),
    stdout,
    stderr,
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 0, stderr.text());
  assert.equal(stdout.text(), '"--timeout"\n');
});

test("a pre-terminator flag repeated in a dash-leading prompt is not a duplicate", async () => {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  // The prompt is the exact spelling of the flag used before the
  // terminator — the case the pre-fix scan false-rejected as a duplicate
  // option, and the discriminating input for the scan stopping at `--`.
  const exitCode = await runEnsembleCli(["agent", "--engine=codex", "--timeout", "5000", "--", "--timeout"], {
    stdin: Readable.from([]),
    stdout,
    stderr,
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 0, stderr.text());
  assert.equal(stdout.text(), '"--timeout"\n');
});

test("a boolean agent flag is scanned by its declared type, not a literal", async () => {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  // --identity consumes no value token, so the prompt right after it is
  // the prompt — and a tuning flag after that prompt is still misplaced.
  // The scan reads the option map's `type`, so this holds for any boolean
  // flag the map declares, present and future.
  const exitCode = await runEnsembleCli(
    ["agent", "--engine=codex", "--identity", "prompt", "--timeout", "1000"],
    {
      stdin: Readable.from([]),
      stdout,
      stderr,
      createRuntime: async () => fakeRuntime()
    }
  );

  assert.equal(exitCode, 2);
  assert.equal(stderr.text(), "No run was started and nothing was recorded. ensemble: Tuning flag --timeout appears after the agent prompt; put tuning flags before the prompt\n");
});

test("workflow invocation rejects duplicate scalar tuning flags before runtime creation", async () => {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  let runtimeCreations = 0;

  const exitCode = await runEnsembleCli(["--agent-ceiling=1", "--agent-ceiling=null", "workflow.js"], {
    stdout,
    stderr,
    createRuntime: async () => {
      runtimeCreations += 1;
      return fakeRuntime();
    }
  });

  assert.equal(exitCode, 2);
  assert.equal(stdout.text(), "");
  assert.equal(stderr.text(), "No run was started and nothing was recorded. Option --agent-ceiling may only be specified once\n");
  assert.equal(runtimeCreations, 0);
});

for (const detached of [false, true]) {
test(`ensemble agent reports a recoverable ${detached ? "detached commit" : "branch"} carrying the worker commit`, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-agent-worktree-"));
  await execFileAsync("git", ["init"], { cwd: directory });
  await execFileAsync("git", ["config", "user.email", "test@example.invalid"], { cwd: directory });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: directory });
  await writeFile(path.join(directory, "README.md"), "base\n");
  await execFileAsync("git", ["add", "README.md"], { cwd: directory });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: directory });

  const engine = new CommittingEngine(detached);
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  try {
    const exitCode = await runEnsembleCli(
      ["agent", "--engine=codex", "--isolation=worktree", "commit the receipt"],
      {
        cwd: directory,
        stdout,
        stderr,
        createRuntime: async (options) => fixedEngineRuntime(engine, 1, options)
      }
    );

    assert.equal(exitCode, 0, stderr.text());
    assert.equal(stdout.text(), '"committed"\n');
    const branch = detached
      ? stderr.text().match(/\(detached at ([a-f0-9]{40})\)/)?.[1]
      : stderr.text().match(/\((ensemble-workflows\/[^)]+)\)/)?.[1];
    assert.ok(branch, stderr.text());
    const { stdout: committed } = await execFileAsync("git", ["show", `${branch}:worker-receipt.txt`], {
      cwd: directory
    });
    assert.equal(committed, "WORKER_COMMIT_RECEIPT\n");
  } finally {
    if (engine.cwd !== null) {
      await execFileAsync("git", ["worktree", "remove", "--force", engine.cwd], { cwd: directory });
      await rm(path.dirname(engine.cwd), { recursive: true, force: true });
    }
    await rm(directory, { recursive: true, force: true });
  }
});
}

test("ensemble agent reports an unchanged worktree branch before removing it", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-agent-clean-worktree-"));
  await execFileAsync("git", ["init"], { cwd: directory });
  await execFileAsync("git", ["config", "user.email", "test@example.invalid"], { cwd: directory });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: directory });
  await writeFile(path.join(directory, "README.md"), "base\n");
  await execFileAsync("git", ["add", "README.md"], { cwd: directory });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: directory });

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  try {
    const exitCode = await runEnsembleCli(
      ["agent", "--engine=codex", "--isolation=worktree", "read without changing anything"],
      {
        cwd: directory,
        stdout,
        stderr,
        createRuntime: async (options) =>
          fixedEngineRuntime(new FixedResponseEngine("codex", "unchanged"), 1, options)
      }
    );

    assert.equal(exitCode, 0, stderr.text());
    assert.equal(stdout.text(), '"unchanged"\n');
    assert.match(
      stderr.text(),
      /\[worktree\] unchanged and removed .* \(ensemble-workflows\/[^)]+\): made by agent 1 attempt 1 on codex\n/
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(`${directory}.ensemble-workflows-worktrees`, { recursive: true, force: true });
  }
});

test("CLI reports an unreadable --json-args @file as a usage error", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-json-args-file-missing-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(script, `export const meta = { name: "cli-json-args-file-missing" }; return args;`);

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli(["--json-args", "@missing.json", script], {
    cwd: directory,
    stdout,
    stderr,
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 2);
  assert.equal(stdout.text(), "");
  assert.match(stderr.text(), /--json-args could not read .*missing\.json/);
  assert.doesNotMatch(stderr.text(), /Usage: ensemble/, "a named-option rejection is one line, not a usage dump");
  assert.doesNotMatch(stderr.text(), /\n\s+at /);
});

test("CLI reports a rejected option as exactly one line, exit 2", async () => {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli(["--unknown"], { stdout, stderr });

  assert.equal(exitCode, 2);
  assert.equal(stdout.text(), "");
  // The whole rejection surface: the named diagnostic alone. Usage belongs
  // to the invocation that named no work at all (the bin entrypoint test),
  // never to an option mistake, where it buries the actionable line.
  assert.equal(stderr.text(), "No run was started and nothing was recorded. ensemble: Unknown option before script path: --unknown\n");
});

test("CLI rejects empty caller identities as usage errors before starting a run", async () => {
  for (const argv of [
    ["--caller-identity", "   ", "workflow.js"],
    ["agent", "--engine=codex", "--caller-identity", "\t", "prompt"]
  ]) {
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const exitCode = await runEnsembleCli(argv, { stdout, stderr });

    assert.equal(exitCode, 2);
    assert.equal(stdout.text(), "");
    assert.match(stderr.text(), /--caller-identity must be a non-empty string/);
    assert.doesNotMatch(stderr.text(), /\n\s+at /, "usage errors print without a stack trace");
  }
});

test("CLI wires per-engine budget ceilings into the workflow runtime", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-budget-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "cli-budget" };
      const first = await agent("spend-codex", { engine: "codex" });
      let codexBlocked = false;
      try {
        await agent("codex-again", { engine: "codex" });
      } catch (error) {
        codexBlocked = /Token budget exhausted/.test(String(error?.message ?? error));
      }
      const claude = await agent("claude-ok", { engine: "claude" });
      return {
        first,
        codexBlocked,
        claude,
        codexRemaining: budget.remaining("codex"),
        claudeUnbounded: budget.remaining("claude") === Infinity
      };
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const runtimeOptions: RuntimeOptions[] = [];

  const exitCode = await runEnsembleCli([`--budget=codex=5`, script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir: null,
    createRuntime: async (options) => {
      const runtimeOption = options ?? {};
      runtimeOptions.push(runtimeOption);
      return budgetRuntime(runtimeOption);
    }
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(runtimeOptions[0]?.budgetCeilings, { codex: 5 });
  assert.equal(
    stdout.text(),
    "{\"first\":\"codex:spend-codex\",\"codexBlocked\":true,\"claude\":\"claude:claude-ok\",\"codexRemaining\":0,\"claudeUnbounded\":true}\n"
  );
  assert.equal(stderr.text(), "");
});

test("CLI wires per-engine concurrency caps into the runtime scheduler", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-concurrency-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "cli-concurrency" };
      await parallel([
        () => agent("c1", { engine: "codex" }),
        () => agent("c2", { engine: "codex" }),
        () => agent("c3", { engine: "codex" }),
        () => agent("h1", { engine: "claude", model: "test-model" }),
        () => agent("h2", { engine: "claude", model: "test-model" }),
        () => agent("h3", { engine: "claude", model: "test-model" })
      ]);
      return "done";
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const runtimeOptions: RuntimeOptions[] = [];
  const codexEngines: ScheduledTextEngine[] = [];
  const claudeEngines: ScheduledTextEngine[] = [];

  const exitCode = await runEnsembleCli([`--concurrency=codex=1`, `--concurrency=claude=2`, script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir: null,
    statusDir: null,
    createRuntime: async (options) => {
      const runtimeOption = options ?? {};
      runtimeOptions.push(runtimeOption);
      const codex = new ScheduledTextEngine("codex", runtimeOption.concurrencyCaps?.codex ?? 99);
      const claude = new ScheduledTextEngine("claude", runtimeOption.concurrencyCaps?.claude ?? 99);
      codexEngines.push(codex);
      claudeEngines.push(claude);
      return new EnsembleRuntime({
        engines: new EngineRegistry([codex, claude]),
        defaultTurnTimeoutMs: 1_000,
        defaultMaxAttempts: 1
      });
    }
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(runtimeOptions[0]?.concurrencyCaps, { codex: 1, claude: 2 });
  assert.equal(codexEngines[0]?.maxActive, 1);
  assert.equal(claudeEngines[0]?.maxActive, 2);
  assert.equal(stdout.text(), "\"done\"\n");
  assert.equal(stderr.text(), "");
});

test("CLI threads the config file's worker environment and opencode models into runtime construction", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-worker-env-"));
  const configHome = path.join(directory, "config");
  const configFile = path.join(configHome, "ensemble", "config.json");
  const script = path.join(directory, "workflow.js");
  await mkdir(path.dirname(configFile), { recursive: true });
  await writeFile(
    configFile,
    JSON.stringify({
      schema_version: 1,
      worker_environment: { claude: { ANTHROPIC_BASE_URL: "https://gateway.example" } },
      opencode_models: { "declared-model": { provider_model: "router/declared-model" } }
    })
  );
  await writeFile(script, `export const meta = { name: "cli-worker-env" }; return "done";`);
  const observed: RuntimeOptions[] = [];

  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout: new CaptureStream(),
    stderr: new CaptureStream(),
    env: { XDG_CONFIG_HOME: configHome },
    runRecordDir: null,
    createRuntime: async (options = {}) => {
      observed.push(options);
      return fakeRuntime();
    }
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(observed[0]?.workerEnvironment, {
    claude: { ANTHROPIC_BASE_URL: "https://gateway.example" }
  });
  assert.deepEqual(
    observed[0]?.openCodeModels?.map((model) => [model.key, model.providerModel]),
    [["declared-model", "router/declared-model"]]
  );

  // A run with no section behaves exactly as today: the option is absent,
  // not an empty object a later consumer might treat as a declaration.
  const bare = await mkdtemp(path.join(tmpdir(), "ensemble-cli-worker-env-absent-"));
  const bareScript = path.join(bare, "workflow.js");
  await writeFile(bareScript, `export const meta = { name: "cli-worker-env-absent" }; return "done";`);
  const bareObserved: RuntimeOptions[] = [];
  const bareExit = await runEnsembleCli([bareScript], {
    cwd: bare,
    stdout: new CaptureStream(),
    stderr: new CaptureStream(),
    env: { XDG_CONFIG_HOME: path.join(bare, "no-config") },
    runRecordDir: null,
    createRuntime: async (options = {}) => {
      bareObserved.push(options);
      return fakeRuntime();
    }
  });
  assert.equal(bareExit, 0);
  assert.equal(bareObserved[0]?.workerEnvironment, undefined);
  assert.equal(bareObserved[0]?.openCodeModels, undefined);
});

test("a run says which worker_environment entries hold a credential inline, and never the value", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-inline-credential-"));
  const configFile = path.join(directory, "ensemble", "config.json");
  const script = path.join(directory, "workflow.js");
  await mkdir(path.dirname(configFile), { recursive: true });
  await writeFile(script, `export const meta = { name: "cli-inline-credential" }; return "done";`);
  const stderrOf = async (workerEnvironment: unknown): Promise<string> => {
    await writeFile(configFile, JSON.stringify({ schema_version: 1, worker_environment: workerEnvironment }));
    const stderr = new CaptureStream();
    assert.equal(await runEnsembleCli([script], {
      cwd: directory, stdout: new CaptureStream(), stderr, env: { XDG_CONFIG_HOME: directory },
      runRecordDir: null, createRuntime: async () => fakeRuntime()
    }), 0);
    return stderr.text();
  };
  try {
    const inline = await stderrOf({
      claude: { ANTHROPIC_AUTH_TOKEN: "sentinel".repeat(3), ANTHROPIC_BASE_URL: "https://gateway.example" },
      codex: { GATEWAY_KEY: "sentinel".repeat(3) }
    });
    const notices = inline.split("\n").filter((line) => line.startsWith("[configuration] "));
    assert.equal(notices.length, 1);
    assert.ok(notices[0]!.includes(configFile));
    assert.match(notices[0]!, /worker_environment\.claude\.ANTHROPIC_AUTH_TOKEN, worker_environment\.codex\.GATEWAY_KEY/);
    assert.doesNotMatch(inline, /sentinel|ANTHROPIC_BASE_URL/);

    assert.doesNotMatch(await stderrOf({
      claude: { ANTHROPIC_AUTH_TOKEN: { file: "/keys/gateway" }, ANTHROPIC_API_KEY: "unused", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "64000" },
      codex: { TLS_KEY: "/etc/ssl/private/gateway.pem" }
    }), /\[configuration\]/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI wires the whole-workflow agent ceiling into runtime construction", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-agent-ceiling-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(script, `export const meta = { name: "cli-agent-ceiling" }; return "done";`);
  const observed: RuntimeOptions[] = [];

  const exitCode = await runEnsembleCli(["--agent-ceiling=2", script], {
    cwd: directory,
    stdout: new CaptureStream(),
    stderr: new CaptureStream(),
    runRecordDir: null,
    createRuntime: async (options = {}) => {
      observed.push(options);
      return fakeRuntime();
    }
  });

  assert.equal(exitCode, 0);
  assert.equal(observed[0]?.agentCeiling, 2);
});

test("CLI null agent ceiling lifts a machine default for one run", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-unbounded-agent-ceiling-"));
  const configHome = path.join(directory, "config");
  const configFile = path.join(configHome, "ensemble", "config.json");
  const script = path.join(directory, "workflow.js");
  await mkdir(path.dirname(configFile), { recursive: true });
  await writeFile(configFile, JSON.stringify({ schema_version: 1, agent_ceiling: 2 }));
  await writeFile(script, `export const meta = { name: "cli-unbounded-agent-ceiling" }; return "done";`);
  const observed: RuntimeOptions[] = [];

  try {
    const exitCode = await runEnsembleCli(["--agent-ceiling=null", script], {
      cwd: directory,
      stdout: new CaptureStream(),
      stderr: new CaptureStream(),
      env: { XDG_CONFIG_HOME: configHome },
      runRecordDir: null,
      createRuntime: async (options = {}) => {
        observed.push(options);
        return fakeRuntime();
      }
    });

    assert.equal(exitCode, 0);
    assert.equal(observed[0]?.agentCeiling, null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI rejects a zero agent ceiling as a usage error", async () => {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli(["--agent-ceiling=0", "unused.js"], {
    cwd: "/tmp",
    stdout,
    stderr,
    env: { XDG_CONFIG_HOME: "/definitely/absent" }
  });

  assert.equal(exitCode, 2);
  assert.equal(stdout.text(), "");
  assert.match(stderr.text(), /agent-ceiling.*positive integer/i);
});

test("CLI --timeout caps the whole-workflow run and times out a hanging script", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-timeout-"));
  const script = path.join(directory, "workflow.js");
  // The agent never resolves, so only the workflow timeout can end the run.
  await writeFile(
    script,
    `
      export const meta = { name: "cli-timeout" };
      await agent("hang", { engine: "codex" });
      return "never reached";
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli([`--timeout=50`, script], {
    cwd: directory,
    stdout,
    stderr,
    createRuntime: async () => hangingRuntime()
  });

  assert.equal(exitCode, 1);
  // No worker completed before the deadline, so the partial envelope is empty —
  // but it is still emitted, marking the stopped run rather than total loss,
  // and it names the deadline that ended it.
  assert.equal(
    stdout.text(),
    `{"partial":true,"reason":"timed-out","error":{"kind":"WorkflowTimeoutError","message":"Workflow timed out after 50ms"},"completed":[]}\n`
  );
  assert.match(stderr.text(), /Workflow timed out after 50ms/);
});

test("CLI --timeout emits completed worker outputs as a partial result", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-partial-"));
  const script = path.join(directory, "workflow.js");
  // The first worker finishes fast; the second hangs until the deadline. The
  // completed one must survive in the partial envelope rather than being lost.
  await writeFile(
    script,
    `
      export const meta = { name: "cli-partial" };
      await agent("done-fast", { engine: "codex", label: "alpha" });
      await agent("hang", { engine: "codex" });
      return "never reached";
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  // The deadline fires once the second worker hangs, so the first has
  // finished however slowly the host loads the script.
  const deadline = holdWorkflowDeadline();

  const exitCode = await runEnsembleCli([`--timeout=120`, script], {
    cwd: directory,
    stdout,
    stderr,
    createRuntime: async () =>
      new EnsembleRuntime({
        engines: new EngineRegistry([new HangOnPromptEngine("codex", 4, () => deadline.release()), new HangOnPromptEngine("claude", 4)]),
        defaultTurnTimeoutMs: 1_000,
        defaultMaxAttempts: 1
      })
  }).finally(() => deadline.restore());

  assert.equal(exitCode, 1);
  const envelope = JSON.parse(stdout.text()) as {
    partial: boolean;
    reason: string;
    completed: Array<{ engine: string; label: string | null; output: unknown }>;
  };
  assert.equal(envelope.partial, true);
  assert.equal(envelope.reason, "timed-out");
  assert.equal(envelope.completed.length, 1);
  assert.equal(envelope.completed[0]?.engine, "codex");
  assert.equal(envelope.completed[0]?.label, "alpha");
  assert.equal(envelope.completed[0]?.output, "codex:done-fast");
  assert.match(stderr.text(), /Workflow timed out after 120ms/);
});

test("CLI emits completed worker outputs when interrupted by SIGINT", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-interrupt-"));
  const script = path.join(directory, "workflow.js");
  // The first worker finishes fast; the second hangs until the interrupt. The
  // completed one must survive in the partial envelope rather than being lost.
  await writeFile(
    script,
    `
      export const meta = { name: "cli-interrupt" };
      await agent("done-fast", { engine: "codex", label: "alpha" });
      await agent("hang", { engine: "codex" });
      return "never reached";
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  // Interrupt only once the worker is genuinely hanging, and assert its
  // cancellation: the envelope alone would pass even with the worker left
  // running behind it, which is the exact failure this journey guards.
  const hangingEngine = new HangOnPromptEngine("codex", 4, () => process.emit("SIGINT"));

  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir: null,
    createRuntime: async () =>
      new EnsembleRuntime({
        engines: new EngineRegistry([hangingEngine]),
        defaultTurnTimeoutMs: 1_000,
        defaultMaxAttempts: 1
      })
  });

  assert.equal(exitCode, 130);
  assert.equal(hangingEngine.cancelCount, 1);

  const envelope = JSON.parse(stdout.text()) as {
    partial: boolean;
    reason: string;
    error: { kind: string; message: string };
    completed: Array<{ engine: string; label: string | null; output: unknown }>;
  };
  assert.equal(envelope.partial, true);
  assert.equal(envelope.reason, "interrupted");
  assert.deepEqual(envelope.error, { kind: "WorkflowInterruptedError", message: "Workflow interrupted by SIGINT" });
  assert.equal(envelope.completed.length, 1);
  assert.equal(envelope.completed[0]?.engine, "codex");
  assert.equal(envelope.completed[0]?.label, "alpha");
  assert.equal(envelope.completed[0]?.output, "codex:done-fast");
  assert.match(stderr.text(), /Interrupted \(SIGINT\) — partial result on stdout/);
});

test("run endings stop the script after an awaited parallel or pipeline", async () => {
  for (const combinator of ["parallel", "pipeline"]) {
    for (const ending of ["interrupted", "timed-out"]) {
      const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-combinator-ending-"));
      const script = path.join(directory, "workflow.js");
      const call = 'agent("hang", { engine: "codex" })';
      await writeFile(script, `
        export const meta = { name: "combinator-ending" };
        await ${combinator === "parallel" ? `parallel([() => ${call}])` : `pipeline(["item"], () => ${call})`};
        log("post-combinator side effect");
        return "must not resume";
      `);
      const stdout = new CaptureStream();
      const stderr = new CaptureStream();
      // Either ending lands once the combinator's call hangs.
      const deadline = holdWorkflowDeadline();
      const engine = new HangOnPromptEngine("codex", 1, () => {
        if (ending === "interrupted") process.emit("SIGINT");
        else deadline.release();
      });
      const exitCode = await runEnsembleCli(
        ending === "timed-out" ? ["--timeout=120", script] : [script],
        {
          cwd: directory,
          stdout,
          stderr,
          runRecordDir: null,
          createRuntime: async () => new EnsembleRuntime({
            engines: new EngineRegistry([engine]),
            defaultMaxAttempts: 1
          })
        }
      ).finally(() => deadline.restore());
      assert.equal(exitCode, ending === "interrupted" ? 130 : 1);
      assert.equal(engine.cancelCount, 1);
      assert.equal(JSON.parse(stdout.text()).reason, ending);
      assert.doesNotMatch(stderr.text(), /post-combinator side effect/);
    }
  }
});

test("a SIGTERM-stopped run exits 143 and records 143 on every durable surface", async () => {
  // The other interrupt signal takes the same convention (128 + 15): the
  // envelope names the signal, and the sentinel and result carry the code
  // the process will exit with.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-sigterm-"));
  const runRecordDir = path.join(directory, "records");
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "cli-sigterm" };
      await agent("hang", { engine: "codex" });
      return "never reached";
    `
  );
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const hangingEngine = new HangOnPromptEngine("codex", 4, () => process.emit("SIGTERM"));

  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir,
    createRuntime: async () =>
      new EnsembleRuntime({
        engines: new EngineRegistry([hangingEngine]),
        defaultTurnTimeoutMs: 1_000,
        defaultMaxAttempts: 1
      })
  });

  assert.equal(exitCode, 143);
  assert.deepEqual(JSON.parse(stdout.text()), {
    partial: true,
    reason: "interrupted",
    error: { kind: "WorkflowInterruptedError", message: "Workflow interrupted by SIGTERM" },
    completed: []
  });
  assert.match(stderr.text(), /Interrupted \(SIGTERM\) — partial result on stdout/);
  const announced = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/);
  assert.ok(announced);
  const sentinel = JSON.parse(await readFile(announced[1]!, "utf8")) as { outcome: string; exit_code: number };
  assert.deepEqual({ outcome: sentinel.outcome, exit_code: sentinel.exit_code }, { outcome: "interrupted", exit_code: 143 });
  const result = JSON.parse(await readFile(path.join(path.dirname(announced[1]!), "result.json"), "utf8")) as { exit_code: number };
  assert.equal(result.exit_code, 143);
});

test("a second interrupt during the handled shutdown is absorbed and the run still ends once, fully accounted", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-double-interrupt-"));
  const runRecordDir = path.join(directory, "records");
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "cli-double-interrupt" };
      await agent("hang", { engine: "codex" });
      return "never reached";
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  // The impatient operator: a second Ctrl-C right behind the first, and a
  // third while the worker is being torn down. In-process the signal's
  // default cannot fire, so the discriminating observation is the watch
  // itself: its handlers must still be installed during teardown (the
  // former code had removed them the moment the first signal landed), and
  // gone once the run has ended.
  const baselineListeners = process.listenerCount("SIGINT");
  let listenersDuringTeardown: number | null = null;
  const hangingEngine = new HangOnPromptEngine("codex", 4, () => {
    process.emit("SIGINT");
    process.emit("SIGINT");
  });
  const engineClose = hangingEngine.close.bind(hangingEngine);
  hangingEngine.close = async () => {
    listenersDuringTeardown = process.listenerCount("SIGINT");
    process.emit("SIGINT");
    await engineClose();
  };

  try {
    const exitCode = await runEnsembleCli([script], {
      cwd: directory,
      stdout,
      stderr,
      runRecordDir,
      createRuntime: async () =>
        new EnsembleRuntime({
          engines: new EngineRegistry([hangingEngine]),
          defaultTurnTimeoutMs: 1_000,
          defaultMaxAttempts: 1
        })
    });

    assert.equal(exitCode, 130);
    assert.equal(hangingEngine.cancelCount, 1, "the worker is torn down exactly once");
    assert.equal(listenersDuringTeardown, baselineListeners + 1, "the interrupt watch stays armed through teardown");
    assert.equal(process.listenerCount("SIGINT"), baselineListeners, "the watch is released once the run has ended");
    assert.deepEqual(JSON.parse(stdout.text()), {
      partial: true,
      reason: "interrupted",
      error: { kind: "WorkflowInterruptedError", message: "Workflow interrupted by SIGINT" },
      completed: []
    });
    // Every durable surface the hand-off line points at exists and agrees.
    const announced = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/);
    assert.ok(announced, stderr.text());
    const sentinel = JSON.parse(await readFile(announced[1]!, "utf8")) as { outcome: string; exit_code: number };
    assert.deepEqual({ outcome: sentinel.outcome, exit_code: sentinel.exit_code }, { outcome: "interrupted", exit_code: 130 });
    const runDirectory = path.dirname(announced[1]!);
    const manifest = JSON.parse(await readFile(path.join(runDirectory, "manifest.json"), "utf8")) as {
      status: string;
      ended_at: string | null;
      result: { exit_code: number | null };
    };
    assert.equal(manifest.status, "interrupted");
    assert.equal(typeof manifest.ended_at, "string");
    assert.equal(manifest.result.exit_code, 130);
    const result = JSON.parse(await readFile(path.join(runDirectory, "result.json"), "utf8")) as { exit_code: number };
    assert.equal(result.exit_code, 130);
    assert.match(stderr.text(), /Interrupted \(SIGINT\) — partial result on stdout/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an interrupt observed before the script body starts ends the run without starting it", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-early-interrupt-"));
  const runRecordDir = path.join(directory, "records");
  const script = path.join(directory, "workflow.js");
  const startedMarker = path.join(directory, "body.started");
  // The body announces itself twice over — a file and a progress line —
  // before doing anything else. Neither may appear: the signal landed
  // while the run was still being set up, after the sentinel announcement,
  // and a run declared interrupted then has no body to run.
  await writeFile(
    script,
    `
      export const meta = { name: "cli-early-interrupt" };
      require("node:fs").writeFileSync(${JSON.stringify(startedMarker)}, "started");
      log("[phase] waiting");
      return "unreached";
    `
  );

  const stdout = new CaptureStream();
  const stderr = new InterruptOnSentinelAnnouncementStream();
  try {
    const exitCode = await runEnsembleCli([script], {
      cwd: directory,
      stdout,
      stderr,
      runRecordDir,
      createRuntime: async () => fakeRuntime()
    });

    assert.equal(exitCode, 130);
    await assert.rejects(access(startedMarker), "the script body must not start once the run is declared interrupted");
    assert.doesNotMatch(stderr.text(), /\[phase\] waiting/);
    const lines = stderr.text().trimEnd().split("\n");
    assert.match(lines.at(-1) ?? "", /^Interrupted \(SIGINT\) — partial result on stdout$/, "the hand-off line is stderr's last line");
    assert.deepEqual(JSON.parse(stdout.text()), {
      partial: true,
      reason: "interrupted",
      error: { kind: "WorkflowInterruptedError", message: "Workflow interrupted by SIGINT" },
      completed: []
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI rejects a non-numeric --timeout with one clean line and exit code 2", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-timeout-bad-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(script, `export const meta = { name: "cli-timeout-bad" }; return "ok";`);

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli([`--timeout=soon`, script], {
    cwd: directory,
    stdout,
    stderr,
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 2);
  assert.equal(stdout.text(), "");
  assert.match(stderr.text(), /--timeout value must be a positive integer of milliseconds; got soon/);
  assert.doesNotMatch(stderr.text(), /Usage: ensemble/, "a named-option rejection is one line, not a usage dump");
});

test("CLI returns non-zero and writes errors to stderr when the script throws", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "cli-error" };
      throw new Error("bad workflow");
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 1);
  assert.equal(
    stdout.text(),
    `{"partial":true,"reason":"failed","error":{"kind":"Error","message":"bad workflow"},"completed":[]}\n`
  );
  assert.match(stderr.text(), /Error: bad workflow/);
});

test("CLI with run recording emits completed worker outputs when the script throws mid-run", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-failed-salvage-"));
  const script = path.join(directory, "workflow.js");
  const runRecordDir = path.join(directory, "records");
  // One worker finishes before the script blows up; its output must survive in
  // the salvage envelope — a late failure is not total loss.
  await writeFile(
    script,
    `
      export const meta = { name: "cli-failed-salvage" };
      await agent("done-fast", { engine: "codex", label: "alpha" });
      throw new Error("reduce stage exploded");
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir,
    createRuntime: async () => salvageRuntime()
  });

  assert.equal(exitCode, 1);
  const envelope = JSON.parse(stdout.text()) as {
    partial: boolean;
    reason: string;
    completed: Array<{ engine: string; label: string | null; output: unknown }>;
  };
  assert.equal(envelope.partial, true);
  assert.equal(envelope.reason, "failed");
  assert.equal(envelope.completed.length, 1);
  assert.equal(envelope.completed[0]?.engine, "codex");
  assert.equal(envelope.completed[0]?.label, "alpha");
  assert.equal(envelope.completed[0]?.output, "codex:done-fast");
  assert.match(stderr.text(), /reduce stage exploded/);
  await access(path.join(runRecordDir, "runs"));
});

test("CLI treats an option-looking token after the script path as a script arg", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-option-arg-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "option-arg" };
      return { args };
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli([script, "--not-a-tuning-flag"], {
    cwd: directory,
    stdout,
    stderr,
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 0);
  assert.equal(stdout.text(), "{\"args\":[\"--not-a-tuning-flag\"]}\n");
});

test("CLI rejects a tuning flag after the script path with pass-through guidance", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-misplaced-tuning-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "misplaced-tuning" };
      return { args };
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli([script, "--json-args", "@args.json"], {
    cwd: directory,
    stdout,
    stderr,
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 2);
  assert.equal(stdout.text(), "");
  assert.match(stderr.text(), /Run option --json-args appears after the script path/);
  assert.match(stderr.text(), /put `--` before the script path to pass it through/);
});

test("CLI passes a tuning-looking workflow argument through after --", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-tuning-pass-through-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "tuning-pass-through" };
      return { args };
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli(["--", script, "--json-args", "@args.json"], {
    cwd: directory,
    stdout,
    stderr,
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 0, stderr.text());
  assert.equal(stdout.text(), '{"args":["--json-args","@args.json"]}\n');
});

test("CLI fails the run loudly when the return value is not a JSON value", async () => {
  // The contract: the return value is printed, hashed, and archived, so a
  // non-JSON value fails the run with the offending path named — never a
  // silent collapse to null. One scenario per unserialisable kind.
  for (const scenario of [
    { name: "cycle", body: `const value = { name: "loop" };\nvalue.self = value;\nreturn value;`, offence: /return value\.self closes a cycle/ },
    { name: "function", body: `return { callback: () => "later" };`, offence: /return value\.callback is a function/ },
    { name: "bigint", body: `return { count: 10n };`, offence: /return value\.count is a BigInt/ }
  ]) {
    const directory = await mkdtemp(path.join(tmpdir(), `ensemble-cli-unserialisable-${scenario.name}-`));
    const script = path.join(directory, "workflow.js");
    await writeFile(script, `export const meta = { name: "cli-unserialisable-${scenario.name}" };\n${scenario.body}`);

    const stdout = new CaptureStream();
    const stderr = new CaptureStream();

    const exitCode = await runEnsembleCli([script], {
      cwd: directory,
      stdout,
      stderr,
      createRuntime: async () => fakeRuntime()
    });

    assert.equal(exitCode, 1, `${scenario.name}: ${stderr.text()}`);
    // The failure still salvages completed work through the partial envelope,
    // and the envelope carries the settlement error that ended the run.
    const envelope = JSON.parse(stdout.text()) as { reason: string; error: { kind: string; message: string }; completed: unknown[] };
    assert.equal(envelope.reason, "failed");
    assert.equal(envelope.error.kind, "WorkflowScriptError");
    assert.match(envelope.error.message, /workflow return value must be a JSON value/);
    assert.deepEqual(envelope.completed, []);
    assert.match(stderr.text(), /WorkflowScriptError: workflow return value must be a JSON value/);
    assert.match(stderr.text(), scenario.offence);
    // An authoring error is the author's to fix: one clean line, no stack.
    assert.doesNotMatch(stderr.text(), /\n\s+at /);
  }
});

test("CLI still prints null for a script with no top-level return", async () => {
  // A bare undefined return is not a lossy collapse — it is the documented
  // shape of a script that ends without `return`, and stays permitted.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-no-return-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(script, `export const meta = { name: "cli-no-return" };\nlog("ran");`);

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 0, stderr.text());
  assert.equal(stdout.text(), "null\n");
});

test("CLI entrypoint keeps exact usage streams under hostile colour variables", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-bin-"));
  const binPath = path.join(directory, "ensemble");
  const entrypointPath = fileURLToPath(new URL("../../src/cli/ensemble.js", import.meta.url));
  await symlink(entrypointPath, binPath);

  // The child environment comes from the shared hermetic constructor, which
  // strips colour and ambient ENSEMBLE_ variables in a different file from
  // this exact-stream guard — the hostile-ambient journey in
  // cli-process-estate.test.ts is what arms the strip.
  const result = spawnSync(process.execPath, [binPath], { encoding: "utf8", env: hermeticEstateEnvironment() });

  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  const expected = new CaptureStream();
  await runEnsembleCli([], { stdout: new CaptureStream(), stderr: expected, programName: binPath });
  assert.equal(result.stderr, expected.text());
});

test("usage names the program as the caller invoked it and keeps every line within 80 columns", async () => {
  // The word comes from what Node was handed: a script file reads as the
  // command the reader must type, a bin shim or symlink as itself.
  assert.equal(programNameFor(undefined), "ensemble");
  assert.equal(programNameFor("/opt/plugin/skills/ensemble-workflow/scripts/ensemble.mjs"), "node /opt/plugin/skills/ensemble-workflow/scripts/ensemble.mjs");
  assert.equal(programNameFor("/repo/dist/src/cli/ensemble.js"), "node /repo/dist/src/cli/ensemble.js");
  assert.equal(programNameFor("/home/me/.local/bin/ensemble"), "/home/me/.local/bin/ensemble");

  for (const programName of ["ensemble", "node ensemble.mjs"]) {
    const escaped = programName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const stderr = new CaptureStream();
    assert.equal(await runEnsembleCli([], { stdout: new CaptureStream(), stderr, programName }), 2);
    const text = stderr.text();
    const lines = text.split("\n");
    // Pre-fix the first line ran to 226 columns and every form named
    // `ensemble`, a binary that is not on PATH when the bundle runs under Node.
    for (const line of lines) {
      assert.ok(line.length <= 80, `${line.length} columns: ${line}`);
    }
    assert.match(lines[0] ?? "", new RegExp(`^Usage: ${escaped} \\[run options\\] <script\\.js>`));
    for (const form of ["agent --engine <engine>", "workflows", "holds \\[--json\\]", "holds answer <hold-id>"]) {
      assert.match(text, new RegExp(`\\n {7}${escaped} ${form}`), `${programName}: ${form}`);
    }
    assert.match(text, new RegExp(`Run \`${escaped} --help\` for orientation`));
    if (programName !== "ensemble") {
      assert.doesNotMatch(text, /(^|\s)ensemble (agent|workflows|holds|\[run options\])/);
    }

    // Every help answer and every subcommand's own usage holds the same
    // width: the standalone `holds answer` synopsis is the one that crosses
    // 80 columns under `node ensemble.mjs` unless it wraps like the rest.
    for (const argv of [["--help"], ["agent", "--help"], ["workflows", "--help"], ["holds", "--help"], ["holds", "answer", "--help"]]) {
      const help = new CaptureStream();
      assert.equal(await runEnsembleCli(argv, { stdout: help, stderr: new CaptureStream(), programName }), 0, argv.join(" "));
      for (const line of help.text().split("\n")) {
        assert.ok(line.length <= 80, `${argv.join(" ")} (${programName}): ${line.length} columns: ${line}`);
      }
      assert.match(help.text(), new RegExp(`^Usage: ${escaped} `), argv.join(" "));
    }

    // The subcommand usage lines and the agent diagnostics name the same program.
    const workflowsErr = new CaptureStream();
    assert.equal(await runEnsembleCli(["workflows", "extra"], { stdout: new CaptureStream(), stderr: workflowsErr, programName }), 2);
    assert.equal(workflowsErr.text(), `Usage: ${programName} workflows\n`);
    const answerHelp = new CaptureStream();
    assert.equal(await runEnsembleCli(["holds", "answer", "--help"], { stdout: answerHelp, stderr: new CaptureStream(), programName }), 0);
    assert.match(answerHelp.text(), new RegExp(`^Usage: ${escaped} holds answer <hold-id>`));
    const agentErr = new CaptureStream();
    assert.equal(
      await runEnsembleCli(["agent", "prompt"], { stdin: Readable.from([]), stdout: new CaptureStream(), stderr: agentErr, programName }),
      2
    );
    assert.equal(agentErr.text(), `No run was started and nothing was recorded. ${programName} agent requires --engine or --target\n`);
  }
});

test("an unregistered opencode call archives and counts no workers", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-registry-refusal-"));
  const stderr = new CaptureStream();
  const stdout = new CaptureStream();
  try {
    const exitCode = await runEnsembleCli(["agent", "--engine", "opencode", "--model", "undeclared", "hello"], {
      cwd: directory,
      env: { XDG_CONFIG_HOME: path.join(directory, "config"), ENSEMBLE_STATUS_ENABLED: "false" },
      stdout,
      stderr,
      runRecordDir: path.join(directory, "records"),
      createRuntime: async (options) => new EnsembleRuntime({
        ...options,
        engines: new EngineRegistry([new OpenCodeEngineAdapter({
          modelRegistry: createOpenCodeModelRegistry(options?.openCodeModels ?? [], options?.openCodeModelSource)
        })]),
        defaultMaxAttempts: 1
      })
    });
    assert.equal(exitCode, 1, stderr.text());
    assert.match(stdout.text(), /OpenCodeModelNotRegisteredError/);
    const message = (JSON.parse(stdout.text()) as { error: { message: string } }).error.message;
    assert.ok(message.includes(`opencode_models in the machine configuration (${path.join(directory, "config", "ensemble", "config.json")})`), message);
    assert.ok(!message.includes("$XDG_CONFIG_HOME"), message);
    const sentinelPath = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/)?.[1];
    assert.ok(sentinelPath);
    const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as { workers: unknown };
    assert.deepEqual(sentinel.workers, { done: 0, failed: 0, cut_short: 0, unsettled: 0 });
    const archivePath = announcedRunRecord(stderr.text()).archive_path;
    const manifest = JSON.parse(await readFile(path.join(archivePath, "manifest.json"), "utf8")) as { files: Array<{ path: string }> };
    assert.deepEqual(manifest.files.filter((file) => file.path.startsWith("agents/")), []);
    const agents: string[] = [];
    for await (const filename of glob(path.join(archivePath, "agents", "**", "agent.json"))) {
      agents.push(filename);
    }
    assert.deepEqual(agents, []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("blank prompt refusals name the absolute launcher from another directory", () => {
  const launcher = fileURLToPath(new URL("../../../plugin/skills/ensemble-workflow/scripts/ensemble.mjs", import.meta.url));
  for (const prompt of [undefined, "", " \t "]) {
    for (const input of ["", " \n "]) {
      const result = spawnSync(process.execPath, [launcher, "agent", "--engine", "codex", ...(prompt === undefined ? [] : [prompt])], {
        cwd: process.env.HOME,
        input,
        encoding: "utf8",
        env: hermeticEstateEnvironment()
      });
      assert.equal(result.status, 2);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, `No run was started and nothing was recorded. node ${launcher} agent requires a prompt argument or a non-empty prompt on stdin\n`);
    }
  }
});

test("unknown options name the invoked launcher path for agent and workflow runs", async () => {
  const launcher = fileURLToPath(new URL("../../../plugin/skills/ensemble-workflow/scripts/ensemble.mjs", import.meta.url));
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-option-path-"));
  const invoked = path.join(directory, "operator's launcher.mjs");
  try {
    await symlink(launcher, invoked);
    for (const script of [launcher, invoked]) {
      for (const argv of [
        ["agent", "--engine", "codex", "--modle", "example", "prompt"],
        ["agent", "--engine=codex", "--modle=example", "prompt"],
        ["agent", "--unknown", "prompt"],
        ["--unknown", "workflow.js"]
      ]) {
        const result = spawnSync(process.execPath, [script, ...argv], {
          cwd: process.env.HOME,
          encoding: "utf8",
          env: hermeticEstateEnvironment()
        });
        assert.equal(result.status, 2, result.stderr);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr.trimEnd().split("\n").length, 1, result.stderr);
        const command = programNameFor(script);
        assert.ok(result.stderr.startsWith(`No run was started and nothing was recorded. ${command}${argv[0] === "agent" ? " agent" : ""}: Unknown option`), result.stderr);
        assert.ok(result.stderr.includes(argv.find((arg) => arg.startsWith("--modle") || arg === "--unknown")!), result.stderr);
        if (argv.some((arg) => arg.startsWith("--modle"))) {
          assert.match(result.stderr, /Did you mean "--model"\?/);
        }
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("unknown agent option hints round-trip the complete prompt through a POSIX shell", () => {
  const launcher = fileURLToPath(new URL("../../../plugin/skills/ensemble-workflow/scripts/ensemble.mjs", import.meta.url));
  for (const prompt of [
    "--don't stop", "--it's", "--say 'hello'. Keep going", "--set x=1 please", "--unknown=value=twice",
    '--cost is $HOME today', '--literal `printf expanded`', '--literal $(printf expanded)',
    '--quotes "double" and \\backslash', "--line one\nline two", "--it's $HOME=1 `printf expanded`"
  ]) {
    const result = spawnSync(process.execPath, [launcher, "agent", "--engine", "codex", prompt], {
      encoding: "utf8",
      env: hermeticEstateEnvironment()
    });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    const prefix = `No run was started and nothing was recorded. node ${launcher} agent: Unknown option ${JSON.stringify(prompt)}. For a dash-leading prompt, put it after --, as in: `;
    assert.ok(result.stderr.startsWith(prefix), result.stderr);
    const example = result.stderr.slice(prefix.length).replace(/\n$/, "");
    const pasted = spawnSync("/bin/sh", ["-c", `set -- ${example}; printf '%s\\0' "$@"`], {
      encoding: "utf8",
      env: { ...hermeticEstateEnvironment(), HOME: "/expanded-home" }
    });
    assert.equal(pasted.status, 0, pasted.stderr);
    assert.equal(pasted.stderr, "");
    assert.equal(pasted.stdout, `--\0${prompt}\0`, prompt);
  }
});

test("CLI entrypoint keeps every exit-2 path on stderr", () => {
  const entrypointPath = fileURLToPath(new URL("../../src/cli/ensemble.js", import.meta.url));
  const cases = [
    { argv: ["--unknown"], stderr: `node ${entrypointPath}: Unknown option before script path: --unknown\n` },
    {
      argv: ["agent", "--unknown", "prompt"],
      stderr:
        `node ${entrypointPath} agent: Unknown option "--unknown". For a dash-leading prompt, put it after --, as in: -- '--unknown'\n`
    },
    { argv: ["agent", "--modle", "some-model", "prompt"], stderr: `node ${entrypointPath} agent: Unknown option "--modle". Did you mean "--model"?\n` },
    { argv: ["agent", "--modle=some-model", "prompt"], stderr: `node ${entrypointPath} agent: Unknown option "--modle=some-model". Did you mean "--model"?\n` },
    { argv: ["--timeout"], stderr: "Option --timeout expects a value\n" },
    // The compiled entrypoint is named by its absolute invocation path.
    { argv: ["workflows", "extra"], stderr: `Usage: node ${entrypointPath} workflows\n` },
    { argv: ["holds", "--unknown"], stderr: `Unknown option for node ${entrypointPath} holds: --unknown\n` },
    { argv: ["holds", "extra"], stderr: `Unexpected argument for node ${entrypointPath} holds: extra\n` },
    { argv: ["holds", "--scope"], stderr: "--scope requires a non-empty value\n" },
    { argv: ["holds", "--scope=", "--all"], stderr: "--scope requires a non-empty value\n" },
    { argv: ["holds", "--scope", "named", "--all"], stderr: "--scope and --all cannot be used together\n" }
  ];

  for (const { argv, stderr } of cases) {
    const result = spawnSync(process.execPath, [entrypointPath, ...argv], {
      encoding: "utf8",
      env: hermeticEstateEnvironment()
    });
    assert.equal(result.status, 2, argv.join(" "));
    assert.equal(result.stdout, "", argv.join(" "));
    if (argv[0] === "workflows") {
      assert.equal(result.stderr.replace(/\s+/g, " ").trim(), stderr.trim(), argv.join(" "));
    } else {
      assert.equal(result.stderr, argv[0] === "holds" ? stderr : `No run was started and nothing was recorded. ${stderr}`, argv.join(" "));
    }
  }
});

test("top-level help states each stdout format without promising JSON for prose listings", () => {
  const entrypointPath = fileURLToPath(new URL("../../src/cli/ensemble.js", import.meta.url));
  const result = spawnSync(process.execPath, [entrypointPath, "--help"], {
    encoding: "utf8",
    env: hermeticEstateEnvironment()
  });

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /Workflow and agent runs return JSON on stdout\./);
  assert.match(result.stdout, /workflows and holds list prose on stdout; holds --json lists JSON\./);
  assert.match(result.stdout, /--help and --version print text on stdout\. Diagnostics go to stderr\./);
  assert.doesNotMatch(result.stdout, /Results are JSON on stdout/);
});

test("the CLI attributes effective budget and timeout to the layers that actually decided them", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-effective-"));
  const runRecordDir = path.join(directory, "records");
  const engine = new FixedResponseEngine("codex", "done");
  const stderr = new CaptureStream();

  // One flag supplied, one left to its default: the manifest must tell
  // them apart from the producer's own resolution, not from test-supplied
  // attributions.
  const exitCode = await runEnsembleCli(
    ["agent", "--engine=codex", "--budget", "codex=50000", "--timeout", "90000", "work"],
    {
      cwd: directory,
      stdout: new CaptureStream(),
      stderr,
      runRecordDir,
      createRuntime: async (options) => fixedEngineRuntime(engine, 1, options)
    }
  );
  assert.equal(exitCode, 0, stderr.text());

  const manifests = [];
  for await (const manifest of glob(path.join(runRecordDir, "runs/**/manifest.json"))) {
    manifests.push(manifest);
  }
  assert.equal(manifests.length, 1);
  const manifest = JSON.parse(await readFile(manifests[0]!, "utf8")) as {
    budget_ceilings: Record<string, { value: number | null; layer: string }>;
    run_timeout_ms: { value: number | null; layer: string };
  };
  assert.deepEqual(manifest.budget_ceilings.codex, { value: 50_000, layer: "flag" });
  assert.deepEqual(manifest.budget_ceilings.claude, { value: null, layer: "default" });
  assert.deepEqual(manifest.budget_ceilings.opencode, { value: null, layer: "default" });
  assert.deepEqual(manifest.run_timeout_ms, { value: 90_000, layer: "flag" });
});

test("--help, -h, and --version answer a cold arrival at exit 0", async () => {
  for (const flag of ["--help", "-h"]) {
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    assert.equal(await runEnsembleCli([flag], { stdout, stderr }), 0);
    assert.match(stdout.text(), /^Usage: ensemble /);
    assert.equal(stderr.text(), "");
  }

  const stdout = new CaptureStream();
  assert.equal(await runEnsembleCli(["--version"], { stdout, stderr: new CaptureStream() }), 0);
  assert.match(stdout.text().trim(), /^\d+\.\d+\.\d+/);

  // Per-subcommand help is an answer, never a usage *error*: exit 0.
  for (const argv of [["workflows", "--help"], ["holds", "--help"], ["holds", "answer", "--help"], ["agent", "--help"]]) {
    const subStdout = new CaptureStream();
    assert.equal(await runEnsembleCli(argv, { stdout: subStdout, stderr: new CaptureStream() }), 0);
    assert.match(subStdout.text(), /Usage: ensemble/);
  }
});

test("ensemble holds serves the two listing contracts: one scope's view, and machine-wide", async () => {
  // Answer paths contain the other hold's id; only listing rows name holds.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-hold-s-"));
  const dataHome = path.join(directory, "data-home");
  const holdsRoot = path.join(dataHome, "ensemble", "holds");
  const record = (holdId: string, scope: string | null, scopeSegment: string): Record<string, unknown> => ({
    schema_version: 2,
    kind: "ensemble_hold",
    run_id: "run-x",
    hold_id: holdId,
    nonce: `${holdId}-nonce`,
    scope,
    content: `question from ${holdId}`,
    verdicts: ["ok"],
    raised_at: new Date(0).toISOString(),
    timeout_at: null,
    cwd: "/nowhere",
    // No liveness evidence: never guessed dead, so the listing keeps it.
    owner: { host: "elsewhere.invalid", pid: 1, start_ticks: null },
    decision_path: path.join(holdsRoot, scopeSegment, `${holdId}.decision.json`)
  });
  await mkdir(path.join(holdsRoot, "scope-lead-a"), { recursive: true });
  await mkdir(path.join(holdsRoot, "shared"), { recursive: true });
  await writeFile(
    path.join(holdsRoot, "scope-lead-a", "hold-a.json"),
    JSON.stringify(record("hold-a", "lead-a", "scope-lead-a"))
  );
  await writeFile(path.join(holdsRoot, "shared", "hold-s.json"), JSON.stringify(record("hold-s", null, "shared")));

  // The scoped view: exactly the named scope's holds, the shared scope
  // never among them.
  const scoped = new CaptureStream();
  assert.equal(
    await runEnsembleCli(["holds", "--scope", "lead-a"], {
      stdout: scoped,
      stderr: new CaptureStream(),
      env: { XDG_DATA_HOME: dataHome }
    }),
    0
  );
  assert.match(scoped.text(), /^hold-a\t/m);
  assert.doesNotMatch(scoped.text(), /^hold-s\t/m);

  // The inherited variable scopes the default view the same way.
  const inherited = new CaptureStream();
  assert.equal(
    await runEnsembleCli(["holds"], {
      stdout: inherited,
      stderr: new CaptureStream(),
      env: { XDG_DATA_HOME: dataHome, ENSEMBLE_HOLD_SCOPE: "lead-a" }
    }),
    0
  );
  assert.match(inherited.text(), /^hold-a\t/m);
  assert.doesNotMatch(inherited.text(), /^hold-s\t/m);

  // Machine-wide (--all, or keyless): every scope, shared included.
  const machineWide = new CaptureStream();
  assert.equal(
    await runEnsembleCli(["holds", "--all", "--json"], {
      stdout: machineWide,
      stderr: new CaptureStream(),
      env: { XDG_DATA_HOME: dataHome, ENSEMBLE_HOLD_SCOPE: "lead-a" }
    }),
    0
  );
  const parsed = JSON.parse(machineWide.text()) as { holds: Array<{ hold_id: string }>; retired: unknown[] };
  assert.deepEqual(parsed.holds.map((hold) => hold.hold_id).sort(), ["hold-a", "hold-s"]);
  assert.deepEqual(parsed.retired, []);

  // Naming a scope and forcing machine-wide contradict: a usage error.
  const conflicted = new CaptureStream();
  assert.equal(
    await runEnsembleCli(["holds", "--scope", "lead-a", "--all"], {
      stdout: new CaptureStream(),
      stderr: conflicted,
      env: { XDG_DATA_HOME: dataHome }
    }),
    2
  );
  assert.equal(conflicted.text(), "--scope and --all cannot be used together\n");
});

test("the help answers carry orientation beyond the bare usage grammar", async () => {
  const topLevel = new CaptureStream();
  assert.equal(await runEnsembleCli(["--help"], { stdout: topLevel, stderr: new CaptureStream() }), 0);
  assert.match(topLevel.text(), /^Usage: ensemble /);
  // Pre-fix, --help printed exactly the exit-2 usage screen and nothing more.
  assert.match(topLevel.text(), /Subcommands: agent/);
  assert.match(topLevel.text(), /Each subcommand answers its own --help/);

  const agentHelp = new CaptureStream();
  assert.equal(await runEnsembleCli(["agent", "--help"], { stdout: agentHelp, stderr: new CaptureStream() }), 0);
  assert.match(agentHelp.text(), /prompt is the single positional\s+argument, or stdin when omitted/);
  assert.match(agentHelp.text(), /--identity wraps the result/);
  assert.match(agentHelp.text(), /--engine [^ )]*\bagy\b/);
});

test("an agent flag placed after the prompt is rejected as a misplacement", async () => {
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli(["agent", "--engine=codex", "do the work", "--model=gpt-5.6-terra"], {
    stdout: new CaptureStream(),
    stderr,
    createRuntime: async () => {
      throw new Error("nothing should spawn");
    }
  });
  assert.equal(exitCode, 2);
  assert.match(stderr.text(), /Flag --model=gpt-5\.6-terra appears after the agent prompt/);
  assert.match(stderr.text(), /put flags before the prompt/);

  // The terminator still passes a dash-leading prompt through untouched.
  const engine = new FixedResponseEngine("codex", "ok");
  const stdout = new CaptureStream();
  const passthroughExit = await runEnsembleCli(["agent", "--engine=codex", "--", "--model=not-a-flag"], {
    stdout,
    stderr: new CaptureStream(),
    createRuntime: async (options) => fixedEngineRuntime(engine, 1, options)
  });
  assert.equal(passthroughExit, 0);
});

test("an empty workflows catalogue says what it found and where it looked", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-empty-workflows-"));
  const dataHome = path.join(directory, "data-home");
  const stdout = new CaptureStream();

  const exitCode = await runEnsembleCli(["workflows"], {
    cwd: directory,
    stdout,
    stderr: new CaptureStream(),
    env: { XDG_DATA_HOME: dataHome }
  });

  assert.equal(exitCode, 0);
  assert.match(stdout.text(), /No saved workflows found/);
  assert.ok(stdout.text().includes(path.join(directory, ".claude", "ensemble", "workflows")));
  assert.ok(stdout.text().includes(path.join(dataHome, "ensemble", "workflows")));
});

test("CLI holds renders real verdict choices and a bounced answer's rejection feedback", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-holds-"));
  const dataHome = path.join(directory, "data-home");
  const sharedDir = path.join(dataHome, "ensemble", "holds", "shared");
  await mkdir(sharedDir, { recursive: true });
  const record = (holdId: string, extra: Record<string, unknown>): Record<string, unknown> => ({
    schema_version: 2,
    kind: "ensemble_hold",
    run_id: `run-${holdId}`,
    hold_id: holdId,
    nonce: `${holdId}-nonce`,
    scope: null,
    content: `question from ${holdId}`,
    verdicts: ["approve", "reject"],
    raised_at: new Date(0).toISOString(),
    timeout_at: null,
    cwd: directory,
    // No start ticks: the raiser is never guessed dead, so the hold is listed.
    owner: { host: "elsewhere.invalid", pid: 2 ** 30, start_ticks: null },
    decision_path: path.join(sharedDir, `${holdId}.decision.json`),
    ...extra
  });
  await writeFile(
    path.join(sharedDir, "bounced-hold.json"),
    JSON.stringify(
      record("bounced-hold", {
        answer_rejection: {
          reason: "invalid-verdict",
          attempted_verdict: "later",
          attempted_verdict_state: "submitted",
          rejected_at: new Date(1).toISOString()
        }
      })
    )
  );
  await writeFile(path.join(sharedDir, "open-hold.json"), JSON.stringify(record("open-hold", {})));
  const stdout = new CaptureStream();

  assert.equal(await runEnsembleCli(["holds"], { cwd: directory, stdout, stderr: new CaptureStream(), programName: "node /opt/ensemble.mjs", env: { XDG_DATA_HOME: dataHome } }), 0);
  assert.match(stdout.text(), /verdicts: approve \| reject/);
  // Each verdict's ready command comes first, then the form for a decider
  // writing the file by hand.
  assert.ok(
    stdout.text().includes(
      "  answer:   node /opt/ensemble.mjs holds answer 'open-hold' --verdict='approve'\n" +
        "            node /opt/ensemble.mjs holds answer 'open-hold' --verdict='reject'\n" +
        '  by hand:  write {"nonce":"open-hold-nonce"'
    ),
    stdout.text()
  );
  // The template spells an accepted verdict and names the alternatives, so a
  // decider copying it writes an answer the runtime accepts.
  assert.match(stdout.text(), /"verdict":"approve".*\(or use "reject"\)/);
  assert.match(stdout.text(), /"nonce":"open-hold-nonce","verdict":"approve"/);
  assert.doesNotMatch(stdout.text(), /"verdict":"…"/);
  // The bounced answer's feedback rides the listing; the untouched hold has none.
  assert.match(stdout.text(), /rejected: invalid-verdict \("later"\) at 1970-01-01T00:00:00\.001Z$/m);
  assert.equal(stdout.text().match(/rejected: /g)?.length, 1);
});

test("an unpinned Claude worker's resolution notice names the served model, like the Codex line", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-claude-resolved-"));
  const engine = new FixedResponseEngine("claude", "done", { model: "claude-opus-5" });
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli(["agent", "--engine=claude", "greet"], {
    cwd: directory,
    stdout: new CaptureStream(),
    stderr,
    runRecordDir: null,
    createRuntime: async (options) => fixedEngineRuntime(engine, 1, options)
  });

  assert.equal(exitCode, 0, stderr.text());
  assert.match(stderr.text(), /\[claude\] agent 1 runs unpinned — no model pinned; the ambient default applies/);
  assert.match(stderr.text(), /\[claude\] agent 1 runs unpinned — resolved ambient default: claude-opus-5/);
});

test("CLI workflows lists saved workflows and notes unparseable files without crashing", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-workflows-"));
  const userData = await mkdtemp(path.join(tmpdir(), "ensemble-cli-workflows-user-"));
  const projectRegistry = path.join(directory, ".claude", "ensemble", "workflows");
  const userRegistry = path.join(userData, "ensemble", "workflows");
  await mkdir(projectRegistry, { recursive: true });
  await mkdir(userRegistry, { recursive: true });
  await writeFile(
    path.join(projectRegistry, "summarise.js"),
    `
      export const meta = { name: "summarise", description: "Summarise findings" };
      return "ok";
    `
  );
  await writeFile(path.join(projectRegistry, "broken.js"), `return "not a workflow";`);
  await writeFile(
    path.join(userRegistry, "verify.js"),
    `
      export const meta = { name: "verify", description: "Verify a claim" };
      return "ok";
    `
  );
  await writeFile(
    path.join(userRegistry, "summarise.js"),
    `
      export const meta = { name: "summarise", description: "Personal summary" };
      return "ok";
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli(["workflows"], {
    cwd: directory,
    stdout,
    stderr,
    env: { XDG_DATA_HOME: userData }
  });

  assert.equal(exitCode, 0);
  assert.equal(
    stdout.text(),
    `summarise\tSummarise findings\tproject\t${path.join(projectRegistry, "summarise.js")}\n` +
      `summarise\tPersonal summary\tuser (shadowed by project)\t${path.join(userRegistry, "summarise.js")}\n` +
      `verify\tVerify a claim\tuser\t${path.join(userRegistry, "verify.js")}\n`
  );
  assert.match(stderr.text(), /\[workflows\] skipped .*broken\.js: Workflow script must begin with `export const meta = \{ \.\.\. \}`/);
});

test("CLI removes the live status snapshot after a run", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-status-run-"));
  const statusDir = await mkdtemp(path.join(tmpdir(), "ensemble-cli-status-dir-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "status-run" };
      phase("work");
      await parallel([
        () => agent("a", { engine: "codex" }),
        () => agent("b", { engine: "codex" })
      ]);
      return "ok";
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    statusDir,
    createRuntime: async () =>
      new EnsembleRuntime({
        engines: new EngineRegistry([new ScheduledTextEngine("codex", 2), new ScheduledTextEngine("claude", 2)]),
        defaultTurnTimeoutMs: 1_000,
        defaultMaxAttempts: 1
      })
  });

  assert.equal(exitCode, 0, stderr.text());
  // The run's own file is gone: nothing published remains in the directory.
  assert.deepEqual((await readdir(statusDir)).filter(isStatusFileName), []);
});

test("CLI removes the live status file only after the completion sentinel is written", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-status-handoff-"));
  const statusDir = await mkdtemp(path.join(tmpdir(), "ensemble-cli-status-handoff-dir-"));
  const runRecordDir = path.join(directory, "store");
  const script = path.join(directory, "workflow.js");
  await writeFile(script, 'export const meta = { name: "status-handoff" }; return "ok";');

  const statusFiles = async () => (await readdir(statusDir)).filter(isStatusFileName);
  const sentinelPresent = async (stderrText: string) => {
    const sentinelPath = stderrText.match(/\[sentinel\] will write (\S+) when the run ends/)?.[1];
    assert.ok(sentinelPath, `no sentinel announced:\n${stderrText}`);
    return access(sentinelPath).then(() => true, () => false);
  };
  const stderr = new CaptureStream();
  const writeTerminal = CompletionSentinel.prototype.writeTerminal;
  const close = StatusFileWriter.prototype.close;
  let statusDuringSentinelWrite = null as Array<ProgressSnapshot["state"]> | null;
  let sentinelAtStatusRemoval = null as boolean | null;
  CompletionSentinel.prototype.writeTerminal = async function (this: CompletionSentinel, ...args) {
    statusDuringSentinelWrite = await Promise.all(
      (await statusFiles()).map(async (name) => (JSON.parse(await readFile(path.join(statusDir, name), "utf8")) as ProgressSnapshot).state)
    );
    return writeTerminal.apply(this, args);
  };
  StatusFileWriter.prototype.close = async function (this: StatusFileWriter) {
    sentinelAtStatusRemoval = await sentinelPresent(stderr.text());
    return close.apply(this);
  };
  try {
    const exitCode = await runEnsembleCli([script], { cwd: directory, stderr, statusDir, runRecordDir });
    assert.equal(exitCode, 0, stderr.text());
  } finally {
    CompletionSentinel.prototype.writeTerminal = writeTerminal;
    StatusFileWriter.prototype.close = close;
  }

  assert.deepEqual(statusDuringSentinelWrite, ["finished"], "the finished run's status file is present while the sentinel is written");
  assert.equal(sentinelAtStatusRemoval, true, "the sentinel is on disk before the status file is removed");
  assert.deepEqual(await statusFiles(), []);
});

for (const [ending, body, expectedExit] of [["returned", 'return "ok";', 0], ["failed", 'throw new Error("stopped");', 1]] as const) {
  test(`CLI publishes the finished status of a run that ${ending} before writing its sentinel, with recording off`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-status-finished-"));
    const statusDir = await mkdtemp(path.join(tmpdir(), "ensemble-cli-status-finished-dir-"));
    const script = path.join(directory, "workflow.js");
    await writeFile(script, `export const meta = { name: "status-finished" }; ${body}`);

    // Recording off leaves no archive seal to give the status write time, and
    // the snapshot is read synchronously as the sentinel write is asked for,
    // so the test's own reading gives it none either.
    const stderr = new CaptureStream();
    const writeTerminal = CompletionSentinel.prototype.writeTerminal;
    let statusAtSentinelWrite = null as Array<ProgressSnapshot["state"]> | null;
    CompletionSentinel.prototype.writeTerminal = function (this: CompletionSentinel, ...args) {
      statusAtSentinelWrite = readdirSync(statusDir).filter(isStatusFileName)
        .map((name) => (JSON.parse(readFileSync(path.join(statusDir, name), "utf8")) as ProgressSnapshot).state);
      return writeTerminal.apply(this, args);
    };
    try {
      const exitCode = await runEnsembleCli([script], {
        cwd: directory, stdout: new CaptureStream(), stderr, statusDir, runRecordDir: null
      });
      assert.equal(exitCode, expectedExit, stderr.text());
    } finally {
      CompletionSentinel.prototype.writeTerminal = writeTerminal;
    }
    assert.deepEqual(statusAtSentinelWrite, ["finished"]);
  });
}

test("CLI still removes the live status file when the sentinel write fails", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-status-sentinel-fail-"));
  const statusDir = await mkdtemp(path.join(tmpdir(), "ensemble-cli-status-sentinel-fail-dir-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(script, 'export const meta = { name: "status-sentinel-fail" }; return "ok";');

  const stderr = new CaptureStream();
  const writeTerminal = CompletionSentinel.prototype.writeTerminal;
  CompletionSentinel.prototype.writeTerminal = async (_outcome, _exitCode, onError) => {
    onError(new Error("the sentinel store refused the write"));
  };
  try {
    const exitCode = await runEnsembleCli([script], {
      cwd: directory,
      stderr,
      statusDir,
      runRecordDir: path.join(directory, "store")
    });
    // A failed sentinel write is reported and never fails the run.
    assert.equal(exitCode, 0, stderr.text());
  } finally {
    CompletionSentinel.prototype.writeTerminal = writeTerminal;
  }
  assert.match(stderr.text(), /\[sentinel\] the sentinel store refused the write/);
  assert.deepEqual((await readdir(statusDir)).filter(isStatusFileName), []);
});

test("CLI reports a missing explicit status namespace without creating it", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-status-off-"));
  const statusDir = path.join(directory, "missing-status");
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "status-off" };
      return "ok";
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    statusDir,
    runRecordDir: null,
    createRuntime: async () =>
      new EnsembleRuntime({
        engines: new EngineRegistry([new ScheduledTextEngine("codex", 1), new ScheduledTextEngine("claude", 1)]),
        defaultTurnTimeoutMs: 1_000,
        defaultMaxAttempts: 1
      })
  });

  assert.equal(exitCode, 0);
  assert.match(stderr.text(), /\[status\] failed to write progress snapshot:/);
  assert.doesNotMatch(stderr.text(), /\[status-file\]/);
  await assert.rejects(access(statusDir));
});

test("a throwing status reporter cannot make CLI shutdown reject", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-status-error-"));
  const blocker = path.join(directory, "blocker");
  const statusDir = path.join(blocker, "status");
  const script = path.join(directory, "workflow.js");
  await writeFile(blocker, "not a directory");
  await writeFile(
    script,
    `
      export const meta = { name: "status-error" };
      return "ok";
    `
  );

  const stdout = new CaptureStream();
  let reportAttempts = 0;
  const stderr = {
    write(chunk: Buffer | string): boolean {
      if (chunk.toString().startsWith("[status]")) {
        reportAttempts += 1;
        throw new Error("status reporter failed");
      }
      return true;
    }
  } as Writable;

  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    statusDir,
    createRuntime: async () =>
      new EnsembleRuntime({
        engines: new EngineRegistry([new ScheduledTextEngine("codex", 1), new ScheduledTextEngine("claude", 1)]),
        defaultTurnTimeoutMs: 1_000,
        defaultMaxAttempts: 1
      })
  });

  assert.equal(exitCode, 0);
  assert.ok(reportAttempts >= 1);
});

function fakeRuntime(): EnsembleRuntime {
  const budget: Budget = {
    spent: () => 0,
    remaining: () => Number.POSITIVE_INFINITY
  };

  return {
    budget,
    worktrees: [],
    onEvent: () => () => {},
    agent: async (prompt: string) => prompt,
    close: async () => {}
  } as unknown as EnsembleRuntime;
}

function salvageRuntime(): EnsembleRuntime {
  const completed: Array<{
    id: number;
    engine: "codex";
    label: string | null;
    phase: string | null;
    output: string;
  }> = [];
  const runtime = fakeRuntime() as EnsembleRuntime & {
    completedOutputs: () => typeof completed;
  };
  runtime.agent = (async (prompt: string, options: { label?: string; phase?: string }) => {
    const output = `codex:${prompt}`;
    completed.push({
      id: completed.length + 1,
      engine: "codex",
      label: options.label ?? null,
      phase: options.phase ?? null,
      output
    });
    return output;
  }) as unknown as EnsembleRuntime["agent"];
  runtime.completedOutputs = () => completed;
  return runtime;
}

function hangingRuntime(): EnsembleRuntime {
  const budget: Budget = {
    spent: () => 0,
    remaining: () => Number.POSITIVE_INFINITY
  };
  let liveWorker: NodeJS.Timeout | undefined;

  return {
    budget,
    worktrees: [],
    onEvent: () => () => {},
    // A real active worker owns referenced handles until cancellation.
    agent: () => {
      liveWorker ??= setInterval(() => {}, 60_000);
      return new Promise<string>(() => {});
    },
    close: async () => { clearInterval(liveWorker); }
  } as unknown as EnsembleRuntime;
}

function budgetRuntime(options: RuntimeOptions): EnsembleRuntime {
  const budget = new TokenBudget(options.budgetCeilings);

  return {
    budget,
    worktrees: [],
    onEvent: () => () => {},
    agent: async (prompt: string, agentOptions: { engine?: unknown }) => {
      const engine = agentOptions.engine;
      if (engine !== "codex" && engine !== "claude") {
        throw new Error("test runtime requires an engine");
      }
      budget.assertCanStart(engine);
      if (prompt === "spend-codex") {
        budget.record(engine, tokenUsageEvent(5));
      }
      return `${engine}:${prompt}`;
    },
    close: async () => {}
  } as unknown as EnsembleRuntime;
}

class ScheduledTextEngine implements EngineAdapter {
  readonly concurrency: number;
  readonly scheduler: Scheduler;
  active = 0;
  maxActive = 0;

  constructor(
    readonly name: EngineName,
    concurrency: number,
    readonly resolvedDefault?: { model: string; effort?: string }
  ) {
    this.concurrency = concurrency;
    this.scheduler = new Scheduler(concurrency);
  }

  schedule<T>(task: () => Promise<T>): Promise<T> {
    return this.scheduler.schedule(task);
  }

  createInvocation(prompt: string): EngineInvocation {
    return {
      runAttempt: async () => {
        this.active += 1;
        this.maxActive = Math.max(this.maxActive, this.active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        this.active -= 1;
        return turn(`${this.name}:${prompt}`, this.resolvedDefault);
      }
    };
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }
}

class FixedResponseEngine implements EngineAdapter {
  readonly concurrency = 1;
  readonly scheduler = new Scheduler(1);
  readonly prompts: string[] = [];
  readonly turnOptions: EngineTurnOptions[] = [];
  attempts = 0;

  constructor(
    readonly name: EngineName,
    private readonly response: string,
    private readonly resolvedDefault?: { model: string; effort?: string }
  ) {}

  schedule<T>(task: () => Promise<T>): Promise<T> {
    return this.scheduler.schedule(task);
  }

  createInvocation(prompt: string, options: EngineTurnOptions): EngineInvocation {
    this.prompts.push(prompt);
    this.turnOptions.push(options);
    return {
      runAttempt: async () => {
        this.attempts += 1;
        return turn(this.response, this.resolvedDefault);
      }
    };
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }
}

class CommittingEngine implements EngineAdapter {
  readonly name = "codex";
  readonly concurrency = 1;
  readonly scheduler = new Scheduler(1);
  cwd: string | null = null;

  constructor(private readonly detached = false) {}

  schedule<T>(task: () => Promise<T>): Promise<T> {
    return this.scheduler.schedule(task);
  }

  createInvocation(_prompt: string, options: EngineTurnOptions): EngineInvocation {
    const cwd = options.cwd;
    if (cwd === undefined) {
      throw new Error("test engine requires a cwd");
    }
    this.cwd = cwd;
    return {
      runAttempt: async () => {
        if (this.detached) await execFileAsync("git", ["checkout", "--detach"], { cwd });
        await writeFile(path.join(cwd, "worker-receipt.txt"), "WORKER_COMMIT_RECEIPT\n");
        await execFileAsync("git", ["add", "worker-receipt.txt"], { cwd });
        await execFileAsync("git", ["commit", "-m", "worker commit"], { cwd });
        return turn("committed");
      }
    };
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }
}

function fixedEngineRuntime(
  engine: EngineAdapter,
  defaultMaxAttempts = 1,
  options: RuntimeOptions = {}
): EnsembleRuntime {
  return new EnsembleRuntime({
    engines: new EngineRegistry([engine]),
    defaultMaxAttempts,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.strip !== undefined ? { strip: options.strip } : {})
  });
}

// Resolves every turn immediately except for the "hang" prompt, which never
// settles — so a stopped run has some workers done and one still in flight.
class HangOnPromptEngine implements EngineAdapter {
  readonly concurrency: number;
  readonly scheduler: Scheduler;
  cancelCount = 0;
  #activeInvocations = new Set<EngineInvocation>();

  constructor(
    readonly name: EngineName,
    concurrency: number,
    private readonly onHangStarted: () => void = () => {}
  ) {
    this.concurrency = concurrency;
    this.scheduler = new Scheduler(concurrency);
  }

  schedule<T>(task: () => Promise<T>): Promise<T> {
    return this.scheduler.schedule(task);
  }

  createInvocation(prompt: string): EngineInvocation {
    let rejectHang: ((error: Error) => void) | undefined;
    let liveWorker: NodeJS.Timeout | undefined;
    const invocation: EngineInvocation = {
      runAttempt: async () => {
        if (prompt === "hang") {
          // Model the live process handle a real executing worker owns.
          liveWorker = setInterval(() => {}, 60_000);
          this.onHangStarted();
          await new Promise<never>((_resolve, reject) => {
            rejectHang = reject;
          });
        }
        return turn(`${this.name}:${prompt}`);
      },
      close: async () => {
        clearInterval(liveWorker);
        this.#activeInvocations.delete(invocation);
        if (rejectHang !== undefined) {
          this.cancelCount += 1;
          rejectHang(new EngineShutdownError(this.name));
          rejectHang = undefined;
        }
      }
    };
    this.#activeInvocations.add(invocation);
    return invocation;
  }

  async close(): Promise<void> {
    this.scheduler.close(new EngineShutdownError(this.name));
    await Promise.allSettled([...this.#activeInvocations].map((invocation) => invocation.close?.()));
  }
}

function turn(text: string, resolvedDefault?: { model: string; effort?: string }): TurnResult {
  return {
    text,
    deltaText: text,
    durationMs: 1,
    firstDeltaMs: 1,
    items: {},
    tokenUsageEvents: [],
    ...(resolvedDefault !== undefined ? { resolvedModel: resolvedDefault.model } : {}),
    ...(resolvedDefault?.effort !== undefined ? { resolvedEffort: resolvedDefault.effort } : {})
  };
}

function tokenUsageEvent(totalTokens: number): Parameters<TokenBudget["record"]>[1] {
  const usage = {
    cachedInputTokens: 0,
    inputTokens: 0,
    outputTokens: totalTokens,
    reasoningOutputTokens: 0,
    totalTokens
  };
  return {
    threadId: "thread",
    turnId: "turn",
    last: usage,
    total: usage,
    raw: {}
  };
}

test("CLI warns on unpinned Claude calls and stays quiet when defaults pin the model", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-unpinned-"));
  const unpinnedScript = path.join(directory, "unpinned.js");
  await writeFile(
    unpinnedScript,
    `
      export const meta = { name: "unpinned" };
      return await agent("no model set", { engine: "claude", label: "loose" });
    `
  );
  const pinnedScript = path.join(directory, "pinned.js");
  await writeFile(
    pinnedScript,
    `
      export const meta = { name: "pinned" };
      export const defaults = { claude: { model: "opus" } };
      return await agent("model from defaults", { engine: "claude" });
    `
  );

  const makeRuntime = async () =>
    new EnsembleRuntime({
      engines: new EngineRegistry([new ScheduledTextEngine("claude", 2)]),
      defaultTurnTimeoutMs: 1_000,
      defaultMaxAttempts: 1
    });

  const unpinnedStderr = new CaptureStream();
  const unpinnedExit = await runEnsembleCli([unpinnedScript], {
    cwd: directory,
    stdout: new CaptureStream(),
    stderr: unpinnedStderr,
    createRuntime: makeRuntime
  });
  assert.equal(unpinnedExit, 0);
  assert.match(unpinnedStderr.text(), /\[claude\] agent 1 \(loose\) runs unpinned — no model pinned; the ambient default applies/);

  const pinnedStderr = new CaptureStream();
  const pinnedStdout = new CaptureStream();
  const pinnedExit = await runEnsembleCli([pinnedScript], {
    cwd: directory,
    stdout: pinnedStdout,
    stderr: pinnedStderr,
    createRuntime: makeRuntime
  });
  assert.equal(pinnedExit, 0);
  assert.doesNotMatch(pinnedStderr.text(), /runs unpinned/);
  assert.equal(pinnedStdout.text(), "\"claude:model from defaults\"\n");
});

test("CLI logs the resolved Codex default and stays quiet when the model is pinned", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-codex-default-"));
  const unpinnedScript = path.join(directory, "unpinned.js");
  await writeFile(
    unpinnedScript,
    `
      export const meta = { name: "unpinned-codex" };
      return await agent("ambient model", { engine: "codex", label: "loose" });
    `
  );
  const pinnedScript = path.join(directory, "pinned.js");
  await writeFile(
    pinnedScript,
    `
      export const meta = { name: "pinned-codex" };
      export const defaults = { codex: { model: "gpt-pinned" } };
      return await agent("explicit model", { engine: "codex" });
    `
  );

  const makeRuntime = async () =>
    new EnsembleRuntime({
      engines: new EngineRegistry([
        new ScheduledTextEngine("codex", 2, { model: "gpt-resolved-default", effort: "high" })
      ]),
      defaultTurnTimeoutMs: 1_000,
      defaultMaxAttempts: 1
    });

  const unpinnedStderr = new CaptureStream();
  const unpinnedExit = await runEnsembleCli([unpinnedScript], {
    cwd: directory,
    stdout: new CaptureStream(),
    stderr: unpinnedStderr,
    createRuntime: makeRuntime
  });
  assert.equal(unpinnedExit, 0);
  assert.equal(
    withoutLocationAnnouncements(unpinnedStderr.text()),
    "[codex] agent 1 (loose) runs unpinned — resolved ambient default: gpt-resolved-default (high effort)\n" +
      "[single-family] 1 worker resolved onto one model family at dispatch: gpt\n"
  );

  const pinnedStderr = new CaptureStream();
  const pinnedExit = await runEnsembleCli([pinnedScript], {
    cwd: directory,
    stdout: new CaptureStream(),
    stderr: pinnedStderr,
    createRuntime: makeRuntime
  });
  assert.equal(pinnedExit, 0);
  assert.doesNotMatch(withoutLocationAnnouncements(pinnedStderr.text()), /resolved ambient default/);
});

test("a missing workflow script path is a rejected invocation: exit 2, one clean line, no run", async () => {
  // The acceptance boundary: a run begins when the invocation is accepted,
  // and an unreadable script is a rejection before that point. So it takes
  // the usage-error exit, prints nothing on stdout (no envelope claiming a
  // run that lost everything), announces no sentinel, and writes no archive
  // — the same shape as `--engine bogus` on the agent form.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-missing-script-"));
  const runRecordDir = path.join(directory, "records");
  const missing = path.join(directory, "nowhere.js");

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli([missing], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir,
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 2);
  assert.equal(stdout.text(), "");
  // Exactly one clean line: the read fails before the sentinel announce or
  // any worker machinery, so nothing else may reach stderr — an inclusion
  // check would let a builder extend this surface with noisy output unseen.
  assert.equal(
    stderr.text(),
    `No run was started and nothing was recorded. WorkflowScriptReadError: Could not read workflow script ${missing}: no file exists at this path\n`
  );
  await assert.rejects(access(runRecordDir), "a rejected invocation writes no archive");
});

test("a direct agent whose --cwd is missing is rejected the same way, before any run artefact exists", async () => {
  // The same boundary from the other side: this path must not write an
  // archive or a sentinel for a rejection that comes before either. One rule,
  // both forms.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-agent-cwd-"));
  const runRecordDir = path.join(directory, "records");
  const missingCwd = path.join(directory, "nowhere");
  const engine = new FixedResponseEngine("codex", "never reached");

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli(["agent", "--engine=codex", `--cwd=${missingCwd}`, "place me"], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir,
    createRuntime: async (options) => fixedEngineRuntime(engine, 1, options)
  });

  assert.equal(exitCode, 2);
  assert.equal(stdout.text(), "");
  assert.equal(stderr.text(), `No run was started and nothing was recorded. ensemble agent: --cwd must name an existing directory; got ${missingCwd}; choose an existing directory or omit --cwd\n`);
  assert.equal(engine.attempts, 0);
  await assert.rejects(access(runRecordDir), "a rejected invocation writes no archive");
});

test("the durable surfaces name what ended a failed run, discriminating one cause from another", async () => {
  // Different causes all read as bare `failed` on status alone. Each must
  // be told apart by a consumer holding only the archive.
  const cases = [
    {
      name: "script-throw",
      source: `export const meta = { name: "cause-script" };\nreturn { value: 1n };`,
      kind: "WorkflowScriptError",
      message: /BigInt/
    },
    {
      name: "unknown-engine",
      source: `export const meta = { name: "cause-engine" };\nawait agent("hi", { engine: "codexx" });`,
      kind: "UnknownEngineError",
      message: /Unknown agent engine/
    },
    {
      name: "budget-refusal",
      source: `export const meta = { name: "cause-budget" };\nawait agent("hi", { engine: "codex" });`,
      kind: "BudgetExceededError",
      message: /Token budget for codex is 0, which admits no dispatch; remaining 0; refused dispatch/
    },
    {
      name: "budget-refusal-parallel",
      source: `export const meta = { name: "cause-budget-parallel" };
await parallel([() => agent("hi", { engine: "codex", label: "blocked", identity: true })]);
return { continuedAfterBudgetRefusal: true };`,
      kind: "BudgetExceededError",
      message: /Token budget for codex is 0, which admits no dispatch; remaining 0; refused dispatch/
    },
    {
      name: "budget-refusal-pipeline",
      source: `export const meta = { name: "cause-budget-pipeline" };
await pipeline(["hi"], (prompt) => agent(prompt, { engine: "codex", label: "blocked" }));
return { continuedAfterBudgetRefusal: true };`,
      kind: "BudgetExceededError",
      message: /Token budget for codex is 0, which admits no dispatch; remaining 0; refused dispatch/
    }
  ] as const;

  for (const terminal of cases) {
    const directory = await mkdtemp(path.join(tmpdir(), `ensemble-cli-cause-${terminal.name}-`));
    const runRecordDir = path.join(directory, "records");
    const script = path.join(directory, "workflow.js");
    await writeFile(script, terminal.source);

    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const exitCode = await runEnsembleCli([script], {
      cwd: directory,
      stdout,
      stderr,
      runRecordDir,
      createRuntime: async () =>
        new EnsembleRuntime({
          engines: new EngineRegistry([new HangOnPromptEngine("codex", 4)]),
          defaultMaxAttempts: 1,
          // A zero ceiling refuses the first codex dispatch outright; the
          // other two cases never reach the budget.
          ...(terminal.name.startsWith("budget-refusal") ? { budgetCeilings: { codex: 0 } } : {})
        })
    });

    assert.equal(exitCode, 1, `${terminal.name}: ${stderr.text()}`);
    const envelope = JSON.parse(stdout.text()) as { partial: boolean; reason: string; error: { kind: string; message: string } };
    assert.equal(envelope.partial, true, terminal.name);
    assert.equal(envelope.reason, "failed", terminal.name);
    assert.equal(envelope.error.kind, terminal.kind, `${terminal.name} stdout kind`);
    assert.match(envelope.error.message, terminal.message, `${terminal.name} stdout message`);

    const archive = announcedRunRecord(stderr.text()).archive_path;
    const manifest = JSON.parse(await readFile(path.join(archive, "manifest.json"), "utf8")) as {
      status: string;
      error: { kind: string; message: string } | null;
    };
    assert.equal(manifest.status, "failed", terminal.name);
    assert.equal(manifest.error?.kind, terminal.kind, `${terminal.name} manifest kind`);
    assert.match(manifest.error?.message ?? "", terminal.message, `${terminal.name} manifest message`);

    const result = JSON.parse(await readFile(path.join(archive, "result.json"), "utf8")) as {
      status: string;
      error: { kind: string; message: string } | null;
    };
    assert.equal(result.error?.kind, terminal.kind, `${terminal.name} result kind`);
    assert.match(result.error?.message ?? "", terminal.message, `${terminal.name} result message`);

    const sentinelPath = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/)?.[1];
    assert.ok(sentinelPath, `${terminal.name}: sentinel path must be announced`);
    const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
      outcome: string;
      error: { kind: string; message: string } | null;
      workers: { done: number; failed: number; cut_short: number; unsettled: number };
    };
    assert.equal(sentinel.outcome, "failed", terminal.name);
    assert.equal(sentinel.error?.kind, terminal.kind, `${terminal.name} sentinel kind`);
    assert.match(sentinel.error?.message ?? "", terminal.message, `${terminal.name} sentinel message`);
    if (terminal.name.startsWith("budget-refusal")) {
      assert.deepEqual(sentinel.workers, { done: 0, failed: 0, cut_short: 0, unsettled: 0 });
    }
  }
});

test("a clean run's durable surfaces carry no invented cause", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-cause-clean-"));
  const runRecordDir = path.join(directory, "records");
  const script = path.join(directory, "workflow.js");
  await writeFile(script, `export const meta = { name: "cause-clean" };\nreturn "ok";`);

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir,
    createRuntime: async () => fakeRuntime()
  });

  assert.equal(exitCode, 0, stderr.text());
  const archive = announcedRunRecord(stderr.text()).archive_path;
  const manifest = JSON.parse(await readFile(path.join(archive, "manifest.json"), "utf8")) as { error: unknown };
  const result = JSON.parse(await readFile(path.join(archive, "result.json"), "utf8")) as { error: unknown };
  assert.equal(manifest.error, null);
  assert.equal(result.error, null);
  const sentinelPath = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/)?.[1];
  assert.ok(sentinelPath);
  const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as { error: unknown };
  assert.equal(sentinel.error, null);
});

test("a workflow's failed worker is announced on stderr under its engine tag, with the record's own account", async () => {
  // A dispatched worker's failure resolves to the script as a value, so the
  // notice is where an operator watching the terminal learns which
  // worker failed and why. The direct-agent form is exempt: its collapse
  // is the run's own failure and the terminal diagnosis renders it.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-agent-failed-notice-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "agent-failed-notice" };
      const answer = await agent("fail", { engine: "codex", label: "scout", phase: "recon" });
      return { answer };
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    // Disable publication so the worker notice is the whole of stderr.
    runRecordDir: null,
    statusDir: null,
    createRuntime: async () => fixedEngineRuntime(new FixedResponseEngine("codex", ""), 2)
  });

  assert.equal(exitCode, 0, stderr.text());
  assert.equal(stdout.text(), '{"answer":null}\n');
  assert.equal(
    stderr.text(),
    "[codex] agent 1 (scout) attempt 1 failed and is being tried again — empty-output: agent returned empty text on attempt 1\n" +
    "[codex] agent 1 (scout) failed after 2 attempts — empty-output: agent returned empty text on attempt 2\n"
  );

  // The direct-agent form: the same collapse is the run's failure, rendered
  // once by the terminal diagnosis — never doubled by the notice.
  const directStdout = new CaptureStream();
  const directStderr = new CaptureStream();
  const directExit = await runEnsembleCli(["agent", "--engine=codex", "fail"], {
    cwd: directory,
    stdout: directStdout,
    stderr: directStderr,
    runRecordDir: null,
    createRuntime: async () => fixedEngineRuntime(new AlwaysFailingEngine("codex", 1), 1)
  });
  assert.equal(directExit, 1);
  assert.doesNotMatch(directStderr.text(), /failed after 1 attempt —/);
  assert.match(directStderr.text(), /engine refused the turn/);
});

test("an attempt that failed and was tried again is announced though a later one answered, pointing at a cut message's whole", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-attempt-retried-"));
  const failure = `the provider refused: ${"quoted ".repeat(200)}sign in again`;
  for (const direct of [false, true]) {
    const script = path.join(directory, "workflow.js");
    await writeFile(script, `export const meta = { name: "retried" };\nreturn await agent("work", { engine: "opencode", label: "trail" });\n`);
    const engine = new FixedResponseEngine("opencode", "finished");
    const createInvocation = engine.createInvocation.bind(engine);
    engine.createInvocation = (prompt, options) => {
      const invocation = createInvocation(prompt, options);
      return {
        runAttempt: async (context) => ({
          ...await invocation.runAttempt(context),
          ...(context.attempt === 1 ? { text: "", attemptFailure: { kind: "opencode-run-error", message: failure } } : {})
        })
      };
    };
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const exitCode = await runEnsembleCli(direct ? ["agent", "--engine=opencode", "--label=trail", "work"] : [script], {
      cwd: directory, stdout, stderr,
      runRecordDir: path.join(directory, "records"),
      statusDir: null,
      createRuntime: async () => fixedEngineRuntime(engine, 3)
    });
    assert.equal(exitCode, 0, stderr.text());
    assert.equal(stdout.text(), '"finished"\n');
    const lines = stderr.text().split("\n").filter((line) => line.startsWith("[opencode] "));
    assert.equal(lines.length, 1, stderr.text());
    assert.match(lines[0]!, /^\[opencode\] agent 1 \(trail\) attempt 1 failed and is being tried again — opencode-run-error: the provider refused: /);
    const whole = / sign in again \(whole message: (\S+)\)$/.exec(lines[0]!)?.[1];
    assert.ok(whole, lines[0]);
    const record = JSON.parse(await readFile(whole, "utf8")) as { attempts: Array<{ failure: { message: string } | null }> };
    assert.equal(record.attempts[0]?.failure?.message, failure);
  }
});

test("a failure no record holds reaches stderr whole, from an attempt tried again and from the last", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-unrecorded-failure-"));
  const script = path.join(directory, "workflow.js");
  const failure = `Request failed: ${"trace ".repeat(100)}Quota exhausted. Switch accounts before trying again. ${"context ".repeat(90)}`.trim();
  const sources = {
    script: 'await agent("work", { engine: "opencode" })',
    direct: null
  };
  for (const [shape, source] of Object.entries(sources)) {
    for (const lostRecord of [false, true]) {
      for (const failing of [1, 2]) {
        if (source !== null) {
          await writeFile(script, `export const meta = { name: "unrecorded" };\nreturn ${source};\n`);
        }
        const engine = new FixedResponseEngine("opencode", "finished");
        const createInvocation = engine.createInvocation.bind(engine);
        engine.createInvocation = (prompt, options) => {
          const invocation = createInvocation(prompt, options);
          return {
            runAttempt: async (context) => ({
              ...await invocation.runAttempt(context),
              ...(context.attempt <= failing ? { text: "", attemptFailure: { kind: "opencode-run-error", message: failure } } : {})
            })
          };
        };
        const stderr = new CaptureStream();
        await runEnsembleCli(source === null ? ["agent", "--engine=opencode", "work"] : [script], {
          cwd: directory, stdout: new CaptureStream(), stderr,
          runRecordDir: lostRecord ? path.join(directory, "records") : null,
          statusDir: null,
          createRuntime: async () => {
            const runtime = fixedEngineRuntime(engine, 2);
            const attach = runtime.setRunRecorder.bind(runtime);
            // A record that cannot be written holds nothing, so it counts as none.
            runtime.setRunRecorder = (recorder) => {
              if (recorder !== null) recorder.recordAgent = async () => { throw new Error("no space left on device"); };
              attach(recorder);
            };
            return runtime;
          }
        });
        const text = stderr.text();
        const where = `${shape}, ${lostRecord ? "record lost" : "recording off"}, ${failing} failing: ${text}`;
        assert.doesNotMatch(text, /\[…\]|whole message:|full attempt evidence/, where);
        const retried = text.split("\n").filter((line) => line.includes("is being tried again"));
        assert.equal(retried.length, 1, where);
        assert.ok(retried[0]!.endsWith(failure), where);
        const settled = text.split("\n").filter((line) => line.includes(failure) && line !== retried[0]);
        // A direct agent's diagnosis lists every attempt; a script's line gives the last.
        assert.equal(settled.length, failing === 1 ? 0 : source === null ? 2 : 1, where);
      }
    }
  }
});

async function runChainScript(
  source: string,
  engines: EngineAdapter[],
  defaultMaxAttempts: number
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-chain-notice-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(script, source);
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    // Disable publication so the worker notices are the whole of stderr.
    runRecordDir: null,
    statusDir: null,
    createRuntime: async () => new EnsembleRuntime({ engines: new EngineRegistry(engines), defaultMaxAttempts })
  });
  return { exitCode, stdout: stdout.text(), stderr: stderr.text() };
}

test("a repeated Codex declaration warns that fallback cannot recover a dead app-server", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-fallback-warning-"));
  try {
    const script = path.join(directory, "workflow.js");
    await writeFile(script, `
      export const meta = { name: "shared-substrate-warning" };
      return await agent("work", { engine: "codex", model: "first", label: "scan",
        fallback: [{ engine: "codex", model: "second" }] });
    `);
    const stderr = new CaptureStream();
    const stdout = new CaptureStream();
    const exit = await runEnsembleCli([script], {
      cwd: directory, stdout, stderr, runRecordDir: null, statusDir: null,
      createRuntime: async () => new EnsembleRuntime({
        defaultMaxAttempts: 1,
        engines: new EngineRegistry([new ChainEngine("codex", [async () => turn("answer")])])
      })
    });
    assert.equal(exit, 0, stderr.text());
    assert.equal(stdout.text(), '"answer"\n');
    assert.match(stderr.text(), /\[codex\] fallback entry 0 \(scan\) shares the run's app-server/);
    assert.match(stderr.text(), /cannot answer after that substrate dies; Ensemble does not restart it within the run/);
    assert.match(stderr.text(), /Use a different engine/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an answer from a fallback entry is announced naming the refused declared target and its bounded refusal", async () => {
  const result = await runChainScript(
    `
      export const meta = { name: "chain-advanced-notice" };
      const answer = await agent("work", {
        engine: "claude", model: "haiku", label: "scout",
        fallback: [{ engine: "claude", model: "sonnet" }, { engine: "claude", model: "opus" }]
      });
      return { answer };
    `,
    [
      new ChainEngine("claude", [
        // Worker-controlled text: flattened to one line on the notice.
        claudeRefusal(429, null, "API Error: Request rejected (429)\n\tslow down"),
        claudeRefusal(529, null, "API Error: Request rejected (529)"),
        async () => ({ ...turn("from opus"), resolvedModel: "opus" })
      ], 1)
    ],
    1
  );

  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, '{"answer":"from opus"}\n');
  assert.equal(
    result.stderr,
    "[claude] agent 1 (scout) answered by fallback entry 1 (claude/opus) — refused targets: " +
      "claude/haiku (claude.rate-limit): claude-worker-diagnostic: API Error: Request rejected (429) slow down; " +
      "claude/sonnet (claude.overloaded): claude-worker-diagnostic: API Error: Request rejected (529)\n" +
      "[single-family] 1 worker resolved onto one model family at dispatch: claude\n"
  );
});

test("a fallback entry's effort is accounted for on stderr: one its model does not take, and an entry the machine's bounds leave out", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-fallback-effort-"));
  try {
    const script = path.join(directory, "workflow.js");
    await writeFile(script, `
      export const meta = { name: "fallback-effort" };
      return [await agent("one", { engine: "claude", model: "haiku", effort: "low", label: "scout" }),
        await agent("two", { engine: "claude", model: "haiku", effort: "low" })];
    `);
    const plain = new ChainEngine("codex", [async () => turn("first"), async () => turn("second")]);
    const engines = [
      new ChainEngine("claude", [claudeRefusal(429, null), claudeRefusal(429, null)]),
      Object.assign(plain, { effortReport: async () => ({ identity: "plain", levels: null }) })
    ];
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const exitCode = await runEnsembleCli([script], {
      cwd: directory, stdout, stderr, runRecordDir: path.join(directory, "records"), statusDir: null,
      createRuntime: async () => new EnsembleRuntime({
        engines: new EngineRegistry(engines), defaultMaxAttempts: 1,
        effortPolicy: { source: "machine.json", section: { "codex:gpt-6.1-sol": { ceiling: "minimal" } } },
        machineFallback: { source: "machine.json", chains: { claude: [{ engine: "codex", model: "gpt-6.1-sol" }, { engine: "codex", model: "plain" }] } }
      })
    });
    assert.equal(exitCode, 0, stderr.text());
    assert.equal(stdout.text(), '["first","second"]\n');
    assert.deepEqual(stderr.text().split("\n").filter((line) => line.startsWith("[unsupported]")).map((line) => line.slice(0, line.indexOf(", not"))), [
      "[unsupported] agent 1 (scout) fallback entry 1 (codex/plain) runs at its model's default effort",
      "[unsupported] agent 2 fallback entry 1 (codex/plain) runs at its model's default effort"
    ]);
    const left = stderr.text().split("\n").filter((line) => line.startsWith("[fallback]"));
    assert.equal(left.length, 1, stderr.text());
    assert.match(left[0]!, /^\[fallback\] entry 0 \(codex\/gpt-6\.1-sol\) of the machine's chain fallback\.claude is left out .*effort "low" cannot be served on codex/);
    const [{ archive_path: archive }] = [JSON.parse(/^\[run-record-archive\] (.*)$/m.exec(stderr.text())![1]!) as { archive_path: string }];
    const record = JSON.parse(await readFile(path.join(archive, "agents/000001/agent.json"), "utf8")) as {
      fallback: unknown[]; fallback_left_out: Array<{ entry: number; model: string }>; answered_by: { entry: number };
    };
    assert.equal(record.fallback.length, 2, "the chain is recorded as declared");
    assert.deepEqual(record.fallback_left_out.map(({ entry, model }) => ({ entry, model })), [{ entry: 0, model: "gpt-6.1-sol" }]);
    assert.equal(record.answered_by.entry, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a declared chain left unconsulted by an unrecognised failure says so once, naming the attempt and its failure", async () => {
  const threadFailed = async (): Promise<EngineAttemptResult> => {
    throw new AppServerSystemError("turn notification", { code: "threadFailed", message: "the thread\nfailed" });
  };
  const result = await runChainScript(
    `
      export const meta = { name: "chain-not-consulted-notice" };
      const answer = await agent("work", {
        engine: "codex", model: "gpt-6-sol", label: "scout",
        fallback: [{ engine: "claude", model: "opus" }]
      });
      return { answer };
    `,
    [
      new ChainEngine("codex", [threadFailed, threadFailed, async () => turn("in place")], 1),
      new ChainEngine("claude", [], 1)
    ],
    3
  );

  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, '{"answer":"in place"}\n');
  assert.equal(
    result.stderr,
    "[codex] agent 1 (scout) fallback chain not consulted — attempt 1 on codex/gpt-6-sol failed unclassified " +
      "(AppServerSystemError: turn notification failed (threadFailed): the thread failed); " +
      "the declared chain (1 entry) advances on availability failures only\n" +
      "[codex] agent 1 (scout) attempt 1 failed and is being tried again — AppServerSystemError: turn notification failed (threadFailed): the thread failed\n" +
      "[codex] agent 1 (scout) attempt 2 failed and is being tried again — AppServerSystemError: turn notification failed (threadFailed): the thread failed\n" +
      "[single-family] 1 worker resolved onto one model family at dispatch: gpt\n"
  );
});

test("a schema call's failed attempts are announced as they are tried again, an invalid answer and a thrown failure alike", async () => {
  const result = await runChainScript(
    `
      export const meta = { name: "schema-retry-notice" };
      const schema = { type: "object", required: ["ok"], additionalProperties: false, properties: { ok: { type: "boolean" } } };
      return await agent("work", { engine: "codex", model: "gpt-6-sol", label: "scout", schema });
    `,
    [new ChainEngine("codex", [
      async () => turn("not json"),
      async () => { throw new AppServerSystemError("turn notification", { code: "threadFailed", message: "the thread failed" }); },
      async () => turn('{"ok":true}')
    ], 1)],
    3
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, '{"ok":true}\n');
  const retried = result.stderr.split("\n").filter((line) => line.includes("is being tried again"));
  assert.equal(retried.length, 2, result.stderr);
  assert.match(retried[0]!, /^\[codex\] agent 1 \(scout\) attempt 1 failed and is being tried again — invalid-json: /);
  assert.equal(retried[1], "[codex] agent 1 (scout) attempt 2 failed and is being tried again — AppServerSystemError: turn notification failed (threadFailed): the thread failed");
});

test("a Claude unknown-model refusal names the unused chain, matched rule and model recovery", async () => {
  const codex = new ChainEngine("codex", []);
  const result = await runChainScript(`
    export const meta = { name: "unknown-model-notice" };
    return await agent("work", { engine: "claude", model: "bad", fallback: [{ engine: "codex", model: "unused" }] });
  `, [new ChainEngine("claude", [claudeRefusal(400, "invalid_request", "API Error: 400 unknown provider for model bad")]), codex], 1);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, "null\n");
  assert.equal(codex.dispatches.length, 0);
  assert.match(result.stderr, /fallback chain not consulted/);
  assert.match(result.stderr, /model-not-found: Claude model not found/);
  assert.match(result.stderr, /rule claude.model-not-found/);
  assert.match(result.stderr, /run `claude` and use \/model/);
  assert.doesNotMatch(result.stderr, /exhausted/);
});

test("a fallback answer names every refusal and labels engine stderr as context", async () => {
  const result = await runChainScript(`
    export const meta = { name: "fallback-refusal-context" };
    return await agent("work", { engine: "claude", model: "primary", fallback: [
      { engine: "codex", model: "middle" }, { engine: "claude", model: "last" }
    ] });
  `, [
    new ChainEngine("claude", [claudeRefusal(429, null), async () => turn("answer")]),
    new ChainEngine("codex", [async () => {
      throw new CodexSubstrateRefusedError(undefined, new AppServerExitedError("exited\nRecent stderr:\nwarning: PATH helper unavailable"));
    }])
  ], 1);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, '"answer"\n');
  assert.match(result.stderr, /claude\/primary \(claude.rate-limit\)/);
  assert.match(result.stderr, /codex\/middle \(codex.substrate-refused\): CodexSubstrateRefusedError/);
  assert.match(result.stderr, /Engine stderr context: warning: PATH helper unavailable/);
  assert.doesNotMatch(result.stderr, /further chain entry|Recent stderr/);
});

test("a fallback budget refusal retains every earlier refusal in the envelope and stderr", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-fallback-budget-"));
  try {
    const script = path.join(directory, "workflow.js");
    await writeFile(script, `
      export const meta = { name: "fallback-budget-refusals" };
      return await agent("work", { engine: "codex", model: "primary", fallback: [
        { engine: "codex", model: "middle" }, { engine: "claude", model: "last" }
      ] });
    `);
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const claude = new ChainEngine("claude", []);
    const exitCode = await runEnsembleCli([script], {
      cwd: directory, stdout, stderr, runRecordDir: null, statusDir: null,
      createRuntime: async () => new EnsembleRuntime({
        defaultMaxAttempts: 1,
        budgetCeilings: { claude: 0 },
        engines: new EngineRegistry([
          new ChainEngine("codex", [
            async () => {
              throw new CodexSubstrateRefusedError(undefined, new AppServerExitedError(
                "exited\nRecent stderr:\n\u001b[31mwarning: PATH helper unavailable\u001b[0m"
              ));
            },
            async () => {
              throw new CodexSubstrateRefusedError(undefined, new Error("middle substrate unavailable"));
            }
          ]), claude
        ])
      })
    });
    assert.equal(exitCode, 1, stderr.text());
    const envelope = JSON.parse(stdout.text()) as { partial: boolean; reason: string; error: { kind: string; message: string }; completed: unknown[] };
    assert.equal(envelope.partial, true);
    assert.equal(envelope.reason, "failed");
    assert.deepEqual(envelope.completed, []);
    for (const account of [envelope.error.message, stderr.text()]) {
      assert.match(account, /Token budget for claude is 0/);
      assert.match(account, /codex\/primary \(codex.substrate-refused\): CodexSubstrateRefusedError/);
      assert.match(account, /Engine stderr context: warning: PATH helper unavailable/);
      assert.match(account, /codex\/middle \(codex.substrate-refused\):.*middle substrate unavailable/);
      assert.doesNotMatch(account, /Recent stderr/);
      assert.equal(account.includes(String.fromCharCode(27)), false);
      assert.ok(account.indexOf("codex/primary") < account.indexOf("codex/middle"));
    }
    assert.equal(claude.dispatches.length, 0);
    assert.match(stderr.text(), /Raise the claude ceiling/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an exhausted chain's failure notice names its first and last targets' failures and how many targets were tried", async () => {
  const result = await runChainScript(
    `
      export const meta = { name: "chain-exhausted-notice" };
      const answer = await agent("work", {
        engine: "claude", model: "haiku", label: "scout",
        fallback: [{ engine: "claude", model: "sonnet" }]
      });
      return { answer };
    `,
    [
      new ChainEngine("claude", [
        claudeRefusal(429, null, "API Error: Request rejected (429)"),
        claudeRefusal(529, null, "API Error: Request rejected (529)")
      ], 1)
    ],
    1
  );

  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, '{"answer":null}\n');
  assert.equal(
    result.stderr,
    "[claude] agent 1 (scout) failed after 2 attempts (2 refused) across 2 chain targets — " +
      "the first target's failure, on claude/haiku: claude-worker-diagnostic: API Error: Request rejected (429); " +
      "the last target's failure: claude-worker-diagnostic: API Error: Request rejected (529)\n" +
      "[single-family] 1 worker resolved onto one model family at dispatch: claude\n"
  );
});

test("an exhausted chain counts each attempt by how it ended, and as answered only where a model answered", async () => {
  const lost = async (): Promise<EngineAttemptResult> =>
    ({ ...turn(""), attemptFailure: { kind: "claude-worker-lost", message: "the session is gone" } });
  const run = (last: Array<() => Promise<EngineAttemptResult>>, schema = "") => runChainScript(
    `
      export const meta = { name: "chain-count-notice" };
      return { answer: await agent("work", {
        engine: "claude", model: "haiku", label: "scout", ${schema}
        fallback: [{ engine: "claude", model: "sonnet" }]
      }) };
    `,
    [new ChainEngine("claude", [lost, ...last], 1)],
    2
  );
  const first = "the first target's failure, on claude/haiku: claude-worker-lost: the session is gone; the last target's failure: ";

  const overloaded = claudeRefusal(529, null, "API Error: Request rejected (529)");
  const refused = await run([overloaded, overloaded]);
  assert.equal(refused.stdout, '{"answer":null}\n');
  assert.ok(refused.stderr.includes(`[claude] agent 1 (scout) failed after 3 attempts (1 lost, 2 refused) across 2 chain targets — ${first}claude-worker-diagnostic: API Error: Request rejected (529)\n`), refused.stderr);
  assert.doesNotMatch(refused.stderr, /answered/);

  const answered = await run([async () => turn("not json"), async () => turn("")], 'schema: { type: "object" },');
  assert.ok(answered.stderr.includes(`failed after 3 attempts (1 lost, 1 answered, 1 ended with no answer) across 2 chain targets — ${first}`), answered.stderr);
});

test("only a reply that held an answer counts as answered, and a worker that never came to life as lost", async () => {
  const failing = (kind: string) => async (): Promise<EngineAttemptResult> =>
    ({ ...turn(""), attemptFailure: { kind, message: "fixture" } as NonNullable<EngineAttemptResult["attemptFailure"]> });
  for (const [engine, kind, word] of [
    ["agy", "agy-invalid-prompt-reply", "ended with no answer"],
    ["claude", "claude-registration-timeout", "lost"], ["claude", "claude-first-life-timeout", "lost"],
    ["claude", "claude-prompt-editor", "refused"], ["claude", "claude-poll-timeout", "timed out"],
    ["agy", "agy-prompt-error", "failed"], ["agy", "agy-quota-reached", "refused"]
  ] as const) {
    const { stderr } = await runChainScript(
      `export const meta = { name: "ending-words" };
       return await agent("work", { engine: "codex", model: "first", fallback: [{ engine: "${engine}", model: "last" }] });`,
      [
        new ChainEngine("codex", [async () => { throw new CodexSubstrateRefusedError(undefined, new Error("gone")); }]),
        new ChainEngine(engine, [failing(kind)])
      ],
      1
    );
    assert.ok(stderr.includes(word === "refused" ? "2 attempts (2 refused)" : `2 attempts (1 refused, 1 ${word})`), `${kind}: ${stderr}`);
  }
});

test("a single agent whose chain ends in a throw says how its first target was lost", async () => {
  const refuse = (message: string) => async () => { throw new CodexSubstrateRefusedError(undefined, new Error(message)); };
  for (const last of ["refuses", "cannot be prepared", "has a worker"] as const) {
    const stderr = new CaptureStream();
    const claude = new ChainEngine("claude", last === "has a worker" ? [async () => turn("")] : [
      async () => { throw new ClaudeDispatchError("last unavailable"); }
    ]);
    if (last === "cannot be prepared") {
      claude.createInvocation = () => { throw new InvalidAgentOptionValueError("effort", "low", "absent"); };
    }
    const directory = await mkdtemp(path.join(tmpdir(), "cli-agent-chain-"));
    try {
      assert.equal(await runEnsembleCli([
        "agent", "--engine=codex", "--model=primary", "--fallback", '[{"engine":"claude","model":"last"}]', "--max-attempts", "1", "hello"
      ], {
        cwd: directory, stdout: new CaptureStream(), stderr, runRecordDir: null, statusDir: null,
        createRuntime: async () => new EnsembleRuntime({
          engines: new EngineRegistry([new ChainEngine("codex", [refuse("primary unavailable")]), claude]), defaultMaxAttempts: 1
        })
      }), 1);
    } finally { await rm(directory, { recursive: true, force: true }); }
    assert.match(stderr.text(), /primary unavailable/, last);
    const line = stderr.text().split("\n").find((candidate) => candidate.includes("failed after"));
    if (last === "has a worker") {
      assert.equal(line, undefined, "the final diagnostic lists every attempt itself");
      continue;
    }
    assert.match(line ?? "", last === "refuses"
      ? /failed after 2 attempts \(2 refused\) across 2 chain targets — the first target's failure, on codex\/primary: .*primary unavailable; the last target's failure: .*last unavailable/
      : /failed after 1 attempt \(1 refused\) across 2 chain targets — the first target's failure, on codex\/primary: .*primary unavailable; the last target's failure: InvalidAgentOptionValueError: .*effort/);
  }
});

test("the sentinel carries worker outcomes, so `complete` cannot mean every worker failed", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-sentinel-workers-"));
  const runRecordDir = path.join(directory, "records");
  const script = path.join(directory, "workflow.js");
  // Worker failures collapse to null, and this script handles them —
  // so the run genuinely succeeds and exits 0. The sentinel is the only
  // surface a supervisor has, and it must not answer "complete" alone.
  await writeFile(
    script,
    `
      export const meta = { name: "sentinel-all-failed" };
      const results = await parallel([
        () => agent("fail", { engine: "codex" }),
        () => agent("fail", { engine: "codex" })
      ]);
      return { nulls: results.filter((value) => value === null).length };
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir,
    createRuntime: async () => fixedEngineRuntime(new AlwaysFailingEngine("codex", 4), 1)
  });

  assert.equal(exitCode, 0, stderr.text());
  assert.deepEqual(JSON.parse(stdout.text()), { nulls: 2 });

  const sentinelPath = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/)?.[1];
  assert.ok(sentinelPath);
  const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
    outcome: string;
    exit_code: number;
    workers: { done: number; failed: number; cut_short: number; unsettled: number } | null;
  };
  // Outcome and exit code still describe the script, which succeeded.
  assert.equal(sentinel.outcome, "complete");
  assert.equal(sentinel.exit_code, 0);
  // What is added is the tally that stops `complete` reading as "all well".
  assert.deepEqual(sentinel.workers, { done: 0, failed: 2, cut_short: 0, unsettled: 0 });
});

test("the sentinel's worker tally counts a run's successes as its own observation", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-sentinel-workers-ok-"));
  const runRecordDir = path.join(directory, "records");
  const script = path.join(directory, "workflow.js");
  await writeFile(
    script,
    `
      export const meta = { name: "sentinel-workers-ok" };
      await agent("one", { engine: "codex" });
      await agent("two", { engine: "codex" });
      return "ok";
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir,
    createRuntime: async () => fixedEngineRuntime(new HangOnPromptEngine("codex", 4), 1)
  });

  assert.equal(exitCode, 0, stderr.text());
  const sentinelPath = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/)?.[1];
  assert.ok(sentinelPath);
  const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
    workers: { done: number; failed: number; cut_short: number; unsettled: number } | null;
  };
  assert.deepEqual(sentinel.workers, { done: 2, failed: 0, cut_short: 0, unsettled: 0 });
});

test("a body that returns with a worker in flight ends complete: the worker is interrupted, never failed, and named once on stderr", async () => {
  // Two orderings of the same slip: the bare call before an awaited one
  // (its record written long before the return, its turn on the wire — cut
  // short) and after it (its dispatch record still landing when the body
  // returns — abandoned, counted unsettled). Both are named.
  const orderings = [
    { name: "bare-first", body: 'agent("hang", { engine: "codex", label: "straggler" });\n      await agent("done-fast", { engine: "codex", label: "alpha" });', id: 1, fate: "cut short", cancelled: 1, status: "interrupted", cause: { kind: "run-interrupted", message: "the script returned without awaiting this worker; its turn was cut short in flight" }, workers: { done: 1, failed: 0, cut_short: 1, unsettled: 0 } },
    { name: "bare-last", body: 'await agent("done-fast", { engine: "codex", label: "alpha" });\n      agent("hang", { engine: "codex", label: "straggler" });', id: 2, fate: "abandoned before its dispatch record landed", cancelled: 0, status: "abandoned", cause: { kind: "run-interrupted", message: "the script returned without awaiting this worker; its dispatch record was still landing, so no outcome was observed" }, workers: { done: 1, failed: 0, cut_short: 0, unsettled: 1 } }
  ] as const;
  for (const ordering of orderings) {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-clean-teardown-"));
  const runRecordDir = path.join(directory, "records");
  const script = path.join(directory, "workflow.js");
  // The script leaves one worker in flight and returns cleanly anyway — the
  // ordinary fire-and-forget shape. The run succeeded, so the leg the
  // launcher tears down was interrupted by the run ending; branding it
  // `failed` with a `run-failed` cause would tell a supervisor the run's own
  // work had faulted.
  await writeFile(
    script,
    `
      export const meta = { name: "clean-body-teardown" };
      ${ordering.body}
      return "ok";
    `
  );

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const engine = new HangOnPromptEngine("codex", 4);
  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir,
    createRuntime: async () => fixedEngineRuntime(engine, 1)
  });

  assert.equal(exitCode, 0, `${ordering.name}: ${stderr.text()}`);
  // The straggler really was live at teardown: the engine cancelled it.
  assert.equal(engine.cancelCount, ordering.cancelled, `${ordering.name}: the run ending cancels a worker that reached the engine`);
  // The call the script never awaited rejected with the run's own ending
  // during teardown; nothing was listening, and that rejection is the
  // launcher's own, never an uncaught exception failing a run that ended
  // cleanly. The slip is visible instead: one line naming the worker.
  const cutShortLines = stderr.text().split("\n").filter((line) => line.startsWith("[teardown] the script returned without awaiting"));
  assert.deepEqual(cutShortLines, [
    `[teardown] the script returned without awaiting agent ${ordering.id} (straggler): ${ordering.fate}, its answer lost — await the call to keep it`
  ]);
  assert.doesNotMatch(stderr.text(), /failed to end cleanly/);

  const archive = announcedRunRecord(stderr.text()).archive_path;
  const records: Array<{
    label: string | null;
    status: string;
    termination_cause: { kind: string; message: string } | null;
  }> = [];
  for await (const file of glob(path.join(archive, "agents", "*", "agent.json"))) {
    records.push(JSON.parse(await readFile(file, "utf8")));
  }
  const straggler = records.find((record) => record.label === "straggler");
  assert.ok(straggler, `no record for the in-flight worker in ${JSON.stringify(records)}`);
  assert.equal(straggler.status, ordering.status, ordering.name);
  // The record read cold says the body returned, never that the run was
  // interrupted: the manifest beside it reads `complete`.
  assert.deepEqual(straggler.termination_cause, ordering.cause, ordering.name);
  assert.equal(records.find((record) => record.label === "alpha")?.status, "complete");

  const sentinelPath = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/)?.[1];
  assert.ok(sentinelPath);
  const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
    outcome: string;
    workers: { done: number; failed: number; cut_short: number; unsettled: number } | null;
  };
  assert.equal(sentinel.outcome, "complete");
  // The tally partitions the run's workers by the disposition the run's end
  // decided for each: one settled on its own account, one cut short by
  // teardown and carrying the `interrupted` record asserted above. Nothing
  // was abandoned, so nothing is `unsettled` — the sentinel's figures and
  // the archive's records say the same thing.
  assert.deepEqual(sentinel.workers, ordering.workers, ordering.name);
  }
});

test("a teardown that fails after a clean body degrades the sentinel and the exit code", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-teardown-failure-"));
  const runRecordDir = path.join(directory, "records");
  const script = path.join(directory, "workflow.js");
  await writeFile(script, `export const meta = { name: "teardown-failure" };\nreturn "ok";`);

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const runtime = fakeRuntime();
  runtime.close = (async () => {
    throw new Error("worker teardown never completed");
  }) as unknown as EnsembleRuntime["close"];

  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir,
    createRuntime: async () => runtime
  });

  // The body returned cleanly, but the run did not end cleanly: a supervisor
  // reading `complete`/0 here would believe workers were gone that may still
  // be alive.
  assert.equal(exitCode, 1, stderr.text());
  assert.match(stderr.text(), /\[teardown\] the run failed to end cleanly: .*worker teardown never completed/);

  const sentinelPath = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/)?.[1];
  assert.ok(sentinelPath);
  const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
    outcome: string;
    exit_code: number;
    error: { kind: string; message: string } | null;
    manifest: { sha256?: string; unavailable?: string };
  };
  assert.equal(sentinel.outcome, "failed");
  assert.equal(sentinel.exit_code, 1);
  assert.equal(sentinel.error?.kind, "Error");
  assert.match(sentinel.error?.message ?? "", /worker teardown never completed/);
  // The archive still seals — with the degraded status, so it cannot read
  // `complete` under a sentinel saying the run failed to end — and the
  // sentinel attests the sealed manifest (an unsealed one would honestly
  // read `manifest-unsealed` instead).
  const archive = announcedRunRecord(stderr.text()).archive_path;
  const manifest = JSON.parse(await readFile(path.join(archive, "manifest.json"), "utf8")) as {
    status: string;
    integrity: { manifest_sha256: string };
  };
  assert.equal(manifest.status, "failed");
  assert.equal(sentinel.manifest.sha256, manifest.integrity.manifest_sha256);
});

test("a run that had already failed still says in the sentinel that teardown could not confirm its workers' commands stopped", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-unconfirmed-stop-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(script, `export const meta = { name: "unconfirmed-stop" };\nthrow new Error("the script's own failure");`);

  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const runtime = fakeRuntime();
  const unconfirmed = new StopUnconfirmedError([
    { owner: "fixture worker in ensemble-1-command-1.scope", reason: "pids 4242 outlived SIGTERM by 2000ms and SIGKILL by 3000ms" }
  ]);
  runtime.close = (async () => {
    throw unconfirmed;
  }) as unknown as EnsembleRuntime["close"];

  const exitCode = await runEnsembleCli([script], {
    cwd: directory,
    stdout,
    stderr,
    runRecordDir: path.join(directory, "records"),
    createRuntime: async () => runtime
  });

  assert.equal(exitCode, 1, stderr.text());
  // One clean line naming where the processes are, with no stack into the launcher.
  assert.ok(
    stderr.text().split("\n").includes(`[teardown] the run failed to end cleanly: ${unconfirmed.message}`),
    stderr.text()
  );

  const sentinelPath = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/)?.[1];
  assert.ok(sentinelPath);
  const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
    outcome: string;
    error: { kind: string; message: string } | null;
    teardown_error: { kind: string; message: string } | null;
  };
  assert.equal(sentinel.outcome, "failed");
  // What ended the run keeps its place, and the sentinel no longer reads
  // as a failed run whose cut-short work stopped.
  assert.deepEqual(sentinel.error, { kind: "Error", message: "the script's own failure" });
  assert.deepEqual(sentinel.teardown_error, { kind: "StopUnconfirmedError", message: unconfirmed.message });
});

class AlwaysFailingEngine implements EngineAdapter {
  readonly concurrency: number;
  readonly scheduler: Scheduler;

  constructor(
    readonly name: EngineName,
    concurrency: number
  ) {
    this.concurrency = concurrency;
    this.scheduler = new Scheduler(concurrency);
  }

  schedule<T>(task: () => Promise<T>): Promise<T> {
    return this.scheduler.schedule(task);
  }

  createInvocation(): EngineInvocation {
    return {
      runAttempt: async () => {
        throw new Error("engine refused the turn");
      },
      close: async () => {}
    };
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }
}

test("ensemble holds answer writes the decision, reports what the raiser did with it, and exits by outcome", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-holds-answer-"));
  const dataHome = path.join(directory, "data-home");
  const holdsDir = path.join(dataHome, "ensemble", "holds");
  const env = { XDG_DATA_HOME: dataHome, ENSEMBLE_CALLER_IDENTITY: "lead-session-7" };
  const events: RuntimeEvent[] = [];
  const holds = new HoldManager({
    dir: holdsDir,
    runId: "run-cli-answer",
    cwd: directory,
    scope: null,
    pollIntervalMs: 5,
    onEvent: (event) => events.push(event),
    identity: () => ({ workflow: "release-gate", phase: "review", archive_path: "/archive/run-cli-answer", totals: { active: 0, queued: 1, done: 2, failed: 0 } })
  });
  const decision = holds.raise({ content: "ship?", verdicts: ["yes", "no"] });
  // A failing assertion must not leave the raise polling for ever.
  decision.catch(() => undefined);
  try {
    for (let attempt = 0; attempt < 400 && (await enumerateHolds(holdsDir)).holds.length === 0; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }

    // The listing gives the decider the run's identity card and the hold's state.
    const listing = new CaptureStream();
    assert.equal(await runEnsembleCli(["holds"], { cwd: directory, stdout: listing, stderr: new CaptureStream(), env }), 0);
    assert.match(listing.text(), /run-cli-answer-1\topen\t/);
    assert.match(listing.text(), /run: +release-gate · phase review · agents 2 done, 0 active, 1 queued, 0 failed \(at raise\)/);
    assert.match(listing.text(), /archive: +\/archive\/run-cli-answer/);

    // An unlisted verdict bounces: exit 3, the reason on stdout, the hold still waiting.
    const bounced = new CaptureStream();
    const bouncedStderr = new CaptureStream();
    assert.equal(
      await runEnsembleCli(["holds", "answer", "run-cli-answer-1", "--verdict", "maybe"], { cwd: directory, stdout: bounced, stderr: bouncedStderr, env }),
      3
    );
    const bouncedReport = JSON.parse(bounced.text()) as { outcome: string; rejection: { reason: string; allowed_verdicts: string[] }; answer_commands: string[] };
    assert.equal(bouncedReport.outcome, "bounced");
    assert.equal(bouncedReport.rejection.reason, "invalid-verdict");
    assert.deepEqual(bouncedReport.rejection.allowed_verdicts, ["yes", "no"]);
    assert.match(bouncedStderr.text(), /allowed verdicts: \["yes","no"\]/);
    assert.deepEqual(bouncedReport.answer_commands, [
      "ensemble holds answer 'run-cli-answer-1' --verdict='yes'",
      "ensemble holds answer 'run-cli-answer-1' --verdict='no'"
    ]);
    const repeated = JSON.parse(bouncedStderr.text().split("\n").find((line) => line.startsWith("[hold] "))!.slice(7)) as { answer_commands: string[] };
    assert.deepEqual(repeated.answer_commands, bouncedReport.answer_commands);
    const afterBounce = new CaptureStream();
    assert.equal(await runEnsembleCli(["holds", "--json"], { cwd: directory, stdout: afterBounce, stderr: new CaptureStream(), env }), 0);
    assert.deepEqual(
      (JSON.parse(afterBounce.text()) as { holds: Array<{ state: string }> }).holds.map((hold) => hold.state),
      ["bounced"]
    );

    // A listed verdict is consumed: exit 0, and the run resumes with it and the note.
    const consumed = new CaptureStream();
    assert.equal(
      await runEnsembleCli(["holds", "answer", "run-cli-answer-1", "--verdict=yes", "--note", "looks good"], { cwd: directory, stdout: consumed, stderr: new CaptureStream(), env }),
      0
    );
    assert.deepEqual(JSON.parse(consumed.text()), { outcome: "consumed", hold_id: "run-cli-answer-1", verdict: "yes", answered_by: "lead-session-7" });
    assert.deepEqual(await decision, { verdict: "yes", note: "looks good" });
    const answered = events.find((event) => event.method === "hold/answered");
    assert.equal(answered?.params.answeredBy, "lead-session-7");
    assert.equal(answered?.params.note, "looks good");

    // The hold is gone now: answering it again finds nothing (exit 5).
    const missing = new CaptureStream();
    assert.equal(
      await runEnsembleCli(["holds", "answer", "run-cli-answer-1", "--verdict", "yes"], { cwd: directory, stdout: missing, stderr: new CaptureStream(), env }),
      5
    );
    assert.equal((JSON.parse(missing.text()) as { outcome: string }).outcome, "not-found");

    // Missing --verdict is a usage error, on stderr.
    const usageErr = new CaptureStream();
    const usageOut = new CaptureStream();
    assert.equal(await runEnsembleCli(["holds", "answer", "run-cli-answer-1"], { cwd: directory, stdout: usageOut, stderr: usageErr, env }), 2);
    assert.equal(usageOut.text(), "");
    assert.match(usageErr.text(), /Usage: ensemble holds answer/);
  } finally {
    holds.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const claudeEntry of ["absent", "directory", "file"]) {
test(`CLI publishes and announces automatic status before execution with .claude ${claudeEntry}`, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-auto-status-"));
  try {
    const runtime = new EnsembleRuntime({ engines: new EngineRegistry([new ScheduledTextEngine("codex", 1)]), defaultMaxAttempts: 1 });
    const script = path.join(directory, "workflow.js");
    if (claudeEntry === "directory") await mkdir(path.join(directory, ".claude"));
    if (claudeEntry === "file") await writeFile(path.join(directory, ".claude"), "file");
    const statusDir = path.join(directory, "data", "ensemble", "status");
    const statusPath = path.join(statusDir, `ensemble.${runtime.progress.runId}.local.json`);
    await writeFile(script, `
      export const meta = { name: "automatic-status" };
      const { readFile } = require("node:fs/promises");
      // Directory enumeration can miss an entry replaced during its scan.
      // Read this run's exact path as the first operation in the body.
      const snapshot = JSON.parse(await readFile(${JSON.stringify(statusPath)}, "utf8"));
      if (snapshot.runId !== ${JSON.stringify(runtime.progress.runId)}) throw new Error("invalid initial status");
      log("workflow-started");
      return "ok";
    `);
    const stderr = new CaptureStream();
    const exitCode = await runEnsembleCli([script], {
      cwd: directory, stdout: new CaptureStream(), stderr,
      env: { XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data") },
      runRecordDir: null,
      createRuntime: async () => runtime
    });
    assert.equal(exitCode, 0, stderr.text());
    const line = stderr.text().split("\n").find((entry) => entry.startsWith("[status-file] "));
    assert.ok(line);
    assert.ok(stderr.text().indexOf(line) < stderr.text().indexOf("workflow-started"));
    const announcement = JSON.parse(line.slice("[status-file] ".length)) as { run_id: string; status_path: string };
    const publicId = /^cwd:([0-9a-f]{24}):([0-9a-f-]{36})$/.exec(announcement.run_id);
    assert.ok(publicId, announcement.run_id);
    const expectedNamespace = createHash("sha256").update(await realpath(directory)).digest("hex").slice(0, 24);
    assert.equal(publicId[1], expectedNamespace);
    assert.equal(publicId[2], runtime.progress.runId);
    assert.equal(announcement.status_path, statusPath);
    await assert.rejects(access(announcement.status_path));
    assert.deepEqual(await readdir(path.dirname(announcement.status_path)), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

}

test("both CLI forms deliver worker scope grouping and reject invalid flags", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-worker-scope-"));
  const script = path.join(directory, "workflow.js");
  await writeFile(script, 'export const meta = { name: "scope-settings" }; return "done";');
  try {
    for (const invocation of [[script], ["agent", "--engine", "codex", "hello"]]) {
      for (const flag of [["--worker-scope", "run"], ["--worker-scope=worker"]]) {
        const seen: RuntimeOptions[] = [];
        const stderr = new CaptureStream();
        const args = invocation[0] === "agent" ? ["agent", ...flag, ...invocation.slice(1)] : [...flag, ...invocation];
        const code = await runEnsembleCli(args, {
          cwd: directory, env: { XDG_CONFIG_HOME: directory, ENSEMBLE_WORKER_SCOPE: "run" },
          stdout: new CaptureStream(), stderr, runRecordDir: null,
          createRuntime: async (options) => { seen.push(options ?? {}); return fakeRuntime(); }
        });
        assert.equal(code, 0, stderr.text());
        assert.equal(seen[0]?.workerScope, flag.length === 2 ? "run" : "worker");
      }
      const args = invocation[0] === "agent" ? ["agent", "--worker-scope=invalid", ...invocation.slice(1)] : ["--worker-scope=invalid", ...invocation];
      const stderr = new CaptureStream();
      const code = await runEnsembleCli(args, { cwd: directory, stdout: new CaptureStream(), stderr, runRecordDir: null,
        createRuntime: async () => { assert.fail("invalid grouping started a runtime"); } });
      assert.equal(code, 2);
      assert.match(stderr.text(), /--worker-scope.*worker or run/);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("CLI renders Claude placement refusal and recovery notices without control-line injection", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-placement-notice-"));
  const stderr = new CaptureStream();
  try {
    const engine = new FixedResponseEngine("claude", "done");
    const original = engine.createInvocation.bind(engine);
    let runtime: EnsembleRuntime;
    engine.createInvocation = (prompt, options) => {
      const invocation = original(prompt, options);
      return {
        async runAttempt(context) {
          // Renderer inputs, not placement proof: the control-plane test
          // supplies the real process/manager evidence for these notices.
          for (const params of [
            { kind: "refused", reason: "manager\nrefused\u001b[31m", name: "probe\nworker", pid: 123 },
            { kind: "placed", unit: "ensemble-recovered.scope", name: "probe worker", pid: 123 }
          ]) runtime.handleEngineEvent("claude", { method: "claude/workerScopePlacement", params, receivedAt: Date.now() });
          return invocation.runAttempt(context);
        }
      };
    };
    const exitCode = await runEnsembleCli(["agent", "--engine=claude", "--model=opus", "hello"], {
      cwd: directory, stdout: new CaptureStream(), stderr, runRecordDir: null,
      createRuntime: async (options) => { runtime = fixedEngineRuntime(engine, 1, options); return runtime; }
    });
    assert.equal(exitCode, 0, stderr.text());
    const lines = stderr.text().split("\n").filter((line) => line.includes("scope placement"));
    assert.deepEqual(lines, [
      "[claude] worker probe worker (pid 123) scope placement refused; retrying: manager refused",
      "[claude] worker probe worker (pid 123) scope placement recovered in ensemble-recovered.scope"
    ]);
    assert.equal(stderr.text().includes("\u001b"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("CLI renders Codex app-server placement refusals as bounded notices", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-cli-codex-placement-"));
  const stderr = new CaptureStream();
  try {
    const engine = new FixedResponseEngine("codex", "done");
    const original = engine.createInvocation.bind(engine);
    let runtime: EnsembleRuntime;
    engine.createInvocation = (prompt, options) => {
      const invocation = original(prompt, options);
      return { async runAttempt(context) {
        runtime.handleEngineEvent("codex", { method: "codex/workerScopePlacement", params: { kind: "refused", pid: 123, reason: "manager\nrefused" }, receivedAt: Date.now() });
        runtime.handleEngineEvent("codex", { method: "codex/workerScopePlacement", params: { kind: "refused", pid: 124, reason: "every process to place had already exited" }, receivedAt: Date.now() });
        return invocation.runAttempt(context);
      } };
    };
    const code = await runEnsembleCli(["agent", "--engine=codex", "--model=test", "hello"], {
      cwd: dir, stdout: new CaptureStream(), stderr, runRecordDir: null,
      createRuntime: async (options) => { runtime = fixedEngineRuntime(engine, 1, options); return runtime; }
    });
    assert.equal(code, 0, stderr.text());
    assert.match(stderr.text(), /\[codex\] app-server \(pid 123\) scope placement refused: manager refused\n/);
    assert.doesNotMatch(stderr.text(), /pid 124|every process to place/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("returned credential failures retry text and schema calls within the bound and reach stdout", async () => {
  for (const engineName of ["claude", "opencode"] as const) {
    for (const schema of [false, true]) {
      let attempts = 0;
      const rejectCredentials = async (): Promise<EngineAttemptResult> => {
        attempts += 1;
        return {
        text: "", deltaText: "", durationMs: 1, firstDeltaMs: null, items: {}, tokenUsageEvents: [],
        attemptFailure: { kind: engineName === "claude" ? "claude-worker-diagnostic" : "opencode-run-error", message: "HTTP 401: rejected credential" },
        diagnostics: engineName === "claude" ? { apiError: { status: 401, code: "authentication_error" } } : {}
        };
      };
      const engine = new ChainEngine(engineName, Array.from({ length: 3 }, () => rejectCredentials));
      const stdout = new CaptureStream();
      const stderr = new CaptureStream();
      const exit = await runEnsembleCli(["agent", `--engine=${engineName}`, ...(schema ? ['--schema={"type":"object"}'] : []), "hello"], {
        stdout, stderr, runRecordDir: null, statusDir: null,
        createRuntime: async () => fixedEngineRuntime(engine, 3)
      });
      assert.equal(exit, 1, stderr.text());
      const envelope = JSON.parse(stdout.text());
      assert.equal(envelope.error.kind, "authentication-failure");
      assert.match(envelope.error.message, /HTTP 401: rejected credential/);
      assert.match(envelope.error.message, engineName === "claude" ? /claude auth login/ : /opencode auth login/);
      assert.equal(attempts, 3);
      assert.match(stderr.text(), /attempt 3/);
      assert.doesNotMatch(stderr.text(), /Agent exhausted its attempts/);
    }
  }
});


test("a raising CLI announces holds and every rejected answer without polling the listing", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-hold-notices-"));
  const script = path.join(directory, "workflow.js");
  const verdicts = ["approve", "don't expand $HOME or `printf injected`\nnext line"];
  await writeFile(script, `export const meta = { name: "hold-notices" };\nreturn await hold({ content: "which route?", verdicts: ${JSON.stringify(verdicts)} });`);
  const stderr = new CaptureStream();
  const stdout = new CaptureStream();
  const holdsDir = path.join(directory, "holds");
  let runtime: EnsembleRuntime | undefined;
  const running = runEnsembleCli([script], {
    cwd: directory, stdout, stderr, programName: "capture", timeoutMs: 300_000,
    runRecordDir: path.join(directory, "records"), statusDir: null,
    env: { XDG_CONFIG_HOME: path.join(directory, "config") },
    createRuntime: async (options) => {
      runtime = new EnsembleRuntime({ ...options, defaultMaxAttempts: 1, engines: new EngineRegistry([]), holdsDir, holdPollIntervalMs: 5 });
      return runtime;
    }
  });
  const notices = (): Array<Record<string, unknown>> => stderr.text().split("\n")
    .filter((line) => line.startsWith("[hold] ")).map((line) => JSON.parse(line.slice(7)) as Record<string, unknown>);
  const waitForNotice = async (count: number): Promise<void> => {
    await waitForCondition(() => notices().length >= count, `hold notice ${count}`, 60_000, 2)
      .catch((error: unknown) => assert.fail(`${String(error)}: ${stderr.text()}`));
  };
  try {
    await waitForNotice(1);
    const raised = notices()[0]!;
    assert.equal(raised.event, "raised");
    assert.deepEqual(raised.verdicts, verdicts);
    const record = (await enumerateHolds(holdsDir)).holds[0]!.record;
    assert.equal(raised.hold_id, record.hold_id);
    // Moved into place whole: a write caught half-way through is rejected as malformed.
    const answer = async (content: string): Promise<void> => {
      await writeFile(`${record.decision_path}.partial`, content);
      await rename(`${record.decision_path}.partial`, record.decision_path);
    };
    const commands = raised.answer_commands as string[];
    assert.equal(commands.length, verdicts.length);
    for (const [index, command] of commands.entries()) {
      const captured = await execFileAsync("bash", ["-c", `capture() { printf '%s\\0' "$@"; }\n${command}`]);
      assert.deepEqual(captured.stdout.split("\0"), ["holds", "answer", record.hold_id, `--verdict=${verdicts[index]}`, ""]);
    }
    await answer(JSON.stringify({ nonce: "stale", verdict: "approve", answered_by: "decider-1" }));
    await waitForNotice(2);
    await answer(JSON.stringify({ nonce: record.nonce, verdict: "maybe", answered_by: "decider-2" }));
    await waitForNotice(3);
    await answer("not-json");
    await waitForNotice(4);
    assert.deepEqual(notices().slice(1).map((notice) => [notice.hold_id, notice.event, notice.reason, notice.answered_by]), [
      [record.hold_id, "answer-rejected", "stale-nonce", "decider-1"],
      [record.hold_id, "answer-rejected", "invalid-verdict", "decider-2"],
      [record.hold_id, "answer-rejected", "malformed", null]
    ]);
    await answer(JSON.stringify({ nonce: record.nonce, verdict: "approve" }));
    assert.equal(await running, 0, stderr.text());
    assert.doesNotMatch(stdout.text(), /\[hold\]/);
    const archive = announcedRunRecord(stderr.text());
    const manifest = JSON.parse(await readFile(path.join(archive.archive_path, "manifest.json"), "utf8")) as {
      hold_events: Array<{ event: string; answered_by: string | null }>;
    };
    assert.deepEqual(manifest.hold_events.filter((event) => event.event === "answer-rejected").map((event) => event.answered_by),
      ["decider-1", "decider-2", null]);
  } finally {
    await runtime?.close();
    await running;
    await rm(directory, { recursive: true, force: true });
  }
});

test("record-store refusals name the configured key or default override and retain relative values", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-preflight-record-"));
  try {
    const configHome = path.join(directory, "config");
    const configFile = path.join(configHome, "ensemble", "config.json");
    await mkdir(path.dirname(configFile), { recursive: true });
    const blocker = path.join(directory, "file");
    await writeFile(blocker, "not a directory");
    const relative = path.relative(process.cwd(), blocker);
    const script = path.join(directory, "workflow.js");
    await writeFile(script, 'export const meta = { name: "refused" }; return "answer";');
    for (const source of ["config", "default"] as const) {
      await writeFile(configFile, JSON.stringify({ schema_version: 1, ...(source === "config" ? { run_record: { dir: relative } } : {}) }));
      const stderr = new CaptureStream();
      let runtimeCreated = false;
      const exit = await runEnsembleCli([script], {
        cwd: directory, stdout: new CaptureStream(), stderr,
        env: { XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: relative, ENSEMBLE_STATUS: "0" },
        createRuntime: async () => { runtimeCreated = true; return fakeRuntime(); }
      });
      assert.equal(exit, 2, stderr.text());
      assert.equal(runtimeCreated, false);
      const reading = source === "config" ? `run_record.dir in ${configFile}` : "XDG_DATA_HOME";
      assert.ok(stderr.text().includes(`${reading}=${JSON.stringify(relative)}; relative to ${process.cwd()}`), stderr.text());
      const remedy = source === "config" ? `run_record.dir in ${configFile}` : "ENSEMBLE_RUN_RECORD_DIR";
      assert.ok(stderr.text().includes(`set ${remedy} to a writable directory`), stderr.text());
      assert.doesNotMatch(stderr.text(), /sandbox/);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("relative record stores use the launcher directory for preflight, archive and sentinel", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-relative-store-"));
  try {
    for (const source of ["option", "environment"] as const) {
      const base = path.join(directory, source);
      // More levels than the process cwd: the relative path resolves to two
      // distinct locations, both beneath this test's own directory.
      const cwd = path.join(base, ...Array<string>(20).fill("nested"));
      await mkdir(cwd, { recursive: true });
      const store = path.join(base, "records");
      const relativeStore = path.relative(process.cwd(), store);
      const wrongStore = path.resolve(cwd, relativeStore);
      assert.notEqual(wrongStore, store);
      assert.ok(wrongStore.startsWith(`${base}${path.sep}`));
      await mkdir(path.dirname(wrongStore), { recursive: true });
      await writeFile(wrongStore, "the workflow-relative path is unusable");
      const script = path.join(cwd, "workflow.js");
      await writeFile(script, 'export const meta = { name: "relative-store" }; return "answer";');
      const storage = source === "option"
        ? { runRecordDir: relativeStore, env: { ENSEMBLE_STATUS: "0" } }
        : { env: { ENSEMBLE_RUN_RECORD_DIR: relativeStore, ENSEMBLE_STATUS: "0" } };
      const stdout = new CaptureStream();
      const stderr = new CaptureStream();
      assert.equal(await runEnsembleCli([script], {
        cwd, stdout, stderr, ...storage, createRuntime: async () => fakeRuntime()
      }), 0, stderr.text());
      const archive = announcedRunRecord(stderr.text());
      assert.ok(archive.archive_path.startsWith(`${store}${path.sep}`), archive.archive_path);
      await access(path.join(archive.archive_path, "manifest.json"));
      const sentinel = stderr.text().match(/\[sentinel\] will write (\S+) when the run ends/);
      assert.ok(sentinel, stderr.text());
      assert.equal(path.dirname(sentinel[1]!), archive.archive_path);
      await access(sentinel[1]!);

      // Reverse the obstruction: refuse the real store even though the
      // workflow-relative path would pass, before creating any runtime.
      await rm(store, { recursive: true, force: true });
      await writeFile(store, "the actual store is unusable");
      await rm(wrongStore);
      await mkdir(wrongStore);
      let runtimeCreated = false;
      const refusedOut = new CaptureStream();
      const refusedErr = new CaptureStream();
      assert.equal(await runEnsembleCli([script], {
        cwd, stdout: refusedOut, stderr: refusedErr, ...storage,
        createRuntime: async () => { runtimeCreated = true; return fakeRuntime(); }
      }), 2);
      assert.equal(runtimeCreated, false);
      assert.equal(refusedOut.text(), "");
      assert.ok(refusedErr.text().includes(`cannot create entries in ${store}`), refusedErr.text());
      const setting = source === "option" ? "the runRecordDir option" : "ENSEMBLE_RUN_RECORD_DIR";
      assert.ok(refusedErr.text().includes(`${setting}=${JSON.stringify(relativeStore)}; relative to ${process.cwd()}`), refusedErr.text());
      assert.ok(refusedErr.text().includes(`set ${setting} to a writable directory`), refusedErr.text());
      assert.doesNotMatch(refusedErr.text(), /sandbox/);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("an identified sandbox gets one store diagnosis before any raw sentinel failure", { skip: process.platform !== "linux" }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-sandbox-sentinel-"));
  try {
    const script = path.join(directory, "workflow.js");
    await writeFile(script, 'export const meta = { name: "sandbox-sentinel" }; return "complete";');
    for (const recording of [true, false]) {
      const stderr = new CaptureStream();
      const stdout = new CaptureStream();
      const exit = await runEnsembleCli([script], {
        cwd: directory, stdout, stderr, statusDir: null,
        env: {
          XDG_CONFIG_HOME: directory, ENSEMBLE_RUN_RECORD: recording ? "1" : "0",
          ENSEMBLE_RUN_RECORD_DIR: `/sys/ensemble-sentinel-${process.pid}`,
          CODEX_SANDBOX_NETWORK_DISABLED: "1"
        },
        createRuntime: async () => fakeRuntime()
      });
      assert.equal(exit, recording ? 2 : 0, stderr.text());
      const lines = stderr.text().trim().split("\n");
      assert.equal(lines.length, 1, stderr.text());
      assert.match(lines[0]!, /inside the Codex sandbox/);
      assert.match(lines[0]!, /danger-full-access/);
      assert.doesNotMatch(lines[0]!, /ENOENT|no such file or directory/);
      if (!recording) {
        assert.match(lines[0]!, /\[sentinel\] no sentinel will be written/);
        assert.match(lines[0]!, /completion sentinel store/);
        assert.equal(stdout.text(), '"complete"\n');
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("--lean reaches the runtime as the run-wide lean start on both invocation forms", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-cli-lean-"));
  try {
    const workflowPath = path.join(dir, "lean.workflow.js");
    await writeFile(workflowPath, 'export const meta = { name: "lean-probe" };\nreturn await agent("go", { engine: "codex" });\n');
    const captured: boolean[] = [];
    const engine = new FixedResponseEngine("codex", "done");
    const stderr = new CaptureStream();
    const exitCode = await runEnsembleCli(["--lean", workflowPath], {
      cwd: dir, runRecordDir: path.join(dir, "workflow-records"), statusDir: null,
      stdout: new CaptureStream(),
      stderr,
      createRuntime: async (options = {}) => {
        captured.push(options.lean === true);
        return new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1, ...(options.lean !== undefined ? { lean: options.lean } : {}) });
      }
    });
    // The fixed engine declares no lean route, so the warning is proof that
    // the run-wide lean reached agent() itself.
    assert.equal(exitCode, 0);
    assert.deepEqual(captured, [true]);
    assert.match(stderr.text(), /^\[unsupported\] agent 1 on codex runs without the lean start it asked for: /m);

    const agentStderr = new CaptureStream();
    const agentExit = await runEnsembleCli(["agent", "--engine=codex", "--lean", "go"], {
      cwd: dir, runRecordDir: path.join(dir, "agent-records"), statusDir: null,
      stdout: new CaptureStream(),
      stderr: agentStderr,
      createRuntime: async (options = {}) => {
        captured.push(options.lean === true);
        return new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1, ...(options.lean !== undefined ? { lean: options.lean } : {}) });
      }
    });
    assert.equal(agentExit, 0);
    assert.deepEqual(captured, [true, true]);
    assert.match(agentStderr.text(), /^\[unsupported\] agent 1 on codex runs without the lean start/m);
    for (const output of [stderr, agentStderr]) {
      const archive = announcedRunRecord(output.text());
      const manifest = JSON.parse(await readFile(path.join(archive.archive_path, "manifest.json"), "utf8")) as {
        cli_flags: { lean?: boolean }
      };
      assert.equal(manifest.cli_flags.lean, true);
      const record = JSON.parse(await readFile(path.join(archive.archive_path, "agents/000001/agent.json"), "utf8")) as {
        status: string; unhonoured_options: Array<{ reason: string }>;
      };
      assert.equal(record.status, "complete");
      assert.deepEqual(record.unhonoured_options.map(({ reason, ...rest }) => [rest, reason.length > 0]),
        [[{ option: "lean", requested: true, entry: -1, engine: "codex", model: null }, true]]);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an --effort the engine takes none of runs, with a warning and a record of it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-cli-effort-"));
  try {
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const exitCode = await runEnsembleCli(["agent", "--engine=codex", "--effort=thinking", "go"], {
      cwd: dir, runRecordDir: path.join(dir, "records"), statusDir: null, stdout, stderr,
      createRuntime: async () => new EnsembleRuntime({ engines: new EngineRegistry([new FixedResponseEngine("codex", "done")]), defaultMaxAttempts: 1 })
    });
    assert.equal(exitCode, 0, stderr.text());
    assert.equal(stdout.text(), '"done"\n');
    assert.match(stderr.text(), /^\[unsupported\] agent 1 on codex runs at its model's default effort, not "thinking"/m);
    const archive = announcedRunRecord(stderr.text());
    const record = JSON.parse(await readFile(path.join(archive.archive_path, "agents/000001/agent.json"), "utf8")) as {
      unhonoured_options: Array<{ option: string; requested: string }>;
    };
    assert.deepEqual(record.unhonoured_options.map(({ option, requested }) => [option, requested]), [["effort", "thinking"]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("workflow lean flags obey placement, reject inline values and pass through only after --", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-lean-placement-"));
  try {
    const script = path.join(dir, "workflow.js");
    await writeFile(script, 'export const meta = { name: "lean-placement" }; return args;');
    for (const flag of ["--lean", "--lean=true", "--lean=false"]) {
      const stdout = new CaptureStream();
      const stderr = new CaptureStream();
      assert.equal(await runEnsembleCli([script, flag], {
        cwd: dir, stdout, stderr, runRecordDir: null, statusDir: null,
        createRuntime: async () => { assert.fail("misplaced lean created a runtime"); }
      }), 2);
      assert.equal(stdout.text(), "");
      assert.ok(stderr.text().includes(`Run option ${flag} appears after the script path`), stderr.text());
    }
    for (const flag of ["--lean=true", "--lean=false"]) {
      const stderr = new CaptureStream();
      assert.equal(await runEnsembleCli([flag, script], {
        cwd: dir, stdout: new CaptureStream(), stderr, runRecordDir: null, statusDir: null,
        createRuntime: async () => { assert.fail("inline lean created a runtime"); }
      }), 2);
      assert.match(stderr.text(), /--lean.*does not take an argument/);
    }
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    assert.equal(await runEnsembleCli(["--", script, "--lean=true"], {
      cwd: dir, stdout, stderr, runRecordDir: null, statusDir: null,
      createRuntime: async () => fakeRuntime()
    }), 0, stderr.text());
    assert.deepEqual(JSON.parse(stdout.text()), ["--lean=true"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("common invocation mistakes give a one-line repair using the invoked launcher", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cli-refusals-"));
  const program = "node '/opt/operator launcher.mjs'";
  try {
    const cases = [
      { argv: ["run", "workflow.js"], hint: /"run" was taken as the script path; there is no run subcommand\. Use:/ },
      { argv: ["run", "--agent-ceiling", "3", "workflow.js"], hint: /there is no run subcommand/ },
      { argv: ["--modle", "example", "workflow.js"], hint: /Did you mean "--model"\?.*belongs to.*agent; set script models.*agent\(\)/ },
      { argv: ["--model=example", "workflow.js"], hint: /--model belongs to.*agent; set script models/ },
      { argv: ["--agent-ceilng", "3", "workflow.js"], hint: /Did you mean "--agent-ceiling"\?/ },
      { argv: ["--json-arg", "{}", "workflow.js"], hint: /Did you mean "--json-args"\?/ },
      { argv: ["workflow.js", "--lean"], hint: /Run option --lean.*put run options before the script/ },
      { argv: ["agent", "--engine=codex", "--model"], hint: /--model requires a value; put a value immediately after --model/ },
      { argv: ["agent", "--model", "--engine=codex", "prompt"], hint: /--model requires a value/ },
      { argv: ["agent", "--engine=codex", "--cwd=missing", "prompt"], hint: /--cwd must name an existing directory.*choose an existing directory or omit --cwd/ },
      { argv: ["--lean", "agent", "--engine=codex", "prompt"], hint: /Run option --lean must come after agent:/ }
    ];
    for (const { argv, hint } of cases) {
      const stdout = new CaptureStream();
      const stderr = new CaptureStream();
      assert.equal(await runEnsembleCli(argv, {
        cwd: directory, programName: program, stdout, stderr,
        runRecordDir: null, statusDir: null,
        env: { XDG_CONFIG_HOME: directory },
        createRuntime: async () => { assert.fail("rejected invocation created a runtime"); }
      }), 2, stderr.text());
      assert.equal(stdout.text(), "");
      assert.ok(stderr.text().startsWith(`No run was started and nothing was recorded. ${program}`), stderr.text());
      assert.match(stderr.text(), hint);
      assert.equal(stderr.text().trimEnd().split("\n").length, 1, stderr.text());
      if (argv[0] === "run") assert.ok(stderr.text().includes(`${program} [run options] <script.js>`));
    }
    // `run` remains a valid filename, including when it receives script args.
    await writeFile(path.join(directory, "run"), 'export const meta = { name: "run-file" }; return args;');
    for (const argv of [["run", "input"], ["--", "run", "--lean"]]) {
      const stdout = new CaptureStream();
      const stderr = new CaptureStream();
      assert.equal(await runEnsembleCli(argv, {
        cwd: directory, programName: program, stdout, stderr,
        runRecordDir: null, statusDir: null, env: { XDG_CONFIG_HOME: directory },
        createRuntime: async () => fakeRuntime()
      }), 0, stderr.text());
      assert.deepEqual(JSON.parse(stdout.text()), [argv.at(-1)]);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("chain exhaustion separates pre-spawn refusals from attempts a worker made", async () => {
  for (const terminalRefuses of [false, true]) {
    const directory = await mkdtemp(path.join(tmpdir(), "cli-chain-counts-"));
    try {
      const script = path.join(directory, "workflow.js");
      await writeFile(script, `export const meta = { name: "count-exhaustion" };
        try { await agent("work", { engine: "codex", model: "primary", maxAttempts: 1,
          fallback: [{ engine: "codex", model: "last" }] }); } catch {}
        return "finished";`);
      const stderr = new CaptureStream();
      const engine = new ChainEngine("codex", [
        async () => { throw new CodexSubstrateRefusedError(undefined, new Error("primary unavailable")); },
        terminalRefuses
          ? async () => { throw new CodexSubstrateRefusedError(undefined, new Error("last unavailable")); }
          : async () => ({ text: "", deltaText: "", durationMs: 1, firstDeltaMs: null, items: {}, tokenUsageEvents: [] })
      ]);
      assert.equal(await runEnsembleCli([script], {
        cwd: directory, stdout: new CaptureStream(), stderr, runRecordDir: null, statusDir: null,
        createRuntime: async () => new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1 })
      }), 0, stderr.text());
      assert.ok(stderr.text().includes(terminalRefuses
        ? "2 attempts (2 refused) across 2 chain targets"
        : "2 attempts (1 refused, 1 ended with no answer) across 2 chain targets"), stderr.text());
      assert.equal(engine.dispatches.length, 2);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
});

test("built launcher refusal repairs preserve the invoked symlink path", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cli-built-refusals-"));
  const launcher = fileURLToPath(new URL("../../../plugin/skills/ensemble-workflow/scripts/ensemble.mjs", import.meta.url));
  const invoked = path.join(directory, "operator's launcher.mjs");
  try {
    await symlink(launcher, invoked);
    for (const [argv, hint] of [
      [["run", "workflow.js"], /there is no run subcommand/],
      [["run", "--agent-ceiling", "3", "workflow.js"], /there is no run subcommand/],
      [["--modle", "example", "workflow.js"], /Did you mean "--model"\?.*agent\(\)/],
      [["--model=example", "workflow.js"], /--model belongs to.*agent/],
      [["workflow.js", "--lean"], /put run options before the script/],
      [["agent", "--engine=codex", "--model"], /--model requires a value/],
      [["agent", "--engine=codex", "--cwd=missing", "prompt"], /choose an existing directory or omit --cwd/],
      [["--lean", "agent", "--engine=codex", "prompt"], /Run option --lean must come after agent/]
    ] as const) {
      const result = spawnSync(process.execPath, [invoked, ...argv], {
        cwd: directory, encoding: "utf8", env: hermeticEstateEnvironment()
      });
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.startsWith(`No run was started and nothing was recorded. ${programNameFor(invoked)}`), result.stderr);
      assert.match(result.stderr, hint);
      assert.equal(result.stderr.trimEnd().split("\n").length, 1, result.stderr);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("misplaced --lean and run-level --model give complete launcher-specific refusals", async () => {
  const program = "node /opt/ensemble/ensemble.mjs";
  for (const [argv, diagnostic] of [
    [["agent", "--engine", "codex", "prompt", "--lean"], `${program}: Flag --lean appears after the agent prompt; put flags before the prompt, or put \`--\` before a dash-leading prompt`],
    [["--model", "example", "workflow.js"], `${program}: Agent option before script path: --model. --model belongs to ${program} agent; set script models and other worker options in agent() calls.`]
  ] as const) {
    const stderr = new CaptureStream();
    const stdout = new CaptureStream();
    assert.equal(await runEnsembleCli([...argv], {
      programName: program, stdout, stderr,
      createRuntime: async () => { throw new Error("no runtime should start"); }
    }), 2);
    assert.equal(stdout.text(), "");
    assert.equal(stderr.text(), `No run was started and nothing was recorded. ${diagnostic}\n`);
  }
});


for (const [ending, withHold] of [
  ["interrupt", false], ["interrupt", true], ["timeout", false], ["timeout", true]
] as const) {
  test(`${ending} publishes finished status after ${withHold ? "holds and " : ""}admitted workers settle`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-status-settlement-"));
    const script = path.join(directory, "workflow.js");
    const snapshots: ProgressSnapshot[] = [];
    let interrupted = false;
    let unsubscribe = () => {};
    const stderr = new CaptureStream();
    // The deadline lands in the state the ending is meant to interrupt, as
    // the interrupt does: a worker admitted, and the hold open where there is one.
    const deadline = holdWorkflowDeadline();
    try {
      await writeFile(script, `export const meta = { name: "status-settlement" };
        agent("hang", { engine: "codex", model: "requested" });
        agent("hang", { engine: "codex", model: "requested" });
        ${withHold ? 'await hold({ content: "Continue?", verdicts: ["yes"] });' : 'await new Promise(() => {});'}`);
      const code = await runEnsembleCli(["--agent-ceiling=1", ...(ending === "timeout" ? ["--timeout=150"] : []), script], {
        cwd: directory, stdout: new CaptureStream(), stderr, runRecordDir: null,
        statusDir: path.join(directory, "status"),
        env: { XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data") },
        createRuntime: async (options) => {
          const runtime = new EnsembleRuntime({
            ...options,
            engines: new EngineRegistry([new HangOnPromptEngine("codex", 2, () => {
              if (!withHold && ending === "interrupt") process.emit("SIGINT");
              if (!withHold && ending === "timeout") deadline.release();
            })]),
            defaultMaxAttempts: 1,
            holdsDir: path.join(directory, "holds"), holdPollIntervalMs: 5
          });
          unsubscribe = runtime.progress.onChange(() => {
            const snapshot = runtime.progress.snapshot();
            snapshots.push(snapshot);
            if (withHold && ending === "interrupt" && !interrupted && snapshot.holds.length > 0 && snapshot.totals.active > 0) {
              interrupted = true;
              process.emit("SIGINT");
            }
            if (withHold && ending === "timeout" && snapshot.holds.length > 0 && snapshot.totals.active > 0) {
              deadline.release();
            }
          });
          return runtime;
        }
      });
      assert.equal(code, ending === "interrupt" ? 130 : 1, stderr.text());
      assert.deepEqual((await enumerateHolds(path.join(directory, "holds"))).holds, []);
      assert.ok(snapshots.some((s) => (!withHold || s.holds.length > 0) && s.totals.active > 0));
      const finished = snapshots.filter((s) => s.state === "finished");
      assert.ok(finished.length > 0);
      for (const snapshot of finished) {
        assert.deepEqual(snapshot.holds, []);
        assert.equal(snapshot.totals.active, 0);
        assert.equal(snapshot.totals.queued, 0);
        assert.equal(snapshot.agentCeiling.active, 0);
      }
    } finally {
      deadline.restore();
      unsubscribe();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("CLI explains an explicit relative status path against its calling cwd", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-relative-status-"));
  const stderr = new CaptureStream();
  try {
    await mkdir(path.join(directory, "status space"));
    const script = path.join(directory, "empty.js");
    await writeFile(script, 'export const meta = { name: "relative-status" }; return "done";');
    const code = await runEnsembleCli([script], {
      cwd: directory, stdout: new CaptureStream(), stderr, runRecordDir: null,
      env: { XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), ENSEMBLE_STATUS_DIR: "status space" },
      createRuntime: async (options) => fixedEngineRuntime(new FixedResponseEngine("codex", "done"), 1, options)
    });
    assert.equal(code, 0, stderr.text());
    const note = stderr.text().split("\n").filter((line) => line.startsWith("[status]"));
    assert.equal(note.length, 1);
    assert.ok(note[0]?.includes(`ENSEMBLE_STATUS_DIR: path "status space" resolves to ${JSON.stringify(path.join(directory, "status space"))}`));
    assert.match(note[0]!, /use an absolute path/);
    const announcement = stderr.text().split("\n").find((line) => line.startsWith("[status-file] "));
    assert.ok(announcement);
    const status = JSON.parse(announcement.slice("[status-file] ".length)) as { status_path: string };
    assert.equal(path.dirname(status.status_path), path.join(directory, "status space"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ensemble agent accepts inline and file fallback chains and forwards its own timeout", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-agent-chain-"));
  try {
    const chain = [{ engine: "claude", model: "sonnet" }];
    await writeFile(path.join(directory, "chain.json"), JSON.stringify(chain));
    for (const fallback of [JSON.stringify(chain), "@chain.json"]) {
      const engine = new ChainEngine("claude", [claudeRefusal(429, null), async () => turn("recovered")]);
      const observedTimeouts: Array<number | undefined> = [];
      const createInvocation = engine.createInvocation.bind(engine);
      engine.createInvocation = (prompt, options) => {
        observedTimeouts.push(options.timeoutMs);
        return createInvocation(prompt, options);
      };
      const stdout = new CaptureStream();
      const stderr = new CaptureStream();
      const exit = await runEnsembleCli([
        "agent", "--engine=claude", "--model=haiku", "--fallback", fallback,
        "--timeout-ms=12345", "--timeout=60000", "recover"
      ], {
        cwd: directory, stdout, stderr, runRecordDir: null, statusDir: null,
        createRuntime: async (options) => new EnsembleRuntime({
          ...options, engines: new EngineRegistry([engine]), defaultMaxAttempts: 1
        })
      });
      assert.equal(exit, 0, stderr.text());
      assert.equal(stdout.text(), '"recovered"\n');
      assert.deepEqual(engine.dispatches.map((entry) => entry.model), ["haiku", "sonnet"]);
      assert.deepEqual(observedTimeouts, [12345, 12345]);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent fallback and per-agent timeout flag errors are refused before runtime creation", async () => {
  for (const flags of [
    ["--fallback", "{"], ["--fallback", "{}"], ["--fallback", "[]"],
    ["--fallback", '[{"engine":"claude"}]'],
    ["--fallback", '[{"target":""}]'],
    ["--timeout-ms", "0"], ["--timeout-ms", "2147483648"],
    ["--timeout-ms", "soon"]
  ]) {
    const stderr = new CaptureStream();
    let created = false;
    const exit = await runEnsembleCli(["agent", "--engine=claude", ...flags, "work"], {
      stdout: new CaptureStream(), stderr,
      createRuntime: async () => { created = true; throw new Error("must not create a runtime"); }
    });
    assert.equal(exit, 2, stderr.text());
    assert.equal(created, false);
    assert.match(stderr.text(), new RegExp(flags[0]!));
  }
  const stdout = new CaptureStream();
  assert.equal(await runEnsembleCli(["agent", "--help"], { stdout }), 0);
  assert.match(stdout.text(), /--fallback/);
  assert.match(stdout.text(), /--timeout-ms/);
});

test("launch remap flags replace the environment list and preserve dispatch evidence in the archive", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-remap-"));
  try {
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const engine = new ChainEngine("claude", [async () => turn("answer")]);
    const rules = ["label:review*=claude:sonnet", "codex:unused=claude:haiku"];
    const exit = await runEnsembleCli([
      "agent", "--engine", "codex", "--model", "gpt-6-sol", "--label", "review-1",
      "--remap", rules[0]!, `--remap=${rules[1]}`, "work"
    ], {
      cwd: directory, stdout, stderr, statusDir: null, runRecordDir: path.join(directory, "records"),
      env: { XDG_CONFIG_HOME: path.join(directory, "config"), ENSEMBLE_DISPATCH_REMAP: "invalid and overridden" },
      createRuntime: async (options) => new EnsembleRuntime({ ...options, defaultMaxAttempts: 1, engines: new EngineRegistry([engine]) })
    });
    assert.equal(exit, 0, stderr.text());
    assert.match(stderr.text(), /^\[remap\] agent 1 \("review-1"\) matched "label:review\*" and dispatched to claude:"sonnet" \(requested codex:"gpt-6-sol"\)$/m);
    assert.match(stderr.text(), /^\[remap\] rule "codex:unused=claude:haiku" matched no dispatch$/m);
    assert.deepEqual(engine.dispatches.map(({ model }) => model), ["sonnet"]);
    const archive = announcedRunRecord(stderr.text()).archive_path;
    const manifest = JSON.parse(await readFile(path.join(archive, "manifest.json"), "utf8"));
    assert.deepEqual(manifest.dispatch_remap, { value: rules, layer: "flag" });
    assert.deepEqual(manifest.dispatch_remap_unmatched, [rules[1]]);
    const agent = JSON.parse(await readFile(path.join(archive, "agents", "000001", "agent.json"), "utf8"));
    assert.deepEqual(agent.attempts[0].remap, { key: "label:review*", requested: { engine: "codex", model: "gpt-6-sol" } });
    assert.deepEqual(agent.attempts[0].target, { engine: "claude", model: "sonnet" });
    assert.deepEqual(agent.remap, agent.attempts[0].remap);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("workflow launches accept environment remaps and refuse a malformed rule before runtime creation", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-cli-workflow-remap-"));
  try {
    const script = path.join(directory, "workflow.js");
    await writeFile(script, 'export const meta = { name: "remap" }; return await agent("work", { engine: "codex" });');
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const engine = new ChainEngine("claude", [async () => turn("answer")]);
    const env = { XDG_CONFIG_HOME: path.join(directory, "config"), ENSEMBLE_DISPATCH_REMAP: "codex=claude:sonnet,phase:unused=codex" };
    const options = { cwd: directory, stdout, stderr, statusDir: null, runRecordDir: null, env };
    assert.equal(await runEnsembleCli([script], {
      ...options,
      createRuntime: async (runtimeOptions) => new EnsembleRuntime({ ...runtimeOptions, defaultMaxAttempts: 1, engines: new EngineRegistry([engine]) })
    }), 0, stderr.text());
    assert.equal(stdout.text(), '"answer"\n');
    assert.match(stderr.text(), /"phase:unused=codex" matched no dispatch/);

    const invalid = new CaptureStream();
    assert.equal(await runEnsembleCli(["--remap=codex=typo", script], {
      ...options, stderr: invalid,
      createRuntime: async () => assert.fail("a malformed rule must be rejected before runtime creation")
    }), 2);
    assert.match(invalid.text(), /--remap: Invalid dispatch remap rule "codex=typo"/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
