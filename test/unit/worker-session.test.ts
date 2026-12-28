import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { ClaudeEngineAdapter, CodexEngineAdapter, EngineRegistry } from "../../src/engines.js";
import {
  BudgetExceededError,
  agentIdentityOf,
  FallbackTargetRejectedError,
  InvalidAgentOptionValueError,
  MultiTurnUnsupportedError,
  SessionBusyError,
  SessionClosedError,
  TurnTimeoutError,
  UnrecognisedAgentOptionError
} from "../../src/errors.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { createWorkflowHooks, parallel, pipeline } from "../../src/hooks.js";
import { appServerErrorFromPayload } from "../../src/app-server.js";

import type {
  ClaudeControlPlane,
  ClaudeDispatchOptions,
  ClaudeSessionHandle,
  ClaudeSessionStatus,
  ValveSubmission
} from "../../src/claude-control-plane.js";
import { RunRecordWriter } from "../../src/run-record.js";
import type { LiveAttemptStart, RuntimeAgentRecord } from "../../src/run-record.js";
import type { EngineAdapter, EngineAttemptResult } from "../../src/engines.js";
import type { FallbackTarget, RuntimeTransport, ThreadStartOptions, TurnResult, TurnStartOptions } from "../../src/types.js";
import { readClaudeCallTranscript } from "../live/claude-transcript-path.js";
import { WORKER_STANDING_INSTRUCTIONS } from "../../src/worker-instructions.js";

const ignoreAttemptStart: RunRecordWriter["recordAttemptStart"] = async () => undefined;
const ignoreAttemptEnd: RunRecordWriter["recordAttemptEnd"] = async () => undefined;

// ---------------------------------------------------------------------------
// Codex side: a scripted transport. Each runTurn consumes the next response;
// the recorded calls are the assertions' evidence — a session's whole point
// is *which thread* each turn landed on.
// ---------------------------------------------------------------------------

function turnResult(text: string, overrides: Partial<EngineAttemptResult> = {}): EngineAttemptResult {
  return {
    text,
    deltaText: text,
    durationMs: 5,
    firstDeltaMs: 1,
    items: {},
    tokenUsageEvents: [],
    ...overrides
  };
}

/** A usage event whose totals land in the budget ledger. */
function spendEvent(
  threadId: string,
  tokens: number,
  cumulativeTokens = tokens
): TurnResult["tokenUsageEvents"][number] {
  const last = { cachedInputTokens: 0, inputTokens: tokens, outputTokens: 0, totalTokens: tokens };
  const total = {
    cachedInputTokens: 0,
    inputTokens: cumulativeTokens,
    outputTokens: 0,
    totalTokens: cumulativeTokens
  };
  return {
    threadId,
    turnId: `${threadId}:turn`,
    last,
    total,
    raw: { threadId, turnId: `${threadId}:turn`, tokenUsage: { last, total } }
  };
}

/** One scripted turn: its answer, or the error it fails on, and whether Codex records its prompt first (it does unless told otherwise). */
type ScriptedTurn = EngineAttemptResult | { fails: Error; promptRecorded: boolean };

class ScriptedTransport implements RuntimeTransport {
  readonly cwd = "/fake/repo";
  readonly openedThreads: ThreadStartOptions[] = [];
  readonly turns: Array<{ threadId: string; prompt: string; options: TurnStartOptions }> = [];
  /** Failures the next thread openings meet, in order, before one succeeds. */
  readonly openFailures: Error[] = [];

  #responses: ScriptedTurn[];
  #onTurn: ((result: TurnResult) => void) | undefined;

  constructor(responses: ScriptedTurn[], onTurn?: (result: TurnResult) => void) {
    this.#responses = [...responses];
    this.#onTurn = onTurn;
  }

  async openThread(options: ThreadStartOptions): Promise<string> {
    const failure = this.openFailures.shift();
    if (failure !== undefined) throw failure;
    this.openedThreads.push(options);
    return `thread-${this.openedThreads.length}`;
  }

  async runTurn(threadId: string, prompt: string, options: TurnStartOptions): Promise<TurnResult> {
    this.turns.push({ threadId, prompt, options });
    const response = this.#responses.shift();
    if (response === undefined) {
      throw new Error("ScriptedTransport ran out of responses");
    }
    if ("fails" in response) {
      if (response.promptRecorded) options.onPromptRecorded?.();
      throw response.fails;
    }
    options.onPromptRecorded?.();
    this.#onTurn?.(response);
    return response;
  }

  async close(): Promise<void> {}
}

test("an empty session fallback chain is rejected at creation before a worker spawns", async () => {
  const transport = new ScriptedTransport([]);
  const runtime = codexRuntime(transport);
  assert.throws(
    () => runtime.createWorkerSession({ engine: "codex", fallback: [] }),
    (error: unknown) => error instanceof FallbackTargetRejectedError && /chain must not be empty/.test(error.message)
  );
  assert.equal(transport.openedThreads.length, 0);
  await runtime.close();
});

function codexRuntime(
  transport: RuntimeTransport,
  options: { concurrency?: number; codexBudget?: number; now?: () => number; staleAfterMs?: number } = {}
): EnsembleRuntime {
  let runtime: EnsembleRuntime | null = null;
  const adapter = new CodexEngineAdapter({ transport, concurrency: options.concurrency ?? 4 });
  runtime = new EnsembleRuntime({
    engines: new EngineRegistry([adapter]),
    ...(options.codexBudget !== undefined ? { budgetCeilings: { codex: options.codexBudget } } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.staleAfterMs !== undefined ? { codexSessionStaleAfterMs: options.staleAfterMs } : {}),
    defaultMaxAttempts: 3
  });
  return runtime;
}

test("a codex session holds one thread across turns, and each turn rides it", async () => {
  const transport = new ScriptedTransport([turnResult("first answer"), turnResult("second answer")]);
  const runtime = codexRuntime(transport);
  const session = runtime.createWorkerSession({ engine: "codex", model: "gpt-5.6-terra", effort: "low" });

  assert.equal(await session.send("first prompt"), "first answer");
  assert.equal(await session.send("second prompt"), "second answer");

  // One thread, both turns on it: the continuity a fresh-thread tree cannot show.
  assert.equal(transport.openedThreads.length, 1);
  assert.deepEqual(
    transport.turns.map((turn) => turn.threadId),
    ["thread-1", "thread-1"]
  );
  assert.deepEqual(
    transport.turns.map((turn) => turn.prompt),
    ["first prompt", "second prompt"]
  );
  // Model and effort are fixed at creation: the effort rides the one
  // thread/start (whose answer confirms the served level), the model pin
  // rides every turn as well.
  assert.equal(transport.openedThreads[0]?.effort, "low");
  // The thread holds the standing instructions, so neither turn's prompt does.
  assert.equal(transport.openedThreads[0]?.standingInstructions, WORKER_STANDING_INSTRUCTIONS);
  for (const turn of transport.turns) {
    assert.equal(turn.options.model, "gpt-5.6-terra");
  }
  await runtime.close();
});

test("a session turn's schema failure corrects in-session, on the same thread", async () => {
  const schema = {
    type: "object",
    required: ["ok"],
    additionalProperties: false,
    properties: { ok: { type: "boolean" } }
  };
  const transport = new ScriptedTransport([turnResult("not json at all"), turnResult('{"ok": true}')]);
  const runtime = codexRuntime(transport);
  const session = runtime.createWorkerSession({ engine: "codex" });

  assert.deepEqual(await session.send("produce the flag", { schema }), { ok: true });

  // The correction is a follow-up turn on the held thread — it names the
  // failure and does not restate the prompt the thread already holds.
  assert.equal(transport.openedThreads.length, 1);
  assert.equal(transport.turns.length, 2);
  assert.equal(transport.turns[1]?.threadId, "thread-1");
  assert.match(transport.turns[1]?.prompt ?? "", /^Your last final message was not valid JSON for the required schema\./);
  assert.ok(!(transport.turns[1]?.prompt ?? "").includes("produce the flag"));
  await runtime.close();
});

test("a codex session whose thread fails to open sends its task when a retry opens one", async () => {
  const transport = new ScriptedTransport([turnResult("not json at all"), turnResult('{"ok": true}')]);
  transport.openFailures.push(new Error("thread/start failed: no such luck"));
  const runtime = codexRuntime(transport);
  const session = runtime.createWorkerSession({ engine: "codex", maxAttempts: 3 });

  assert.deepEqual(await session.send("produce the flag", { schema: { type: "object" } }), { ok: true });

  assert.equal(transport.turns.length, 2);
  assert.match(transport.turns[0]!.prompt, /^produce the flag$/);
  // The thread now holds the task, so the next correction says only what went wrong.
  assert.match(transport.turns[1]!.prompt, /^Your last final message was not valid JSON for the required schema\./);
  assert.ok(!transport.turns[1]!.prompt.includes("produce the flag"));
  await runtime.close();
});

