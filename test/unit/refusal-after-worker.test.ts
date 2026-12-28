import assert from "node:assert/strict";
import test from "node:test";

import { EngineRegistry } from "../../src/engines.js";
import type { EngineAttemptResult, EngineTurnOptions, EngineWorkerSession, PreviousAttemptFailure } from "../../src/engines.js";
import { CapabilityStripUnsupportedError, SubstrateRefusedError, WorktreeCreationError } from "../../src/errors.js";
import type { RunRecordWriter, RuntimeAgentRecord } from "../../src/run-record.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import type { WorktreeIsolationManager } from "../../src/worktree-isolation.js";
import { ChainEngine, claudeRefusal } from "./chain-engine-fakes.js";

type Step = () => Promise<EngineAttemptResult>;

/** Records what each attempt was told of the failure before it. */
class ScriptedEngine extends ChainEngine {
  readonly told: Array<string | undefined> = [];
  /** How many times the engine refuses to prepare a worker before it will. */
  refusedPreparations = 0;

  override createInvocation(prompt: string, options: EngineTurnOptions): ReturnType<ChainEngine["createInvocation"]> {
    if (this.refusedPreparations > 0) {
      this.refusedPreparations -= 1;
      throw new SubstrateRefusedError("no worker could be prepared");
    }
    const invocation = super.createInvocation(prompt, options);
    return {
      runAttempt: (context: { attempt: number; previousFailure?: PreviousAttemptFailure }) => {
        this.told.push(context.previousFailure?.kind);
        return invocation.runAttempt(context);
      }
    };
  }

  createSession(options: EngineTurnOptions): EngineWorkerSession {
    return { beginTurn: prompt => this.createInvocation(prompt, options), close: async () => {} };
  }
}

const answer = (text: string): Step => async () =>
  ({ text, deltaText: text, durationMs: 1, firstDeltaMs: 1, items: {}, tokenUsageEvents: [] });
const refuses: Step = async () => { throw new SubstrateRefusedError("no worker could be started"); };
const breaks: Step = async () => { throw new Error("the worker broke"); };
const unenforceable: Step = async () => { throw new CapabilityStripUnsupportedError("claude", ["agents"], "no such rule"); };

function runtimeOver(
  engines: ScriptedEngine[], records: RuntimeAgentRecord[] = [], worktreeManager?: WorktreeIsolationManager
): EnsembleRuntime {
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry(engines), cwd: "/fake/repo", defaultMaxAttempts: 3,
    ...(worktreeManager === undefined ? {} : { worktreeManager })
  });
  runtime.setRunRecorder({
    recordAttemptStart: async () => {}, recordAttemptEnd: async () => {},
    recordAgent: async (record: RuntimeAgentRecord) => { records.push(structuredClone(record)); }
  } as unknown as RunRecordWriter);
  return runtime;
}

const kinds = (record: RuntimeAgentRecord | null): Array<string | null> => record!.attempts.map(({ failure }) => failure?.kind ?? null);

test("a call refused before its first worker throws, whatever its bound", async () => {
  const claude = new ScriptedEngine("claude", [refuses]);
  const runtime = runtimeOver([claude]);
  try {
    await assert.rejects(runtime.agent("go", { engine: "claude" }), SubstrateRefusedError);
    assert.deepEqual(claude.told, [undefined], "a refusal that throws spends no further attempt");
  } finally { await runtime.close(); }
});

test("a refusal met by a later attempt is that attempt's failure, and the call resolves null once its bound is spent", async () => {
  const claude = new ScriptedEngine("claude", [breaks, refuses, refuses]);
  const records: RuntimeAgentRecord[] = [];
  const runtime = runtimeOver([claude], records);
  try {
    assert.equal(await runtime.agent("go", { engine: "claude" }), null);
    const record = records.at(-1)!;
    assert.equal(record.status, "failed");
    assert.deepEqual(kinds(record), ["Error", "SubstrateRefusedError", "SubstrateRefusedError"]);
    assert.equal(record.attempts[1]?.failure?.message, "no worker could be started");
    // The refusal reached no worker, so the last failure one made is still the one to correct.
    assert.deepEqual(claude.told, [undefined, "Error", "Error"]);
  } finally { await runtime.close(); }
});

test("an attempt after a refused one can still answer the call", async () => {
  const claude = new ScriptedEngine("claude", [breaks, refuses, answer("done")]);
  const runtime = runtimeOver([claude]);
  try {
    assert.equal(await runtime.agent("go", { engine: "claude" }), "done");
  } finally { await runtime.close(); }
});

test("a refusal met by a later attempt moves the call along its chain", async () => {
  const claude = new ScriptedEngine("claude", [breaks, refuses]);
  const codex = new ScriptedEngine("codex", [answer("from the chain")]);
  const runtime = runtimeOver([claude, codex]);
  try {
    assert.equal(await runtime.agent("go", { engine: "claude", fallback: [{ engine: "codex", model: "next" }] }), "from the chain");
    const record = runtime.lastAgentRecord();
    assert.deepEqual(kinds(record), ["Error", "SubstrateRefusedError", null]);
    assert.equal(record?.attempts[1]?.chainDecision, "advanced");
  } finally { await runtime.close(); }
});

test("a chain entry refused while it is being prepared is asked again within the bound, once an earlier entry had a worker", async () => {
  for (const [refusals, expected] of [[1, "from the chain"], [Infinity, null]] as const) {
    const claude = new ScriptedEngine("claude", [claudeRefusal(429, "rate_limit_error")]);
    const codex = new ScriptedEngine("codex", [answer("from the chain")]);
    codex.refusedPreparations = refusals;
    const runtime = runtimeOver([claude, codex]);
    try {
      assert.equal(await runtime.agent("go", { engine: "claude", fallback: [{ engine: "codex", model: "next" }] }), expected);
      const [first, ...later] = kinds(runtime.lastAgentRecord());
      assert.equal(first, "claude-worker-diagnostic");
      assert.deepEqual(later, expected === null ? Array(3).fill("SubstrateRefusedError") : ["SubstrateRefusedError", null]);
    } finally { await runtime.close(); }
  }
});

