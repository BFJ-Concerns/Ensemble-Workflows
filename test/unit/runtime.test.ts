import "../without-inherited-git-settings.js";
import { DispatchRemap } from "../../src/dispatch-remap.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { LiveAgentSnapshot } from "../../src/progress.js";
import type { TurnProgressObserver } from "../../src/app-server.js";
import { appServerErrorFromPayload } from "../../src/app-server.js";
import { CodexEngineAdapter, EngineRegistry } from "../../src/engines.js";
import { createWorkflowHooks, parallel, pipeline } from "../../src/hooks.js";
import { isRunEnding } from "../../src/errors.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import {
  AgentCwdRejectedError,
  attachFailedTurnResult,
  attachPartialWorkerText,
  AgentOptionRejectedError,
  AgentPromptRejectedError,
  AppServerExitedError,
  AppServerFirstOutputTimeoutError,
  AppServerOverloadedError,
  AppServerStartupTimeoutError,
  AppServerSystemError,
  BudgetExceededError,
  CapabilityStripUnsupportedError,
  ClaudeDispatchError,
  CodexSchemaSubsetUnsupportedError,
  CodexSubstrateRefusedError,
  SubstrateRefusedError,
  EngineShutdownError,
  FallbackTargetRejectedError,
  InvalidAgentOptionValueError,
  InvalidAgentSchemaError,
  LeanStartUnsupportedError,
  MissingEngineError,
  RemovedAgentOptionError,
  TurnTimeoutError,
  WorktreeCreationError,
  WorktreePlacementRejectedError
} from "../../src/errors.js";

import { RunRecordWriter, type LiveAttemptStart, type RuntimeAgentRecord } from "../../src/run-record.js";
import { ChainEngine, claudeRefusal } from "./chain-engine-fakes.js";

import type {
  EngineAdapter,
  EngineAttemptContext,
  EngineAttemptResult,
  EngineInvocation,
  EngineTurnOptions,
  EngineWorkerSession
} from "../../src/engines.js";

import type {
  AgentOptions,
  CodexThreadAgentSettings,
  EngineName,
  JsonSchema,
  RuntimeTransport,
  RuntimeEvent,
  ThreadStartOptions,
  TurnResult,
  TurnStartOptions
} from "../../src/types.js";
import { WORKER_STANDING_INSTRUCTIONS } from "../../src/worker-instructions.js";
import type {
  IsolatedWorktree,
  IsolatedWorktreeRecord,
  WorktreeIsolationManager
} from "../../src/worktree-isolation.js";

const ignoreAttemptStart: RunRecordWriter["recordAttemptStart"] = async () => undefined;
const ignoreAttemptEnd: RunRecordWriter["recordAttemptEnd"] = async () => undefined;

class FakeTransport implements RuntimeTransport {
  readonly cwd = "/fake/repo";
  openedThreads: ThreadStartOptions[] = [];
  turns: Array<{ threadId: string; prompt: string; options: TurnStartOptions & TurnProgressObserver }> = [];
  discoveredSkillCwds: Array<string | undefined> = [];
  /** What the app-server reports of every started thread; a thread the strip took effect on by default. */
  agentSettings: CodexThreadAgentSettings = { multiAgentV2: false, agentsEnabled: null };
  agentSettingsReads: Array<{ threadId: string; cwd: string | undefined }> = [];
  #responses: TurnResult[];
  skills: readonly string[];

  constructor(responses: TurnResult[], skills: readonly string[] = []) {
    this.#responses = responses;
    this.skills = skills;
  }

  async listSkills(cwd?: string): Promise<readonly string[]> {
    this.discoveredSkillCwds.push(cwd);
    return this.skills;
  }

  async readThreadAgentSettings(threadId: string, cwd?: string): Promise<CodexThreadAgentSettings> {
    this.agentSettingsReads.push({ threadId, cwd });
    return this.agentSettings;
  }

  async openThread(options: ThreadStartOptions): Promise<string> {
    this.openedThreads.push(options);
    return `thread-${this.openedThreads.length}`;
  }

  async runTurn(threadId: string, prompt: string, options: TurnStartOptions): Promise<TurnResult> {
    this.turns.push({ threadId, prompt, options });
    const response = this.#responses.shift();
    assert.ok(response, "fake transport response was not configured");
    return response;
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }
}

class ErrorTransport implements RuntimeTransport {
  readonly cwd = "/fake/repo";
  openedThreads: ThreadStartOptions[] = [];

  #error: Error;

  constructor(error: Error) {
    this.#error = error;
  }

  async openThread(options: ThreadStartOptions): Promise<string> {
    this.openedThreads.push(options);
    return "thread-1";
  }

  async runTurn(): Promise<TurnResult> {
    throw this.#error;
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }
}

class ClosingTransport implements RuntimeTransport {
  readonly cwd = "/fake/repo";
  readonly started: Promise<void>;
  #error: Error;
  #reject: ((error: Error) => void) | null = null;
  #markStarted: (() => void) | null = null;

  constructor(error: Error = new AppServerExitedError("transport closed")) {
    this.#error = error;
    this.started = new Promise((resolve) => {
      this.#markStarted = resolve;
    });
  }

  async openThread(): Promise<string> {
    return "thread-1";
  }

  runTurn(): Promise<TurnResult> {
    this.#markStarted?.();
    return new Promise((_, reject) => {
      this.#reject = reject;
    });
  }

  async close(): Promise<void> {
    this.#reject?.(this.#error);
  }
}

class NonSettlingCloseTransport implements RuntimeTransport {
  readonly cwd = "/fake/repo";
  readonly started: Promise<void>;
  #markStarted: (() => void) | null = null;

  constructor() {
    this.started = new Promise((resolve) => {
      this.#markStarted = resolve;
    });
  }

  async openThread(): Promise<string> {
    return "thread-1";
  }

  runTurn(): Promise<TurnResult> {
    this.#markStarted?.();
    return new Promise(() => undefined);
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }
}

class DispatchBlockedRecorder {
  readonly records: RuntimeAgentRecord[] = [];
  readonly dispatchStarted: Promise<void>;
  #markDispatchStarted: (() => void) | null = null;
  #releaseDispatch: (() => void) | null = null;

  constructor(private readonly failReplacement = false) {
    this.dispatchStarted = new Promise((resolve) => {
      this.#markDispatchStarted = resolve;
    });
  }

  async recordAgent(record: RuntimeAgentRecord): Promise<void> {
    this.records.push(structuredClone(record));
    if (this.records.length !== 1) {
      if (this.failReplacement) {
        throw new Error("disk full");
      }
      return;
    }
    this.#markDispatchStarted?.();
    await new Promise<void>((resolve) => {
      this.#releaseDispatch = resolve;
    });
  }

  async recordAttemptStart(): Promise<void> {}
  async recordAttemptEnd(): Promise<void> {}

  releaseDispatch(): void {
    this.#releaseDispatch?.();
  }
}

class InvalidOutputDuringCloseTransport implements RuntimeTransport {
  readonly cwd = "/fake/repo";
  readonly started: Promise<void>;
  #markStarted: (() => void) | null = null;
  #release: (() => void) | null = null;

  constructor() {
    this.started = new Promise((resolve) => {
      this.#markStarted = resolve;
    });
  }

  async openThread(): Promise<string> {
    return "thread-1";
  }

  async runTurn(): Promise<TurnResult> {
    this.#markStarted?.();
    await new Promise<void>((resolve) => {
      this.#release = resolve;
    });
    return turn("not JSON");
  }

  async close(): Promise<void> {
    this.#release?.();
  }
}

class FakeWorktreeManager implements WorktreeIsolationManager {
  createdFrom: string[] = [];
  finished: IsolatedWorktree[] = [];

  #next = 0;
  #changed: boolean;

  constructor(changed: boolean) {
    this.#changed = changed;
  }

  async create(baseCwd: string): Promise<IsolatedWorktree> {
    this.createdFrom.push(baseCwd);
    this.#next += 1;
    return {
      path: `/fake/worktree-${this.#next}`,
      branch: `ensemble-workflows/fake-${this.#next}`,
      baseCommit: `fake-base-${this.#next}`
    };
  }

  async finish(worktree: IsolatedWorktree): Promise<IsolatedWorktreeRecord> {
    this.finished.push(worktree);
    const tipCommit = `${worktree.baseCommit}-tip`;
    return this.#changed
      ? { ...worktree, state: "committed", tipCommit, changed: true, removed: false }
      : { ...worktree, state: "unchanged", tipCommit, changed: false, removed: true };
  }
}

class FailingWorktreeManager implements WorktreeIsolationManager {
  readonly finished: IsolatedWorktree[] = [];

  constructor(
    private readonly worktree: IsolatedWorktree,
    private readonly error: Error
  ) {}

  async create(): Promise<IsolatedWorktree> {
    return this.worktree;
  }

  async finish(worktree: IsolatedWorktree): Promise<IsolatedWorktreeRecord> {
    this.finished.push(worktree);
    throw this.error;
  }
}

const schema = {
  type: "object",
  required: ["answer"],
  additionalProperties: false,
  properties: {
    answer: { type: "string", enum: ["yes"] }
  }
};

test("schema agents retry invalid output and return null after the bounded attempts", async () => {
  const transport = new FakeTransport([turn("not json"), turn("{\"answer\":\"no\"}")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 2
  });

  const result = await runtime.agent("return JSON", { engine: "codex", schema });

  assert.equal(result, null);
  assert.equal(transport.turns.length, 2);
});

test("identity: true resolves the identified envelope; default resolution is unchanged", async () => {
  const runtime = new EnsembleRuntime({
    transport: new FakeTransport([turn("{\"answer\":\"yes\"}"), turn("{\"answer\":\"yes\"}")]),
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });

  const identified = await runtime.agent("go", {
    engine: "codex",
    schema,
    label: "finder",
    phase: "hunt",
    identity: true
  });
  assert.deepEqual(identified, {
    label: "finder", phase: "hunt", output: { answer: "yes" }, failure: null,
    answeredBy: { engine: "codex", model: null, family: null }
  });

  const bare = await runtime.agent("go", { engine: "codex", schema });
  assert.deepEqual(bare, { answer: "yes" });
});

// ---------------------------------------------------------------------------
// Once a worker has spawned, its failure is a value: the same three
// settlements on the text shape as on the schema shape, the account on the
// record and the identity envelope, the failure announced as an event — and
// the spawn boundary, on whose far side every rejection still throws.

test("a text call's exhausted attempts resolve null with the account on the record, exactly as a schema call's do", async () => {
  // Empty answers exhaust the bound on both shapes; neither throws, both
  // settle `failed` with the same per-attempt evidence.
  for (const shape of ["text", "schema"] as const) {
    const transport = new FakeTransport([turn(""), turn("   ")]);
    const records: RuntimeAgentRecord[] = [];
    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 2 });
    runtime.setRunRecorder({
      recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
      recordAgent: async (record) => {
        records.push(structuredClone(record));
      }
    } as RunRecordWriter);
    runtime.onEvent((event) => {
      if (event.method.endsWith("/agentFailed")) {
        events.push({ method: event.method, params: event.params });
      }
    });

    const value = await runtime.agent("say something", {
      engine: "codex",
      label: "quiet",
      ...(shape === "schema" ? { schema } : {})
    });

    assert.equal(value, null, shape);
    assert.equal(transport.turns.length, 2, shape);
    const settled = records.at(-1);
    assert.equal(settled?.status, "failed", shape);
    assert.deepEqual(
      settled?.attempts.map((attempt) => attempt.failure?.kind),
      ["empty-output", "empty-output"],
      shape
    );
    // The account the script no longer receives as a throw is announced
    // instead, under the engine's tag, with the record's own words.
    assert.deepEqual(
      events,
      [
        {
          method: "codex/agentFailed",
          params: {
            agentId: 1,
            label: "quiet",
            phase: null,
            status: "failed",
            attempts: 2,
            // No chain declared, so no count of chain targets to carry.
            attemptEndings: [{ ending: "ended with no answer", attempts: 2 }],
            targetsTried: null,
            leaves: false,
            firstTarget: null,
            failure: { kind: "empty-output", message: "agent returned empty text on attempt 2" },
            // An answered failure has no thrown error for the diagnosis
            // seam to present; the notice reads the record's own account.
            diagnosis: null
          }
        }
      ],
      shape
    );
    // A failed worker never joins the completed-output salvage list.
    assert.deepEqual(runtime.completedOutputs(), [], shape);
    await runtime.close();
  }
});

test("a transport error mid-attempt resolves null with the thrown failure's class on the record", async () => {
  // The thrown shape (the Codex transport's): the loop records the throw,
  // the settlement reads its evidence, and the call resolves the value —
  // the throw itself is never the script's to catch.
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({
    transport: new ErrorTransport(new AppServerExitedError("transport exited unexpectedly")),
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  const identified = await runtime.agent("ride the transport", { engine: "codex", identity: true, label: "rider" });

  // The identity envelope's discrimination carries the same account.
  assert.deepEqual(identified, {
    label: "rider",
    phase: null,
    output: null,
    failure: { kind: "AppServerExitedError", message: "transport exited unexpectedly" },
    answeredBy: null
  });
  assert.equal(records.at(-1)?.status, "failed");
  assert.equal(records.at(-1)?.attempts.at(-1)?.failure?.kind, "AppServerExitedError");
  await runtime.close();
});

test("a bare text call inside parallel resolves null in its slot, never a thunk collapse", async () => {
  // The combinators' catch is for thunks that throw; a dispatched worker's
  // failure never reaches it. The slot holds the worker's own null, and an
  // identified sibling's envelope discriminates the failure in-script.
  const engine: EngineAdapter = {
    name: "claude",
    concurrency: 2,
    schedule: async (task) => task(),
    createInvocation: (prompt) => ({
      runAttempt: async () => {
        if (prompt === "fail") {
          throw new Error("worker transport died");
        }
        return turn("answered");
      }
    }),
    close: async () => undefined
  };
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), cwd: "/fake/repo", defaultMaxAttempts: 1 });
  const collapses: string[] = [];

  const results = await parallel<unknown>(
    [
      () => runtime.agent("fail", { engine: "claude" }),
      () => runtime.agent("fail", { engine: "claude", identity: true, label: "checked" }),
      () => runtime.agent("answer", { engine: "claude" })
    ],
    (message) => collapses.push(message)
  );

  assert.deepEqual(results, [
    null,
    { label: "checked", phase: null, output: null, failure: { kind: "Error", message: "worker transport died" }, answeredBy: null },
    "answered"
  ]);
  assert.deepEqual(collapses, [], "no thunk collapsed: the failures were values");
  await runtime.close();
});

test("the spawn boundary: an engine refusing the dispatch itself still throws, with no attempt on the record", async () => {
  // No worker existed, so there is nothing to resolve a value for — the
  // refusal stays loud, and the record says why.
  const engine: EngineAdapter = {
    name: "codex",
    concurrency: 1,
    schedule: async (task) => task(),
    createInvocation: () => {
      const rejection = new Error("model 'gpt-5.6-nonesuch' is not available");
      rejection.name = "ModelNotFoundError";
      throw rejection;
    },
    close: async () => undefined
  };
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1 });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  await assert.rejects(
    () => runtime.agent("never dispatched", { engine: "codex", model: "gpt-5.6-nonesuch" }),
    /model 'gpt-5\.6-nonesuch' is not available/
  );
  assert.deepEqual(records.at(-1)?.attempts, []);
  assert.equal(records.at(-1)?.status, "failed");
  await runtime.close();
});

test("the spawn boundary: the run's own ending still throws through a dispatched leg", async () => {
  // A leg torn down by the run closing is not the worker failing: the
  // throw is how a bare await and the combinators alike see the run stop,
  // and the record carries the run's settlement, not a worker failure.
  const transport = new ClosingTransport(new EngineShutdownError("codex"));
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 1 });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  const leg = runtime.agent("outlive the run", { engine: "codex" });
  await transport.started;
  await runtime.close("interrupted");

  await assert.rejects(leg, EngineShutdownError);
  assert.equal(records.at(-1)?.status, "interrupted");
  assert.equal(records.at(-1)?.terminationCause?.kind, "run-interrupted");
});

test("the run's own ending throws through parallel() and pipeline(), never collapsing to a slot the body resumes on", async () => {
  // End to end from the raise site: the run closes under a leg inside a
  // fan-out, and the combinator rejects with the run's ending rather than
  // resolving `[null]` — identity envelope or not.
  for (const identity of [false, true]) {
    const transport = new ClosingTransport(new EngineShutdownError("codex"));
    const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 1 });
    const logs: string[] = [];
    const fanOut = parallel([() => runtime.agent("outlive the run", { engine: "codex", ...(identity ? { identity: true, label: "builder" } : {}) })], (message) => logs.push(message));
    await transport.started;
    await runtime.close("interrupted");
    await assert.rejects(fanOut, (error: unknown) => error instanceof EngineShutdownError && isRunEnding(error));
    assert.deepEqual(logs, [], `identity ${identity}: the ending is not logged as a collapsed thunk`);
    const record = runtime.lastAgentRecord();
    assert.equal(record?.status, "interrupted");
    assert.equal(record?.terminationCause?.kind, "run-interrupted");
  }
  const transport = new ClosingTransport(new EngineShutdownError("codex"));
  const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 1 });
  const chain = pipeline(["item"], [() => runtime.agent("outlive the run", { engine: "codex" })], () => {});
  await transport.started;
  await runtime.close("interrupted");
  await assert.rejects(chain, (error: unknown) => error instanceof EngineShutdownError && isRunEnding(error));
});

test("a queued leg the shutdown cancels, and a call made after the run began ending, leave marked as the run's ending too", async () => {
  // The queued path settles before #executeAgent and so never reaches its
  // marking site; a call after close never reaches a worker at all. Both
  // are the run's ending reaching the body, and both must rethrow through
  // a combinator rather than collapse to a slot the body resumes on.
  const transport = new ClosingTransport(new EngineShutdownError("codex"));
  const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 1 });
  const inFlight = runtime.agent("holds the one slot", { engine: "codex" });
  await transport.started;
  const queued = parallel([() => runtime.agent("waits for the slot", { engine: "codex" })], () => {});
  await runtime.close("interrupted");
  await assert.rejects(inFlight, (error: unknown) => error instanceof EngineShutdownError && isRunEnding(error));
  await assert.rejects(queued, (error: unknown) => error instanceof EngineShutdownError && isRunEnding(error));
  await assert.rejects(parallel([() => runtime.agent("after the ending", { engine: "codex" })], () => {}), (error: unknown) => isRunEnding(error));
});

test("a combinator the script never awaited is marked handled at close, so the run's ending raises no unhandled rejection", async () => {
  const transport = new ClosingTransport(new EngineShutdownError("codex"));
  const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 1 });
  const unhandled: unknown[] = [];
  const listener = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", listener);
  try {
    const hooks = createWorkflowHooks({ runtime, args: [], log: () => {}, workflow: async () => null });
    // Started and dropped, as a body that returns without awaiting would.
    void hooks.parallel([() => runtime.agent("dropped", { engine: "codex" })]);
    await transport.started;
    await runtime.close("interrupted");
    // Unhandled rejections are reported on a later macrotask.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", listener);
  }
});

test("an identified schema collapse still carries the worker's identity", async () => {
  // The envelope wraps every resolution, the null collapse included — the
  // fan-in filtering idiom under identity is on `output`, and a failed leg
  // keeps saying which worker it was. The discrimination: this
  // exhausted collapse carries a non-null `failure`, so it can never be
  // mistaken in-script for a worker legitimately answering null.
  const runtime = new EnsembleRuntime({
    transport: new FakeTransport([turn("not json")]),
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });

  const collapsed = (await runtime.agent("go", {
    engine: "codex",
    schema,
    label: "verifier",
    identity: true
  })) as { label: string | null; phase: string | null; output: unknown; failure: { kind: string; message: string } | null };
  assert.equal(collapsed.label, "verifier");
  assert.equal(collapsed.phase, null);
  assert.equal(collapsed.output, null);
  assert.ok(collapsed.failure !== null, "an exhausted collapse must carry its failure");
  assert.ok(collapsed.failure.message.length > 0);
  assert.deepEqual(collapsed.failure, runtime.lastAgentRecord()?.attempts.at(-1)?.failure);
});

test("a non-boolean identity value is rejected before any worker spawns", async () => {
  const transport = new FakeTransport([]);
  const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 1 });

  await assert.rejects(
    () => runtime.agent("go", { engine: "codex", identity: "yes" as never }),
    InvalidAgentOptionValueError
  );
  // Nothing reached the engine at all: no thread opened, no turn run.
  assert.equal(transport.openedThreads.length, 0);
  assert.equal(transport.turns.length, 0);
});

test("an effort that is wrong on every engine is rejected before any worker spawns", async () => {
  const transport = new FakeTransport([]);
  const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 1 });

  for (const effort of ["ultra", "", "  ", 3 as unknown as string]) {
    await assert.rejects(
      () => runtime.agent("go", { engine: "codex", effort }),
      (error: unknown) => {
        assert.ok(error instanceof InvalidAgentOptionValueError);
        assert.match(error.message, /minimal \| low \| medium \| high \| xhigh/);
        return true;
      }
    );
  }
  assert.equal(transport.openedThreads.length, 0);
  assert.equal(transport.turns.length, 0);
});

test("a canonical effort passes through to the Codex thread natively", async () => {
  // Codex speaks the canonical vocabulary natively, so conversion is the
  // identity. The level rides thread/start (whose answer confirms the
  // served effort), never the turn, whose override the server does not echo.
  const transport = new FakeTransport([turn("ok")]);
  const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 1 });

  assert.equal(await runtime.agent("go", { engine: "codex", effort: "xhigh" }), "ok");
  assert.equal(transport.openedThreads[0]?.effort, "xhigh");
  assert.equal("effort" in (transport.turns[0]?.options ?? {}), false);
});

test("schema-valid null settles as complete while retry exhaustion remains failed", async () => {
  const nullableSchema = { type: ["null", "string"] };
  const completedRecords: Array<{ status: string; attempts: Array<{ status: string }> }> = [];
  const completedRuntime = new EnsembleRuntime({
    transport: new FakeTransport([turn("null")]),
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  completedRuntime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      completedRecords.push(structuredClone(record));
    }
  } as RunRecordWriter);

  const completedResult = await completedRuntime.agent("return null", {
    engine: "codex",
    schema: nullableSchema
  });

  assert.equal(completedResult, null);
  // First record is the dispatch-time in-progress write; the settlement
  // record with the outcome is the last.
  assert.equal(completedRecords[0]?.status, "in-progress");
  assert.equal(completedRecords.at(-1)?.status, "complete");
  assert.equal(completedRecords.at(-1)?.attempts[0]?.status, "complete");
  assert.deepEqual(completedRuntime.completedOutputs(), [
    {
      id: 1,
      engine: "codex",
      label: null,
      phase: null,
      output: null
    }
  ]);

  const failedRecords: Array<{ status: string; attempts: Array<{ status: string }> }> = [];
  const failedRuntime = new EnsembleRuntime({
    transport: new FakeTransport([turn("not json")]),
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  failedRuntime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      failedRecords.push(structuredClone(record));
    }
  } as RunRecordWriter);

  const failedResult = await failedRuntime.agent("return null", {
    engine: "codex",
    schema: nullableSchema
  });

  assert.equal(failedResult, null);
  assert.equal(failedRecords.at(-1)?.status, "failed");
  assert.equal(failedRecords.at(-1)?.attempts[0]?.status, "failed");
  assert.deepEqual(failedRuntime.completedOutputs(), []);
});

test("schema agents return the validated object when a retry succeeds", async () => {
  const transport = new FakeTransport([turn("not json"), turn("{\"answer\":\"yes\"}")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 3
  });
  const records: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  const result = await runtime.agent("return JSON", { engine: "codex", schema });

  assert.deepEqual(result, { answer: "yes" });
  assert.equal(transport.turns.length, 2);
  assert.equal(records[0]?.parseRoute, null);
  assert.equal(records.at(-1)?.parseRoute, "direct");
});

test("schema agents return the last validating candidate from prose and fences", async () => {
  const transport = new FakeTransport([
    turn(
      [
        "Initial reading:",
        "```json",
        '{"answer":"draft"}',
        "```",
        "Final conclusion:",
        '{"answer":"final"}'
      ].join("\n")
    )
  ]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 1
  });
  const records: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);
  const candidateSchema = {
    type: "object",
    required: ["answer"],
    additionalProperties: false,
    properties: {
      answer: { type: "string", enum: ["draft", "final"] }
    }
  };

  const result = await runtime.agent("return JSON", { engine: "codex", schema: candidateSchema });

  assert.deepEqual(result, { answer: "final" });
  assert.equal(records.at(-1)?.parseRoute, "object-fallback");
});

test("schema agents recover a valid array nested inside an unparseable brace region", async () => {
  const transport = new FakeTransport([turn('Findings: { see below ["a","b"] }')]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 1
  });

  const result = await runtime.agent("return findings", {
    engine: "codex",
    schema: { type: "array", items: { type: "string" } }
  });

  assert.deepEqual(result, ["a", "b"]);
  assert.equal(transport.turns.length, 1);
});

test("schema agents keep an earlier valid candidate when the final candidate fails validation", async () => {
  const transport = new FakeTransport([
    turn('Accepted: {"answer":"yes"}\nDiscarded later thought: {"answer":"no"}')
  ]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 1
  });

  const result = await runtime.agent("return JSON", { engine: "codex", schema });

  assert.deepEqual(result, { answer: "yes" });
});

test("schema agents keep schema-validation failure behaviour when no candidate validates", async () => {
  const transport = new FakeTransport([
    turn('First: {"answer":"no"}\nSecond: {"answer":"still no"}'),
    turn('["not an object"] then {"answer":"yes"}')
  ]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 2
  });

  const result = await runtime.agent("return JSON", { engine: "codex", schema });

  assert.deepEqual(result, { answer: "yes" });
  assert.match(transport.turns[1]?.prompt ?? "", /A previous attempt failed \(schema-validation\)/);
});

test("schema agents label empty output as empty-output, not invalid-json", async () => {
  // Empty or whitespace-only output is an empty-output failure, not invalid JSON.
  const transport = new FakeTransport([turn(""), turn("  \n"), turn("{\"answer\":\"yes\"}")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 3
  });

  const result = await runtime.agent("return JSON", { engine: "codex", schema });

  assert.deepEqual(result, { answer: "yes" });
  assert.equal(transport.turns.length, 3);
  assert.match(transport.turns[1]?.prompt ?? "", /A previous attempt failed \(empty-output\)/);
  assert.match(transport.turns[2]?.prompt ?? "", /A previous attempt failed \(empty-output\)/);
});

test("a schema-valid scalar answered inside a fence or beneath prose completes the attempt", async () => {
  // Schema-valid scalars may appear inside fences or beneath prose.
  // This test exercises the shared parser through the Codex FakeTransport.
  // A successful null and a failed call both return null, so the record
  // must distinguish them: one complete attempt, no invalid-json failure,
  // and the scalar-line parse route.
  const cases: Array<[string, unknown, JsonSchema]> = [
    ["```json\nnull\n```", null, { type: "null" }],
    ["Here is the value, unchanged:\n\nfalse\n\nThat is the literal boolean `false`.", false, { type: "boolean" }],
    ["```json\n0\n```\n\nThis value is the integer zero.", 0, { type: "integer" }],
    ['Here is the required value:\n\n""\n\nThis is an empty JSON string.', "", { type: "string" }]
  ];
  for (const [text, value, scalarSchema] of cases) {
    const transport = new FakeTransport([turn(text)]);
    const runtime = new EnsembleRuntime({
      transport,
      concurrencyCaps: { codex: 1 },
      defaultTurnTimeoutMs: 1_000,
      defaultMaxAttempts: 2
    });
    const records: RuntimeAgentRecord[] = [];
    runtime.setRunRecorder({
      recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
      recordAgent: async (record) => {
        records.push(structuredClone(record));
      }
    } as RunRecordWriter);

    const result = (await runtime.agent("return the value", { engine: "codex", schema: scalarSchema, identity: true })) as {
      output: unknown;
      failure: unknown;
    };

    assert.deepEqual({ output: result.output, failure: result.failure }, { output: value, failure: null }, text);
    assert.equal(transport.turns.length, 1, `no retry may be spent on a valid answer: ${text}`);
    const settled = records.at(-1);
    assert.equal(settled?.status, "complete", text);
    assert.equal(settled?.parseRoute, "scalar-line", text);
    assert.deepEqual(
      settled?.attempts.map((attempt) => ({ status: attempt.status, failure: attempt.failure })),
      [{ status: "complete", failure: null }],
      text
    );
  }
});

test("Codex invalid_json_schema becomes a distinguishing schema-subset error", async () => {
  const transport = new ErrorTransport(
    appServerErrorFromPayload("turn/start", {
      code: -32602,
      message: "invalid_json_schema",
      data: { code: "invalid_json_schema", detail: "required key missing from properties" }
    })
  );
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 2
  });

  const records: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  // The rejection arrives after the turn was dispatched, so it is the
  // worker's failure and the call resolves null — the distinguishing
  // class and the server's own diagnostic ride the attempt record.
  assert.equal(await runtime.agent("return JSON", {
    engine: "codex",
    schema,
    fallback: [{ engine: "codex", model: "gpt-6-sol" }]
  }), null);
  const failure = records.at(-1)?.attempts.at(-1)?.failure;
  assert.equal(failure?.kind, "CodexSchemaSubsetUnsupportedError");
  assert.match(failure?.message ?? "", /outside Codex's accepted subset or malformed/);
  assert.doesNotMatch(failure?.message ?? "", /turn\/start failed/);
  assert.match(failure?.message ?? "", /-32602/);
  assert.match(failure?.message ?? "", /invalid_json_schema/);
  assert.match(failure?.message ?? "", /required key missing from properties/);
  assert.equal(transport.openedThreads.length, 1);
  const settled = records.at(-1);
  assert.equal(settled?.attempts.length, 1);
  assert.deepEqual(settled?.attempts[0]?.classification, { class: "unclassified", rule: "codex.schema-rejected" });
  assert.equal(settled?.answeredBy, null);
});