test("a codex session's later turn is retried with its own prompt until the thread holds it", async () => {
  const transport = new ScriptedTransport([
    turnResult("first answer"),
    { fails: new Error("turn/start refused"), promptRecorded: false },
    { fails: new Error("the stream ended early"), promptRecorded: true },
    turnResult("second answer")
  ]);
  const runtime = codexRuntime(transport);
  const session = runtime.createWorkerSession({ engine: "codex", maxAttempts: 3 });

  assert.equal(await session.send("first prompt"), "first answer");
  assert.equal(await session.send("second prompt"), "second answer");

  assert.equal(transport.openedThreads.length, 1);
  const [first, refused, resent, corrected] = transport.turns.map((turn) => turn.prompt);
  assert.equal(first, "first prompt");
  assert.equal(refused, "second prompt");
  assert.match(resent!, /^second prompt$/);
  assert.equal(corrected, "Your last turn did not complete. Please complete the task and output your final answer now.");
  await runtime.close();
});

test("a held codex worker is told its turn ran out of time only where the call's own limit ended it", async () => {
  const limit = 90_000;
  const transport = new ScriptedTransport([
    { fails: new TurnTimeoutError("turn on thread-1 timed out", { kind: "turn", timeoutMs: limit, threadId: "thread-1" }), promptRecorded: true },
    { fails: new TurnTimeoutError("turn/start request 7 timed out", { kind: "request", timeoutMs: 500, method: "turn/start" }), promptRecorded: true },
    turnResult("the answer")
  ]);
  const runtime = codexRuntime(transport);
  const session = runtime.createWorkerSession({ engine: "codex", maxAttempts: 3, timeoutMs: limit });

  assert.equal(await session.send("the task"), "the answer");

  const [, timedOut, unanswered] = transport.turns.map((turn) => turn.prompt);
  assert.match(timedOut!, /^Your last turn ran out of time: its limit of 1 minute 30 seconds passed .* new turn with the same limit of 1 minute 30 seconds: /);
  assert.match(unanswered!, /^Your last turn did not complete\. /);
  await runtime.close();
});

test("per-turn records carry session identity, their own prompts, and dispatch-time writes", async () => {
  const captured: RuntimeAgentRecord[] = [];
  const recorder = {
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record: RuntimeAgentRecord) => {
      captured.push(structuredClone(record));
    }
  } as unknown as RunRecordWriter;
  const transport = new ScriptedTransport([
    turnResult("one", { resolvedModel: "gpt-5.6-terra-2026-08-30", resolvedEffort: "low" }),
    turnResult("two")
  ]);
  const runtime = codexRuntime(transport);
  runtime.setRunRecorder(recorder);
  const session = runtime.createWorkerSession({ engine: "codex", label: "builder" });

  await session.send("restate the task");
  await session.send("now build it");

  // Two turns, four writes: each turn's in-progress dispatch write then its
  // settlement, exactly the one-shot record contract.
  assert.equal(captured.length, 4);
  const [firstDispatch, firstSettled, secondDispatch, secondSettled] = captured;
  assert.equal(firstDispatch?.status, "in-progress");
  assert.deepEqual(firstDispatch?.session, { id: 1, turn: 1 });
  assert.equal(firstDispatch?.prompt, "restate the task");
  assert.equal(firstSettled?.status, "complete");
  assert.equal(secondDispatch?.status, "in-progress");
  assert.deepEqual(secondDispatch?.session, { id: 1, turn: 2 });
  assert.equal(secondDispatch?.prompt, "now build it");
  assert.equal(secondDispatch?.resolvedModel, "gpt-5.6-terra-2026-08-30");
  assert.equal(secondDispatch?.resolvedEffort, "low");
  assert.deepEqual(secondSettled?.session, { id: 1, turn: 2 });
  assert.equal(secondSettled?.label, "builder");
  await runtime.close();
});

test("a failed first Codex turn carries served identity into the next dispatch", async () => {
  const captured: RuntimeAgentRecord[] = [];
  const recorder = {
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record: RuntimeAgentRecord) => {
      captured.push(structuredClone(record));
    }
  } as unknown as RunRecordWriter;
  const transport = new ScriptedTransport([
    turnResult("", {
      resolvedModel: "gpt-5.6-terra-2026-08-30",
      resolvedEffort: "low",
      attemptFailure: { kind: "empty-output", message: "the first turn failed after identifying its worker" }
    }),
    turnResult("recovered")
  ]);
  const runtime = codexRuntime(transport);
  runtime.setRunRecorder(recorder);
  const session = runtime.createWorkerSession({ engine: "codex", maxAttempts: 1 });

  assert.equal(await session.send("first prompt"), null);
  await session.send("follow-up prompt");

  const secondDispatch = captured.find(
    (record) => record.session?.turn === 2 && record.status === "in-progress"
  );
  assert.equal(secondDispatch?.resolvedModel, "gpt-5.6-terra-2026-08-30");
  assert.equal(secondDispatch?.resolvedEffort, "low");
  await runtime.close();
});

test("a Codex follow-up record retains session identity, per-call usage, and honest transcript absence", async () => {
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-session-archive-store-"));
  const writer = await RunRecordWriter.start({
    storeDir: store,
    cwd: process.cwd(),
    runUuid: "session-archive",
    workflowPath: path.join(process.cwd(), "session-workflow.js"),
    workflowSource: "export const meta = { task: 'session archive regression' };\n",
    args: [],
    cliFlags: { jsonArgs: false }
  });
  const transport = new ScriptedTransport([
    turnResult("first", {
      resolvedModel: "gpt-5.6-terra-2026-08-30",
      resolvedEffort: "low",
      tokenUsageEvents: [spendEvent("thread-1", 10)],
      transcripts: [
        {
          filename: "first-turn.jsonl",
          format: "jsonl",
          source: "scripted-codex",
          threadId: "thread-1",
          content: '{"turn":1}\n'
        }
      ]
    }),
    turnResult("second", {
      // Codex reports a cumulative thread total as well as this turn's
      // delta. The archive summary must retain the latter's per-call shape.
      tokenUsageEvents: [spendEvent("thread-1", 20, 30)],
      // The transport is the capture owner. Its observed loss, not this
      // record's follow-up ordinal, must reach the archive reason.
      transcriptCapture: "lost",
      transcripts: [
        {
          filename: "empty-follow-up.jsonl",
          format: "jsonl",
          source: "scripted-codex",
          threadId: "thread-1",
          content: ""
        }
      ]
    })
  ]);
  const runtime = codexRuntime(transport);
  runtime.setRunRecorder(writer);
  const session = runtime.createWorkerSession({ engine: "codex", model: "gpt-5.6-terra", effort: "low" });

  try {
    await session.send("first prompt");
    await session.send("second prompt");
    await writer.finish({ status: "complete", exitCode: 0, result: null });

    const readAgent = async (id: string) =>
      JSON.parse(await readFile(path.join(writer.archiveDir, "agents", id, "agent.json"), "utf8")) as {
        resolved_model: string | null;
        resolved_effort: string | null;
        transcripts: Array<{ path: string }>;
        transcripts_unavailable: string | null;
        transcript_capture: "retained" | "lost" | null;
        usage: { summary?: { totalTokens: number } };
      };
    const first = await readAgent("000001");
    const second = await readAgent("000002");
    const manifest = JSON.parse(await readFile(path.join(writer.archiveDir, "manifest.json"), "utf8")) as {
      cost_rollup: { [engine: string]: { [model: string]: { tokens: { totalTokens: number } } } };
    };

    assert.equal(second.resolved_model, "gpt-5.6-terra-2026-08-30");
    assert.equal(second.resolved_effort, "low");
    assert.equal(first.usage.summary?.totalTokens, 10);
    assert.equal(second.usage.summary?.totalTokens, 20);
    assert.equal(manifest.cost_rollup.codex?.["gpt-5.6-terra-2026-08-30"]?.tokens.totalTokens, 30);
    assert.equal(first.transcripts.length, 1);
    assert.equal(first.transcripts_unavailable, null);
    assert.ok(
      (await readFile(path.join(writer.archiveDir, first.transcripts[0]!.path), "utf8")).length > 0,
      "a manifested transcript must name non-empty archived content"
    );
    assert.deepEqual(second.transcripts, []);
    assert.equal(second.transcript_capture, "lost");
    assert.equal(second.transcripts_unavailable, "session-client-capture-gap");
  } finally {
    await runtime.close();
    await rm(store, { recursive: true, force: true });
  }
});

