import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { runEnsembleCli } from "../../src/cli.js";
import { EngineRegistry, OpenCodeEngineAdapter, type EngineAdapter } from "../../src/engines.js";
import { SubstrateRefusedError } from "../../src/errors.js";
import type { OpenCodeCompactOptions, OpenCodeCompactResult, OpenCodeRunner, OpenCodeRunOptions, OpenCodeRunResult } from "../../src/opencode-engine.js";
import { createOpenCodeModelRegistry } from "../../src/opencode-model-registry.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import {
  inSessionCorrection, laterTurnPrompt, openingPrompt, WORKER_STANDING_INSTRUCTIONS
} from "../../src/worker-instructions.js";
import { testOpenCodeModelRegistry, testOpenCodeModels } from "../fixtures/opencode/models.js";
import { transcriptText } from "../transcript-text.js";

import type { RunRecordWriter, RuntimeAgentRecord, SessionEventRecord } from "../../src/run-record.js";
import type { JsonObject, RuntimeEvent, RuntimeOptions, WorkerSessionOptions } from "../../src/types.js";

const MODEL = testOpenCodeModels[0]!;

interface Tokens { input: number; output: number; read?: number; write?: number }
const counted = ({ input, output, read = 0, write = 0 }: Tokens) => ({ input, output, reasoning: 0, cache: { read, write } });

/** One run of the scripted worker: what it writes, spends and leaves in its session. */
interface Turn {
  text?: string;
  tokens?: Tokens;
  cost?: number;
  /** A tool the worker calls first, in a step of its own that spends nothing. */
  tool?: string;
  /** The run ended before its session held the prompt. */
  unprompted?: boolean;
  /** The run ended before opencode named a session. */
  unnamed?: boolean;
  /** The run stands until it is cancelled. */
  untilCancelled?: boolean;
  /** opencode compacts the session by itself once the worker has given this text, and `text` follows the summary. */
  compactedAfter?: { text: string; finish: "stop" | "tool-calls"; tokens: Tokens };
  run?: Partial<OpenCodeRunResult>;
}

/**
 * opencode, as far as Ensemble meets it: a store of sessions, whose exports
 * hold every turn and whose counts only grow. Release 2 opens a session under
 * an id it does not find.
 */
class ScriptedOpenCode implements OpenCodeRunner {
  readonly runs: OpenCodeRunOptions[] = [];
  readonly asked: string[] = [];
  readonly sessions = new Map<string, { messages: JsonObject[]; tokens: Tokens; cost: number }>();
  subagents: JsonObject[] = [];
  /** Answers an export in the store's place, by how many came before it. */
  onExport: ((nth: number) => Awaited<ReturnType<OpenCodeRunner["exportSession"]>> | undefined) | undefined;
  undeletable = false;
  atWork: (() => void) | undefined;
  readonly compactions: OpenCodeCompactOptions[] = [];
  /** What each compaction asked for comes to, in turn. */
  readonly outcomes: Array<Partial<OpenCodeCompactResult> & { made?: boolean; error?: string }> = [];
  #exports = 0;
  #ids = 0;

  constructor(readonly release: 1 | 2, readonly turns: Turn[]) {}

