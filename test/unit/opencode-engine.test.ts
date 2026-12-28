import assert from "node:assert/strict";
import { ChildProcess, execFile } from "node:child_process";
import { PassThrough } from "node:stream";
import { access, chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { CommandContainment } from "../../src/contained-command.js";
import { DispatchRemap } from "../../src/dispatch-remap.js";
import { createWorkerScopes, NoWorkerScopes, waitUntil } from "../../src/worker-scopes.js";
import { createOpenCodeModelRegistry } from "../../src/opencode-model-registry.js";
import { OpenCodeCliRunner } from "../../src/opencode-engine.js";
import { OPENCODE_1, OPENCODE_2 } from "../../src/opencode-release.js";
import { testOpenCodeModelRegistry, testOpenCodeModels } from "../fixtures/opencode/models.js";
import { waitForRunListeners } from "../fixtures/opencode/runner.js";

import { EngineRegistry, OpenCodeEngineAdapter } from "../../src/engines.js";
import {
  BudgetExceededError,
  EngineShutdownError,
  InvalidAgentOptionValueError,
  OpenCodeModelNotRegisteredError,
  OpenCodeModelRequiredError
} from "../../src/errors.js";
import { RunRecordWriter } from "../../src/run-record.js";
import { validateEngineDefaults } from "../../src/engine-option-validation.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { runWorkflowScript } from "../../src/script-runner.js";
import { transcriptText } from "../transcript-text.js";
import { ChainEngine, claudeRefusal } from "./chain-engine-fakes.js";

import type { RuntimeAgentRecord } from "../../src/run-record.js";
import type { AgentOptions } from "../../src/types.js";

import type {
  OpenCodeRunOptions,
  OpenCodeRunResult,
  OpenCodeRunner,
  OpenCodeSessionExportResult
} from "../../src/opencode-engine.js";
import type { SubagentSessions } from "../../src/opencode-subagent-sessions.js";

const execFileAsync = promisify(execFile);

class FakeOpenCodeRunner implements OpenCodeRunner {
  runs: OpenCodeRunOptions[] = [];
  exports: string[] = [];

  #runResult: OpenCodeRunResult;
  /** Per-attempt overrides, consumed in dispatch order; the base result serves any attempt beyond the list. */
  #runResults: Array<Partial<OpenCodeRunResult>>;
  #exportResult: OpenCodeSessionExportResult;
  #onDataChunks: string[];
  #beforeResolve: (() => Promise<void>) | undefined;

  constructor(
    options: {
      runResult?: Partial<OpenCodeRunResult>;
      runResults?: Array<Partial<OpenCodeRunResult>>;
      exportText?: string | null;
      exportResult?: OpenCodeSessionExportResult;
      /** Chunks emitted while the runner is still active, before it resolves. */
      onDataChunks?: string[];
      /** Test-only barrier after live chunks have been delivered. */
      beforeResolve?: () => Promise<void>;
    } = {}
  ) {
    this.#runResult = {
      exitCode: 0,
      signal: null,
      stdout: `${JSON.stringify({ type: "session.created", sessionID: "ses_test" })}\n`,
      stderr: "",
      durationMs: 12,
      ...options.runResult
    };
    this.#runResults = [...(options.runResults ?? [])];
    this.#onDataChunks = options.onDataChunks ?? [];
    this.#beforeResolve = options.beforeResolve;
    this.#exportResult =
      options.exportResult ??
      (options.exportText === null
        ? { status: "command-failed", exitCode: 1, signal: null, stderr: "fixture export failure" }
        : { status: "ok", stdout: options.exportText ?? exportText("final answer", tokens(3, 2, 1)) });
  }

  async run(options: OpenCodeRunOptions): Promise<OpenCodeRunResult> {
    this.runs.push(options);
    for (const chunk of this.#onDataChunks) {
      options.onData?.(chunk);
    }
    await this.#beforeResolve?.();
    return { ...this.#runResult, ...this.#runResults.shift() };
  }

  async subagentSessions(): Promise<SubagentSessions> {
    return { sessions: [] };
  }

  async exportSession(sessionId: string): Promise<OpenCodeSessionExportResult> {
    this.exports.push(sessionId);
    return this.#exportResult;
  }

  async deleteSession(): Promise<string | null> {
    throw new Error("no turn was left open");
  }
}

class HangingOpenCodeRunner implements OpenCodeRunner {
  signal: AbortSignal | undefined;

  run(options: OpenCodeRunOptions): Promise<OpenCodeRunResult> {
    this.signal = options.signal;
    return new Promise((resolve) => {
      options.signal?.addEventListener(
        "abort",
        () => resolve({ exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", durationMs: 0 }),
        { once: true }
      );
    });
  }

  async subagentSessions(): Promise<SubagentSessions> {
    return { sessions: [] };
  }

  async exportSession(): Promise<OpenCodeSessionExportResult> {
    throw new Error("a cancelled run must not export");
  }

  async deleteSession(): Promise<string | null> {
    throw new Error("no turn was left open");
  }
}

test("opencode adapter close aborts the active runner and awaits settlement", async () => {
  const runner = new HangingOpenCodeRunner();
  const adapter = new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry });
  const invocation = adapter.createInvocation("keep working", { model: "glm-5.2" });
  const attempt = invocation.runAttempt({ attempt: 1 });

  await adapter.close();

  assert.equal(runner.signal?.aborted, true);
  // A cancelled worker is a shutdown, not an opencode run failure.
  await assert.rejects(attempt, EngineShutdownError);
});

test("opencode run failure preserves stream text and the engine diagnostic in the attempt record", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-failure-cwd-"));
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-failure-store-"));
  const stream = [
    JSON.stringify({ type: "session.created", sessionID: "ses_failed" }),
    JSON.stringify({ type: "text", part: { type: "text", text: "partial from opencode" } }),
    JSON.stringify({ type: "error", error: { data: { message: "provider connection lost" } } })
  ].join("\n");
  const runner = new FakeOpenCodeRunner({
    runResult: { exitCode: 7, stdout: stream, stderr: "wrapper stderr" },
    exportResult: { status: "command-failed", exitCode: 7, signal: null, stderr: "export unavailable" }
  });
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ cwd, runner, modelRegistry: testOpenCodeModelRegistry })]),
    defaultMaxAttempts: 1
  });
  const writer = await RunRecordWriter.start({
    storeDir: store,
    cwd,
    runUuid: "run-opencode-failure",
    workflowPath: path.join(cwd, "workflow.js"),
    workflowSource: "export const meta = { name: 'opencode-failure' };\n",
    args: [],
    cliFlags: { jsonArgs: false }
  });
  runtime.setRunRecorder(writer);

  try {
    // The failure consumes the bounded attempt: with maxAttempts 1 the loop
    // exhausts and the call resolves null, the engine's own diagnostic
    // and the partial text retained on the attempt record.
    assert.equal(await runtime.agent("fail after writing", { engine: "opencode", model: "glm-5.2" }), null);
    const agent = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8")) as {
      attempts: Array<{ raw_output: string | null; failure: { kind: string; message: string } }>;
    };
    assert.equal(agent.attempts[0]?.raw_output, "partial from opencode");
    assert.equal(agent.attempts[0]?.failure.kind, "opencode-run-error");
    assert.match(agent.attempts[0]?.failure.message ?? "", /provider connection lost/);
  } finally {
    await runtime.close();
    await rm(cwd, { recursive: true, force: true });
    await rm(store, { recursive: true, force: true });
  }
});

test("opencode retains a zero-exit shell refusal from the stream or session export", async () => {
  const stream = await readFile("test/fixtures/opencode/refused-shell.jsonl", "utf8");
  const parts = stream.trim().split("\n").map((line) => (JSON.parse(line) as { part: unknown }).part);
  for (const source of ["stream", "export"] as const) {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-refusal-"));
    const runner = new FakeOpenCodeRunner({
      runResult: { stdout: source === "stream" ? stream : JSON.stringify({ sessionID: "ses_permission_refused" }) },
      exportResult: source === "stream"
        ? { status: "command-failed", exitCode: 1, signal: null, stderr: "export unavailable" }
        : { status: "ok", stdout: JSON.stringify({ messages: [{ info: { role: "assistant" }, parts }] }) }
    });
    const runtime = new EnsembleRuntime({
      engines: new EngineRegistry([new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry })]),
      defaultMaxAttempts: 2
    });
    const writer = await RunRecordWriter.start({
      storeDir: directory,
      cwd: directory,
      runUuid: `run-opencode-refusal-${source}`,
      workflowPath: path.join(directory, "workflow.js"),
      workflowSource: "export const meta = { name: 'opencode-refusal' };\n",
      args: [],
      cliFlags: { jsonArgs: false }
    });
    runtime.setRunRecorder(writer);
    try {
      assert.equal(await runtime.agent("run a command", { engine: "opencode", model: "glm-5.2" }), null);
      const agent = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8")) as {
        attempts: Array<{ failure: { kind: string; message: string }; worker_exit: unknown }>;
      };
      assert.equal(agent.attempts.length, 2);
      for (const attempt of agent.attempts) {
        assert.equal(attempt.failure.kind, "opencode-run-error");
        assert.match(attempt.failure.message, /tool bash failed: The user rejected permission/);
        assert.deepEqual(attempt.worker_exit, { exit_code: 0, signal: null });
      }
      assert.match(runner.runs[1]?.prompt ?? "", /A previous attempt failed \(opencode-run-error\): the turn ended with no answer after its bash tool failed\. Correct it/);
      assert.doesNotMatch(runner.runs[1]?.prompt ?? "", /rejected permission/, "a tool's own diagnostic can say anything");
    } finally {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("opencode reports engine errors even when its process exits zero with text", async () => {
  for (const source of ["stream", "export"] as const) {
    const error = { name: "APIError", data: { message: "provider refused tool bash" } };
    const runner = new FakeOpenCodeRunner({
      runResult: {
        stdout: [
          JSON.stringify({ type: "session.created", sessionID: "ses_test" }),
          ...(source === "stream" ? [JSON.stringify({ type: "error", error })] : [])
        ].join("\n")
      },
      exportText: JSON.stringify({ messages: [{
        info: { role: "assistant", ...(source === "export" ? { error } : {}) },
        parts: [{ type: "text", text: "partial progress" }]
      }] })
    });
    const adapter = new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry });
    try {
      const result = await adapter.createInvocation("run a command", { model: "glm-5.2" }).runAttempt({ attempt: 1 });
      assert.equal(result.text, "partial progress");
      assert.equal(result.attemptFailure?.kind, "opencode-run-error");
      assert.match(result.attemptFailure?.message ?? "", /provider refused tool bash/);
    } finally {
      await adapter.close();
    }
  }
});

test("opencode lets a worker recover from a tool error and give its answer", async () => {
  const refusal = await readFile("test/fixtures/opencode/refused-shell.jsonl", "utf8");
  for (const text of ["COMMAND-OK", ""]) {
    const runner = new FakeOpenCodeRunner({
      runResult: {
        stdout: refusal + JSON.stringify({ type: "tool_use", part: {
          type: "tool", tool: "bash", state: { status: "completed", output: "done" }
        } }) + "\n"
      },
      exportText: exportText(text, tokens(3, 2, 1))
    });
    const adapter = new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry });
    try {
      const result = await adapter.createInvocation("run a command", { model: "glm-5.2" }).runAttempt({ attempt: 1 });
      assert.equal(result.text, text);
      assert.equal(result.attemptFailure, undefined, "an earlier tool error is not a terminal diagnostic");
    } finally {
      await adapter.close();
    }
  }
});

