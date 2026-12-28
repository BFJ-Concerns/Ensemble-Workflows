import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import test, { type TestContext } from "node:test";

import { runEnsembleCli } from "../../src/cli.js";
import { EngineRegistry } from "../../src/engines.js";
import {
  BudgetExceededError, CapabilityStripUnsupportedError, InvalidAgentOptionValueError, LeanStartUnsupportedError, SessionBusyError, SessionClosedError, UnrecognisedAgentOptionError
} from "../../src/errors.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { Scheduler } from "../../src/scheduler.js";
import { claudeRefusal } from "./chain-engine-fakes.js";

import type { CompactionGaps } from "../../src/compaction.js";
import type {
  EngineAdapter, EngineAttemptContext, EngineAttemptResult, EngineInvocation, EngineSessionObserver, EngineTurnOptions, EngineWorkerSession
} from "../../src/engines.js";
import type { RunRecordWriter, RuntimeAgentRecord, SessionEventRecord } from "../../src/run-record.js";
import type { EngineName, RuntimeEvent, RuntimeTransport, TurnResult } from "../../src/types.js";

type Step = (context: EngineAttemptContext) => Promise<EngineAttemptResult>;

/** What a record says its worker ran without, and which target of the call it was. */
const unhonoured = (record: RuntimeAgentRecord | undefined): unknown[] =>
  (record?.unhonouredOptions ?? []).map(({ option, requested, entry, engine }) => [option, requested, entry, engine]);

/** An engine whose held worker plays one scripted step for each attempt of a turn, and one for each compaction. */
class CompactingEngine implements EngineAdapter {
  readonly concurrency = 1;
  readonly opened: EngineTurnOptions[] = [];
  readonly observers: EngineSessionObserver[] = [];
  readonly foci: Array<string | undefined> = [];
  readonly compactionGaps?: CompactionGaps;
  #scheduler = new Scheduler(this.concurrency);

  constructor(readonly name: EngineName, readonly turns: Step[], readonly compactions: Step[] | null = null, gaps: CompactionGaps = {}) {
    if (compactions !== null) this.compactionGaps = gaps;
  }

  schedule<T>(task: () => Promise<T>): Promise<T> {
    return this.#scheduler.schedule(task);
  }

  #next(steps: Step[]): EngineInvocation {
    return { runAttempt: async (context) => (steps.shift() ?? assert.fail(`${this.name} was asked for more than its script holds`))(context) };
  }

  createInvocation(): EngineInvocation {
    return this.#next(this.turns);
  }

  createSession(options: EngineTurnOptions, observer: EngineSessionObserver): EngineWorkerSession {
    this.opened.push(options);
    this.observers.push(observer);
    return {
      beginTurn: () => this.#next(this.turns),
      ...(this.compactions === null ? {} : {
        compact: (focus: string | undefined) => {
          this.foci.push(focus);
          return this.#next(this.compactions!);
        }
      }),
      close: async () => {}
    };
  }

  async close(): Promise<void> {}
}

const result = (text = ""): EngineAttemptResult => ({ text, deltaText: text, durationMs: 1, firstDeltaMs: 1, items: {}, tokenUsageEvents: [] });
/** A turn that answers after its model calls held each of `contexts` tokens in turn. */
const answer = (text: string, ...contexts: number[]): Step => async (context) => {
  for (const tokens of contexts) context.onContext?.({ tokens, window: 200_000 });
  return result(text);
};
const failure = (kind: "claude-worker-error" | "compaction-not-made", message: string, tokens?: number): Step => async (context) => {
  if (tokens !== undefined) context.onContext?.({ tokens, window: 200_000 });
  return { ...result(), attemptFailure: { kind, message } };
};
const compacts = (tokensBefore: number | null, tokensAfter: number | null): Step => async (context) => {
  context.onCompacted?.({ nativeSession: "native-1", tokensBefore, tokensAfter });
  return result();
};