  #message(role: "user" | "assistant", text: string, fields: JsonObject = {}, tool?: string): JsonObject {
    const id = `msg_${++this.#ids}`;
    const parts = [...(tool === undefined ? [] : [{ type: "tool", ...(this.release === 1 ? { tool } : { name: tool }) }]), { type: "text", text }];
    if (this.release === 1) return { info: { id, role, ...fields }, parts };
    return role === "user" ? { id, type: role, text } : { id, type: role, content: parts, ...fields };
  }

  /** What a compaction leaves in the session: the request, and the summary, which release 2 keeps as one message of its own. */
  #compaction(reason: "manual" | "auto", tokens: Tokens, error?: string): JsonObject[] {
    const failure = error === undefined ? {} : { error: { name: "APIError", data: { message: error } } };
    if (this.release === 1) {
      const request = this.#message("user", "");
      return [{ ...request, parts: [{ type: "compaction", auto: reason === "auto" }] },
        this.#message("assistant", "## Goal", { summary: true, tokens: counted(tokens), ...(error === undefined ? { finish: "stop" } : failure) })];
    }
    return [{ id: `msg_${++this.#ids}`, type: "compaction", reason, status: error === undefined ? "completed" : "failed", summary: "## Goal",
      tokens: counted(tokens), ...(error === undefined ? {} : { error: { type: "unknown", message: error } }) }];
  }

  #spend(session: { tokens: Tokens }, tokens: Tokens): void {
    for (const key of ["input", "output", "read", "write"] as const) session.tokens[key] = (session.tokens[key] ?? 0) + (tokens[key] ?? 0);
  }

  /** The session total always includes the summary, even when its message has no figures. */
  summarySpend(measured: boolean): void {
    const session = this.sessions.get("ses_1")!;
    session.cost += 0.75;
    const message = session.messages.at(-1)!;
    const fields = this.release === 1 ? message.info as JsonObject : message;
    if (measured) fields.cost = 0.75;
    else delete fields.tokens;
  }

  async compactSession(options: OpenCodeCompactOptions): Promise<OpenCodeCompactResult> {
    this.compactions.push(options);
    const { made = true, error, ...outcome } = this.outcomes.shift() ?? {};
    const session = this.sessions.get(options.sessionId) ?? assert.fail("there is no such session to compact");
    if (made || error !== undefined) {
      const tokens = { input: 900, output: 100 };
      session.messages.push(...this.#compaction("manual", tokens, error));
      this.#spend(session, tokens);
    }
    return { failure: null, durationMs: 1, deadlineExpired: false, ...outcome };
  }

  async run(options: OpenCodeRunOptions): Promise<OpenCodeRunResult> {
    this.runs.push(options);
    this.asked.push(`run ${options.sessionId ?? "new"}`);
    const turn = this.turns.shift() ?? assert.fail("the worker was run once more than scripted");
    const ended = { exitCode: 0, signal: null, stderr: "", durationMs: 1, ...turn.run };
    if (turn.unnamed) return { ...ended, stdout: "" };
    const sessionID = options.sessionId ?? `ses_${this.sessions.size + 1}`;
    const session = this.sessions.get(sessionID) ?? { messages: [], tokens: { input: 0, output: 0, read: 0, write: 0 }, cost: 0 };
    this.sessions.set(sessionID, session);
    const line = (type: string, part: JsonObject) => `${JSON.stringify({ type, sessionID, part: { type: type.replace("_", "-"), ...part } })}\n`;
    if (turn.unprompted) return { ...ended, stdout: `${JSON.stringify({ type: "error", sessionID, error: { type: "unknown", message: "no" } })}\n` };
    const { text = "", tokens = { input: 10, output: 5 }, cost = 0.5, tool } = turn;
    session.messages.push(this.#message("user", options.prompt));
    const stdout = (tool === undefined ? "" : line("tool_use", { type: "tool", tool })) + (text === "" ? "" : line("text", { text }));
    if (turn.untilCancelled || ended.exitCode !== 0) {
      session.messages.push(this.#message("assistant", text));
      options.onData?.(stdout);
      this.atWork?.();
      if (turn.untilCancelled) await new Promise<void>((resolve) => options.signal!.addEventListener("abort", () => resolve(), { once: true }));
      return { ...ended, stdout };
    }
    let earlier = "";
    if (turn.compactedAfter !== undefined) {
      const { text: before, finish, tokens: held } = turn.compactedAfter;
      const summary = { input: 800, output: 100 };
      session.messages.push(this.#message("assistant", before, { finish, tokens: counted(held) }), ...this.#compaction("auto", summary));
      this.#spend(session, held);
      this.#spend(session, summary);
      earlier = line("text", { text: before }) + line("step_finish", { reason: finish, tokens: counted(held), cost: 0 });
    }
    session.messages.push(this.#message("assistant", text, { finish: "stop", tokens: counted(tokens) }, tool));
    this.#spend(session, tokens);
    session.cost += cost;
    const whole = earlier + stdout + line("step_finish", { reason: "stop", tokens: counted(tokens), cost });
    options.onData?.(whole);
    return { ...ended, stdout: whole };
  }

  async exportSession(id: string) {
    this.asked.push(`export ${id}`);
    const answer = this.onExport?.(this.#exports);
    this.#exports += 1;
    if (answer !== undefined) return answer;
    const session = this.sessions.get(id);
    if (session === undefined) return missing(id);
    return { status: "ok" as const, stdout: JSON.stringify({ info: { id, tokens: counted(session.tokens), cost: session.cost }, messages: session.messages }) };
  }

  async subagentSessions(id: string) {
    this.asked.push(`subagents ${id}`);
    return { sessions: structuredClone(this.subagents) };
  }

  async deleteSession(id: string) {
    this.asked.push(`delete ${id}`);
    if (this.undeletable) return "the store is locked";
    this.sessions.delete(id);
    return null;
  }
}

const failed = (stderr: string, exitCode: number | null = 1) => ({ status: "command-failed" as const, exitCode, signal: null, stderr });
const missing = (id: string) => failed(`Error: Session not found: ${id}\n`);

async function held(
  opencode: ScriptedOpenCode,
  body: (worker: {
    session: ReturnType<EnsembleRuntime["createWorkerSession"]>; records: RuntimeAgentRecord[]; events: RuntimeEvent[]; runtime: EnsembleRuntime;
    sessionEvents: SessionEventRecord[];
  }) => Promise<void>,
  { session: declared = {}, runtime: options = {}, engines = [] }: {
    session?: Partial<WorkerSessionOptions>; runtime?: Partial<RuntimeOptions> & { now?: () => number }; engines?: EngineAdapter[];
  } = {}
): Promise<void> {
  const registry = createOpenCodeModelRegistry(testOpenCodeModels.map((model) => ({ ...model, variants: ["thorough"] })));
  const runtime: EnsembleRuntime = new EnsembleRuntime({
    cwd: "/work", defaultMaxAttempts: 2,
    engines: new EngineRegistry([...engines, new OpenCodeEngineAdapter({
      runner: opencode, modelRegistry: registry, onEvent: (event) => runtime.handleEngineEvent("opencode", event)
    })]),
    ...options
  });
  const records: RuntimeAgentRecord[] = [];
  const sessionEvents: SessionEventRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: async () => undefined, recordAttemptEnd: async () => undefined,
    recordSessionEvent: async (event: SessionEventRecord) => { sessionEvents.push(event); },
    recordAgent: async (record: RuntimeAgentRecord) => { records[record.id] = structuredClone(record); }
  } as unknown as RunRecordWriter);
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => events.push(event));
  try {
    const session = runtime.createWorkerSession({ engine: "opencode", model: MODEL.key, ...declared } as WorkerSessionOptions);
    await body({ session, records, events, runtime, sessionEvents });
  } finally {
    await runtime.close();
  }
}

const settled = (records: RuntimeAgentRecord[]) => records.filter((record) => record !== undefined);
const spent = (record: RuntimeAgentRecord | undefined) => (record?.attempts ?? []).flatMap(({ tokenUsageEvents }) =>
  tokenUsageEvents.map(({ threadId, last, raw }) => [threadId, last.totalTokens, raw.cost]));

for (const release of [1, 2] as const) {
  test(`a held worker's turns continue one opencode ${release} session, each with its own answer, spend and transcript`, async () => {
    const opencode = new ScriptedOpenCode(release, [
      { text: "first", tokens: { input: 100, output: 5, write: 40 } },
      { text: "{\"n\": 2}", tokens: { input: 10, output: 6, read: 140 }, cost: 0.25 },
      { text: "third", tokens: { input: 12, output: 7, read: 160 } }
    ]);
    const schema = { type: "object", required: ["n"] };
    await held(opencode, async ({ session, records, runtime }) => {
      assert.equal(await session.send("one"), "first");
      assert.equal(session.contextTokens, 145, "the last step's own tokens, those written to the cache among them");
      assert.deepEqual(await session.send("two", { schema }), { n: 2 });
      assert.equal(session.contextTokens, 156);
      assert.equal(await session.send("three"), "third");
      assert.deepEqual(opencode.runs.map(({ sessionId }) => sessionId), [undefined, "ses_1", "ses_1"]);
      assert.deepEqual(opencode.runs.map(({ prompt }) => prompt), [
        openingPrompt({ task: "one" }), laterTurnPrompt({ task: "two", schema }), "three"
      ]);
      for (const run of opencode.runs) {
        assert.deepEqual([run.cwd, run.providerModel, run.variant, run.strip, run.lean, run.timeoutMs],
          ["/work", MODEL.providerModel, "thorough", ["skills"], true, 60_000], "every turn is started as the first was");
      }
      const turns = settled(records);
      assert.deepEqual(turns.map(({ session }) => session?.turn), [1, 2, 3]);
      assert.deepEqual(turns.map(spent), [[["ses_1", 145, 0.5]], [["ses_1", 156, 0.25]], [["ses_1", 179, 0.5]]]);
      assert.equal(runtime.budget.spent("opencode"), 145 + 156 + 179);
      for (const [index, turn] of turns.entries()) {
        const [transcript] = turn.attempts[0]!.transcripts;
        assert.equal(transcript?.sessionId, "ses_1");
        const exported = JSON.parse(transcriptText(transcript).trim().split("\n").at(-1)!) as { type: string; data: { messages: unknown[] } };
        assert.equal(exported.type, "session/export");
        assert.equal(exported.data.messages.length, 2, "the turn's own prompt and answer");
        assert.match(JSON.stringify(exported.data.messages), [/first/, /\\"n\\": 2/, /third/][index]!);
      }
      await session.close();
      assert.ok(opencode.sessions.has("ses_1"), "a session with nothing left open stays in the operator's store");
    }, { session: { effort: "thorough", strip: ["skills"], lean: true, timeoutMs: 60_000 } });
  });

  test(`a held worker whose opencode ${release} turn is cut off is corrected in the same session`, async () => {
    const timedOut = { run: { deadlineExpired: true, exitCode: 143 } };
    const opencode = new ScriptedOpenCode(release, [
      { ...timedOut, text: "half of one" }, { text: "one done" }, { ...timedOut, text: "half of two" }, { text: "two done" }
    ]);
    await held(opencode, async ({ session, records }) => {
      assert.equal(await session.send("one"), "one done");
      assert.equal(await session.send("two"), "two done");
      const correction = inSessionCorrection({ kind: "TurnTimeoutError", message: "", turnLimitMs: 60_000 });
      assert.deepEqual(opencode.runs.map(({ prompt }) => prompt), [openingPrompt({ task: "one" }), correction, "two", correction]);
      assert.deepEqual(opencode.runs.map(({ sessionId }) => sessionId), [undefined, "ses_1", "ses_1", "ses_1"]);
      assert.deepEqual(settled(records).map(({ attempts }) => attempts.map(({ failure }) => failure?.kind ?? null)),
        [["TurnTimeoutError", null], ["TurnTimeoutError", null]]);
    }, { session: { timeoutMs: 60_000 } });
  });

  test(`a held worker whose opencode ${release} session is gone is lost, and no turn is sent to a new one`, async () => {
    const opencode = new ScriptedOpenCode(release, [{ text: "first" }]);
    await held(opencode, async ({ session, records, events }) => {
      assert.equal(await session.send("one"), "first");
      opencode.sessions.clear();
      assert.equal(await session.send("two"), null);
      assert.equal(session.lost, true);
      assert.equal(await session.send("three"), null);
      assert.equal(opencode.runs.length, 1);
      const [, second, third] = settled(records);
      for (const turn of [second, third]) {
        assert.deepEqual(turn?.attempts.map(({ failure }) => failure?.kind), ["session-lost"]);
        assert.match(turn?.attempts[0]?.failure?.message ?? "", /no longer has the worker's session ses_1/);
      }
      assert.deepEqual(events.filter(({ method }) => method === "session/lost").map(({ params }) => [params.nativeSession, params.turnInFlight]), [["ses_1", 2]]);
    });
  });

  test(`a held worker's opencode ${release} session compacts when asked, under the worker's own configuration, and its spend is counted`, async () => {
    const opencode = new ScriptedOpenCode(release, [
      { text: "first", tokens: { input: 60_000, output: 5 } }, { text: "second", tokens: { input: 7_000, output: 5 } }
    ]);
    opencode.outcomes.push({}, { made: false, failure: "Nothing to compact yet" }, { made: false, error: "the provider is overloaded" });
    const compaction = { atTokens: 50_000, prompt: "Keep the plan." };
    await held(opencode, async ({ session, records, runtime, sessionEvents }) => {
      assert.equal(await session.compact(), false);
      assert.equal(opencode.asked.length, 0);
      assert.equal(await session.send("one"), "first");
      const spentBefore = runtime.budget.spent("opencode");
      assert.equal(await session.compact("the plan"), true);
      const [{ sessionId, cwd, providerModel, focus, strip, lean, timeoutMs, compaction: settings }] = opencode.compactions as [OpenCodeCompactOptions];
      assert.deepEqual({ sessionId, cwd, providerModel, focus, strip, lean, timeoutMs, settings },
        { sessionId: "ses_1", cwd: "/work", providerModel: MODEL.providerModel, focus: "the plan", strip: ["skills"], lean: true, timeoutMs: 60_000, settings: compaction });
      assert.equal(session.contextTokens, null);
      assert.equal(runtime.budget.spent("opencode") - spentBefore, 1_000);
      assert.equal(await session.send("two"), "second", "the summary is no turn's answer");
      assert.equal(session.contextTokens, 7_005);
      assert.equal(await session.compact(), false);
      assert.equal(await session.compact(), false);
      assert.equal(session.contextTokens, 7_005);
      assert.deepEqual(opencode.runs.map((run) => run.compaction), [compaction, compaction]);
      assert.deepEqual(sessionEvents.map((event) => event.event === "compacted" && [event.trigger, event.tokensBefore, event.tokensAfter]), [["requested", 60_005, null]]);
      const [, , , unmade, failed] = settled(records).map(({ attempts }) => attempts.at(-1)?.failure?.message ?? null);
      assert.match(unmade!, /did not compact the session: Nothing to compact yet/);
      assert.match(failed!, /did not compact the session: the provider is overloaded/);
      opencode.sessions.clear();
      assert.equal(await session.compact(), false);
      assert.equal(session.lost, true);
    }, { session: { strip: ["skills"], lean: true, timeoutMs: 60_000, compaction } });
  });

  test(`opencode ${release} records only the new summary on the first readable export after a gap`, async () => {
    for (const brokenOpening of [false, true]) {
      const opencode = new ScriptedOpenCode(release, [
        { text: "first" }, { text: "second" }, { text: "third", tokens: { input: 1_500, output: 100 } }, { text: "fourth" }
      ]);
      opencode.onExport = nth => {
        if (nth === 2) opencode.summarySpend(false); // A readable pair still measures the first summary from the session.
        if (nth === 6) {
          opencode.summarySpend(true);
          return failed("busy");
        }
        if (brokenOpening && nth === 7) return { status: "ok", stdout: "{}" };
        return undefined;
      };
      await held(opencode, async ({ session, runtime, records, sessionEvents }) => {
        await session.send("one");
        assert.equal(await session.compact(), true);
        await session.send("two");
        assert.equal(session.contextTokens, 15);
        assert.equal(await session.compact(), false);
        assert.equal(session.contextTokens, null);
        assert.equal(await session.send("three"), "third");
        assert.equal(session.contextTokens, 1_600);
        assert.equal(await session.send("four"), "fourth");
        assert.deepEqual(sessionEvents.map(event => event.turnInFlight), [2, 5]);
        assert.deepEqual(spent(records[5]), [["ses_1", 1_000, 0.75], ["ses_1", 1_600, 0.5]]);
        assert.equal(runtime.budget.spent("opencode"), 15 + 1_000 + 15 + 1_000 + 1_600 + 15);
      });
    }
  });

  test(`opencode ${release} reports unknown compaction on stderr and leaves missing summary spend unmeasured`, async t => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-unread-summary-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const script = path.join(directory, "workflow.js");
    await writeFile(script, `export const meta = { name: "summary" };
const worker = session({ engine: "opencode", model: "${MODEL.key}" });
await worker.send("one");
const compacted = [await worker.compact(), await worker.compact()];
return { compacted, left: worker.contextTokens, answer: await worker.send("two") };
`);
    const runner = new ScriptedOpenCode(release, [{ text: "first" }, { text: "second" }]);
    runner.onExport = nth => {
      if (nth !== 2 && nth !== 4) return undefined;
      runner.summarySpend(nth === 2);
      return { status: "ok", stdout: "{" };
    };
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let notices = "";
    stderr.setEncoding("utf8").on("data", chunk => { notices += chunk; });
    const code = await runEnsembleCli([script], {
      cwd: directory, stdout, stderr, runRecordDir: path.join(directory, "store"), statusDir: null,
      createRuntime: async () => new EnsembleRuntime({ cwd: directory, defaultMaxAttempts: 1, engines: new EngineRegistry([
        new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry })
      ]) })
    });
    assert.equal(code, 0, notices);
    assert.match(notices, /compaction outcome is unknown/);
    assert.deepEqual(JSON.parse(String(stdout.read())), { compacted: [false, false], left: null, answer: "second" });
    const { archive_path } = JSON.parse(/^\[run-record-archive\] (.*)$/m.exec(notices)![1]!) as { archive_path: string };
    const manifest = JSON.parse(await readFile(path.join(archive_path, "manifest.json"), "utf8"));
    assert.equal(manifest.session_events.length, 2);
    const spend = manifest.cost_rollup.opencode[MODEL.providerModel];
    assert.equal(spend.tokens.totalTokens, 1_030);
    assert.equal(spend.complete, false);
    assert.deepEqual(spend.unobserved, [
      { agent: 2, attempt: 1, reason: "engine-reported-no-usage", measured: "none" },
      { agent: 3, attempt: 1, reason: "usage-unreadable", measured: "partial" },
      { agent: 4, attempt: 1, reason: "usage-unreadable", measured: "partial" }
    ]);
  });

  test(`a late opencode ${release} summary cannot confirm a declined request`, async () => {
    for (const staleOpening of [false, true]) {
      const opencode = new ScriptedOpenCode(release, [{ text: "first" }]);
      let stale = "";
      opencode.onExport = nth => {
        if (nth === 1) {
          const store = opencode.sessions.get("ses_1")!;
          stale = JSON.stringify({ info: { tokens: counted(store.tokens) }, messages: store.messages });
        }
        if (nth === 2) return failed("database busy");
        if (staleOpening && nth === 3) return { status: "ok", stdout: stale };
        return undefined;
      };
      opencode.outcomes.push({ failure: "wait failed", turnLeftOpen: true }, { made: false, failure: "nothing left" });
      await held(opencode, async ({ session, sessionEvents, records }) => {
        await session.send("one");
        assert.equal(await session.compact(), false);
        assert.equal(await session.compact(), false);
        assert.match(records[3]!.attempts[0]!.failure!.message, /nothing left/);
        assert.equal(sessionEvents.length, 1);
      });
    }
  });

  test(`a compaction opencode ${release} makes by itself is recorded against its turn, whose answer it leaves as the worker gave it`, async () => {
    const opencode = new ScriptedOpenCode(release, [
      { compactedAfter: { text: "Looking.", finish: "tool-calls", tokens: { input: 80_000, output: 5 } }, text: "found it", tokens: { input: 9_000, output: 5 } },
      ...(release === 1 ? [{ compactedAfter: { text: "The answer.", finish: "stop" as const, tokens: { input: 70_000, output: 5 } }, text: "Nothing is left to do." }] : [])
    ]);
    await held(opencode, async ({ session, sessionEvents }) => {
      assert.equal(await session.send("one"), "found it");
      assert.equal(session.contextTokens, 9_005);
      // Release 1 asks a worker that had finished whether anything is left.
      if (release === 1) assert.equal(await session.send("two"), "The answer.");
      assert.deepEqual(sessionEvents.map((event) => event.event === "compacted" && [event.trigger, event.tokensBefore]),
        [["automatic", 80_005], ["automatic", 70_005]].slice(0, release === 1 ? 2 : 1));
    });
  });
}