test("Codex budget records Codex tokenUsage.last deltas and blocks later Codex calls", async () => {
  const transport = new FakeTransport([turn("ok")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    budgetCeilings: { codex: 5 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 1
  });

  runtime.handleTransportEvent({
    method: "thread/tokenUsage/updated",
    receivedAt: Date.now(),
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      tokenUsage: {
        last: usage(3),
        total: usage(3)
      }
    }
  });
  runtime.handleTransportEvent({
    method: "thread/tokenUsage/updated",
    receivedAt: Date.now(),
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      tokenUsage: {
        last: usage(2),
        total: usage(5)
      }
    }
  });

  assert.equal(runtime.budget.spent("codex"), 5);
  assert.equal(runtime.budget.spent("claude"), 0);
  assert.equal(runtime.budget.remaining("codex"), 0);
  assert.equal(runtime.budget.remaining("claude"), Number.POSITIVE_INFINITY);
  await assert.rejects(() => runtime.agent("blocked", { engine: "codex" }), BudgetExceededError);
});

test("ordinary budget refusals locate the call without admitting a worker", async () => {
  const cases: Array<{ options: Partial<AgentOptions>; currentPhase?: string; admission: string }> = [
    { options: { label: 'review "exports"' }, admission: String.raw`dispatch (label "review \"exports\"")` },
    { options: { phase: "verify" }, admission: 'dispatch (phase "verify")' },
    { options: {}, currentPhase: "build", admission: 'dispatch (phase "build")' },
    {
      options: { label: "review", phase: "verify" }, currentPhase: "build",
      admission: 'dispatch (label "review", phase "verify")'
    },
    {
      options: { label: "review" }, currentPhase: "build",
      admission: 'dispatch (label "review", phase "build")'
    },
    { options: {}, admission: "dispatch" }
  ];
  for (const ceiling of [0, 5]) {
    for (const { options, currentPhase, admission } of cases) {
      const transport = new FakeTransport([]);
      const runtime = new EnsembleRuntime({ transport, budgetCeilings: { codex: ceiling }, defaultMaxAttempts: 1 });
      if (currentPhase !== undefined) runtime.notePhase(currentPhase);
      if (ceiling > 0) {
        runtime.budget.record("codex", {
          threadId: "earlier-thread", turnId: "earlier-turn",
          last: usage(7), total: usage(7), raw: {}
        });
      }
      await assert.rejects(runtime.agent("private prompt", { engine: "codex", ...options }), (error: unknown) => {
        assert.ok(error instanceof BudgetExceededError);
        assert.equal(error.engine, "codex");
        assert.equal(error.total, ceiling);
        assert.equal(error.spent, ceiling === 0 ? 0 : 7);
        const reason = ceiling === 0
          ? "Token budget for codex is 0, which admits no dispatch"
          : "Token budget exhausted for codex: spent 7 of 5 tokens";
        assert.equal(error.message, `${reason}; remaining 0; refused ${admission}`);
        return true;
      });
      assert.deepEqual(transport.openedThreads, []);
      assert.deepEqual(runtime.progress.snapshot().agents, []);
    }
  }
});

test("an active Codex record retains a decode diagnostic without failing its worker", async () => {
  class DecodeFailureTransport extends FakeTransport {
    #runtime: (() => EnsembleRuntime | null) | undefined;

    bind(runtime: () => EnsembleRuntime | null): void {
      this.#runtime = runtime;
    }

    override async runTurn(threadId: string, prompt: string, options: TurnStartOptions): Promise<TurnResult> {
      this.#runtime?.()?.handleTransportEvent({
        method: "transport/decodeFailed",
        receivedAt: Date.now(),
        params: { byteLength: 22, linePrefix: "this is not JSON at all" }
      });
      return await super.runTurn(threadId, prompt, options);
    }
  }

  const transport = new DecodeFailureTransport([turn("worker-ok")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  transport.bind(() => runtime);
  const records: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record: RuntimeAgentRecord) => records.push(structuredClone(record))
  } as unknown as RunRecordWriter);

  assert.equal(await runtime.agent("continue after bad frame", { engine: "codex" }), "worker-ok");
  assert.equal(records.length, 2);
  assert.equal(records[0]?.decodeFailure, null);
  assert.deepEqual(records.at(-1)?.decodeFailure, {
    byteLength: 22,
    linePrefix: "this is not JSON at all"
  });
});

test("the budget is judged at dispatch, not per attempt: exhaustion mid-retry cannot replace the provoking failure", async () => {
  // A transport that fails retryably on every attempt, exhausting the codex
  // ceiling from the *first* attempt's usage — the interleaving that used to
  // surface BudgetExceededError in place of the worker's own failure.
  class OverloadedSpendingTransport implements RuntimeTransport {
    readonly cwd = "/fake/repo";
    attempts = 0;
    #runtime: (() => EnsembleRuntime | null) | undefined;

    bind(runtime: () => EnsembleRuntime | null): void {
      this.#runtime = runtime;
    }

    async openThread(): Promise<string> {
      return "thread-1";
    }

    async runTurn(): Promise<TurnResult> {
      this.attempts += 1;
      // Spend past the ceiling before failing, as a live turn's usage event
      // would arrive before its terminal error notification.
      this.#runtime?.()?.handleTransportEvent({
        method: "thread/tokenUsage/updated",
        receivedAt: Date.now(),
        params: {
          threadId: "thread-1",
          turnId: `turn-${this.attempts}`,
          tokenUsage: { last: usage(10), total: usage(10) }
        }
      });
      throw new AppServerOverloadedError("turn/start", { code: undefined, message: "server overloaded" });
    }

    async close(): Promise<void> {
      return Promise.resolve();
    }
  }

  const transport = new OverloadedSpendingTransport();
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    budgetCeilings: { codex: 5 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 3
  });
  transport.bind(() => runtime);
  const records: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  // The call was dispatched under the ceiling, so it owns its full attempt
  // bound: every attempt runs, and the exhausted transport failure resolves
  // as the call's value with the account on the record.
  assert.equal(await runtime.agent("overloaded", { engine: "codex" }), null);

  assert.equal(transport.attempts, 3);
  const settled = records.at(-1);
  assert.equal(settled?.status, "failed");
  assert.equal(settled?.attempts.length, 3);
  for (const attempt of settled?.attempts ?? []) {
    assert.equal(attempt.failure?.kind, "AppServerOverloadedError");
  }

  // The exhaustion still gates the next call: the ceiling moved from
  // per-attempt re-checking to one dispatch-time judgement, not away. A
  // blocked call is a pre-dispatch rejection — no engine reach, no record.
  await assert.rejects(() => runtime.agent("next call blocked", { engine: "codex" }), BudgetExceededError);
  assert.equal(transport.attempts, 3, "a blocked call must not reach the engine");
  assert.equal(records.at(-1)?.id, settled?.id, "a blocked call writes no agent record");
});

test("the ceiling bounds new dispatches, not the already-dispatched backlog", async () => {
  // Five calls dispatched together under cap 1 while spend is still zero:
  // all five pass the dispatch-time judgement and run to completion even
  // though the first call's spend crosses the ceiling — the documented
  // accepted cost (overshoot bounded by the dispatched backlog). What the
  // ceiling does bound is the next dispatch, which this test pins too.
  // This is the contract from both sides: a builder must not "fix" the
  // overshoot by re-checking at queue-start or per attempt — both
  // placements make the outcome depend on event interleaving.
  class SpendingTransport implements RuntimeTransport {
    readonly cwd = "/fake/repo";
    turns = 0;
    #runtime: (() => EnsembleRuntime | null) | undefined;

    bind(runtime: () => EnsembleRuntime | null): void {
      this.#runtime = runtime;
    }

    async openThread(): Promise<string> {
      return "thread-1";
    }

    async runTurn(): Promise<TurnResult> {
      this.turns += 1;
      this.#runtime?.()?.handleTransportEvent({
        method: "thread/tokenUsage/updated",
        receivedAt: Date.now(),
        params: {
          threadId: "thread-1",
          turnId: `turn-${this.turns}`,
          tokenUsage: { last: usage(10), total: usage(10) }
        }
      });
      return turn(`answer-${this.turns}`);
    }

    async close(): Promise<void> {
      return Promise.resolve();
    }
  }

  const transport = new SpendingTransport();
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    budgetCeilings: { codex: 5 },
    defaultMaxAttempts: 1
  });
  transport.bind(() => runtime);

  const results = await Promise.allSettled(
    Array.from({ length: 5 }, (_, index) => runtime.agent(`fan-out ${index}`, { engine: "codex" }))
  );

  // Every dispatched call ran: overshoot to 50 against a ceiling of 5.
  assert.equal(transport.turns, 5);
  assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 5);
  assert.equal(runtime.budget.spent("codex"), 50);
  // The ceiling's bite is the next dispatch, which never reaches the engine.
  await assert.rejects(() => runtime.agent("sixth call blocked", { engine: "codex" }), BudgetExceededError);
  assert.equal(transport.turns, 5);
});

test("Codex agents pass only turn options that remain configurable", async () => {
  const transport = new FakeTransport([turn("ok")]);
  const runtime = new EnsembleRuntime({
    transport,
    cwd: "/fake/repo",
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 1
  });

  await runtime.agent("read", { engine: "codex" });

  assert.deepEqual(transport.openedThreads, [{ cwd: "/fake/repo", standingInstructions: WORKER_STANDING_INSTRUCTIONS }]);
  // The liveness callback is runtime plumbing on every turn; the remaining
  // options are the configurable surface this test pins.
  const { onFirstOutput, onOutput, onIdentity, onUsage, onContext, ...turnOptions } = transport.turns[0]?.options ?? {};
  assert.ok(onOutput && onIdentity && onUsage && onContext);
  assert.equal(typeof onFirstOutput, "function");
  assert.deepEqual(turnOptions, { timeoutMs: 1_000 });
});

test("a per-call cwd reaches the Codex thread and overrides the run-wide cwd", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-runtime-per-call-cwd-"));
  const transport = new FakeTransport([turn("ok")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });

  try {
    await runtime.agent("read", { engine: "codex", cwd: directory });
    assert.deepEqual(transport.openedThreads, [{ cwd: directory, standingInstructions: WORKER_STANDING_INSTRUCTIONS }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("worktree isolation uses the isolated cwd and records the finished worktree", async () => {
  const transport = new FakeTransport([turn("ok")]);
  const worktreeManager = new FakeWorktreeManager(true);
  const runtime = new EnsembleRuntime({
    transport,
    cwd: "/fake/repo",
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 1,
    worktreeManager
  });
  const events: Array<{ method: string; params: unknown }> = [];
  let recordedWorktree: unknown;
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      recordedWorktree = record.worktree;
    }
  } as RunRecordWriter);
  runtime.onEvent((event) => {
    events.push({ method: event.method, params: event.params });
  });

  const result = await runtime.agent("write", { engine: "codex", isolation: "worktree" });

  assert.equal(result, "ok");
  assert.deepEqual(transport.openedThreads, [
    {
      cwd: "/fake/worktree-1",
      standingInstructions: WORKER_STANDING_INSTRUCTIONS
    }
  ]);
  const { onFirstOutput, onTranscriptEvent, onOutput, onIdentity, onUsage, onContext, ...turnOptions } = transport.turns[0]?.options ?? {};
  assert.ok(onOutput && onIdentity && onUsage && onContext);
  assert.equal(typeof onFirstOutput, "function");
  assert.equal(typeof onTranscriptEvent, "function");
  assert.deepEqual(turnOptions, { timeoutMs: 1_000 });
  assert.deepEqual(runtime.worktrees, [
    {
      path: "/fake/worktree-1",
      branch: "ensemble-workflows/fake-1",
      baseCommit: "fake-base-1",
      state: "committed",
      tipCommit: "fake-base-1-tip",
      changed: true,
      removed: false,
      madeBy: { agentId: 1, label: null, engine: "codex", model: null, attempt: 1 },
      answeredBy: { agentId: 1, label: null, engine: "codex", model: null, attempt: 1 }
    }
  ]);
  assert.deepEqual(worktreeManager.finished, [
    { path: "/fake/worktree-1", branch: "ensemble-workflows/fake-1", baseCommit: "fake-base-1" }
  ]);
  assert.deepEqual(worktreeManager.createdFrom, ["/fake/repo"]);
  assert.deepEqual(recordedWorktree, {
    branch: "ensemble-workflows/fake-1",
    baseCommit: "fake-base-1",
    state: "committed",
    tipCommit: "fake-base-1-tip",
    changed: true,
    removed: false
  });
  assert.deepEqual(events, [
    {
      method: "worktree/finished",
      params: {
        path: "/fake/worktree-1",
        branch: "ensemble-workflows/fake-1",
        tipCommit: "fake-base-1-tip",
        state: "committed",
        changed: true,
        removed: false,
        madeBy: { agentId: 1, label: null, engine: "codex", model: null, attempt: 1 },
        answeredBy: { agentId: 1, label: null, engine: "codex", model: null, attempt: 1 }
      }
    }
  ]);
});

test("a held session publishes its worktree state only when the session closes", async () => {
  const worktreeManager = new FakeWorktreeManager(true);
  const runtime = new EnsembleRuntime({
    transport: new FakeTransport([turn("first"), turn("second")]),
    cwd: "/fake/repo",
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1,
    worktreeManager
  });
  const events: Array<{ method: string; params: unknown }> = [];
  runtime.onEvent((event) => {
    if (event.method === "worktree/finished") {
      events.push({ method: event.method, params: event.params });
    }
  });
  const session = runtime.createWorkerSession({ engine: "codex", isolation: "worktree" });
  try {
    assert.equal(await session.send("first turn"), "first");
    assert.equal(await session.send("second turn"), "second");
    assert.deepEqual(events, []);
    assert.equal(runtime.worktrees.length, 0);
    await session.close();
    assert.equal(runtime.worktrees[0]?.state, "committed");
    assert.deepEqual(events, [{
      method: "worktree/finished",
      params: {
        path: "/fake/worktree-1",
        branch: "ensemble-workflows/fake-1",
        tipCommit: "fake-base-1-tip",
        state: "committed",
        changed: true,
        removed: false,
        madeBy: { agentId: 1, label: null, engine: "codex", model: null, attempt: 1 },
        answeredBy: { agentId: 2, label: null, engine: "codex", model: null, attempt: 1 }
      }
    }]);
    await session.close();
    assert.equal(events.length, 1);
  } finally {
    await runtime.close();
  }
});

test("one worktree stays open across every retry in one agent call", async () => {
  const transport = new FakeTransport([turn("not json"), turn("{\"answer\":\"no\"}"), turn("{\"answer\":\"yes\"}")]);
  const worktreeManager = new FakeWorktreeManager(true);
  const runtime = new EnsembleRuntime({
    transport,
    cwd: "/fake/repo",
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 3,
    worktreeManager
  });

  const result = await runtime.agent("return JSON", {
    engine: "codex",
    schema,
    isolation: "worktree"
  });

  assert.deepEqual(result, { answer: "yes" });
  assert.deepEqual(worktreeManager.createdFrom, ["/fake/repo"]);
  assert.equal(worktreeManager.finished.length, 1);
  assert.deepEqual(transport.openedThreads, [
    { cwd: "/fake/worktree-1", standingInstructions: WORKER_STANDING_INSTRUCTIONS },
    { cwd: "/fake/worktree-1", standingInstructions: WORKER_STANDING_INSTRUCTIONS },
    { cwd: "/fake/worktree-1", standingInstructions: WORKER_STANDING_INSTRUCTIONS }
  ]);
});

test("a failed worker still finishes and records its changed worktree", async () => {
  const transport = new ErrorTransport(new Error("worker failed after commit"));
  const worktreeManager = new FakeWorktreeManager(true);
  const records: unknown[] = [];
  const runtime = new EnsembleRuntime({
    transport,
    cwd: "/fake/repo",
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1,
    worktreeManager
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(record);
    }
  } as RunRecordWriter);

  assert.equal(await runtime.agent("commit then fail", { engine: "codex", isolation: "worktree" }), null);

  assert.equal(worktreeManager.finished.length, 1);
  assert.equal(runtime.worktrees[0]?.changed, true);
  assert.deepEqual((records.at(-1) as { worktree: unknown }).worktree, {
    branch: "ensemble-workflows/fake-1",
    baseCommit: "fake-base-1",
    state: "committed",
    tipCommit: "fake-base-1-tip",
    changed: true,
    removed: false
  });
});

test("a missing worktree path remains discoverable and reports its finalisation failure", async () => {
  const worktree = {
    path: "/missing/fake-worktree",
    branch: "ensemble-workflows/missing-worktree",
    baseCommit: "missing-base"
  };
  const finalisationError = new Error(`git status failed in ${worktree.path}: ENOENT`);
  const worktreeManager = new FailingWorktreeManager(worktree, finalisationError);
  const records: RuntimeAgentRecord[] = [];
  const events: Array<{ method: string; params: Record<string, unknown> }> = [];
  const runtime = new EnsembleRuntime({
    transport: new FakeTransport([turn("committed")]),
    cwd: "/fake/repo",
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1,
    worktreeManager
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);
  runtime.onEvent((event) => {
    if (event.method === "worktree/finalisationFailed") {
      events.push({ method: event.method, params: event.params });
    }
  });

  // The worker answered; its placement's finalisation failed after the
  // fact. That failure settles the dispatched leg as a value, with the
  // finalisation error as the record's account and the event still raised.
  assert.equal(await runtime.agent("commit before removing the worktree path", { engine: "codex", isolation: "worktree" }), null);

  assert.deepEqual(records.at(-1)?.terminationCause, {
    kind: "Error",
    message: finalisationError.message
  });
  assert.deepEqual(worktreeManager.finished, [worktree]);
  assert.deepEqual(runtime.worktrees, [
    { ...worktree, state: "unknown", tipCommit: null, changed: true, removed: false,
      madeBy: { agentId: 1, label: null, engine: "codex", model: null, attempt: 1 }, answeredBy: null }
  ]);
  assert.deepEqual(records.at(-1)?.worktree, {
    branch: worktree.branch,
    baseCommit: worktree.baseCommit,
    state: "unknown",
    tipCommit: null,
    changed: true,
    removed: false
  });
  assert.deepEqual(events, [
    {
      method: "worktree/finalisationFailed",
      params: {
        agentId: 1,
        path: worktree.path,
        branch: worktree.branch,
        message: finalisationError.message,
        madeBy: { agentId: 1, label: null, engine: "codex", model: null, attempt: 1 },
        answeredBy: null
      }
    }
  ]);
});

test("a worker error remains primary when worktree finalisation also fails", async () => {
  const worktree = {
    path: "/fake/failed-worktree",
    branch: "ensemble-workflows/failed-worktree",
    baseCommit: "failed-base"
  };
  const workerError = new Error("worker failed after commit");
  const finalisationError = new Error("manager failed while inspecting the worktree");
  const worktreeManager = new FailingWorktreeManager(worktree, finalisationError);
  const records: RuntimeAgentRecord[] = [];
  const events: Array<{ method: string; message: unknown }> = [];
  const runtime = new EnsembleRuntime({
    transport: new ErrorTransport(workerError),
    cwd: "/fake/repo",
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1,
    worktreeManager
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);
  runtime.onEvent((event) => {
    if (event.method === "worktree/finalisationFailed") {
      events.push({ method: event.method, message: event.params.message });
    }
  });

  assert.equal(await runtime.agent("commit then fail", { engine: "codex", isolation: "worktree" }), null);

  // The worker's own failure is the attempt's account; the finalisation
  // failure that followed is reported as its event, not promoted over it.
  assert.equal(records.at(-1)?.attempts.at(-1)?.failure?.message, workerError.message);
  assert.deepEqual(runtime.worktrees, [
    { ...worktree, state: "unknown", tipCommit: null, changed: true, removed: false,
      madeBy: { agentId: 1, label: null, engine: "codex", model: null, attempt: 1 }, answeredBy: null }
  ]);
  assert.equal(records.at(-1)?.worktree?.branch, worktree.branch);
  assert.deepEqual(events, [
    {
      method: "worktree/finalisationFailed",
      message: finalisationError.message
    }
  ]);
});

test("placement closes a worktree when invocation option validation rejects the call", async () => {
  const transport = new FakeTransport([]);
  const worktreeManager = new FakeWorktreeManager(false);
  const runtime = new EnsembleRuntime({
    transport,
    cwd: "/fake/repo",
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1,
    worktreeManager
  });

  // An engine that refuses the call as the invocation is created — after
  // the placement opened, before any worker spawned — must still see its
  // worktree finalised.
  const refusing: EngineAdapter = {
    name: "codex",
    concurrency: 1,
    schedule: async (task) => task(),
    createInvocation: () => {
      throw new InvalidAgentOptionValueError("effort", "sideways", "a canonical level");
    },
    close: async () => undefined
  };
  const refusingRuntime = new EnsembleRuntime({
    engines: new EngineRegistry([refusing]),
    cwd: "/fake/repo",
    defaultMaxAttempts: 1,
    worktreeManager
  });

  await assert.rejects(
    () =>
      refusingRuntime.agent("never starts", {
        engine: "codex",
        isolation: "worktree"
      }),
    InvalidAgentOptionValueError
  );

  assert.equal(transport.openedThreads.length, 0);
  assert.equal(worktreeManager.finished.length, 1);
  assert.equal(refusingRuntime.worktrees[0]?.removed, true);
  void runtime;
});

test("invocation shutdown completes before worktree finalisation", async () => {
  const order: string[] = [];
  const worktreeManager: WorktreeIsolationManager = {
    create: async () => ({
      path: "/fake/ordered-worktree",
      branch: "ensemble-workflows/ordered",
      baseCommit: "ordered-base"
    }),
    finish: async (worktree) => {
      order.push("worktree-finish");
      return { ...worktree, state: "unchanged", tipCommit: worktree.baseCommit, changed: false, removed: true };
    }
  };
  const engine: EngineAdapter = {
    name: "claude",
    concurrency: 1,
    schedule: async (task) => task(),
    createInvocation: () => ({
      runAttempt: async () => {
        order.push("attempt");
        return turn("ok");
      },
      close: async () => {
        order.push("invocation-close");
      }
    }),
    close: async () => undefined
  };
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([engine]),
    cwd: "/fake/repo",
    defaultMaxAttempts: 1,
    worktreeManager
  });

  await runtime.agent("read", { engine: "claude", isolation: "worktree" });

  assert.deepEqual(order, ["attempt", "invocation-close", "worktree-finish"]);
});

test("non-git cwd under isolation fails loudly before spawning and escapes parallel", async () => {
  const nonGitCwd = await mkdtemp(path.join(tmpdir(), "ensemble-runtime-non-git-"));
  const transport = new FakeTransport([]);
  const runtime = new EnsembleRuntime({
    transport,
    cwd: "/fake/repo",
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });

  try {
    await assert.rejects(
      () =>
        parallel(
          [() => runtime.agent("never starts", { engine: "codex", cwd: nonGitCwd, isolation: "worktree" })],
          () => undefined
        ),
      WorktreePlacementRejectedError
    );
    assert.equal(transport.openedThreads.length, 0);
    assert.equal(runtime.worktrees.length, 0);
  } finally {
    await rm(nonGitCwd, { recursive: true, force: true });
  }
});

for (const held of [false, true]) {
  for (const identity of [false, true]) {
    test(`a worktree that could not be made escapes both combinators and is recorded (${held ? "session" : "agent"}, identity ${identity})`, async () => {
      const left = { path: "/fake/half-made", branch: "ensemble-workflows/half-made", baseCommit: "base" };
      const failures: Array<{ thrown: unknown; message: string; left: boolean }> = [
        {
          thrown: new WorktreeCreationError("git worktree add failed", { worktree: left, remains: "the branch half-made", unseen: null }),
          message: "git worktree add failed; left behind: the branch half-made",
          left: true
        },
        { thrown: new Error("the disk is full"), message: "the disk is full", left: false },
        { thrown: "no reason", message: "no reason", left: false }
      ];
      for (const failure of failures) {
        for (const combinator of ["parallel", "pipeline"]) {
          const transport = new FakeTransport([]);
          const runtime = new EnsembleRuntime({
            transport,
            defaultMaxAttempts: 2,
            worktreeManager: {
              create: async () => { throw failure.thrown; },
              finish: async () => { throw new Error("no worktree was created"); }
            }
          });
          const call = (): Promise<unknown> => held
            ? runtime.createWorkerSession({ engine: "codex", isolation: "worktree", identity }).send("work")
            : runtime.agent("work", { engine: "codex", isolation: "worktree", identity });
          try {
            await assert.rejects(
              combinator === "parallel" ? parallel([call], () => undefined) : pipeline(["item"], [call], () => undefined),
              (error: unknown) => {
                assert.ok(error instanceof WorktreeCreationError);
                assert.equal(error.message, failure.message);
                return true;
              }
            );
            const record = runtime.lastAgentRecord()!;
            assert.equal(record.status, "failed");
            assert.deepEqual(record.terminationCause, { kind: "WorktreeCreationError", message: failure.message });
            assert.deepEqual(record.attempts, []);
            assert.deepEqual(record.worktree, failure.left
              ? { branch: left.branch, baseCommit: "base", state: "unknown", tipCommit: null, changed: true, removed: false }
              : null);
            assert.deepEqual(runtime.worktrees.map((worktree) => worktree.path), failure.left ? [left.path] : []);
            assert.equal(transport.openedThreads.length, 0);
          } finally {
            await runtime.close();
          }
        }
      }
    });
  }
}

test("removed and unrecognised options fail before a Codex thread opens", async () => {
  const transport = new FakeTransport([turn("unused")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 1
  });

  const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
    prompt: string,
    options: Record<string, unknown>
  ) => Promise<unknown>;
  await assert.rejects(() => unsafeAgent("removed", { engine: "codex", sandbox: "read-only" }), /sandbox.*was removed/);
  await assert.rejects(() => unsafeAgent("typo", { engine: "codex", maxAttemps: 2 }), /Unrecognised.*maxAttemps/);
  assert.equal(transport.openedThreads.length, 0);
  assert.equal(transport.turns.length, 0);
});

test("invalid prompts and missing per-call cwd reject before a Codex thread opens", async () => {
  for (const prompt of [123, "", " \t\n "]) {
    const transport = new FakeTransport([turn("unused")]);
    const runtime = new EnsembleRuntime({ transport, defaultMaxAttempts: 1 });
    const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
      prompt: unknown,
      options: Record<string, unknown>
    ) => Promise<unknown>;

    await assert.rejects(
      () => unsafeAgent(prompt, { engine: "codex" }),
      (error: unknown) => {
        assert.ok(error instanceof AgentPromptRejectedError);
        assert.match(error.message, prompt === 123 ? /must be a string, got number/ : /must be a non-empty string/);
        return true;
      }
    );
    assert.equal(transport.openedThreads.length, 0);
    assert.equal(transport.turns.length, 0);
  }

  const transport = new FakeTransport([turn("unused")]);
  const runtime = new EnsembleRuntime({ transport, defaultMaxAttempts: 1 });
  await assert.rejects(
    () => runtime.agent("never starts", { engine: "codex", cwd: "this-directory-does-not-exist" }),
    AgentCwdRejectedError
  );
  assert.equal(transport.openedThreads.length, 0);
  assert.equal(transport.turns.length, 0);
});

test("a cwd that refuses to describe itself is rejected by name, not by its own throw", async () => {
  const transport = new FakeTransport([turn("unused")]);
  const runtime = new EnsembleRuntime({ transport, defaultMaxAttempts: 1 });
  const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
    prompt: string,
    options: Record<string, unknown>
  ) => Promise<unknown>;

  // Every trap throws a plain object, so the value refuses both routes the
  // rejection message could take to describe it (`JSON.stringify` enumerates
  // its keys; `String` asks it for a primitive). Untyped, `cwd` reaches
  // `path.resolve` inside the placement check and this bare object comes back
  // out of agent() in place of any rejection — undescribable to the operator
  // and to the archive's terminal error alike.
  const opaque = { reason: "not an Error and describes nothing" };
  const undescribableCwd = new Proxy(
    {},
    {
      ownKeys() {
        throw opaque;
      },
      getOwnPropertyDescriptor() {
        throw opaque;
      },
      get() {
        throw opaque;
      }
    }
  );

  await assert.rejects(
    () => unsafeAgent("never starts", { engine: "codex", cwd: undescribableCwd }),
    (error: unknown) => {
      assert.ok(error instanceof AgentOptionRejectedError);
      assert.match(error.message, /option "cwd"/);
      assert.match(error.message, /expected a string path/);
      // The message had to be built over a value that throws from both
      // description routes; a formatter that let that throw escape would
      // destroy the very rejection it was describing.
      assert.match(error.message, /cannot be described/);
      return true;
    }
  );
  assert.equal(transport.openedThreads.length, 0);
  assert.equal(transport.turns.length, 0);
});