// ScriptedTransport supplies transcript payloads directly, so this cold-read
// archive layer also passes against the broken app-server buffer. The
// discriminating fail-before is the app-server test above the transport seam.
test("a Codex held session cold-reads each scripted turn under its own agent record", async () => {
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-session-transcript-store-"));
  const writer = await RunRecordWriter.start({
    storeDir: store,
    cwd: process.cwd(),
    runUuid: "session-transcript-capture",
    workflowPath: path.join(process.cwd(), "session-workflow.js"),
    workflowSource: "export const meta = { task: 'session transcript capture' };\n",
    args: [],
    cliFlags: { jsonArgs: false }
  });
  const transport = new ScriptedTransport(
    ["first", "second", "third"].map((turn, index) =>
      turnResult(`${turn} answer`, {
        resolvedEffort: ["low", "high", "medium"][index]!,
        transcripts: [
          {
            filename: `${turn}-turn.jsonl`,
            format: "jsonl",
            source: "scripted-codex",
            threadId: "thread-1",
            content: JSON.stringify({ turn: index + 1 }) + "\n"
          }
        ]
      })
    )
  );
  const runtime = codexRuntime(transport);
  runtime.setRunRecorder(writer);
  const session = runtime.createWorkerSession({ engine: "codex" });

  try {
    await session.send("first prompt");
    await session.send("second prompt");
    await session.send("third prompt");
    await writer.finish({ status: "complete", exitCode: 0, result: null });

    const records = await Promise.all(
      ["000001", "000002", "000003"].map(async (id) => {
        const record = JSON.parse(await readFile(path.join(writer.archiveDir, "agents", id, "agent.json"), "utf8")) as {
          resolved_effort: string | null;
          transcripts: Array<{ path: string }>;
          transcripts_unavailable: string | null;
        };
        assert.equal(record.transcripts_unavailable, null);
        assert.equal(record.transcripts.length, 1);
        const transcript = record.transcripts[0]!;
        assert.match(transcript.path, new RegExp(`^agents/${id}/`));
        return {
          resolvedEffort: record.resolved_effort,
          path: transcript.path,
          content: await readFile(path.join(writer.archiveDir, transcript.path), "utf8")
        };
      })
    );

    assert.equal(new Set(records.map((record) => record.path)).size, 3);
    assert.deepEqual(records.map((record) => record.content), ["{\"turn\":1}\n", "{\"turn\":2}\n", "{\"turn\":3}\n"]);
    assert.deepEqual(records.map((record) => record.resolvedEffort), ["low", "high", "medium"]);
    assert.deepEqual(transport.turns.map((turn) => turn.threadId), ["thread-1", "thread-1", "thread-1"]);
  } finally {
    await runtime.close();
    await rm(store, { recursive: true, force: true });
  }
});

test("an idle session holds no engine-cap slot between turns", async () => {
  // Cap 1: if the idle session occupied the slot, the one-shot call below
  // could never be admitted and this test would hang (and time out).
  const transport = new ScriptedTransport([turnResult("session turn"), turnResult("one-shot answer")]);
  const runtime = codexRuntime(transport, { concurrency: 1 });
  const session = runtime.createWorkerSession({ engine: "codex" });

  await session.send("hold this context");
  assert.equal(await runtime.agent("independent work", { engine: "codex" }), "one-shot answer");
  await runtime.close();
});

test("each send is its own budget admission: a blown ceiling blocks the next turn pre-dispatch", async () => {
  const transport = new ScriptedTransport([
    turnResult("spent", { tokenUsageEvents: [spendEvent("thread-1", 500)] })
  ]);
  const runtime = codexRuntime(transport, { codexBudget: 100 });
  const session = runtime.createWorkerSession({ engine: "codex", label: "budgeted", phase: "build" });
  const captured: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record: RuntimeAgentRecord) => {
      captured.push(structuredClone(record));
    }
  } as unknown as RunRecordWriter);

  await session.send("first turn spends past the ceiling");
  runtime.handleTransportEvent({
    method: "thread/tokenUsage/updated",
    params: spendEvent("thread-1", 500).raw,
    receivedAt: Date.now()
  });

  const recordsBefore = captured.length;
  await assert.rejects(session.send("second turn"), (error: unknown) => {
    assert.ok(error instanceof BudgetExceededError);
    assert.equal(error.message, 'Token budget exhausted for codex: spent 500 of 100 tokens; remaining 0; refused session turn 2 (label "budgeted", phase "build")');
    assert.doesNotMatch(error.message, /agent was not started/);
    return true;
  });
  // A blocked send is a pre-dispatch rejection: no engine reach, no record.
  assert.equal(transport.turns.length, 1);
  assert.equal(captured.length, recordsBefore);
  await runtime.close();
});

test("session budget refusals propagate through combinators before and after opening", async () => {
  for (const opened of [false, true]) {
    for (const [identity, phase] of [[true, "build"], [true, undefined], [false, undefined]] as const) {
      const transport = new ScriptedTransport([turnResult("first answer")]);
      const runtime = codexRuntime(transport, { codexBudget: opened ? 100 : 0 });
      const session = runtime.createWorkerSession({ engine: "codex", identity, label: "held", ...(phase === undefined ? {} : { phase }) });
      try {
        if (opened) {
          await session.send("first turn");
          runtime.budget.record("codex", spendEvent("thread-1", 100));
        }
        const recordBefore = runtime.lastAgentRecord();
        const progressBefore = runtime.progress.snapshot().agents;
        const message = opened
          ? "Token budget exhausted for codex: spent 100 of 100 tokens; remaining 0; refused session turn 2"
          : "Token budget for codex is 0, which admits no dispatch; remaining 0; refused session turn 1";
        for (const combinator of ["parallel", "pipeline"]) {
          const currentPhase = `refused through ${combinator}`;
          runtime.notePhase(currentPhase);
          const send = () => session.send("blocked turn");
          await assert.rejects(
            () => combinator === "parallel"
              ? parallel([send], () => {})
              : pipeline(["go"], [send], () => {}),
            (error: unknown) => {
              assert.ok(error instanceof BudgetExceededError);
              assert.equal(error.message, message + ` (label "held", phase ${JSON.stringify(phase ?? currentPhase)})`);
              assert.deepEqual(agentIdentityOf(error), identity ? { label: "held", phase: phase ?? currentPhase } : null);
              return true;
            }
          );
        }
        // Direct sends still reject, and admission never opens or records a turn.
        await assert.rejects(session.send("blocked directly"), (error: unknown) => {
          assert.ok(error instanceof BudgetExceededError);
          assert.equal(error.message, message + ` (label "held", phase ${JSON.stringify(phase ?? "refused through pipeline")})`);
          return true;
        });
        assert.equal(transport.openedThreads.length, opened ? 1 : 0);
        assert.equal(transport.turns.length, opened ? 1 : 0);
        assert.equal(runtime.lastAgentRecord(), recordBefore);
        assert.deepEqual(runtime.progress.snapshot().agents, progressBefore);
      } finally {
        await runtime.close();
      }
    }
  }
});

test("turns are strictly sequential: a send during an unsettled turn throws", async () => {
  let releaseTurn: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const transport = new ScriptedTransport([turnResult("held answer")]);
  const gatedTransport: RuntimeTransport = {
    cwd: transport.cwd,
    openThread: (options) => transport.openThread(options),
    runTurn: async (threadId, prompt, options) => {
      await gate;
      return transport.runTurn(threadId, prompt, options);
    },
    close: () => transport.close()
  };
  const runtime = codexRuntime(gatedTransport);
  const session = runtime.createWorkerSession({ engine: "codex" });

  const inFlight = session.send("long turn");
  await assert.rejects(session.send("overlapping"), SessionBusyError);
  releaseTurn?.();
  assert.equal(await inFlight, "held answer");
  await runtime.close();
});

test("session creation is validated pre-spawn: schema and unknown keys are rejected with nothing dispatched", async () => {
  const transport = new ScriptedTransport([]);
  const runtime = codexRuntime(transport);

  // schema is per-turn (send()'s), never a creation option.
  assert.throws(
    () => runtime.createWorkerSession({ engine: "codex", schema: { type: "object" } } as never),
    UnrecognisedAgentOptionError
  );
  assert.throws(
    () => runtime.createWorkerSession({ engine: "codex", identity: "yes" } as never),
    InvalidAgentOptionValueError
  );
  // Effort is fixed at creation, and one that is wrong on every engine is
  // refused there, before the held worker spawns.
  for (const effort of ["ultra", " ", 3 as unknown as string]) {
    assert.throws(() => runtime.createWorkerSession({ engine: "codex", effort }), InvalidAgentOptionValueError);
  }
  const session = runtime.createWorkerSession({ engine: "codex" });
  await assert.rejects(session.send("fine", { effort: "high" } as never), UnrecognisedAgentOptionError);
  assert.equal(transport.openedThreads.length, 0);
  await runtime.close();
});

test("an identified held session distinguishes a failed schema turn from a valid null answer", async () => {
  const transport = new ScriptedTransport([turnResult("{}"), turnResult("null")]);
  const runtime = codexRuntime(transport);
  let session: ReturnType<EnsembleRuntime["createWorkerSession"]> | undefined;
  assert.doesNotThrow(() => {
    session = runtime.createWorkerSession({ engine: "codex", identity: true, label: "held", maxAttempts: 1 });
  });
  assert.ok(session);
  runtime.notePhase("Check");
  const first = await session.send("fail", { schema: { type: "null" } }) as {
    label: string | null; phase: string | null; output: unknown; failure: { kind: string; message: string } | null;
  };
  runtime.notePhase("Answer");
  const second = await session.send("answer null", { schema: { type: "null" } });
  assert.equal(first.label, "held");
  assert.equal(first.phase, "Check");
  assert.equal(first.output, null);
  assert.equal(first.failure?.kind, "schema-validation");
  assert.deepEqual(second, {
    label: "held", phase: "Answer", output: null, failure: null, answeredBy: { engine: "codex", model: null, family: null }
  });
  assert.deepEqual(transport.turns.map((turn) => turn.threadId), ["thread-1", "thread-1"]);
  await runtime.close();
});