for (const release of [1, 2] as const) {
  for (const stop of [{ deadlineExpired: true }, { whitespaceLimitReached: true }, { brokenRetryPromise: "went silent" }] as const) {
    test(`opencode ${release} keeps an unavailable threshold off after ${Object.keys(stop)[0]}`, async () => {
      const reason = "the model limits could not be read";
      const opencode = new ScriptedOpenCode(release, [
        { text: "partial", run: { exitCode: 143, ...stop, compactionUnapplied: { atTokens: reason } } },
        { text: "second" }
      ]);
      await held(opencode, async ({ session, records, events }) => {
        assert.equal(await session.send("one"), null);
        assert.equal(await session.send("two"), "second");
        assert.deepEqual(opencode.runs.map(run => run.compaction?.atTokens), [50_000, undefined]);
        assert.deepEqual(settled(records).map(record => record.unhonouredOptions?.find(({ option }) => option === "compaction.atTokens")?.reason), [reason, reason]);
        assert.equal(events.filter(event => event.method === "dispatch/optionUnhonoured").length, 1);
      }, { runtime: { defaultMaxAttempts: 1 }, session: { timeoutMs: 350, compaction: { atTokens: 50_000 } } });
    });
  }
}

test("a compaction setting opencode did not apply is reported once, and the session goes on", async () => {
  const opencode = new ScriptedOpenCode(2, [
    { text: "first", run: { compactionUnapplied: { atTokens: "the limits could not be read" } } }, { text: "second" }
  ]);
  opencode.outcomes.push({ compactionInstructed: false }, { compactionInstructed: false });
  await held(opencode, async ({ session, records, events }) => {
    assert.equal(await session.send("one"), "first");
    assert.equal(await session.compact(), true);
    assert.equal(await session.compact(), true);
    assert.equal(await session.send("two"), "second");
    assert.deepEqual(opencode.runs.map(run => run.compaction), [
      { atTokens: 50_000, prompt: "Keep the plan." }, { prompt: "Keep the plan." }
    ], "a later launch must not apply the threshold reported unavailable for this session");
    const unhonoured = records.at(-1)?.unhonouredOptions ?? [];
    assert.deepEqual(unhonoured.map(({ option }) => option), ["compaction.atTokens", "compaction.prompt"]);
    assert.match(unhonoured[0]!.reason, /the limits could not be read/);
    assert.match(unhonoured[1]!.reason, /refuses plugins/);
    assert.equal(events.filter(({ method }) => method === "dispatch/optionUnhonoured").length, 2);
  }, { session: { compaction: { atTokens: 50_000, prompt: "Keep the plan." } } });
});