test("a worker killed by signal leaves its exit evidence in the attempt record", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-signal-cwd-"));
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-signal-store-"));
  // An externally killed run: no exit code, a terminating signal, partial
  // stream text. The record must say *how* the process died, so a killed leg
  // is distinguishable from one that returned nothing.
  const stream = [
    JSON.stringify({ type: "session.created", sessionID: "ses_killed" }),
    JSON.stringify({ type: "text", part: { type: "text", text: "half an answer" } })
  ].join("\n");
  // A killed run's session export realistically fails too; making it fail
  // also keeps the stream text as the retained evidence — a successful
  // export would legitimately replace it with the exported answer.
  const runner = new FakeOpenCodeRunner({
    runResult: { exitCode: null, signal: "SIGKILL", stdout: stream, stderr: "" },
    exportResult: { status: "command-failed", exitCode: 1, signal: null, stderr: "session gone" }
  });
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ cwd, runner, modelRegistry: testOpenCodeModelRegistry })]),
    defaultMaxAttempts: 1
  });
  const writer = await RunRecordWriter.start({
    storeDir: store,
    cwd,
    runUuid: "run-opencode-signal",
    workflowPath: path.join(cwd, "workflow.js"),
    workflowSource: "export const meta = { name: 'opencode-signal' };\n",
    args: [],
    cliFlags: { jsonArgs: false }
  });
  runtime.setRunRecorder(writer);

  try {
    assert.equal(await runtime.agent("get killed", { engine: "opencode", model: "glm-5.2" }), null);
    const agent = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8")) as {
      attempts: Array<{
        worker_exit: { exit_code: number | null; signal: string | null } | null;
        raw_output: string | null;
      }>;
    };
    assert.deepEqual(agent.attempts[0]?.worker_exit, { exit_code: null, signal: "SIGKILL" });
    // The exit evidence rides beside the partial text, not instead of it.
    assert.equal(agent.attempts[0]?.raw_output, "half an answer");
  } finally {
    await runtime.close();
    await rm(cwd, { recursive: true, force: true });
    await rm(store, { recursive: true, force: true });
  }
});

test("opencode worker loss records unobserved spend with and without stream usage", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-loss-"));
  const stream = JSON.stringify({
    type: "step_finish",
    sessionID: "ses_killed",
    part: { type: "step-finish", reason: "tool-calls", tokens: { input: 3, output: 2, reasoning: 1 } }
  });
  const runner = new FakeOpenCodeRunner({
    runResult: { exitCode: null, signal: "SIGKILL" },
    runResults: [{ stdout: "" }, { stdout: stream }],
    exportText: null
  });
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ cwd: dir, runner, modelRegistry: testOpenCodeModelRegistry })]),
    defaultMaxAttempts: 1
  });
  try {
    const writer = await RunRecordWriter.start({
      storeDir: dir,
      cwd: dir,
      runUuid: "run-opencode-loss",
      workflowPath: path.join(dir, "workflow.js"),
      workflowSource: "export const meta = { name: 'opencode-loss' };",
      args: [],
      cliFlags: { jsonArgs: false }
    });
    runtime.setRunRecorder(writer);
    for (const prompt of ["die before reporting usage", "die after reporting usage"]) {
      assert.equal(await runtime.agent(prompt, { engine: "opencode", model: "glm-5.2" }), null);
      assert.equal(runtime.lastAgentRecord()?.attempts[0]?.failure?.kind, "opencode-worker-lost");
    }
    await writer.finish({ status: "complete", exitCode: 0, result: true });

    const first = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8"));
    assert.deepEqual(first.usage, { unavailable: "worker-lost" });
    const manifest = JSON.parse(await readFile(path.join(writer.archiveDir, "manifest.json"), "utf8"));
    const spend = manifest.cost_rollup.opencode["openrouter/z-ai/glm-5.2"];
    assert.equal(spend.complete, false);
    assert.deepEqual(spend.unobserved, [
      { agent: 1, attempt: 1, reason: "worker-lost", measured: "none" },
      { agent: 2, attempt: 1, reason: "worker-lost", measured: "partial" }
    ]);
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an opencode subprocess stopped by its turn deadline records a timeout", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-deadline-"));
  const bin = path.join(directory, "opencode");
  const records: RuntimeAgentRecord[] = [];
  await writeFile(bin, "#!/bin/sh\nexec sleep infinity\n");
  await chmod(bin, 0o755);
  const scopes = await createWorkerScopes();
  const commands = new CommandContainment(scopes);
  const contain = commands.contain.bind(commands);
  let child: ChildProcess | undefined;
  t.mock.method(commands, "contain", async (...args: Parameters<typeof contain>) => {
    const command = await contain(...args);
    child = command.child;
    return command;
  });
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([
      new OpenCodeEngineAdapter({
        cwd: directory,
        runner: new OpenCodeCliRunner(bin, { killGraceMs: 20, commands, release: OPENCODE_2 }),
        modelRegistry: testOpenCodeModelRegistry
      })
    ]),
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAgent: async (record: RuntimeAgentRecord) => records.push(structuredClone(record))
  } as unknown as RunRecordWriter);

  try {
    assert.equal(await runtime.agent("outlast the deadline", {
      engine: "opencode",
      model: "glm-5.2",
      timeoutMs: 50,
      maxAttempts: 1
    }), null);
    const record = records.at(-1);
    assert.equal(record?.status, "timed-out");
    assert.equal(record.terminationCause?.kind, "turn-timeout");
    assert.match(record.terminationCause.message, /50ms/);
    assert.equal(record.attempts[0]?.failure?.kind, "TurnTimeoutError");
    assert.match(record.attempts[0]?.failure?.message ?? "", /50ms/);
    // The scope's manager may need to escalate within this deliberately
    // short grace. Recording must retain the observed exit, whichever
    // stop signal ended the child; it must not invent SIGTERM on timeout.
    assert.ok(child);
    assert.equal(child.exitCode, null);
    assert.ok(child.signalCode === "SIGTERM" || child.signalCode === "SIGKILL");
    assert.deepEqual(record.attempts[0]?.workerExit, { exitCode: child.exitCode, signal: child.signalCode });
    assert.deepEqual(record.attempts[0]?.classification, { class: "unclassified", rule: "opencode.deadline" });
  } finally {
    await runtime.close();
    await commands.close();
    await scopes.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const signal of ["SIGTERM", "SIGKILL"] as const) {
  test(`an opencode turn deadline retains ${signal} after contained stop settles`, async (t) => {
    const child = new ChildProcess();
    const started = waitForRunListeners(child);
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough() });
    const commands = new CommandContainment(new NoWorkerScopes());
    let releaseStop!: () => void;
    const stopReleased = new Promise<void>((resolve) => { releaseStop = resolve; });
    const stop = t.mock.fn(async () => {
      await stopReleased;
      child.emit("exit", null, signal);
      child.emit("close", null, signal);
      return { outcome: { kind: "stopped" as const }, attemptAccount: null };
    });
    t.mock.method(commands, "contain", async () => ({ child, reach: { kind: "scope", unit: "fixture.scope" }, stop }));
    const records: RuntimeAgentRecord[] = [];
    const runtime = new EnsembleRuntime({
      engines: new EngineRegistry([new OpenCodeEngineAdapter({
        runner: new OpenCodeCliRunner(undefined, { commands, killGraceMs: 20, release: OPENCODE_2 }),
        modelRegistry: testOpenCodeModelRegistry
      })]),
      defaultMaxAttempts: 1
    });
    runtime.setRunRecorder({
      recordAgent: async (record: RuntimeAgentRecord) => records.push(structuredClone(record))
    } as unknown as RunRecordWriter);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let settled = false;
    try {
      const pending = runtime.agent("outlast the deadline", {
        engine: "opencode", model: "glm-5.2", timeoutMs: 50, maxAttempts: 1
      }).then((result) => { settled = true; return result; });
      await started;
      t.mock.timers.tick(49);
      assert.equal(stop.mock.callCount(), 0);
      t.mock.timers.tick(1);
      assert.equal(stop.mock.callCount(), 1);
      assert.deepEqual(stop.mock.calls[0]?.arguments, [{ stopGraceMs: 20, confirmMs: 3_000 }]);
      // A deadline starts a stop; it cannot publish a terminal attempt
      // until containment returns its observation and the child closes.
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(settled, false);
      assert.equal(records.some((record) => record.status === "timed-out"), false);
      releaseStop();
      assert.equal(await pending, null);
      const record = records.at(-1);
      assert.equal(record?.status, "timed-out");
      assert.equal(record.terminationCause?.kind, "turn-timeout");
      assert.equal(record.attempts[0]?.failure?.kind, "TurnTimeoutError");
      assert.match(record.attempts[0]?.failure?.message ?? "", /50ms/);
      assert.deepEqual(record.attempts[0]?.workerExit, { exitCode: null, signal });
      assert.deepEqual(record.attempts[0]?.classification, { class: "unclassified", rule: "opencode.deadline" });
      assert.equal(stop.mock.callCount(), 1);
    } finally {
      releaseStop();
      t.mock.timers.reset();
      await runtime.close();
    }
  });
}

test("an opencode deadline keeps the spend and transcript the stream had already shown", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-deadline-usage-"));
  const bin = path.join(directory, "opencode");
  const records: RuntimeAgentRecord[] = [];
  const stream = [
    JSON.stringify({ type: "session.created", sessionID: "ses_deadline_usage" }),
    JSON.stringify({
      type: "step_finish",
      sessionID: "ses_deadline_usage",
      part: { type: "step-finish", tokens: { input: 5, output: 3, reasoning: 2, cache: { read: 0, write: 0 } } }
    })
  ];
  await writeFile(bin, `#!/bin/sh\nprintf '%s\\n' '${stream[0]}' '${stream[1]}'\nexec sleep 2\n`);
  await chmod(bin, 0o755);
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([
      new OpenCodeEngineAdapter({
        cwd: directory,
        runner: new OpenCodeCliRunner(bin, { killGraceMs: 20, release: OPENCODE_2 }),
        modelRegistry: testOpenCodeModelRegistry
      })
    ]),
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAgent: async (record: RuntimeAgentRecord) => records.push(structuredClone(record))
  } as unknown as RunRecordWriter);

  try {
    assert.equal(await runtime.agent("spend, then outlast the deadline", {
      engine: "opencode",
      model: "glm-5.2",
      timeoutMs: 500,
      maxAttempts: 1
    }), null);
    const attempt = records.at(-1)?.attempts[0];
    assert.equal(attempt?.failure?.kind, "TurnTimeoutError");
    assert.equal(attempt.tokenUsageEvents.length, 1);
    assert.equal(attempt.tokenUsageEvents[0]?.last.totalTokens, 10);
    assert.equal(attempt.transcripts.length, 1);
    assert.match(transcriptText(attempt.transcripts[0]), /ses_deadline_usage/);
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an opencode deadline keeps the engine diagnostic in the failure record", async () => {
  for (const diagnostic of [
    { stdout: "", stderr: "provider connection stalled" },
    { stdout: JSON.stringify({ type: "error", error: { data: { message: "provider connection stalled" } } }), stderr: "" }
  ]) {
    const runner = new FakeOpenCodeRunner({
      runResult: { ...diagnostic, deadlineExpired: true, exitCode: null, signal: "SIGTERM" }
    });
    const records: RuntimeAgentRecord[] = [];
    const runtime = new EnsembleRuntime({
      engines: new EngineRegistry([new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry })]),
      defaultMaxAttempts: 1
    });
    runtime.setRunRecorder({
      recordAgent: async (record: RuntimeAgentRecord) => records.push(structuredClone(record))
    } as unknown as RunRecordWriter);
    try {
      assert.equal(await runtime.agent("stall", { engine: "opencode", model: "glm-5.2", timeoutMs: 500 }), null);
      const record = records.at(-1);
      assert.equal(record?.status, "timed-out");
      assert.match(record.attempts[0]?.failure?.message ?? "", /500ms.*provider connection stalled/s);
      assert.match(record.terminationCause?.message ?? "", /provider connection stalled/);
      assert.equal(runner.exports.length, 0);
    } finally {
      await runtime.close();
    }
  }
});