test("the last chain entry's refusal is a value once an earlier entry had a worker, and throws where none did", async () => {
  for (const worked of [true, false]) {
    const claude = new ScriptedEngine("claude", [worked ? claudeRefusal(429, "rate_limit_error") : refuses]);
    const codex = new ScriptedEngine("codex", [refuses, refuses, refuses]);
    const runtime = runtimeOver([claude, codex]);
    try {
      const call = runtime.agent("go", { engine: "claude", fallback: [{ engine: "codex", model: "next" }] });
      if (worked) assert.equal(await call, null);
      else await assert.rejects(call, SubstrateRefusedError);
    } finally { await runtime.close(); }
  }
});

test("a fallback entry's worktree that cannot be made throws where no entry had a worker, and is a recorded failure where one did", async () => {
  for (const worked of [true, false]) {
    let made = 0;
    const worktrees: WorktreeIsolationManager = {
      create: async () => {
        made += 1;
        if (made > 1) throw new WorktreeCreationError("the checkout hook failed", null);
        return { path: "/fake/first", branch: "first", baseCommit: "base" };
      },
      finish: async (worktree) => ({ ...worktree, state: "unchanged", tipCommit: "base", changed: false, removed: true })
    };
    const claude = new ScriptedEngine("claude", [worked ? claudeRefusal(429, "rate_limit_error") : refuses]);
    const codex = new ScriptedEngine("codex", []);
    const records: RuntimeAgentRecord[] = [];
    const runtime = runtimeOver([claude, codex], records, worktrees);
    const cause = { kind: "WorktreeCreationError", message: "the checkout hook failed" };
    try {
      const call = runtime.agent("go", {
        engine: "claude", isolation: "worktree", identity: true, fallback: [{ engine: "codex", model: "next" }]
      });
      if (worked) {
        assert.deepEqual((await call).failure, cause);
        assert.deepEqual(kinds(records.at(-1)!), ["claude-worker-diagnostic", "WorktreeCreationError"]);
      } else {
        await assert.rejects(call, WorktreeCreationError);
        const record = records.at(-1)!;
        assert.deepEqual(kinds(record), ["SubstrateRefusedError"]);
        assert.deepEqual(record.terminationCause, cause, "the refusal the call moved on from is not what ended it");
      }
      assert.equal(codex.dispatches.length, 0);
    } finally { await runtime.close(); }
  }
});

test("a held session's later turn that is refused resolves null, and the session goes on", async () => {
  const claude = new ScriptedEngine("claude", [answer("first"), refuses, refuses, refuses, answer("third")]);
  const records: RuntimeAgentRecord[] = [];
  const runtime = runtimeOver([claude], records);
  const session = runtime.createWorkerSession({ engine: "claude" });
  try {
    assert.equal(await session.send("one"), "first");
    assert.equal(await session.send("two"), null);
    assert.deepEqual(kinds(records.at(-1)!), Array(3).fill("SubstrateRefusedError"));
    assert.equal(await session.send("three"), "third");
  } finally {
    await session.close();
    await runtime.close();
  }
});

test("a held session refused before its first worker throws from send()", async () => {
  const claude = new ScriptedEngine("claude", [refuses]);
  const runtime = runtimeOver([claude]);
  const session = runtime.createWorkerSession({ engine: "claude" });
  try {
    await assert.rejects(session.send("one"), SubstrateRefusedError);
  } finally {
    await session.close();
    await runtime.close();
  }
});

test("a later attempt's refusal of what the call asked for settles the call at once", async () => {
  const claude = new ScriptedEngine("claude", [breaks, unenforceable]);
  const runtime = runtimeOver([claude]);
  try {
    assert.equal(await runtime.agent("go", { engine: "claude" }), null);
    assert.deepEqual(kinds(runtime.lastAgentRecord()), ["Error", "CapabilityStripUnsupportedError"]);
  } finally { await runtime.close(); }
});

test("a refused attempt that is asked again is announced like any failed one", async () => {
  const claude = new ScriptedEngine("claude", [answer("first"), refuses, answer("second")]);
  const runtime = runtimeOver([claude]);
  const announced: Array<[string, unknown]> = [];
  runtime.onEvent(({ method, params }) => { if (method.endsWith("/attemptRetried")) announced.push([method, params.attempt]); });
  const session = runtime.createWorkerSession({ engine: "claude" });
  try {
    await session.send("one");
    assert.equal(await session.send("two"), "second");
    assert.deepEqual(announced, [["claude/attemptRetried", 1]], "a refusal in the attempt itself");
    announced.length = 0;
  } finally { await session.close(); await runtime.close(); }

  const first = new ScriptedEngine("claude", [claudeRefusal(429, "rate_limit_error")]);
  const next = new ScriptedEngine("codex", [answer("from the chain")]);
  next.refusedPreparations = 1;
  const chained = runtimeOver([first, next]);
  chained.onEvent(({ method, params }) => { if (method.endsWith("/attemptRetried")) announced.push([method, params.attempt]); });
  try {
    assert.equal(await chained.agent("go", { engine: "claude", fallback: [{ engine: "codex", model: "next" }] }), "from the chain");
    assert.deepEqual(announced, [["codex/attemptRetried", 2]], "a refusal while the entry was prepared");
  } finally { await chained.close(); }
});