test("a focus opencode left out of a summary is reported, and the compaction still counts as made", async () => {
  for (const compaction of [undefined, { prompt: "Keep the plan." }]) {
    const opencode = new ScriptedOpenCode(2, [{ text: "first" }]);
    opencode.outcomes.push({ compactionInstructed: false });
    await held(opencode, async ({ session, records }) => {
      assert.equal(await session.send("one"), "first");
      assert.equal(await session.compact("the plan"), true);
      const reported = (records.at(-1)?.unhonouredOptions ?? []).map(({ option }) => option);
      assert.deepEqual(reported, compaction === undefined ? ["focus"] : ["compaction.prompt", "focus"]);
    }, { session: compaction === undefined ? {} : { compaction } });
  }
});

test("a held worker is told again whatever its session does not hold", async () => {
  const failure = { run: { exitCode: 1 } };
  // No session, then one without the prompt, then the prompt but no answer; and on the next turn, a run that never got the prompt there.
  const opencode = new ScriptedOpenCode(2, [
    { ...failure, unnamed: true }, { ...failure, unprompted: true }, { text: "" }, { text: "one done" },
    { ...failure, unprompted: true }, { text: "two done" }
  ]);
  await held(opencode, async ({ session }) => {
    assert.equal(await session.send("one"), "one done");
    assert.equal(await session.send("two"), "two done");
    const opening = openingPrompt({ task: "one" });
    assert.deepEqual(opencode.runs.map(({ prompt }) => prompt), [
      opening, opening, opening, inSessionCorrection({ kind: "empty-output", message: "" }), "two", "two"
    ]);
    assert.deepEqual(opencode.runs.map(({ sessionId }) => sessionId), [undefined, undefined, "ses_1", "ses_1", "ses_1", "ses_1"]);
  }, { session: { maxAttempts: 4 } });
});