test("opencode resets the whitespace bound on activity and retries a one-shot stop", async (t) => {
  const child = new ChildProcess();
  const started = waitForRunListeners(child);
  const stdout = new PassThrough();
  Object.assign(child, { stdout, stderr: new PassThrough() });
  const commands = new CommandContainment(new NoWorkerScopes());
  const stop = t.mock.fn(async () => {
    await Promise.resolve();
    child.emit("exit", 143, null);
    child.emit("close", 143, null);
    return { outcome: { kind: "stopped" as const }, attemptAccount: null };
  });
  const retryChild = new ChildProcess();
  const retryOutput = new PassThrough();
  const retryPrompt = new PassThrough();
  Object.assign(retryChild, { stdin: retryPrompt, stdout: retryOutput, stderr: new PassThrough() });
  const reach = { kind: "scope" as const, unit: "fixture.scope" };
  const launches: Array<readonly string[]> = [];
  t.mock.method(commands, "contain", async (_name: string, _file: string, args: readonly string[]) => {
    if (args.includes("api")) {
      const listing = new ChildProcess();
      const listed = new PassThrough();
      Object.assign(listing, { stdout: listed, stderr: new PassThrough() });
      setImmediate(() => {
        listed.write(JSON.stringify({ data: [{ id: "whitespace" }] }));
        listing.emit("exit", 0, null);
        listing.emit("close", 0, null);
      });
      return { child: listing, reach, stop: async () => ({ outcome: { kind: "stopped" as const }, attemptAccount: null }) };
    }
    launches.push(args);
    if (launches.length === 1) return { child, reach, stop };
    assert.equal(launches.length, 2, "only the retry should launch after the stop");
    setImmediate(() => {
      retryOutput.write(JSON.stringify({ type: "text", part: { type: "text", text: "recovered" } }) + "\n");
      retryChild.emit("exit", 0, null);
      retryChild.emit("close", 0, null);
    });
    return {
      child: retryChild, reach,
      stop: async () => ({ outcome: { kind: "stopped" as const }, attemptAccount: null })
    };
  });
  const runtime = new EnsembleRuntime({
    defaultMaxAttempts: 1,
    engines: new EngineRegistry([new OpenCodeEngineAdapter({
      runner: new OpenCodeCliRunner(undefined, { commands, release: OPENCODE_2 }),
      modelRegistry: testOpenCodeModelRegistry
    })])
  });
  const emit = (type: string, part: object): void => {
    stdout.write(JSON.stringify({ type, sessionID: "whitespace", part }) + "\n");
  };
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  try {
    const pending = runtime.agent("answer", {
      engine: "opencode", model: "glm-5.2", timeoutMs: 600_000, maxAttempts: 2
    });
    await started;
    for (const [type, part] of [
      ["text", { type: "text", text: "partial answer" }],
      ["tool_use", { type: "tool", tool: "bash" }],
      ["reasoning", { type: "reasoning", text: "thinking" }]
    ] as const) {
      emit("text", { type: "text", text: " " });
      t.mock.timers.tick(110_000);
      emit(type, part);
    }
    const line = JSON.stringify({ type: "text", sessionID: "whitespace", part: { type: "text", text: "\t\n" } }) + "\n";
    stdout.write(line.slice(0, 20));
    stdout.write(line.slice(20));
    t.mock.timers.tick(119_999);
    assert.equal(stop.mock.callCount(), 0);
    t.mock.timers.tick(1);
    assert.equal(await pending, "recovered");
    assert.equal(stop.mock.callCount(), 1, "the whitespace bound stops the first run without exporting");
    assert.equal(launches.length, 2);
    assert.match(String(retryPrompt.read()), /previous attempt failed \(WhitespaceStreamError\)/);
    const record = runtime.lastAgentRecord();
    assert.equal(record?.status, "complete");
    assert.deepEqual(record.attempts.map(attempt => attempt.attempt), [1, 2]);
    assert.equal(record.attempts[1]?.status, "complete");
    assert.equal(record.attempts[0]?.failure?.kind, "WhitespaceStreamError");
    assert.deepEqual(record.attempts[0]?.classification, { class: "output", rule: "output" });
    assert.equal(record.attempts[0]?.rawOutput, " partial answer  \t\n");
  } finally {
    t.mock.timers.reset();
    await runtime.close();
  }
});

test("an opencode process that exited before its streams close is not timed out", async (t) => {
  const child = new ChildProcess();
  const started = waitForRunListeners(child);
  Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough() });
  const commands = new CommandContainment(new NoWorkerScopes());
  const stop = t.mock.fn(async () => ({ outcome: { kind: "stopped" as const }, attemptAccount: null }));
  t.mock.method(commands, "contain", async () => ({ child, reach: { kind: "scope", unit: "fixture.scope" }, stop }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pending = new OpenCodeCliRunner(undefined, { commands, release: OPENCODE_2 }).run({
      prompt: "finish", cwd: process.cwd(), providerModel: "fixture/model", timeoutMs: 100
    });
    await started;
    child.emit("exit", 0, null);
    // Deterministically separate exit from close: the process has finished,
    // but a pipe is still open when the former deadline would have fired.
    t.mock.timers.tick(101);
    child.stdout?.emit("data", "completed stream");
    child.emit("close", 0, null);
    const result = await pending;
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "completed stream");
    assert.equal(result.deadlineExpired, false);
    assert.equal(stop.mock.callCount(), 1);
  } finally {
    t.mock.timers.reset();
  }
});

test("an opencode run failure consumes an attempt and the retry redispatches the task", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-retry-cwd-"));
  // First dispatch dies operationally; the second succeeds. The documented
  // retry contract: the failure spends one of the bounded attempts, and the
  // fresh dispatch is given its task as the first was, since a provider's
  // failure is nothing the worker could mend.
  const runner = new FakeOpenCodeRunner({
    runResults: [{ exitCode: 7, stderr: "provider fell over" }]
  });
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ cwd, runner, modelRegistry: testOpenCodeModelRegistry })]),
    defaultMaxAttempts: 2
  });
  const records: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({
    recordAgent: async (record: RuntimeAgentRecord) => records.push(structuredClone(record))
  } as unknown as RunRecordWriter);

  try {
    const result = await runtime.agent("recover on the second dispatch", { engine: "opencode", model: "glm-5.2" });
    assert.equal(result, "final answer");
    assert.equal(runner.runs.length, 2);
    assert.equal(runner.runs[1]?.prompt, runner.runs[0]?.prompt);
    const settledRecord = records.at(-1);
    assert.equal(settledRecord?.attempts.length, 2);
    assert.equal(settledRecord?.attempts[0]?.failure?.kind, "opencode-run-error");
    assert.deepEqual(settledRecord?.attempts[0]?.workerExit, { exitCode: 7, signal: null });
    assert.equal(settledRecord?.attempts[1]?.status, "complete");
  } finally {
    await runtime.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a declared opencode worker environment reaches the run child, above inheritance", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-worker-env-"));
  const bin = path.join(directory, "opencode");
  const envPath = path.join(directory, "observed-env.json");
  await writeFile(
    bin,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(envPath)}, JSON.stringify({
  key: process.env.OPENCODE_API_KEY ?? null,
  inherited: process.env.ENSEMBLE_TEST_INHERITED ?? null,
  argv: process.argv.slice(2)
}));
process.stdout.write(JSON.stringify({ type: "session.created", sessionID: "ses_env" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "text", part: { type: "text", text: "ok" } }) + "\\n");
`
  );
  await chmod(bin, 0o755);

  // Save-and-restore, not delete: a pre-existing value on the invoking
  // machine must survive this test for later tests in the process.
  const savedKey = process.env.OPENCODE_API_KEY;
  const savedInherited = process.env.ENSEMBLE_TEST_INHERITED;
  process.env.OPENCODE_API_KEY = "inherited-key";
  process.env.ENSEMBLE_TEST_INHERITED = "still-here";
  try {
    const runner = new OpenCodeCliRunner(bin, { workerEnv: { OPENCODE_API_KEY: "declared-key" } });
    const result = await runner.run({ prompt: "hello", cwd: directory, providerModel: "test/model" });
    assert.equal(result.exitCode, 0);
  } finally {
    restoreEnv("OPENCODE_API_KEY", savedKey);
    restoreEnv("ENSEMBLE_TEST_INHERITED", savedInherited);
    // The observation file is written before the child exits, so no wait race.
  }
  const observed = JSON.parse(await readFile(envPath, "utf8")) as { key: string | null; inherited: string | null; argv: string[] };
  assert.equal(observed.key, "declared-key");
  assert.equal(observed.inherited, "still-here");
  assert.ok(observed.argv.includes("--auto"), "native permissions must be approved for autonomous commands");
  await rm(directory, { recursive: true, force: true });
});

test("opencode invocation and adapter close terminate their real child processes", async () => {
  for (const closeThrough of ["invocation", "adapter"] as const) {
    const directory = await mkdtemp(path.join(tmpdir(), `ensemble-opencode-close-${closeThrough}-`));
    const bin = path.join(directory, "opencode");
    const ready = path.join(directory, "ready");
    // Signals readiness by file so the test never sleeps on a wall clock, and
    // ignores SIGTERM so the SIGKILL escalation path is what ends it.
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(ready)}, "ready");
setInterval(() => {}, 1000);
`
    );
    await chmod(bin, 0o755);
    const adapter = new OpenCodeEngineAdapter({
      modelRegistry: testOpenCodeModelRegistry,
      cwd: directory,
      runner: new OpenCodeCliRunner(bin, { killGraceMs: 10, release: OPENCODE_2 })
    });
    const invocation = adapter.createInvocation("hang forever", { model: "glm-5.2" });
    const attempt = invocation.runAttempt({ attempt: 1 });
    await waitForFile(ready);

    if (closeThrough === "invocation") {
      await invocation.close?.();
    } else {
      await adapter.close();
    }

    // The child is SIGKILLed (close awaited its settlement), and the
    // attempt rejects as a shutdown rather than an opencode run failure.
    await assert.rejects(attempt, EngineShutdownError);
  }
});

async function waitForFile(filename: string): Promise<void> {
  for (;;) {
    try {
      await access(filename);
      return;
    } catch {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

test("opencode requires a registered model before spawning", () => {
  const runner = new FakeOpenCodeRunner();
  const adapter = new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry });

  assert.throws(
    () => adapter.createInvocation("missing", { timeoutMs: 1_000 }),
    (error: unknown) => {
      assert.ok(error instanceof OpenCodeModelRequiredError);
      assert.match(error.message, /expected one of "glm-5\.2", "local-model"; supply model entries through openCodeModels or the adapter's modelRegistry$/);
      return true;
    }
  );
  assert.throws(
    () => adapter.createInvocation("unknown", { timeoutMs: 1_000, model: "glm-later" }),
    OpenCodeModelNotRegisteredError
  );
  assert.equal(runner.runs.length, 0);
});

test("opencode option refusals leave no progress or archive worker", async () => {
  const runner = new FakeOpenCodeRunner();
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry })]),
    defaultMaxAttempts: 1
  });
  const records: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({
    recordAgent: async (record: RuntimeAgentRecord) => records.push(structuredClone(record))
  } as unknown as RunRecordWriter);
  try {
    for (const [options, ErrorClass] of [
      [{}, OpenCodeModelRequiredError],
      [{ model: "glm-later" }, OpenCodeModelNotRegisteredError]
    ] as const) {
      await assert.rejects(runtime.agent("never spawn", { engine: "opencode", ...options }), ErrorClass);
      assert.equal(records.length, 0);
      assert.equal(runtime.progress.snapshot().agents.length, 0);
      assert.deepEqual(runtime.progress.snapshot().totals, { active: 0, queued: 0, done: 0, failed: 0, cutShort: 0, unsettled: 0 });
    }
    assert.equal(runner.runs.length, 0);
  } finally {
    await runtime.close();
  }
});

test("a created runtime dispatches opencode against the models it was given", async () => {
  const declared = await EnsembleRuntime.create({ cwd: tmpdir(), openCodeModels: testOpenCodeModels });
  const undeclared = await EnsembleRuntime.create({ cwd: tmpdir() });
  try {
    assert.deepEqual(declared.openCodeModelRegistry?.names(), ["glm-5.2", "local-model"]);
    assert.deepEqual(undeclared.openCodeModelRegistry?.names(), []);
  } finally {
    await declared.close();
    await undeclared.close();
  }
});