test("a cwd whose property access throws is rejected by name, not by the author's own error", async () => {
  const transport = new FakeTransport([turn("unused")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
    prompt: string,
    options: Record<string, unknown>
  ) => Promise<unknown>;

  // The reproduction as it actually occurs: not a hostile *value* but an
  // options object that refuses the read. Nothing downstream checks `cwd`
  // before using it, so without a named rejection this error escapes from
  // inside the placement check as the call's entire outcome — naming no
  // option, and reaching the operator and the archive's terminal error as
  // whatever the workflow's object chose to raise.
  const options: Record<string, unknown> = { engine: "codex" };
  const refusal = new Error("cwd getter witness");
  Object.defineProperty(options, "cwd", {
    enumerable: true,
    get() {
      throw refusal;
    }
  });

  await assert.rejects(
    () => unsafeAgent("never starts", options),
    (error: unknown) => {
      assert.ok(error instanceof AgentOptionRejectedError);
      assert.match(error.message, /option "cwd"/);
      assert.match(error.message, /reading its value threw/);
      assert.match(error.message, /expected a string path/);
      assert.equal((error as Error).cause, refusal);
      return true;
    }
  );
  assert.equal(transport.openedThreads.length, 0);
  assert.equal(transport.turns.length, 0);
});

test("a cwd is read once, so it cannot answer differently after the call is admitted", async () => {
  const transport = new FakeTransport([turn("done")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 1
  });
  const records: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);
  const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
    prompt: string,
    options: Record<string, unknown>
  ) => Promise<unknown>;

  // The harder half of the reported route: an accessor that answers once and
  // refuses afterwards. A value read afresh at each use is judged on the
  // first answer and used on a later one, and the later refusal lands
  // wherever the next read happens to be — the placement check before the
  // record is written, or the placement that opens after it, so the call
  // dies with no agent record while the run's manifest still seals cleanly.
  let reads = 0;
  const options: Record<string, unknown> = { engine: "codex" };
  Object.defineProperty(options, "cwd", {
    enumerable: true,
    get() {
      reads += 1;
      if (reads > 1) {
        throw new Error("cwd getter witness");
      }
      return ".";
    }
  });

  const output = await unsafeAgent("runs to completion", options);

  assert.equal(output, "done");
  assert.equal(reads, 1);
  assert.equal(transport.turns.length, 1);
  assert.equal(records.at(-1)?.resolvedCwd, path.resolve("."));
  assert.equal(records.at(-1)?.status, "complete");
});

test("a cwd snapshot preserves other options supplied by a Proxy get trap", async () => {
  const transport = new FakeTransport([turn("done")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
    prompt: string,
    options: Record<string, unknown>
  ) => Promise<unknown>;

  let cwdReads = 0;
  const options = new Proxy<Record<string, unknown>>(
    {},
    {
      get(_target, property) {
        if (property === "cwd") {
          cwdReads += 1;
          if (cwdReads > 1) throw new Error("second cwd read escaped the snapshot");
          return ".";
        }
        if (property === "engine") return "codex";
        if (property === "timeoutMs") return 1_234;
        return undefined;
      }
    }
  );

  assert.equal(await unsafeAgent("runs to completion", options), "done");
  assert.equal(cwdReads, 1);
  assert.equal(transport.turns.length, 1);
  assert.equal(transport.turns[0]?.options.timeoutMs, 1_234);
});

test("an inherited cwd getter that first returns undefined cannot throw after its snapshot", async () => {
  const transport = new FakeTransport([turn("done")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
    prompt: string,
    options: Record<string, unknown>
  ) => Promise<unknown>;

  let reads = 0;
  const options = Object.create({
    get cwd() {
      reads += 1;
      if (reads > 1) throw new Error("second inherited cwd read escaped the snapshot");
      return undefined;
    }
  }) as Record<string, unknown>;
  options.engine = "codex";

  assert.equal(await unsafeAgent("runs to completion", options), "done");
  assert.equal(reads, 1);
  assert.equal(transport.turns.length, 1);
});

test("an inherited cwd getter that later returns a path cannot alter its undefined snapshot", async () => {
  const transport = new FakeTransport([turn("done")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
    prompt: string,
    options: Record<string, unknown>
  ) => Promise<unknown>;

  let reads = 0;
  const options = Object.create({
    get cwd() {
      reads += 1;
      return reads === 1 ? undefined : ".";
    }
  }) as Record<string, unknown>;
  options.engine = "codex";

  assert.equal(await unsafeAgent("runs to completion", options), "done");
  assert.equal(reads, 1);
  assert.equal(transport.turns.length, 1);
});

test("a Proxy cannot use cwd membership to return a live options object after its snapshot", async () => {
  const transport = new FakeTransport([turn("done")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
    prompt: string,
    options: Record<string, unknown>
  ) => Promise<unknown>;

  let cwdReads = 0;
  let cwdMembershipChecks = 0;
  const options = new Proxy<Record<string, unknown>>(
    { engine: "codex", cwd: "." },
    {
      get(target, property, receiver) {
        if (property === "cwd") {
          cwdReads += 1;
          if (cwdReads > 1) throw new Error("second cwd read escaped the snapshot");
        }
        return Reflect.get(target, property, receiver);
      },
      has(target, property) {
        if (property === "cwd") {
          cwdMembershipChecks += 1;
          return false;
        }
        return Reflect.has(target, property);
      }
    }
  );

  assert.equal(await unsafeAgent("runs to completion", options), "done");
  assert.equal(cwdReads, 1);
  assert.equal(cwdMembershipChecks, 0);
  assert.equal(transport.turns.length, 1);
});

test("a throwing Proxy cwd membership trap cannot escape the cwd snapshot", async () => {
  const transport = new FakeTransport([turn("done")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
    prompt: string,
    options: Record<string, unknown>
  ) => Promise<unknown>;

  const membershipRefusal = new Error("cwd membership witness");
  const options = new Proxy<Record<string, unknown>>(
    { engine: "codex", cwd: "." },
    {
      has(target, property) {
        if (property === "cwd") throw membershipRefusal;
        return Reflect.has(target, property);
      }
    }
  );

  assert.equal(await unsafeAgent("runs to completion", options), "done");
  assert.equal(transport.turns.length, 1);
});

test("an invalid isolation value fails before a Codex thread opens", async () => {
  const transport = new FakeTransport([turn("unused")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
    prompt: string,
    options: Record<string, unknown>
  ) => Promise<unknown>;

  await assert.rejects(
    () => unsafeAgent("never starts", { engine: "codex", isolation: "wroktree" }),
    (error: unknown) => {
      assert.ok(error instanceof AgentOptionRejectedError);
      assert.match(error.message, /option "isolation"/);
      assert.match(error.message, /value "wroktree"/);
      return true;
    }
  );
  assert.equal(transport.openedThreads.length, 0);
  assert.equal(transport.turns.length, 0);
});

test("invalid timeoutMs values fail before a Codex thread opens", async () => {
  for (const timeoutMs of [0, -1, 1.5, 2_147_483_648]) {
    const transport = new FakeTransport([turn("unused")]);
    const runtime = new EnsembleRuntime({
      transport,
      concurrencyCaps: { codex: 1 },
      defaultMaxAttempts: 1
    });
    const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
      prompt: string,
      options: Record<string, unknown>
    ) => Promise<unknown>;

    await assert.rejects(
      () => unsafeAgent("never starts", { engine: "codex", timeoutMs }),
      (error: unknown) => {
        assert.ok(error instanceof AgentOptionRejectedError);
        assert.match(error.message, /option "timeoutMs"/);
        assert.match(error.message, new RegExp(`value ${timeoutMs}`));
        return true;
      }
    );
    assert.equal(transport.openedThreads.length, 0);
    assert.equal(transport.turns.length, 0);
  }
});

test("invalid maxAttempts values fail before a Codex thread opens", async () => {
  for (const maxAttempts of [0, -1, 1.5]) {
    const transport = new FakeTransport([turn("unused")]);
    const runtime = new EnsembleRuntime({
      transport,
      concurrencyCaps: { codex: 1 },
      defaultMaxAttempts: 1
    });
    const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
      prompt: string,
      options: Record<string, unknown>
    ) => Promise<unknown>;

    await assert.rejects(
      () => unsafeAgent("never starts", { engine: "codex", maxAttempts }),
      (error: unknown) => {
        assert.ok(error instanceof AgentOptionRejectedError);
        assert.match(error.message, /option "maxAttempts"/);
        assert.match(error.message, new RegExp(`value ${maxAttempts}`));
        return true;
      }
    );
    assert.equal(transport.openedThreads.length, 0);
    assert.equal(transport.turns.length, 0);
  }
});

test("agent requires an explicit engine", async () => {
  const transport = new FakeTransport([turn("ok")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 1
  });

  const unsafeAgent = runtime.agent as (prompt: string, options: Partial<AgentOptions>) => Promise<unknown>;

  await assert.rejects(() => unsafeAgent.call(runtime, "read", {}), MissingEngineError);
  assert.equal(transport.turns.length, 0);
});

test("per-turn timeout is unbounded when neither a default nor a per-call timeout is set", async () => {
  const transport = new FakeTransport([turn("ok")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });

  await runtime.agent("read", { engine: "codex" });

  assert.equal(transport.turns.length, 1);
  // No timeoutMs reaches the engine → the turn runs unbounded (no per-turn deadline).
  assert.equal(transport.turns[0]?.options.timeoutMs, undefined);
});

test("an explicit per-call timeoutMs is passed through to the engine turn", async () => {
  const transport = new FakeTransport([turn("ok")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });

  await runtime.agent("read", { engine: "codex", timeoutMs: 1_234 });

  assert.equal(transport.turns[0]?.options.timeoutMs, 1_234);
});

test("defaultTurnTimeoutMs applies as the per-turn timeout when no per-call timeout is set", async () => {
  const transport = new FakeTransport([turn("ok")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 5_000,
    defaultMaxAttempts: 1
  });

  await runtime.agent("read", { engine: "codex" });

  assert.equal(transport.turns[0]?.options.timeoutMs, 5_000);
});

test("Codex retries carry the previous failure back to the worker", async () => {
  const transport = new FakeTransport([turn("not json"), turn("{\"answer\":\"yes\"}")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 2
  });

  const result = await runtime.agent("return JSON", { engine: "codex", schema });

  assert.deepEqual(result, { answer: "yes" });
  assert.equal(transport.turns.length, 2);
  assert.equal(transport.turns[0]?.prompt, "return JSON");
  assert.match(transport.turns[1]?.prompt ?? "", /A previous attempt failed \(invalid-json\)/);
});

test("a schema that does not compile fails before any worker spawns", async () => {
  const transport = new FakeTransport([turn("never reached")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });

  await assert.rejects(
    () =>
      runtime.agent("return JSON", {
        engine: "codex",
        schema: { type: "object", properties: { a: { type: "not-a-type" } } }
      }),
    (error: unknown) => {
      assert.ok(error instanceof InvalidAgentSchemaError);
      assert.match(error.message, /does not compile/);
      return true;
    }
  );
  assert.equal(transport.openedThreads.length, 0);
});

test("an agent's record exists from dispatch, in-progress with prompt and resolved options", async () => {
  // The contract: recording intent before delivery, so a worker that dies
  // uncleanly still leaves evidence it was asked. The first write must land
  // before the engine runs and already carry the prompt and the options as
  // resolved (defaults applied), not as authored.
  const records: Array<{ status: string; prompt: string; options: { timeoutMs: number | null; maxAttempts: number } }> = [];
  const runtime = new EnsembleRuntime({
    transport: new FakeTransport([turn("ok")]),
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 1_000,
    defaultMaxAttempts: 3
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  await runtime.agent("what was asked", { engine: "codex", maxAttempts: 2 });

  assert.equal(records.length, 2);
  assert.equal(records[0]?.status, "in-progress");
  assert.equal(records[0]?.prompt, "what was asked");
  // maxAttempts as authored per call; timeoutMs resolved from the runtime default.
  assert.deepEqual(records[0]?.options, { timeoutMs: 1_000, maxAttempts: 2 });
  assert.equal(records.at(-1)?.status, "complete");
  assert.equal(records.at(-1)?.prompt, "what was asked");
});

test("an unpinned answer names the engine-reported model, not an absent request pin", async () => {
  for (const engine of ["codex", "claude"] as const) {
    const model = engine === "codex" ? "gpt-served" : "claude-served";
    const worker = new ChainEngine(engine, [async () => ({ ...turn("answered"), resolvedModel: model })]);
    const { runtime, records } = chainRuntime([worker], 1);

    assert.equal(await runtime.agent("work", { engine }), "answered");
    const settled = records.at(-1)!;
    assert.equal(settled.model, null);
    assert.equal(settled.resolvedModel, model);
    assert.deepEqual(settled.answeredBy, { entry: -1, engine, model });
    await runtime.close();
  }
});

test("an answer with no served-model report does not claim its requested pin", async () => {
  const worker = new ChainEngine("codex", [answers("answered")]);
  const { runtime, records } = chainRuntime([worker], 1);

  assert.equal(await runtime.agent("work", { engine: "codex", model: "gpt-requested" }), "answered");
  const settled = records.at(-1)!;
  assert.equal(settled.model, "gpt-requested");
  assert.equal(settled.attempts[0]?.resolvedModel, null);
  assert.deepEqual(settled.answeredBy, { entry: -1, engine: "codex", model: null });
  await runtime.close();
});

test("each held turn's attempt retains the worker's observed model", async () => {
  const model = "gpt-served";
  const transport = new FakeTransport([
    { ...turn("first"), resolvedModel: model },
    turn("second"),
    turn("third")
  ]);
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 1 });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);
  const session = runtime.createWorkerSession({ engine: "codex" });

  for (const prompt of ["first", "second", "third"]) {
    assert.equal(await session.send(prompt), prompt);
  }

  const settled = records.filter((record) => record.status === "complete");
  assert.equal(transport.openedThreads.length, 1);
  assert.deepEqual(settled.map((record) => record.session?.turn), [1, 2, 3]);
  assert.deepEqual(settled.map((record) => record.attempts[0]?.resolvedModel), [model, model, model]);
  assert.deepEqual(settled.map((record) => record.answeredBy?.model), [model, model, model]);
  await session.close();
  await runtime.close();
});

test("a held correction keeps the served model reported by its rejected first answer", async () => {
  const transport = new FakeTransport([
    { ...turn('{"answer":"no"}'), resolvedModel: "gpt-served" },
    turn('{"answer":"yes"}')
  ]);
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 2 });
  runtime.setRunRecorder({ recordAgent: async (record) => { records.push(structuredClone(record)); } } as RunRecordWriter);
  const session = runtime.createWorkerSession({ engine: "codex" });
  assert.deepEqual(await session.send("answer", { schema }), { answer: "yes" });
  const settled = records.at(-1)!;
  assert.deepEqual(settled.attempts.map((attempt) => attempt.resolvedModel), ["gpt-served", "gpt-served"]);
  assert.deepEqual(settled.answeredBy, { entry: -1, engine: "codex", model: "gpt-served" });
  await session.close();
  await runtime.close();
});

test("failed and empty held corrections retain the first attempt's served model", async () => {
  for (const correction of ['{"answer":"no"}', ""]) {
    const transport = new FakeTransport([
      { ...turn('{"answer":"no"}'), resolvedModel: "gpt-served" },
      turn(correction)
    ]);
    const records: RuntimeAgentRecord[] = [];
    const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 2 });
    runtime.setRunRecorder({ recordAgent: async (record) => { records.push(structuredClone(record)); } } as RunRecordWriter);
    const session = runtime.createWorkerSession({ engine: "codex" });
    assert.equal(await session.send("answer", { schema }), null);
    const settled = records.at(-1)!;
    assert.equal(settled.status, "failed");
    assert.deepEqual(settled.attempts.map((attempt) => attempt.status), ["failed", "failed"]);
    assert.deepEqual(settled.attempts.map((attempt) => attempt.resolvedModel), ["gpt-served", "gpt-served"]);
    await session.close();
    await runtime.close();
  }
});

test("a worker inherits the current phase unless its call declares another", async () => {
  const { runtime, records } = chainRuntime([new ChainEngine("codex", [answers("before"), answers("one"), answers("two"), answers("override")])], 1);
  await runtime.agent("before", { engine: "codex" });
  runtime.notePhase("First response");
  assert.deepEqual(await runtime.agent("one", { engine: "codex", identity: true }), {
    label: null, phase: "First response", output: "one", failure: null,
    answeredBy: { engine: "codex", model: null, family: null }
  });
  await runtime.agent("two", { engine: "codex" });
  await runtime.agent("override", { engine: "codex", phase: "Review" });
  const phases = records.filter((record) => record.status === "complete").map((record) => record.phase);
  assert.deepEqual(phases, [null, "First response", "First response", "Review"]);
  assert.deepEqual(records.filter((record) => record.status === "in-progress").map((record) => record.phase), phases);
  await runtime.close();
});

test("a held turn that answered empty acquires no served-model claim", async () => {
  // The carry-forward is for answers from the observed worker; an empty
  // answer produced nothing to attribute to it, and the carry resumes on the
  // next real answer.
  const model = "gpt-served";
  const transport = new FakeTransport([
    { ...turn("first"), resolvedModel: model },
    turn(""),
    turn("third")
  ]);
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 1 });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);
  const session = runtime.createWorkerSession({ engine: "codex" });

  assert.equal(await session.send("first"), "first");
  assert.equal(await session.send("second"), null);
  assert.equal(await session.send("third"), "third");

  const settled = [1, 2, 3].map((turnNumber) => records.filter((record) => record.session?.turn === turnNumber).at(-1)!);
  assert.deepEqual(settled.map((record) => record.attempts[0]?.resolvedModel), [model, null, model]);
  assert.deepEqual(settled.map((record) => record.answeredBy?.model ?? null), [model, null, model]);
  await session.close();
  await runtime.close();
});

test("a worker that dies uncleanly leaves its dispatch-time record", async () => {
  const records: Array<{ status: string; prompt: string }> = [];
  const runtime = new EnsembleRuntime({
    transport: new ErrorTransport(new Error("engine fell over")),
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  assert.equal(await runtime.agent("doomed prompt", { engine: "codex" }), null);

  // Even with the settlement write present, the dispatch-time write is the
  // evidence a crash-before-settlement scenario relies on: it must be the
  // in-progress record carrying the prompt.
  assert.equal(records[0]?.status, "in-progress");
  assert.equal(records[0]?.prompt, "doomed prompt");
  assert.equal(records.at(-1)?.status, "failed");
});

test("a recorded Codex failure serialises its observed app-server diagnostic", async () => {
  const records: RuntimeAgentRecord[] = [];
  const error = appServerErrorFromPayload("turn/start", {
    code: -32001,
    message: "backpressure from fixture",
    data: { queue: "saturated" }
  });
  const runtime = new EnsembleRuntime({
    transport: new ErrorTransport(error),
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  assert.equal(await runtime.agent("record the engine cause", { engine: "codex" }), null);

  assert.deepEqual(records.at(-1)?.attempts.at(-1)?.appServerDiagnostic, {
    code: -32001,
    httpStatusCode: null,
    message: "backpressure from fixture",
    payload: '{"queue":"saturated"}'
  });
});

test("terminal timeout and shutdown errors retain their agent statuses with two transition writes", async () => {
  // A turn deadline is the worker's own failure and resolves as a value; a
  // shutdown during runtime.close is the run ending and still throws.
  for (const [error, expected, resolution] of [
    [new TurnTimeoutError("turn timed out", { kind: "turn", timeoutMs: 1_000, threadId: "thread-1" }), "timed-out", "value"],
    [new EngineShutdownError("codex"), "interrupted", "throw"]
  ] as const) {
    const records: RuntimeAgentRecord[] = [];
    const transport = resolution === "throw" ? new ClosingTransport(error) : new ErrorTransport(error);
    const runtime = new EnsembleRuntime({
      transport,
      concurrencyCaps: { codex: 1 },
      defaultMaxAttempts: 1
    });
    runtime.setRunRecorder({
      recordAttemptStart: ignoreAttemptStart,
      recordAttemptEnd: ignoreAttemptEnd,
      recordAgent: async (record) => {
        records.push(structuredClone(record));
      }
    } as RunRecordWriter);

    if (resolution === "value") {
      assert.equal(await runtime.agent("stop", { engine: "codex" }), null);
    } else {
      assert.ok(transport instanceof ClosingTransport);
      const worker = runtime.agent("stop", { engine: "codex" });
      await transport.started;
      await runtime.close("interrupted");
      await assert.rejects(worker, error.constructor);
    }

    assert.equal(records.length, 2);
    assert.equal(records[0]?.status, "in-progress");
    assert.equal(records[1]?.status, expected);
    await runtime.close();
  }
});

test("a spontaneous app-server exit records a failed agent without runtime shutdown", async () => {
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({
    transport: new ErrorTransport(new AppServerExitedError("transport exited unexpectedly")),
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  assert.equal(await runtime.agent("survive the transport", { engine: "codex" }), null);

  assert.equal(records.length, 2);
  assert.equal(records[0]?.status, "in-progress");
  assert.equal(records[1]?.status, "failed");
  assert.equal(records[1]?.attempts.at(-1)?.failure?.kind, "AppServerExitedError");
});

test("thrown non-shutdown failures retain failed status while the runtime closes", async () => {
  for (const error of [
    new Error("worker failed"),
    new CodexSchemaSubsetUnsupportedError({ code: -32602, message: "unsupported schema" })
  ]) {
    const records: RuntimeAgentRecord[] = [];
    const transport = new ClosingTransport(error);
    const runtime = new EnsembleRuntime({
      transport,
      concurrencyCaps: { codex: 1 },
      defaultMaxAttempts: 1
    });
    runtime.setRunRecorder({
      recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
      recordAgent: async (record) => {
        records.push(structuredClone(record));
      }
    } as RunRecordWriter);

    const agent = runtime.agent("fail independently", { engine: "codex" });
    await transport.started;
    await runtime.close("interrupted");
    // The worker failed on its own account during teardown, so the call
    // resolves its value; only a run-caused settlement would throw.
    assert.equal(await agent, null);

    assert.equal(records.length, 2);
    assert.equal(records[0]?.status, "in-progress");
    assert.equal(records[1]?.status, "failed");
  }
});

test("a returned retry-exhaustion failure retains failed status while the runtime closes", async () => {
  const records: RuntimeAgentRecord[] = [];
  const transport = new InvalidOutputDuringCloseTransport();
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  const agent = runtime.agent("return JSON", {
    engine: "codex",
    schema: { type: "object" }
  });
  await transport.started;
  await runtime.close("interrupted");

  assert.equal(await agent, null);
  assert.equal(records.length, 2);
  assert.equal(records[1]?.status, "failed");
  assert.equal(records[1]?.attempts.at(-1)?.failure?.kind, "invalid-json");
});

test("the shutdown tally is fixed at the moment the run ended, not at the moment it is read", async () => {
  const transport = new ClosingTransport(new EngineShutdownError("codex"));
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });

  const agent = runtime.agent("hang until the run ends", { engine: "codex" });
  await transport.started;
  await runtime.close("interrupted");
  await assert.rejects(agent, EngineShutdownError);

  // Teardown has now settled the leg, so the live progress model no longer
  // shows it in flight — which is exactly why a supervisor's tally cannot be
  // read from there after the fact.
  assert.equal(runtime.progress.snapshot().totals.active, 0);
  // The leg was in flight at the engine, so teardown reached it and its
  // record carries the run's shutdown status: it is cut short, not
  // abandoned, and the tally says the same thing the record does.
  assert.deepEqual(runtime.shutdownTally(), { done: 0, failed: 0, cutShort: 1, unsettled: 0 });
});

test("a call the run's close cuts short raises no unhandled rejection when nothing awaits it, and is named by identity", async () => {
  // A script that returns with the call in flight is not listening. The
  // leg's promise still rejects with the run's own ending — a caller that
  // does await it sees that — but close() has marked it handled first, so
  // Node never raises the rejection as an uncaught exception against a run
  // that ended cleanly. The tally's cut-short bucket is available by
  // identity for the launcher to name.
  const transport = new ClosingTransport(new EngineShutdownError("codex"));
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    runtime.agent("hang until the run ends", { engine: "codex", label: "straggler" });
    await transport.started;
    // Two more calls the script abandons at the edges close() must cover:
    // one whose dispatch-time record write is still landing when the run
    // ends (started in the same tick as the return), and one still inside
    // its per-call cwd check, before it has registered a leg at all.
    runtime.agent("queued behind the straggler", { engine: "codex", label: "late-starter" });
    runtime.agent("checking its cwd", { engine: "codex", label: "cwd-checker", cwd: process.cwd() });
    await runtime.close("interrupted");
    // Unhandled rejections are reported after the microtask queue drains.
    for (let tick = 0; tick < 4; tick += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, []);
  // The late starter's dispatch record was still landing at close, so it is
  // abandoned and counted unsettled, named beside the cut-short straggler;
  // the cwd-checker registered only after the run closed and is outside the
  // tally, its rejection handled all the same.
  assert.deepEqual(runtime.shutdownTally(), { done: 0, failed: 0, cutShort: 1, unsettled: 1 });
  assert.deepEqual(runtime.unfinishedLegs(), [
    { id: 2, label: "late-starter", disposition: "abandoned" },
    { id: 1, label: "straggler", disposition: "cut-short" }
  ]);
});

test("a close names its occasion on every record it settles: the run ending, or the body returning without awaiting the leg", async () => {
  // Three legs at the three stages close() settles — a turn on the wire, a
  // leg queued behind it, and one whose dispatch record is still landing —
  // closed once because the run ended and once because the body returned.
  // The status and kind are the same either way (the launcher's word);
  // the message is what a cold reader of the record sees, and after a body
  // that returned it must not say the run was interrupted.
  const wording = {
    "run-ended": {
      "in-flight": "the run ended (interrupted) while this worker's turn was in flight",
      queued: "the run ended (interrupted) before this worker's queued turn was dispatched",
      dispatching: "the run ended (interrupted) before this worker's dispatch record landed, so no outcome was observed"
    },
    "body-returned": {
      "in-flight": "the script returned without awaiting this worker; its turn was cut short in flight",
      queued: "the script returned without awaiting this worker; its queued turn was never dispatched",
      dispatching: "the script returned without awaiting this worker; its dispatch record was still landing, so no outcome was observed"
    }
  } as const;
  for (const occasion of ["run-ended", "body-returned"] as const) {
    const records: RuntimeAgentRecord[] = [];
    const transport = new ClosingTransport(new AppServerExitedError("codex app-server closed"));
    const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 1 });
    runtime.setRunRecorder({
      recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
      recordAgent: async (record) => {
        records.push(structuredClone(record));
      }
    } as RunRecordWriter);

    const onWire = runtime.agent("on the wire", { engine: "codex", label: "straggler" });
    await transport.started;
    const queued = runtime.agent("queued behind it", { engine: "codex", label: "queued" });
    // Let the queued leg's dispatch record land so close() classifies it as
    // queued; the next call's record is still landing at close.
    await new Promise((resolve) => setImmediate(resolve));
    const landing = runtime.agent("still landing", { engine: "codex", label: "late-starter" });
    await runtime.close("interrupted", occasion);
    await assert.rejects(onWire, AppServerExitedError);
    await assert.rejects(queued, EngineShutdownError);
    await landing.catch(() => undefined);

    const settled = (id: number) => records.filter((record) => record.id === id).at(-1);
    const straggler = settled(1);
    assert.equal(straggler?.status, "interrupted", occasion);
    assert.deepEqual(straggler?.terminationCause, { kind: "run-interrupted", message: wording[occasion]["in-flight"] }, occasion);
    // The attempt reads the same account, its transport symptom beside it.
    assert.deepEqual(straggler?.attempts.at(-1)?.failure, { kind: "run-interrupted", message: wording[occasion]["in-flight"] }, occasion);
    assert.deepEqual(straggler?.attempts.at(-1)?.observedFailure, { kind: "AppServerExitedError", message: "codex app-server closed" }, occasion);
    const queuedRecord = settled(2);
    assert.equal(queuedRecord?.status, "interrupted", occasion);
    assert.deepEqual(queuedRecord?.terminationCause, { kind: "run-interrupted", message: wording[occasion].queued }, occasion);
    assert.deepEqual(queuedRecord?.attempts, [], occasion);
    // The abandoned record has no attempt to carry an account, so the cause
    // is the only place the record can say why it holds no outcome.
    const abandoned = settled(3);
    assert.equal(abandoned?.status, "abandoned", occasion);
    assert.deepEqual(abandoned?.terminationCause, { kind: "run-interrupted", message: wording[occasion].dispatching }, occasion);
    assert.deepEqual(abandoned?.attempts, [], occasion);
    assert.deepEqual(runtime.shutdownTally(), { done: 0, failed: 0, cutShort: 2, unsettled: 1 }, occasion);
    const snapshot = runtime.progress.snapshot();
    assert.deepEqual(snapshot.totals, { active: 0, queued: 0, done: 0, failed: 0, cutShort: 2, unsettled: 1 }, occasion);
    assert.equal(snapshot.engines.codex?.failed, 0, occasion);
    assert.equal(snapshot.engines.codex?.cutShort, 2, occasion);
    assert.equal(snapshot.engines.codex?.unsettled, 1, occasion);
    for (const record of [straggler, queuedRecord, abandoned]) {
      const worker = snapshot.agents.find((agent) => agent.id === record?.id);
      assert.equal(worker?.state, record?.status === "abandoned" ? "unsettled" : "cut-short", occasion);
      assert.deepEqual(worker?.failure, record?.terminationCause, occasion);
    }
  }
});

test("a leg that settles on its own account during teardown is tallied by its record", async () => {
  // The close-time classification decides teardown's actions, but the
  // tally follows the records: a worker whose turn completes while
  // teardown runs is done — a cut_short figure over a record reading
  // complete would make the sentinel disagree with the archive.
  let releaseTurn: ((result: TurnResult) => void) | null = null;
  let markStarted: (() => void) | null = null;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const engine: EngineAdapter = {
    name: "codex",
    concurrency: 1,
    schedule: async (task) => task(),
    createInvocation: () => ({
      runAttempt: () =>
        new Promise<TurnResult>((resolve) => {
          releaseTurn = resolve;
          markStarted?.();
        })
    }),
    close: async () => {
      releaseTurn?.(turn("finished anyway"));
    }
  };
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1 });

  const agent = runtime.agent("outrace teardown", { engine: "codex" });
  await started;
  await runtime.close("interrupted");

  assert.equal(await agent, "finished anyway");
  assert.deepEqual(runtime.shutdownTally(), { done: 1, failed: 0, cutShort: 0, unsettled: 0 });
  assert.deepEqual(runtime.progress.snapshot().totals, { active: 0, queued: 0, done: 1, failed: 0, cutShort: 0, unsettled: 0 });
  assert.equal(runtime.progress.snapshot().agents[0]?.state, "done");
});