test("a held turn is not sent while opencode cannot read the session, and one that cannot start refuses it", async () => {
  const opencode = new ScriptedOpenCode(2, [{ text: "first" }, { text: "second" }]);
  await held(opencode, async ({ session, records }) => {
    assert.equal(await session.send("one"), "first");
    opencode.onExport = (nth) => nth === 1 ? failed("database is locked") : undefined;
    assert.equal(await session.send("two"), "second");
    assert.equal(session.lost, false);
    const [unsent] = settled(records)[1]!.attempts;
    assert.equal(unsent?.failure?.kind, "opencode-run-error");
    assert.match(unsent?.failure?.message ?? "", /the turn was not sent.*ses_1 first: database is locked/);
    assert.deepEqual(opencode.runs.map(({ prompt }) => prompt), [openingPrompt({ task: "one" }), "two"]);

    // opencode would start again by the time of the run, which opencode 2 would send to a new, empty session.
    opencode.sessions.clear();
    const refusal = new SubstrateRefusedError("opencode export could not be started (EAGAIN)");
    for (const [answer, kind] of [
      [{ ...failed(refusal.message, null), refusal }, "SubstrateRefusedError"],
      [failed("no temporary file could be opened", null), "opencode-run-error"]
    ] as const) {
      opencode.onExport = () => answer;
      assert.equal(await session.send("three"), null);
      assert.equal(session.lost, false);
      const { attempts } = settled(records).at(-1)!;
      assert.deepEqual(attempts.map(({ failure }) => failure?.kind), [kind, kind]);
      assert.ok(attempts.every(({ failure }) => failure?.message.includes(answer.stderr)));
    }
    assert.equal(opencode.runs.length, 2, "neither turn was sent");
  });
});