test("an opencode adapter with no declared models names where to declare them", () => {
  // A bare library adapter has no machine configuration source.
  const runner = new FakeOpenCodeRunner();
  const adapter = new OpenCodeEngineAdapter({ runner });

  for (const [options, ErrorClass] of [
    [{}, OpenCodeModelRequiredError],
    [{ model: "glm-5.2" }, OpenCodeModelNotRegisteredError]
  ] as const) {
    assert.throws(
      () => adapter.createInvocation("unconfigured", options),
      (error: unknown) => {
        assert.ok(error instanceof ErrorClass);
        assert.match(error.message, /no opencode models are declared; supply model entries through openCodeModels or the adapter's modelRegistry/);
        return true;
      }
    );
  }
  assert.equal(runner.runs.length, 0);
});

test("empty opencode registries name the config resolved for custom, unset and empty XDG homes", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-model-source-"));
  try {
    for (const xdgHome of [path.join(directory, "custom config"), undefined, ""]) {
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
      if (xdgHome === undefined) {
        delete env.XDG_CONFIG_HOME;
      } else {
        env.XDG_CONFIG_HOME = xdgHome;
      }
      const expectedFile = path.join(xdgHome || path.join(directory, ".config"), "ensemble", "config.json");
      await execFileAsync(process.execPath, ["--input-type=module", "--eval", `
        import assert from "node:assert/strict";
        import { resolveAmbientSettings } from ${JSON.stringify(new URL("../../src/ambient-settings.js", import.meta.url).href)};
        import { createOpenCodeModelRegistry } from ${JSON.stringify(new URL("../../src/opencode-model-registry.js", import.meta.url).href)};
        import { validateEngineDefaults } from ${JSON.stringify(new URL("../../src/engine-option-validation.js", import.meta.url).href)};
        import { OpenCodeEngineAdapter } from ${JSON.stringify(new URL("../../src/engines.js", import.meta.url).href)};
        const settings = resolveAmbientSettings({ env: process.env, cwd: process.cwd() });
        assert.equal(settings.configFile, process.argv[1]);
        const registry = createOpenCodeModelRegistry(settings.openCodeModels, { kind: "machine-config", file: settings.configFile });
        const adapter = new OpenCodeEngineAdapter({ modelRegistry: registry });
        for (const refuse of [
          () => validateEngineDefaults("opencode", { model: "undeclared" }, registry),
          () => adapter.createInvocation("hello", { model: "undeclared" }),
          () => adapter.createInvocation("hello", {})
        ]) {
          assert.throws(refuse, (error) => {
            assert.ok(error.message.includes("opencode_models in the machine configuration (" + process.argv[1] + ")"), error.message);
            assert.ok(!error.message.includes("$XDG_CONFIG_HOME"));
            return true;
          });
        }
        await adapter.close();
      `, expectedFile], { env });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("non-empty opencode registries name the rejected model, choices and declaration source", () => {
  for (const source of [
    { kind: "machine-config", file: "/machine/config with spaces/ensemble/config.json" },
    { kind: "caller" }
  ] as const) {
    const registry = createOpenCodeModelRegistry(testOpenCodeModels, source);
    const runner = new FakeOpenCodeRunner();
    const adapter = new OpenCodeEngineAdapter({ runner, modelRegistry: registry });
    for (const refuse of [
      () => validateEngineDefaults("opencode", { model: "unregistered-first-model" }, registry),
      () => adapter.createInvocation("hello", { model: "unregistered-first-model" })
    ]) {
      assert.throws(refuse, (error: unknown) => {
        assert.ok(error instanceof OpenCodeModelNotRegisteredError);
        assert.match(error.message, /"unregistered-first-model" is not registered/);
        for (const name of registry.names()) assert.ok(error.message.includes(JSON.stringify(name)));
        if (source.kind === "machine-config") {
          assert.ok(error.message.includes(`opencode_models in the machine configuration (${source.file})`));
        } else {
          assert.match(error.message, /openCodeModels or the adapter's modelRegistry/);
          assert.ok(!error.message.includes("machine configuration"));
        }
        return true;
      });
    }
    assert.equal(runner.runs.length, 0);
  }
});

test("opencode rejects an effort outside the registry entry's declared variants before spawning", () => {
  const runner = new FakeOpenCodeRunner();
  const adapter = new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry });

  // The test catalogue's entries declare no served variants, so any
  // effort request is out of domain and must be rejected, not forwarded
  // silently to a provider that would run the worker at exit 0.
  assert.throws(
    () => adapter.createInvocation("variant", { model: "glm-5.2", effort: "definitely-invalid" }),
    (error: unknown) => {
      assert.ok(error instanceof InvalidAgentOptionValueError);
      assert.match(error.message, /declares no served variants/);
      return true;
    }
  );
  assert.equal(runner.runs.length, 0);

  // An entry that does declare variants accepts exactly those.
  const registry = {
    get: (model: string) =>
      model === "variant-model"
        ? {
            key: "variant-model",
            providerModel: "prov/variant-model",
            displayName: "Variant Model",
            provider: "prov",
            family: "variant",
            capabilities: { vision: false },
            billing: { mode: "pay-as-you-go" as const },
            variants: ["fast", "thorough"]
          }
        : undefined,
    names: () => ["variant-model"],
    source: { kind: "caller" } as const
  };
  const variantAdapter = new OpenCodeEngineAdapter({ runner, modelRegistry: registry });
  assert.doesNotThrow(() => variantAdapter.createInvocation("ok", { model: "variant-model", effort: "thorough" }));
  assert.throws(
    () => variantAdapter.createInvocation("bad", { model: "variant-model", effort: "leisurely" }),
    (error: unknown) => {
      assert.ok(error instanceof InvalidAgentOptionValueError);
      assert.match(error.message, /fast \| thorough/);
      return true;
    }
  );
  assert.equal(runner.runs.length, 0);
});

test("a statically declared opencode effort is no reason to stop a run before its body, and an unregistered model is", () => {
  assert.doesNotThrow(() => validateEngineDefaults("opencode", { model: "glm-5.2", effort: "not-a-variant" }, testOpenCodeModelRegistry));
  assert.doesNotThrow(() => validateEngineDefaults("opencode", { effort: "unjudgeable-without-a-model" }, testOpenCodeModelRegistry));
  assert.throws(() => validateEngineDefaults("opencode", { model: "glm-later" }, testOpenCodeModelRegistry), OpenCodeModelNotRegisteredError);
});

test("opencode dispatches the effective strip and lean requests and records both", async () => {
  const runner = new FakeOpenCodeRunner();
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry })]),
    defaultMaxAttempts: 1,
    strip: ["skills"]
  });
  try {
    assert.equal(await runtime.agent("restricted", {
      engine: "opencode", model: "glm-5.2", strip: ["agents"], lean: true
    }), "final answer");
    assert.deepEqual(runner.runs[0]?.strip, ["skills", "agents"]);
    assert.equal(runner.runs[0]?.lean, true);
    const record = runtime.lastAgentRecord();
    assert.equal(record?.strip?.enforcement.skills?.route, "config");
    assert.equal(record?.strip?.enforcement.agents?.route, "config");
    assert.equal(record?.lean?.route, "config");
  } finally {
    await runtime.close();
  }
});

test("opencode launches with verified strip or lean settings, and as usual where a strip does not verify", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-dispatch-config-"));
  const bin = path.join(dir, "opencode");
  const observation = path.join(dir, "worker.json");
  const rejectStrip = path.join(dir, "reject-strip");
  const provider = { openrouter: { options: { baseURL: "https://example.invalid" } } };
  const original = { provider, instructions: ["operator.md"], permission: { "*": "allow" } };
  const dataHome = path.join(dir, "auth");
  const runner = new OpenCodeCliRunner(bin, {
    release: OPENCODE_1,
    workerEnv: {
      OPENCODE_CONFIG: path.join(dir, "operator.json"),
      OPENCODE_CONFIG_CONTENT: "{}",
      OPENCODE_PERMISSION: '{"*":"allow"}',
      OPENCODE_TEST_HOME: "",
      XDG_DATA_HOME: dataHome
    }
  });
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ cwd: dir, runner, modelRegistry: testOpenCodeModelRegistry })]),
    defaultMaxAttempts: 1
  });
  try {
    await writeFile(bin, `#!/usr/bin/env node
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      import { createServer } from "node:http";
      const env = process.env;
      const original = ${JSON.stringify(original)};
      const content = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
      const profile = () => Object.assign({}, ...["opencode.json", "opencode.jsonc"]
        .map((name) => JSON.parse(readFileSync(env.OPENCODE_CONFIG_DIR + "/" + name, "utf8"))));
      switch (process.argv[2]) {
        case "debug":
          console.log(JSON.stringify(env.OPENCODE_TEST_HOME ? profile() :
            existsSync(${JSON.stringify(rejectStrip)}) ? original : { ...original, ...content }));
          break;
        case "serve": {
          const server = createServer((_request, response) => response.end(JSON.stringify({ ...original, ...content })));
          server.listen(0, "127.0.0.1", () => console.log("opencode server listening on http://127.0.0.1:" + server.address().port));
          break;
        }
        case "models":
          console.log("openrouter/z-ai/glm-5.2");
          break;
        case "run":
          writeFileSync(${JSON.stringify(observation)}, JSON.stringify({
            content,
            permission: env.OPENCODE_PERMISSION === undefined ? null : JSON.parse(env.OPENCODE_PERMISSION),
            profile: env.OPENCODE_TEST_HOME ? profile() : null,
            config: env.OPENCODE_CONFIG,
            configDir: env.OPENCODE_CONFIG_DIR,
            configHome: env.XDG_CONFIG_HOME,
            dataHome: env.XDG_DATA_HOME,
            pure: env.OPENCODE_PURE,
            disableProjectConfig: env.OPENCODE_DISABLE_PROJECT_CONFIG
          }));
          console.log(JSON.stringify({ type: "text", part: { type: "text", text: "configured answer" } }));
          break;
        default:
          process.exitCode = 1;
      }
    `, { mode: 0o700 });
    const options: AgentOptions = { engine: "opencode", model: "glm-5.2", strip: ["skills", "agents"] };

    assert.equal(await runtime.agent("stripped worker", options), "configured answer");
    const stripped = JSON.parse(await readFile(observation, "utf8"));
    assert.deepEqual(stripped.permission, { "*": "allow", skill: "deny", task: "deny" });
    assert.deepEqual(stripped.content.permission, stripped.permission);
    assert.equal(stripped.profile, null);

    assert.equal(await runtime.agent("lean and stripped worker", { ...options, lean: true }), "configured answer");
    const lean = JSON.parse(await readFile(observation, "utf8"));
    assert.equal(lean.permission, null);
    assert.deepEqual(lean.content, {});
    assert.deepEqual(lean.profile.permission, stripped.permission);
    assert.deepEqual(lean.profile.provider, provider);
    assert.equal(lean.profile.instructions, undefined);
    assert.equal(lean.configDir, path.dirname(lean.config));
    assert.equal(lean.configHome, lean.configDir);
    assert.equal(lean.dataHome, dataHome);
    assert.equal(lean.pure, "1");
    assert.equal(lean.disableProjectConfig, "1");
    await assert.rejects(access(lean.configDir), { code: "ENOENT" });

    await rm(observation);
    await writeFile(rejectStrip, "");
    assert.equal(await runtime.agent("unstripped worker", options), "configured answer");
    const usual = JSON.parse(await readFile(observation, "utf8"));
    assert.deepEqual([usual.content, usual.permission], [{}, { "*": "allow" }], "the operator's own settings stand");
    const record = runtime.lastAgentRecord();
    assert.deepEqual(record?.unhonouredOptions?.flatMap(({ requested }) => requested), ["skills", "agents"]);
    assert.deepEqual(record?.strip, { requested: ["skills", "agents"], enforcement: {} });
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("opencode accepts literal and named fallback targets with registered models", async () => {
  const claude = new ChainEngine("claude", [claudeRefusal(429, null), claudeRefusal(429, null)]);
  const runner = new FakeOpenCodeRunner();
  const modelRegistry = createOpenCodeModelRegistry(testOpenCodeModels.map((model) => ({ ...model, variants: ["fixture-variant"] })));
  const opencode = new OpenCodeEngineAdapter({ runner, modelRegistry });
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([claude, opencode]),
    defaultMaxAttempts: 1,
    namedTargets: { source: "fixture", bindings: { backup: { engine: "opencode" } } }
  });
  try {
    await assert.rejects(runtime.agent("unregistered", {
      engine: "claude", fallback: [{ engine: "opencode", model: "unregistered" }]
    }), OpenCodeModelNotRegisteredError);
    assert.equal(claude.dispatches.length, 0);

    assert.equal(await runtime.agent("literal", {
      engine: "claude", fallback: [{ engine: "opencode", model: "glm-5.2", effort: "fixture-variant" }]
    }), "final answer");
    assert.equal(runtime.lastAgentRecord()?.attempts[1]?.target.engine, "opencode");

    const completed = await runWorkflowScript({
      filename: "named-opencode-fallback.js",
      runtime,
      log: () => undefined,
      source: `
        export const meta = { name: "named-opencode-fallback" };
        export const defaults = {
          claude: { fallback: [{ target: "backup", effort: "fixture-variant" }] },
          opencode: { model: "glm-5.2" }
        };
        return await agent("named", { engine: "claude" });
      `
    });
    assert.equal(completed.result, "final answer");
    assert.equal(runtime.lastAgentRecord()?.attempts[1]?.namedTarget, "backup");
    assert.deepEqual(runner.runs.map((run) => run.variant), ["fixture-variant", "fixture-variant"]);
  } finally {
    await runtime.close();
  }
});