test("a queued leg the run's end cancels is recorded as queued, and still counts cut short", async () => {
  const transport = new ClosingTransport(new EngineShutdownError("codex"));
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 1 });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  const onWire = runtime.agent("hold the slot", { engine: "codex" });
  await transport.started;
  const queued = runtime.agent("wait in the queue", { engine: "codex" });
  // A held session's queued turn takes the same pre-start honesty as a
  // one-shot's.
  const session = runtime.createWorkerSession({ engine: "codex" });
  const queuedTurn = session.send("wait in the session queue");
  while (records.length < 3) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  // The dispatch write's continuation flips each leg's stage to
  // "admitting" one microtask after the recorder observed the write; let
  // it land so close() classifies queued legs, not mid-dispatch ones.
  await new Promise((resolve) => setImmediate(resolve));
  await runtime.close("interrupted");
  await assert.rejects(onWire, EngineShutdownError);
  await assert.rejects(queued, EngineShutdownError);
  await assert.rejects(queuedTurn, EngineShutdownError);

  // The queued legs' turns never reached an engine, and their records say
  // so instead of claiming an in-flight turn they never had.
  for (const id of [2, 3]) {
    const settled = records.filter((record) => record.id === id).at(-1);
    assert.equal(settled?.status, "interrupted");
    assert.deepEqual(settled?.terminationCause, {
      kind: "run-interrupted",
      message: "the run ended (interrupted) before this worker's queued turn was dispatched"
    });
    assert.deepEqual(settled?.attempts, []);
  }
  // Every leg was settled by the run ending — on the wire or queued — so
  // all are cut short, per the tally's own definition.
  assert.deepEqual(runtime.shutdownTally(), { done: 0, failed: 0, cutShort: 3, unsettled: 0 });

  // close() is latched: a second call joins the first and must not rebuild
  // the tally or reclassify already settled workers under a different
  // shutdown status.
  const snapshot = runtime.progress.snapshot();
  assert.deepEqual(snapshot.totals, { active: 0, queued: 0, done: 0, failed: 0, cutShort: 3, unsettled: 0 });
  assert.deepEqual(snapshot.agents.map((agent) => agent.state), ["cut-short", "cut-short", "cut-short"]);
  await runtime.close("failed");
  assert.deepEqual(runtime.shutdownTally(), { done: 0, failed: 0, cutShort: 3, unsettled: 0 });
  assert.deepEqual(runtime.progress.snapshot(), snapshot);
});

test("a failed engine teardown rejects close() after cleanup completes, never silently", async () => {
  const engine: EngineAdapter = {
    name: "codex",
    concurrency: 1,
    schedule: async (task) => task(),
    createInvocation: () => ({ runAttempt: async () => turn("unused") }),
    close: async () => {
      throw new Error("engine cancel failed");
    }
  };
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1 });

  // The failure is not swallowed (the cancellation promise stays
  // attributable) — and it does not abort cleanup: the tally is still
  // published behind the rejection.
  await assert.rejects(() => runtime.close("interrupted"), /engine cancel failed/);
  assert.deepEqual(runtime.shutdownTally(), { done: 0, failed: 0, cutShort: 0, unsettled: 0 });
});

test("genuine shutdown errors inherit the runtime shutdown status", async () => {
  for (const error of [new EngineShutdownError("codex"), new AppServerExitedError("transport closed")]) {
    for (const status of ["failed", "timed-out", "interrupted"] as const) {
      const records: RuntimeAgentRecord[] = [];
      const transport = new ClosingTransport(error);
      const runtime = new EnsembleRuntime({
        transport,
        concurrencyCaps: { codex: 1 },
        defaultMaxAttempts: 1
      });
      runtime.setRunRecorder({
        recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
        recordAgent: async (record) => {
          records.push(structuredClone(record));
        }
      } as RunRecordWriter);

      const agent = runtime.agent("stop with the run", { engine: "codex" });
      await transport.started;
      await runtime.close(status);
      await assert.rejects(agent, error.constructor);

      assert.equal(records.length, 2);
      assert.equal(records[0]?.status, "in-progress");
      assert.equal(records[1]?.status, status);
      const snapshot = runtime.progress.snapshot();
      assert.deepEqual(snapshot.totals, { active: 0, queued: 0, done: 0, failed: 0, cutShort: 1, unsettled: 0 }, status);
      assert.deepEqual(runtime.shutdownTally(), { done: 0, failed: 0, cutShort: 1, unsettled: 0 }, status);
      assert.equal(snapshot.agents[0]?.state, "cut-short", status);
      assert.deepEqual(snapshot.agents[0]?.failure, records[1]?.terminationCause, status);
    }
  }
});

test("a run-record write failure surfaces as an event and never fails the agent", async () => {
  const transport = new FakeTransport([turn("ok")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async () => {
      throw new Error("disk full");
    }
  } as unknown as RunRecordWriter);
  const events: Array<{ method: string; message: unknown }> = [];
  runtime.onEvent((event) => {
    if (event.method === "runRecord/writeFailed") {
      events.push({ method: event.method, message: event.params.message });
    }
  });

  const result = await runtime.agent("read", { engine: "codex" });

  assert.equal(result, "ok");
  // Two writes per agent now — dispatch-time and settlement — so a recorder
  // that always throws surfaces two failures, and neither fails the agent.
  assert.deepEqual(events, [
    { method: "runRecord/writeFailed", message: "disk full" },
    { method: "runRecord/writeFailed", message: "disk full" }
  ]);
});

test("a run-end record write failure remains an observability event", async () => {
  const transport = new NonSettlingCloseTransport();
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  const recorder = new DispatchBlockedRecorder(true);
  runtime.setRunRecorder(recorder as unknown as RunRecordWriter);
  const events: Array<{ method: string; message: unknown }> = [];
  runtime.onEvent((event) => {
    if (event.method === "runRecord/writeFailed") {
      events.push({ method: event.method, message: event.params.message });
    }
  });

  const agent = runtime.agent("abandoned", { engine: "codex" });
  await recorder.dispatchStarted;
  await runtime.close("interrupted");

  // The second event is the close-time replacement write. Its failure does
  // not escape close() or create an invented agent failure.
  assert.deepEqual(events, [
    { method: "runRecord/writeFailed", message: "disk full" }
  ]);
  recorder.releaseDispatch();
  await assert.rejects(agent, EngineShutdownError);
});

test("runtime close terminalises an unsettled dispatch record", async () => {
  const transport = new NonSettlingCloseTransport();
  const recorder = new DispatchBlockedRecorder();
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder(recorder as unknown as RunRecordWriter);

  const agent = runtime.agent("abandoned", { engine: "codex" });
  await recorder.dispatchStarted;
  await runtime.close("interrupted");

  assert.equal(recorder.records.length, 2);
  assert.equal(recorder.records[0]?.status, "in-progress");
  assert.equal(recorder.records[1]?.status, "abandoned");
  assert.deepEqual(recorder.records[1]?.attempts, []);
  // A leg whose turn never reached an engine is the one close() abandons —
  // no outcome was ever observed for it — and that is what `unsettled`
  // counts, distinct from a leg teardown cut short with a record.
  assert.deepEqual(runtime.shutdownTally(), { done: 0, failed: 0, cutShort: 0, unsettled: 1 });
  const snapshot = runtime.progress.snapshot();
  assert.deepEqual(snapshot.totals, { active: 0, queued: 0, done: 0, failed: 0, cutShort: 0, unsettled: 1 });
  assert.equal(snapshot.agents[0]?.state, "unsettled");
  assert.deepEqual(snapshot.agents[0]?.failure, recorder.records[1]?.terminationCause);
  recorder.releaseDispatch();
  await assert.rejects(agent, EngineShutdownError);
  assert.deepEqual(runtime.progress.snapshot(), snapshot);
});

// The Claude engine is now implemented; it is driven through the runtime with a
// fake control plane in test/unit/claude-engine.test.ts. Routing to it (and the
// isolation:'worktree' rejection) is covered there.


test("a strip an engine has no route for is warned of and recorded, and the worker runs without it", async () => {
  // An adapter with no capability table cannot enforce anything.
  const invocations: Array<readonly string[] | undefined> = [];
  const engine: EngineAdapter = {
    name: "opencode",
    concurrency: 1,
    schedule: async (task) => task(),
    createInvocation: (_prompt, options) => {
      invocations.push(options.strip);
      return { runAttempt: async () => turn("ran as usual") };
    },
    close: async () => undefined
  };
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([engine]),
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  const announced: unknown[] = [];
  runtime.onEvent(({ method, params }) => { if (method === "dispatch/optionUnhonoured") announced.push(params); });
  assert.equal(await runtime.agent("restricted work", { engine: "opencode", strip: ["skills"], label: "scan" }), "ran as usual");
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0]?.length ?? 0, 0, "the engine is asked for nothing it cannot do");
  const unhonoured = records.at(-1)?.unhonouredOptions;
  assert.deepEqual(unhonoured?.map(({ reason, ...rest }) => [rest, reason.length > 0]),
    [[{ option: "strip", requested: ["skills"], entry: -1, engine: "opencode", model: null }, true]]);
  assert.deepEqual(announced, [{ agentId: 1, label: "scan", ...unhonoured?.[0] }]);
  assert.deepEqual(records.at(-1)?.strip, { requested: ["skills"], enforcement: {} });
  await runtime.close();
});

test("a config-enforced strip reaches the engine and the durable record", async () => {
  const seenStrips: Array<readonly string[] | undefined> = [];
  const engine: EngineAdapter = {
    name: "claude",
    concurrency: 1,
    capabilities: {
      skills: { route: "config", detail: "settings deny rules" },
      agents: { route: "config", detail: "settings deny rules" }
    },
    schedule: async (task) => task(),
    createInvocation: (_prompt, options) => {
      seenStrips.push(options.strip);
      return { runAttempt: async () => turn("done") };
    },
    close: async () => undefined
  };
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([engine]),
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  await runtime.agent("restricted work", { engine: "claude", strip: ["skills"] });

  assert.deepEqual(seenStrips, [["skills"]]);
  assert.deepEqual(records[0]?.strip, {
    requested: ["skills"],
    enforcement: { skills: { route: "config", detail: "settings deny rules" } }
  });
  await runtime.close();
});

test("run-wide and per-call strips unite; a call cannot lift the run-wide one", async () => {
  const seenStrips: Array<readonly string[] | undefined> = [];
  const engine: EngineAdapter = {
    name: "claude",
    concurrency: 1,
    capabilities: {
      skills: { route: "config", detail: "settings deny rules" },
      agents: { route: "config", detail: "settings deny rules" }
    },
    schedule: async (task) => task(),
    createInvocation: (_prompt, options) => {
      seenStrips.push(options.strip);
      return { runAttempt: async () => turn("done") };
    },
    close: async () => undefined
  };
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([engine]),
    defaultMaxAttempts: 1,
    strip: ["agents"]
  });

  await runtime.agent("adds one", { engine: "claude", strip: ["skills"] });
  await runtime.agent("adds none", { engine: "claude" });

  assert.deepEqual(seenStrips, [
    ["agents", "skills"],
    ["agents"]
  ]);
  await runtime.close();
});

test("an absent capability is satisfied by construction and recorded as absent", async () => {
  // The capability does not exist on the engine's tool surface, so the
  // request is vacuously met — the worker dispatches, and the archive shows
  // the absent route rather than a silent skip. (Injected table: no shipped
  // adapter currently declares an absent route.)
  const records: RuntimeAgentRecord[] = [];
  const engine: EngineAdapter = {
    name: "codex",
    concurrency: 1,
    capabilities: {
      skills: { route: "absent", detail: "no skill system" },
      agents: { route: "absent", detail: "no subagent tool" }
    },
    schedule: async (task) => task(),
    createInvocation: () => ({ runAttempt: async () => turn("ok") }),
    close: async () => undefined
  };
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([engine]),
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  const output = await runtime.agent("unrestricted anyway", { engine: "codex", strip: ["skills"] });

  assert.equal(output, "ok");
  assert.deepEqual(records.at(-1)?.strip, {
    requested: ["skills"],
    enforcement: { skills: { route: "absent", detail: "no skill system" } }
  });
  await runtime.close();
});

test("a codex skills strip denies the stabilised discovery set; an unstripped call sends none", async () => {
  // The Codex enforcement route end-to-end through the real adapter: the
  // strip becomes thread/start's per-thread config overlay. The stabilised
  // discovery result carries filesystem and plugin-scope names. A dispatch
  // that asks for nothing carries no overlay or discovery request at all.
  const transport = new FakeTransport(
    [turn("restricted"), turn("unrestricted")],
    ["plugin-management:plugin-management", "repo-skill"]
  );
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);
  try {
    await runtime.agent("restricted work", { engine: "codex", strip: ["skills"] });
    await runtime.agent("unrestricted work", { engine: "codex" });

    assert.deepEqual(transport.discoveredSkillCwds, [process.cwd()]);
    assert.deepEqual(transport.openedThreads[0]?.threadConfig, {
      skills: {
        bundled: { enabled: false },
        config: [
          { name: "plugin-management:plugin-management", enabled: false },
          { name: "repo-skill", enabled: false }
        ]
      }
    });
    assert.ok(!("threadConfig" in (transport.openedThreads[1] ?? {})));
    assert.deepEqual(records[0]?.strip, {
      requested: ["skills"],
      enforcement: {
        skills: {
          route: "config",
          detail:
            "provider-wire boundary tested on codex-cli 0.177.1 and 0.179.0: thread/start disables bundled skills and denies every discovered name, removing the skill listing and invoked body; discovery grows then repeats or stays unchanged across every sample, including plugin scope (up to 10 samples at 1000 ms spacing; re-verify per codex-cli upgrade); skills are listed again as each stripped thread starts; Codex reports no thread's own skills, so the overlay is not read back"
        }
      }
    });
  } finally {
    await runtime.close();
  }
});

test("each Codex worker stripped of skills denies the skills installed as it starts", async () => {
  const transport = new FakeTransport([turn("one"), turn("two")], ["repo-skill"]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  try {
    await runtime.agent("first stripped", { engine: "codex", strip: ["skills"] });
    transport.skills = ["added-during-run", "repo-skill"];
    await runtime.agent("second stripped", { engine: "codex", strip: ["skills"] });
    assert.deepEqual(
      transport.openedThreads.map((opened) => opened.threadConfig),
      [
        { skills: { bundled: { enabled: false }, config: [{ name: "repo-skill", enabled: false }] } },
        {
          skills: {
            bundled: { enabled: false },
            config: [
              { name: "added-during-run", enabled: false },
              { name: "repo-skill", enabled: false }
            ]
          }
        }
      ]
    );
  } finally {
    await runtime.close();
  }
});

/** Records each agent record a runtime writes, as it stood when written. */
function collectAgentRecords(runtime: EnsembleRuntime): RuntimeAgentRecord[] {
  const records: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);
  return records;
}

for (const [cause, agentSettings, message] of [
  ["its multi_agent_v2 feature is still on", { multiAgentV2: true, agentsEnabled: null }, /multi_agent_v2 feature still on/],
  ["Codex does not list the multi_agent_v2 feature", { multiAgentV2: null, agentsEnabled: null }, /does not report/],
  [
    "a managed layer sets agents.enabled over the overlay",
    { multiAgentV2: false, agentsEnabled: { value: true, layer: "legacyManagedConfigTomlFromFile" } },
    /outranks the thread's own settings \(legacyManagedConfigTomlFromFile\)/
  ],
  [
    "agents.enabled is set by a layer Codex does not name",
    { multiAgentV2: false, agentsEnabled: { value: true, layer: null } },
    /outranks the thread's own settings \(one Codex does not name\)/
  ],
  [
    "agents.enabled is set by a layer Ensemble does not know",
    { multiAgentV2: false, agentsEnabled: { value: true, layer: "layerOfALaterCodex" } },
    /outranks the thread's own settings \(layerOfALaterCodex\)/
  ],
  ["the started thread's settings cannot be read back at all", null, /cannot read back a started thread's agent settings/]
] as const) {
  test(`a Codex worker stripped of agents is given its task on a thread without the strip where ${cause}`, async () => {
    const transport = new FakeTransport([turn("one"), turn("two"), turn("three")]);
    if (agentSettings === null) Object.defineProperty(transport, "readThreadAgentSettings", { value: undefined });
    else transport.agentSettings = agentSettings;
    const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 3 });
    const records = collectAgentRecords(runtime);
    try {
      const ranWithout = (): void => {
        const record = records.at(-1);
        assert.deepEqual(record?.strip, { requested: ["agents"], enforcement: {} }, "a strip that does not hold claims no enforcement");
        assert.deepEqual(record.unhonouredOptions?.map(({ option, requested, entry }) => [option, requested, entry]), [["strip", ["agents"], -1]]);
        assert.match(record.unhonouredOptions?.[0]?.reason ?? "", message);
        assert.equal(record.attempts.length, 1, "no attempt is spent finding it out");
      };
      assert.equal(await runtime.agent("given once", { engine: "codex", strip: ["agents"] }), "one");
      ranWithout();
      assert.deepEqual(transport.openedThreads.map(({ threadConfig }) => threadConfig === undefined), [false, true]);
      assert.equal(transport.turns.length, 1);

      const session = runtime.createWorkerSession({ engine: "codex", strip: ["agents"] });
      assert.equal(await session.send("given once"), "two");
      ranWithout();
      assert.equal(await session.send("and again"), "three");
      ranWithout();
      assert.equal(transport.openedThreads.length, 4, "the later turn stays on the thread that answered");
      await session.close();
    } finally {
      await runtime.close();
    }
  });
}

test("a Codex agents strip holds where a layer the overlay outranks turns agents on", async () => {
  const transport = new FakeTransport([turn("restricted")]);
  transport.agentSettings = { multiAgentV2: false, agentsEnabled: { value: true, layer: "user" } };
  const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 1 });
  try {
    assert.equal(await runtime.agent("restricted work", { engine: "codex", strip: ["agents"] }), "restricted");
    assert.deepEqual(transport.agentSettingsReads, [{ threadId: "thread-1", cwd: process.cwd() }]);
  } finally {
    await runtime.close();
  }
});

test("a Codex worker keeping its agent tools has no settings read back", async () => {
  const transport = new FakeTransport([turn("one"), turn("two")]);
  transport.agentSettings = { multiAgentV2: true, agentsEnabled: null };
  const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 1 });
  try {
    await runtime.agent("unrestricted work", { engine: "codex" });
    await runtime.agent("no skills", { engine: "codex", strip: ["skills"] });
    assert.deepEqual(transport.agentSettingsReads, []);
  } finally {
    await runtime.close();
  }
});

test("a codex session under a skills strip pays discovery once across its turns", async () => {
  const transport = new FakeTransport([turn("one"), turn("two")], ["repo-skill"]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  try {
    const session = runtime.createWorkerSession({ engine: "codex", strip: ["skills"] });
    await session.send("first turn");
    await session.send("second turn");
    assert.equal(transport.discoveredSkillCwds.length, 1, "one discovery serves the session's whole life");
    assert.deepEqual(transport.openedThreads[0]?.threadConfig, {
      skills: { bundled: { enabled: false }, config: [{ name: "repo-skill", enabled: false }] }
    });
    await session.close();
  } finally {
    await runtime.close();
  }
});

test("a Codex skills strip is dropped before a thread opens when discovery is unavailable, and an agents strip beside it stays", async () => {
  const transport = new FakeTransport([turn("done")]);
  Object.defineProperty(transport, "listSkills", { value: undefined });
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  assert.equal(await runtime.agent("runs", { engine: "codex", strip: ["skills", "agents"] }), "done");
  assert.deepEqual(transport.openedThreads.map(({ threadConfig }) => threadConfig), [{ agents: { enabled: false }, features: { multi_agent_v2: false } }]);
  const record = runtime.lastAgentRecord();
  assert.deepEqual(record?.unhonouredOptions?.map(({ requested }) => requested), [["skills"]]);
  assert.deepEqual(record?.strip?.requested, ["skills", "agents"]);
  assert.deepEqual(Object.keys(record?.strip?.enforcement ?? {}), ["agents"]);
  await runtime.close();
});

test("a Codex agents-only strip keeps skills untouched", async () => {
  const transport = new FakeTransport([turn("restricted")], ["should-not-be-read"]);
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);
  try {
    await runtime.agent("restricted work", { engine: "codex", strip: ["agents"] });
    assert.deepEqual(transport.discoveredSkillCwds, []);
    assert.deepEqual(transport.openedThreads, [{ cwd: process.cwd(), standingInstructions: WORKER_STANDING_INSTRUCTIONS, threadConfig: { agents: { enabled: false }, features: { multi_agent_v2: false } } }]);
    assert.deepEqual(records[0]?.strip?.requested, ["agents"]);
    assert.deepEqual(Object.entries(records[0]?.strip?.enforcement ?? {}).map(([capability, { route }]) => [capability, route]), [["agents", "config"]]);
  } finally {
    await runtime.close();
  }
});

test("a malformed strip value is rejected before dispatch", async () => {
  const runtime = new EnsembleRuntime({
    transport: new FakeTransport([]),
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  await assert.rejects(
    () => runtime.agent("never starts", { engine: "codex", strip: ["shells"] as never }),
    InvalidAgentOptionValueError
  );
  await runtime.close();
});

function turn(text: string): TurnResult {
  return {
    text,
    deltaText: text,
    durationMs: 10,
    firstDeltaMs: 5,
    items: {},
    tokenUsageEvents: []
  };
}

function usage(totalTokens: number) {
  return {
    cachedInputTokens: 0,
    inputTokens: 0,
    outputTokens: totalTokens,
    reasoningOutputTokens: 0,
    totalTokens
  };
}

test("the retired fallbackModel option is rejected by name, pointing at the chain that replaced it", async () => {
  const transport = new FakeTransport([turn("never reached")]);
  const runtime = new EnsembleRuntime({
    transport,
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });

  const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
    prompt: string,
    options: Record<string, unknown>
  ) => Promise<unknown>;
  await assert.rejects(
    () => unsafeAgent("read", { engine: "claude", fallbackModel: "sonnet" }),
    (error: unknown) => {
      assert.ok(error instanceof RemovedAgentOptionError);
      assert.match(error.message, /"fallbackModel" was removed/);
      assert.match(error.message, /fallback: \[\{ engine, model, effort\? \}/);
      return true;
    }
  );
  assert.equal(transport.openedThreads.length, 0);
});

test("a non-Error rejection cannot shed an identified leg's discrimination", async () => {
  // Promises may reject with any value; the identity carrier is a property
  // on an Error, so agent() wraps a non-Error rejection rather than let the
  // rejection's spelling reopen the silent-empty-success case.
  const engine: EngineAdapter = {
    name: "claude",
    concurrency: 1,
    schedule: async (task) => task(),
    createInvocation: () => ({
      runAttempt: () => Promise.reject("string rejection, not an Error")
    }),
    close: async () => undefined
  };
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([engine]),
    cwd: "/fake/repo",
    defaultMaxAttempts: 1
  });

  const results = await parallel<unknown>(
    [() => runtime.agent("fail oddly", { engine: "claude", identity: true, label: "verify" })],
    () => undefined
  );
  const [identified] = results as [{ label: string | null; output: unknown; failure: { kind: string; message: string } | null }];
  assert.equal(identified.label, "verify");
  assert.equal(identified.output, null);
  assert.ok(identified.failure !== null, "the wrapped rejection still carries the discrimination");
  assert.match(identified.failure.message, /string rejection, not an Error/);
});

test("an identified operational failure inside parallel resolves its envelope, never bare null", async () => {
  // An identified operational failure resolves to an envelope carrying
  // the call's identity and failure account. parallel() preserves that
  // value; the unidentified sibling resolves to bare null.
  const engine: EngineAdapter = {
    name: "claude",
    concurrency: 2,
    schedule: async (task) => task(),
    createInvocation: () => ({
      runAttempt: async () => {
        throw new Error("worker transport died");
      }
    }),
    close: async () => undefined
  };
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([engine]),
    cwd: "/fake/repo",
    defaultMaxAttempts: 1
  });

  const results = await parallel<unknown>(
    [
      () => runtime.agent("fail identified", { engine: "claude", identity: true, label: "verify", phase: "check" }),
      () => runtime.agent("fail bare", { engine: "claude" })
    ],
    () => undefined
  );

  const [identified, bare] = results as [
    { label: string | null; phase: string | null; output: unknown; failure: { kind: string; message: string } | null },
    unknown
  ];
  assert.equal(bare, null);
  assert.equal(identified.label, "verify");
  assert.equal(identified.phase, "check");
  assert.equal(identified.output, null);
  assert.ok(identified.failure !== null, "a collapsed identified leg must carry its failure");
  assert.ok(identified.failure.message.length > 0);
});

test("an engine-reported attempt duration is recorded as the engine measured it", async () => {
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({
    transport: new FakeTransport([turn('{"ok":true}')]),
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  await runtime.agent("read", { engine: "codex" });

  // turn() reports 10ms; the record must not substitute its own wall clock
  // for a duration the engine actually observed.
  assert.equal(records.at(-1)?.attempts[0]?.durationMs, 10);
  await runtime.close();
});

test("a run that ends under an in-flight turn names itself as the cause, agent and attempt alike", async () => {
  for (const [status, expectedKind] of [
    ["interrupted", "run-interrupted"],
    ["timed-out", "run-timed-out"]
  ] as const) {
    const records: RuntimeAgentRecord[] = [];
    const transport = new ClosingTransport(new AppServerExitedError("codex app-server closed"));
    const runtime = new EnsembleRuntime({
      transport,
      concurrencyCaps: { codex: 1 },
      defaultMaxAttempts: 1
    });
    runtime.setRunRecorder({
      recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
      recordAgent: async (record) => {
        records.push(structuredClone(record));
      }
    } as RunRecordWriter);

    const agent = runtime.agent("run past the end", { engine: "codex" });
    await transport.started;
    await runtime.close(status);
    await assert.rejects(agent, AppServerExitedError);

    // The runtime settles the status and the cause together: a consumer must
    // not have to infer why a worker is interrupted or timed out.
    const settled = records.at(-1);
    assert.equal(settled?.status, status);
    assert.deepEqual(settled?.terminationCause, {
      kind: expectedKind,
      message: `the run ended (${status}) while this worker's turn was in flight`
    });

    // The attempt is where a consumer walking the record reads a cause, so
    // it must not report the run's own teardown as an engine fault. The
    // transport symptom is kept beside it rather than destroyed.
    const attempt = settled?.attempts.at(-1);
    assert.deepEqual(attempt?.failure, {
      kind: expectedKind,
      message: `the run ended (${status}) while this worker's turn was in flight`
    });
    assert.deepEqual(attempt?.observedFailure, {
      kind: "AppServerExitedError",
      message: "codex app-server closed"
    });
  }
});

test("an engine's own failure stays the attempt's cause, with nothing beside it", async () => {
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({
    transport: new ErrorTransport(new AppServerExitedError("transport exited unexpectedly")),
    concurrencyCaps: { codex: 1 },
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  assert.equal(await runtime.agent("survive the transport", { engine: "codex" }), null);

  const attempt = records.at(-1)?.attempts.at(-1);
  assert.deepEqual(attempt?.failure, {
    kind: "AppServerExitedError",
    message: "transport exited unexpectedly"
  });
  assert.equal(attempt?.observedFailure, null);
  assert.equal(records.at(-1)?.terminationCause, null);
});

test("a dispatch the engine refuses before any attempt records the engine's own diagnostic", async () => {
  // The raising case for this record's truthfulness: a call naming a model
  // the engine does not serve is rejected as the invocation is created, so
  // no attempt is ever pushed. The record must still say why — a `failed`
  // status beside a null cause and an empty attempts array leaves a cold
  // consumer unable to distinguish an explicit refusal from a lost account.
  const engine: EngineAdapter = {
    name: "codex",
    concurrency: 1,
    schedule: async (task) => task(),
    createInvocation: () => {
      // Stands for the engine's own rejection, carrying its wording: the
      // adapter raises whatever its transport reported rather than a
      // runtime-shaped error.
      const rejection = new Error("model 'gpt-5.6-nonesuch' is not available");
      rejection.name = "ModelNotFoundError";
      throw rejection;
    },
    close: async () => undefined
  };
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1 });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  await assert.rejects(
    () => runtime.agent("work the engine will not take", { engine: "codex", model: "gpt-5.6-nonesuch" }),
    /model 'gpt-5\.6-nonesuch' is not available/
  );

  const settled = records.at(-1);
  assert.equal(settled?.status, "failed");
  assert.deepEqual(settled?.attempts, []);
  assert.deepEqual(settled?.terminationCause, {
    kind: "ModelNotFoundError",
    message: "model 'gpt-5.6-nonesuch' is not available"
  });
  await runtime.close();
});

test("a refusal the runtime cannot read an account from records the absence and its reason", async () => {
  // The honesty rule in its other direction. Where an engine's rejection
  // arrives as something with no legible account, the record must neither
  // crash the settlement nor publish wording the engine never produced: it
  // says the account is unavailable and names the shape it holds, so a cold
  // consumer can tell an engine that said nothing from a lost diagnostic.
  const undescribable = { toString: () => { throw new Error("this value refuses to describe itself"); } };
  const silentError = new Error("");
  silentError.name = "SilentEngineError";

  const cases: { label: string; rejection: unknown; expected: string }[] = [
    {
      label: "an Error carrying no message",
      rejection: silentError,
      expected: "the agent failed with no attempt recorded and the rejection the runtime holds (SilentEngineError) carried no message"
    },
    {
      label: "a plain object with nothing to say",
      rejection: { code: 7 },
      expected:
        "the agent failed with no attempt recorded and the rejection the runtime holds (a value of type object) could not be described"
    },
    {
      label: "a value whose own toString throws",
      rejection: undescribable,
      expected:
        "the agent failed with no attempt recorded and the rejection the runtime holds (a value of type object) could not be described"
    }
  ];

  for (const { label, rejection, expected } of cases) {
    const engine: EngineAdapter = {
      name: "codex",
      concurrency: 1,
      schedule: async (task) => task(),
      createInvocation: () => {
        throw rejection;
      },
      close: async () => undefined
    };
    const records: RuntimeAgentRecord[] = [];
    const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1 });
    runtime.setRunRecorder({
      recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
      recordAgent: async (record) => {
        records.push(structuredClone(record));
      }
    } as RunRecordWriter);

    await assert.rejects(() => runtime.agent(`dispatch rejected by ${label}`, { engine: "codex" }));

    // The refusal still settles the record the dispatch wrote, rather than
    // leaving the in-progress write as the archive's last word on it.
    assert.equal(records.length, 2, label);
    assert.equal(records[0]?.status, "in-progress", label);
    const settled = records.at(-1);
    assert.equal(settled?.status, "failed", label);
    assert.deepEqual(settled?.attempts, [], label);
    // Not a generic "failed": the kind marks the account as unavailable and
    // the message says why it is unavailable rather than inventing a cause.
    assert.deepEqual(settled?.terminationCause, { kind: "unavailable", message: expected }, label);
    await runtime.close();
  }
});