function recordingRuntime(t: TestContext, engines: EngineAdapter[], options: Partial<ConstructorParameters<typeof EnsembleRuntime>[0]> = {}): {
  runtime: EnsembleRuntime; records: RuntimeAgentRecord[]; sessionEvents: SessionEventRecord[]; events: RuntimeEvent[];
} {
  const records: RuntimeAgentRecord[] = [];
  const sessionEvents: SessionEventRecord[] = [];
  const events: RuntimeEvent[] = [];
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry(engines), cwd: "/fake/repo", defaultMaxAttempts: 3, ...options });
  const started: RunRecordWriter["recordAttemptStart"] = async () => {};
  const ended: RunRecordWriter["recordAttemptEnd"] = async () => {};
  runtime.setRunRecorder({
    recordAttemptStart: started,
    recordAttemptEnd: ended,
    recordAgent: async (record) => {
      if (record.status !== "in-progress") records.push(structuredClone(record));
    },
    recordSessionEvent: async (event) => {
      sessionEvents.push(event);
    }
  } as RunRecordWriter);
  runtime.onEvent((event) => events.push(event));
  t.after(() => runtime.close());
  return { runtime, records, sessionEvents, events };
}

test("a held session tells how full its context is at the last model call, across turns, retries and failed turns", async (t) => {
  const engine = new CompactingEngine("codex", [
    answer("one", 10_000, 14_000),
    failure("claude-worker-error", "overloaded", 15_000), answer("two", 16_000),
    ...[1, 2, 3].map(() => failure("claude-worker-error", "overloaded")),
    failure("claude-worker-error", "overloaded", 17_000), failure("claude-worker-error", "overloaded"), failure("claude-worker-error", "overloaded")
  ]);
  const { runtime, records } = recordingRuntime(t, [engine]);
  const session = runtime.createWorkerSession({ engine: "codex" });
  assert.deepEqual([session.contextTokens, session.contextWindow], [null, null]);

  const seen: unknown[] = [];
  for (const prompt of ["a", "b", "c", "d"]) seen.push([await session.send(prompt), session.contextTokens, session.contextWindow]);

  // The last call alone, never the sum of a turn's calls; a turn that tells nothing leaves what was known.
  assert.deepEqual(seen, [["one", 14_000, 200_000], ["two", 16_000, 200_000], [null, 16_000, 200_000], [null, 17_000, 200_000]]);
  assert.deepEqual(records.map(({ context }) => context?.tokens ?? null), [14_000, 16_000, null, 17_000]);
});

test("a session whose engine tells nothing of its context reads null", async (t) => {
  const { runtime, records } = recordingRuntime(t, [new CompactingEngine("opencode", [async () => result("one")])]);
  const session = runtime.createWorkerSession({ engine: "opencode", model: "local/model" });
  assert.equal(await session.send("a"), "one");
  assert.deepEqual([session.contextTokens, session.contextWindow, records[0]?.context], [null, null, null]);
});

test("a compaction runs as a turn of the session, and the session goes on from the smaller context", async (t) => {
  const engine = new CompactingEngine("codex", [answer("one", 90_000), answer("two", 13_000)], [compacts(90_000, 12_000), compacts(13_000, null)]);
  const { runtime, records, sessionEvents, events } = recordingRuntime(t, [engine]);
  const session = runtime.createWorkerSession({ engine: "codex", label: "keeper" });

  await session.send("a");
  assert.equal(await session.compact("the open questions"), true);
  assert.deepEqual([session.contextTokens, session.contextWindow, session.turns], [12_000, 200_000, 2]);
  assert.equal(await session.send("b"), "two");
  assert.equal(await session.compact(), true);
  // The engine did not say how much is left, so what was known no longer holds.
  assert.deepEqual([session.contextTokens, session.contextWindow], [null, 200_000]);

  assert.deepEqual(engine.foci, ["the open questions", undefined]);
  assert.deepEqual(records.map(({ prompt, status, session: turn, label }) => [prompt, status, turn, label]), [
    ["a", "complete", { id: 1, turn: 1 }, "keeper"],
    ["the open questions", "complete", { id: 1, turn: 2, compaction: { focus: "the open questions" } }, "keeper"],
    ["b", "complete", { id: 1, turn: 3 }, "keeper"],
    ["", "complete", { id: 1, turn: 4, compaction: { focus: null } }, "keeper"]
  ]);
  assert.deepEqual(sessionEvents.map((event) => event.event === "compacted" &&
    [event.trigger, event.nativeSession, event.turnInFlight, event.tokensBefore, event.tokensAfter]), [
    ["requested", "native-1", 2, 90_000, 12_000], ["requested", "native-1", 4, 13_000, null]
  ]);
  assert.deepEqual(events.filter(({ method }) => method === "dispatch/optionUnhonoured"), []);
  assert.deepEqual(runtime.completedOutputs().map(({ output }) => output), ["one", "two"], "a compaction is no worker's output");
});