test("a defaults fallback is checked against the model it dispatches after remapping", async () => {
  const claude = new ChainEngine("claude", [claudeRefusal(429, null), claudeRefusal(429, null)]);
  const runner = new FakeOpenCodeRunner();
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([claude, new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry })]),
    dispatchRemap: new DispatchRemap(["opencode:unregistered=opencode:glm-5.2", "codex:legacy=opencode:glm-5.2"]),
    defaultMaxAttempts: 1
  });
  try {
    for (const target of [{ engine: "opencode", model: "unregistered" }, { engine: "codex", model: "legacy" }]) {
      const completed = await runWorkflowScript({
        filename: "remapped-opencode-chain.js",
        runtime,
        log: () => undefined,
        source: `
          export const meta = { name: "remapped-opencode-chain" };
          export const defaults = { claude: { fallback: [${JSON.stringify(target)}] } };
          lookupDispatch({ engine: "claude" });
          return await agent("work", { engine: "claude" });
        `
      });
      assert.equal(completed.result, "final answer");
      assert.deepEqual(runtime.lastAgentRecord()?.attempts[1]?.target, { engine: "opencode", model: "glm-5.2" });
    }
    assert.equal(runner.runs.length, 2);
  } finally {
    await runtime.close();
  }
});

const unavailableOpenCodeRuns: Array<{ rule: string; run: Partial<OpenCodeRunResult> }> = [
  {
    rule: "opencode.usage-limit",
    run: {
      exitCode: 1,
      stdout: JSON.stringify({
        type: "error", sessionID: "ses_refused",
        error: { code: "insufficient_quota", type: "provider.unknown", message: "Invalid API key" }
      })
    }
  },
  {
    rule: "opencode.rate-limit",
    run: {
      exitCode: 1,
      stdout: JSON.stringify({
        type: "error", sessionID: "ses_refused",
        error: { name: "APIError", data: { statusCode: 429, message: "fixture refusing requests" } }
      })
    }
  },
  {
    rule: "opencode.authentication-failure",
    run: {
      exitCode: 1,
      stdout: JSON.stringify({
        type: "error", sessionID: "ses_refused",
        error: { name: "APIError", data: { message: "Denied", responseBody: '{"error":{"code":401}}' } }
      })
    }
  },
  {
    rule: "opencode.usage-limit",
    run: {
      exitCode: 1,
      stdout: JSON.stringify({
        type: "error", sessionID: "ses_limit",
        error: { data: { type: "provider.quota", statusCode: 403, message: "Denied" } }
      })
    }
  },
  {
    rule: "opencode.usage-limit",
    run: {
      exitCode: 1,
      stdout: JSON.stringify({
        type: "error", sessionID: "ses_limit",
        error: { message: "Denied", responseBody: { errors: ["Individual quota reached"] } }
      })
    }
  },
  { rule: "opencode.worker-lost", run: { exitCode: null, signal: "SIGKILL", stdout: "" } }
];

for (const type of [
  "provider.quota", "provider.chatgpt-limit", "provider.chatgpt-workspace-limit", "provider.go-limit",
  "provider.go-active", "provider.free-limit", "provider.budget-limit", "provider.model-budget-limit", "provider.rate-limit"
]) {
  const error = { type, status: 403, message: "Denied" };
  unavailableOpenCodeRuns.push({
    rule: type === "provider.rate-limit" ? "opencode.rate-limit" : "opencode.usage-limit",
    run: { exitCode: 1, stdout: JSON.stringify({ type: "error", sessionID: "ses_limit", error }) }
  });
}

for (const [index, { rule, run }] of unavailableOpenCodeRuns.entries()) {
  test(`an opencode failure classed as ${rule} advances a same-engine fallback (case ${index + 1})`, async () => {
    const runner = new FakeOpenCodeRunner({
      runResults: [run],
      exportText: null,
      runResult: {
        stdout: JSON.stringify({ type: "text", part: { type: "text", text: "backup answered" } })
      }
    });
    const runtime = new EnsembleRuntime({
      engines: new EngineRegistry([new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry })]),
      defaultMaxAttempts: 1
    });
    try {
      assert.equal(await runtime.agent("fallback", {
        engine: "opencode", model: "glm-5.2", fallback: [{ engine: "opencode", model: "glm-5.2" }]
      }), "backup answered");
      assert.equal(runner.runs.length, 2);
      assert.deepEqual(runtime.lastAgentRecord()?.attempts[0]?.classification, {
        class: "availability", rule
      });
    } finally {
      await runtime.close();
    }
  });
}

test("a bare 403 stays on the same provider and a lean worker still gives recovery advice", async () => {
  for (const lean of [true, false]) {
    const runner = new FakeOpenCodeRunner({
      runResults: [{
        exitCode: 1,
        stdout: JSON.stringify({ type: "error", sessionID: "ses_refused", error: { name: "APIError", data: { statusCode: 403, message: "blocked" } } })
      }],
      exportText: null,
      runResult: { stdout: JSON.stringify({ type: "text", part: { type: "text", text: "backup answered" } }) }
    });
    const runtime = new EnsembleRuntime({
      engines: new EngineRegistry([new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry })]),
      defaultMaxAttempts: 1
    });
    try {
      assert.equal(await runtime.agent("fallback", {
        engine: "opencode", model: "glm-5.2", lean, fallback: [{ engine: "opencode", model: "glm-5.2" }]
      }), null);
      const refused = runtime.lastAgentRecord()?.attempts[0];
      assert.equal(refused?.failure?.kind, "opencode-run-error");
      assert.equal(/drop `lean` from the call/i.test(refused?.failure?.message ?? ""), lean);
    } finally {
      await runtime.close();
    }
  }
});

test("opencode keeps named provider failures across the run boundary even when the message only says Denied", async () => {
  const google = { code: 400, status: "INVALID_ARGUMENT", details: [
    { reason: "API_KEY_INVALID", metadata: { key: "private-example" } }
  ] };
  const api = (body: unknown, statusCode: number) => ({
    name: "APIError", data: { message: "Denied", statusCode, responseBody: JSON.stringify(body) }
  });
  for (const [error, auth] of [
    [{ name: "ProviderAuthError", data: { message: "Denied" } }, true],
    [{ name: "ProviderAuthError", message: "Denied" }, true],
    [{ name: "ProviderAuthError" }, true],
    [{ name: "APIError", data: { message: "Denied", code: "invalid_api_key" } }, true],
    [api({ error: google }, 400), true],
    [api({ error: { code: 400, status: "INVALID_ARGUMENT", message: "API key not valid. Please pass a valid API key." } }, 400), true],
    [api({ errors: ["Invalid API key"] }, 400), true],
    [{ data: { responseBody: { errors: ["Invalid API key"] } } }, true],
    [api({ code: "invalid_api_key", error: { message: "Denied" } }, 400), true],
    [{ message: "Denied", status: 403, responseBody: { message: "Incorrect API key provided: private-example" } }, true],
    [api({ errors: ["Invalid API key"] }, 404), false],
    [api({ error: { code: "context_length_exceeded", message: "Invalid API key" } }, 400), false],
    [api({ input: { message: "Invalid API key" } }, 400), false],
    [api({ error: "invalid_client", error_description: "Denied" }, 400), true],
    [api({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 400), true],
    [api({ errors: [{ message: "Denied" }, { code: "invalid_grant" }] }, 400), true],
    [api({ errors: [{ code: "context_length_exceeded" }] }, 500), false],
    [{ type: "provider.internal", message: '{"error":{"code":"invalid_api_key"}}' }, true],
    [{ type: "provider.transport", message: '{"error":{"code":"context_length_exceeded"}}' }, false],
    [{ message: "Denied", ...google }, true],
    [api({ error: { type: "Bad Request" } }, 500), false],
    [api({ error: { code: "Error: Bad Request" } }, 500), false],
    [api([{ error: { status: "INVALID ARGUMENT" } }], 500), false],
    [{ message: "Denied", status: 500, type: "Bad Request" }, false]
  ] as const) {
    const runner = new FakeOpenCodeRunner({
      runResults: [{ exitCode: 1, stdout: JSON.stringify({ type: "error", sessionID: "ses_refused", error }) }],
      exportText: null,
      runResult: { stdout: JSON.stringify({ type: "text", part: { type: "text", text: "backup answered" } }) }
    });
    const runtime = new EnsembleRuntime({
      engines: new EngineRegistry([new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry })]),
      defaultMaxAttempts: 1
    });
    try {
      const answer = await runtime.agent("work", {
        engine: "opencode", model: "glm-5.2", fallback: [{ engine: "opencode", model: "glm-5.2" }]
      });
      assert.equal(answer, auth ? "backup answered" : null, JSON.stringify(error));
      const attempt = runtime.lastAgentRecord()?.attempts[0];
      assert.equal(attempt?.classification?.rule, auth ? "opencode.authentication-failure" : "opencode.run-error");
      if (auth) assert.match(attempt?.failure?.message ?? "", /opencode auth login/);
      assert.doesNotMatch(JSON.stringify([attempt?.diagnostics, attempt?.failure]), /private-example|Please pass a valid API key/);
    } finally {
      await runtime.close();
    }
  }
});

test("a refusal the provider names only in its response's error code is an authentication failure, whoever wrote the response", async () => {
  const denied = "Request denied";
  const openAi = { error: { message: denied, type: "invalid_request_error", code: "invalid_api_key" } };
  const refused: Array<[unknown, string[]]> = [
    [openAi, ["invalid_api_key", "invalid_request_error"]],
    [[openAi], ["invalid_api_key", "invalid_request_error"]],
    [{ type: "error", error: { type: "authentication_error", message: denied } }, ["authentication_error"]],
    [{ error: { code: 403, status: "UNAUTHENTICATED", message: denied } }, ["UNAUTHENTICATED"]],
    [{ error: "invalid_token", error_description: denied }, ["invalid_token"]],
    [{ code: "invalid_token", message: denied }, ["invalid_token"]]
  ];
  const others: Array<[unknown, string[] | undefined]> = [
    [{ error: { code: "model_not_found", message: denied } }, ["model_not_found"]],
    [{ error: { code: 403, message: `the prompt said "invalid_api_key"` } }, undefined],
    [{ error: `no invalid_api_key here` }, undefined],
    [null, undefined], ["invalid_api_key", undefined]
  ];
  for (const [responses, kind] of [[refused, "authentication-failure"], [others, "opencode-run-error"]] as const) {
    for (const [body, codes] of responses) {
      const runner = new FakeOpenCodeRunner({
        runResults: [{
          exitCode: 1,
          stdout: JSON.stringify({
            type: "error", sessionID: "ses_refused",
            error: { name: "APIError", data: { statusCode: 403, message: denied, responseBody: JSON.stringify(body) } }
          })
        }],
        exportText: null
      });
      const runtime = new EnsembleRuntime({
        engines: new EngineRegistry([new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry })]),
        defaultMaxAttempts: 1,
        workerEnvironment: { opencode: { GATEWAY: { file: "/keys/gateway" } } }
      });
      try {
        await runtime.agent("work", { engine: "opencode", model: "glm-5.2" });
        const attempt = runtime.lastAgentRecord()?.attempts[0];
        assert.equal(attempt?.failure?.kind, kind, JSON.stringify(body));
        assert.equal(attempt?.failure?.message.includes("worker_environment.opencode.GATEWAY (read from /keys/gateway)"), kind === "authentication-failure");
        assert.deepEqual((attempt?.diagnostics?.opencode as Record<string, unknown>).provider_codes, codes);
      } finally {
        await runtime.close();
      }
    }
  }
});

test("opencode run parses final text, usage, transcript, and effort variant", async () => {
  const runner = new FakeOpenCodeRunner();
  const events: string[] = [];
  // The variant must be one the registry entry declares (the registry owns
  // the domain); the curated entries declare none, so this test injects an
  // entry that does.
  const registry = {
    get: (model: string) =>
      model === "glm-5.2"
        ? {
            key: "glm-5.2",
            providerModel: "openrouter/z-ai/glm-5.2",
            displayName: "GLM 5.2",
            provider: "openrouter",
            family: "glm",
            capabilities: { vision: false },
            billing: { mode: "pay-as-you-go" as const },
            variants: ["minimal"]
          }
        : undefined,
    names: () => ["glm-5.2"],
    source: { kind: "caller" } as const
  };
  const adapter = new OpenCodeEngineAdapter({
    runner,
    modelRegistry: registry,
    onEvent: (event) => events.push(event.method)
  });
  const invocation = adapter.createInvocation("answer shortly", {
    timeoutMs: 1_000,
    model: "glm-5.2",
    effort: "minimal"
  });

  const result = await invocation.runAttempt({ attempt: 1 });

  assert.equal(result.text, "final answer");
  assert.equal(result.resolvedModel, "openrouter/z-ai/glm-5.2");
  assert.equal(result.durationMs, 12);
  assert.equal(runner.runs[0]?.providerModel, "openrouter/z-ai/glm-5.2");
  assert.equal(runner.runs[0]?.variant, "minimal");
  assert.equal(runner.exports[0], "ses_test");
  assert.equal(result.tokenUsageEvents[0]?.last.totalTokens, 6);
  assert.deepEqual(events, ["thread/tokenUsage/updated"]);
  assert.equal(result.transcripts?.[0]?.filename, "transcript.opencode.jsonl");
  assert.match(transcriptText(result.transcripts?.[0]), /session\/export/);
});