test("a thrown string reaches the record as the words the engine actually threw", async () => {
  // A non-Error rejection still carries a real account when it has one; the
  // unavailable branch must not swallow it.
  const engine: EngineAdapter = {
    name: "codex",
    concurrency: 1,
    schedule: async (task) => task(),
    createInvocation: () => {
      throw "unknown model: gpt-5.6-nonesuch";
    },
    close: async () => undefined
  };
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1 });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  await assert.rejects(() => runtime.agent("work the engine will not take", { engine: "codex" }));

  assert.deepEqual(records.at(-1)?.terminationCause, {
    kind: "error",
    message: "unknown model: gpt-5.6-nonesuch"
  });
  await runtime.close();
});

// ---------------------------------------------------------------------------
// The fallback chain and availability classification. The fakes
// are scripted adapters recording which engine and which target options
// each dispatch reached — the chain's whole point is *which target answered*,
// so the dispatch log is the assertions' evidence, alongside the attempt
// records the chain wrote.
// ---------------------------------------------------------------------------

/** A ChainEngine whose held sessions draw their turns from the same scripted steps. */
class SessionChainEngine extends ChainEngine {
  createSession(options: EngineTurnOptions): EngineWorkerSession {
    return {
      beginTurn: (prompt) => this.createInvocation(prompt, options),
      close: async () => {}
    };
  }
}


/** A Codex refusal as the transport raises it: the app-server's own code riding the error. */
function codexRefusal(code: string): () => Promise<EngineAttemptResult> {
  return async () => {
    throw appServerErrorFromPayload("turn notification", { code, message: `refused: ${code}` });
  };
}

/** A Codex turn that spent Codex's own retries, as the transport raises it: the forwarded provider status riding the error. */
function codexRetriesExhausted(httpStatusCode: number): () => Promise<EngineAttemptResult> {
  return async () => {
    throw appServerErrorFromPayload("turn notification", {
      code: "responseTooManyFailedAttempts",
      httpStatusCode,
      message: `exceeded retry limit, last status: ${httpStatusCode}`
    });
  };
}

function answers(text: string, resolvedModel?: string): () => Promise<EngineAttemptResult> {
  return async () => ({ ...turn(text), ...(resolvedModel === undefined ? {} : { resolvedModel }) });
}

function chainRuntime(engines: EngineAdapter[], defaultMaxAttempts = 3): {
  runtime: EnsembleRuntime;
  records: RuntimeAgentRecord[];
} {
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry(engines),
    cwd: "/fake/repo",
    defaultMaxAttempts
  });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);
  return { runtime, records };
}

test("attempt records distinguish absent output from an empty worker answer across engines", async () => {
  const cases: Array<{
    engine: EngineName;
    step: () => Promise<EngineAttemptResult>;
    expected: string | null;
  }> = [
    {
      engine: "claude",
      step: async () => ({
        ...turn(""),
        attemptFailure: { kind: "claude-worker-diagnostic", message: "worker failed before answering" }
      }),
      expected: null
    },
    {
      engine: "opencode",
      step: async () => ({
        ...turn(""),
        attemptFailure: { kind: "opencode-run-error", message: "process exited before answering" }
      }),
      expected: null
    },
    { engine: "codex", step: codexRefusal("usageLimitExceeded"), expected: null },
    { engine: "codex", step: answers(""), expected: "" }
  ];

  const observed: Array<{ engine: EngineName; attempt: string | null; agent: string | null }> = [];
  for (const entry of cases) {
    const { runtime, records } = chainRuntime([new ChainEngine(entry.engine, [entry.step])], 1);
    await runtime.agent("record this failure", { engine: entry.engine });
    const settled = records.at(-1);
    assert.equal(settled?.status, "failed");
    assert.equal(settled?.attempts.length, 1);
    observed.push({
      engine: entry.engine,
      attempt: settled?.attempts[0]?.rawOutput ?? null,
      agent: settled?.rawOutput ?? null
    });
    await runtime.close();
  }

  assert.deepEqual(observed, cases.map(({ engine, expected }) => ({ engine, attempt: expected, agent: expected })));
});

test("repeated Codex fallback declarations warn for calls and held sessions", async () => {
  for (const held of [false, true]) {
    for (const primary of ["codex", "claude"] as const) {
      const { runtime } = chainRuntime([
        new SessionChainEngine("codex", [answers("answer"), answers("again")]),
        new SessionChainEngine("claude", [answers("answer"), answers("again")])
      ], 1);
      const events: RuntimeEvent[] = [];
      runtime.onEvent(event => events.push(event));
      const options = {
        engine: primary, label: "scan",
        fallback: [{ engine: "codex" as const, model: "first" },
          { engine: "claude" as const, model: "other" },
          { engine: "codex" as const, model: "last" }]
      };
      try {
        if (held) {
          const session = runtime.createWorkerSession(options);
          await session.send("work");
          await session.send("more work");
          await session.close();
        } else {
          await runtime.agent("work", options);
        }
        assert.deepEqual(events.filter(event => event.method === "codex/sharedSubstrateFallback").map(event => event.params),
          (primary === "codex" ? [0, 2] : [2]).map(entry => ({ entry, label: "scan" })));
      } finally {
        await runtime.close();
      }
    }
  }
});

test("an availability refusal advances the chain to the next target on the same engine, costing no attempt", async () => {
  const codex = new ChainEngine("codex", [codexRefusal("usageLimitExceeded"), answers("from the fallback", "gpt-served-fallback")]);
  const { runtime, records } = chainRuntime([codex], 1);

  const output = await runtime.agent("work", {
    engine: "codex",
    model: "gpt-5.6-sol",
    effort: "high",
    fallback: [{ engine: "codex", model: "gpt-5.6-terra" }]
  });

  assert.equal(output, "from the fallback");
  // Two dispatches on one engine: the pin, then the chain entry — which took
  // the call's own effort because it named none.
  assert.deepEqual(
    codex.dispatches.map((dispatch) => [dispatch.model, dispatch.effort]),
    [
      ["gpt-5.6-sol", "high"],
      ["gpt-5.6-terra", "high"]
    ]
  );
  const settled = records.at(-1)!;
  assert.equal(settled.status, "complete");
  // maxAttempts 1 and yet two attempt records: the refusal consumed none.
  assert.deepEqual(
    settled.attempts.map((attempt) => [attempt.attempt, attempt.status, attempt.target, attempt.classification]),
    [
      [1, "failed", { engine: "codex", model: "gpt-5.6-sol" }, { class: "availability", rule: "codex.usage-limit" }],
      [2, "complete", { engine: "codex", model: "gpt-5.6-terra" }, null]
    ]
  );
  assert.deepEqual(settled.fallback, [{ engine: "codex", model: "gpt-5.6-terra" }]);
  assert.deepEqual(settled.answeredBy, { entry: 0, engine: "codex", model: "gpt-served-fallback" });
  await runtime.close();
});

test("a Codex turn that exhausted its own retries on a 429 advances the chain instead of retrying the rate-limited target", async () => {
  const codex = new ChainEngine("codex", [codexRetriesExhausted(429), answers("from the fallback", "gpt-served-fallback")]);
  const { runtime, records } = chainRuntime([codex], 3);

  const output = await runtime.agent("work", {
    engine: "codex",
    model: "gpt-5.6-sol",
    fallback: [{ engine: "codex", model: "gpt-5.6-terra" }]
  });

  assert.equal(output, "from the fallback");
  assert.deepEqual(
    codex.dispatches.map((dispatch) => dispatch.model),
    ["gpt-5.6-sol", "gpt-5.6-terra"]
  );
  const settled = records.at(-1)!;
  assert.deepEqual(
    settled.attempts.map((attempt) => [attempt.status, attempt.target, attempt.classification, attempt.chainDecision]),
    [
      ["failed", { engine: "codex", model: "gpt-5.6-sol" }, { class: "availability", rule: "codex.rate-limit" }, "advanced"],
      ["complete", { engine: "codex", model: "gpt-5.6-terra" }, null, null]
    ]
  );
  assert.equal(settled.attempts[0]?.appServerDiagnostic?.httpStatusCode, 429);
  assert.deepEqual(settled.answeredBy, { entry: 0, engine: "codex", model: "gpt-served-fallback" });
  await runtime.close();
});

test("a budget refusal names the fallback dispatch without denying the earlier target ran", async () => {
  for (const ceiling of [0, 5]) {
    const effects: string[] = [];
    const codex = new ChainEngine("codex", [async () => {
      effects.push("first target ran");
      return codexRefusal("serverOverloaded")();
    }]);
    const claude = new ChainEngine("claude", []);
    const runtime = new EnsembleRuntime({
      engines: new EngineRegistry([codex, claude]),
      budgetCeilings: { claude: ceiling },
      defaultMaxAttempts: 1
    });
    // The positive ceiling is already spent; the zero ceiling admits nothing.
    if (ceiling > 0) {
      const tokens = { cachedInputTokens: 0, inputTokens: ceiling, outputTokens: 0, totalTokens: ceiling };
      runtime.budget.record("claude", {
        threadId: "earlier", turnId: "earlier", last: tokens, total: tokens, raw: {}
      });
    }
    try {
      await assert.rejects(runtime.agent("work with observable effects", {
        engine: "codex",
        fallback: [{ engine: "claude", model: "opus" }]
      }), (error: unknown) => {
        assert.ok(error instanceof BudgetExceededError);
        assert.equal(error.engine, "claude");
        assert.equal(error.total, ceiling);
        assert.equal(error.spent, ceiling);
        assert.match(error.message, /; refused fallback dispatch for agent \d+; earlier refusals:/);
        assert.match(error.message, /codex\/default \(codex.server-overloaded\): AppServerRequestError:.*serverOverloaded/);
        assert.doesNotMatch(error.message, /agent was not started/);
        if (ceiling === 0) {
          assert.match(error.message, /is 0, which admits no dispatch/);
        } else {
          assert.match(error.message, /spent 5 of 5 tokens/);
        }
        return true;
      });
      assert.deepEqual(effects, ["first target ran"]);
      assert.equal(codex.dispatches.length, 1);
      assert.equal(claude.dispatches.length, 0);
    } finally {
      await runtime.close();
    }
  }
});

test("a held session's first-turn fallback budget refusal keeps the primary substrate account", async () => {
  const codex = new SessionChainEngine("codex", [async () => {
    throw new CodexSubstrateRefusedError(undefined, new Error("primary handshake failed"));
  }]);
  const claude = new SessionChainEngine("claude", []);
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([codex, claude]),
    budgetCeilings: { claude: 0 },
    defaultMaxAttempts: 1
  });
  try {
    const session = runtime.createWorkerSession({
      engine: "codex", model: "primary",
      fallback: [{ engine: "claude", model: "opus" }]
    });
    await assert.rejects(session.send("work"), (error: unknown) => {
      assert.ok(error instanceof BudgetExceededError);
      assert.match(error.message, /Token budget for claude is 0/);
      assert.match(error.message, /codex\/primary \(codex.substrate-refused\):.*primary handshake failed/);
      return true;
    });
    assert.equal(claude.dispatches.length, 0);
  } finally {
    await runtime.close();
  }
});

test("a cross-engine advance releases the refused engine's slot and re-admits on the next engine", async () => {
  // Codex cap 1: if the refused Codex slot were held across the Claude step,
  // the second Codex call queued behind it could never start until the
  // Claude answer landed. The release is observed by that second call
  // running while the first is still waiting on Claude.
  let releaseClaude: () => void = () => undefined;
  const claudeGate = new Promise<void>((resolve) => {
    releaseClaude = resolve;
  });
  const codex = new ChainEngine("codex", [codexRefusal("serverOverloaded"), answers("second codex call")], 1);
  const claude = new ChainEngine(
    "claude",
    [
      async () => {
        await claudeGate;
        return turn("from claude");
      }
    ],
    1
  );
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([codex, claude]),
    cwd: "/fake/repo",
    defaultMaxAttempts: 1
  });
  // The discriminating fact: both caps really are one at the admission
  // controller, so a held Codex slot would starve the second call.
  assert.deepEqual(
    Object.entries(runtime.progress.snapshot().engines).map(([name, engine]) => [name, engine.cap]),
    [
      ["codex", 1],
      ["claude", 1]
    ]
  );
  const first = runtime.agent("chained", {
    engine: "codex",
    model: "gpt-5.6-sol",
    fallback: [{ engine: "claude", model: "opus", effort: "low" }]
  });
  // Wait until the chained call has reached Claude (its dispatch recorded).
  while (claude.dispatches.length === 0) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  // Settles while the chained call is still waiting on Claude: the Codex
  // slot the refused target held has been released.
  const second = await runtime.agent("independent", { engine: "codex", model: "gpt-5.6-terra" });
  assert.equal(second, "second codex call");
  releaseClaude();
  assert.equal(await first, "from claude");
  assert.deepEqual(claude.dispatches[0], { model: "opus", effort: "low", prompt: "chained" });
  await runtime.close();
});

test("an output failure retries in place and never advances the chain", async () => {
  const codex = new ChainEngine("codex", [answers("not json"), answers("still not json")]);
  const claude = new ChainEngine("claude", [answers('{"answer":"yes"}')]);
  const { runtime, records } = chainRuntime([codex, claude], 2);

  const output = await runtime.agent("return JSON", {
    engine: "codex",
    model: "gpt-5.6-sol",
    schema,
    fallback: [{ engine: "claude", model: "opus" }]
  });

  // Both attempts on the pinned target, the chain untouched, the collapse
  // returned as it always was: a bad answer is the prompt's problem.
  assert.equal(output, null);
  assert.equal(codex.dispatches.length, 1);
  assert.equal(claude.dispatches.length, 0);
  const settled = records.at(-1)!;
  assert.deepEqual(
    settled.attempts.map((attempt) => [attempt.target.model, attempt.classification]),
    [
      ["gpt-5.6-sol", { class: "output", rule: "output" }],
      ["gpt-5.6-sol", { class: "output", rule: "output" }]
    ]
  );
  assert.equal(settled.answeredBy, null);
  await runtime.close();
});

test("the bound counts answered attempts across the chain, and a refusal on the last target keeps in-place retry", async () => {
  // Two bad answers on the pin, then an allowance wall: a per-target bound
  // or a refusal charged as an attempt would hand the fallback nothing. The
  // fallback answers on its first try and the record shows all four.
  const codex = new ChainEngine("codex", [answers(""), answers(""), codexRefusal("usageLimitExceeded")]);
  const claude = new ChainEngine("claude", [answers("finally")]);
  const { runtime, records } = chainRuntime([codex, claude], 3);

  const output = await runtime.agent("work", {
    engine: "codex",
    model: "gpt-5.6-sol",
    fallback: [{ engine: "claude", model: "opus" }]
  });
  assert.equal(output, "finally");
  const settled = records.at(-1)!;
  assert.deepEqual(
    settled.attempts.map((attempt) => [attempt.attempt, attempt.status, attempt.target.engine, attempt.classification?.class ?? null]),
    [
      [1, "failed", "codex", "output"],
      [2, "failed", "codex", "output"],
      [3, "failed", "codex", "availability"],
      [4, "complete", "claude", null]
    ]
  );
  await runtime.close();
});

test("every target refused fails the call with the last target's own failure, every attempt classified", async () => {
  // The last target keeps today's behaviour whole: its availability failure
  // is the call's failure — here Claude's operational failure surfacing as
  // the empty-output exhaustion it always was — never a new error class.
  const codex = new ChainEngine("codex", [codexRefusal("usageLimitExceeded")]);
  const claude = new ChainEngine("claude", [claudeRefusal(429, "rate_limit")]);
  const { runtime, records } = chainRuntime([codex, claude], 1);

  assert.equal(
    await runtime.agent("work", { engine: "codex", model: "gpt-5.6-sol", fallback: [{ engine: "claude", model: "opus" }] }),
    null
  );
  const settled = records.at(-1)!;
  assert.equal(settled.status, "failed");
  assert.equal(settled.answeredBy, null);
  assert.match(settled.attempts.at(-1)?.failure?.message ?? "", /Request rejected \(429\)/);
  assert.deepEqual(
    settled.attempts.map((attempt) => attempt.classification),
    [
      { class: "availability", rule: "codex.usage-limit" },
      { class: "availability", rule: "claude.rate-limit" }
    ]
  );
  await runtime.close();
});

test("with no chain declared, an availability failure is the call's own failure, exactly as before", async () => {
  const codex = new ChainEngine("codex", [codexRefusal("usageLimitExceeded")]);
  const { runtime, records } = chainRuntime([codex], 1);

  assert.equal(await runtime.agent("work", { engine: "codex" }), null);
  const settled = records.at(-1)!;
  assert.equal(settled.status, "failed");
  assert.equal(settled.attempts[0]?.failure?.kind, "AppServerRequestError");
  // Classified all the same: the archive can be asked how often the tier
  // refused, chain or no chain.
  assert.deepEqual(settled.attempts[0]?.classification, { class: "availability", rule: "codex.usage-limit" });
  assert.deepEqual(settled.attempts[0]?.target, { engine: "codex", model: null });
  await runtime.close();
});

test("a malformed chain entry is rejected before any worker spawns", async () => {
  const codex = new ChainEngine("codex", []);
  const { runtime } = chainRuntime([codex], 1);
  const unsafeAgent = runtime.agent.bind(runtime) as unknown as (
    prompt: string,
    options: Record<string, unknown>
  ) => Promise<unknown>;

  for (const [chain, expected] of [
    [[], /chain must not be empty/],
    [[{ engine: "unknown", model: "glm-5.2" }], /entry 0 must name engine/],
    [[{ engine: "claude" }], /entry 0 must name its model/],
    [[{ engine: "claude", model: "opus", effort: "ultra" }], /entry 0 effort must be one of/],
    [[{ engine: "claude", model: "opus", cwd: "/elsewhere" }], /unrecognised key "cwd"/],
    ["opus", /must be an array/]
  ] as const) {
    await assert.rejects(
      () => unsafeAgent("work", { engine: "codex", fallback: chain }),
      (error: unknown) => {
        assert.ok(error instanceof FallbackTargetRejectedError);
        assert.match(error.message, expected);
        return true;
      }
    );
  }
  // An entry naming an engine this runtime does not carry: the validator
  // admits it, the runtime refuses it.
  await assert.rejects(
    () => runtime.agent("work", { engine: "codex", fallback: [{ engine: "claude", model: "opus" }] }),
    /the claude engine is not available to this run/
  );
  assert.equal(codex.dispatches.length, 0);
  await runtime.close();
});

test("a cross-engine advance re-resolves the capability strip against the answering engine and archives that route", async () => {
  // Enforcement routes are engine-specific: archiving Codex's route for a
  // Claude worker would let a reader believe the wrong mechanism restricted
  // the worker that actually answered. The chain re-resolves on advance.
  const codex = new ChainEngine("codex", [codexRefusal("usageLimitExceeded")]);
  const claude = new ChainEngine("claude", [answers("from claude")]);
  Object.assign(codex, { capabilities: { skills: { route: "config", detail: "thread/start overlay" }, agents: { route: "config", detail: "thread/start overlay" } } });
  Object.assign(claude, { capabilities: { skills: { route: "config", detail: "settings deny rules" }, agents: { route: "config", detail: "settings deny rules" } } });
  const { runtime, records } = chainRuntime([codex, claude], 1);

  await runtime.agent("restricted", {
    engine: "codex",
    model: "gpt-5.6-sol",
    strip: ["skills"],
    fallback: [{ engine: "claude", model: "opus" }]
  });
  const settled = records.at(-1)!;
  assert.deepEqual(settled.strip, {
    requested: ["skills"],
    enforcement: { skills: { route: "config", detail: "settings deny rules" } }
  });
  // The dispatch-time record (before any attempt) carried the declared
  // engine's route; the settlement carries the answering engine's.
  assert.deepEqual(records[0]?.strip?.enforcement, { skills: { route: "config", detail: "thread/start overlay" } });
  await runtime.close();
});

test("a chained leg's queued and execution times accumulate across the re-admission, never overwriting each other", async (context) => {
  let now = 1_000;
  context.mock.method(Date, "now", () => now);
  const codex = new ChainEngine("codex", [async () => {
    now += 11;
    return codexRefusal("serverOverloaded")();
  }]);
  const claude = new ChainEngine("claude", [async () => {
    now += 30;
    return turn("from claude");
  }]);
  codex.schedule = async (task) => { now += 7; return task(); };
  claude.schedule = async (task) => { now += 5; return task(); };
  const { runtime, records } = chainRuntime([codex, claude], 1);
  try {
    await runtime.agent("timed", { engine: "codex", model: "gpt-5.6-sol", fallback: [{ engine: "claude", model: "opus" }] });
    const settled = records.at(-1)!;
    // The controlled clock advances while queued (7 + 5) and while each
    // engine executes (11 + 30). The runtime derives both totals itself.
    assert.equal(settled.executionMs, 41);
    assert.equal(settled.queuedMs, 12);
  } finally {
    await runtime.close();
  }
});

// ---------------------------------------------------------------------------
// One retry rule on every engine: a thrown Codex
// failure spends an attempt and retries within the bound exactly as an
// empty answer does, the failure carried into the next attempt.
// ---------------------------------------------------------------------------

/** A transport whose first turns throw the scripted failures and whose next answers, recording every prompt it was sent. */
class ThrowThenAnswerTransport implements RuntimeTransport {
  readonly cwd = "/fake/repo";
  readonly prompts: string[] = [];
  #failures: Error[];
  #answer: string;

  constructor(failures: Error[], answer: string) {
    this.#failures = [...failures];
    this.#answer = answer;
  }

  async openThread(): Promise<string> {
    return "thread-1";
  }

  async runTurn(_threadId: string, prompt: string): Promise<TurnResult> {
    this.prompts.push(prompt);
    const failure = this.#failures.shift();
    if (failure !== undefined) {
      throw failure;
    }
    return turn(this.#answer);
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }
}

test("a thrown Codex failure spends an attempt and retries within the bound, and only what the worker can mend reaches the next attempt's prompt", async () => {
  const deadline = new TurnTimeoutError("turn on thread-1 timed out after 50ms", {
    kind: "turn",
    timeoutMs: 50,
    threadId: "thread-1"
  });
  const threadFailed = new AppServerSystemError("turn notification", { code: "threadFailed", message: "the thread failed" });
  const transport = new ThrowThenAnswerTransport([deadline, threadFailed], "third time lucky");
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 3 });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  assert.equal(await runtime.agent("keep trying", { engine: "codex" }), "third time lucky");

  // Three dispatches. The second is told of the limit it can keep to, in the
  // correction shape an empty answer gets; the third, after a failure that
  // was Codex's own, has its task alone.
  assert.equal(transport.prompts.length, 3);
  assert.equal(transport.prompts[0], "keep trying");
  assert.match(transport.prompts[1]!, /A previous attempt failed \(TurnTimeoutError\): the turn ran past its time limit of 50 milliseconds\. Correct it this time\.$/);
  assert.equal(transport.prompts[2], "keep trying");
  const settled = records.at(-1)!;
  assert.equal(settled.status, "complete");
  assert.deepEqual(
    settled.attempts.map((attempt) => [attempt.attempt, attempt.status, attempt.failure?.kind ?? null, attempt.classification]),
    [
      [1, "failed", "TurnTimeoutError", { class: "unclassified", rule: "codex.deadline" }],
      // The app-server's code is not one the table reads: recorded with the
      // honest null rule, and retried under the one rule all the same.
      [2, "failed", "AppServerSystemError", { class: "unclassified", rule: null }],
      [3, "complete", null, null]
    ]
  );
  await runtime.close();
});

test("each named Codex post-spawn failure exhausts the bound and settles with the last attempt's own cause", async () => {
  for (const [error, status, causeKind] of [
    [
      new TurnTimeoutError("turn on thread-1 timed out after 1000ms", { kind: "turn", timeoutMs: 1_000, threadId: "thread-1" }),
      "timed-out",
      "turn-timeout"
    ],
    [
      new TurnTimeoutError("turn/start request 7 timed out after 500ms", { kind: "request", timeoutMs: 500, method: "turn/start" }),
      "timed-out",
      "request-timeout"
    ],
    [new AppServerFirstOutputTimeoutError(250), "timed-out", "AppServerFirstOutputTimeoutError"],
    [new AppServerSystemError("turn notification", { code: "threadFailed", message: "the thread failed" }), "failed", null]
  ] as const) {
    const label = error.name;
    const transport = new ErrorTransport(error);
    const records: RuntimeAgentRecord[] = [];
    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    const runtime = new EnsembleRuntime({ transport, concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 3 });
    runtime.setRunRecorder({
      recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
      recordAgent: async (record) => {
        records.push(structuredClone(record));
      }
    } as RunRecordWriter);
    runtime.onEvent((event) => {
      if (event.method.endsWith("/agentFailed")) {
        events.push({ method: event.method, params: event.params });
      }
    });

    assert.equal(await runtime.agent("exhaust the bound", { engine: "codex", label: "stubborn" }), null, label);

    const settled = records.at(-1)!;
    assert.equal(settled.attempts.length, 3, label);
    assert.deepEqual(
      settled.attempts.map((attempt) => attempt.failure?.kind),
      [error.name, error.name, error.name],
      label
    );
    // The exhausting throw settles the record as a single-attempt throw
    // did: a deadline keeps `timed-out` and its kind, and the notice
    // carries the diagnosis seam's rendering rather than the class name.
    assert.equal(settled.status, status, label);
    assert.equal(settled.terminationCause?.kind ?? null, causeKind, label);
    assert.equal(events.length, 1, label);
    assert.equal(events[0]?.method, "codex/agentFailed", label);
    assert.equal(events[0]?.params.attempts, 3, label);
    assert.deepEqual(events[0]?.params.failure, { kind: error.name, message: error.message }, label);
    if (error instanceof TurnTimeoutError) {
      assert.match(String(events[0]?.params.diagnosis), /deadline/, label);
    }
    await runtime.close();
  }
});

test("the spawn boundary holds under the one rule: a pre-spawn rejection raised mid-attempt is never retried", async () => {
  // A strip found unenforceable as the thread is configured is the live
  // case; any member of the family thrown from an attempt behaves the same.
  let dispatches = 0;
  const engine: EngineAdapter = {
    name: "codex",
    concurrency: 1,
    schedule: async (task) => task(),
    createInvocation: () => ({
      runAttempt: async () => {
        dispatches += 1;
        throw new AgentOptionRejectedError("option judged as the thread was configured");
      }
    }),
    close: async () => undefined
  };
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 3 });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  await assert.rejects(() => runtime.agent("configure", { engine: "codex" }), AgentOptionRejectedError);
  assert.equal(dispatches, 1);
  assert.equal(records.at(-1)?.attempts.length, 1);
  await runtime.close();
});

// ---------------------------------------------------------------------------
// A dispatch Claude Code refused before the session existed is a
// substrate refusal — recorded with its class, never a spent attempt,
// advancing the chain or failing the run.
// ---------------------------------------------------------------------------

const REFUSAL_TEXT =
  "Claude Code refused to dispatch worker 'ensemble-1' in /scratch/blind (workspace declared sandboxed via CLAUDE_CODE_SANDBOXED): " +
  "Workspace not trusted. Run `claude` in /scratch/blind once and accept the trust prompt, then retry.";

/** A Claude dispatch refusal as the engine throws it: the control plane's error, no session behind it. */
function claudeDispatchRefused(): () => Promise<EngineAttemptResult> {
  return async () => {
    throw new ClaudeDispatchError(REFUSAL_TEXT);
  };
}

test("a refused Claude dispatch with no chain entry left throws out of agent(), recorded once and unspent", async () => {
  const claude = new ChainEngine("claude", [claudeDispatchRefused()]);
  const { runtime, records } = chainRuntime([claude], 3);

  await assert.rejects(() => runtime.agent("blind stage", { engine: "claude", model: "opus" }), ClaudeDispatchError);

  // The bound was 3 and the refusal identical each time it would have been
  // retried: one dispatch, one refused attempt on the record, and the
  // refusal itself is what the script (and the run) sees.
  assert.equal(claude.dispatches.length, 1);
  const settled = records.at(-1)!;
  assert.equal(settled.status, "failed");
  assert.deepEqual(
    settled.attempts.map((attempt) => [attempt.attempt, attempt.status, attempt.target, attempt.classification]),
    [[1, "failed", { engine: "claude", model: "opus" }, { class: "availability", rule: "claude.dispatch-refused" }]]
  );
  assert.deepEqual(settled.attempts[0]?.failure, { kind: "ClaudeDispatchError", message: REFUSAL_TEXT });
  assert.equal(settled.answeredBy, null);
  await runtime.close();
});