test("a compaction the engine chose to make is recorded against the turn it came in", async (t) => {
  const engine = new CompactingEngine("codex", [async (context) => {
    context.onCompacted?.({ nativeSession: "native-1", tokensBefore: 180_000, tokensAfter: 9_000 });
    return answer("one", 11_000)(context);
  }]);
  const { runtime, sessionEvents } = recordingRuntime(t, [engine]);
  const session = runtime.createWorkerSession({ engine: "codex" });
  assert.equal(await session.send("a"), "one");
  assert.equal(session.contextTokens, 11_000);
  assert.deepEqual(sessionEvents.map((event) => event.event === "compacted" && [event.trigger, event.turnsSettled, event.tokensBefore, event.tokensAfter]),
    [["automatic", 0, 180_000, 9_000]]);
});

test("a compaction that was not made resolves false on one attempt, says why, and leaves the session to go on", async (t) => {
  const engine = new CompactingEngine("codex", [answer("one", 50_000), answer("two", 51_000)], [
    failure("compaction-not-made", "nothing was compacted"),
    async () => { throw new Error("the connection dropped"); }
  ]);
  const { runtime, records, sessionEvents, events } = recordingRuntime(t, [engine]);
  const session = runtime.createWorkerSession({ engine: "codex" });
  await session.send("a");
  assert.equal(await session.compact(), false);
  assert.equal(await session.compact(), false);
  assert.equal(session.contextTokens, 50_000);
  assert.equal(await session.send("b"), "two");
  assert.deepEqual(records.slice(1, 3).map(({ status, attempts }) => [status, attempts.map(({ failure }) => failure?.message)]),
    [["failed", ["nothing was compacted"]], ["failed", ["the connection dropped"]]]);
  assert.deepEqual(sessionEvents, []);
  assert.equal(events.filter(({ method }) => method === "codex/agentFailed").length, 2);
});