test("opencode publishes streamed usage and preserves the live transcript at settlement", async () => {
  let releaseRunner: () => void;
  const runnerHeld = new Promise<void>((resolve) => {
    releaseRunner = resolve;
  });
  let liveChunksDelivered: () => void;
  const liveChunksDeliveredPromise = new Promise<void>((resolve) => {
    liveChunksDelivered = resolve;
  });
  const stream = [
    JSON.stringify({ type: "session.created", sessionID: "ses_live_usage" }),
    JSON.stringify({
      type: "step_finish",
      sessionID: "ses_live_usage",
      part: {
        type: "step-finish",
        tokens: { input: 5, output: 3, reasoning: 2, cache: { read: 0, write: 0 } }
      }
    })
  ].join("\n");
  const cwd = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-live-"));
  const finalEvent = JSON.stringify({ type: "text", part: { type: "text", text: "stream ending" } });
  const runner = new FakeOpenCodeRunner({
    runResult: { stdout: `${stream}\n${finalEvent}` },
    onDataChunks: [stream.slice(0, 13), `${stream.slice(13)}\n${finalEvent}`],
    beforeResolve: async () => {
      liveChunksDelivered();
      await runnerHeld;
    }
  });
  let runtime: EnsembleRuntime | null = null;
  const adapter = new OpenCodeEngineAdapter({
    modelRegistry: testOpenCodeModelRegistry,
    runner,
    onEvent: (event) => runtime?.handleEngineEvent("opencode", event)
  });
  runtime = new EnsembleRuntime({
    engines: new EngineRegistry([adapter]),
    defaultMaxAttempts: 1
  });
  const writer = await RunRecordWriter.start({
    storeDir: cwd,
    cwd,
    runUuid: "opencode-live",
    workflowPath: path.join(cwd, "workflow.js"),
    workflowSource: "export const meta = { name: 'opencode-live' };",
    args: [],
    cliFlags: { jsonArgs: false }
  });
  runtime.setRunRecorder(writer);
  const agentJsonPath = path.join(writer.archiveDir, "agents/000001/agent.json");
  const relativePath = "agents/000001/attempt-001-1-transcript.opencode.jsonl";
  const transcriptPath = path.join(writer.archiveDir, relativePath);
  let settled = false;
  const result = runtime.agent("report live usage", { engine: "opencode", model: "glm-5.2" }).then((value) => {
    settled = true;
    return value;
  });

  try {
    await liveChunksDeliveredPromise;
    assert.equal(await waitUntil(() => runtime!.progress.snapshot().agents[0]?.transcript === relativePath, 5_000), true);
    const snapshot = runtime.progress.snapshot();
    const inProgress = JSON.parse(await readFile(agentJsonPath, "utf8"));
    assert.equal(inProgress.current_attempt.transcript, relativePath);
    assert.equal(inProgress.current_attempt.attempt, 1);
    assert.equal(inProgress.current_attempt.resolved_model, runner.runs[0]?.providerModel);
    assert.equal(await waitUntil(async () => (await readFile(transcriptPath, "utf8")) === `${stream}\n`, 5_000), true);
    assert.equal(snapshot.agents[0]?.state, "running");
    assert.equal(snapshot.agents[0]?.attempt, 1);
    assert.equal(snapshot.agents[0]?.spent, 10);
    assert.ok(snapshot.agents[0]?.lastEvidenceAtMs);
    assert.equal(settled, false);
    assert.equal(snapshot.state, "running");
    assert.equal(snapshot.engines.opencode?.active, 1);
    assert.equal(snapshot.engines.opencode?.done, 0);
    assert.equal(snapshot.engines.opencode?.spent, 10);

    releaseRunner!();
    assert.equal(await result, "final answer");
    const settledRecord = JSON.parse(await readFile(agentJsonPath, "utf8"));
    assert.equal(settledRecord.current_attempt, undefined);
    assert.equal(settledRecord.transcripts[0]?.path, relativePath);
    const lines = (await readFile(transcriptPath, "utf8")).trimEnd().split("\n");
    assert.equal(lines.length, 4);
    assert.equal(lines[2], finalEvent);
    assert.equal(JSON.parse(lines[3]!).type, "session/export");
  } finally {
    releaseRunner!();
    await result.catch(() => undefined);
    await runtime.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a per-call cwd reaches opencode run and overrides the adapter cwd", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-per-call-cwd-"));
  const runner = new FakeOpenCodeRunner();
  const adapter = new OpenCodeEngineAdapter({ cwd: "/adapter/cwd", runner, modelRegistry: testOpenCodeModelRegistry });
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([adapter]),
    defaultMaxAttempts: 1
  });

  try {
    await runtime.agent("read", {
      engine: "opencode",
      model: "glm-5.2",
      cwd: directory
    });
    assert.equal(runner.runs[0]?.cwd, directory);
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("opencode export fallback recovers the complete final stopped step into the result and run record", async () => {
  let runtime: EnsembleRuntime | null = null;
  const cwd = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-fallback-cwd-"));
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-fallback-store-"));
  const stream = await readFile("test/fixtures/opencode/boundary-17-final-step.jsonl", "utf8");
  const runner = new FakeOpenCodeRunner({
    runResult: { stdout: stream },
    exportResult: {
      status: "command-failed",
      exitCode: 17,
      signal: null,
      stderr: "session export unavailable"
    }
  });
  const adapter = new OpenCodeEngineAdapter({
    modelRegistry: testOpenCodeModelRegistry,
    cwd,
    runner,
    onEvent: (event) => runtime?.handleEngineEvent("opencode", event)
  });
  runtime = new EnsembleRuntime({
    engines: new EngineRegistry([adapter]),
    budgetCeilings: { opencode: 41_828 },
    defaultMaxAttempts: 1
  });
  const writer = await RunRecordWriter.start({
    storeDir: store,
    cwd,
    runUuid: "run-opencode-fallback",
    workflowPath: path.join(cwd, "workflow.js"),
    workflowSource: "export const meta = { name: 'opencode-fallback' };\n",
    args: [],
    cliFlags: { jsonArgs: false }
  });
  runtime.setRunRecorder(writer);

  const result = await runtime.agent("return the report", {
    engine: "opencode",
    model: "glm-5.2"
  });

  assert.ok(result !== null, "the fallback route must answer");
  assert.equal(result.length, 2_640);
  assert.match(result, /^Here is the report:/);
  assert.match(result, /neither the cached digests nor the signed headers serve this role\./);
  assert.match(result, /Evidence: `src\/inventory\/keys\.py:40-44`$/);
  assert.equal(runtime.budget.spent("opencode"), 41_828);
  assert.equal(runtime.progress.snapshot().engines.opencode?.spent, 41_828);
  await assert.rejects(
    runtime.agent("must be blocked after fallback usage", { engine: "opencode", model: "glm-5.2" }),
    BudgetExceededError
  );
  assert.equal(runner.runs.length, 1);
  const agent = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8")) as {
    status: unknown;
    raw_output: string;
    attempts: Array<{ raw_output: string; diagnostics: unknown }>;
  };
  assert.equal(agent.status, "complete");
  assert.equal(agent.raw_output.length, 2_640);
  assert.equal(agent.attempts[0]?.raw_output.length, 2_640);
  assert.deepEqual(agent.attempts[0]?.diagnostics, {
    opencode: {
      session_export: {
        status: "command-failed",
        exit_code: 17,
        signal: null,
        stderr: "session export unavailable"
      }
    }
  });
});

test("opencode fallback usage below the ceiling admits the next call", async () => {
  let runtime: EnsembleRuntime | null = null;
  const stream = await readFile("test/fixtures/opencode/boundary-17-final-step.jsonl", "utf8");
  const runner = new FakeOpenCodeRunner({
    runResult: { stdout: stream },
    exportResult: {
      status: "command-failed",
      exitCode: 17,
      signal: null,
      stderr: "session export unavailable"
    }
  });
  const adapter = new OpenCodeEngineAdapter({
    modelRegistry: testOpenCodeModelRegistry,
    runner,
    onEvent: (event) => runtime?.handleEngineEvent("opencode", event)
  });
  runtime = new EnsembleRuntime({
    engines: new EngineRegistry([adapter]),
    budgetCeilings: { opencode: 41_829 },
    defaultMaxAttempts: 1
  });

  await runtime.agent("first fallback turn", { engine: "opencode", model: "glm-5.2" });

  assert.equal(runtime.budget.spent("opencode"), 41_828);
  assert.equal(runtime.budget.remaining("opencode"), 1);

  await runtime.agent("admitted with one token remaining", { engine: "opencode", model: "glm-5.2" });

  assert.equal(runner.runs.length, 2);
  assert.equal(runtime.budget.spent("opencode"), 83_656);
});

test("opencode stream and export both count the input and output of every step", async () => {
  const stream = await readFile("test/fixtures/opencode/multi-step-tool-calls.jsonl", "utf8");
  const fallbackRunner = new FakeOpenCodeRunner({
    runResult: { stdout: stream },
    exportResult: { status: "command-failed", exitCode: 1, signal: null, stderr: "export failed" }
  });
  let fallbackRuntime: EnsembleRuntime | null = null;
  const fallbackAdapter = new OpenCodeEngineAdapter({
    modelRegistry: testOpenCodeModelRegistry,
    runner: fallbackRunner,
    onEvent: (event) => fallbackRuntime?.handleEngineEvent("opencode", event)
  });
  fallbackRuntime = new EnsembleRuntime({
    engines: new EngineRegistry([fallbackAdapter]),
    budgetCeilings: { opencode: 30_907 },
    defaultMaxAttempts: 1
  });

  assert.equal(await fallbackRuntime.agent("multi-step turn", { engine: "opencode", model: "glm-5.2" }), "DONE");
  assert.deepEqual(fallbackRuntime.budget.events[0]?.event.last, {
    cachedInputTokens: 12_268,
    inputTokens: 18_056,
    outputTokens: 45,
    reasoningOutputTokens: 538,
    totalTokens: 30_907
  });
  await assert.rejects(
    fallbackRuntime.agent("blocked after fallback usage", { engine: "opencode", model: "glm-5.2" }),
    BudgetExceededError
  );
  assert.equal(fallbackRunner.runs.length, 1);

  const exportRunner = new FakeOpenCodeRunner({
    runResult: { stdout: stream },
    exportText: multiStepExportText()
  });
  let exportRuntime: EnsembleRuntime | null = null;
  const exportAdapter = new OpenCodeEngineAdapter({
    modelRegistry: testOpenCodeModelRegistry,
    runner: exportRunner,
    onEvent: (event) => exportRuntime?.handleEngineEvent("opencode", event)
  });
  exportRuntime = new EnsembleRuntime({
    engines: new EngineRegistry([exportAdapter]),
    budgetCeilings: { opencode: 30_907 },
    defaultMaxAttempts: 1
  });

  assert.equal(await exportRuntime.agent("multi-step turn", { engine: "opencode", model: "glm-5.2" }), "DONE");
  assert.deepEqual(exportRuntime.budget.events[0]?.event.last, fallbackRuntime.budget.events[0]?.event.last);
  await assert.rejects(
    exportRuntime.agent("blocked after export usage", { engine: "opencode", model: "glm-5.2" }),
    BudgetExceededError
  );
  assert.equal(exportRunner.runs.length, 1);
});