test("a held turn whose session opencode prints cut short is answered and counted from its own stream", async () => {
  const cut = { status: "ok" as const, stdout: "{\"info\": {" };
  // The exports before the turn, before its retry and after it are the second, third and fourth.
  for (const [broken, status] of [[[1, 2], "unusable"], [[1], "available"], [[3], "parse-failed"]] as const) {
    const opencode = new ScriptedOpenCode(1, [
      { text: "first" }, { run: { deadlineExpired: true, exitCode: 143 }, text: "half" }, { text: "second", tokens: { input: 3, output: 4, read: 20 } }
    ]);
    opencode.onExport = (nth) => (broken as readonly number[]).includes(nth) ? cut : undefined;
    await held(opencode, async ({ session, records }) => {
      assert.equal(await session.send("one"), "first");
      assert.equal(await session.send("two"), "second");
      assert.deepEqual(opencode.runs.map(({ prompt }) => prompt), [
        openingPrompt({ task: "one" }), "two", inSessionCorrection({ kind: "TurnTimeoutError", message: "", turnLimitMs: 9_000 })
      ]);
      const answered = settled(records)[1]!.attempts[1]!;
      assert.deepEqual(answered.tokenUsageEvents.map(({ last }) => last.totalTokens), [27]);
      assert.equal((answered.diagnostics as { opencode: { session_export: { status: string } } }).opencode.session_export.status, status);
    }, { session: { timeoutMs: 9_000 } });
  }
});