test("an identified session whose engine cannot open it retains its envelope through both combinators", async () => {
  for (const nonError of [false, true]) {
    const transport = new ScriptedTransport([]);
    const adapter = new CodexEngineAdapter({ transport, concurrency: 1 });
    adapter.createSession = () => { throw nonError ? "setup failed" : new Error("setup failed"); };
    const runtime = new EnsembleRuntime({ engines: new EngineRegistry([adapter]), defaultMaxAttempts: 1 });
    try {
      runtime.notePhase("build");
      for (const identity of [true, false]) {
        for (const combinator of ["parallel", "pipeline"]) {
          const session = runtime.createWorkerSession({ engine: "codex", identity, label: "held" });
          const send = () => session.send("go");
          const result = combinator === "parallel"
            ? await parallel([send], () => {})
            : await pipeline(["go"], [send], () => {});
          assert.deepEqual(result, [identity ? {
            label: "held", phase: "build", output: null, failure: { kind: "Error", message: "setup failed" }, answeredBy: null
          } : null]);
          assert.equal(runtime.lastAgentRecord()?.attempts.length, 0);
        }
      }
      assert.equal(transport.openedThreads.length, 0);
    } finally {
      await runtime.close();
    }
  }
});

test("a fresh handle reports whether staleness marking is enabled", async () => {
  const runtime = codexRuntime(new ScriptedTransport([]));
  const marked = runtime.createWorkerSession({ engine: "codex" });
  const disabled = runtime.createWorkerSession({ engine: "codex", stalenessMark: false });
  assert.equal(marked.stale, false);
  assert.equal(disabled.stale, false);
  assert.equal(marked.stalenessMark, true);
  assert.equal(disabled.stalenessMark, false);
  await runtime.close();
});

test("a disabled staleness mark has no active threshold on its handle", async () => {
  const runtime = codexRuntime(new ScriptedTransport([]));
  const disabled = runtime.createWorkerSession({ engine: "codex", stalenessMark: false });
  assert.equal(disabled.staleAfterMs, null);
  await runtime.close();
});

test("a session on an adapter that holds none fails loud before any worker spawns", async () => {
  const oneShot: EngineAdapter = {
    name: "opencode", concurrency: 1,
    schedule: () => assert.fail("nothing is scheduled"),
    createInvocation: () => assert.fail("no worker is created"),
    close: async () => undefined
  };
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([oneShot]), defaultMaxAttempts: 1 });
  assert.throws(() => runtime.createWorkerSession({ engine: "opencode", model: "any" }), MultiTurnUnsupportedError);
  await runtime.close();
});

test("the staleness mark trips at the threshold, stays off when disabled, and never blocks a send", async () => {
  let clock = 1_000_000;
  const transport = new ScriptedTransport([
    turnResult("marked session turn 1"),
    turnResult("unmarked session turn 1"),
    turnResult("send to a stale session still executes")
  ]);
  const runtime = codexRuntime(transport, { now: () => clock, staleAfterMs: 1_000 });
  const marked = runtime.createWorkerSession({ engine: "codex" });
  const unmarked = runtime.createWorkerSession({ engine: "codex", stalenessMark: false });

  // Before the first turn there is nothing to be stale relative to.
  assert.equal(marked.stale, false);
  assert.equal(marked.idleMs, null);

  await marked.send("turn 1");
  await unmarked.send("turn 1");
  clock += 999;
  assert.equal(marked.stale, false);
  clock += 1;
  assert.equal(marked.stale, true);
  assert.equal(marked.idleMs, 1_000);
  // A marking-disabled session never reads marked, whatever its idle gap.
  assert.equal(unmarked.stale, false);

  // Advisory only: the send executes and the mark resets with the new turn.
  assert.equal(await marked.send("turn 2"), "send to a stale session still executes");
  assert.equal(marked.stale, false);
  await runtime.close();
});

test("Claude staleness uses one hour unless the library option overrides it", async () => {
  // API-billing TTL variables do not change the subscription threshold.
  // Construction is lazy, so no engine process ever starts.
  const declared = await EnsembleRuntime.create({
    workerEnvironment: { claude: { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "5m" } }
  });
  assert.equal(declared.createWorkerSession({ engine: "claude" }).staleAfterMs, 3_600_000);
  await declared.close();

  const undeclared = await EnsembleRuntime.create({});
  assert.equal(undeclared.createWorkerSession({ engine: "claude" }).staleAfterMs, 3_600_000);
  await undeclared.close();

  // The explicit library option controls the advisory threshold.
  const explicit = await EnsembleRuntime.create({
    workerEnvironment: { claude: { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "5m" } },
    claudeSessionStaleAfterMs: 1_000
  });
  assert.equal(explicit.createWorkerSession({ engine: "claude" }).staleAfterMs, 1_000);
  await explicit.close();
});

// ---------------------------------------------------------------------------
// Claude side: the follow-up turn rides the valve into the *same* session.
// The scripted control plane reproduces the live daemon's settle quirk; a
// dispatch consumes one scripted turn, each steer the next. A steered
// message reaches the transcript as the session's own user row, as Claude
// Code records a submission, so the engine's receipt is read from the same
// evidence it is read from live.
// ---------------------------------------------------------------------------

interface ScriptedClaudeTurn {
  text?: string;
  /** Hold the native turn awaiting input until a subsequent steer takes over. */
  blocked?: boolean;
  /** Script this turn as Claude Code's synthetic API refusal, annotated as the live transcript annotates it. */
  apiError?: { status: number; code: string };
  /**
   * How the message that draws this turn fares: the opening prompt for the
   * dispatch's turn, the steered message for every later one. Omitted: it
   * arrives exactly as sent. A function: the session records the text it
   * returns — altered in transit. `"withheld"`: the valve submits it but
   * nothing reaches the transcript until `land()`. `"refused"`: the valve
   * never submits it. The last two are the valve's alone; a dispatch
   * ignores them.
   */
  arrival?: ((sent: string) => string) | "withheld" | "refused";
  /** Why the valve refused, for a turn whose arrival is `"refused"`. */
  refusal?: string;
  /** How many polls the session stays busy on this turn before its reply is written. Default 0. */
  busyPolls?: number;
}

class SessionFakeControlPlane implements ClaudeControlPlane {
  dispatchCount = 0;
  stopCount = 0;
  readonly dispatched: ClaudeDispatchOptions[] = [];
  readonly steered: string[] = [];
  /** For each steer, whether the session was still inside a turn when the valve submitted. */
  readonly steeredMidTurn: boolean[] = [];

  #dir: string;
  #turns: ScriptedClaudeTurn[];
  #tmux: boolean;
  #sessionSeq = 0;
  #path: string | null = null;
  #present = false;
  /** The turn the session is inside: its reply is written once the busy polls run out. */
  #open: { turn: ScriptedClaudeTurn; busyPolls: number } | null = null;
  #withheld: { message: string; turn: ScriptedClaudeTurn } | null = null;

  constructor(dir: string, turns: ScriptedClaudeTurn[], options: { tmux?: boolean } = {}) {
    this.#dir = dir;
    this.#turns = [...turns];
    this.#tmux = options.tmux ?? true;
  }