test("opencode cache writes survive the engine path as a separate archive roll-up line", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-cache-write-cwd-"));
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-cache-write-store-"));
  const cache = { read: 13, write: 5 };
  const runner = new FakeOpenCodeRunner({
    exportText: `Exporting session: ses_test\n${JSON.stringify({
      info: {
        id: "ses_test",
        model: { id: "glm-5.2", providerID: "openrouter", variant: "default" },
        cost: 0.001,
        tokens: { input: 7, output: 3, reasoning: 2, cache }
      },
      messages: [{ info: { role: "assistant" }, parts: [{ type: "text", text: "cached answer" }] }]
    })}\n`
  });
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ cwd, runner, modelRegistry: testOpenCodeModelRegistry })]),
    defaultMaxAttempts: 1
  });
  const writer = await RunRecordWriter.start({
    storeDir: store,
    cwd,
    runUuid: "run-opencode-cache-write",
    workflowPath: path.join(cwd, "workflow.js"),
    workflowSource: "export const meta = { name: 'opencode-cache-write' };\n",
    args: [],
    cliFlags: { jsonArgs: false }
  });
  runtime.setRunRecorder(writer);

  try {
    assert.equal(await runtime.agent("return cached answer", { engine: "opencode", model: "glm-5.2" }), "cached answer");
    await writer.finish({ status: "complete", exitCode: 0, result: true });

    // A separate reader sees the durable archive, not the in-process writer.
    await execFileAsync(process.execPath, ["--input-type=module", "--eval", `
      import assert from "node:assert/strict";
      import { readFile } from "node:fs/promises";
      import path from "node:path";
      const manifest = JSON.parse(await readFile(path.join(process.argv[1], "manifest.json"), "utf8"));
      // Keyed by the served provider model, not the registry key that was requested.
      const tokens = manifest.cost_rollup.opencode["openrouter/z-ai/glm-5.2"].tokens;
      assert.equal(tokens.cachedInputTokens, 18);
      assert.equal(tokens.cacheReadTokens, 13);
      assert.equal(tokens.cacheCreationTokens, 5);
      assert.equal(tokens.totalTokens, 30);
      // opencode supplies a scalar cost without a currency; it is not a priced charge.
      assert.deepEqual(manifest.cost_rollup.opencode["openrouter/z-ai/glm-5.2"].cost, {
        unavailable: "no-provider-cost-reported"
      });
    `, writer.archiveDir]);
  } finally {
    await runtime.close();
    await rm(cwd, { recursive: true, force: true });
    await rm(store, { recursive: true, force: true });
  }
});

test("opencode fallback without usable token data leaves the budget unmeasured", async () => {
  let runtime: EnsembleRuntime | null = null;
  const runner = new FakeOpenCodeRunner({
    runResult: {
      stdout: [
        JSON.stringify({ type: "step_start", sessionID: "ses_test", part: { type: "step-start" } }),
        JSON.stringify({ type: "text", sessionID: "ses_test", part: { type: "text", text: "answer" } }),
        JSON.stringify({
          type: "step_finish",
          sessionID: "ses_test",
          part: { type: "step-finish", reason: "stop" }
        })
      ].join("\n")
    },
    exportResult: { status: "command-failed", exitCode: 1, signal: null, stderr: "export failed" }
  });
  const adapter = new OpenCodeEngineAdapter({
    modelRegistry: testOpenCodeModelRegistry,
    runner,
    onEvent: (event) => runtime?.handleEngineEvent("opencode", event)
  });
  runtime = new EnsembleRuntime({
    engines: new EngineRegistry([adapter]),
    budgetCeilings: { opencode: 1 },
    defaultMaxAttempts: 1
  });

  assert.equal(await runtime.agent("first unmeasured turn", { engine: "opencode", model: "glm-5.2" }), "answer");
  assert.equal(await runtime.agent("second unmeasured turn", { engine: "opencode", model: "glm-5.2" }), "answer");

  assert.equal(runtime.budget.spent("opencode"), 0);
  assert.equal(runtime.budget.events.length, 0);
  assert.equal(runner.runs.length, 2);
});

test("opencode fallback charges token-bearing schema retries", async () => {
  let runtime: EnsembleRuntime | null = null;
  const runner = new FakeOpenCodeRunner({
    runResult: {
      stdout: [
        JSON.stringify({ type: "step_start", sessionID: "ses_test", part: { type: "step-start" } }),
        JSON.stringify({
          type: "text",
          sessionID: "ses_test",
          part: { type: "text", text: JSON.stringify({ status: "retry" }) }
        }),
        JSON.stringify({
          type: "step_finish",
          sessionID: "ses_test",
          part: {
            type: "step-finish",
            reason: "stop",
            tokens: { total: 7, input: 4, output: 2, reasoning: 0, cache: { read: 1, write: 0 } }
          }
        })
      ].join("\n")
    },
    exportResult: { status: "command-failed", exitCode: 1, signal: null, stderr: "export failed" }
  });
  const adapter = new OpenCodeEngineAdapter({
    modelRegistry: testOpenCodeModelRegistry,
    runner,
    onEvent: (event) => runtime?.handleEngineEvent("opencode", event)
  });
  runtime = new EnsembleRuntime({
    engines: new EngineRegistry([adapter]),
    budgetCeilings: { opencode: 100 },
    defaultMaxAttempts: 2
  });

  const result = await runtime.agent("return valid JSON", {
    engine: "opencode",
    model: "glm-5.2",
    schema: {
      type: "object",
      required: ["status"],
      additionalProperties: false,
      properties: {
        status: { type: "string", enum: ["ok"] }
      }
    }
  });

  assert.equal(result, null);
  assert.equal(runner.runs.length, 2);
  assert.equal(runtime.budget.events.length, 2);
  assert.equal(runtime.budget.spent("opencode"), 14);
});

test("opencode run record distinguishes an unparseable export from a failed export command", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-parse-cwd-"));
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-parse-store-"));
  const stream = await readFile("test/fixtures/opencode/boundary-17-final-step.jsonl", "utf8");
  const runner = new FakeOpenCodeRunner({
    runResult: { stdout: stream },
    exportResult: { status: "ok", stdout: "Exporting session: ses_test\n{not-json" }
  });
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ cwd, runner, modelRegistry: testOpenCodeModelRegistry })]),
    defaultMaxAttempts: 1
  });
  const writer = await RunRecordWriter.start({
    storeDir: store,
    cwd,
    runUuid: "run-opencode-export-parse",
    workflowPath: path.join(cwd, "workflow.js"),
    workflowSource: "export const meta = { name: 'opencode-export-parse' };\n",
    args: [],
    cliFlags: { jsonArgs: false }
  });
  runtime.setRunRecorder(writer);

  const result = await runtime.agent("return the report", {
    engine: "opencode",
    model: "glm-5.2"
  });

  assert.ok(result !== null, "the export route must answer");
  assert.equal(result.length, 2_640);
  const agent = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8")) as {
    attempts: Array<{ diagnostics: { opencode: { session_export: { status: string; error: string } } } }>;
  };
  const diagnostic = agent.attempts[0]?.diagnostics.opencode.session_export;
  assert.equal(diagnostic?.status, "parse-failed");
  assert.match(diagnostic?.error ?? "", /Unexpected token|property name/i);
});

test("opencode records a missing stream session id separately without attempting export", async () => {
  const runner = new FakeOpenCodeRunner({
    runResult: {
      stdout: [
        JSON.stringify({ type: "step_start", part: { type: "step-start" } }),
        JSON.stringify({ type: "text", part: { type: "text", text: "answer without a session id" } }),
        JSON.stringify({ type: "step_finish", part: { type: "step-finish", reason: "stop" } })
      ].join("\n")
    }
  });
  const invocation = new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry }).createInvocation("answer", {
    model: "glm-5.2"
  });

  const result = await invocation.runAttempt({ attempt: 1 });

  assert.equal(result.text, "answer without a session id");
  assert.deepEqual(result.diagnostics, {
    opencode: {
      session_export: { status: "no-session-id" },
      subagent_sessions: {
        status: "unavailable", error: "opencode did not name the worker's session, so its subagents could not be looked for"
      }
    }
  });
  assert.deepEqual(runner.exports, []);
});

test("a token-bearing stream with no session id still reaches the budget under a synthetic identity", async () => {
  let runtime: EnsembleRuntime | null = null;
  const runner = new FakeOpenCodeRunner({
    runResult: {
      stdout: [
        JSON.stringify({ type: "step_start", part: { type: "step-start" } }),
        JSON.stringify({ type: "text", part: { type: "text", text: "measured answer" } }),
        JSON.stringify({
          type: "step_finish",
          part: {
            type: "step-finish",
            reason: "stop",
            tokens: { input: 100, output: 40, reasoning: 0, cache: { read: 10, write: 0 } }
          }
        })
      ].join("\n")
    }
  });
  const adapter = new OpenCodeEngineAdapter({
    modelRegistry: testOpenCodeModelRegistry,
    runner,
    onEvent: (event) => runtime?.handleEngineEvent("opencode", event)
  });
  runtime = new EnsembleRuntime({
    engines: new EngineRegistry([adapter]),
    defaultMaxAttempts: 1
  });

  assert.equal(await runtime.agent("measure me", { engine: "opencode", model: "glm-5.2" }), "measured answer");

  // Measured spend reaches the ledger despite the missing id…
  assert.equal(runtime.budget.spent("opencode"), 150);
  assert.equal(runtime.budget.events.length, 1);
  // …under an identity a consumer can never mistake for a real session id,
  // while the missing-id diagnostic still tells the truth about the stream.
  const event = runtime.budget.events[0]?.event;
  assert.match(event?.threadId ?? "", /^opencode-no-session-/);
  assert.deepEqual(runner.exports, []);
});

test("opencode fallback keeps the last text-bearing stopped step when a textless stop follows", async () => {
  const runner = new FakeOpenCodeRunner({
    runResult: {
      stdout: [
        JSON.stringify({ type: "step_start", sessionID: "ses_test", part: { type: "step-start" } }),
        JSON.stringify({ type: "text", sessionID: "ses_test", part: { type: "text", text: "complete " } }),
        JSON.stringify({ type: "text", sessionID: "ses_test", part: { type: "text", text: "answer" } }),
        JSON.stringify({
          type: "step_finish",
          sessionID: "ses_test",
          part: { type: "step-finish", reason: "stop" }
        }),
        JSON.stringify({ type: "step_start", sessionID: "ses_test", part: { type: "step-start" } }),
        JSON.stringify({
          type: "step_finish",
          sessionID: "ses_test",
          part: { type: "step-finish", reason: "stop" }
        })
      ].join("\n")
    },
    exportResult: { status: "command-failed", exitCode: 1, signal: null, stderr: "export failed" }
  });
  const invocation = new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry }).createInvocation("answer", {
    model: "glm-5.2"
  });

  const result = await invocation.runAttempt({ attempt: 1 });

  assert.equal(result.text, "complete answer");
});

test("opencode schema agents keep a completed answer when unowned text is later stopped", async () => {
  const runner = new FakeOpenCodeRunner({
    runResult: {
      stdout: [
        JSON.stringify({ type: "step_start", sessionID: "ses_test", part: { type: "step-start" } }),
        JSON.stringify({
          type: "text",
          sessionID: "ses_test",
          part: { type: "text", text: '{"status":"ok"}' }
        }),
        JSON.stringify({
          type: "step_finish",
          sessionID: "ses_test",
          part: { type: "step-finish", reason: "stop" }
        }),
        JSON.stringify({
          type: "text",
          sessionID: "ses_test",
          part: { type: "text", text: '{"status":"orphan"}' }
        }),
        JSON.stringify({
          type: "step_finish",
          sessionID: "ses_test",
          part: { type: "step-finish", reason: "stop" }
        })
      ].join("\n")
    },
    exportResult: { status: "command-failed", exitCode: 1, signal: null, stderr: "export failed" }
  });
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry })]),
    defaultMaxAttempts: 1
  });

  const result = await runtime.agent("return JSON", {
    engine: "opencode",
    model: "glm-5.2",
    schema: {
      type: "object",
      required: ["status"],
      additionalProperties: false,
      properties: {
        status: { type: "string", enum: ["ok"] }
      }
    }
  });

  assert.deepEqual(result, { status: "ok" });
});

test("opencode retains ownerless-only fallback text when no completed answer precedes it", async () => {
  const runner = new FakeOpenCodeRunner({
    runResult: {
      stdout: [
        JSON.stringify({
          type: "text",
          sessionID: "ses_test",
          part: { type: "text", text: "legacy answer" }
        }),
        JSON.stringify({
          type: "step_finish",
          sessionID: "ses_test",
          part: { type: "step-finish", reason: "stop" }
        })
      ].join("\n")
    },
    exportResult: { status: "command-failed", exitCode: 1, signal: null, stderr: "export failed" }
  });
  const invocation = new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry }).createInvocation("answer", {
    model: "glm-5.2"
  });

  const result = await invocation.runAttempt({ attempt: 1 });

  assert.equal(result.text, "legacy answer");
});

