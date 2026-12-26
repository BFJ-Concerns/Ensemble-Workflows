import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { EngineRegistry } from "../../src/engines.js";
import type { EngineAttemptResult, EngineTurnOptions, EngineWorkerSession } from "../../src/engines.js";
import { WorktreeCreationError } from "../../src/errors.js";
import { RunRecordWriter } from "../../src/run-record.js";
import type { RuntimeAgentRecord } from "../../src/run-record.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import type { RuntimeEvent } from "../../src/types.js";
import type { WorktreeIsolationManager } from "../../src/worktree-isolation.js";
import { ChainEngine, claudeRefusal } from "./chain-engine-fakes.js";

class HeldEngine extends ChainEngine {
  createSession(options: EngineTurnOptions): EngineWorkerSession {
    return { beginTurn: (prompt) => this.createInvocation(prompt, options), close: async () => {} };
  }
}

const answer = (text: string) => async (): Promise<EngineAttemptResult> =>
  ({ text, deltaText: text, durationMs: 1, firstDeltaMs: 1, items: {}, tokenUsageEvents: [] });
const rateLimited = claudeRefusal(429, "rate_limit_error");

/** Worktrees named by the order they were made, each keeping a commit. */
function committing(): WorktreeIsolationManager {
  let made = 0;
  return {
    create: async () => { made += 1; return { path: `/fake/${made}`, branch: `branch-${made}`, baseCommit: "base" }; },
    finish: async (worktree) => ({ ...worktree, state: "committed", tipCommit: `${worktree.branch}-tip`, changed: true, removed: false })
  };
}

function runOver(engines: ChainEngine[], worktreeManager = committing()): {
  runtime: EnsembleRuntime; records: Map<number, RuntimeAgentRecord>; events: RuntimeEvent[];
} {
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry(engines), cwd: "/fake/repo", defaultMaxAttempts: 3, worktreeManager });
  const records = new Map<number, RuntimeAgentRecord>();
  runtime.setRunRecorder({
    recordAttemptStart: async () => {}, recordAttemptEnd: async () => {},
    recordAgent: async (record: RuntimeAgentRecord) => { records.set(record.id, structuredClone(record)); }
  } as unknown as RunRecordWriter);
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => { if (event.method.startsWith("worktree/")) events.push(event); });
  return { runtime, records, events };
}

const attribution = ({ path, madeBy, answeredBy }: { path?: unknown; madeBy?: unknown; answeredBy?: unknown }): unknown => ({ path, madeBy, answeredBy });

test("a call that fell back names the attempt that made each kept worktree, and the one that holds its answer", async () => {
  const { runtime, records, events } = runOver([new ChainEngine("claude", [rateLimited]), new ChainEngine("codex", [answer("done")])]);
  try {
    assert.equal(await runtime.agent("go", {
      engine: "claude", model: "first", label: "repair", isolation: "worktree", fallback: [{ engine: "codex", model: "next" }]
    }), "done");
    const refused = { agentId: 1, label: "repair", engine: "claude", model: "first", attempt: 1 };
    const answering = { agentId: 1, label: "repair", engine: "codex", model: "next", attempt: 2 };
    const expected = [{ path: "/fake/1", madeBy: refused, answeredBy: null }, { path: "/fake/2", madeBy: answering, answeredBy: answering }];
    assert.deepEqual(runtime.worktrees.map(attribution), expected);
    assert.deepEqual(events.map(({ params }) => attribution(params)), expected);
    assert.deepEqual(records.get(1)?.worktrees, runtime.worktrees);
    assert.equal(records.get(1)?.worktree?.branch, "branch-2");
  } finally { await runtime.close(); }
});