test("a refused Claude dispatch advances the chain where an entry remains, costing no attempt", async () => {
  const claude = new ChainEngine("claude", [claudeDispatchRefused()]);
  const codex = new ChainEngine("codex", [answers("from codex", "gpt-served-after-claude")]);
  const { runtime, records } = chainRuntime([claude, codex], 1);

  const output = await runtime.agent("blind stage", {
    engine: "claude",
    model: "opus",
    fallback: [{ engine: "codex", model: "gpt-6-sol" }]
  });

  assert.equal(output, "from codex");
  assert.equal(claude.dispatches.length, 1);
  const settled = records.at(-1)!;
  assert.equal(settled.status, "complete");
  // maxAttempts 1 and two attempt records: the refusal consumed none.
  assert.deepEqual(
    settled.attempts.map((attempt) => [attempt.attempt, attempt.status, attempt.target, attempt.classification]),
    [
      [1, "failed", { engine: "claude", model: "opus" }, { class: "availability", rule: "claude.dispatch-refused" }],
      [2, "complete", { engine: "codex", model: "gpt-6-sol" }, null]
    ]
  );
  assert.deepEqual(settled.answeredBy, { entry: 0, engine: "codex", model: "gpt-served-after-claude" });
  await runtime.close();
});

test("a held session's fallback answer never inherits the refused worker's served model", async () => {
  // The refused target reported its served model before refusing. The
  // fallback is a fresh worker that reports none, on the same engine and on
  // another, so neither its answer nor the session's later turns may name
  // the refused worker's model.
  const refusedServing = async (): Promise<EngineAttemptResult> => ({
    ...(await claudeRefusal(429, "rate_limit")()),
    resolvedModel: "claude-refused-served"
  });
  for (const fallback of [{ engine: "claude" as const, model: "sonnet" }, { engine: "codex" as const, model: "gpt-6-sol" }]) {
    const claude = new SessionChainEngine("claude", [refusedServing, answers("fallback answer"), answers("turn two")]);
    const codex = new SessionChainEngine("codex", [answers("fallback answer"), answers("turn two")]);
    const { runtime, records } = chainRuntime([claude, codex], 1);
    const session = runtime.createWorkerSession({ engine: "claude", model: "opus", fallback: [fallback] });

    assert.equal(await session.send("turn one"), "fallback answer");
    const turnOne = records.at(-1)!;
    assert.deepEqual(turnOne.attempts.map((attempt) => attempt.resolvedModel), ["claude-refused-served", null]);
    assert.deepEqual(turnOne.answeredBy, { entry: 0, engine: fallback.engine, model: null });
    assert.equal(turnOne.resolvedModel, null);

    assert.equal(await session.send("turn two"), "turn two");
    const turnTwo = records.at(-1)!;
    assert.equal(turnTwo.resolvedModel, null);
    assert.deepEqual(turnTwo.answeredBy, { entry: -1, engine: fallback.engine, model: null });
    await session.close();
    await runtime.close();
  }
});

test("a cross-engine answer keeps the requested header visibly distinct from the answering target", async () => {
  const claude = new ChainEngine("claude", [claudeDispatchRefused()]);
  const codex = new ChainEngine("codex", [answers("from codex", "gpt-6-luna-served")]);
  const { runtime, records } = chainRuntime([claude, codex], 1);

  await runtime.agent("blind stage", {
    engine: "claude",
    model: "synthetic-unavailable",
    fallback: [{ engine: "codex", model: "gpt-6-luna" }]
  });

  const settled = records.at(-1)!;
  assert.equal(settled.concurrencyGroup, "codex");
  assert.equal(settled.headerIdentity, "original_request");
  assert.deepEqual([settled.engine, settled.model], ["claude", "synthetic-unavailable"]);
  // answered_by names the entry and the model the engine reported serving.
  assert.deepEqual(settled.answeredBy, { entry: 0, engine: "codex", model: "gpt-6-luna-served" });
  assert.deepEqual(settled.attempts.map((attempt) => attempt.target.engine), ["claude", "codex"]);
  await runtime.close();
});

test("a budget rejection before cross-engine re-admission keeps the last admitted concurrency group", async () => {
  const codex = new ChainEngine("codex", [codexRefusal("usageLimitExceeded")]);
  const claude = new ChainEngine("claude", [answers("must not dispatch")]);
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([codex, claude]),
    cwd: "/fake/repo",
    budgetCeilings: { claude: 1 },
    defaultMaxAttempts: 1
  });
  runtime.setRunRecorder({ recordAgent: async (record) => { records.push(structuredClone(record)); } } as RunRecordWriter);
  runtime.budget.record("claude", {
    threadId: "earlier-thread", turnId: "earlier-turn", last: usage(1), total: usage(1), raw: {}
  });

  await assert.rejects(() => runtime.agent("work", {
    engine: "codex", fallback: [{ engine: "claude", model: "opus" }]
  }), BudgetExceededError);
  const settled = records.at(-1)!;
  assert.equal(settled.status, "failed");
  assert.equal(settled.concurrencyGroup, "codex");
  assert.deepEqual(settled.attempts.map((attempt) => attempt.target.engine), ["codex"]);
  assert.equal(claude.dispatches.length, 0);
  await runtime.close();
});

test("a single-target call retains its requested header and labels it as such", async () => {
  const codex = new ChainEngine("codex", [answers("from codex", "gpt-6-luna-served")]);
  const { runtime, records } = chainRuntime([codex], 1);

  await runtime.agent("single target", { engine: "codex", model: "gpt-6-luna" });

  const settled = records.at(-1)!;
  assert.equal(settled.headerIdentity, "original_request");
  assert.deepEqual([settled.engine, settled.model, settled.concurrencyGroup], ["codex", "gpt-6-luna", "codex"]);
  assert.deepEqual(settled.answeredBy, { entry: -1, engine: "codex", model: "gpt-6-luna-served" });
  await runtime.close();
});

test("a refused Claude dispatch propagates through parallel(), failing the run rather than nulling the slot", async () => {
  // The failure cross-engine verification exists to prevent: a fan-out
  // whose Claude legs were all refused must not read as a two-family result
  // with the Claude half `null`.
  const claude = new ChainEngine("claude", [claudeDispatchRefused(), claudeDispatchRefused()]);
  const { runtime } = chainRuntime([claude], 3);

  await assert.rejects(
    () =>
      parallel(
        [
          () => runtime.agent("first blind leg", { engine: "claude", model: "opus" }),
          () => runtime.agent("second blind leg", { engine: "claude", model: "opus" })
        ],
        () => undefined
      ),
    ClaudeDispatchError
  );
  await runtime.close();
});

// ---------------------------------------------------------------------------
// The pre-spawn boundary on Codex: a substrate that never started (or is
// already gone) when a thread is asked for is a substrate refusal, not a
// spent attempt.
// ---------------------------------------------------------------------------

/** A transport whose substrate never comes up: every thread open fails the handshake. */
class UnstartableTransport implements RuntimeTransport {
  readonly cwd = "/fake/repo";
  opens = 0;

  async openThread(): Promise<string> {
    this.opens += 1;
    throw new AppServerStartupTimeoutError(50);
  }

  async runTurn(): Promise<TurnResult> {
    throw new Error("a thread was never opened, so no turn can run");
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }
}

test("a Codex substrate that cannot start refuses the dispatch pre-spawn: one recorded, unspent attempt and a throw", async () => {
  const transport = new UnstartableTransport();
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({ transport, cwd: "/fake/repo", concurrencyCaps: { codex: 1 }, defaultMaxAttempts: 3 });
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record) => {
      records.push(structuredClone(record));
    }
  } as RunRecordWriter);

  await assert.rejects(() => runtime.agent("never served", { engine: "codex" }), CodexSubstrateRefusedError);

  // The bound was 3, the refusal identical each time: one thread open, one
  // refused attempt with its class, and the run sees the refusal itself.
  assert.equal(transport.opens, 1);
  const settled = records.at(-1)!;
  assert.equal(settled.status, "failed");
  assert.deepEqual(
    settled.attempts.map((attempt) => [attempt.attempt, attempt.status, attempt.failure?.kind, attempt.classification]),
    [[1, "failed", "CodexSubstrateRefusedError", { class: "availability", rule: "codex.substrate-refused" }]]
  );
  assert.match(
    settled.attempts[0]?.failure?.message ?? "",
    /Codex app-server could not serve a thread in \/fake\/repo: codex app-server initialize handshake timed out after 50ms/
  );
  await runtime.close();
});

test("a Codex substrate refusal advances the chain to a Claude target, costing no attempt", async () => {
  const transport = new UnstartableTransport();
  const codex = new CodexEngineAdapter({ transport, concurrency: 1 });
  const claude = new ChainEngine("claude", [answers("from claude", "claude-served-after-codex")]);
  const { runtime, records } = chainRuntime([codex, claude], 1);

  const output = await runtime.agent("blind stage", {
    engine: "codex",
    model: "gpt-6-sol",
    fallback: [{ engine: "claude", model: "opus" }]
  });

  assert.equal(output, "from claude");
  assert.equal(transport.opens, 1);
  const settled = records.at(-1)!;
  assert.equal(settled.status, "complete");
  assert.deepEqual(
    settled.attempts.map((attempt) => [attempt.attempt, attempt.status, attempt.target, attempt.classification]),
    [
      [1, "failed", { engine: "codex", model: "gpt-6-sol" }, { class: "availability", rule: "codex.substrate-refused" }],
      [2, "complete", { engine: "claude", model: "opus" }, null]
    ]
  );
  assert.deepEqual(settled.answeredBy, { entry: 0, engine: "claude", model: "claude-served-after-codex" });
  await runtime.close();
});

test("credential text in substrate failures still advances the fallback chain", async () => {
  for (const engine of ["codex", "claude"] as const) {
    for (const schema of [false, true]) {
      const failure = engine === "codex"
        ? new AppServerExitedError("Recent stderr: 401 Unauthorized")
        : new ClaudeDispatchError("launch refused: authentication failed");
      const failing = new ChainEngine(engine, [async () => { throw failure; }]);
      const fallbackEngine = engine === "codex" ? "claude" : "codex";
      const fallback = new ChainEngine(fallbackEngine, [answers(schema ? '{"answer":"fallback"}' : "fallback")]);
      const { runtime, records } = chainRuntime([failing, fallback], 1);
      try {
        const output = await runtime.agent("work", {
          engine,
          ...(schema ? { schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] } } : {}),
          fallback: [{ engine: fallbackEngine, model: "fallback-model" }]
        });
        assert.deepEqual(output, schema ? { answer: "fallback" } : "fallback");
        const settled = records.at(-1)!;
        assert.equal(settled.attempts[0]?.failure?.message, failure.message);
        assert.equal(settled.attempts[0]?.classification?.class, "availability");
        assert.equal(settled.answeredBy?.engine, fallbackEngine);
        assert.equal(settled.attempts.length, 2);
      } finally {
        await runtime.close();
      }
    }
  }
});

// ---------------------------------------------------------------------------
// The chain made visible: each failed attempt's recorded decision, and the
// notices that carry the record's account of the chain to the terminal.
// ---------------------------------------------------------------------------

/** The chain's notices and the failure notice, in the order the runtime announced them. */
function chainNotices(runtime: EnsembleRuntime): Array<{ method: string; params: Record<string, unknown> }> {
  const notices: Array<{ method: string; params: Record<string, unknown> }> = [];
  runtime.onEvent((event) => {
    if (/\/(chainAdvanced|chainNotConsulted|agentFailed)$/.test(event.method)) {
      notices.push({ method: event.method, params: event.params });
    }
  });
  return notices;
}

test("an answer from a chain entry records each refused attempt as advanced and announces the refused declared target", async () => {
  // Two refusals, then an answer from the second entry on another engine:
  // the notice names the declared target and its own refusal, how many
  // targets refused, and the entry that answered — all read off the record.
  const codex = new ChainEngine("codex", [codexRefusal("usageLimitExceeded"), codexRefusal("serverOverloaded")]);
  const claude = new ChainEngine("claude", [answers("from claude", "opus")]);
  const { runtime, records } = chainRuntime([codex, claude], 1);
  const notices = chainNotices(runtime);

  const output = await runtime.agent("work", {
    engine: "codex",
    model: "gpt-6-sol",
    label: "reviewer",
    fallback: [
      { engine: "codex", model: "gpt-6-luna" },
      { engine: "claude", model: "opus" }
    ]
  });

  assert.equal(output, "from claude");
  const settled = records.at(-1)!;
  assert.deepEqual(
    settled.attempts.map((attempt) => [attempt.target.model, attempt.chainDecision]),
    [
      ["gpt-6-sol", "advanced"],
      ["gpt-6-luna", "advanced"],
      // A complete attempt leaves nothing to decide.
      ["opus", null]
    ]
  );
  // Tagged with the engine that answered, as every notice carries the tag of
  // the target the call ended on.
  assert.deepEqual(notices, [
    {
      method: "claude/chainAdvanced",
      params: {
        agentId: 1,
        label: "reviewer",
        phase: null,
        refused: { engine: "codex", model: "gpt-6-sol" },
        refusal: settled.attempts[0]!.failure,
        targetsRefused: 2,
        refusals: settled.attempts.slice(0, 2).map(attempt => ({
          target: attempt.target, failure: attempt.failure, classification: attempt.classification
        })),
        answeredBy: { entry: 1, engine: "claude", model: "opus" }
      }
    }
  ]);
  assert.equal(settled.attempts[0]?.failure?.kind, "AppServerRequestError");
  await runtime.close();
});

test("an output failure retries in place then leaves the remaining chain unconsulted", async () => {
  const codex = new ChainEngine("codex", [answers(""), answers("")]);
  const claude = new ChainEngine("claude", []);
  const { runtime, records } = chainRuntime([codex, claude], 2);
  const notices = chainNotices(runtime);

  assert.equal(
    await runtime.agent("work", { engine: "codex", model: "gpt-6-sol", fallback: [{ engine: "claude", model: "opus" }] }),
    null
  );
  assert.equal(claude.dispatches.length, 0);
  const settled = records.at(-1)!;
  assert.deepEqual(
    settled.attempts.map((attempt) => [attempt.classification?.class, attempt.chainDecision]),
    [
      ["output", "retried-in-place"],
      ["output", "chain-not-consulted"]
    ]
  );
  // The final output failure cannot advance the chain; both notices name
  // the one target the call reached.
  assert.deepEqual(
    notices.map((notice) => [notice.method, notice.params.attempts, notice.params.targetsTried]),
    [["codex/chainNotConsulted", undefined, undefined], ["codex/agentFailed", 2, 1]]
  );
  await runtime.close();
});

test("a fallback placement failure counts only the target actually dispatched", async () => {
  const codex = new ChainEngine("codex", [codexRefusal("usageLimitExceeded")]);
  const claude = new ChainEngine("claude", []);
  claude.createInvocation = () => { throw new Error("fallback placement failed"); };
  const { runtime, records } = chainRuntime([codex, claude], 1);
  const notices = chainNotices(runtime);
  await runtime.agent("work", {
    engine: "codex", model: "gpt-6-sol", fallback: [{ engine: "claude", model: "sonnet" }]
  }).catch(() => undefined);
  assert.equal(codex.dispatches.length, 1);
  assert.equal(claude.dispatches.length, 0);
  assert.deepEqual(records.at(-1)?.attempts.map((attempt) => attempt.target.engine), ["codex"]);
  assert.equal(notices.find((notice) => notice.method.endsWith("/agentFailed"))?.params.targetsTried, 1);
  await runtime.close();
});

test("an invocation close failure after a completed correction names the close error", async () => {
  let attempts = 0;
  const engine: EngineAdapter = {
    name: "codex", concurrency: 1, schedule: async (task) => task(),
    createInvocation: () => ({
      runAttempt: async () => ++attempts === 1 ? turn("") : turn("answered"),
      close: async () => { throw new Error("invocation close failed"); }
    }),
    close: async () => undefined
  };
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 2 });
  runtime.setRunRecorder({ recordAgent: async (record) => { records.push(structuredClone(record)); } } as RunRecordWriter);
  const notices = chainNotices(runtime);
  assert.deepEqual(await runtime.agent("correct", { engine: "codex", identity: true }), {
    label: null, phase: null, output: null,
    failure: { kind: "Error", message: "invocation close failed" },
    answeredBy: null
  });
  const settled = records.at(-1)!;
  assert.deepEqual(settled.attempts.map((attempt) => attempt.status), ["failed", "complete"]);
  assert.equal(settled.terminationCause?.message, "invocation close failed");
  assert.deepEqual(notices.find((notice) => notice.method.endsWith("/agentFailed"))?.params.failure,
    { kind: "Error", message: "invocation close failed" });
  await runtime.close();
});

test("an undescribed close rejection after a completed attempt never claims no attempt was recorded", async () => {
  for (const rejection of [new Error(""), {}]) {
    for (const retry of [false, true]) {
      let attempts = 0;
      const engine: EngineAdapter = {
        name: "codex", concurrency: 1, schedule: async (task) => task(),
        createInvocation: () => ({
          runAttempt: async () => retry && ++attempts === 1 ? turn("") : turn("answered"),
          close: async () => { throw rejection; }
        }),
        close: async () => undefined
      };
      const records: RuntimeAgentRecord[] = [];
      const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 2 });
      runtime.setRunRecorder({ recordAgent: async (record) => { records.push(structuredClone(record)); } } as RunRecordWriter);
      assert.equal(await runtime.agent("work", { engine: "codex" }), null);
      const settled = records.at(-1)!;
      assert.deepEqual(settled.attempts.map((attempt) => attempt.status), retry ? ["failed", "complete"] : ["complete"]);
      assert.equal(settled.terminationCause?.kind, "unavailable");
      assert.match(settled.terminationCause?.message ?? "", /after an attempt/);
      assert.doesNotMatch(settled.terminationCause?.message ?? "", /no attempt recorded/);
      await runtime.close();
    }
  }
});

test("an unrecognised failure with a chain entry remaining records chain-not-consulted and announces it once", async () => {
  const threadFailed = (): (() => Promise<EngineAttemptResult>) => async () => {
    throw new AppServerSystemError("turn notification", { code: "threadFailed", message: "the thread failed" });
  };
  const codex = new ChainEngine("codex", [threadFailed(), threadFailed(), answers("in place")]);
  const claude = new ChainEngine("claude", []);
  const { runtime, records } = chainRuntime([codex, claude], 3);
  const notices = chainNotices(runtime);

  assert.equal(
    await runtime.agent("work", { engine: "codex", model: "gpt-6-sol", fallback: [{ engine: "claude", model: "opus" }] }),
    "in place"
  );
  // The chain advances on availability alone: the declared entry was never
  // asked, and the record says so on each attempt it applied to.
  assert.equal(claude.dispatches.length, 0);
  const settled = records.at(-1)!;
  assert.deepEqual(
    settled.attempts.map((attempt) => [attempt.classification, attempt.chainDecision]),
    [
      [{ class: "unclassified", rule: null }, "chain-not-consulted"],
      [{ class: "unclassified", rule: null }, "chain-not-consulted"],
      [null, null]
    ]
  );
  assert.deepEqual(notices, [
    {
      method: "codex/chainNotConsulted",
      params: {
        agentId: 1,
        label: null,
        phase: null,
        attempt: 1,
        target: { engine: "codex", model: "gpt-6-sol" },
        failure: settled.attempts[0]!.failure,
        classification: settled.attempts[0]!.classification,
        chainEntries: 1
      }
    }
  ]);
  assert.equal(settled.attempts[0]?.failure?.kind, "AppServerSystemError");
  await runtime.close();
});

test("a Claude worker's provider answering with a server error moves the call to its next chain entry", async () => {
  const claude = new ChainEngine("claude", [claudeRefusal(500, "server_error", "API Error: 500 Internal server error")]);
  const { runtime, records } = chainRuntime([claude, new ChainEngine("codex", [answers("from codex")])], 3);
  assert.equal(await runtime.agent("work", { engine: "claude", fallback: [{ engine: "codex", model: "m" }] }), "from codex");
  assert.deepEqual(records.at(-1)?.attempts.map(({ classification }) => classification), [
    { class: "availability", rule: "claude.provider-internal-error" }, null
  ]);
  await runtime.close();
});

test("a recognised client refusal leaves untried fallback entries unconsulted, never exhausted", async () => {
  for (const maxAttempts of [1, 2]) {
    const claude = new ChainEngine("claude", Array.from({ length: maxAttempts }, () =>
      claudeRefusal(400, "invalid_request", "API Error: 400 request rejected")));
    const codex = new ChainEngine("codex", []);
    const { runtime, records } = chainRuntime([claude, codex], maxAttempts);
    const notices = chainNotices(runtime);
    assert.equal(await runtime.agent("work", {
      engine: "claude", model: "bad", fallback: [{ engine: "codex", model: "unused" }]
    }), null);
    const settled = records.at(-1)!;
    assert.equal(codex.dispatches.length, 0);
    assert.equal(settled.attempts.length, maxAttempts);
    assert.ok(settled.attempts.every(attempt => attempt.chainDecision === "chain-not-consulted"));
    assert.deepEqual(settled.attempts[0]?.classification, { class: "unclassified", rule: "claude.api-refusal" });
    assert.equal(notices.filter(notice => notice.method.endsWith("/chainNotConsulted")).length, 1);
    await runtime.close();
  }
});

test("a failure on a fallback entry does not claim later entries were exhausted", async () => {
  const codex = new ChainEngine("codex", [codexRefusal("usageLimitExceeded"), answers("unused")]);
  const claude = new ChainEngine("claude", [claudeRefusal(400, "invalid_request", "API Error: 400 unknown provider for model bad")]);
  const { runtime, records } = chainRuntime([codex, claude], 1);
  assert.equal(await runtime.agent("work", {
    engine: "codex", model: "primary", fallback: [
      { engine: "claude", model: "bad" }, { engine: "codex", model: "unused" }
    ]
  }), null);
  const settled = records.at(-1)!;
  assert.deepEqual(settled.attempts.map(attempt => attempt.chainDecision), ["advanced", "chain-not-consulted"]);
  assert.equal(settled.attempts[1]?.failure?.kind, "model-not-found");
  assert.equal(codex.dispatches.length, 1);
  assert.equal(settled.answeredBy, null);
  await runtime.close();
});

test("every target refused records advanced then exhausted, and the failure notice counts the targets tried", async () => {
  const codex = new ChainEngine("codex", [codexRefusal("usageLimitExceeded")]);
  const claude = new ChainEngine("claude", [claudeRefusal(429, "rate_limit")]);
  const { runtime, records } = chainRuntime([codex, claude], 1);
  const notices = chainNotices(runtime);

  assert.equal(
    await runtime.agent("work", { engine: "codex", model: "gpt-6-sol", fallback: [{ engine: "claude", model: "opus" }] }),
    null
  );
  const settled = records.at(-1)!;
  assert.deepEqual(
    settled.attempts.map((attempt) => attempt.chainDecision),
    ["advanced", "exhausted"]
  );
  // The last target's own failure, under that target's engine tag, with
  // the count of targets the chain tried.
  assert.deepEqual(
    notices.map((notice) => [notice.method, notice.params.attempts, notice.params.targetsTried, notice.params.failure]),
    [["claude/agentFailed", 2, 2, settled.attempts[1]!.failure]]
  );
  await runtime.close();
});

test("a refusal thrown on the chain's last target announces the exhaustion before the throw reaches the script", async () => {
  const claude = new ChainEngine("claude", [claudeDispatchRefused(), claudeDispatchRefused()]);
  const { runtime, records } = chainRuntime([claude], 3);
  const notices = chainNotices(runtime);

  await assert.rejects(
    () => runtime.agent("blind stage", { engine: "claude", model: "haiku", fallback: [{ engine: "claude", model: "sonnet" }] }),
    ClaudeDispatchError
  );
  const settled = records.at(-1)!;
  assert.deepEqual(
    settled.attempts.map((attempt) => [attempt.target.model, attempt.chainDecision]),
    [
      ["haiku", "advanced"],
      ["sonnet", "exhausted"]
    ]
  );
  assert.deepEqual(
    notices.map((notice) => [notice.method, notice.params.attempts, notice.params.targetsTried, notice.params.failure]),
    [["claude/agentFailed", 2, 2, { kind: "ClaudeDispatchError", message: REFUSAL_TEXT }]]
  );
  await runtime.close();
});

test("run settlement leaves an in-flight chained attempt without a chain decision", async () => {
  let markStarted: (() => void) | undefined;
  let rejectAttempt: ((error: Error) => void) | undefined;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const codex = new ChainEngine("codex", [() => new Promise<EngineAttemptResult>((_, reject) => {
    rejectAttempt = reject;
    markStarted?.();
  })]);
  codex.close = async () => { rejectAttempt?.(new AppServerExitedError("codex app-server closed")); };
  const claude = new ChainEngine("claude", [answers("fallback should not run")]);
  const { runtime, records } = chainRuntime([codex, claude], 1);

  const agent = runtime.agent("run past the end", {
    engine: "codex", model: "gpt-6-sol", fallback: [{ engine: "claude", model: "sonnet" }]
  });
  await started;
  await runtime.close("interrupted");
  await assert.rejects(agent, AppServerExitedError);

  const settled = records.at(-1)!;
  assert.equal(settled.status, "interrupted");
  assert.equal(settled.attempts.length, 1);
  assert.deepEqual(settled.attempts[0]?.classification, { class: "unclassified", rule: "run-settlement" });
  assert.equal(settled.attempts[0]?.chainDecision, null);
  assert.equal(claude.dispatches.length, 0);
});

test("a deadline observed during shutdown records the run cause and retains the deadline observation", async () => {
  let markStarted: (() => void) | undefined;
  let rejectAttempt: ((error: Error) => void) | undefined;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const engine = new ChainEngine("codex", [() => new Promise<EngineAttemptResult>((_, reject) => {
    rejectAttempt = reject;
    markStarted?.();
  })]);
  engine.close = async () => {
    rejectAttempt?.(new TurnTimeoutError("turn reached its deadline", { kind: "turn", timeoutMs: 50, threadId: "thread-1" }));
  };
  const { runtime, records } = chainRuntime([engine], 1);
  const worker = runtime.agent("wait", { engine: "codex" });
  worker.catch(() => undefined);
  await started;
  await runtime.close("interrupted");
  await assert.rejects(worker, TurnTimeoutError);
  const settled = records.at(-1)!;
  assert.equal(settled.status, "interrupted");
  assert.equal(settled.terminationCause?.kind, "run-interrupted");
  assert.equal(settled.attempts[0]?.failure?.kind, "run-interrupted");
  assert.equal(settled.attempts[0]?.observedFailure?.kind, "TurnTimeoutError");
});

test("with no chain declared, no attempt carries a chain decision and no chain notice is announced", async () => {
  const codex = new ChainEngine("codex", [codexRefusal("usageLimitExceeded"), answers("")]);
  const { runtime, records } = chainRuntime([codex], 2);
  const notices = chainNotices(runtime);

  assert.equal(await runtime.agent("work", { engine: "codex" }), null);
  const settled = records.at(-1)!;
  assert.deepEqual(
    settled.attempts.map((attempt) => attempt.chainDecision),
    [null, null]
  );
  assert.deepEqual(
    notices.map((notice) => [notice.method, notice.params.targetsTried]),
    [["codex/agentFailed", null]]
  );
  await runtime.close();
});


for (const structured of [false, true]) {
  test(`live transcript writes drain before ${structured ? "schema" : "text"} retries and settlement`, async () => {
    const starts: Array<{ id: number; attempt: number; at: string }> = [];
    const writes: Array<{ id: number; attempt: number; event: unknown }> = [];
    const snapshots: RuntimeAgentRecord[] = [];
    const callbacks: TurnStartOptions[] = [];
    const transport = new FakeTransport([turn(structured ? "invalid JSON" : ""), turn(structured ? '{"answer":"yes"}' : "yes")]);
    const runTurn = transport.runTurn.bind(transport);
    transport.runTurn = async (thread, prompt, options) => {
      assert.equal(starts.at(-1)?.attempt, callbacks.length + 1, "publish attempt start before invoking the engine");
      if (callbacks.length > 0) assert.equal(writes.length, callbacks.length, "retry outran transcript persistence");
      callbacks.push(options);
      options.onTranscriptEvent?.({ thread });
      return runTurn(thread, prompt, options);
    };
    const runtime = new EnsembleRuntime({ transport, defaultMaxAttempts: 2 });
    runtime.setRunRecorder({
      recordAgent: async (record: RuntimeAgentRecord) => { snapshots.push(structuredClone(record)); },
      recordAttemptEnd: ignoreAttemptEnd,
      recordAttemptStart: async (id: number, { attempt, startedAt: at }: LiveAttemptStart) => { starts.push({ id, attempt, at }); },
      appendLiveTranscript: async (id: number, attempt: number, event: unknown) => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        writes.push({ id, attempt, event });
      }
    } as unknown as RunRecordWriter);
    try {
      const result = await runtime.agent("answer", { engine: "codex", ...(structured ? { schema } : {}) });
      assert.deepEqual(result, structured ? { answer: "yes" } : "yes");
      assert.deepEqual(writes.map(({ id, attempt }) => [id, attempt]), [[1, 1], [1, 2]]);
      const settled = snapshots.at(-1)!;
      assert.equal(settled.status, "complete");
      assert.deepEqual(starts.map(({ at }) => at), settled.attempts.map(({ startedAt }) => startedAt));
      for (const callback of callbacks) callback.onTranscriptEvent?.({ late: true });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(writes.length, 2, "late callback modified a completed attempt");
    } finally {
      await runtime.close();
    }
  });
}