test("opencode records empty-output only when neither export nor stream contains text", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-empty-cwd-"));
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-empty-store-"));
  const runner = new FakeOpenCodeRunner({
    runResult: {
      stdout: [
        JSON.stringify({ type: "step_start", sessionID: "ses_test", part: { type: "step-start" } }),
        JSON.stringify({
          type: "step_finish",
          sessionID: "ses_test",
          part: { type: "step-finish", reason: "stop" }
        })
      ].join("\n")
    },
    exportResult: { status: "command-failed", exitCode: 1, signal: null, stderr: "export failed" }
  });
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ cwd, runner, modelRegistry: testOpenCodeModelRegistry })]),
    defaultMaxAttempts: 1
  });
  const writer = await RunRecordWriter.start({
    storeDir: store,
    cwd,
    runUuid: "run-opencode-genuinely-empty",
    workflowPath: path.join(cwd, "workflow.js"),
    workflowSource: "export const meta = { name: 'opencode-genuinely-empty' };\n",
    args: [],
    cliFlags: { jsonArgs: false }
  });
  runtime.setRunRecorder(writer);

  assert.equal(await runtime.agent("return text", { engine: "opencode", model: "glm-5.2" }), null);

  const agent = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8")) as {
    attempts: Array<{ failure: { kind: string } | null; diagnostics: unknown }>;
  };
  assert.equal(agent.attempts[0]?.failure?.kind, "empty-output");
  assert.deepEqual(agent.attempts[0]?.diagnostics, {
    opencode: {
      session_export: { status: "command-failed", exit_code: 1, signal: null, stderr: "export failed" }
    }
  });
});

test("opencode falls back from a parseable export without assistant text while retaining usage", async () => {
  const stdout = [
    JSON.stringify({ type: "step_start", sessionID: "ses_test", part: { type: "step-start" } }),
    JSON.stringify({ type: "text", sessionID: "ses_test", part: { type: "text", text: "first " } }),
    JSON.stringify({ type: "text", sessionID: "ses_test", part: { type: "text", text: "second" } }),
    JSON.stringify({ type: "step_finish", sessionID: "ses_test", part: { type: "step-finish", reason: "stop" } })
  ].join("\n");
  const runner = new FakeOpenCodeRunner({
    runResult: { stdout },
    exportResult: {
      status: "ok",
      stdout: `Exporting session: ses_test\n${JSON.stringify({
        info: { tokens: { input: 3, output: 2, reasoning: 1, cache: { read: 0, write: 0 } } },
        messages: []
      })}`
    }
  });
  const invocation = new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry }).createInvocation("answer", {
    model: "glm-5.2"
  });

  const result = await invocation.runAttempt({ attempt: 1 });

  assert.equal(result.text, "first second");
  assert.equal(result.tokenUsageEvents[0]?.last.totalTokens, 6);
  assert.deepEqual(result.diagnostics, {
    opencode: {
      session_export: { status: "unusable", error: "export did not contain assistant text" }
    }
  });
});

test("opencode durable agent record stores authored and resolved models", async () => {
  let runtime: EnsembleRuntime | null = null;
  const cwd = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-record-cwd-"));
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-record-store-"));
  const runner = new FakeOpenCodeRunner({
    exportText: exportText(JSON.stringify({ status: "ok" }), tokens(4, 3, 0))
  });
  const adapter = new OpenCodeEngineAdapter({
    modelRegistry: testOpenCodeModelRegistry,
    cwd,
    runner,
    onEvent: (event) => runtime?.handleEngineEvent("opencode", event)
  });
  runtime = new EnsembleRuntime({
    engines: new EngineRegistry([adapter]),
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 1
  });
  const writer = await RunRecordWriter.start({
    storeDir: store,
    cwd,
    runUuid: "run-opencode-resolved-model",
    workflowPath: path.join(cwd, "workflow.js"),
    workflowSource: "export const meta = { name: 'opencode-record' };\n",
    args: [],
    cliFlags: { jsonArgs: false }
  });
  runtime.setRunRecorder(writer);

  await runtime.agent("return JSON", {
    engine: "opencode",
    model: "local-model",
    schema: {
      type: "object",
      required: ["status"],
      additionalProperties: false,
      properties: {
        status: { type: "string", enum: ["ok"] }
      }
    }
  });

  const agent = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8")) as {
    model: unknown;
    resolved_model: unknown;
  };
  assert.equal(agent.model, "local-model");
  assert.equal(agent.resolved_model, "local/Served-Model");
});

test("opencode reaches the shared schema validation and budget path", async () => {
  let runtime: EnsembleRuntime | null = null;
  const runner = new FakeOpenCodeRunner({
    exportText: exportText(JSON.stringify({ status: "ok" }), tokens(4, 3, 0))
  });
  const adapter = new OpenCodeEngineAdapter({
    modelRegistry: testOpenCodeModelRegistry,
    runner,
    onEvent: (event) => runtime?.handleEngineEvent("opencode", event)
  });
  runtime = new EnsembleRuntime({
    engines: new EngineRegistry([adapter]),
    budgetCeilings: { opencode: 7 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 1
  });

  const result = await runtime.agent("return JSON", {
    engine: "opencode",
    model: "glm-5.2",
    schema: {
      type: "object",
      required: ["status"],
      additionalProperties: false,
      properties: {
        status: { type: "string", enum: ["ok"] }
      }
    }
  });

  assert.deepEqual(result, { status: "ok" });
  assert.equal(runtime.budget.spent("opencode"), 7);
  assert.equal(runtime.progress.snapshot().engines.opencode?.spent, 7);
  assert.match(runner.runs[0]?.prompt ?? "", /may surround the value with prose.*markdown code fences/);
  assert.doesNotMatch(runner.runs[0]?.prompt ?? "", /exactly one JSON value/);
  await assert.rejects(
    runtime.agent("must be blocked after export usage", { engine: "opencode", model: "glm-5.2" }),
    BudgetExceededError
  );
  assert.equal(runner.runs.length, 1);
});

function exportText(text: string, tokenCounts: { input: number; output: number; reasoning: number }): string {
  return `Exporting session: ses_test
${JSON.stringify(
  {
    info: {
      id: "ses_test",
      model: { id: "glm-5.2", providerID: "openrouter", variant: "default" },
      cost: 0.001,
      tokens: {
        input: tokenCounts.input,
        output: tokenCounts.output,
        reasoning: tokenCounts.reasoning,
        cache: { read: 0, write: 0 }
      }
    },
    messages: [
      {
        info: { role: "assistant" },
        parts: [{ type: "text", text }]
      }
    ]
  },
  null,
  2
)}
`;
}

function multiStepExportText(): string {
  const first = {
    total: 15_380,
    input: 14_812,
    output: 44,
    reasoning: 524,
    cache: { read: 0, write: 0 }
  };
  const second = {
    total: 15_527,
    input: 3_244,
    output: 1,
    reasoning: 14,
    cache: { read: 12_268, write: 0 }
  };
  return `Exporting session: ses_0608b95c9ffeS5uMwz6QTN8O68
${JSON.stringify({
  info: {
    id: "ses_0608b95c9ffeS5uMwz6QTN8O68",
    cost: 0.0056952,
    tokens: {
      input: 18_056,
      output: 45,
      reasoning: 538,
      cache: { read: 12_268, write: 0 }
    }
  },
  messages: [
    { info: { role: "assistant", tokens: first }, parts: [] },
    { info: { role: "assistant", tokens: second }, parts: [{ type: "text", text: "DONE" }] }
  ]
})}
`;
}

function tokens(input: number, output: number, reasoning: number): { input: number; output: number; reasoning: number } {
  return { input, output, reasoning };
}

test("opencode run escalates to SIGKILL when a terminated worker ignores SIGTERM", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-stubborn-"));
  const bin = path.join(directory, "opencode");
  const ready = path.join(directory, "handler-installed");
  // The fixture announces when its SIGTERM handler exists, and termination
  // waits for that announcement (abort signal, not a wall-clock deadline) —
  // under host contention a fixed timeout could deliver SIGTERM before the
  // handler was installed, killing the child with the very signal the test
  // needs it to ignore. The TERM-then-KILL grace period is the mechanism
  // under test and remains a real timer; only the racy trigger is replaced.
  await writeFile(
    bin,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(ready)}, "ready");
setInterval(() => {}, 1000);
`
  );
  await chmod(bin, 0o755);

  const runner = new OpenCodeCliRunner(bin, { killGraceMs: 50, release: OPENCODE_2 });
  const abort = new AbortController();
  const running = runner.run({
    prompt: "hang forever",
    cwd: directory,
    providerModel: "openrouter/z-ai/glm-5.2",
    signal: abort.signal
  });
  // Race the readiness wait against the child settling: a fixture that dies
  // before announcing (spawn failure, script error) fails the test with the
  // child's own result instead of leaving waitForFile looping forever.
  const readiness = await Promise.race([
    waitForFile(ready).then(() => "ready" as const),
    running.then(
      (early) => `child settled before readiness: ${JSON.stringify(early)}`,
      (error) => `child failed before readiness: ${String(error)}`
    )
  ]);
  assert.equal(readiness, "ready");
  abort.abort();
  const result = await running;

  assert.equal(result.signal, "SIGKILL");
  assert.equal(result.exitCode, null);
});

function restoreEnv(name: string, saved: string | undefined): void {
  if (saved === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = saved;
  }
}

test("opencode forwards liveness evidence, fired by the real runner's first stdout chunk", async () => {
  // Forwarding half: the invocation hands the agent-level callback through as
  // the run's onFirstData.
  const runner = new FakeOpenCodeRunner();
  const adapter = new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry });
  const invocation = adapter.createInvocation("say", { timeoutMs: 1_000, model: "glm-5.2" });
  let evidence = 0;
  await invocation.runAttempt({
    attempt: 1,
    onLiveEvidence: () => {
      evidence += 1;
    }
  });
  runner.runs[0]?.onFirstData?.();
  assert.equal(evidence, 1);

  // Firing half: the CLI runner reports the first stdout chunk exactly once.
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-first-data-"));
  try {
    const stub = path.join(dir, "opencode-stub.mjs");
    await writeFile(
      stub,
      `#!/usr/bin/env node\nprocess.stdout.write("one\\n");\nsetTimeout(() => { process.stdout.write("two\\n"); }, 20);\n`
    );
    await chmod(stub, 0o755);
    let fires = 0;
    const cliRunner = new OpenCodeCliRunner(stub, { release: OPENCODE_2 });
    const result = await cliRunner.run({
      prompt: "p",
      cwd: dir,
      providerModel: "m",
      timeoutMs: 5_000,
      onFirstData: () => {
        fires += 1;
      }
    });
    assert.equal(result.exitCode, 0);
    assert.equal(fires, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("opencode advances live evidence on every decoded streamed event", async () => {
  let clock = 100;
  const observations: Array<{ partial: number | null; complete: number | null; state: string }> = [];
  const runner: FakeOpenCodeRunner = new FakeOpenCodeRunner({ beforeResolve: async (): Promise<void> => {
    const options = runner.runs[0]!;
    const events = [
      { type: "step_start", sessionID: "ses_test", part: { type: "step-start" } },
      { type: "text", sessionID: "ses_test", part: { type: "text", text: "working" } },
      { type: "step_finish", sessionID: "ses_test", part: { type: "step-finish", reason: "stop" } }
    ];
    for (const event of events) {
      clock += 10;
      const line = JSON.stringify(event);
      options.onData?.(line.slice(0, 10));
      const partial = runtime.progress.snapshot().agents[0]!.lastEvidenceAtMs;
      options.onData?.(`${line.slice(10)}\n`);
      const agent = runtime.progress.snapshot().agents[0]!;
      observations.push({ partial, complete: agent.lastEvidenceAtMs, state: agent.state });
    }
  } });
  const adapter = new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry });
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([adapter]), defaultMaxAttempts: 1, now: () => clock });
  try {
    assert.equal(await runtime.agent("go", { engine: "opencode", model: "glm-5.2" }), "final answer");
    assert.deepEqual(observations, [
      { partial: null, complete: 110, state: "running" },
      { partial: 110, complete: 120, state: "running" },
      { partial: 120, complete: 130, state: "running" }
    ]);
    assert.equal(runtime.progress.snapshot().agents[0]?.firstEvidenceAtMs, 110);
  } finally {
    await runtime.close();
  }
});