for (const next of ["claude", "codex"] as const) {
  test(`a refused target's kept worktree is in the archive before a ${next} target takes over`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "refused-worktree-"));
    const writer = await RunRecordWriter.start({ storeDir: dir, runUuid: "refused-worktree", cwd: dir,
      workflowPath: path.join(dir, "workflow.js"), workflowSource: "return true;", args: [], cliFlags: { jsonArgs: false } });
    const transcript = '{"said":"working on it"}\n';
    const refusal = async (): Promise<EngineAttemptResult> => ({
      ...await rateLimited(), transcripts: [{ filename: "transcript.jsonl", format: "jsonl", source: "a scripted engine", content: transcript }]
    });
    type Archived = { status: string; worktrees: unknown[]; transcripts: Array<{ attempt: number; path: string }> };
    const archived = async (): Promise<Archived> => JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8")) as Archived;
    let found: Archived | null = null;
    const takesOver = async (): Promise<EngineAttemptResult> => { found = await archived(); return answer("done")(); };
    const engines = next === "claude" ? [new ChainEngine("claude", [refusal, takesOver], 1)] : [new ChainEngine("claude", [refusal]), new ChainEngine("codex", [takesOver])];
    const runtime = new EnsembleRuntime({ engines: new EngineRegistry(engines), cwd: "/fake/repo", defaultMaxAttempts: 1, worktreeManager: committing() });
    runtime.setRunRecorder(writer);
    try {
      assert.equal(await runtime.agent("go", { engine: "claude", model: "first", isolation: "worktree", fallback: [{ engine: next, model: "next" }] }), "done");
      const kept = {
        path: "/fake/1", branch: "branch-1", answered_by: null,
        made_by: { agent_id: 1, label: null, engine: "claude", model: "first", attempt: 1 }
      };
      const before = found as Archived | null;
      assert.equal(before?.status, "in-progress");
      assert.equal(before?.worktrees.length, 1);
      assert.partialDeepStrictEqual(before?.worktrees[0], kept);
      const after = await archived();
      assert.partialDeepStrictEqual(after.worktrees[0], kept);
      for (const record of [before!, after]) {
        const refused = record.transcripts.filter((entry) => entry.attempt === 1);
        assert.equal(refused.length, 1, "writing the record again dropped the refused attempt's transcript");
        assert.equal(await readFile(path.join(writer.archiveDir, refused[0]!.path), "utf8"), transcript);
      }
    } finally {
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("a retry in one worktree leaves its maker and its answer as two attempts", async () => {
  const { runtime } = runOver([new ChainEngine("codex", [answer(""), answer("done")])]);
  try {
    assert.equal(await runtime.agent("go", { engine: "codex", model: "m", isolation: "worktree" }), "done");
    assert.deepEqual(runtime.worktrees.map(({ madeBy, answeredBy }) => [madeBy.attempt, answeredBy?.attempt]), [[1, 2]]);
  } finally { await runtime.close(); }
});

test("no worktree of a failed call holds an answer", async () => {
  const { runtime } = runOver([new ChainEngine("codex", [answer(""), answer("")])]);
  try {
    assert.equal(await runtime.agent("go", { engine: "codex", model: "m", maxAttempts: 2, isolation: "worktree" }), null);
    assert.deepEqual(runtime.worktrees.map(({ madeBy, answeredBy }) => [madeBy.attempt, answeredBy]), [[1, null]]);
  } finally { await runtime.close(); }
});

test("a call whose worktree could not be finalised has no answer for it to hold", async () => {
  const { runtime, events } = runOver([new ChainEngine("codex", [answer("done")])], {
    ...committing(), finish: async () => { throw new Error("cannot inspect"); }
  });
  try {
    assert.equal(await runtime.agent("go", { engine: "codex", model: "m", isolation: "worktree" }), null);
    const madeBy = { agentId: 1, label: null, engine: "codex", model: "m", attempt: 1 };
    assert.deepEqual(events.map(({ method, params }) => [method, attribution(params)]),
      [["worktree/finalisationFailed", { path: "/fake/1", madeBy, answeredBy: null }]]);
  } finally { await runtime.close(); }
});

test("a worktree left behind before any attempt names the target it was for", async () => {
  const { runtime, records } = runOver([new ChainEngine("codex", [])], {
    ...committing(),
    create: async () => {
      throw new WorktreeCreationError("the hook failed", {
        worktree: { path: "/fake/half", branch: "half", baseCommit: "base" }, remains: "the branch half", unseen: null
      });
    }
  });
  try {
    await assert.rejects(runtime.agent("go", { engine: "codex", model: "m", isolation: "worktree" }), WorktreeCreationError);
    const madeBy = { agentId: 1, label: null, engine: "codex", model: "m", attempt: null };
    assert.deepEqual(records.get(1)?.worktrees.map(attribution), [{ path: "/fake/half", madeBy, answeredBy: null }]);
  } finally { await runtime.close(); }
});

test("a removed worktree is listed for the script and is not among those the record kept", async () => {
  const { runtime, records } = runOver([new ChainEngine("codex", [answer("done")])], {
    ...committing(), finish: async (worktree) => ({ ...worktree, state: "unchanged", tipCommit: "base", changed: false, removed: true })
  });
  try {
    await runtime.agent("go", { engine: "codex", model: "m", isolation: "worktree" });
    assert.equal(runtime.worktrees.length, 1);
    assert.deepEqual(records.get(1)?.worktrees, []);
  } finally { await runtime.close(); }
});

test("a session's one worktree names the target that made it and the latest turn that answered, and each turn's record its own", async () => {
  const { runtime, records } = runOver([
    new HeldEngine("claude", [rateLimited]), new HeldEngine("codex", [answer("one"), answer("two"), answer("")])
  ]);
  const session = runtime.createWorkerSession({
    engine: "claude", model: "first", isolation: "worktree", maxAttempts: 1, fallback: [{ engine: "codex", model: "next" }]
  });
  try {
    assert.equal(await session.send("one"), "one");
    assert.equal(await session.send("two"), "two");
    assert.equal(await session.send("three"), null);
    await session.close();
    const madeBy = { agentId: 1, label: null, engine: "claude", model: "first", attempt: 1 };
    const by = (agentId: number, attempt: number): unknown => ({ agentId, label: null, engine: "codex", model: "next", attempt });
    assert.deepEqual(runtime.worktrees.map(attribution), [{ path: "/fake/1", madeBy, answeredBy: by(2, 1) }]);
    assert.deepEqual([1, 2, 3].map((id) => records.get(id)?.worktrees.map(attribution)), [by(1, 2), by(2, 1), null].map(
      (answeredBy) => [{ path: "/fake/1", madeBy, answeredBy }]));
  } finally { await runtime.close(); }
});