test("no two usage events of a held worker's turns and attempts share an id within their session", async () => {
  const opencode = new ScriptedOpenCode(1, [
    { text: "a", tool: "task" }, { text: "half", tool: "task", run: { exitCode: 1 } }, { text: "b", tool: "task" }, { text: "c", tool: "task" }
  ]);
  await held(opencode, async ({ session, records }) => {
    for (const [index, prompt] of ["one", "two", "three"].entries()) {
      opencode.subagents = [{ id: "ses_sub", tokens: counted({ input: 100 * (index + 1), output: 1 }), cost: 1 }];
      assert.notEqual(await session.send(prompt), null);
    }
    const events = settled(records).flatMap(({ attempts }) => attempts.flatMap(({ tokenUsageEvents }) => tokenUsageEvents));
    assert.equal(events.filter(({ threadId }) => threadId === "ses_1").length, 3);
    assert.equal(events.filter(({ threadId }) => threadId === "ses_sub").length, 3);
    assert.equal(new Set(events.map(({ turnId }) => turnId)).size, events.length);
    for (const { threadId, turnId, raw } of events) {
      assert.ok(turnId.startsWith(`${threadId}:opencode-`));
      assert.equal(raw.turnId, turnId);
    }
  });
});

test("a subagent a held worker puts to work again is charged to each turn for that turn alone", async () => {
  const subagent = (id: string, input: number, cost: number) => ({ id, model: { providerID: "gateway", id: "haiku" }, tokens: counted({ input, output: 1 }), cost });
  for (const [release, tool] of [[1, "task"], [2, "subagent"]] as const) {
    const opencode = new ScriptedOpenCode(release, [{ text: "a", tool }, { text: "b", tool }, { text: "c", tool }, { text: "d" }]);
    await held(opencode, async ({ session, records, runtime }) => {
      opencode.subagents = [subagent("ses_sub", 100, 1)];
      await session.send("one");
      opencode.subagents = [subagent("ses_sub", 150, 1.5), subagent("ses_new", 9, 0.25)];
      await session.send("two");
      await session.send("three");
      await session.send("four");
      const own = ["ses_1", 15, 0.5];
      assert.deepEqual(settled(records).map(spent), [
        [own, ["ses_sub", 101, 1]], [own, ["ses_sub", 50, 0.5], ["ses_new", 10, 0.25]], [own], [own]
      ]);
      assert.deepEqual(settled(records).map(({ attempts }) => (attempts[0]?.diagnostics?.opencode as JsonObject).subagent_sessions), [
        { status: "counted", sessions: 1 }, { status: "counted", sessions: 2 }, undefined, undefined
      ]);
      assert.equal(runtime.budget.spent("opencode"), 4 * 15 + 101 + 50 + 10);
      assert.equal(opencode.asked.filter((asked) => asked.startsWith("subagents")).length, 3, "a turn that used none asks for none");
    });
  }
});