  async dispatch(options: ClaudeDispatchOptions): Promise<ClaudeSessionHandle> {
    this.dispatchCount += 1;
    this.dispatched.push(options);
    this.#sessionSeq += 1;
    const sessionId = `fake-session-${this.#sessionSeq}`;
    this.#path = path.join(this.#dir, `${sessionId}.jsonl`);
    this.#present = true;
    // The launch submits the opening prompt, and the new session records it
    // as any submission is recorded: the opening has a receipt too.
    await writeFile(this.#path, "");
    const turn = this.#turns.shift() ?? {};
    await this.#receive(typeof turn.arrival === "function" ? turn.arrival(options.prompt) : options.prompt, turn);
    return { id: `fake-${this.#sessionSeq}`, sessionId, name: options.name, cwd: options.cwd };
  }

  async poll(): Promise<ClaudeSessionStatus> {
    if (!this.#present) {
      return { status: "absent", state: "unknown", present: false };
    }
    if (this.#open !== null) {
      if (this.#open.turn.blocked) return { status: "waiting", state: "blocked", present: true, waitingFor: "input needed" };
      this.#open.busyPolls -= 1;
      if (this.#open.busyPolls <= 0) {
        await this.#reply();
      }
      return { status: "busy", state: "working", present: true };
    }
    // The live settle quirk: idle status, state stuck at "working".
    return { status: "idle", state: "working", present: true };
  }

  async transcriptPath(): Promise<string | null> {
    return this.#path;
  }

  async steer(_handle: ClaudeSessionHandle, message: string): Promise<ValveSubmission> {
    this.steered.push(message);
    this.steeredMidTurn.push(this.#open !== null);
    const turn = this.#turns.shift() ?? {};
    if (turn.arrival === "refused") {
      return { submitted: false, reason: turn.refusal ?? "fake valve refused" };
    }
    if (turn.arrival === "withheld") {
      this.#withheld = { message, turn };
      return { submitted: true };
    }
    await this.#receive(turn.arrival === undefined ? message : turn.arrival(message), turn);
    return { submitted: true };
  }

  /** The withheld submission reaches the session now, exactly as sent. */
  async land(): Promise<void> {
    const withheld = this.#withheld;
    this.#withheld = null;
    if (withheld !== null) {
      await this.#receive(withheld.message, withheld.turn);
    }
  }

  /** The session records a submission as its own user row and starts the turn it draws. */
  async #receive(text: string, turn: ScriptedClaudeTurn): Promise<void> {
    if (this.#path === null) {
      return;
    }
    await appendFile(this.#path, `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`);
    this.#open = { turn, busyPolls: turn.busyPolls ?? 0 };
    if (this.#open.busyPolls <= 0 && !turn.blocked) {
      await this.#reply();
    }
  }

  async #reply(): Promise<void> {
    const open = this.#open;
    this.#open = null;
    if (open !== null && this.#path !== null) {
      await appendFile(this.#path, replyLine(open.turn));
    }
  }

  async stop(): Promise<void> {
    this.stopCount += 1;
    this.#present = false;
  }

  async close(): Promise<void> {}

  async tmuxAvailable(): Promise<boolean> {
    return this.#tmux;
  }

}

/** The assistant row a scripted turn ends with, or nothing for a turn scripted without a reply. */
function replyLine(turn: ScriptedClaudeTurn | undefined): string {
  if (turn?.text === undefined) {
    return "";
  }
  if (turn.apiError !== undefined) {
    return `${JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        model: "<synthetic>",
        content: [{ type: "text", text: `API Error: Request rejected (${turn.apiError.status})` }],
        stop_reason: "stop_sequence"
      },
      isApiErrorMessage: true,
      apiErrorStatus: turn.apiError.status,
      error: turn.apiError.code
    })}\n`;
  }
  return `${JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: turn.text }], stop_reason: "end_turn" }
  })}\n`;
}

async function withClaudeRuntime(
  turns: ScriptedClaudeTurn[],
  body: (runtime: EnsembleRuntime, controlPlane: SessionFakeControlPlane) => Promise<void>,
  options: {
    tmux?: boolean;
    now?: () => number;
    staleAfterMs?: number;
    codexStaleAfterMs?: number;
    alongside?: EngineAdapter[];
  } = {}
): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-worker-session-"));
  try {
    const controlPlane = new SessionFakeControlPlane(dir, turns, options);
    const adapter = new ClaudeEngineAdapter({
      concurrency: 4,
      cwd: "/fake/cwd",
      controlPlane,
      config: { pollIntervalMs: 1, receiptTimeoutMs: 200 }
    });
    const runtime = new EnsembleRuntime({
      engines: new EngineRegistry([adapter, ...(options.alongside ?? [])]),
      defaultTurnTimeoutMs: 5_000,
      defaultMaxAttempts: 2,
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.staleAfterMs !== undefined ? { claudeSessionStaleAfterMs: options.staleAfterMs } : {}),
      ...(options.codexStaleAfterMs !== undefined ? { codexSessionStaleAfterMs: options.codexStaleAfterMs } : {})
    });
    await body(runtime, controlPlane);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the Claude archive reader recovers the original submission and every retry on opening and follow-up turns", async (t) => {
  const store = await mkdtemp(path.join(tmpdir(), "claude-read-retries-"));
  t.after(() => rm(store, { recursive: true, force: true }));
  await withClaudeRuntime([{ text: "" }, { text: "first" }, { text: "" }, { text: "" }, { text: "second" }], async (runtime, plane) => {
    const writer = await RunRecordWriter.start({ storeDir: store, cwd: store, runUuid: "retries",
      workflowPath: path.join(store, "workflow.js"), workflowSource: "return true;", args: [], cliFlags: { jsonArgs: false } });
    runtime.setRunRecorder(writer);
    try {
      const session = runtime.createWorkerSession({ engine: "claude", maxAttempts: 3 });
      let start = 0;
      for (const [id, prompt, expected, attempts] of [
        ["000001", "début", "first", 2], ["000002", "suite", "second", 3]
      ] as const) {
        assert.equal(await session.send(prompt), expected);
        const native = await readFile((await plane.transcriptPath())!);
        const record = JSON.parse(await readFile(path.join(writer.archiveDir, "agents", id, "agent.json"), "utf8"));
        assert.equal(record.attempts.length, attempts);
        assert.deepEqual(await readClaudeCallTranscript(writer.archiveDir, record.transcripts), native.subarray(start));
        start = native.length;
      }
    } finally { await runtime.close(); }
  });
});

test("a claude session's follow-up turn steers the created session, never a fresh dispatch", async () => {
  await withClaudeRuntime([{ text: "first reply" }, { text: "second reply" }], async (runtime, controlPlane) => {
    const session = runtime.createWorkerSession({ engine: "claude", model: "claude-opus-5" });

    assert.equal(await session.send("orient yourself"), "first reply");
    assert.equal(await session.send("now fix the tests"), "second reply");

    // One dispatch; the follow-up rode the valve, carrying the new prompt.
    assert.equal(controlPlane.dispatchCount, 1);
    assert.equal(controlPlane.steered.length, 1);
    assert.match(controlPlane.steered[0] ?? "", /now fix the tests/);
    assert.equal(controlPlane.stopCount, 0);

    await session.close();
    assert.equal(controlPlane.stopCount, 1);
    await runtime.close();
  });
});

for (const prompt of [
  "\n\t wanted fixture\r\n \t\n",
  "\uFEFF\u00A0wanted fixture\u2028\u2003",
  "\t wanted fixture",
  "wanted fixture\n",
  "\n<ensemble_task_0>literal</ensemble_task_0> ensemble_task_1\n"
]) {
  for (const schema of [undefined, { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }]) {
    test(`a Claude follow-up preserves edge whitespace in one attempt: ${JSON.stringify(prompt)}, schema ${schema !== undefined}`, async () => {
      await withClaudeRuntime(
        [{ text: "first reply" }, { text: '{"ok":true}', arrival: sent => sent.trim() }],
        async (runtime, controlPlane) => {
          const records = captureRecords(runtime);
          const held = runtime.createWorkerSession({ engine: "claude" });
          await held.send("orient yourself");
          assert.deepEqual(await held.send(prompt, schema === undefined ? {} : { schema }), schema === undefined ? '{"ok":true}' : { ok: true });
          const sent = controlPlane.steered[0]!;
          assert.equal(sent.trim(), sent);
          const boundary = /\n<(ensemble_task_\d+)>/.exec(sent);
          assert.ok(boundary);
          const tag = boundary[1]!;
          assert.equal(prompt.includes(tag), false);
          assert.deepEqual(Buffer.from(sent.slice(boundary.index + boundary[0].length, -`</${tag}>`.length)), Buffer.from(prompt));
          assert.equal(records.at(-1)?.attempts.length, 1);
          assert.equal(records.at(-1)?.attempts[0]?.failure, null);
          assert.equal(controlPlane.steered.length, 1);
          assert.equal(controlPlane.dispatchCount, 1);
          await runtime.close();
        }
      );
    });
  }
}

test("a whitespace follow-up's replacement retains its boundary under native trimming", async () => {
  await withClaudeRuntime(
    [{ text: "first reply" }, { text: "altered reply", arrival: sent => sent.replace("wanted", "warped"), busyPolls: 3 },
      { text: "replacement reply", arrival: sent => sent.trim() }],
    async (runtime, controlPlane) => {
      const records = captureRecords(runtime);
      const held = runtime.createWorkerSession({ engine: "claude" });
      await held.send("orient yourself");
      const prompt = "\n\t wanted fixture \n";
      assert.equal(await held.send(prompt), "replacement reply");
      assert.equal(controlPlane.steered.length, 2);
      assert.match(controlPlane.steered[1]!, REPLACEMENT);
      assert.ok(controlPlane.steered[1]!.endsWith(`\n\n${controlPlane.steered[0]}`));
      assert.ok(controlPlane.steered[1]!.includes(prompt));
      assert.deepEqual(controlPlane.steeredMidTurn, [false, false]);
      assert.deepEqual(records.at(-1)?.attempts.map(attempt => attempt.failure?.kind ?? null), ["claude-delivery-error", null]);
      await runtime.close();
    }
  );
});

test("Claude sessions and one-shot workers dispatch without a cache TTL", async () => {
  await withClaudeRuntime([{ text: "session reply" }, { text: "one-shot reply" }], async (runtime, controlPlane) => {
    const session = runtime.createWorkerSession({ engine: "claude" });
    await session.send("loiter");
    await runtime.agent("one and done", { engine: "claude" });

    assert.equal(controlPlane.dispatched.length, 2);
    for (const dispatch of controlPlane.dispatched) {
      assert.equal(Object.hasOwn(dispatch, "cacheTtl"), false);
    }
    await runtime.close();
  });
});

test("a Claude session marks elapsed idle time without preventing its next send", async () => {
  let clock = 1_000_000;
  await withClaudeRuntime(
    [{ text: "marked first turn" }, { text: "disabled first turn" }, { text: "marked follow-up" }],
    async (runtime, controlPlane) => {
      const marked = runtime.createWorkerSession({ engine: "claude" });
      const disabled = runtime.createWorkerSession({ engine: "claude", stalenessMark: false });

      await marked.send("remember this");
      await disabled.send("do not mark this");
      clock += 999;
      // A genuine prior send is still below the configured cliff.
      assert.equal(marked.stale, false);
      assert.equal(marked.idleMs, 999);
      // Disabling the advisory mark survives the same elapsed gap.
      assert.equal(disabled.stale, false);
      clock += 1;
      assert.equal(marked.stale, true);
      assert.equal(marked.idleMs, 1_000);
      assert.equal(disabled.stale, false);

      // A stale mark reports an advisory state only: the follow-up still
      // reaches the existing Claude session through its valve.
      assert.equal(await marked.send("continue after idle"), "marked follow-up");
      assert.equal(controlPlane.dispatchCount, 2);
      assert.equal(controlPlane.steered.length, 1);
      assert.equal(marked.stale, false);
      await runtime.close();
    },
    { now: () => clock, staleAfterMs: 1_000 }
  );
});

test("without the valve a follow-up fails loud — the session never silently redispatches", async () => {
  await withClaudeRuntime(
    [{ text: "first reply" }],
    async (runtime, controlPlane) => {
      const session = runtime.createWorkerSession({ engine: "claude" });
      assert.equal(await session.send("orient yourself"), "first reply");

      // The failed turn is a value; the record carries the valve failure.
      assert.equal(await session.send("follow up"), null);
      // The discriminating assertion: one dispatch, ever. A degraded
      // redispatch would answer this turn from a different session than
      // the one created, breaking the session's continuity.
      assert.equal(controlPlane.dispatchCount, 1);
      await runtime.close();
    },
    { tmux: false }
  );
});

// ---------------------------------------------------------------------------
// A follow-up is delivered when its receipt verifies, not when the valve
// submits it. These are the held session's rules for a submission whose
// receipt did not verify: what the attempt records, and what the retry may
// send. Each scripts how the steered message fares (`arrival`) and reads the
// valve's own log — what was submitted, and whether the session was inside a
// turn at that moment.
// ---------------------------------------------------------------------------

/** Capture every record write, and let a test act at the start of an attempt. */
function captureRecords(
  runtime: EnsembleRuntime,
  onAttemptStart: (attempt: number) => Promise<void> = async () => undefined
): RuntimeAgentRecord[] {
  const captured: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: async (_id: number, { attempt }: LiveAttemptStart) => onAttemptStart(attempt),
    recordAttemptEnd: ignoreAttemptEnd,
    recordAgent: async (record: RuntimeAgentRecord) => {
      captured.push(structuredClone(record));
    }
  } as unknown as RunRecordWriter);
  return captured;
}