test("a compaction holds its engine's slot, and the session with it, until it ends", async (t) => {
  let finish!: () => void;
  const working = new Promise<void>((resolve) => { finish = resolve; });
  let begun!: () => void;
  const running = new Promise<void>((resolve) => { begun = resolve; });
  const engine = new CompactingEngine("codex", [answer("one"), answer("elsewhere")], [async () => { begun(); await working; return result(); }]);
  const { runtime } = recordingRuntime(t, [engine]);
  const session = runtime.createWorkerSession({ engine: "codex" });
  await session.send("a");
  const compacting = session.compact();
  await running;

  await assert.rejects(session.send("b"), SessionBusyError);
  await assert.rejects(session.compact(), SessionBusyError);
  let elsewhere: unknown;
  const other = runtime.agent("on the same engine", { engine: "codex" }).then((text) => { elsewhere = text; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(elsewhere, undefined);
  finish();
  assert.equal(await compacting, true);
  await other;
  assert.equal(elsewhere, "elsewhere");
});

test("rejected overlaps leave close waiting for the active compaction and the worktree credited to the last answer", async (t) => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const tree = { path: process.cwd(), branch: "created", baseCommit: "base" };
  const engine = new CompactingEngine("codex", [answer("one"), answer("two")], [async (context) => {
    started.resolve();
    await finish.promise;
    return compacts(100, 12)(context);
  }]);
  const { runtime, records } = recordingRuntime(t, [engine], {
    worktreeManager: {
      create: async () => tree,
      finish: async () => ({ ...tree, tipCommit: "tip", state: "committed", changed: true, removed: false })
    }
  });
  const session = runtime.createWorkerSession({ engine: "codex", isolation: "worktree" });
  await session.send("a");
  await session.send("b");
  const compacting = session.compact();
  await started.promise;
  let closed = false;
  try {
    await assert.rejects(session.send("overlap"), SessionBusyError);
    await assert.rejects(session.compact(), SessionBusyError);
    void session.close();
    void session.close().then(() => { closed = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(closed, false);
    assert.equal(runtime.worktrees.length, 0);
  } finally {
    finish.resolve();
    await session.close();
  }
  assert.equal(await compacting, true);
  assert.equal(runtime.worktrees[0]?.answeredBy?.agentId, 2);
  assert.deepEqual(records.filter(({ worktrees }) => worktrees.length).map(({ worktrees }) => worktrees[0]?.answeredBy?.agentId ?? null), [1, 2, null]);
});

test("compact() is refused on a closed session and past the budget, and before the first turn there is nothing to compact", async (t) => {
  const engine = new CompactingEngine("codex", [async (context) => {
    const spent = { inputTokens: 90, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 0, totalTokens: 110 };
    context.onUsage?.({ threadId: "t", turnId: "u", last: spent, total: spent, raw: {} });
    runtime.budget.record("codex", { threadId: "t", turnId: "u", last: spent, total: spent, raw: {} });
    return result("one");
  }], []);
  const { runtime, records } = recordingRuntime(t, [engine], { budgetCeilings: { codex: 100 } });
  const session = runtime.createWorkerSession({ engine: "codex" });
  assert.equal(await session.compact(), false);
  await assert.rejects(session.compact("  "), InvalidAgentOptionValueError);
  await session.send("a");
  await assert.rejects(session.compact(), BudgetExceededError);
  assert.equal(records.length, 1, "neither call reached the engine");
  await session.close();
  await assert.rejects(session.compact(), SessionClosedError);
});

test("the session's compaction settings reach an engine that applies them, and an ill-formed one is refused before a worker exists", async (t) => {
  const engine = new CompactingEngine("codex", [answer("one"), answer("two")], []);
  const { runtime, records, events } = recordingRuntime(t, [engine]);
  const session = runtime.createWorkerSession({ engine: "codex", compaction: { atTokens: 40_000, prompt: "Keep the plan." } });
  await session.send("a");
  await session.send("b");
  assert.deepEqual(engine.opened.map(({ compaction }) => compaction), [{ atTokens: 40_000, prompt: "Keep the plan." }]);
  for (const { compaction } of records) assert.deepEqual(compaction, { atTokens: 40_000, prompt: "Keep the plan." });
  assert.deepEqual(records.flatMap(unhonoured), []);
  assert.deepEqual(events.filter(({ method }) => method === "dispatch/optionUnhonoured"), []);

  for (const compaction of [{ atTokens: 0 }, { atTokens: 1.5 }, { atTokens: "9000" }, { prompt: " " }, "9000", null]) {
    assert.throws(() => runtime.createWorkerSession({ engine: "codex", compaction } as never), InvalidAgentOptionValueError, JSON.stringify(compaction));
  }
  assert.throws(() => runtime.createWorkerSession({ engine: "codex", compaction: { model_auto_compact_token_limit: 9 } } as never), UnrecognisedAgentOptionError);
});

test("what an engine cannot do about compaction is said once and recorded, and the session runs without it", async (t) => {
  const engine = new CompactingEngine("claude", [answer("one"), answer("two"), answer("three")]);
  const { runtime, records, events } = recordingRuntime(t, [engine]);
  const session = runtime.createWorkerSession({ engine: "claude", model: "held-model", compaction: { atTokens: 40_000 } });
  assert.equal(await session.send("a"), "one");
  assert.equal(await session.compact(), false);
  assert.equal(await session.send("b"), "two");
  assert.equal(await session.compact("the plan"), false);
  assert.equal(await session.send("c"), "three");

  assert.deepEqual(engine.opened.map(({ compaction }) => compaction), [{}], "the engine is not handed a setting it cannot apply");
  assert.deepEqual(events.filter(({ method }) => method === "dispatch/optionUnhonoured").map(({ params }) => params.option), ["compaction.atTokens", "compact"]);
  // The record is written again where compact() finds the engine cannot; the last write of each is the one that stands.
  const last = [...new Map(records.map((record) => [record.id, record])).values()];
  assert.deepEqual(last.map(({ session: turn }) => turn?.turn), [1, 2, 3], "no turn was spent on a compaction the engine cannot make");
  for (const record of last) {
    assert.deepEqual(record.compaction, { atTokens: 40_000 }, "what was asked for stays on the record");
    assert.deepEqual(unhonoured(record), [["compaction.atTokens", 40_000, -1, "claude"], ["compact", true, -1, "claude"]]);
  }
});

test("a focus the engine cannot take is said, and the compaction is made without it", async (t) => {
  const engine = new CompactingEngine("codex", [answer("one"), answer("two")], [compacts(9, 3)], { focus: "it takes no focus" });
  const { runtime, records, sessionEvents } = recordingRuntime(t, [engine]);
  const session = runtime.createWorkerSession({ engine: "codex" });
  await session.send("a");
  assert.equal(await session.compact("the plan"), true);
  assert.deepEqual(engine.foci, [undefined]);
  assert.deepEqual(sessionEvents.map(({ event }) => event), ["compacted"]);
  await session.send("b");
  assert.deepEqual(records.map(unhonoured), [[], [["focus", "the plan", -1, "codex"]], []], "a focus is asked of one compaction alone");
});

test("a held worker whose strip stops holding is compacted without it, as a turn runs without it", async (t) => {
  const engine = new CompactingEngine("opencode", [answer("one"), answer("two")], [
    async () => { throw new CapabilityStripUnsupportedError("opencode", ["skills"], "the project's configuration now allows skills"); },
    compacts(9, 3)
  ]);
  const relaxed: unknown[] = [];
  const open = engine.createSession.bind(engine);
  const adapter: EngineAdapter = Object.assign(engine, {
    capabilities: { skills: { route: "config", detail: "denied" }, agents: { route: "config", detail: "denied" } } as const,
    createSession: (options: EngineTurnOptions, observer: EngineSessionObserver) =>
      ({ ...open(options, observer), relax: (options: unknown) => { relaxed.push(options); } })
  });
  const { runtime, records } = recordingRuntime(t, [adapter]);
  const session = runtime.createWorkerSession({ engine: "opencode", model: "local/model", strip: ["skills", "agents"] });
  await session.send("a");
  assert.equal(await session.compact(), true);
  assert.equal(await session.send("b"), "two");
  assert.deepEqual(relaxed, [{ strip: ["agents"], lean: false }]);
  const last = [...new Map(records.map((record) => [record.id, record])).values()];
  assert.deepEqual(last.map(unhonoured), [[], [["strip", ["skills"], -1, "opencode"]], [["strip", ["skills"], -1, "opencode"]]]);
});

test("a refused lean opencode compaction leaves the session isolated", async (t) => {
  const engine = new CompactingEngine("opencode", [answer("one"), answer("two")], [
    async () => { throw new LeanStartUnsupportedError("opencode", "the profile is gone"); }
  ]);
  const relaxed: unknown[] = [];
  const open = engine.createSession.bind(engine);
  const adapter = Object.assign(engine, {
    leanStart: { route: "config", detail: "isolated" } as const,
    createSession: (options: EngineTurnOptions, observer: EngineSessionObserver) =>
      ({ ...open(options, observer), relax: (options: unknown) => { relaxed.push(options); } })
  });
  const { runtime, records } = recordingRuntime(t, [adapter]);
  const session = runtime.createWorkerSession({ engine: "opencode", model: "local/model", lean: true });
  await session.send("a");
  assert.equal(await session.compact(), false);
  assert.match(records.at(-1)?.attempts[0]?.failure?.message ?? "", /profile is gone/);
  assert.equal(await session.send("b"), "two");
  assert.deepEqual(relaxed, []);
  assert.equal(records.at(-1)?.lean?.route, "config");
});

for (const compactionDrops of ["strip", "lean"] as const) {
  test(`what a compaction found a held worker cannot keep of its ${compactionDrops} is not asked for again by a later turn`, async (t) => {
    const refusals = {
      strip: async () => { throw new CapabilityStripUnsupportedError("codex", ["skills"], "the project now allows skills"); },
      lean: async () => { throw new LeanStartUnsupportedError("codex", "the profile is gone"); }
    };
    const turnDrops = compactionDrops === "strip" ? "lean" : "strip";
    const engine = new CompactingEngine("codex", [answer("one"), refusals[turnDrops], answer("two")], [refusals[compactionDrops], compacts(9, 3)]);
    const relaxed: unknown[] = [];
    const open = engine.createSession.bind(engine);
    const adapter: EngineAdapter = Object.assign(engine, {
      capabilities: { skills: { route: "config", detail: "denied" }, agents: { route: "config", detail: "denied" } } as const,
      leanStart: { route: "config", detail: "isolated" } as const,
      createSession: (options: EngineTurnOptions, observer: EngineSessionObserver) =>
        ({ ...open(options, observer), relax: (options: unknown) => { relaxed.push(options); } })
    });
    const { runtime, records } = recordingRuntime(t, [adapter]);
    const session = runtime.createWorkerSession({ engine: "codex", model: "local/model", strip: ["skills"], lean: true });
    await session.send("a");
    assert.equal(await session.compact(), true);
    assert.equal(await session.send("b"), "two");
    assert.deepEqual(relaxed, [
      compactionDrops === "strip" ? { strip: [], lean: true } : { strip: ["skills"], lean: false }, { strip: [], lean: false }
    ]);
    assert.deepEqual(records.at(-1)?.unhonouredOptions?.map(({ option }) => option), [compactionDrops, turnDrops]);
  });
}

test("a session whose options are frozen runs without the settings its engine cannot apply", async (t) => {
  const engine = new CompactingEngine("agy", [answer("one")], [], { atTokens: "agy has no such setting" });
  const { runtime, records } = recordingRuntime(t, [engine]);
  const session = runtime.createWorkerSession(Object.freeze({
    engine: "agy", compaction: Object.freeze({ atTokens: 40_000, prompt: "Keep the plan." })
  } as const));
  assert.equal(await session.send("a"), "one");
  assert.deepEqual(engine.opened.map(({ compaction }) => compaction), [{ prompt: "Keep the plan." }]);
  assert.deepEqual(records.map(unhonoured), [[["compaction.atTokens", 40_000, -1, "agy"]]]);
});

test("settings are judged against the engine a fallback chain settles on, and one its worker proves not to apply is recorded", async (t) => {
  const refused = new CompactingEngine("claude", [claudeRefusal(429, "rate_limit_error")]);
  const landed: CompactingEngine = new CompactingEngine("codex", [async (context) => {
    refused.observers[0]!.onCompactionUnavailable?.("atTokens", "from the worker that was replaced");
    landed.observers[0]!.onCompactionUnavailable?.("prompt", "this provider writes its own summary");
    return answer("one", 5_000)(context);
  }, answer("two")], []);
  const { runtime, records } = recordingRuntime(t, [refused, landed]);
  const session = runtime.createWorkerSession({
    engine: "claude", model: "held-model", compaction: { atTokens: 40_000, prompt: "Keep the plan." }, fallback: [{ engine: "codex", model: "other-model" }]
  });
  assert.equal(await session.send("a"), "one");
  assert.deepEqual(unhonoured(records.at(-1)), [
    ["compaction.atTokens", 40_000, -1, "claude"], ["compaction.prompt", "Keep the plan.", -1, "claude"], ["compaction.prompt", "Keep the plan.", 0, "codex"]
  ]);
  assert.equal(records.at(-1)?.unhonouredOptions?.at(-1)?.reason, "this provider writes its own summary");
  assert.equal(await session.send("b"), "two");
  assert.deepEqual(unhonoured(records.at(-1)), [["compaction.prompt", "Keep the plan.", -1, "codex"]], "a later turn repeats what its own worker runs without");
});

test("a prompt that Ensemble cannot tell whether Codex will use is said to be in doubt, and the session runs", async (t) => {
  const reads: Record<string, Pick<RuntimeTransport, "readModelProvider">> = {
    "Codex names no provider": {},
    "its configuration cannot be read": { readModelProvider: () => Promise.reject(new Error("config/read failed")) },
    "it is a built-in provider not known here": { readModelProvider: async (id) => ({ id, name: null, baseUrl: null, remoteCompaction: null }) }
  };
  for (const [what, read] of Object.entries(reads)) {
    const transport: RuntimeTransport = {
      cwd: "/fake/repo",
      openThread: async ({ onModelProvider }) => {
        if (read.readModelProvider !== undefined) onModelProvider?.("someone");
        return "thread-1";
      },
      ...read,
      runTurn: async () => ({ ...result("one"), threadId: "thread-1" }) as unknown as TurnResult,
      close: async () => {}
    };
    const runtime = new EnsembleRuntime({ transport, cwd: "/fake/repo", defaultMaxAttempts: 1 });
    t.after(() => runtime.close());
    const session = runtime.createWorkerSession({ engine: "codex", model: "held-model", compaction: { prompt: "Keep the plan." } });
    assert.equal(await session.send("a"), "one", what);
    assert.deepEqual(unhonoured(runtime.lastAgentRecord() ?? undefined), [["compaction.prompt", "Keep the plan.", -1, "codex"]], what);
  }
});

class CaptureStream extends Writable {
  text = "";
  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: () => void): void {
    this.text += chunk.toString();
    callback();
  }
}

test("a script reads its session's context and compacts it, and the run record holds what was set, refused and done", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-compaction-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = path.join(directory, "workflow.js");
  await writeFile(script, `export const meta = { name: "compaction" };
const keeper = session({ engine: "agy", label: "keeper", compaction: { atTokens: 40000 } });
await keeper.send("a");
const full = keeper.contextTokens;
const compacted = keeper.contextTokens > 60000 && await keeper.compact("the plan");
return { full, compacted, left: keeper.contextTokens, window: keeper.contextWindow };
`);
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const engine = new CompactingEngine("agy", [answer("one", 70_000)], [compacts(70_000, 8_000)], { atTokens: "agy has no such setting" });
  const exitCode = await runEnsembleCli([script], {
    cwd: directory, stdout, stderr, runRecordDir: path.join(directory, "store"), statusDir: null,
    createRuntime: async () => new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 3 })
  });
  assert.equal(exitCode, 0, stderr.text);
  assert.deepEqual(JSON.parse(stdout.text), { full: 70_000, compacted: true, left: 8_000, window: 200_000 });
  const notices = stderr.text.split("\n").filter((line) => line.startsWith("[unsupported] agent 1 (keeper) on agy "));
  assert.equal(notices.length, 1, stderr.text);
  assert.match(notices[0]!, /compaction.*40000.*agy has no such setting/);

  const { archive_path: archive } = JSON.parse(/^\[run-record-archive\] (.*)$/m.exec(stderr.text)![1]!) as { archive_path: string };
  const manifest = JSON.parse(await readFile(path.join(archive, "manifest.json"), "utf8")) as { session_events: Record<string, unknown>[] };
  assert.deepEqual(manifest.session_events.map(({ at, reason, ...event }) => (assert.ok(at && reason), event)), [
    { session_id: 1, engine: "agy", event: "compacted", native_session: "native-1", turns_settled: 1, turn_in_flight: 2,
      trigger: "requested", tokens_before: 70_000, tokens_after: 8_000 }
  ]);
  const agents = (await readdir(path.join(archive, "agents"))).sort();
  const records = await Promise.all(agents.map(async (agent) =>
    JSON.parse(await readFile(path.join(archive, "agents", agent, "agent.json"), "utf8")) as Record<string, unknown>));
  assert.deepEqual(records.map(({ session, compaction, context, unhonoured_options }) => ({ session, compaction, context, unhonoured_options })), [
    { session: { id: 1, turn: 1 }, context: { tokens: 70_000, window: 200_000 } },
    { session: { id: 1, turn: 2, compaction: { focus: "the plan" } }, context: { tokens: 8_000, window: 200_000 } }
  ].map((record) => ({ ...record, compaction: { at_tokens: 40_000, prompt: null }, unhonoured_options: [
    { option: "compaction.atTokens", requested: 40_000, entry: -1, engine: "agy", model: null, reason: "agy has no such setting" }
  ] })));
});