test("live archive write failures report the agent and preserve its answer", async () => {
  const transport = new FakeTransport([turn("yes")]);
  const runTurn = transport.runTurn.bind(transport);
  transport.runTurn = async (thread, prompt, options) => {
    options.onTranscriptEvent?.({ thread });
    return runTurn(thread, prompt, options);
  };
  const runtime = new EnsembleRuntime({ transport, defaultMaxAttempts: 1 });
  const failures: Array<{ agentId: unknown; message: unknown }> = [];
  runtime.onEvent((event) => {
    if (event.method === "runRecord/writeFailed") failures.push({ agentId: event.params.agentId, message: event.params.message });
  });
  runtime.setRunRecorder({
    recordAgent: async () => undefined,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAttemptStart: async () => { throw new Error("start unavailable"); },
    appendLiveTranscript: async () => { throw new Error("append unavailable"); }
  } as unknown as RunRecordWriter);
  try {
    assert.equal(await runtime.agent("answer", { engine: "codex" }), "yes");
    assert.deepEqual(failures, [
      { agentId: 1, message: "start unavailable" },
      { agentId: 1, message: "append unavailable" }
    ], "both live write failures must identify the agent without losing its answer");
  } finally {
    await runtime.close();
  }
});

test("runtime drains pending transcript writes before shutdown settlement", async () => {
  const transport = new ClosingTransport();
  // Install a turn callback at the adapter boundary, before its close rejects.
  const adapter = new CodexEngineAdapter({ transport, concurrency: 1 });
  const createInvocation = adapter.createInvocation.bind(adapter);
  adapter.createInvocation = (prompt, options) => {
    const invocation = createInvocation(prompt, options);
    return { ...invocation, runAttempt: (context) => {
      context.onTranscriptEvent?.({ beforeShutdown: true });
      return invocation.runAttempt(context);
    } };
  };
  let releaseWrite!: () => void;
  const pendingWrite = new Promise<void>((resolve) => { releaseWrite = resolve; });
  let settled = false;
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([adapter]), defaultMaxAttempts: 1 });
  runtime.setRunRecorder({
    recordAgent: async (record: RuntimeAgentRecord) => { if (record.status !== "in-progress") settled = true; },
    recordAttemptEnd: ignoreAttemptEnd,
    recordAttemptStart: async () => undefined,
    appendLiveTranscript: async () => pendingWrite
  } as unknown as RunRecordWriter);
  const call = runtime.agent("work", { engine: "codex" });
  void call.catch(() => undefined);
  await transport.started;
  const close = runtime.close();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "shutdown settled before the last transcript write");
  releaseWrite();
  await close;
  await assert.rejects(call, AppServerExitedError);
  assert.equal(settled, true);
});


test("fallback targets publish their own transcript and reject callbacks from the refused target", async () => {
  const codex = new ChainEngine("codex", [codexRefusal("usageLimitExceeded")]);
  const claude = new ChainEngine("claude", [answers("yes")]);
  let refusedContext: EngineAttemptContext | undefined;
  const starts: Array<[number, number]> = [];
  const writes: Array<[number, number, unknown]> = [];
  const codexInvocation = codex.createInvocation.bind(codex);
  codex.createInvocation = (prompt, options) => {
    const invocation = codexInvocation(prompt, options);
    return { runAttempt: (context) => {
      refusedContext = context;
      context.onTranscriptEvent?.({ refused: true });
      return invocation.runAttempt(context);
    } };
  };
  const claudeInvocation = claude.createInvocation.bind(claude);
  claude.createInvocation = (prompt, options) => {
    const invocation = claudeInvocation(prompt, options);
    return { runAttempt: (context) => {
      assert.deepEqual(starts, [[1, 1], [1, 2]], "fallback must publish the admitted target as a distinct attempt");
      refusedContext?.onTranscriptEvent?.({ late: true });
      context.onTranscriptPath?.("/fake/claude/session.jsonl");
      context.onTranscriptPath?.("/fake/claude/session.jsonl");
      return invocation.runAttempt(context);
    } };
  };
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([codex, claude]), defaultMaxAttempts: 1 });
  runtime.setRunRecorder({
    recordAgent: async () => undefined,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAttemptStart: async (id: number, { attempt }: LiveAttemptStart) => { starts.push([id, attempt]); },
    appendLiveTranscript: async (id: number, attempt: number, event: unknown) => { writes.push([id, attempt, event]); },
    referenceEngineTranscript: async (id: number, attempt: number, file: string) => { writes.push([id, attempt, file]); }
  } as unknown as RunRecordWriter);
  try {
    assert.equal(await runtime.agent("answer", { engine: "codex", fallback: [{ engine: "claude", model: "test-claude" }] }), "yes");
    assert.deepEqual(writes, [[1, 1, { refused: true }], [1, 2, "/fake/claude/session.jsonl"]]);
  } finally {
    await runtime.close();
  }
});


test("fallback admission clears the refused attempt from a queued archive record", async () => {
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-fallback-live-record-"));
  const writer = await RunRecordWriter.start({
    storeDir: store, cwd: process.cwd(), runUuid: "fallback-live-record",
    workflowPath: path.join(store, "workflow.js"), workflowSource: "return true;",
    args: [], cliFlags: { jsonArgs: false }
  });
  let release!: () => void;
  let entered!: () => void;
  const occupied = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const claude = new ChainEngine("claude", [async () => { entered(); await blocked; return turn("blocker done"); }, answers("fallback done")], 1);
  const codex = new ChainEngine("codex", [codexRefusal("usageLimitExceeded")], 1);
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([codex, claude]), defaultMaxAttempts: 1 });
  runtime.setRunRecorder(writer);
  const blocker = runtime.agent("blocker", { engine: "claude" });
  await occupied;
  const fallback = runtime.agent("fallback", { engine: "codex", label: "fallback", fallback: [{ engine: "claude", model: "test-claude" }] });
  try {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const state = runtime.progress.snapshot().agents.find((agent) => agent.label === "fallback");
      if (state?.engine === "claude" && state.state === "queued" && state.waitingOn?.kind === "admission") {
        assert.equal(state.waitingOn.gate, "engine-cap");
        assert.deepEqual(runtime.progress.snapshot().agentCeiling, { limit: null, active: 1 });
        break;
      }
      assert.ok(Date.now() < deadline, "fallback never reached the occupied target's queue");
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const record = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000002/agent.json"), "utf8"));
    assert.equal(record.status, "in-progress");
    assert.equal(record.current_attempt, undefined, "queued fallback still claims an executing attempt");
    release();
    assert.equal(await fallback, "fallback done");
    assert.equal(runtime.progress.snapshot().agents.find((agent) => agent.label === "fallback")?.waitingOn, null);
    const settled = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000002/agent.json"), "utf8"));
    assert.deepEqual(settled.attempts.map((attempt: { target: { engine: string } }) => attempt.target.engine), ["codex", "claude"]);
    assert.equal(settled.current_attempt, undefined);
  } finally {
    release();
    await Promise.allSettled([blocker, fallback]);
    await runtime.close();
    await writer.finish({ status: "complete", exitCode: 0, result: null });
    await rm(store, { recursive: true, force: true });
  }
});

for (const boundary of ["retry", "settlement"] as const) {
  test(`archive execution stays visible across ${boundary} publication`, async () => {
    const store = await mkdtemp(path.join(tmpdir(), `ensemble-attempt-${boundary}-`));
    const writer = await RunRecordWriter.start({
      storeDir: store, cwd: process.cwd(), runUuid: `attempt-${boundary}`,
      workflowPath: path.join(store, "workflow.js"), workflowSource: "return true;",
      args: [], cliFlags: { jsonArgs: false }
    });
    let entered!: () => void;
    let release!: () => void;
    const reachedBoundary = new Promise<void>((resolve) => { entered = resolve; });
    const publication = new Promise<void>((resolve) => { release = resolve; });
    const recordStart = writer.recordAttemptStart.bind(writer);
    writer.recordAttemptStart = async (id, start) => {
      if (boundary === "retry" && start.attempt === 2) {
        entered();
        await publication;
      }
      await recordStart(id, start);
    };
    const recordAgent = writer.recordAgent.bind(writer);
    writer.recordAgent = async (record) => {
      if (boundary === "settlement" && record.status !== "in-progress") {
        entered();
        await publication;
      }
      await recordAgent(record);
    };
    const transport = new FakeTransport([turn("invalid JSON"), turn('{"answer":"yes"}')]);
    const runtime = new EnsembleRuntime({ transport, defaultMaxAttempts: 2 });
    runtime.setRunRecorder(writer);
    const call = runtime.agent("answer", { engine: "codex", schema });
    void call.catch(() => undefined);
    try {
      await reachedBoundary;
      const file = path.join(writer.archiveDir, "agents/000001/agent.json");
      const running = JSON.parse(await readFile(file, "utf8"));
      assert.equal(running.status, "in-progress");
      assert.equal(running.current_attempt?.attempt, boundary === "retry" ? 1 : 2,
        `archive classified an admitted worker as queued during ${boundary}`);
      release();
      assert.deepEqual(await call, { answer: "yes" });
      const settled = JSON.parse(await readFile(file, "utf8"));
      assert.equal(settled.status, "complete");
      assert.equal(settled.current_attempt, undefined);
    } finally {
      release();
      await Promise.allSettled([call]);
      await runtime.close();
      await writer.finish({ status: "complete", exitCode: 0, result: null });
      await rm(store, { recursive: true, force: true });
    }
  });
}


test("runtime supervision follows live evidence, retry spend and settlement without an archive", async () => {
  let clock = 100;
  const observations: Array<{ agent: LiveAgentSnapshot; clock: number; calls: number }> = [];
  class ObservedTransport extends FakeTransport {
    calls = 0;
    override async runTurn(threadId: string, _prompt: string, options: TurnStartOptions & TurnProgressObserver): Promise<TurnResult> {
      this.calls += 1;
      const event = { threadId, turnId: String(this.calls), last: usage(7), total: usage(7), raw: {} };
      options.onIdentity?.({ resolvedModel: "served", resolvedEffort: "medium" });
      options.onOutput?.();
      clock += 10;
      options.onOutput?.();
      options.onUsage?.(event);
      observations.push({ agent: structuredClone(runtime.progress.snapshot().agents[0]!), clock, calls: this.calls });
      return { ...turn(this.calls === 1 ? "" : "answer"), tokenUsageEvents: [event], resolvedModel: "served", resolvedEffort: "medium" };
    }
  }
  const transport = new ObservedTransport([]);
  const runtime = new EnsembleRuntime({
    transport, now: () => clock, defaultMaxAttempts: 2, worktreeManager: new FakeWorktreeManager(true)
  });
  try {
    assert.equal(await runtime.agent("work", { engine: "codex", model: "wanted", effort: "high", isolation: "worktree" }), "answer");
    assert.equal(observations.length, 2);
    for (const { agent, clock: observedClock, calls } of observations) {
      assert.equal(agent.state, "running");
      assert.equal(agent.requestedModel, "wanted");
      assert.equal(agent.requestedEffort, "high");
      assert.equal(agent.resolvedModel, "served");
      assert.equal(agent.resolvedEffort, "medium");
      assert.equal(agent.lastEvidenceAtMs, observedClock);
      assert.equal(agent.spent, calls * 7);
      assert.equal(agent.worktree, "/fake/worktree-1");
    }
    const snapshot = runtime.progress.snapshot();
    assert.equal(snapshot.archiveDir, null);
    const finished = snapshot.agents[0]!;
    assert.equal(finished.state, "done");
    assert.equal(finished.spent, 14, "final usage replaces, rather than duplicates, streamed usage");
    assert.equal(finished.firstEvidenceAtMs, 100);
    assert.equal(finished.lastEvidenceAtMs, 120);
    assert.equal(finished.failure, null);
    assert.equal(finished.transcript, null, "no archive means no fabricated Codex transcript path");
  } finally { await runtime.close(); }
});

test("retained runtime failures carry the archive's own kind and message", async () => {
  const { runtime, records } = chainRuntime([new ChainEngine("codex", [answers("")])], 1);
  try {
    assert.equal(await runtime.agent("work", { engine: "codex" }), null);
    const finished = runtime.progress.snapshot().agents[0]!;
    assert.equal(finished.state, "failed");
    assert.deepEqual(finished.failure, records.at(-1)?.attempts.at(-1)?.failure);
    assert.equal(finished.failure?.kind, "empty-output");
  } finally { await runtime.close(); }
});


test("held turns retain independent spend and reject stale observer callbacks", async () => {
  const observers: Array<TurnStartOptions & TurnProgressObserver> = [];
  class HeldTransport extends FakeTransport {
    override async runTurn(threadId: string, _prompt: string, options: TurnStartOptions & TurnProgressObserver): Promise<TurnResult> {
      observers.push(options);
      const tokens = observers.length * 3;
      const event = { threadId, turnId: String(observers.length), last: usage(tokens), total: usage(tokens + 100), raw: {} };
      options.onIdentity?.({ resolvedModel: "held-model", resolvedEffort: "high" });
      options.onOutput?.();
      options.onUsage?.(event);
      return { ...turn("answer"), resolvedModel: "held-model", resolvedEffort: "high", tokenUsageEvents: [event] };
    }
  }
  const transport = new HeldTransport([]);
  const runtime = new EnsembleRuntime({ transport, defaultMaxAttempts: 1, worktreeManager: new FakeWorktreeManager(true) });
  const held = runtime.createWorkerSession({ engine: "codex", isolation: "worktree" });
  try {
    await held.send("first");
    await held.send("second");
    const snapshot = runtime.progress.snapshot();
    assert.equal(transport.openedThreads.length, 1);
    assert.deepEqual(snapshot.agents.map((agent) => [agent.id, agent.spent, agent.worktree]), [
      [2, 6, "/fake/worktree-1"], [1, 3, "/fake/worktree-1"]
    ]);
    observers[0]?.onOutput?.();
    observers[0]?.onIdentity?.({ resolvedModel: "stale", resolvedEffort: "low" });
    observers[0]?.onUsage?.({ threadId: "old", turnId: "old", last: usage(999), total: usage(999), raw: {} });
    assert.deepEqual(runtime.progress.snapshot().agents, snapshot.agents);
  } finally { await held.close(); await runtime.close(); }
});


for (const engine of ["claude", "codex"] as const) {
  test(`${engine} live status names the archive's published readable transcript`, async () => {
    const store = await mkdtemp(path.join(tmpdir(), "ensemble-status-transcript-"));
    let release!: () => void;
    let observed!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const publication = new Promise<void>((resolve) => { observed = resolve; });
    const external = path.join(store, "session.jsonl");
    await writeFile(external, "{}\n");
    class TranscriptEngine extends ChainEngine {
      override createInvocation(): EngineInvocation {
        return { runAttempt: async (context) => {
          if (engine === "codex") context.onTranscriptEvent?.({ direction: "server", method: "output" });
          else context.onTranscriptPath?.(external);
          await waiting;
          return turn("answer");
        } };
      }
    }
    const runtime = new EnsembleRuntime({ engines: new EngineRegistry([new TranscriptEngine(engine, [])]), defaultMaxAttempts: 1 });
    const writer = await RunRecordWriter.start({
      storeDir: store, cwd: process.cwd(), runUuid: `status-${engine}`,
      workflowPath: path.join(store, "workflow.js"), workflowSource: "return true;", args: [], cliFlags: { jsonArgs: false }
    });
    runtime.setRunRecorder(writer);
    const unsubscribe = runtime.progress.onChange(() => {
      if (runtime.progress.snapshot().agents.some((agent) => agent.transcript !== null)) observed();
    });
    const call = runtime.agent("work", { engine });
    try {
      await Promise.race([publication, call.then(() => { throw new Error("worker settled before transcript publication"); })]);
      const snapshot = runtime.progress.snapshot();
      assert.equal(snapshot.archiveDir, writer.archiveDir);
      const record = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8"));
      const transcript = snapshot.agents[0]!.transcript!;
      assert.equal(transcript, record.current_attempt.transcript);
      assert.ok((await readFile(path.isAbsolute(transcript) ? transcript : path.join(snapshot.archiveDir!, transcript))).length > 0);
      release();
      assert.equal(await call, "answer");
      assert.equal(runtime.progress.snapshot().agents[0]?.transcript, transcript);
    } finally {
      unsubscribe(); release(); await call; await runtime.close();
      await writer.finish({ status: "complete", exitCode: 0, result: null });
      await rm(store, { recursive: true, force: true });
    }
  });
}


test("a fresh retry cannot inherit an unreported served identity", async () => {
  const engine = new ChainEngine("codex", [
    async () => ({ ...turn(""), resolvedModel: "previous-worker", resolvedEffort: "high" }),
    answers("answer")
  ]);
  const { runtime, records } = chainRuntime([engine], 2);
  try {
    assert.equal(await runtime.agent("work", { engine: "codex" }), "answer");
    const finished = runtime.progress.snapshot().agents[0]!;
    assert.equal(finished.resolvedModel, null);
    assert.equal(finished.resolvedEffort, null);
    assert.equal(records.at(-1)?.resolvedModel, null);
    assert.equal(records.at(-1)?.attempts[0]?.resolvedModel, "previous-worker");
  } finally { await runtime.close(); }
});


test("same-engine fallback starts fresh output evidence while retaining the request", async () => {
  let clock = 100;
  class ObservedChain extends ChainEngine {
    override createInvocation(prompt: string, options: EngineTurnOptions): EngineInvocation {
      const invocation = super.createInvocation(prompt, options);
      return { runAttempt: async (context) => {
        context.onOutput?.();
        clock += 10;
        return invocation.runAttempt(context);
      } };
    }
  }
  const engine = new ObservedChain("codex", [codexRefusal("serverOverloaded"), answers("answer", "served-fallback")]);
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 3, now: () => clock });
  try {
    assert.equal(await runtime.agent("work", { engine: "codex", model: "original", fallback: [{ engine: "codex", model: "next" }] }), "answer");
    const finished = runtime.progress.snapshot().agents[0]!;
    assert.equal(finished.firstEvidenceAtMs, 110);
    assert.equal(finished.lastEvidenceAtMs, 110);
    assert.equal(finished.requestedModel, "original");
    assert.equal(finished.resolvedModel, "served-fallback");
    assert.equal(runtime.progress.snapshot().totals.active, 0);
    assert.equal(runtime.progress.snapshot().totals.done, 1);
  } finally { await runtime.close(); }
});


test("streamed usage survives a thrown attempt and accumulates on its retry", async () => {
  const observations: Array<number | null> = [];
  let calls = 0;
  class UsageEngine extends ChainEngine {
    override createInvocation(): EngineInvocation {
      return { runAttempt: async (context) => {
        calls += 1;
        const amount = calls === 1 ? 50_000 : 10_000;
        const event = { threadId: "usage", turnId: String(calls), last: usage(amount), total: usage(amount), raw: {} };
        context.onUsage?.(event);
        observations.push(runtime.progress.snapshot().agents[0]!.spent);
        if (calls === 1) throw new Error("transport closed after usage");
        return { ...turn("answer"), tokenUsageEvents: [event] };
      } };
    }
  }
  const { runtime, records } = chainRuntime([new UsageEngine("codex", [])], 2);
  try {
    assert.equal(await runtime.agent("work", { engine: "codex" }), "answer");
    assert.deepEqual(observations, [50_000, 60_000]);
    assert.equal(runtime.progress.snapshot().agents[0]!.spent, 60_000);
    assert.deepEqual(records.at(-1)?.attempts.map((attempt) => attempt.tokenUsageEvents.reduce((sum, event) => sum + event.last.totalTokens, 0)), [50_000, 10_000]);
  } finally { await runtime.close(); }
});

test("an attached failure with empty usage retains streamed tokens across a retry", async () => {
  const observations: Array<number | null> = [];
  let calls = 0;
  class UsageEngine extends ChainEngine {
    override createInvocation(): EngineInvocation {
      return { runAttempt: async (context) => {
        calls += 1;
        const amount = calls === 1 ? 50_000 : 10_000;
        const event = { threadId: "usage", turnId: String(calls), last: usage(amount), total: usage(amount), raw: {} };
        context.onUsage?.(event);
        observations.push(runtime.progress.snapshot().agents[0]!.spent);
        if (calls === 1) {
          throw attachPartialWorkerText(attachFailedTurnResult(new Error("final transcript unreadable"), turn("partial answer")), "partial answer");
        }
        return { ...turn("answer"), tokenUsageEvents: [event] };
      } };
    }
  }
  const { runtime, records } = chainRuntime([new UsageEngine("claude", [])], 2);
  try {
    assert.equal(await runtime.agent("work", { engine: "claude" }), "answer");
    assert.deepEqual(observations, [50_000, 60_000]);
    assert.equal(runtime.progress.snapshot().agents[0]!.spent, 60_000);
    assert.deepEqual(records.at(-1)?.attempts.map((attempt) => attempt.tokenUsageEvents.reduce((sum, event) => sum + event.last.totalTokens, 0)), [50_000, 10_000]);
    assert.equal(records.at(-1)?.attempts[0]?.rawOutput, "partial answer");
  } finally { await runtime.close(); }
});

test("invalid observed usage cannot replace a successful attempt outcome", async () => {
  const event = { threadId: "invalid", turnId: "1", last: usage(-1), total: usage(-1), raw: {} };
  const { runtime } = chainRuntime([new ChainEngine("codex", [async () => ({ ...turn("answer"), tokenUsageEvents: [event] })])], 1);
  try {
    assert.equal(await runtime.agent("work", { engine: "codex" }), "answer");
    assert.equal(runtime.progress.snapshot().agents[0]!.state, "done");
    assert.equal(runtime.progress.snapshot().agents[0]!.spent, null);
  } finally { await runtime.close(); }
});


test("thrown Codex turns retain observed identity with and without streamed usage", async () => {
  for (const withUsage of [true, false]) {
    class FailingTransport extends FakeTransport {
      override async runTurn(_threadId: string, _prompt: string, options: TurnStartOptions & TurnProgressObserver): Promise<TurnResult> {
        options.onIdentity?.({ resolvedModel: "initial", resolvedEffort: "medium" });
        options.onIdentity?.({ resolvedModel: "rerouted", resolvedEffort: "high" });
        if (withUsage) options.onUsage?.({ threadId: "failed", turnId: "1", last: usage(7), total: usage(7), raw: {} });
        throw new Error("transport closed after identity");
      }
    }
    const transport = new FailingTransport([]);
    const { runtime, records } = chainRuntime([new CodexEngineAdapter({ transport, concurrency: 1 })], 1);
    try {
      assert.equal(await runtime.agent("work", { engine: "codex" }), null);
      const agent = runtime.progress.snapshot().agents[0]!;
      assert.equal(agent.state, "failed");
      assert.equal(agent.resolvedModel, "rerouted");
      assert.equal(agent.resolvedEffort, "high");
      assert.equal(agent.spent, withUsage ? 7 : null);
      assert.equal(records.at(-1)?.resolvedModel, "rerouted");
      assert.equal(records.at(-1)?.resolvedEffort, "high");
      assert.equal(records.at(-1)?.attempts[0]?.resolvedModel, "rerouted");
    } finally { await runtime.close(); }
  }
});


test("a worker failure settled before shutdown keeps its account through invocation cleanup", async () => {
  for (const error of [
    new TurnTimeoutError("attempt reached its deadline", { kind: "turn", timeoutMs: 50, threadId: "thread-1" }),
    new EngineShutdownError("codex")
  ]) {
    for (const closeDuringCleanup of [false, true]) {
      let markClosing: (() => void) | undefined;
      let releaseClose: (() => void) | undefined;
      const closing = new Promise<void>((resolve) => { markClosing = resolve; });
      const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
      const engine: EngineAdapter = {
        name: "codex", concurrency: 1, schedule: async (task) => task(),
        createInvocation: () => ({
          runAttempt: async () => { throw error; },
          close: async () => { markClosing?.(); await closeGate; }
        }),
        close: async () => { releaseClose?.(); }
      };
      const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1 });
      const notices = chainNotices(runtime);
      const worker = runtime.agent("work", { engine: "codex", identity: true });
      try {
        await closing;
        if (closeDuringCleanup) {
          await runtime.close("interrupted");
        } else {
          releaseClose?.();
        }
        const output = await worker;
        assert.deepEqual(output, {
          label: null, phase: null, output: null,
          failure: { kind: error.name, message: error.message },
          answeredBy: null
        });
        const record = runtime.lastAgentRecord()!;
        assert.equal(record.status, error instanceof TurnTimeoutError ? "timed-out" : "failed");
        assert.equal(record.attempts[0]?.failure?.kind, error.name);
        assert.deepEqual(notices.find((notice) => notice.method.endsWith("/agentFailed"))?.params.failure,
          { kind: error.name, message: error.message });
        if (error instanceof TurnTimeoutError) {
          assert.deepEqual(record.terminationCause, { kind: "turn-timeout", message: error.message });
        } else {
          assert.equal(record.terminationCause, null);
        }
        if (closeDuringCleanup) {
          assert.deepEqual(runtime.shutdownTally(), { done: 0, failed: 1, cutShort: 0, unsettled: 0 });
        }
        assert.deepEqual(runtime.progress.snapshot().totals,
          { active: 0, queued: 0, done: 0, failed: 1, cutShort: 0, unsettled: 0 });
        assert.equal(runtime.progress.snapshot().agents[0]?.state, "failed");
      } finally {
        releaseClose?.();
        await runtime.close();
        await worker.catch(() => undefined);
      }
    }
  }
});


test("a held turn interrupted while placement opens has the run-ending record and tally", async () => {
  let markOpening: (() => void) | undefined;
  let releasePlacement: (() => void) | undefined;
  const opening = new Promise<void>((resolve) => { markOpening = resolve; });
  const placementGate = new Promise<void>((resolve) => { releasePlacement = resolve; });
  const worktreeManager = new FakeWorktreeManager(false);
  const create = worktreeManager.create.bind(worktreeManager);
  worktreeManager.create = async (cwd) => {
    markOpening?.();
    await placementGate;
    return create(cwd);
  };
  const transport = new FakeTransport([]);
  const runtime = new EnsembleRuntime({ transport, worktreeManager, defaultMaxAttempts: 1 });
  const session = runtime.createWorkerSession({ engine: "codex", isolation: "worktree", label: "held" });
  const sent = session.send("work");
  sent.catch(() => undefined);
  try {
    await opening;
    const closing = runtime.close("interrupted");
    releasePlacement?.();
    await closing;
    await assert.rejects(sent, isRunEnding);
    const record = runtime.lastAgentRecord()!;
    assert.equal(record.status, "interrupted");
    assert.equal(record.terminationCause?.kind, "run-interrupted");
    assert.deepEqual(record.attempts, []);
    assert.deepEqual(runtime.shutdownTally(), { done: 0, failed: 0, cutShort: 1, unsettled: 0 });
    assert.deepEqual(runtime.unfinishedLegs(), [{ id: record.id, label: "held", disposition: "cut-short" }]);
    assert.equal(transport.openedThreads.length, 0);
    assert.equal(worktreeManager.finished.length, 1);
  } finally {
    releasePlacement?.();
    await runtime.close();
    await sent.catch(() => undefined);
  }
});

for (const held of [false, true]) {
  test(`a ${held ? "held turn" : "worker"} whose worktree the run's end stopped is cut short, and names what was left behind`, async () => {
    const left = { path: "/fake/half-made", branch: "ensemble-workflows/half-made", baseCommit: "base" };
    let markOpening: (() => void) | undefined;
    const opening = new Promise<void>((resolve) => { markOpening = resolve; });
    const transport = new FakeTransport([]);
    const runtime = new EnsembleRuntime({
      transport,
      defaultMaxAttempts: 1,
      worktreeManager: {
        create: (_cwd, { signal } = {}) => new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new WorktreeCreationError("git worktree add failed", { worktree: left, remains: "the directory /fake/half-made", unseen: null })));
          markOpening?.();
        }),
        finish: async () => { throw new Error("no worktree was created"); }
      }
    });
    const events: RuntimeEvent[] = [];
    runtime.onEvent((event) => events.push(event));
    const working = held
      ? runtime.createWorkerSession({ engine: "codex", isolation: "worktree" }).send("work")
      : runtime.agent("work", { engine: "codex", isolation: "worktree" });
    working.catch(() => undefined);
    await opening;
    await runtime.close("interrupted");
    await assert.rejects(working, isRunEnding);
    const record = runtime.lastAgentRecord()!;
    assert.equal(record.status, "interrupted");
    assert.deepEqual(record.terminationCause, {
      kind: "run-interrupted",
      message: "the run ended (interrupted) while this worker's worktree was being made, so its turn never started"
    });
    assert.deepEqual(runtime.shutdownTally(), { done: 0, failed: 0, cutShort: 1, unsettled: 0 });
    assert.equal(record.resolvedCwd, left.path);
    assert.deepEqual(record.worktree, {
      branch: left.branch, baseCommit: "base", state: "unknown", tipCommit: null, changed: true, removed: false
    });
    assert.deepEqual(runtime.worktrees.map((worktree) => worktree.path), [left.path]);
    assert.deepEqual(events.filter((event) => event.method === "worktree/leftBehind").map((event) => event.params), [
      { agentId: record.id, path: left.path, branch: left.branch, remains: "the directory /fake/half-made", unseen: null,
        madeBy: { agentId: 1, label: null, engine: "codex", model: null, attempt: null }, answeredBy: null }
    ]);
  });
}