for (const cause of ["a failed wait", "an unreadable export"]) {
  test(`opencode 2 cleans up or warns at close after ${cause} leaves a summary uncertain`, async () => {
    for (const undeletable of [true, false]) {
      const opencode = new ScriptedOpenCode(2, [{ text: "first" }]);
      opencode.undeletable = undeletable;
      if (cause === "a failed wait") opencode.outcomes.push({ made: false, failure: "wait failed", turnLeftOpen: true });
      else opencode.onExport = nth => nth === 2 ? failed("busy") : undefined;
      await held(opencode, async ({ session, events }) => {
        await session.send("one");
        assert.equal(await session.compact(), false);
        assert.equal(session.contextTokens, null);
        await session.close();
        assert.equal(opencode.sessions.has("ses_1"), undeletable);
        const warnings = events.filter(event => event.method === "opencode/sessionNotDeleted");
        assert.equal(warnings.length, undeletable ? 1 : 0);
        if (undeletable) assert.match(String(warnings[0]?.params.reason), /store is locked.*session delete ses_1/);
      });
    }
  });
}

for (const undeletable of [false, true]) {
  test(`a held worker's session with a turn left open is kept for its next turn and deleted as it closes${undeletable ? ", or announced where it cannot be" : ""}`, async () => {
    const opencode = new ScriptedOpenCode(2, [{ text: "half", run: { exitCode: null, signal: "SIGKILL", turnLeftOpen: true } }, { text: "done" }, { text: "more" }]);
    opencode.undeletable = undeletable;
    await held(opencode, async ({ session, events }) => {
      assert.equal(await session.send("one"), "done");
      assert.equal(await session.send("two"), "more");
      assert.ok(!opencode.asked.some((asked) => asked.startsWith("delete")));
      await session.close();
      await session.close();
      assert.deepEqual(opencode.asked.filter((asked) => asked.startsWith("delete")), ["delete ses_1"]);
      const announced = events.filter(({ method }) => method === "opencode/sessionNotDeleted").map(({ params }) => params);
      assert.equal(announced.length, undeletable ? 1 : 0);
      if (undeletable) {
        assert.equal(announced[0]?.owner, "opencode session ses_1");
        assert.match(String(announced[0]?.reason), /the store is locked.*`opencode --standalone session delete ses_1`/);
      }
    });
  });
}

test("a run that ends during a held turn stops the worker, and deletes its session only where the turn stayed open", async () => {
  for (const turnLeftOpen of [false, true]) {
    const opencode = new ScriptedOpenCode(2, [{ text: "first" }, { text: "half", untilCancelled: true, run: { exitCode: 143, turnLeftOpen } }]);
    await held(opencode, async ({ session, records, runtime }) => {
      await session.send("one");
      const working = new Promise<void>((resolve) => { opencode.atWork = resolve; });
      const turn = session.send("two").catch((error: unknown) => error);
      await working;
      await runtime.close("interrupted");
      await turn;
      assert.equal(opencode.runs[1]?.signal?.aborted, true);
      assert.deepEqual(opencode.asked.filter((asked) => asked.startsWith("delete")), turnLeftOpen ? ["delete ses_1"] : []);
      const interrupted = settled(records).at(-1);
      assert.equal(interrupted?.attempts[0]?.failure?.kind, "run-interrupted");
      assert.equal(interrupted?.attempts[0]?.rawOutput, "half");
      assert.deepEqual(spent(interrupted), [], "the first turn's spend is not charged again");
    });
  }
});

test("a held opencode worker reads stale at the gap its model's entry declares, and never where it declares none", async () => {
  for (const staleAfterMs of [undefined, 300_000]) {
    let clock = 1_000_000;
    const opencode = new ScriptedOpenCode(2, [{ text: "one" }]);
    const runtime = new EnsembleRuntime({
      now: () => clock, defaultMaxAttempts: 1,
      engines: new EngineRegistry([new OpenCodeEngineAdapter({
        runner: opencode, modelRegistry: createOpenCodeModelRegistry([{ ...MODEL, ...(staleAfterMs === undefined ? {} : { staleAfterMs }) }])
      })])
    });
    // By its route as by its key: both name the entry.
    const session = runtime.createWorkerSession({ engine: "opencode", model: MODEL.providerModel });
    await session.send("go");
    clock += 299_999;
    assert.equal(session.stale, false);
    clock += 1;
    assert.equal(session.stale, staleAfterMs !== undefined);
    clock += 1e12;
    assert.equal(session.stale, staleAfterMs !== undefined);
    await runtime.close();
  }
});

test("an opencode entry takes a held session whose first engine is refused, and keeps it", async () => {
  const refusing: EngineAdapter = {
    name: "claude", concurrency: 1, schedule: (task) => task(),
    createInvocation: () => assert.fail("the session is held"),
    createSession: () => ({ beginTurn: () => ({ runAttempt: async () => { throw new SubstrateRefusedError("claude is down"); } }), close: async () => undefined }),
    close: async () => undefined
  };
  const opencode = new ScriptedOpenCode(1, [{ text: "first" }, { text: "second" }]);
  await held(opencode, async ({ session }) => {
    assert.equal(await session.send("one"), "first");
    assert.equal(await session.send("two"), "second");
    assert.ok(opencode.runs[0]!.prompt.startsWith(WORKER_STANDING_INSTRUCTIONS));
    assert.deepEqual(opencode.runs.map(({ sessionId }) => sessionId), [undefined, "ses_1"]);
  }, { engines: [refusing], session: { engine: "claude", model: "opus", fallback: [{ engine: "opencode", model: MODEL.key }] } as Partial<WorkerSessionOptions> });
});