const REPLACEMENT = /^An earlier copy of the message below was submitted to you but did not arrive as sent/;

test("a follow-up the session received altered is never submitted again as it was: its turn ends first, then a replacement goes", async () => {
  // Alter the task content, rather than the native submission boundary.
  const altered = (sent: string): string => sent.replace("wanted", "warped");
  await withClaudeRuntime(
    [
      { text: "first reply" },
      { text: "reply to the altered copy", arrival: altered, busyPolls: 3 },
      { text: "reply to the altered replacement", arrival: altered, busyPolls: 3 },
      { text: "third reply" }
    ],
    async (runtime, controlPlane) => {
      const records = captureRecords(runtime);
      const session = runtime.createWorkerSession({ engine: "claude" });
      assert.equal(await session.send("orient yourself"), "first reply");

      // The session answered both copies, and neither reply is the turn's
      // value: a reply to text nobody sent answers nothing.
      assert.equal(await session.send("wanted fixture"), null);

      // The discriminating assertions. Two submissions, and the second is
      // not the first again: it says it replaces an earlier copy.
      assert.equal(controlPlane.steered.length, 2);
      assert.equal(controlPlane.steered[0], "wanted fixture");
      assert.match(controlPlane.steered[1] ?? "", REPLACEMENT);
      assert.match(controlPlane.steered[1] ?? "", /\n\nwanted fixture$/);
      // And nothing was submitted into a turn still running: the altered
      // turn was followed to its end before the retry sent anything.
      assert.deepEqual(controlPlane.steeredMidTurn, [false, false]);

      // Each attempt is a delivery failure that says so, keeping the text
      // the altered turn produced.
      const settled = records.at(-1);
      assert.deepEqual(settled?.attempts.map((attempt) => attempt.failure?.kind), ["claude-delivery-error", "claude-delivery-error"]);
      assert.deepEqual(settled?.attempts.map((attempt) => attempt.rawOutput), ["reply to the altered copy", "reply to the altered replacement"]);
      assert.match(
        settled?.attempts[0]?.failure?.message ?? "",
        /^the follow-up turn was submitted, but the session received different text: sent 14 UTF-8 bytes, sha256 [0-9a-f]{64}; received 14 UTF-8 bytes, sha256 [0-9a-f]{64}$/
      );

      // The session is at a turn boundary and takes its next turn as usual.
      assert.equal(await session.send("carry on"), "third reply");
      assert.equal(controlPlane.steered[2], "carry on");
      assert.equal(controlPlane.dispatchCount, 1);
      await runtime.close();
    }
  );
});

test("a replacement that arrives as sent answers the turn", async () => {
  await withClaudeRuntime(
    [
      { text: "first reply" },
      { text: "reply to the altered copy", arrival: (sent) => sent.replace("tests", "tsets") },
      { text: "reply to the replacement" }
    ],
    async (runtime, controlPlane) => {
      const session = runtime.createWorkerSession({ engine: "claude" });
      assert.equal(await session.send("orient yourself"), "first reply");

      assert.equal(await session.send("now fix the tests"), "reply to the replacement");
      assert.equal(controlPlane.steered.length, 2);
      assert.match(controlPlane.steered[1] ?? "", REPLACEMENT);
      await runtime.close();
    }
  );
});

test("a submitted follow-up with no receipt is read again before anything is sent, and collected once it has landed", async () => {
  await withClaudeRuntime(
    [{ text: "first reply" }, { text: "late reply", arrival: "withheld" }],
    async (runtime, controlPlane) => {
      // The submission lands between the attempts: after the first gave up
      // on its receipt, before the second does anything.
      const records = captureRecords(runtime, async (attempt) => {
        if (attempt === 2) {
          await controlPlane.land();
        }
      });
      const session = runtime.createWorkerSession({ engine: "claude" });
      assert.equal(await session.send("orient yourself"), "first reply");

      assert.equal(await session.send("now fix the tests"), "late reply");

      // One submission, ever: the retry found the first one delivered and
      // collected its reply instead of sending a second copy.
      assert.deepEqual(controlPlane.steered, ["now fix the tests"]);
      const settled = records.at(-1);
      assert.equal(settled?.attempts.length, 2);
      assert.equal(settled?.attempts[0]?.failure?.kind, "claude-delivery-error");
      assert.match(settled?.attempts[0]?.failure?.message ?? "", /^the follow-up turn was submitted, but no receipt for it appeared in the transcript within 200ms/);
      await runtime.close();
    }
  );
});

test("a submitted follow-up that never lands is replaced, not repeated", async () => {
  await withClaudeRuntime(
    [{ text: "first reply" }, { arrival: "withheld" }, { text: "reply to the replacement" }],
    async (runtime, controlPlane) => {
      const session = runtime.createWorkerSession({ engine: "claude" });
      assert.equal(await session.send("orient yourself"), "first reply");

      assert.equal(await session.send("now fix the tests"), "reply to the replacement");
      assert.equal(controlPlane.steered.length, 2);
      assert.match(controlPlane.steered[1] ?? "", REPLACEMENT);
      await runtime.close();
    }
  );
});

test("a follow-up the valve never submitted is sent again as it was, without the refusals", async () => {
  await withClaudeRuntime(
    [
      { text: "first reply" },
      { arrival: "refused", refusal: "the first refusal" },
      { arrival: "refused", refusal: "the second refusal" },
      { text: "second reply" }
    ],
    async (runtime, controlPlane) => {
      const records = captureRecords(runtime);
      const session = runtime.createWorkerSession({ engine: "claude", maxAttempts: 3 });
      assert.equal(await session.send("orient yourself"), "first reply");

      // Nothing reached the session, so there is no earlier copy to replace.
      assert.equal(await session.send("now fix the tests"), "second reply");
      assert.deepEqual(controlPlane.steered, ["now fix the tests", "now fix the tests", "now fix the tests"]);
      const [first, second] = records.at(-1)!.attempts.map((attempt) => attempt.failure);
      assert.equal(first?.kind, "claude-valve-error");
      assert.match(first.message, /the first refusal/);
      assert.match(second?.message ?? "", /the second refusal/);
      await runtime.close();
    }
  );
});