test("unawaited combinators registered after runtime close have handled run-ending rejections", async () => {
  const runtime = new EnsembleRuntime({ transport: new FakeTransport([]), defaultMaxAttempts: 1 });
  const hooks = createWorkflowHooks({ runtime, args: [], log: () => {}, workflow: async () => null });
  const unhandled: unknown[] = [];
  const listener = (error: unknown): void => { unhandled.push(error); };
  process.on("unhandledRejection", listener);
  try {
    await runtime.close("interrupted");
    void hooks.parallel([() => runtime.agent("work", { engine: "codex" })]);
    void hooks.pipeline(["item"], () => runtime.agent("work", { engine: "codex" }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    await assert.rejects(hooks.parallel([() => runtime.agent("work", { engine: "codex" })]), isRunEnding);
  } finally {
    process.off("unhandledRejection", listener);
    await runtime.close();
  }
});

for (const engineName of ["codex", "claude", "opencode"] as const) {
  test(`${engineName} records attempt start and identity before settlement and ignores late identity`, async () => {
    const starts: LiveAttemptStart[] = [];
    const identities: Array<{ attempt: number; model: string | null; effort: string | null }> = [];
    let lateIdentity: (() => void) | undefined;
    const engine: EngineAdapter = {
      name: engineName, concurrency: 1, schedule: async (task) => task(),
      createInvocation: () => ({ runAttempt: async (context) => {
        assert.equal(starts.length, 1, "engine started before its durable attempt metadata");
        context.onIdentity?.({ resolvedModel: "served-model", resolvedEffort: "high" });
        lateIdentity = () => context.onIdentity?.({ resolvedModel: "late-model", resolvedEffort: null });
        return turn("answer");
      } }),
      close: async () => undefined
    };
    const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1 });
    runtime.setRunRecorder({
      recordAgent: async (record: RuntimeAgentRecord) => {
        if (record.status === "in-progress") return;
        assert.deepEqual(identities, [{ attempt: 1, model: "served-model", effort: "high" }],
          "settlement must drain identity persistence");
      },
      recordAttemptStart: async (_id: number, start: LiveAttemptStart) => { starts.push(start); },
      recordAttemptEnd: ignoreAttemptEnd,
      recordAttemptIdentity: async (_id: number, attempt: number, identity: { resolvedModel: string | null; resolvedEffort: string | null }) => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        identities.push({ attempt, model: identity.resolvedModel, effort: identity.resolvedEffort });
      }
    } as unknown as RunRecordWriter);
    try {
      assert.equal(await runtime.agent("answer", { engine: engineName }), "answer");
      assert.equal(starts[0]?.target.engine, engineName);
      assert.deepEqual(starts[0]?.identity, { resolvedModel: null, resolvedEffort: null });
      lateIdentity?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(identities.length, 1);
    } finally { await runtime.close(); }
  });
}

/** A ChainEngine that also holds sessions: each turn answers the next scripted step on the same engine. */
class SessionEngine extends ChainEngine {
  readonly sessionsCreated: Array<{ model: string | undefined }> = [];

  createSession(options: EngineTurnOptions): EngineWorkerSession {
    this.sessionsCreated.push({ model: options.model });
    const invocation = this.createInvocation.bind(this);
    return {
      beginTurn: (prompt, turn) => invocation(prompt, { ...options, ...(turn.schema !== undefined ? { schema: turn.schema } : {}) }),
      close: async () => {}
    };
  }
}

test("a lean start reaches the engine's turn options and the durable record, and a worker nobody asked to be lean is unchanged", async () => {
  const seen: Array<boolean | undefined> = [];
  const engine: EngineAdapter = {
    name: "claude",
    concurrency: 1,
    leanStart: { route: "config", detail: "setting sources withheld" },
    schedule: async (task) => task(),
    createInvocation: (_prompt, options) => {
      seen.push(options.lean);
      return { runAttempt: async () => turn("done") };
    },
    close: async () => undefined
  };
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1 });
  runtime.setRunRecorder({ recordAgent: async (record) => { records.push(structuredClone(record)); } } as RunRecordWriter);
  try {
    await runtime.agent("lean work", { engine: "claude", lean: true });
    await runtime.agent("ordinary work", { engine: "claude" });
    assert.deepEqual(seen, [true, undefined]);
    assert.deepEqual(records.find((record) => record.prompt === "lean work")?.lean, {
      requested: true,
      route: "config",
      detail: "setting sources withheld"
    });
    assert.equal(records.find((record) => record.prompt === "ordinary work")?.lean, null);
  } finally {
    await runtime.close();
  }
});

test("a lean start an engine cannot arrange is recorded and the worker starts as usual, on the call's engine and on a chain entry alike", async () => {
  const invocations: Array<[string, boolean]> = [];
  const codex: EngineAdapter = {
    name: "codex",
    concurrency: 1,
    leanStart: { route: "unsupported", detail: "no measured route" },
    schedule: async (task) => task(),
    createInvocation: (_prompt, options) => {
      invocations.push(["codex", options.lean === true]);
      return { runAttempt: async () => turn("from codex") };
    },
    close: async () => undefined
  };
  const claude: EngineAdapter = {
    name: "claude",
    concurrency: 1,
    leanStart: { route: "config", detail: "setting sources withheld" },
    schedule: async (task) => task(),
    createInvocation: (_prompt, options) => {
      invocations.push(["claude", options.lean === true]);
      return { runAttempt: claudeRefusal(429, "rate_limit_error") };
    },
    close: async () => undefined
  };
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([codex, claude]), defaultMaxAttempts: 1 });
  try {
    assert.equal(await runtime.agent("lean work", { engine: "codex", lean: true }), "from codex");
    assert.deepEqual(runtime.lastAgentRecord()?.unhonouredOptions,
      [{ option: "lean", requested: true, entry: -1, engine: "codex", model: null, reason: "no measured route" }]);
    assert.deepEqual(runtime.lastAgentRecord()?.lean, { requested: true, route: "unsupported", detail: "no measured route" });
    // A chain entry is a dispatch of its own: the target before it still starts lean.
    assert.equal(await runtime.agent("lean work", { engine: "claude", lean: true, fallback: [{ engine: "codex", model: "gpt-6.1-sol" }] }), "from codex");
    assert.deepEqual(invocations, [["codex", false], ["claude", true], ["codex", false]]);
    assert.deepEqual(runtime.lastAgentRecord()?.unhonouredOptions?.map(({ option, entry, model }) => [option, entry, model]), [["lean", 0, "gpt-6.1-sol"]]);
    // The option is a boolean: anything else is a rejected option, pre-spawn.
    await assert.rejects(() => runtime.agent("x", { engine: "claude", lean: "yes" as unknown as boolean }), /lean/);
  } finally {
    await runtime.close();
  }
});

test("a run-wide lean start reaches every worker, a call cannot lift it, and a session carries it for its life", async () => {
  const seen: Array<{ engine: string; lean: boolean | undefined }> = [];
  const claude = new SessionEngine("claude", [answers("one"), answers("two"), answers("three")]);
  const leanClaude: EngineAdapter = Object.assign(claude, { leanStart: { route: "config" as const, detail: "setting sources withheld" } });
  const createInvocation = claude.createInvocation.bind(claude);
  claude.createInvocation = (prompt, options) => {
    seen.push({ engine: "claude", lean: options.lean });
    return createInvocation(prompt, options);
  };
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([leanClaude]), defaultMaxAttempts: 1, lean: true });
  runtime.setRunRecorder({ recordAgent: async (record) => { records.push(structuredClone(record)); } } as RunRecordWriter);
  try {
    assert.equal(await runtime.agent("one", { engine: "claude", lean: false }), "one");
    const session = runtime.createWorkerSession({ engine: "claude" });
    assert.equal(await session.send("two"), "two");
    assert.equal(await session.send("three"), "three");
    await session.close();
    // The one-shot call and each of the session's two turns, every dispatch lean.
    assert.deepEqual(seen.map((entry) => entry.lean), [true, true, true]);
    assert.deepEqual(claude.sessionsCreated, [{ model: undefined }]);
    for (const record of records) {
      assert.deepEqual(record.lean, { requested: true, route: "config", detail: "setting sources withheld" }, record.prompt);
    }
  } finally {
    await runtime.close();
  }
});

test("a run-wide lean start lays its flag over the author's options without copying them: a Proxy's get trap still supplies the rest", async () => {
  const seen: EngineTurnOptions[] = [];
  const engine: EngineAdapter = {
    name: "claude",
    concurrency: 1,
    capabilities: { skills: { route: "config", detail: "deny rules" }, agents: { route: "config", detail: "deny rules" } },
    leanStart: { route: "config", detail: "setting sources withheld" },
    schedule: async (task) => task(),
    createInvocation: (_prompt, options) => {
      seen.push(options);
      return { runAttempt: async () => turn('{"ok":true}') };
    },
    close: async () => undefined
  };
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1, lean: true, strip: ["skills"] });
  try {
    // Only `engine` is an own property; the deadline and schema come from
    // the get trap alone, as an author's accessor-backed options would.
    const options = new Proxy({ engine: "claude" } as Partial<AgentOptions>, {
      get(target, property, receiver) {
        if (property === "timeoutMs") {
          return 1234;
        }
        if (property === "schema") {
          return { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
        }
        return Reflect.get(target, property, receiver);
      }
    });
    assert.deepEqual(await runtime.agent("go", options), { ok: true });
    assert.equal(seen[0]?.lean, true);
    assert.deepEqual(seen[0]?.strip, ["skills"]);
    assert.equal(seen[0]?.timeoutMs, 1234);
    assert.deepEqual(seen[0]?.schema, { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] });
  } finally {
    await runtime.close();
  }
});

test("run-wide lean overrides frozen per-call and session options without changing them", async () => {
  const seen: EngineTurnOptions[] = [];
  const engine: EngineAdapter = {
    name: "claude", concurrency: 1,
    leanStart: { route: "config", detail: "safe mode" },
    schedule: async task => task(),
    createInvocation: (_prompt, options) => {
      seen.push(options);
      return { runAttempt: async () => turn("done") };
    },
    createSession: options => ({
      beginTurn: () => {
        seen.push(options);
        return { runAttempt: async () => turn("done") };
      },
      close: async () => undefined
    }),
    close: async () => undefined
  };
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1, lean: true });
  const options = Object.freeze({ engine: "claude" as const, lean: false });
  try {
    assert.equal(await runtime.agent("go", options), "done");
    const session = runtime.createWorkerSession(options);
    assert.equal(await session.send("go"), "done");
    assert.deepEqual(seen.map(option => option.lean), [true, true]);
    assert.equal(options.lean, false);
    await session.close();
  } finally { await runtime.close(); }
});

test("malformed run-wide and session lean options refuse before dispatch", () => {
  const engines = new EngineRegistry([]);
  assert.throws(() => new EnsembleRuntime({ engines, defaultMaxAttempts: 1, lean: "yes" as unknown as boolean }), InvalidAgentOptionValueError);
  const runtime = new EnsembleRuntime({ engines, defaultMaxAttempts: 1 });
  assert.throws(() => runtime.createWorkerSession({ engine: "claude", lean: 1 as unknown as boolean }), InvalidAgentOptionValueError);
});


test("the shipped Codex adapter runs a lean call and a lean session as usual, and both records say so", async () => {
  const transport = new FakeTransport([turn("one"), turn("two")]);
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new CodexEngineAdapter({ transport, concurrency: 1 })]),
    defaultMaxAttempts: 1
  });
  try {
    assert.equal(await runtime.agent("go", { engine: "codex", lean: true }), "one");
    assert.deepEqual(runtime.lastAgentRecord()?.unhonouredOptions?.map(({ option }) => option), ["lean"]);
    const session = runtime.createWorkerSession({ engine: "codex", lean: true });
    assert.equal(await session.send("go"), "two");
    assert.deepEqual(runtime.lastAgentRecord()?.unhonouredOptions?.map(({ option }) => option), ["lean"]);
    await session.close();
  } finally { await runtime.close(); }
});

test("a lean fallback records and dispatches its own route while retaining lean mode", async () => {
  const claude = Object.assign(new ChainEngine("claude", [claudeRefusal(429, "rate_limit_error")]), {
    leanStart: { route: "config" as const, detail: "primary route" }
  });
  const codex = Object.assign(new ChainEngine("codex", [answers("done")]), {
    leanStart: { route: "config" as const, detail: "fallback route" }
  });
  let fallbackLean: boolean | undefined;
  const create = codex.createInvocation.bind(codex);
  codex.createInvocation = (prompt, options) => { fallbackLean = options.lean; return create(prompt, options); };
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([claude, codex]), defaultMaxAttempts: 1 });
  try {
    assert.equal(await runtime.agent("go", { engine: "claude", lean: true, fallback: [{ engine: "codex", model: "test" }] }), "done");
    assert.equal(fallbackLean, true);
    assert.deepEqual(runtime.lastAgentRecord()?.lean, { requested: true, route: "config", detail: "fallback route" });
  } finally { await runtime.close(); }
});


for (const held of [false, true]) {
  test(`${held ? "held" : "one-shot"} strip preparation receives the effective lean context`, async () => {
    const contexts: Array<{ lean?: boolean }> = [];
    const engine: EngineAdapter = {
      name: "claude", concurrency: 1,
      leanStart: { route: "config", detail: "safe mode" },
      capabilities: { skills: { route: "config", detail: "test strip" }, agents: { route: "config", detail: "test strip" } },
      prepareStrip: async (requested, context) => {
        contexts.push(context);
        return { engine: "claude", requested, enforcement: { skills: { route: "config", detail: "prepared" } } };
      },
      schedule: async task => task(),
      createInvocation: () => ({ runAttempt: async () => turn("done") }),
      createSession: () => ({ beginTurn: () => ({ runAttempt: async () => turn("done") }), close: async () => {} }),
      close: async () => {}
    };
    const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1, lean: true });
    try {
      const options = { engine: "claude" as const, lean: false, strip: ["skills" as const] };
      if (held) {
        const session = runtime.createWorkerSession(options);
        assert.equal(await session.send("first"), "done");
        assert.equal(await session.send("second"), "done");
        await session.close();
      } else {
        assert.equal(await runtime.agent("go", options), "done");
      }
      assert.equal(contexts.length, 1);
      assert.equal(contexts[0]?.lean, true);
    } finally { await runtime.close(); }
  });
}

test("a lean held session's fallback entry that cannot start lean holds the session as usual, and every turn's record says so", async () => {
  const claude = Object.assign(new SessionEngine("claude", [claudeRefusal(429, "rate_limit_error")]), {
    leanStart: { route: "config" as const, detail: "primary route" }
  });
  const codex = new SessionEngine("codex", [answers("first"), answers("second")]);
  const { runtime } = chainRuntime([claude, codex], 1);
  const session = runtime.createWorkerSession({ engine: "claude", lean: true, fallback: [{ engine: "codex", model: "test" }] });
  const unhonoured = () => runtime.lastAgentRecord()?.unhonouredOptions?.map(({ option, entry, engine }) => [option, entry, engine]);
  try {
    assert.equal(await session.send("one"), "first");
    assert.deepEqual(unhonoured(), [["lean", 0, "codex"]]);
    assert.equal(await session.send("two"), "second");
    assert.deepEqual(unhonoured(), [["lean", -1, "codex"]]);
    assert.equal(runtime.lastAgentRecord()?.lean?.route, "unsupported");
  } finally {
    await session.close();
    await runtime.close();
  }
});

test("a held session whose first turn failed before a worker opened still records what it runs without", async () => {
  let preparations = 0;
  const opened: EngineTurnOptions[] = [];
  const engine: EngineAdapter = {
    name: "agy", concurrency: 1,
    capabilities: { skills: { route: "config", detail: "test strip" }, agents: { route: "unsupported", detail: "no route" } },
    compactionGaps: { atTokens: "no such setting" },
    prepareStrip: async (requested) => {
      if (++preparations === 1) throw new SubstrateRefusedError("agy did not start");
      return { engine: "agy", requested, enforcement: { skills: { route: "config", detail: "prepared" } } };
    },
    schedule: async (task) => task(),
    createInvocation: () => ({ runAttempt: async () => turn("unwanted") }),
    createSession: (options) => {
      opened.push(options);
      return { beginTurn: () => ({ runAttempt: async () => turn("done") }), close: async () => {} };
    },
    close: async () => {}
  };
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1 });
  const announced: unknown[] = [];
  runtime.onEvent(({ method, params }) => { if (method === "dispatch/optionUnhonoured") announced.push(params.option); });
  try {
    const session = runtime.createWorkerSession({
      engine: "agy", lean: true, strip: ["skills", "agents"], effort: "thinking", compaction: { atTokens: 40_000 }
    });
    await assert.rejects(session.send("one"), SubstrateRefusedError);
    assert.equal(opened.length, 0, "no worker was opened");
    assert.equal(await session.send("two"), "done");

    const record = runtime.lastAgentRecord()!;
    assert.deepEqual(record.unhonouredOptions?.map(({ option, requested }) => [option, requested]).sort(), [
      ["compaction.atTokens", 40_000], ["effort", "thinking"], ["lean", true], ["strip", ["agents"]]
    ]);
    assert.deepEqual([record.effort, record.lean?.requested, record.strip?.requested, record.compaction],
      ["thinking", true, ["skills", "agents"], { atTokens: 40_000 }], "and what it was asked for");
    assert.deepEqual([opened[0]?.effort, opened[0]?.lean, opened[0]?.strip, opened[0]?.compaction], [undefined, undefined, ["skills"], {}]);
    assert.equal(announced.length, 4, "each is warned of once");
  } finally { await runtime.close(); }
});

for (const fallback of [false, true]) {
  test(`a lean start or strip refused as ${fallback ? "a fallback entry's" : "the session's"} worker opened stays off the record's routes after a failed first turn`, async () => {
    const refusals = [
      new LeanStartUnsupportedError("opencode", "no lean profile here"),
      new CapabilityStripUnsupportedError("opencode", ["skills"], "the project allows skills"),
      new SubstrateRefusedError("opencode did not start")
    ];
    const opened: EngineTurnOptions[] = [];
    const engine: EngineAdapter = {
      name: "opencode", concurrency: 1,
      capabilities: { skills: { route: "config", detail: "denied" }, agents: { route: "config", detail: "denied" } },
      leanStart: { route: "config", detail: "isolated configuration" },
      schedule: async (task) => task(),
      createInvocation: () => ({ runAttempt: async () => turn("unwanted") }),
      createSession: (options) => {
        const refusal = refusals.shift();
        if (refusal !== undefined) throw refusal;
        opened.push(options);
        return { beginTurn: () => ({ runAttempt: async () => turn("done") }), close: async () => {} };
      },
      close: async () => {}
    };
    const claude = Object.assign(new SessionEngine("claude", [claudeRefusal(429, "rate_limit_error")]), {
      leanStart: { route: "config" as const, detail: "claude's own" }
    });
    const runtime = new EnsembleRuntime({ engines: new EngineRegistry([claude, engine]), defaultMaxAttempts: 1 });
    try {
      const session = runtime.createWorkerSession({
        lean: true, strip: ["skills", "agents"],
        ...(fallback ? { engine: "claude", fallback: [{ engine: "opencode", model: "local/model" }] } : { engine: "opencode", model: "local/model" })
      });
      await session.send("one").catch(() => undefined);
      assert.equal(opened.length, 0, "no worker was opened");
      for (const prompt of ["two", "three"]) {
        assert.equal(await session.send(prompt), "done");
        const record = runtime.lastAgentRecord()!;
        assert.deepEqual(record.lean, { requested: true, route: "unsupported", detail: "no lean profile here" });
        assert.deepEqual([record.strip?.requested, Object.keys(record.strip?.enforcement ?? {})], [["skills", "agents"], ["agents"]]);
        assert.deepEqual(record.unhonouredOptions?.map(({ option }) => option), ["lean", "strip"]);
      }
      assert.deepEqual(opened.map(({ lean, strip }) => [lean, strip]), [[undefined, ["agents"]]]);
    } finally { await runtime.close(); }
  });
}

test("a held worker whose effort was dropped is replaced, even where the first turn ended before it could be", async () => {
  const blocker = path.join(await mkdtemp(path.join(tmpdir(), "ensemble-dropped-effort-")), "a-file");
  await writeFile(blocker, "");
  let blocked = false;
  const opened: Array<string | undefined> = [];
  const closed: Array<string | undefined> = [];
  const engine: EngineAdapter = {
    name: "claude", concurrency: 1,
    schedule: async (task) => task(),
    createInvocation: () => ({ runAttempt: async () => turn("unwanted") }),
    createSession: ({ effort }) => {
      opened.push(effort);
      return {
        beginTurn: () => ({ runAttempt: async () => {
          if (effort === undefined) return turn("done");
          blocked = true;
          return { ...turn(""), attemptFailure: { kind: "claude-worker-diagnostic", message: "Invalid reasoning_effort: supported values are low and high" },
            diagnostics: { apiError: { status: 400, code: "invalid_request_error" } } };
        } }),
        close: async () => { closed.push(effort); }
      };
    },
    close: async () => {}
  };
  const registry = new EngineRegistry([engine], [], () => blocked
    ? [{ owner: "claude", role: "test store", access: "create-entries", path: path.join(blocker, "store"), location: { kind: "fixed", rule: "the test" } }]
    : []);
  const runtime = new EnsembleRuntime({ engines: registry, defaultMaxAttempts: 1 });
  try {
    const session = runtime.createWorkerSession({ engine: "claude", model: "unknown", effort: "low" });
    assert.equal(await session.send("one"), null);
    assert.deepEqual([opened, closed], [["low"], ["low"]]);
    blocked = false;
    assert.equal(await session.send("two"), "done");
    assert.deepEqual(opened, ["low", undefined]);
    const record = runtime.lastAgentRecord()!;
    assert.deepEqual([record.effort, record.effortResolution], ["low", null]);
    assert.deepEqual(record.unhonouredOptions?.map(({ option }) => option), ["effort"]);
  } finally {
    await runtime.close();
    await rm(path.dirname(blocker), { recursive: true, force: true });
  }
});

test("a lean held session retains its fallback context route on later turns", async () => {
  const claude = Object.assign(new SessionEngine("claude", [claudeRefusal(429, "rate_limit_error")]), {
    leanStart: { route: "config" as const, detail: "primary route" }
  });
  const codex = Object.assign(new SessionEngine("codex", [answers("first"), answers("second")]), {
    leanStart: { route: "config" as const, detail: "fallback route" }
  });
  const { runtime, records } = chainRuntime([claude, codex], 1);
  const session = runtime.createWorkerSession({
    engine: "claude", lean: true, fallback: [{ engine: "codex", model: "test" }]
  });
  try {
    assert.equal(await session.send("first"), "first");
    assert.equal(await session.send("second"), "second");
    const complete = records.filter(record => record.status === "complete");
    assert.equal(complete.length, 2);
    for (const record of complete) {
      assert.equal(record.session?.id, complete[0]?.session?.id);
      assert.deepEqual(record.lean, { requested: true, route: "config", detail: "fallback route" });
    }
    assert.equal(codex.sessionsCreated.length, 1);
  } finally { await runtime.close(); }
});


for (const held of [false, true]) {
  test(`requested identity is present at registration for ${held ? "held turns" : "one-shot calls"}`, async () => {
    const runtime = new EnsembleRuntime({ transport: new FakeTransport([turn("answer")]), defaultMaxAttempts: 1 });
    const snapshots: LiveAgentSnapshot[] = [];
    const unsubscribe = runtime.progress.onChange(() => {
      const agent = runtime.progress.snapshot().agents[0];
      if (agent !== undefined) snapshots.push(structuredClone(agent));
    });
    try {
      const options = { engine: "codex" as const, model: "original-model", effort: "high" as const };
      if (held) {
        const session = runtime.createWorkerSession(options);
        await session.send("go");
        await session.close();
      } else {
        await runtime.agent("go", options);
      }
      assert.ok(snapshots.length > 0);
      assert.equal(snapshots[0]?.state, "queued");
      for (const snapshot of snapshots) {
        assert.equal(snapshot.requestedModel, "original-model");
        assert.equal(snapshot.requestedEffort, "high");
      }
    } finally {
      unsubscribe();
      await runtime.close();
    }
  });
}

test("lookup and dispatch use the same remap precedence, resolved pair and destination defaults", async () => {
  const remap = new DispatchRemap([
    "codex=claude:engine",
    "codex:original=claude:pair",
    "phase:Review*=claude:phase",
    "label:sc?n.[*]=claude",
    "label:scan.*=claude:later",
    "label:absent=claude:unused"
  ]);
  const claude = new ChainEngine("claude", [answers("answer")]);
  const runtime = new EnsembleRuntime({
    dispatchRemap: remap,
    defaultMaxAttempts: 1,
    engines: new EngineRegistry([claude]),
    namedTargets: { source: "test", bindings: { reviewer: { engine: "codex", model: "original" } } }
  });
  const hooks = createWorkflowHooks({
    runtime, args: [], log: () => {}, workflow: async () => null,
    defaults: { codex: { effort: "low" }, claude: { model: "claude-sonnet-5", effort: "high" } }
  });
  try {
    assert.equal(hooks.lookupDispatch({ engine: "codex" }).model, "engine");
    assert.equal(hooks.lookupDispatch({ target: "reviewer" }).model, "pair");
    hooks.phase("Review pass");
    assert.equal(hooks.lookupDispatch({ target: "reviewer" }).model, "phase");
    const options = { target: "reviewer", label: "scan.[1]" };
    assert.deepEqual(hooks.lookupDispatch(options), {
      target: "reviewer", bound: true, engine: "claude", model: "claude-sonnet-5", family: "claude"
    });
    assert.equal(claude.dispatches.length, 0);
    assert.equal(remap.unmatched().length, 6);

    assert.equal(await hooks.agent("work", options), "answer");
    assert.deepEqual(claude.dispatches, [{ model: "claude-sonnet-5", effort: "low", prompt: "work" }]);
    assert.deepEqual(remap.unmatched(), ["label:absent=claude:unused"]);
    assert.deepEqual(runtime.lastAgentRecord()?.attempts[0]?.remap, {
      key: "label:sc?n.[*]", requested: { engine: "codex", model: "original" }
    });
  } finally {
    await runtime.close();
  }
});

test("fallback selection after a move preserves call, destination defaults, binding and map precedence", async () => {
  for (const source of ["call", "disabled", "defaults", "defaults off", "target", "map"] as const) {
    const claude = new ChainEngine("claude", [claudeRefusal(429, null)]);
    const codex = new ChainEngine("codex", [answers("fallback")]);
    const remap = new DispatchRemap(["codex:requested=claude", "codex:map=codex:remapped-fallback", "codex:unvisited=claude:unused"]);
    const target = (model: string) => ({ engine: "codex" as const, model });
    const runtime = new EnsembleRuntime({
      dispatchRemap: remap,
      engines: new EngineRegistry([codex, claude]),
      defaultMaxAttempts: 1,
      namedTargets: { source: "test", bindings: { role: {
        engine: "codex", model: "requested",
        ...(source === "map" ? {} : { fallback: [target("target")] })
      } } },
      machineFallback: { source: "test", chains: {
        "codex:requested": [target("original-map")],
        "claude:destination": [target("map"), target("unvisited")],
        claude: [target("engine-map")]
      } }
    });
    const hooks = createWorkflowHooks({
      runtime, args: [], log: () => {}, workflow: async () => null,
      defaults: {
        codex: { fallback: [target("original-defaults")] },
        claude: {
          model: "destination",
          ...(["call", "defaults"].includes(source) ? { fallback: [target("defaults")] } : {}),
          ...(source === "defaults off" ? { fallback: false as const } : {})
        }
      }
    });
    try {
      const call = source === "call" ? { fallback: [target("call")] } :
        source === "disabled" ? { fallback: false as const } : {};
      const disabled = source === "disabled" || source === "defaults off";
      assert.equal(await hooks.agent("work", { target: "role", ...call }), disabled ? null : "fallback", source);
      const record = runtime.lastAgentRecord()!;
      assert.equal(record.fallbackSource.kind, disabled ? "switched-off" : source);
      if (source === "defaults off") {
        assert.deepEqual(record.fallbackSource, { kind: "switched-off", by: "defaults", engine: "claude" });
      }
      assert.deepEqual(codex.dispatches.map(({ model }) => model),
        disabled ? [] : [source === "map" ? "remapped-fallback" : source]);
      if (source === "map") {
        assert.deepEqual(record.fallbackSource, { kind: "map", key: "claude:destination" });
        assert.deepEqual(record.fallback, [target("map"), target("unvisited")]);
        assert.deepEqual(record.attempts[1]?.remap, {
          key: "codex:map", requested: { engine: "codex", model: "map" }
        });
        assert.deepEqual(remap.unmatched(), ["codex:unvisited=claude:unused"]);
      }
    } finally {
      await runtime.close();
    }
  }
});

test("a held worker uses the creation phase's remap and keeps its target across turns", async () => {
  const remap = new DispatchRemap(["phase:Creation=claude:session-model", "phase:Later=codex:other-model"]);
  const codex = new SessionChainEngine("codex", []);
  const claude = new SessionChainEngine("claude", [answers("first"), answers("second")]);
  const runtime = new EnsembleRuntime({ dispatchRemap: remap, defaultMaxAttempts: 1, engines: new EngineRegistry([codex, claude]) });
  try {
    runtime.notePhase("Creation");
    const session = runtime.createWorkerSession({ engine: "codex", model: "original" });
    assert.equal(remap.unmatched().length, 2);
    runtime.notePhase("Later");
    assert.equal(await session.send("one"), "first");
    assert.equal(runtime.lastAgentRecord()?.attempts[0]?.remap?.key, "phase:Creation");
    assert.equal(await session.send("two"), "second");
    assert.equal(runtime.lastAgentRecord()?.attempts[0]?.remap, undefined);
    assert.deepEqual(claude.dispatches.map(({ model }) => model), ["session-model", "session-model"]);
    assert.deepEqual(remap.unmatched(), ["phase:Later=codex:other-model"]);
    assert.equal(codex.dispatches.length, 0);
  } finally {
    await runtime.close();
  }
});