test("a refused nudge while draining an earlier turn cannot answer a new unsent prompt", async () => {
  await withClaudeRuntime(
    [
      { text: "first reply" },
      { arrival: "withheld", blocked: true },
      { arrival: "withheld", blocked: true },
      { arrival: "withheld", blocked: true },
      { arrival: "refused" },
      { text: "earlier turn completed" },
      { text: "current turn completed" }
    ],
    async (runtime, controlPlane) => {
      const records = captureRecords(runtime);
      const session = runtime.createWorkerSession({ engine: "claude", maxAttempts: 3 });
      try {
        assert.equal(await session.send("orient yourself"), "first reply");
        assert.equal(await session.send("earlier task"), null);
        await controlPlane.land();

        assert.equal(await session.send("current task"), "current turn completed");
        assert.equal(controlPlane.dispatchCount, 1);
        assert.equal(controlPlane.steered.at(-1), "current task",
          "the current prompt must actually reach the held session");
        assert.equal(controlPlane.steered[3], controlPlane.steered[4], "retry only the refused nudge");
        const settled = records.at(-1);
        assert.deepEqual(settled?.attempts.map(attempt => attempt.failure?.kind ?? null), ["claude-valve-error", "claude-delivery-error", null]);
        assert.equal(settled?.attempts[1]?.rawOutput, "earlier turn completed", "keep the drained turn as failed-attempt evidence");
      } finally { await runtime.close(); }
    }
  );
});

test("a held session whose opening prompt arrived altered is never launched again: its turn ends first, then the whole opening goes again through the valve", async () => {
  await withClaudeRuntime(
    [
      { text: "reply to the altered opening", arrival: (sent) => sent.replace("orient", "oriment"), busyPolls: 3 },
      { text: "reply to the replacement" },
      { text: "second reply" }
    ],
    async (runtime, controlPlane) => {
      const records = captureRecords(runtime);
      const session = runtime.createWorkerSession({ engine: "claude" });

      assert.equal(await session.send("orient yourself"), "reply to the replacement");

      // One launch, ever: the session that took the altered opening is the
      // session that answers, so its context is never split across two.
      assert.equal(controlPlane.dispatchCount, 1);
      // The replacement repeats the opening exactly as the launch carried
      // it, and went in only once the altered turn had ended.
      const opening = controlPlane.dispatched[0]?.prompt ?? "";
      assert.equal(opening, "orient yourself");
      assert.equal(controlPlane.steered.length, 1);
      assert.match(controlPlane.steered[0] ?? "", REPLACEMENT);
      assert.ok(controlPlane.steered[0]?.endsWith(`\n\n${opening}`));
      assert.deepEqual(controlPlane.steeredMidTurn, [false]);

      const settled = records.at(-1);
      assert.deepEqual(settled?.attempts.map((attempt) => attempt.failure?.kind ?? null), ["claude-delivery-error", null]);
      assert.match(settled?.attempts[0]?.failure?.message ?? "", /^the opening prompt was submitted, but the session received different text: /);
      assert.equal(settled?.attempts[0]?.rawOutput, "reply to the altered opening");

      // The session is at a turn boundary and takes its next turn as usual.
      assert.equal(await session.send("carry on"), "second reply");
      assert.equal(controlPlane.steered[1], "carry on");
      await runtime.close();
    }
  );
});

test("the run's end closes every held session, and later sends throw", async () => {
  await withClaudeRuntime([{ text: "only reply" }], async (runtime, controlPlane) => {
    const session = runtime.createWorkerSession({ engine: "claude" });
    await session.send("hold this");
    assert.equal(controlPlane.stopCount, 0);

    await runtime.close();
    assert.equal(controlPlane.stopCount, 1);
    await assert.rejects(session.send("too late"), SessionClosedError);
  });
});

test("session records retain fallback precedence and distinguish later turns from absent chains", async () => {
  const defaultsChain: FallbackTarget[] = [{ engine: "codex", model: "defaults-fallback" }];
  const callChain: FallbackTarget[] = [{ engine: "codex", model: "call-fallback" }];
  for (const scenario of [
    { name: "defaults", defaults: { codex: { fallback: defaultsChain } }, call: {}, chain: defaultsChain, source: { kind: "defaults", engine: "codex" } },
    { name: "undefined preserves defaults", defaults: { codex: { fallback: defaultsChain } }, call: {}, undefinedFallback: true, chain: defaultsChain, source: { kind: "defaults", engine: "codex" } },
    { name: "call overrides defaults", defaults: { codex: { fallback: defaultsChain } }, call: { fallback: callChain }, chain: callChain, source: { kind: "call" } },
    { name: "unrelated defaults", defaults: { claude: { fallback: defaultsChain } }, call: {}, chain: null, source: { kind: "none" } },
    { name: "direct call", defaults: {}, call: { fallback: callChain }, chain: callChain, source: { kind: "call" }, direct: true },
    { name: "direct without a chain", defaults: {}, call: {}, chain: null, source: { kind: "none" }, direct: true }
  ]) {
    const transport = new ScriptedTransport([turnResult("first"), turnResult("second")]);
    const runtime = codexRuntime(transport);
    const records = captureRecords(runtime);
    const hooks = createWorkflowHooks({
      runtime, args: [], log: () => {}, workflow: async () => null, defaults: scenario.defaults
    });
    const options = { engine: "codex" as const, ...scenario.call };
    // JavaScript workflows can supply an explicit undefined even though the
    // TypeScript options use exact optional properties.
    if (scenario.undefinedFallback) Object.assign(options, { fallback: undefined });
    const session = scenario.direct ? runtime.createWorkerSession(options) : hooks.session(options);
    try {
      assert.equal(await session.send("first"), "first", scenario.name);
      const first = records.at(-1)!;
      assert.deepEqual(first.fallback, scenario.chain, scenario.name);
      assert.deepEqual(first.fallbackSource, scenario.source, scenario.name);
      assert.equal(await session.send("second"), "second", scenario.name);
      const second = records.at(-1)!;
      assert.equal(second.fallback, null, scenario.name);
      assert.deepEqual(second.fallbackSource, { kind: "later-turn" }, scenario.name);
      assert.deepEqual(first.session, { id: second.session!.id, turn: 1 }, scenario.name);
      assert.equal(second.session!.turn, 2, scenario.name);
      assert.equal(transport.openedThreads.length, 1, scenario.name);
    } finally {
      await runtime.close();
    }
  }
});

test("a session's chain applies to the creating turn alone, and the answering target fixes the session's engine", async () => {
  // Turn one: Codex refuses for availability, the chain advances to Claude,
  // which answers and becomes the session's engine for its life. Turn two:
  // a later availability failure fails that turn — no chain, no fresh
  // dispatch on another engine — because escalation is a fresh dispatch,
  // not a silent mid-session switch.
  const transport = new ScriptedTransport([], () => undefined);
  const refusingTransport: RuntimeTransport = {
    cwd: "/fake/repo",
    openThread: transport.openThread.bind(transport),
    runTurn: async () => {
      throw appServerErrorFromPayload("turn notification", { code: "usageLimitExceeded", message: "refused" });
    },
    close: async () => {}
  };
  // The refused Codex target's held session must be closed on the advance
  // — observed here as the adapter's close-time registry: a leaked session
  // would still be tracked by the adapter after the chain moved on.
  let codexSessionClosed = 0;
  const codex = new CodexEngineAdapter({ transport: refusingTransport, concurrency: 2 });
  const createSession = codex.createSession.bind(codex);
  codex.createSession = (options) => {
    const session = createSession(options);
    const close = session.close.bind(session);
    session.close = async () => {
      codexSessionClosed += 1;
      await close();
    };
    return session;
  };
  const claudeTurns = [
    { text: "claude answers turn one" },
    { text: "", apiError: { status: 429, code: "rate_limit" } }
  ];
  await withClaudeRuntime(
    claudeTurns,
    async (runtime, controlPlane) => {
      const records: RuntimeAgentRecord[] = [];
      runtime.setRunRecorder({
        recordAttemptStart: ignoreAttemptStart,
    recordAttemptEnd: ignoreAttemptEnd,
        recordAgent: async (record) => {
          records.push(structuredClone(record));
        }
      } as RunRecordWriter);
      // Distinct staleness cliffs per engine: the session must read the
      // *answering* engine's cliff after the advance, not the declared one.
      const session = runtime.createWorkerSession({
        engine: "codex",
        model: "gpt-5.6-sol",
        effort: "high",
        fallback: [{ engine: "claude", model: "opus", effort: "low" }],
        maxAttempts: 1
      });
      assert.equal(session.staleAfterMs, 60_000, "before the first turn the cliff is Codex's");

      assert.equal(await session.send("turn one"), "claude answers turn one");
      assert.equal(session.engine, "claude");
      assert.equal(session.staleAfterMs, 7_000, "after the advance the cliff is Claude's");
      // The Claude dispatch carried the *target's* model and effort, not
      // the declared Codex pin: state.options was re-pointed, not merely
      // the engine.
      assert.equal(controlPlane.dispatched[0]?.model, "opus");
      assert.equal(controlPlane.dispatched[0]?.effort, "low");
      assert.equal(codexSessionClosed, 1, "the refused Codex session was closed on the advance");
      const turnOne = records.at(-1)!;
      assert.deepEqual(turnOne.fallbackSource, { kind: "call" });
      assert.deepEqual(turnOne.fallback, [{ engine: "claude", model: "opus", effort: "low" }]);
      // The entry that answered is named by `entry`; `model` is the served
      // model the engine reported, and this scripted Claude turn reports none,
      // so the record makes no claim from the target's requested pin.
      assert.deepEqual(turnOne.answeredBy, { entry: 0, engine: "claude", model: null });
      assert.deepEqual(
        turnOne.attempts.map((attempt) => [attempt.target.engine, attempt.target.model, attempt.classification?.class ?? null]),
        [
          ["codex", "gpt-5.6-sol", "availability"],
          ["claude", "opus", null]
        ]
      );
      assert.equal(controlPlane.dispatchCount, 1);

      // Turn two's refusal is the turn's own failure: still one Claude
      // dispatch ever, and the record names no chain for the turn.
      assert.equal(await session.send("turn two"), null);
      assert.equal(controlPlane.dispatchCount, 1);
      const turnTwo = records.at(-1)!;
      assert.equal(turnTwo.fallback, null);
      assert.deepEqual(turnTwo.fallbackSource, { kind: "later-turn" });
      assert.deepEqual(turnOne.session, { id: turnTwo.session!.id, turn: 1 });
      assert.equal(turnTwo.session!.turn, 2);
      assert.equal(turnTwo.status, "failed");
      assert.deepEqual(turnTwo.attempts[0]?.classification, { class: "availability", rule: "claude.rate-limit" });
      await runtime.close();
    },
    { alongside: [codex], staleAfterMs: 7_000, codexStaleAfterMs: 60_000 }
  );
});


test("held turns publish separate live records and ignore prior-turn callbacks", async () => {
  const transport = new ScriptedTransport([turnResult("first"), turnResult("second")]);
  const starts: Array<[number, number]> = [];
  const writes: Array<[number, number, unknown]> = [];
  const callbacks: TurnStartOptions[] = [];
  const runTurn = transport.runTurn.bind(transport);
  transport.runTurn = async (thread, prompt, options) => {
    callbacks.at(-1)?.onTranscriptEvent?.({ stale: true });
    callbacks.push(options);
    options.onTranscriptEvent?.({ prompt });
    return runTurn(thread, prompt, options);
  };
  const runtime = codexRuntime(transport);
  runtime.setRunRecorder({
    recordAgent: async () => undefined,
    recordAttemptEnd: ignoreAttemptEnd,
    recordAttemptStart: async (id: number, { attempt }: LiveAttemptStart) => { starts.push([id, attempt]); },
    appendLiveTranscript: async (id: number, attempt: number, event: unknown) => { writes.push([id, attempt, event]); }
  } as unknown as RunRecordWriter);
  const session = runtime.createWorkerSession({ engine: "codex" });
  try {
    assert.equal(await session.send("first"), "first");
    assert.equal(await session.send("second"), "second");
    assert.deepEqual(starts, [[1, 1], [2, 1]], "each held turn must publish a distinct agent record");
    assert.deepEqual(writes, [[1, 1, { prompt: "first" }], [2, 1, { prompt: "second" }]]);
  } finally {
    await session.close();
    await runtime.close();
  }
});

test("a later held turn keeps its served identity on every retry start", async () => {
  const transport = new ScriptedTransport([
    turnResult("first", { resolvedModel: "served-model", resolvedEffort: "high" }),
    turnResult(""), turnResult("second")
  ]);
  const starts: Array<{ id: number; start: LiveAttemptStart }> = [];
  const runtime = codexRuntime(transport);
  runtime.setRunRecorder({ recordAgent: async () => undefined, recordAttemptEnd: ignoreAttemptEnd,
    recordAttemptStart: async (id: number, start: LiveAttemptStart) => { starts.push({ id, start }); }
  } as unknown as RunRecordWriter);
  const session = runtime.createWorkerSession({ engine: "codex", maxAttempts: 2 });
  try {
    assert.equal(await session.send("first"), "first");
    assert.equal(await session.send("second"), "second");
    assert.deepEqual(starts.map(({ id, start }) => [id, start.attempt, start.identity]), [
      [1, 1, { resolvedModel: null, resolvedEffort: null }],
      [2, 1, { resolvedModel: "served-model", resolvedEffort: "high" }],
      [2, 2, { resolvedModel: "served-model", resolvedEffort: "high" }]
    ]);
  } finally { await session.close(); await runtime.close(); }
});

for (const structured of [false, true]) {
  test(`a first held turn keeps its served identity on ${structured ? "schema" : "text"} retries`, async () => {
    const transport = new ScriptedTransport([
      turnResult(structured ? "invalid JSON" : "", { resolvedModel: "served-model", resolvedEffort: "high" }),
      turnResult(structured ? '{"answer":true}' : "answer")
    ]);
    const starts: LiveAttemptStart[] = [];
    const runtime = codexRuntime(transport);
    runtime.setRunRecorder({ recordAgent: async () => undefined, recordAttemptEnd: ignoreAttemptEnd,
      recordAttemptStart: async (_id: number, start: LiveAttemptStart) => { starts.push(start); }
    } as unknown as RunRecordWriter);
    const session = runtime.createWorkerSession({ engine: "codex", maxAttempts: 2 });
    try {
      const result = await session.send("answer", structured ? { schema: { type: "object", required: ["answer"] } } : {});
      assert.deepEqual(result, structured ? { answer: true } : "answer");
      assert.equal(transport.openedThreads.length, 1, "the retry reuses the held worker");
      assert.deepEqual(starts.map((start) => start.identity), [
        { resolvedModel: null, resolvedEffort: null },
        { resolvedModel: "served-model", resolvedEffort: "high" }
      ]);
    } finally { await session.close(); await runtime.close(); }
  });
}

test("a held turn's fallback target clears the identity its earlier retry retained", async () => {
  const transport = new ScriptedTransport([
    turnResult("", { resolvedModel: "first-served", resolvedEffort: "high" }),
    turnResult("fallback answer")
  ]);
  const runTurn = transport.runTurn.bind(transport);
  let calls = 0;
  transport.runTurn = async (threadId, prompt, options) => {
    if (++calls === 2) {
      throw appServerErrorFromPayload("turn notification", { code: "usageLimitExceeded", message: "refused" });
    }
    return runTurn(threadId, prompt, options);
  };
  const starts: LiveAttemptStart[] = [];
  const runtime = codexRuntime(transport);
  runtime.setRunRecorder({ recordAgent: async () => undefined, recordAttemptEnd: ignoreAttemptEnd,
    recordAttemptStart: async (_id: number, start: LiveAttemptStart) => { starts.push(start); }
  } as unknown as RunRecordWriter);
  const session = runtime.createWorkerSession({ engine: "codex", model: "first-requested", maxAttempts: 2,
    fallback: [{ engine: "codex", model: "fallback-requested" }] });
  try {
    assert.equal(await session.send("answer"), "fallback answer");
    assert.equal(transport.openedThreads.length, 2, "the fallback creates a fresh worker");
    assert.deepEqual(starts.map((start) => [start.target.model, start.identity]), [
      ["first-requested", { resolvedModel: null, resolvedEffort: null }],
      ["first-requested", { resolvedModel: "first-served", resolvedEffort: "high" }],
      ["fallback-requested", { resolvedModel: null, resolvedEffort: null }]
    ]);
  } finally { await session.close(); await runtime.close(); }
});

for (const failed of [false, true]) {
  test(`held session finalises every turn's worktree record (${failed ? "unknown" : "committed"})`, async () => {
    const transport = new ScriptedTransport([turnResult("one"), turnResult("two")]);
    const published = new Map<number, RuntimeAgentRecord>();
    const tree = { path: process.cwd(), branch: "created", baseCommit: "base" };
    const runtime = new EnsembleRuntime({
      defaultMaxAttempts: 3,
      engines: new EngineRegistry([new CodexEngineAdapter({ transport, concurrency: 1 })]),
      worktreeManager: {
        create: async () => tree,
        finish: async () => {
          if (failed) throw new Error("cannot inspect");
          return { ...tree, branch: "worker-result", tipCommit: "tip", state: "committed", changed: true, removed: false };
        }
      }
    });
    runtime.setRunRecorder({
      recordAgent: async (record: RuntimeAgentRecord) => { published.set(record.id, structuredClone(record)); },
      recordAttemptStart: ignoreAttemptStart,
      recordAttemptEnd: ignoreAttemptEnd
    } as unknown as RunRecordWriter);
    const session = runtime.createWorkerSession({ engine: "codex", isolation: "worktree" });
    try {
      await session.send("one");
      await session.send("two");
      await session.close();
      assert.equal(runtime.worktrees.length, 1);
      assert.equal(published.size, 2);
      for (const record of published.values()) {
        assert.equal(record.worktree?.state, failed ? "unknown" : "committed");
        assert.equal(record.worktree?.tipCommit, failed ? null : "tip");
        assert.equal(record.worktree?.baseCommit, "base");
        assert.equal(record.worktree?.branch, failed ? "created" : "worker-result");
      }
    } finally { await runtime.close(); }
  });
}
