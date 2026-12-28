import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { EngineRegistry } from "../../src/engines.js";
import { ChainEngine } from "./chain-engine-fakes.js";
import {
  AgentPromptRejectedError,
  EngineShutdownError,
  SubstrateRefusedError,
  ZCodeModelRequiredError,
  ZCodeSubstrateRefusedError
} from "../../src/errors.js";
import { classifyAttemptFailure, diagnoseAttemptFailure, settlesWithoutRetry } from "../../src/failure-classification.js";
import { validateEngineDefaults } from "../../src/engine-option-validation.js";
import { RunRecordWriter } from "../../src/run-record.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { summariseUsage } from "../../src/usage-summary.js";
import { WhitespaceStream } from "../../src/whitespace-stream.js";
import { laterTurnPrompt, openingPrompt, taskFilePointer, WORKER_STANDING_INSTRUCTIONS } from "../../src/worker-instructions.js";
import {
  ZCodeEngineAdapter,
  assertZCodePromptFits,
  defaultZCodeReasoningLevel,
  disallowedToolsFor,
  parseZCodeListing,
  supportedLevelsOfRefusal,
  watchZCodeLine,
  zcodeRunArguments
} from "../../src/zcode-engine.js";
import { parseZCodeModel } from "../../src/zcode-model.js";
import { taskFilePathOfLength } from "../../src/task-files.js";
import { transcriptText } from "../transcript-text.js";

import type { RuntimeAgentRecord, SessionEventRecord } from "../../src/run-record.js";
import type { StreamedCommandResult } from "../../src/streamed-command.js";
import type { JsonObject } from "../../src/types.js";
import type { ZCodeRunOptions, ZCodeRunner } from "../../src/zcode-engine.js";

/** The fork's help text, cut to the lines the adapter reads. */
const FORK_HELP = [
  "Commands:",
  "  app-server Run the ZCode Protocol stdio app server",
  "  models     Print the available models and their limits and reasoning levels as JSON",
  "Options:",
  "  -p, --prompt <text>  Run a single prompt without opening the TUI",
  "  --provider <id> --model <id> --reasoning-level <level>  Select the model for this interactive or headless run",
  "  --disallowed-tools <tools...>  Withhold tools for this run"
].join("\n");

/** Upstream ZCode's help: no per-run model flags and no listing. */
const UPSTREAM_HELP = [
  "Commands:",
  "  app-server Run the ZCode Protocol stdio app server",
  "Options:",
  "  -p, --prompt <text>  Run a single prompt without opening the TUI"
].join("\n");

const LISTING = {
  models: [
    { provider: "gateway", model: "gpt-6.2-sol", contextWindow: 500_000, reasoningLevels: ["low", "medium", "high", "xhigh", "max", "ultra"] },
    { provider: "gateway", model: "gpt-6-luna", reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
    { provider: "gateway", model: "claude-opus-5-5[1m]", reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
    { provider: "nanogpt", model: "z-ai/glm-5.3-flash", reasoningLevels: ["disabled", "enabled"] }
  ],
  listings: [{ provider: "gateway", status: "read", models: 2 }]
};

interface ScriptedRun {
  events: unknown[];
  exitCode?: number | null;
  signal?: NodeJS.Signals;
  stderr?: string;
  deadlineExpired?: boolean;
  whitespaceLimitReached?: boolean;
  /** Awaited once the run's output has been delivered and before the run settles. */
  during?: () => Promise<void>;
}

class FakeZCodeRunner implements ZCodeRunner {
  readonly bin = "/fake/zcode";
  readonly runs: ZCodeRunOptions[] = [];
  readonly inspections: string[][] = [];
  readonly inspectionTimeouts: (number | undefined)[] = [];
  #script: ScriptedRun[];
  #help: string;
  #models: string;
  /** What `zcode models` prints once a run has been made, where that differs. */
  modelsAfterRun: string | undefined;
  #modelsExit: number;

  constructor(script: ScriptedRun[], options: { help?: string; models?: string; modelsExit?: number } = {}) {
    this.#script = script;
    this.#help = options.help ?? FORK_HELP;
    this.#models = options.models ?? JSON.stringify(LISTING);
    this.#modelsExit = options.modelsExit ?? 0;
  }

  async inspect(args: readonly string[], _signal?: AbortSignal, timeoutMs?: number): Promise<StreamedCommandResult> {
    this.inspections.push([...args]);
    this.inspectionTimeouts.push(timeoutMs);
    return args[0] === "models"
      ? { exitCode: this.#modelsExit, signal: null, stdout: (this.runs.length > 0 ? this.modelsAfterRun : undefined) ?? this.#models, stderr: this.#modelsExit === 0 ? "" : "Error: no models", durationMs: 1 }
      : { exitCode: 0, signal: null, stdout: this.#help, stderr: "", durationMs: 1 };
  }

  async run(options: ZCodeRunOptions): Promise<StreamedCommandResult> {
    this.runs.push(options);
    const scripted = this.#script.shift();
    assert.ok(scripted !== undefined, "an unscripted zcode run");
    const stdout = scripted.events.map((event) => `${JSON.stringify(event)}\n`).join("");
    options.onFirstData?.();
    // Two chunks split mid-line: the stream must reassemble lines itself.
    const middle = Math.floor(stdout.length / 2);
    options.onData?.(stdout.slice(0, middle));
    options.onData?.(stdout.slice(middle));
    await scripted.during?.();
    return {
      exitCode: scripted.exitCode === undefined ? 0 : scripted.exitCode,
      signal: scripted.signal ?? null,
      stdout,
      stderr: scripted.stderr ?? "",
      durationMs: 7,
      ...(scripted.deadlineExpired === true ? { deadlineExpired: true } : {}),
      ...(scripted.whitespaceLimitReached === true ? { whitespaceLimitReached: true } : {})
    };
  }
}

const USAGE = { inputTokens: 1200, outputTokens: 30, totalTokens: 1230, cacheReadTokens: 1000, cacheWriteTokens: 0, reasoningTokens: 10 };

/** A run's events in the shape zcode 0.17.1 streams them, ending in its `result` line. */
function finishedRun(sessionId: string, response: string, model = "gpt-6.2-sol"): ScriptedRun {
  return {
    events: [
      { type: "turn.started", sessionId, payload: { turnNumber: 0 } },
      { type: "session.updated", sessionId, payload: { requestId: "req-1", providerId: "gateway", modelId: model,
        modelCall: { reasoning: { requestedLevel: "low", effectiveLevel: "unknown" } } } },
      { type: "model.streaming", sessionId, payload: { assistantMessageId: "msg-1", kind: "text_delta", delta: response.slice(0, 3) } },
      { type: "model.streaming", sessionId, payload: { assistantMessageId: "msg-1", kind: "text_delta", delta: response.slice(3) } },
      { type: "session.updated", sessionId, payload: { requestId: "req-1", providerId: "gateway", modelId: model, durationMs: 400, usage: USAGE } },
      { type: "turn.completed", sessionId, payload: { response, usage: USAGE, resultType: "success" } },
      { type: "result", sessionId, response, usage: USAGE, outcome: "finished" }
    ]
  };
}

function failedRun(sessionId: string | null, error: string, turnError?: JsonObject): ScriptedRun {
  return {
    exitCode: 1,
    stderr: `Error: ${error}\n`,
    events: [
      ...(turnError !== undefined ? [{ type: "turn.failed", sessionId, payload: { error: turnError, turnPhase: "model" } }] : []),
      { type: "result", ...(sessionId !== null ? { sessionId } : {}), outcome: "failed", error }
    ]
  };
}

function runtimeWith(runner: FakeZCodeRunner, options: { maxAttempts?: number; stale?: Record<string, number> } = {}): {
  runtime: EnsembleRuntime;
  records: RuntimeAgentRecord[];
} {
  const records: RuntimeAgentRecord[] = [];
  // The default registry routes each engine's usage events into the run's
  // budget; a hand-built one is wired the same way.
  let routed: EnsembleRuntime | null = null;
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new ZCodeEngineAdapter({
      cwd: "/fake/repo", runner, onEvent: (event) => routed?.handleEngineEvent("zcode", event)
    })]),
    cwd: "/fake/repo",
    defaultMaxAttempts: options.maxAttempts ?? 3,
    ...(options.stale !== undefined ? { zcodeSessionStaleAfterMs: options.stale } : {})
  });
  routed = runtime;
  runtime.setRunRecorder({
    recordAttemptStart: async () => undefined,
    recordAttemptEnd: async () => undefined,
    recordAgent: async (record: RuntimeAgentRecord) => {
      records.push(structuredClone(record));
    }
  } as unknown as RunRecordWriter);
  return { runtime, records };
}

test("a zcode model is spelt provider/model, split at the first slash", () => {
  assert.deepEqual(parseZCodeModel("gateway/claude-opus-5-5[1m]"), { provider: "gateway", model: "claude-opus-5-5[1m]" });
  assert.deepEqual(parseZCodeModel("nanogpt/kitani/clover-2:thinking"), { provider: "nanogpt", model: "kitani/clover-2:thinking" });
  for (const spelling of [undefined, "claude-opus-5-5", "/claude-opus-5-5", "gateway/", " /x"]) {
    assert.throws(() => parseZCodeModel(spelling), ZCodeModelRequiredError, String(spelling));
  }
});

test("a run names its provider, model and level, and rides the prompt so it is never read as a flag", () => {
  assert.deepEqual(
    zcodeRunArguments({
      prompt: "-x do it", cwd: "/w", provider: "nanogpt", model: "z-ai/glm-5.3-flash", reasoningLevel: "enabled",
      resume: "sess_1", disallowedTools: ["Skill", "Agent"]
    }),
    ["--prompt=-x do it", "--output-format", "stream-json", "--provider", "nanogpt", "--model", "z-ai/glm-5.3-flash",
      "--reasoning-level", "enabled", "--cwd", "/w", "--resume", "sess_1", "--disallowed-tools", "Skill", "Agent"]
  );
  assert.deepEqual(disallowedToolsFor(["skills", "agents", "skills"]), ["Skill", "Agent", "CreateWorkflow"]);
  assert.deepEqual(disallowedToolsFor(undefined), []);
});

test("an unrequested level is zcode's highest listed level within the canonical vocabulary", () => {
  assert.equal(defaultZCodeReasoningLevel(["low", "medium", "high", "xhigh", "max", "ultra"]), "max");
  assert.equal(defaultZCodeReasoningLevel(["none", "high"]), "high");
  assert.equal(defaultZCodeReasoningLevel(["disabled", "enabled"]), "enabled");
  assert.equal(defaultZCodeReasoningLevel(undefined), undefined);
  assert.equal(parseZCodeListing("not json"), null);
  assert.deepEqual(parseZCodeListing(JSON.stringify(LISTING))?.levels({ provider: "gateway", model: "claude-opus-5-5[1m]" }),
    ["low", "medium", "high", "xhigh", "max"]);
});

test("a zcode worker answers through one run, recording the served model, its spend and its transcript", async () => {
  const runner = new FakeZCodeRunner([finishedRun("sess_a", "pong")]);
  const { runtime, records } = runtimeWith(runner);
  try {
    assert.equal(await runtime.agent("Reply pong", { engine: "zcode", model: "gateway/gpt-6.2-sol", effort: "low" }), "pong");
    assert.equal(runner.runs.length, 1);
    const run = runner.runs[0]!;
    assert.deepEqual([run.provider, run.model, run.reasoningLevel, run.cwd, run.resume], ["gateway", "gpt-6.2-sol", "low", "/fake/repo", undefined]);
    assert.match(run.prompt, /Task:\nReply pong$/);
    assert.deepEqual(runner.inspections, [["--help"], ["models"]]);
    const record = records.at(-1)!;
    assert.equal(record.status, "complete");
    assert.equal(record.resolvedModel, "gateway/gpt-6.2-sol");
    const attempt = record.attempts[0]!;
    assert.deepEqual(attempt.tokenUsageEvents.map((event) => event.total), [{
      cachedInputTokens: 1000, cacheCreationInputTokens: 0, inputTokens: 1200, outputTokens: 30, reasoningOutputTokens: 10, totalTokens: 1230
    }]);
    // zcode's input includes its cached share and its output its reasoning.
    assert.deepEqual(summariseUsage("zcode", attempt.tokenUsageEvents), {
      freshInputTokens: 200, cachedInputTokens: 1000, cacheReadTokens: 1000, cacheCreationTokens: 0,
      outputTokens: 20, reasoningOutputTokens: 10, unclassifiedTokens: 0, totalTokens: 1230
    });
    assert.equal(attempt.transcripts[0]?.filename, "transcript.zcode.jsonl");
    assert.equal(attempt.transcripts[0]?.sessionId, "sess_a");
    assert.equal(transcriptText(attempt.transcripts[0]).trim().split("\n").length, 7);
    assert.equal(runtime.budget.spent("zcode"), 1230);
  } finally {
    await runtime.close();
  }
});

test("a zcode count that is no count of tokens is left out and marks the spend", async () => {
  const bad = { ...USAGE, inputTokens: -1200, totalTokens: -1170 };
  const run = finishedRun("sess_a", "pong");
  const events = (run.events as JsonObject[]).map((event) => event.type === "result" ? { ...event, usage: bad }
    : event.type === "session.updated" && (event.payload as JsonObject).usage !== undefined
      ? { ...event, payload: { ...(event.payload as JsonObject), usage: bad } } : event);
  const { runtime, records } = runtimeWith(new FakeZCodeRunner([{ ...run, events }]));
  try {
    await runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6.2-sol" });
    const [event] = records.at(-1)!.attempts[0]!.tokenUsageEvents;
    assert.deepEqual([event?.last.inputTokens, event?.last.totalTokens, event?.last.unreadable], [0, 30, 1]);
    assert.equal(runtime.budget.spent("zcode"), 30);
  } finally {
    await runtime.close();
  }
});

test("a zcode request whose usage cannot be read marks the spend, unless the run's own usage tells it", async () => {
  const request = (requestId: string, usage?: unknown) => ({ type: "session.updated", sessionId: "s",
    payload: { requestId, providerId: "gateway", modelId: "gpt-6.2-sol", durationMs: 4, ...(usage === undefined ? {} : { usage }) } });
  const spend = async (events: object[], usage?: unknown) => {
    const { runtime, records } = runtimeWith(new FakeZCodeRunner([{ events: [...events,
      { type: "result", sessionId: "s", response: "ok", outcome: "finished", ...(usage === undefined ? {} : { usage }) }] }]));
    try {
      await runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6.2-sol" });
      return records.at(-1)!.attempts[0]!.tokenUsageEvents.map(({ last }) => [last.totalTokens, last.unreadable]);
    } finally {
      await runtime.close();
    }
  };
  for (const bad of [undefined, null, "12", {}, { inputTokens: 0 }]) {
    for (const events of [[request("a", USAGE), request("b", bad)], [request("b", bad), request("a", USAGE)]]) {
      assert.deepEqual(await spend(events), [[1230, 1]], JSON.stringify(bad));
      assert.deepEqual(await spend(events, "malformed"), [[1230, 1]]);
      assert.deepEqual(await spend(events, { ...USAGE, totalTokens: 2000 }), [[2000, undefined]]);
    }
    assert.deepEqual(await spend([request("b", bad)]), []);
    assert.deepEqual(await spend([request("a", bad), request("a", USAGE)]), [[1230, undefined]]);
  }
});

test("a zcode call with no effort runs at zcode's own highest canonical level for the model", async () => {
  const runner = new FakeZCodeRunner([finishedRun("sess_a", "ok"), finishedRun("sess_b", "ok", "z-ai/glm-5.3-flash")]);
  const { runtime } = runtimeWith(runner);
  try {
    await runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6.2-sol" });
    await runtime.agent("go", { engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" });
    assert.deepEqual(runner.runs.map((run) => run.reasoningLevel), ["max", "enabled"]);
  } finally {
    await runtime.close();
  }
});

test("a requested effort clamps to the levels zcode lists for the model", async () => {
  const runner = new FakeZCodeRunner([finishedRun("sess_a", "ok")]);
  const { runtime, records } = runtimeWith(runner);
  try {
    // claude-opus-5-5 lists low..max: `minimal` clamps to the nearest served level.
    await runtime.agent("go", { engine: "zcode", model: "gateway/claude-opus-5-5[1m]", effort: "minimal" });
    assert.equal(runner.runs[0]?.reasoningLevel, "low");
    assert.equal(records.at(-1)?.effortResolution?.served?.source, "engine-report");
  } finally {
    await runtime.close();
  }
});

test("zcode's listing, not the built-in table, decides the levels a zcode model serves", async () => {
  // The built-in table gives gpt-6-luna `none` (its Codex route); the
  // gateway lists low..max for it, and zcode refuses `none`.
  const runner = new FakeZCodeRunner([finishedRun("sess_a", "ok", "gpt-6-luna"), finishedRun("sess_b", "ok", "gpt-6-luna")]);
  const { runtime, records } = runtimeWith(runner);
  try {
    await runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6-luna", effort: "minimal" });
    await runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6-luna", effort: "none" });
    assert.deepEqual(runner.runs.map((run) => run.reasoningLevel), ["low", "low"]);
    assert.deepEqual(records.filter((record) => record.status === "complete").map((record) => record.effortResolution?.served), [
      { source: "engine-report", level: "low" }, { source: "engine-report", level: "low" }
    ]);
  } finally {
    await runtime.close();
  }
});

test("a schema answer rides the prompt and is read from the worker's final message", async () => {
  const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
  const runner = new FakeZCodeRunner([finishedRun("sess_a", "Done.\n```json\n{\"ok\": true}\n```")]);
  const { runtime } = runtimeWith(runner);
  try {
    assert.deepEqual(await runtime.agent("flag it", { engine: "zcode", model: "gateway/gpt-6.2-sol", schema }), { ok: true });
    assert.match(runner.runs[0]!.prompt, /JSON Schema/);
    assert.ok(runner.runs[0]!.prompt.includes(JSON.stringify(schema)));
  } finally {
    await runtime.close();
  }
});

test("a failed zcode run spends an attempt and the retry gives a fresh run its task alone", async () => {
  const runner = new FakeZCodeRunner([
    failedRun("sess_a", "The model stream ended early", { code: "model_request_failed", type: "model_error", message: "The model stream ended early" }),
    finishedRun("sess_b", "recovered")
  ]);
  const { runtime, records } = runtimeWith(runner);
  try {
    assert.equal(await runtime.agent("work", { engine: "zcode", model: "gateway/gpt-6.2-sol" }), "recovered");
    assert.equal(runner.runs.length, 2);
    assert.equal(runner.runs[1]?.resume, undefined);
    assert.equal(runner.runs[1]!.prompt, runner.runs[0]!.prompt);
    const failed = records.at(-1)!.attempts[0]!;
    assert.equal(failed.failure?.kind, "zcode-run-error");
    assert.deepEqual(failed.classification, { class: "unclassified", rule: "zcode.run-error" });
    assert.deepEqual(failed.workerExit, { exitCode: 1, signal: null });
  } finally {
    await runtime.close();
  }
});

test("a provider refusal zcode could not outlast is an availability failure that advances the chain", async () => {
  const runner = new FakeZCodeRunner([
    failedRun("sess_a", "Rate limited", { code: "model_rate_limited", type: "model_error", message: "Rate limited",
      attribution: { source: "provider", reason: "rate_limited" } }),
    finishedRun("sess_b", "from the fallback", "claude-opus-5-5[1m]")
  ]);
  const { runtime, records } = runtimeWith(runner, { maxAttempts: 1 });
  try {
    const output = await runtime.agent("work", {
      engine: "zcode", model: "gateway/gpt-6.2-sol", fallback: [{ engine: "zcode", model: "gateway/claude-opus-5-5[1m]" }]
    });
    assert.equal(output, "from the fallback");
    assert.deepEqual(runner.runs.map((run) => run.model), ["gpt-6.2-sol", "claude-opus-5-5[1m]"]);
    assert.deepEqual(records.at(-1)!.attempts[0]?.classification, { class: "availability", rule: "zcode.rate-limit" });
  } finally {
    await runtime.close();
  }
});

for (const refusal of [
  { statusCode: 401, code: "model_request_failed" },
  { status: "INVALID_ARGUMENT", code: 400, details: [{ reason: "API_KEY_INVALID" }] },
  { statusCode: 400, code: "bad-key", responseBody: { error: {
    status: "INVALID_ARGUMENT", message: "API key not valid. Please pass a valid API key."
  } } },
  { statusCode: 400, code: "list", responseBody: '{"errors":["Invalid API key: private-example"]}' },
  { statusCode: 403, code: "wrapped", responseBody: '{"code":"invalid_api_key","error":{"message":"Denied"}}' }
]) {
  test(`a zcode provider refusal (${refusal.code}) survives a generic message and gives the sign-in remedy`, async () => {
    const runner = new FakeZCodeRunner([
      failedRun("sess_a", "Denied", { ...refusal, message: "Denied" }),
      finishedRun("sess_b", "from the fallback", "claude-opus-5-5[1m]")
    ]);
    const { runtime, records } = runtimeWith(runner, { maxAttempts: 1 });
    try {
      assert.equal(await runtime.agent("work", {
        engine: "zcode", model: "gateway/gpt-6.2-sol", fallback: [{ engine: "zcode", model: "gateway/claude-opus-5-5[1m]" }]
      }), "from the fallback");
      const attempt = records.at(-1)!.attempts[0]!;
      assert.match(attempt.failure?.message ?? "", /Configure the provider's credentials in ZCode/);
      assert.equal(attempt.classification?.rule, "zcode.authentication-failure");
      assert.doesNotMatch(JSON.stringify([attempt.diagnostics, attempt.failure]), /private-example|Please pass a valid API key/);
    } finally {
      await runtime.close();
    }
  });
}

test("a zcode prompt a hook blocked is a failed attempt with the hook's reason, and never the worker's answer", async () => {
  const started = { type: "turn.started", sessionId: "sess_a", payload: { turnNumber: 0 } };
  const hook = (payload: JsonObject) => ({ type: "session.updated", sessionId: "sess_a", payload: { hookEventName: "UserPromptSubmit", ...payload } });
  const ended = (response: string) => ({ type: "result", sessionId: "sess_a", response, outcome: "finished" });
  // Words that would read as a refused credential in a provider's mouth.
  const reason = "API key is missing";
  for (const [events, message] of [
    [[started, hook({}), hook({ outcome: "blocked", blockReason: reason }), ended(reason)],
      `zcode's UserPromptSubmit hook blocked the prompt, so no model saw the task: ${reason}`],
    [[started, hook({ outcome: "success" }), ended("Context is up to date")],
      "zcode finished without asking a model for anything, as it does where a hook blocks the prompt; it said: Context is up to date"]
  ] as const) {
    const { runtime, records } = runtimeWith(new FakeZCodeRunner([{ events: [...events] }]), { maxAttempts: 1 });
    try {
      assert.equal(await runtime.agent("open the vault", { engine: "zcode", model: "gateway/gpt-6.2-sol" }), null);
      const attempt = records.at(-1)!.attempts[0]!;
      assert.deepEqual({ kind: attempt.failure?.kind, message: attempt.failure?.message }, { kind: "zcode-no-model-request", message });
      assert.deepEqual(attempt.classification, { class: "unclassified", rule: "zcode.no-model-request" });
      assert.ok(!attempt.rawOutput, "no worker wrote the hook's words");
    } finally {
      await runtime.close();
    }
  }
});

test("a zcode run that streamed text is answered by its last message, with no request event or closing response", async () => {
  const wrote = (assistantMessageId: string, delta: string) => ({ type: "model.streaming", sessionId: "sess_a", payload: { assistantMessageId, kind: "text_delta", delta } });
  const { runtime } = runtimeWith(new FakeZCodeRunner([
    { events: [wrote("msg-0", "Looking."), wrote("msg-1", "The answer."), { type: "result", sessionId: "sess_a", outcome: "finished" }] }
  ]), { maxAttempts: 1 });
  try {
    assert.equal(await runtime.agent("work", { engine: "zcode", model: "gateway/gpt-6.2-sol" }), "The answer.");
  } finally {
    await runtime.close();
  }
});

test("a zcode run cut short keeps every message its worker wrote, each on its own line", async () => {
  const [started, request, ...rest] = finishedRun("sess_a", "Now the second file.").events;
  const first = { type: "model.streaming", sessionId: "sess_a", payload: { assistantMessageId: "msg-0", kind: "text_delta", delta: "Reading the first file." } };
  const { runtime, records } = runtimeWith(new FakeZCodeRunner([
    { events: [started!, request!, first, ...rest.slice(0, 2)], exitCode: null, signal: "SIGTERM", deadlineExpired: true }
  ]), { maxAttempts: 1 });
  try {
    assert.equal(await runtime.agent("work", { engine: "zcode", model: "gateway/gpt-6.2-sol", timeoutMs: 50 }), null);
    assert.equal(records.at(-1)!.attempts[0]?.rawOutput, "Reading the first file.\nNow the second file.");
  } finally {
    await runtime.close();
  }
});

test("a zcode run killed before its closing result is a dead worker, and the chain takes the call", async () => {
  const killed = finishedRun("sess_a", "partial");
  const runner = new FakeZCodeRunner([
    { events: killed.events.slice(0, 3), exitCode: null, signal: "SIGKILL" },
    finishedRun("sess_b", "from the fallback", "claude-opus-5-5[1m]")
  ]);
  const { runtime, records } = runtimeWith(runner, { maxAttempts: 1 });
  try {
    const output = await runtime.agent("work", {
      engine: "zcode", model: "gateway/gpt-6.2-sol", fallback: [{ engine: "zcode", model: "gateway/claude-opus-5-5[1m]" }]
    });
    assert.equal(output, "from the fallback");
    const dead = records.at(-1)!.attempts[0]!;
    assert.equal(dead.failure?.kind, "zcode-worker-lost");
    assert.match(dead.failure?.message ?? "", /zcode was killed by SIGKILL before its closing result/);
    assert.deepEqual(dead.classification, { class: "availability", rule: "zcode.worker-dead" });
    assert.deepEqual(dead.workerExit, { exitCode: null, signal: "SIGKILL" });
  } finally {
    await runtime.close();
  }
});

test("zcode's refusals of an unlisted model and of a level it does not hold are recognised", () => {
  const evidence = (message: string) => ({
    engine: "zcode" as const, failure: { kind: "zcode-run-error", message }, appServerDiagnostic: null, diagnostics: undefined
  });
  const unknown = diagnoseAttemptFailure(evidence('zcode run failed: Unknown model "nope" for provider "gateway". Run zcode models to list usable models.'));
  assert.equal(unknown.kind, "model-not-found");
  assert.deepEqual(classifyAttemptFailure({ ...evidence(unknown.message), failure: unknown }), { class: "unclassified", rule: "zcode.model-not-found" });
  const level = diagnoseAttemptFailure(evidence('zcode run failed: Unsupported reasoning level "ultra" for model "gpt-6-luna" from provider "gateway". Supported levels: low, medium.'));
  assert.equal(level.kind, "effort-rejected");
  assert.equal(settlesWithoutRetry(level), true);
  assert.deepEqual(
    classifyAttemptFailure({ ...evidence("zcode run failed: denied"), diagnostics: { zcode: { turn_error: { code: "model_request_failed", reason: "auth_failed" } } } }),
    { class: "availability", rule: "zcode.authentication-failure" }
  );
  assert.deepEqual(classifyAttemptFailure({ ...evidence("x"), failure: { kind: "ZCodeSubstrateRefusedError", message: "x" } }),
    { class: "availability", rule: "zcode.substrate-refused" });
});

test("a provider zcode calls unknown for a key it refuses is an authentication failure that names it, and the chain moves on", async () => {
  const unknown = 'Unknown provider "gateway". Run zcode models to list usable models.';
  const runner = new FakeZCodeRunner([finishedRun("sess_a", "first"), failedRun(null, unknown), finishedRun("sess_b", "from the fallback", "z-ai/glm-5.3-flash")]);
  const { runtime, records } = runtimeWith(runner);
  try {
    assert.equal(await runtime.agent("one", { engine: "zcode", model: "gateway/gpt-6.2-sol" }), "first");
    // The key goes bad once the run has read its listing.
    runner.modelsAfterRun = JSON.stringify({ models: LISTING.models.slice(3), listings: [{ provider: "gateway", status: "failed", reason: "HTTP 401" }] });
    assert.equal(await runtime.agent("two", {
      engine: "zcode", model: "gateway/gpt-6.2-sol", fallback: [{ engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" }]
    }), "from the fallback");
    const attempts = records.at(-1)!.attempts;
    assert.equal(attempts.length, 2, "nothing is retried on the refused provider");
    assert.equal(attempts[0]?.failure?.kind, "authentication-failure");
    assert.match(attempts[0]?.failure?.message ?? "", /Configure the provider's credentials in ZCode.*Unknown provider "gateway".*could not list provider "gateway": HTTP 401/);
    assert.deepEqual(attempts[0]?.classification, { class: "availability", rule: "zcode.authentication-failure" });
    assert.deepEqual((attempts[0]?.diagnostics?.zcode as JsonObject).listing_failure, { provider: "gateway", reason: "HTTP 401" });
  } finally {
    await runtime.close();
  }
});

test("a provider whose listing fails for a server error, rate limit, timeout or connection loss is availability, and the chain moves on", async () => {
  const unknown = 'Unknown provider "gateway". Run zcode models to list usable models.';
  const cases: Array<[string, string]> = [
    ["HTTP 500", "zcode.provider-internal-error"],
    ["HTTP 502", "zcode.provider-internal-error"],
    ["HTTP 503", "zcode.provider-internal-error"],
    ["HTTP 504", "zcode.provider-internal-error"],
    ["HTTP 408", "zcode.provider-internal-error"],
    ["HTTP 429", "zcode.rate-limit"],
    ["Model listing timed out", "zcode.provider-unreachable"],
    ["Model listing request failed", "zcode.provider-unreachable"]
  ];
  for (const [reason, rule] of cases) {
    const runner = new FakeZCodeRunner([failedRun(null, unknown), finishedRun("sess_b", "from the fallback", "z-ai/glm-5.3-flash")]);
    runner.modelsAfterRun = JSON.stringify({ models: LISTING.models.slice(3), listings: [{ provider: "gateway", status: "failed", reason }] });
    const { runtime, records } = runtimeWith(runner);
    try {
      assert.equal(await runtime.agent("work", {
        engine: "zcode", model: "gateway/gpt-6.2-sol", fallback: [{ engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" }]
      }), "from the fallback", reason);
      const attempts = records.at(-1)!.attempts;
      assert.equal(attempts.length, 2, `${reason}: nothing is retried on the unavailable provider`);
      assert.equal(attempts[0]?.failure?.kind, "zcode-run-error", reason);
      assert.ok(attempts[0]?.failure?.message.endsWith(`could not list provider "gateway": ${reason})`), reason);
      assert.deepEqual(attempts[0]?.classification, { class: "availability", rule }, reason);
      assert.deepEqual((attempts[0]?.diagnostics?.zcode as JsonObject).listing_failure, { provider: "gateway", reason }, reason);
    } finally {
      await runtime.close();
    }
  }
});

test("a provider or model zcode does not list stays model-not-found, with zcode's reason where it could not list the provider", async () => {
  const failed = (provider: string, reason: string) => JSON.stringify({ models: LISTING.models, listings: [{ provider, status: "failed", reason }] });
  for (const [models, reason] of [
    [JSON.stringify(LISTING), null],
    [failed("nanogpt", "HTTP 401"), null],
    [failed("gateway", "HTTP 404"), "HTTP 404"],
    [failed("gateway", "HTTP 403"), "HTTP 403"],
    [failed("gateway", "Model listing response was not valid JSON"), "Model listing response was not valid JSON"],
    ["not a listing", null]
  ] as const) {
    const runner = new FakeZCodeRunner([failedRun(null, 'Unknown model "nope" for provider "gateway". Run zcode models to list usable models.')]);
    const { runtime, records } = runtimeWith(runner, { maxAttempts: 1 });
    try {
      runner.modelsAfterRun = models;
      assert.equal(await runtime.agent("work", { engine: "zcode", model: "gateway/nope" }), null);
      const attempt = records.at(-1)!.attempts[0]!;
      assert.equal(attempt.failure?.kind, "model-not-found");
      assert.deepEqual(attempt.classification, { class: "unclassified", rule: "zcode.model-not-found" });
      const said = attempt.failure?.message ?? "";
      assert.ok(said.endsWith(reason === null ? "to list usable models." : `could not list provider "gateway": ${reason})`), said);
    } finally {
      await runtime.close();
    }
  }
});

test("zcode's diagnostic listing stays within the attempt's remaining timeoutMs", { timeout: 3_000 }, async (t) => {
  // With time left, inspect receives the remaining budget and aborts if it stalls.
  const stalling = new FakeZCodeRunner([failedRun(null, 'Unknown provider "gateway". Run zcode models to list usable models.')]);
  const inspectOriginal = stalling.inspect.bind(stalling);
  let diagnosticTimeout: number | undefined;
  let aborted = false;
  t.mock.method(stalling, "inspect", async (args: readonly string[], signal?: AbortSignal, timeoutMs?: number) => {
    if (args[0] === "models" && stalling.runs.length > 0) {
      diagnosticTimeout = timeoutMs;
      await new Promise<void>((resolve) => {
        if (signal?.aborted) { aborted = true; resolve(); return; }
        signal?.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true });
      });
      return { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", durationMs: 1 };
    }
    return inspectOriginal(args, signal, timeoutMs);
  });
  const first = runtimeWith(stalling, { maxAttempts: 1 });
  try {
    const started = Date.now();
    assert.equal(await first.runtime.agent("work", { engine: "zcode", model: "gateway/gpt-6.2-sol", timeoutMs: 120 }), null);
    assert.ok(Date.now() - started < 1_000, "the diagnostic listing did not hold the slot past the deadline");
    assert.equal(aborted, true);
    assert.ok(diagnosticTimeout !== undefined && diagnosticTimeout > 0 && diagnosticTimeout <= 120, `unexpected timeout: ${diagnosticTimeout}`);
    assert.equal(first.records.at(-1)!.attempts[0]?.failure?.kind, "model-not-found");
  } finally {
    await first.runtime.close();
  }

  // When the run already consumed the attempt's deadline, the diagnostic listing is skipped altogether.
  const spent = new FakeZCodeRunner([{
    ...failedRun(null, 'Unknown provider "gateway". Run zcode models to list usable models.'),
    during: () => new Promise((resolve) => setTimeout(resolve, 60))
  }]);
  const second = runtimeWith(spent, { maxAttempts: 1 });
  try {
    assert.equal(await second.runtime.agent("work", { engine: "zcode", model: "gateway/gpt-6.2-sol", timeoutMs: 30 }), null);
    assert.deepEqual(spent.inspections, [["--help"], ["models"]], "only startup inspections ran; diagnostic listing was skipped");
  } finally {
    await second.runtime.close();
  }
});

test("zcode keeps the run's recorded listing outage when the diagnostic re-listing hits the attempt deadline", { timeout: 5_000 }, async (t) => {
  const cases: Array<[string, string, string, string]> = [
    ['Unknown provider "gateway". Run zcode models to list usable models.', "HTTP 500", "zcode-run-error", "zcode.provider-internal-error"],
    ['Unknown provider "gateway". Run zcode models to list usable models.', "HTTP 401", "authentication-failure", "zcode.authentication-failure"],
    ['Unknown provider "gateway". Run zcode models to list usable models.', "HTTP 429", "zcode-run-error", "zcode.rate-limit"],
    ['Unknown provider "gateway". Run zcode models to list usable models.', "Model listing timed out", "zcode-run-error", "zcode.provider-unreachable"],
    ['Unknown model "gpt-6.2-sol" for provider "gateway". Run zcode models to list usable models.', "Model listing timed out", "zcode-run-error", "zcode.provider-unreachable"],
    ['Unknown provider "gateway". Run zcode models to list usable models.', "Model listing request failed", "zcode-run-error", "zcode.provider-unreachable"]
  ];
  for (const [refusal, reason, kind, rule] of cases) {
    const failedListing = JSON.stringify({ models: LISTING.models.slice(3), listings: [{ provider: "gateway", status: "failed", reason }] });
    // Fresh diagnostic listing stalls past remaining timeoutMs.
    const runner = new FakeZCodeRunner(
      [failedRun(null, refusal), finishedRun("sess_b", "from the fallback", "z-ai/glm-5.3-flash")],
      { models: failedListing, modelsExit: 1 }
    );
    const inspectOriginal = runner.inspect.bind(runner);
    t.mock.method(runner, "inspect", async (args: readonly string[], signal?: AbortSignal, timeoutMs?: number) => {
      if (args[0] === "models" && runner.runs.length > 0) {
        await new Promise<void>((resolve) => {
          if (signal?.aborted) { resolve(); return; }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", durationMs: 1 };
      }
      return inspectOriginal(args, signal, timeoutMs);
    });
    const { runtime, records } = runtimeWith(runner, { maxAttempts: 1 });
    try {
      assert.equal(await runtime.agent("work", {
        engine: "zcode", model: "gateway/gpt-6.2-sol", timeoutMs: 80,
        fallback: [{ engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" }]
      }), "from the fallback", `${refusal} / ${reason}`);
      const first = records.at(-1)!.attempts[0]!;
      assert.equal(first.failure?.kind, kind, reason);
      assert.deepEqual(first.classification, { class: "availability", rule }, reason);
      assert.deepEqual((first.diagnostics?.zcode as JsonObject).listing_failure, { provider: "gateway", reason }, reason);
    } finally {
      await runtime.close();
    }
  }

  // When remainingMs <= 0 (run consumed the deadline), the initial listing outage still advances fallback without running a second inspect.
  const failedListing = JSON.stringify({ models: LISTING.models.slice(3), listings: [{ provider: "gateway", status: "failed", reason: "HTTP 500" }] });
  const spent = new FakeZCodeRunner([
    { ...failedRun(null, 'Unknown provider "gateway". Run zcode models to list usable models.'), during: () => new Promise((resolve) => setTimeout(resolve, 60)) },
    finishedRun("sess_b", "from the fallback", "z-ai/glm-5.3-flash")
  ], { models: failedListing, modelsExit: 1 });
  const spentRuntime = runtimeWith(spent, { maxAttempts: 1 });
  try {
    assert.equal(await spentRuntime.runtime.agent("work", {
      engine: "zcode", model: "gateway/gpt-6.2-sol", timeoutMs: 30,
      fallback: [{ engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" }]
    }), "from the fallback");
    assert.deepEqual(spent.inspections, [["--help"], ["models"]], "diagnostic listing skipped when remainingMs <= 0");
    assert.deepEqual(spentRuntime.records.at(-1)!.attempts[0]?.classification, { class: "availability", rule: "zcode.provider-internal-error" });
  } finally {
    await spentRuntime.runtime.close();
  }

  // A fresh listing that succeeds cleanly clears an earlier startup outage so a genuinely unknown model stays model-not-found.
  const recovered = new FakeZCodeRunner(
    [failedRun(null, 'Unknown model "nope" for provider "gateway". Run zcode models to list usable models.')],
    { models: failedListing, modelsExit: 1 }
  );
  recovered.modelsAfterRun = JSON.stringify(LISTING);
  const recoveredRuntime = runtimeWith(recovered, { maxAttempts: 1 });
  try {
    assert.equal(await recoveredRuntime.runtime.agent("work", { engine: "zcode", model: "gateway/nope", timeoutMs: 500 }), null);
    assert.equal(recoveredRuntime.records.at(-1)!.attempts[0]?.failure?.kind, "model-not-found");
    assert.deepEqual(recoveredRuntime.records.at(-1)!.attempts[0]?.classification, { class: "unclassified", rule: "zcode.model-not-found" });
  } finally {
    await recoveredRuntime.runtime.close();
  }

  // A mid-run outage learned by a completed diagnostic listing stands for a later short-deadline call whose diagnostic listing times out.
  const midRun = new FakeZCodeRunner([
    failedRun(null, 'Unknown provider "gateway". Run zcode models to list usable models.'),
    finishedRun("sess_1", "first fallback", "z-ai/glm-5.3-flash"),
    failedRun(null, 'Unknown provider "gateway". Run zcode models to list usable models.'),
    finishedRun("sess_2", "second fallback", "z-ai/glm-5.3-flash")
  ]);
  midRun.modelsAfterRun = JSON.stringify({ models: LISTING.models.slice(3), listings: [{ provider: "gateway", status: "failed", reason: "HTTP 503" }] });
  let stallNextDiagnostic = false;
  const midRunInspect = midRun.inspect.bind(midRun);
  t.mock.method(midRun, "inspect", async (args: readonly string[], signal?: AbortSignal, timeoutMs?: number) => {
    if (args[0] === "models" && stallNextDiagnostic) {
      await new Promise<void>((resolve) => {
        if (signal?.aborted) { resolve(); return; }
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", durationMs: 1 };
    }
    return midRunInspect(args, signal, timeoutMs);
  });
  const midRunRuntime = runtimeWith(midRun, { maxAttempts: 1 });
  try {
    assert.equal(await midRunRuntime.runtime.agent("one", {
      engine: "zcode", model: "gateway/gpt-6.2-sol",
      fallback: [{ engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" }]
    }), "first fallback");
    stallNextDiagnostic = true;
    assert.equal(await midRunRuntime.runtime.agent("two", {
      engine: "zcode", model: "gateway/gpt-6.2-sol", timeoutMs: 80,
      fallback: [{ engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" }]
    }), "second fallback");
    assert.deepEqual(midRunRuntime.records.at(-1)!.attempts[0]?.classification, { class: "availability", rule: "zcode.provider-internal-error" });
  } finally {
    await midRunRuntime.runtime.close();
  }
});

test("a completed diagnostic listing updates all providers, clearing recoveries and propagating outages across a chain", { timeout: 5_000 }, async (t) => {
  const threeProviders = {
    models: [
      { provider: "p1", model: "m1", reasoningLevels: ["low"] },
      { provider: "p2", model: "m2", reasoningLevels: ["low"] },
      { provider: "backup", model: "ok", reasoningLevels: ["low"] }
    ],
    listings: [
      { provider: "p1", status: "read" },
      { provider: "p2", status: "read" },
      { provider: "backup", status: "read" }
    ]
  };
  // Outage learned for p2 during p1's diagnostic listing advances fallback when p2's own diagnostic listing stalls.
  for (const [reason, kind, rule] of [
    ["HTTP 500", "zcode-run-error", "zcode.provider-internal-error"],
    ["HTTP 401", "authentication-failure", "zcode.authentication-failure"],
    ["HTTP 429", "zcode-run-error", "zcode.rate-limit"],
    ["Model listing timed out", "zcode-run-error", "zcode.provider-unreachable"],
    ["Model listing request failed", "zcode-run-error", "zcode.provider-unreachable"]
  ] as const) {
    const runner = new FakeZCodeRunner([
      failedRun(null, 'Unknown provider "p1". Run zcode models to list usable models.'),
      failedRun(null, 'Unknown provider "p2". Run zcode models to list usable models.'),
      finishedRun("sess_backup", "from backup", "ok")
    ], { models: JSON.stringify(threeProviders) });
    let modelReads = 0;
    const inspectOriginal = runner.inspect.bind(runner);
    t.mock.method(runner, "inspect", async (args: readonly string[], signal?: AbortSignal, timeoutMs?: number) => {
      if (args[0] === "models") {
        modelReads += 1;
        if (modelReads === 2) {
          return {
            exitCode: 1, signal: null, stderr: "", durationMs: 1,
            stdout: JSON.stringify({
              models: [threeProviders.models[2]],
              listings: [
                { provider: "p1", status: "failed", reason },
                { provider: "p2", status: "failed", reason },
                { provider: "backup", status: "read" }
              ]
            })
          };
        }
        if (modelReads === 3) {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) { resolve(); return; }
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", durationMs: 1 };
        }
      }
      return inspectOriginal(args, signal, timeoutMs);
    });
    const { runtime, records } = runtimeWith(runner, { maxAttempts: 1 });
    try {
      assert.equal(await runtime.agent("work", {
        engine: "zcode", model: "p1/m1", timeoutMs: 100,
        fallback: [{ engine: "zcode", model: "p2/m2" }, { engine: "zcode", model: "backup/ok" }]
      }), "from backup", reason);
      const attempts = records.at(-1)!.attempts;
      assert.equal(attempts.length, 3, reason);
      assert.equal(attempts[1]?.failure?.kind, kind, reason);
      assert.deepEqual(attempts[1]?.classification, { class: "availability", rule }, reason);
    } finally {
      await runtime.close();
    }
  }

  // Recovery learned for p2 during p1's diagnostic listing clears p2's obsolete failure so a genuinely unknown model stays model-not-found.
  const recovering = new FakeZCodeRunner([
    failedRun(null, 'Unknown provider "p1". Run zcode models to list usable models.'),
    failedRun(null, 'Unknown model "nope" for provider "p2". Run zcode models to list usable models.')
  ], {
    models: JSON.stringify({
      models: [threeProviders.models[2]],
      listings: [
        { provider: "p1", status: "failed", reason: "HTTP 500" },
        { provider: "p2", status: "failed", reason: "HTTP 500" },
        { provider: "backup", status: "read" }
      ]
    }),
    modelsExit: 1
  });
  let recoveryReads = 0;
  const recoveringInspect = recovering.inspect.bind(recovering);
  t.mock.method(recovering, "inspect", async (args: readonly string[], signal?: AbortSignal, timeoutMs?: number) => {
    if (args[0] === "models") {
      recoveryReads += 1;
      if (recoveryReads === 2) {
        return {
          exitCode: 1, signal: null, stderr: "", durationMs: 1,
          stdout: JSON.stringify({
            models: [threeProviders.models[1], threeProviders.models[2]],
            listings: [
              { provider: "p1", status: "failed", reason: "HTTP 500" },
              { provider: "p2", status: "read" },
              { provider: "backup", status: "read" }
            ]
          })
        };
      }
      if (recoveryReads === 3) {
        await new Promise<void>((resolve) => {
          if (signal?.aborted) { resolve(); return; }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", durationMs: 1 };
      }
    }
    return recoveringInspect(args, signal, timeoutMs);
  });
  const recoveringRuntime = runtimeWith(recovering, { maxAttempts: 1 });
  try {
    assert.equal(await recoveringRuntime.runtime.agent("work", {
      engine: "zcode", model: "p1/m1", timeoutMs: 100,
      fallback: [{ engine: "zcode", model: "p2/nope" }, { engine: "zcode", model: "backup/ok" }]
    }), null);
    const attempts = recoveringRuntime.records.at(-1)!.attempts;
    assert.equal(attempts.length, 2, "must not advance to backup on obsolete HTTP 500");
    assert.equal(attempts[1]?.failure?.kind, "model-not-found");
    assert.deepEqual(attempts[1]?.classification, { class: "unclassified", rule: "zcode.model-not-found" });
  } finally {
    await recoveringRuntime.runtime.close();
  }
});

test("a stalled diagnostic listing reads an outage or recovery recorded by a concurrent call while it waited", { timeout: 5_000 }, async (t) => {
  // Concurrent outage: initial listing is readable; call 1's diagnostic listing stalls while call 2's completes with HTTP 500.
  const runner = new FakeZCodeRunner([
    failedRun(null, 'Unknown provider "gateway". Run zcode models to list usable models.'),
    failedRun(null, 'Unknown provider "gateway". Run zcode models to list usable models.'),
    finishedRun("sess_b1", "backup-1", "z-ai/glm-5.3-flash"),
    finishedRun("sess_b2", "backup-2", "z-ai/glm-5.3-flash")
  ]);
  const call1Stalled = Promise.withResolvers<void>();
  let modelReads = 0;
  const inspectOriginal = runner.inspect.bind(runner);
  t.mock.method(runner, "inspect", async (args: readonly string[], signal?: AbortSignal, timeoutMs?: number) => {
    if (args[0] === "models") {
      modelReads += 1;
      if (modelReads === 2) {
        call1Stalled.resolve();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) { resolve(); return; }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", durationMs: 1 };
      }
      if (modelReads === 3) {
        return {
          exitCode: 1, signal: null, stderr: "", durationMs: 1,
          stdout: JSON.stringify({
            models: LISTING.models.slice(3),
            listings: [{ provider: "gateway", status: "failed", reason: "HTTP 500" }]
          })
        };
      }
    }
    return inspectOriginal(args, signal, timeoutMs);
  });
  const { runtime, records } = runtimeWith(runner, { maxAttempts: 1 });
  try {
    const first = runtime.agent("one", {
      engine: "zcode", model: "gateway/gpt-6.2-sol", timeoutMs: 150,
      fallback: [{ engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" }]
    });
    await call1Stalled.promise;
    const second = runtime.agent("two", {
      engine: "zcode", model: "gateway/gpt-6.2-sol", timeoutMs: 150,
      fallback: [{ engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" }]
    });
    const [out1, out2] = await Promise.all([first, second]);
    assert.ok(out1 !== null && out2 !== null, `both calls must advance to fallback: got ${String(out1)}, ${String(out2)}`);
    const settled = records.filter((record) => record.status !== "in-progress");
    assert.equal(settled.length, 2);
    for (const record of settled) {
      assert.deepEqual(record.attempts[0]?.classification, { class: "availability", rule: "zcode.provider-internal-error" });
    }
  } finally {
    await runtime.close();
  }

  // Concurrent recovery: initial listing has HTTP 500; call 1's diagnostic listing stalls while call 2's completes cleanly.
  const recovering = new FakeZCodeRunner([
    failedRun(null, 'Unknown model "nope" for provider "gateway". Run zcode models to list usable models.'),
    failedRun(null, 'Unknown model "nope" for provider "gateway". Run zcode models to list usable models.')
  ], {
    models: JSON.stringify({ models: LISTING.models.slice(3), listings: [{ provider: "gateway", status: "failed", reason: "HTTP 500" }] }),
    modelsExit: 1
  });
  const recStalled = Promise.withResolvers<void>();
  let recReads = 0;
  const recInspect = recovering.inspect.bind(recovering);
  t.mock.method(recovering, "inspect", async (args: readonly string[], signal?: AbortSignal, timeoutMs?: number) => {
    if (args[0] === "models") {
      recReads += 1;
      if (recReads === 2) {
        recStalled.resolve();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) { resolve(); return; }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", durationMs: 1 };
      }
      if (recReads === 3) {
        return { exitCode: 0, signal: null, stderr: "", durationMs: 1, stdout: JSON.stringify(LISTING) };
      }
    }
    return recInspect(args, signal, timeoutMs);
  });
  const recRuntime = runtimeWith(recovering, { maxAttempts: 1 });
  try {
    const first = recRuntime.runtime.agent("one", {
      engine: "zcode", model: "gateway/nope", timeoutMs: 150,
      fallback: [{ engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" }]
    });
    await recStalled.promise;
    const second = recRuntime.runtime.agent("two", {
      engine: "zcode", model: "gateway/nope", timeoutMs: 150,
      fallback: [{ engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" }]
    });
    const [out1, out2] = await Promise.all([first, second]);
    assert.deepEqual([out1, out2], [null, null], "neither call advances fallback once recovery is observed");
    const settled = recRuntime.records.filter((record) => record.status !== "in-progress");
    assert.equal(settled.length, 2);
    for (const record of settled) {
      assert.equal(record.attempts[0]?.failure?.kind, "model-not-found");
      assert.deepEqual(record.attempts[0]?.classification, { class: "unclassified", rule: "zcode.model-not-found" });
    }
  } finally {
    await recRuntime.runtime.close();
  }
});

for (const inspecting of ["--help", "models"]) {
  test(`zcode ${inspecting} distinguishes a spawn refusal from another inspection error`, async (t) => {
    for (const fault of [
      new SubstrateRefusedError("fixture executable could not be started"),
      Object.assign(new Error("fixture inspection failed"), { code: "EIO", errno: -5, syscall: "read" })
    ]) {
      const runner = new FakeZCodeRunner([]);
      const inspect = runner.inspect.bind(runner);
      t.mock.method(runner, "inspect", async (args: readonly string[]) => {
        if (args[0] === inspecting) throw fault;
        return inspect(args);
      });
      const adapter = new ZCodeEngineAdapter({ runner });
      try {
        const invocation = adapter.createInvocation("never launch", { model: "gateway/gpt-6.2-sol" });
        await assert.rejects(invocation.runAttempt({ attempt: 1 }), (error: unknown) => {
          if (!(fault instanceof SubstrateRefusedError)) return error === fault;
          return error instanceof ZCodeSubstrateRefusedError && error.message.includes(fault.message);
        });
        assert.equal(runner.runs.length, 0);
      } finally {
        await adapter.close();
      }
    }
  });

  test(`closing the zcode adapter aborts a shared ${inspecting} inspection`, { timeout: 3_000 }, async (t) => {
    const runner = new FakeZCodeRunner([]);
    const started = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const inspect = runner.inspect.bind(runner);
    t.mock.method(runner, "inspect", async (args: readonly string[], signal: AbortSignal) => {
      if (args[0] !== inspecting) return inspect(args);
      signal.addEventListener("abort", () => stopped.resolve(), { once: true });
      started.resolve();
      await stopped.promise;
      return { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", durationMs: 1 };
    });
    const model = "gateway/gpt-6.2-sol";
    const adapter = new ZCodeEngineAdapter({ runner });
    const report = adapter.effortReport(model);
    const invocation = adapter.createInvocation("never launch", { model });
    const attempt = assert.rejects(invocation.runAttempt({ attempt: 1 }), EngineShutdownError);
    try {
      await started.promise;
      await adapter.close();
      await attempt;
      assert.equal(await report, null);
      assert.equal(runner.runs.length, 0);
      assert.deepEqual(runner.inspections, inspecting === "--help" ? [] : [["--help"]]);
    } finally {
      stopped.resolve();
      await adapter.close();
    }
  });
}

test("a ZCode without per-run model selection or a listing is refused before any worker spawns, naming what it lacks", async () => {
  const runner = new FakeZCodeRunner([], { help: UPSTREAM_HELP });
  const { runtime } = runtimeWith(runner);
  try {
    await assert.rejects(
      runtime.agent("work", { engine: "zcode", model: "gateway/gpt-6.2-sol" }),
      (error: unknown) => error instanceof ZCodeSubstrateRefusedError &&
        /lacks per-run model selection \(--provider, --model and --reasoning-level\) and a model listing \(zcode models\)/.test(error.message)
    );
    assert.equal(runner.runs.length, 0);
  } finally {
    await runtime.close();
  }
  const broken = new FakeZCodeRunner([], { models: "", modelsExit: 1 });
  const second = runtimeWith(broken);
  try {
    await assert.rejects(second.runtime.agent("work", { engine: "zcode", model: "gateway/gpt-6.2-sol" }),
      /model listing \(zcode models\) did not print the expected JSON: Error: no models/);
    assert.equal(broken.runs.length, 0);
  } finally {
    await second.runtime.close();
  }
});

/** zcode 0.17.1's listing when NanoGPT's timed out: the providers it read, and an exit of 1. */
const PARTIAL_LISTING = JSON.stringify({
  models: LISTING.models.filter((entry) => entry.provider === "gateway"),
  listings: [{ provider: "gateway", status: "read", models: 3 }, { provider: "nanogpt", status: "failed", reason: "Model listing timed out" }]
});

test("a listing that lacks one provider is read once and serves the whole run, retries included", async () => {
  const runner = new FakeZCodeRunner([
    finishedRun("sess_a", "one"),
    failedRun("sess_b", "The model stream ended early", { code: "model_request_failed", type: "model_error", message: "The model stream ended early" }),
    finishedRun("sess_c", "two")
  ], { models: PARTIAL_LISTING, modelsExit: 1 });
  const { runtime } = runtimeWith(runner);
  try {
    assert.equal(await runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6.2-sol", effort: "high" }), "one");
    assert.equal(await runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6.2-sol" }), "two");
    assert.deepEqual(runner.inspections, [["--help"], ["models"]]);
    assert.deepEqual(runner.runs.map((run) => run.reasoningLevel), ["high", "max", "max"]);
  } finally {
    await runtime.close();
  }
});

test("a call naming no effort for a model the listing lacks runs at the level zcode chooses among those the model serves", async () => {
  const refusal = 'Unsupported reasoning level "medium" for model "z-ai/glm-5.3-flash" from provider "nanogpt". Supported levels: disabled, enabled.';
  const runner = new FakeZCodeRunner([
    failedRun(null, refusal),
    finishedRun("sess_a", "answered", "z-ai/glm-5.3-flash"),
    finishedRun("sess_b", "again", "z-ai/glm-5.3-flash")
  ], { models: PARTIAL_LISTING, modelsExit: 1 });
  const { runtime, records } = runtimeWith(runner);
  try {
    assert.equal(await runtime.agent("go", { engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" }), "answered");
    const record = records.at(-1)!;
    assert.equal(record.status, "complete");
    assert.equal(record.attempts.length, 1);
    // The levels zcode named serve the rest of the run.
    assert.equal(await runtime.agent("go", { engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" }), "again");
    assert.deepEqual(runner.runs.map((run) => run.reasoningLevel), ["medium", "enabled", "enabled"]);
    assert.deepEqual(runner.inspections, [["--help"], ["models"]]);
  } finally {
    await runtime.close();
  }
  assert.deepEqual(supportedLevelsOfRefusal(`zcode run failed: ${refusal}`), ["disabled", "enabled"]);
  assert.equal(supportedLevelsOfRefusal('zcode run failed: Unknown model "x" for provider "nanogpt".'), null);
});

test("a held zcode session that named no effort keeps its first level, whatever a later listing or refusal says of its model", async () => {
  const sol = "gateway/gpt-6.2-sol";
  const glm = "nanogpt/z-ai/glm-5.3-flash";
  const runner = new FakeZCodeRunner([
    finishedRun("sess_sol", "one"),
    finishedRun("sess_glm", "one", "z-ai/glm-5.3-flash"),
    failedRun(null, 'Unknown model "nope" for provider "gateway". Run zcode models to list usable models.'),
    failedRun(null, 'Unsupported reasoning level "medium" for model "z-ai/glm-5.3-flash" from provider "nanogpt". Supported levels: disabled, enabled.'),
    finishedRun("sess_new", "new", "z-ai/glm-5.3-flash"),
    finishedRun("sess_sol", "two"),
    finishedRun("sess_glm", "two", "z-ai/glm-5.3-flash"),
    finishedRun("sess_fresh", "fresh")
  ], { models: PARTIAL_LISTING, modelsExit: 1 });
  // The listing read to learn why "nope" is unknown gives both models other levels.
  runner.modelsAfterRun = JSON.stringify({ models: [
    { provider: "gateway", model: "gpt-6.2-sol", reasoningLevels: ["low", "medium"] },
    { provider: "nanogpt", model: "z-ai/glm-5.3-flash", reasoningLevels: ["low", "high"] }
  ] });
  const { runtime } = runtimeWith(runner, { maxAttempts: 1 });
  try {
    const [first, second] = [sol, glm].map((model) => runtime.createWorkerSession({ engine: "zcode", model }));
    assert.equal(await first!.send("go"), "one");
    assert.equal(await second!.send("go"), "one");
    assert.equal(await runtime.agent("go", { engine: "zcode", model: "gateway/nope" }), null);
    assert.equal(await runtime.agent("go", { engine: "zcode", model: glm }), "new");
    assert.equal(await first!.send("again"), "two");
    assert.equal(await second!.send("again"), "two");
    assert.equal(await runtime.agent("go", { engine: "zcode", model: sol }), "fresh");
  } finally {
    await runtime.close();
  }
  assert.equal(runner.inspections.filter(([command]) => command === "models").length, 2);
  assert.deepEqual(runner.runs.filter((run) => run.model !== "nope").map((run) => [run.resume, run.reasoningLevel]), [
    [undefined, "max"], [undefined, "medium"], [undefined, "medium"], [undefined, "enabled"],
    ["sess_sol", "max"], ["sess_glm", "medium"], [undefined, "max"]
  ]);
});

test("a requested effort zcode refuses for a model the listing lacks is dropped, and zcode chooses among the levels the model serves", async () => {
  const runner = new FakeZCodeRunner([
    failedRun(null, 'Unsupported reasoning level "max" for model "z-ai/glm-5.3-flash" from provider "nanogpt". Supported levels: disabled, enabled.'),
    finishedRun("sess_default", "done")
  ], { models: PARTIAL_LISTING, modelsExit: 1 });
  const { runtime, records } = runtimeWith(runner);
  try {
    assert.equal(await runtime.agent("go", { engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash", effort: "max", maxAttempts: 1 }), "done");
    const record = records.at(-1);
    assert.deepEqual(record?.attempts.map(({ failure }) => failure?.kind), ["effort-rejected", undefined]);
    assert.deepEqual(record?.unhonouredOptions?.map(({ option, requested }) => [option, requested]), [["effort", "max"]]);
  } finally {
    await runtime.close();
  }
});

test("a zcode call without a provider-qualified model is refused before it spawns", async () => {
  const runner = new FakeZCodeRunner([]);
  const { runtime } = runtimeWith(runner);
  try {
    await assert.rejects(runtime.agent("work", { engine: "zcode" }), ZCodeModelRequiredError);
    await assert.rejects(runtime.agent("work", { engine: "zcode", model: "claude-opus-5-5" }), ZCodeModelRequiredError);
    assert.throws(() => validateEngineDefaults("zcode", { model: "claude-opus-5-5" }), ZCodeModelRequiredError);
    assert.equal(runner.runs.length, 0);
  } finally {
    await runtime.close();
  }
});

test("a zcode strip withholds the tools by name, and a lean start runs as usual", async () => {
  const runner = new FakeZCodeRunner([finishedRun("sess_a", "ok"), finishedRun("sess_b", "as usual")]);
  const { runtime, records } = runtimeWith(runner);
  try {
    await runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6.2-sol", strip: ["skills", "agents"] });
    assert.deepEqual(runner.runs[0]?.disallowedTools, ["Skill", "Agent", "CreateWorkflow"]);
    assert.equal(records.at(-1)?.strip?.enforcement.skills?.route, "config");
    assert.equal(await runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6.2-sol", lean: true }), "as usual");
    assert.deepEqual(records.at(-1)?.unhonouredOptions?.map(({ option }) => option), ["lean"]);
  } finally {
    await runtime.close();
  }
});

test("a strip zcode's CLI does not advertise the flag for is dropped and recorded, one-shot or held", async () => {
  const help = FORK_HELP.replace("--disallowed-tools ", "--disallowed-tools-extra ");
  const runner = new FakeZCodeRunner(["one", "two"].map((text) => finishedRun("sess_unstripped", text)), { help });
  const { runtime, records } = runtimeWith(runner);
  const target = { engine: "zcode", model: "gateway/gpt-6.2-sol" } as const;
  try {
    const ranWithout = (capability: string): void => {
      const record = records.at(-1);
      assert.deepEqual(record?.unhonouredOptions?.map(({ requested }) => requested), [[capability]]);
      assert.match(record?.unhonouredOptions?.[0]?.reason ?? "", /does not offer --disallowed-tools/);
      assert.deepEqual(record?.strip, { requested: [capability], enforcement: {} });
      assert.equal(record?.attempts.length, 1);
    };
    assert.equal(await runtime.agent("go", { ...target, strip: ["skills"] }), "one");
    ranWithout("skills");
    const session = runtime.createWorkerSession({ ...target, strip: ["agents"] });
    assert.equal(await session.send("go"), "two");
    ranWithout("agents");
    await session.close();
    assert.deepEqual(runner.runs.map(({ disallowedTools }) => disallowedTools ?? []), [[], []]);
  } finally {
    await runtime.close();
  }
});

test("a held zcode worker resumes its session on every later turn, and a retry corrects in-session", async () => {
  const runner = new FakeZCodeRunner([
    finishedRun("sess_held", "first answer"),
    finishedRun("sess_held", "not json"),
    finishedRun("sess_held", "{\"ok\": true}")
  ]);
  const { runtime } = runtimeWith(runner);
  try {
    const session = runtime.createWorkerSession({ engine: "zcode", model: "gateway/gpt-6.2-sol", effort: "low" });
    assert.equal(await session.send("first prompt"), "first answer");
    const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
    assert.deepEqual(await session.send("second prompt", { schema }), { ok: true });
    assert.deepEqual(runner.runs.map((run) => run.resume), [undefined, "sess_held", "sess_held"]);
    assert.ok(runner.runs[0]!.prompt.startsWith(WORKER_STANDING_INSTRUCTIONS));
    assert.equal(runner.runs[1]!.prompt, laterTurnPrompt({ task: "second prompt", schema }));
    assert.match(runner.runs[2]!.prompt, /^Your last final message was not valid JSON for the required schema\./);
    await session.close();
  } finally {
    await runtime.close();
  }
});

test("a held zcode session tells how full its context is by its own turn's last request", async () => {
  const request = (requestId: string, totalTokens: number, fields: object = {}, sessionId = "sess_held") => ({ type: "session.updated", sessionId,
    payload: { requestId, providerId: "gateway", modelId: "gpt-6.2-sol", durationMs: 4, usage: { ...USAGE, inputTokens: totalTokens - 30, totalTokens }, ...fields } });
  const runner = new FakeZCodeRunner([{ events: [
    { type: "turn.started", sessionId: "sess_held", payload: { turnNumber: 0 } },
    request("a", 20_000, { querySource: "main_turn" }), request("b", 31_000, { querySource: "main_turn" }),
    request("c", 4_000, { querySource: "subagent" }, "sess_child"), request("d", 900, { querySource: "session_title" }),
    { type: "result", sessionId: "sess_held", response: "ok", outcome: "finished", usage: USAGE }
  ] }]);
  const { runtime } = runtimeWith(runner);
  try {
    const session = runtime.createWorkerSession({ engine: "zcode", model: "gateway/gpt-6.2-sol" });
    assert.equal(await session.send("go"), "ok");
    assert.deepEqual([session.contextTokens, session.contextWindow], [31_000, 500_000]);
  } finally {
    await runtime.close();
  }
});

/** A `/compact` run on a held session as zcode 0.17.1 streams it, which ends as a success whether or not it compacted. */
function compactionRun(response: string, boundaryId?: string): ScriptedRun {
  const sessionId = "sess_held";
  const usage = { ...USAGE, inputTokens: 3_000, outputTokens: 400, totalTokens: 3_400 };
  return { events: [
    { type: "turn.started", sessionId, payload: { turnNumber: 1 } },
    ...(boundaryId === undefined ? [] : [
      { type: "session.updated", sessionId, payload: { requestId: boundaryId, providerId: "gateway", modelId: "gpt-6.2-sol", querySource: "compact", durationMs: 9, usage } },
      { type: "session.updated", sessionId, payload: { boundaryId, trigger: "manual", preCompactTokenCount: 9_000, postCompactTokenCount: 2_000 } },
      { type: "session.updated", sessionId, payload: { boundaryId, trigger: "manual", status: "completed" } }
    ]),
    { type: "turn.completed", sessionId, payload: { response, resultType: "success" } },
    { type: "result", sessionId, response, outcome: "finished", ...(boundaryId === undefined ? {} : { usage }) }
  ] };
}

test("a held zcode session compacts when asked, and one zcode compacts by itself is recorded with it", async () => {
  const request = (requestId: string, totalTokens: number) => ({ type: "session.updated", sessionId: "sess_held",
    payload: { requestId, providerId: "gateway", modelId: "gpt-6.2-sol", querySource: "main_turn", durationMs: 4, usage: { ...USAGE, inputTokens: totalTokens - 30, totalTokens } } });
  const turn = (response: string, ...events: object[]): ScriptedRun => ({ events: [
    { type: "turn.started", sessionId: "sess_held", payload: { turnNumber: 0 } }, ...events as JsonObject[],
    { type: "result", sessionId: "sess_held", response, outcome: "finished", usage: USAGE }
  ] });
  const runner = new FakeZCodeRunner([
    turn("one", request("a", 60_000)), compactionRun("Compacted", "cmp-1"),
    turn("two", request("b", 9_000), request("c", 70_000), { type: "session.updated", sessionId: "sess_held", payload: { boundaryId: "cmp-2", trigger: "auto" } }, request("d", 11_000)),
    compactionRun("Not enough messages to compact."), failedRun("sess_held", "the provider is overloaded")
  ]);
  const { runtime, records } = runtimeWith(runner);
  const sessionEvents: SessionEventRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: async () => undefined, recordAttemptEnd: async () => undefined,
    recordAgent: async (record: RuntimeAgentRecord) => { if (record.status !== "in-progress") records.push(structuredClone(record)); },
    recordSessionEvent: async (event: SessionEventRecord) => { sessionEvents.push(event); }
  } as unknown as RunRecordWriter);
  try {
    const session = runtime.createWorkerSession({ engine: "zcode", model: "gateway/gpt-6.2-sol", compaction: { atTokens: 50_000, prompt: "Keep the plan." } });
    assert.equal(await session.send("go"), "one");
    const spent = runtime.budget.spent("zcode");
    assert.equal(await session.compact("the plan\nand its open questions"), true);
    assert.deepEqual([runner.runs[1]!.prompt, runner.runs[1]!.resume], ["/compact the plan\nand its open questions", "sess_held"]);
    assert.equal(session.contextTokens, null);
    assert.equal(runtime.budget.spent("zcode") - spent, 3_400, "the summary is paid for");
    assert.equal(await session.send("on"), "two");
    assert.equal(session.contextTokens, 11_000);
    assert.equal(await session.compact(), false);
    assert.equal(runner.runs[3]!.prompt, "/compact");
    assert.equal(session.contextTokens, 11_000);
    assert.equal(await session.compact(), false);
    assert.equal(await session.compact("x".repeat(200_000)), false);
    assert.equal(runner.runs.length, 5, "a focus zcode could not be handed starts no run");
    assert.deepEqual(sessionEvents.flatMap((event) => event.event === "compacted" ? [[event.trigger, event.tokensBefore, event.tokensAfter]] : []),
      [["requested", 60_000, null], ["automatic", 70_000, null]]);
    for (const { unhonouredOptions } of records) {
      assert.deepEqual(unhonouredOptions?.map(({ option }) => option), ["compaction.atTokens", "compaction.prompt"]);
    }
    const failures = records.map(({ attempts }) => attempts.at(-1)?.failure?.message ?? null);
    assert.deepEqual(failures.slice(0, 3), [null, null, null]);
    assert.match(failures[3]!, /it said: Not enough messages to compact/);
    assert.match(failures[4]!, /the provider is overloaded/);
    assert.match(failures[5]!, /the focus is too long/);
  } finally {
    await runtime.close();
  }
});

test("a held zcode retry includes the task when the CLI failed before accepting that turn", async () => {
  const runner = new FakeZCodeRunner([
    finishedRun("sess_held", "first answer"),
    failedRun("sess_held", "could not open the working directory"),
    finishedRun("sess_held", '{"ok": true}')
  ]);
  const { runtime } = runtimeWith(runner);
  try {
    const session = runtime.createWorkerSession({ engine: "zcode", model: "gateway/gpt-6.2-sol" });
    assert.equal(await session.send("first prompt"), "first answer");
    const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
    assert.deepEqual(await session.send("second prompt", { schema }), { ok: true });
    assert.deepEqual(runner.runs.map((run) => run.resume), [undefined, "sess_held", "sess_held"]);
    const task = laterTurnPrompt({ task: "second prompt", schema });
    assert.equal(runner.runs[1]!.prompt, task);
    assert.equal(runner.runs[2]!.prompt, task);
    await session.close();
  } finally {
    await runtime.close();
  }
});

test("a held zcode retry includes the task until a run of that turn has made a model request", async () => {
  const started = { type: "turn.started", sessionId: "sess_held", payload: { turnNumber: 0 } };
  // zcode announces the turn before its prompt hooks run and the prompt is stored.
  const killed: ScriptedRun = { exitCode: null, signal: "SIGKILL", events: [started] };
  // A prompt hook that blocks the turn ends it as finished, its reason in the answer's place.
  const blocked: ScriptedRun = { events: [started, { type: "result", sessionId: "sess_held", response: "Prompt blocked", outcome: "finished" }] };
  for (const unsent of [killed, blocked]) {
    for (const position of ["opening", "follow-up"] as const) {
      const runner = new FakeZCodeRunner([
        ...(position === "opening" ? [] : [finishedRun("sess_held", "first answer")]), unsent, finishedRun("sess_held", '{"ok": true}')
      ]);
      const { runtime } = runtimeWith(runner);
      try {
        const session = runtime.createWorkerSession({ engine: "zcode", model: "gateway/gpt-6.2-sol" });
        if (position === "follow-up") assert.equal(await session.send("first prompt"), "first answer");
        const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
        assert.deepEqual(await session.send("TASKMARK", { schema }), { ok: true });
        assert.equal(runner.runs.at(-1)!.prompt, position === "opening"
          ? openingPrompt({ task: "TASKMARK", schema })
          : laterTurnPrompt({ task: "TASKMARK", schema }));
        await session.close();
      } finally {
        await runtime.close();
      }
    }
  }
});

test("a held zcode retry sends only the correction after a failed turn reached the model in the same session", async () => {
  const failed = failedRun("sess_held", "provider failed mid-turn");
  failed.events.unshift({ type: "turn.started", sessionId: "sess_held", payload: { turnNumber: 1 } },
    { type: "session.updated", sessionId: "sess_held", payload: { requestId: "req-1", providerId: "gateway", modelId: "gpt-6.2-sol" } });
  const runner = new FakeZCodeRunner([
    finishedRun("sess_held", "first answer"),
    failed,
    finishedRun("sess_held", "second answer")
  ]);
  const { runtime } = runtimeWith(runner);
  try {
    const session = runtime.createWorkerSession({ engine: "zcode", model: "gateway/gpt-6.2-sol" });
    assert.equal(await session.send("first prompt"), "first answer");
    assert.equal(await session.send("second prompt"), "second answer");
    assert.deepEqual(runner.runs.map((run) => run.resume), [undefined, "sess_held", "sess_held"]);
    assert.equal(runner.runs[1]!.prompt, laterTurnPrompt({ task: "second prompt" }));
    assert.equal(runner.runs[2]!.prompt, "Your last turn did not complete. Please complete the task and output your final answer now.");
    await session.close();
  } finally {
    await runtime.close();
  }
});

test("a held zcode retry resends an opening task whose only delivery was in a different session", async () => {
  const failed = failedRun(null, "session id was missing");
  failed.events.unshift({ type: "turn.started", payload: { turnNumber: 0 } },
    { type: "session.updated", payload: { requestId: "req-1", providerId: "gateway", modelId: "gpt-6.2-sol" } });
  const runner = new FakeZCodeRunner([
    failed,
    failedRun("sess_new", "could not open the working directory"),
    finishedRun("sess_new", "ok")
  ]);
  const { runtime } = runtimeWith(runner);
  try {
    const session = runtime.createWorkerSession({ engine: "zcode", model: "gateway/gpt-6.2-sol" });
    assert.equal(await session.send("opening task"), "ok");
    assert.deepEqual(runner.runs.map((run) => run.resume), [undefined, undefined, "sess_new"]);
    for (const retry of runner.runs.slice(1)) {
      assert.ok(retry.prompt.startsWith(WORKER_STANDING_INSTRUCTIONS));
      assert.ok(retry.prompt.endsWith("Task:\nopening task"));
    }
    assert.equal(runner.runs[2]!.prompt, runner.runs[0]!.prompt);
    await session.close();
  } finally {
    await runtime.close();
  }
});

test("a held zcode retry delivers the opening instructions if only the session was created", async () => {
  const runner = new FakeZCodeRunner([
    failedRun("sess_new", "could not open the working directory"),
    finishedRun("sess_new", "ok")
  ]);
  const { runtime } = runtimeWith(runner);
  try {
    const session = runtime.createWorkerSession({ engine: "zcode", model: "gateway/gpt-6.2-sol" });
    assert.equal(await session.send("first prompt"), "ok");
    assert.equal(runner.runs[1]!.resume, "sess_new");
    assert.ok(runner.runs[1]!.prompt.startsWith(WORKER_STANDING_INSTRUCTIONS));
    assert.ok(runner.runs[1]!.prompt.endsWith("Task:\nfirst prompt"));
    await session.close();
  } finally {
    await runtime.close();
  }
});

test("a held zcode session zcode no longer finds is lost, and later turns submit nothing", async () => {
  const runner = new FakeZCodeRunner([
    finishedRun("sess_gone", "first answer"),
    failedRun("sess_gone", "Session not found: sess_gone")
  ]);
  const { runtime, records } = runtimeWith(runner);
  try {
    const session = runtime.createWorkerSession({ engine: "zcode", model: "gateway/gpt-6.2-sol" });
    assert.equal(await session.send("first"), "first answer");
    assert.equal(await session.send("second"), null);
    assert.equal(session.lost, true);
    assert.equal(records.at(-1)?.attempts.length, 1);
    assert.equal(records.at(-1)?.attempts[0]?.failure?.kind, "session-lost");
    assert.equal(await session.send("third"), null);
    assert.equal(runner.runs.length, 2);
    await session.close();
  } finally {
    await runtime.close();
  }
});

test("a held zcode worker is marked stale at its provider's threshold, and unmarked where its provider has none", async () => {
  const runner = new FakeZCodeRunner([]);
  const { runtime } = runtimeWith(runner, { stale: { gateway: 90_000 } });
  try {
    const gateway = runtime.createWorkerSession({ engine: "zcode", model: "gateway/gpt-6.2-sol" });
    const nanogpt = runtime.createWorkerSession({ engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" });
    assert.equal(gateway.staleAfterMs, 90_000);
    assert.equal(nanogpt.staleAfterMs, null);
    assert.equal(nanogpt.stale, false);
    await gateway.close();
    await nanogpt.close();
  } finally {
    await runtime.close();
  }
});

test("zcode's streamed text arms the whitespace bound and its tool and reasoning events reset it", () => {
  const observed: string[] = [];
  const whitespace = {
    observeText: (text: string) => observed.push(`text:${JSON.stringify(text)}`),
    observeActivity: () => observed.push("activity")
  } as unknown as WhitespaceStream;
  const line = (event: unknown) => watchZCodeLine(JSON.stringify(event), whitespace);
  line({ type: "model.streaming", payload: { kind: "text_delta", delta: "\n\n" } });
  line({ type: "model.streaming", payload: { kind: "reasoning_delta", delta: "thinking" } });
  line({ type: "model.streaming", payload: { kind: "tool_input_delta", delta: "{" } });
  line({ type: "tool.updated", payload: { kind: "started" } });
  line({ type: "session.updated", payload: {} });
  watchZCodeLine("not json", whitespace);
  assert.deepEqual(observed, ['text:"\\n\\n"', "activity", "activity", "activity"]);
  assert.ok(new WhitespaceStream(Date.now()) instanceof WhitespaceStream);
});

test("a zcode attempt's events reach the archive as they stream, and the settled transcript is that file", async () => {
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-zcode-archive-"));
  const live = finishedRun("sess_live", "pong");
  let streamed: string[] = [];
  const held: { writer?: RunRecordWriter } = {};
  live.during = async () => {
    // The run has streamed every line and not yet settled.
    const liveFile = path.join(held.writer!.archiveDir, "agents/000001/attempt-001-1-transcript.zcode.jsonl");
    for (let tries = 0; tries < 200 && streamed.length < 7; tries += 1) {
      streamed = (await readFile(liveFile, "utf8").catch(() => "")).trim().split("\n").filter((line) => line.length > 0);
      if (streamed.length < 7) await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const runner = new FakeZCodeRunner([live]);
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new ZCodeEngineAdapter({ cwd: store, runner })]),
    cwd: store,
    defaultMaxAttempts: 1
  });
  const writer = held.writer = await RunRecordWriter.start({
    storeDir: store,
    cwd: store,
    runUuid: "run-zcode-transcript",
    workflowPath: path.join(store, "workflow.js"),
    workflowSource: "export const meta = { name: 'zcode-transcript' };\n",
    args: [],
    cliFlags: { jsonArgs: false }
  });
  runtime.setRunRecorder(writer);
  try {
    assert.equal(await runtime.agent("Reply pong", { engine: "zcode", model: "gateway/gpt-6.2-sol" }), "pong");
    assert.equal(streamed.length, 7, "every streamed line was in the archive before the call settled");
    const agent = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8")) as {
      transcripts: Array<{ path: string; source: string; session_id: string | null }>;
    };
    assert.deepEqual(agent.transcripts.map((transcript) => [transcript.path, transcript.source, transcript.session_id]), [
      ["agents/000001/attempt-001-1-transcript.zcode.jsonl", "zcode --output-format stream-json", "sess_live"]
    ]);
    const lines = (await readFile(path.join(writer.archiveDir, agent.transcripts[0]!.path), "utf8")).trim().split("\n");
    assert.equal(lines.length, 7);
    assert.equal((JSON.parse(lines.at(-1)!) as { type: string }).type, "result");
  } finally {
    await runtime.close();
    await rm(store, { recursive: true, force: true });
  }
});

test("an attempt whose guessed level zcode refused records both runs: the archived transcript holds the refused one, and the duration is the whole attempt's", async () => {
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-zcode-relaunch-"));
  const refusal = 'Unsupported reasoning level "medium" for model "z-ai/glm-5.3-flash" from provider "nanogpt". Supported levels: disabled, enabled.';
  const refused = failedRun("sess_refused", refusal);
  const answered = finishedRun("sess_a", "answered", "z-ai/glm-5.3-flash");
  const runner = new FakeZCodeRunner([refused, answered], { models: PARTIAL_LISTING, modelsExit: 1 });
  const records: RuntimeAgentRecord[] = [];
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new ZCodeEngineAdapter({ cwd: store, runner })]),
    cwd: store,
    defaultMaxAttempts: 1
  });
  const writer = await RunRecordWriter.start({
    storeDir: store,
    cwd: store,
    runUuid: "run-zcode-relaunch",
    workflowPath: path.join(store, "workflow.js"),
    workflowSource: "export const meta = { name: 'zcode-relaunch' };\n",
    args: [],
    cliFlags: { jsonArgs: false }
  });
  const recordAgent = writer.recordAgent.bind(writer);
  writer.recordAgent = async (record: RuntimeAgentRecord) => {
    records.push(structuredClone(record));
    await recordAgent(record);
  };
  runtime.setRunRecorder(writer);
  try {
    assert.equal(await runtime.agent("go", { engine: "zcode", model: "nanogpt/z-ai/glm-5.3-flash" }), "answered");
    assert.deepEqual(runner.runs.map((run) => run.reasoningLevel), ["medium", "enabled"]);
    const attempt = records.at(-1)!.attempts[0]!;
    // Each scripted run reports 7 ms.
    assert.equal(attempt.durationMs, 14);
    const agent = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8")) as {
      transcripts: Array<{ path: string; session_id: string | null }>;
    };
    assert.deepEqual(agent.transcripts.map((transcript) => [transcript.path, transcript.session_id]), [
      ["agents/000001/attempt-001-1-transcript.zcode.jsonl", "sess_a"]
    ]);
    const lines = (await readFile(path.join(writer.archiveDir, agent.transcripts[0]!.path), "utf8")).trim().split("\n")
      .map((line) => JSON.parse(line) as { type: string; sessionId?: string });
    assert.deepEqual(lines.map((line) => [line.type, line.sessionId]), [
      ...refused.events.map((event) => [(event as { type: string }).type, "sess_refused"]),
      ...answered.events.map((event) => [(event as { type: string }).type, "sess_a"])
    ]);
  } finally {
    await runtime.close();
    await rm(store, { recursive: true, force: true });
  }
});

test("the effort a request's start reports stays on the record through its completion", async () => {
  const run = finishedRun("sess_e", "ok");
  const start = run.events[1] as { payload: { modelCall: { reasoning: { effectiveLevel: string } } } };
  start.payload.modelCall.reasoning.effectiveLevel = "high";
  // A second request of the same model reports its level as unknown.
  const second = { type: "session.updated", sessionId: "sess_e", payload: { requestId: "req-2", providerId: "gateway", modelId: "gpt-6.2-sol",
    modelCall: { reasoning: { requestedLevel: "high", effectiveLevel: "unknown" } } } };
  run.events.splice(5, 0, second);
  const runner = new FakeZCodeRunner([run]);
  const { runtime, records } = runtimeWith(runner);
  try {
    await runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6.2-sol", effort: "high" });
    const record = records.at(-1)!;
    assert.equal(record.resolvedEffort, "high");
    assert.equal(record.attempts[0]?.resolvedEffort, "high");
  } finally {
    await runtime.close();
  }
});

test("a zcode target with no model, or one naming no provider, is refused by the lookup, by agent() and in a chain before any worker spawns", async () => {
  const runner = new FakeZCodeRunner([]);
  const { runtime } = runtimeWith(runner);
  try {
    assert.throws(() => runtime.lookupDispatch({ engine: "zcode" }), ZCodeModelRequiredError);
    assert.throws(() => runtime.lookupDispatch({ engine: "zcode", model: "gpt-6.2-sol" }), ZCodeModelRequiredError);
    assert.throws(() => runtime.lookupDispatch({ engine: "zcode", model: "gateway/gpt-6.2-sol", fallback: [{ engine: "zcode", model: "opus" }] }),
      ZCodeModelRequiredError);
    await assert.rejects(runtime.agent("work", {
      engine: "zcode", model: "gateway/gpt-6.2-sol", fallback: [{ engine: "zcode", model: "claude-opus-5-5" }]
    }), ZCodeModelRequiredError);
    assert.throws(() => runtime.createWorkerSession({ engine: "zcode", model: "gpt-6.2-sol" }), ZCodeModelRequiredError);
    assert.equal(runner.runs.length, 0);
    assert.deepEqual(runner.inspections, []);
  } finally {
    await runtime.close();
  }
});

test("a credential zcode reports missing or rejected is an authentication failure naming the step that mends it", () => {
  for (const turnError of [{ code: "model_request_failed", reason: "auth_failed" }, { code: "model_request_auth_missing", reason: null }]) {
    const evidence = {
      engine: "zcode" as const,
      failure: { kind: "zcode-run-error", message: "zcode run failed: Unauthorized" },
      appServerDiagnostic: null,
      diagnostics: { zcode: { turn_error: turnError } } as JsonObject
    };
    const failure = diagnoseAttemptFailure(evidence);
    assert.equal(failure.kind, "authentication-failure");
    assert.match(failure.message, /^zcode authentication failed\. Configure the provider's credentials in ZCode .* Engine diagnostic: zcode run failed: Unauthorized$/);
    assert.deepEqual(classifyAttemptFailure({ ...evidence, failure }), { class: "availability", rule: "zcode.authentication-failure" });
  }
});

/** The bytes `--prompt=<text>` takes as one argument, its terminating NUL included. */
const argumentBytes = (text: string): number => Buffer.byteLength(`--prompt=${text}`, "utf8") + 1;

/** The task file an attempt's diagnostics name, or undefined where its task went whole. */
const zcodeTaskFile = (record: RuntimeAgentRecord | undefined, attempt = 0): { path: string; bytes: number } | undefined =>
  (record?.attempts[attempt]?.diagnostics as { zcode?: { task_file?: { path: string; bytes: number } } } | undefined)?.zcode?.task_file;

test("a zcode task too long for one command-line argument goes to the worker as a file the prompt names, and the file goes when the run ends", async () => {
  // A run takes `--prompt=<text>` as one argument of at most 131072 bytes.
  const room = 131_072 - argumentBytes(openingPrompt({ task: "" }));
  const fits = "x".repeat(room);
  const long = `${"x".repeat(room)}\u20ac`;
  const runner = new FakeZCodeRunner([finishedRun("sess_w", "whole"), finishedRun("sess_f", "filed")]);
  const { runtime, records } = runtimeWith(runner);
  let taskFile: { path: string; bytes: number } | undefined;
  try {
    assert.equal(await runtime.agent(fits, { engine: "zcode", model: "gateway/gpt-6.2-sol" }), "whole");
    assert.equal(runner.runs[0]!.prompt, openingPrompt({ task: fits }));
    assert.equal(zcodeTaskFile(records.at(-1)), undefined, "a task that fits goes whole");

    assert.equal(await runtime.agent(long, { engine: "zcode", model: "gateway/gpt-6.2-sol" }), "filed");
    taskFile = zcodeTaskFile(records.at(-1));
    assert.ok(taskFile !== undefined, "the attempt's diagnostics name the task file");
    assert.equal(taskFile.bytes, Buffer.byteLength(long, "utf8"));
    assert.equal(await readFile(taskFile.path, "utf8"), long);
    assert.equal(runner.runs[1]!.prompt, openingPrompt({ task: taskFilePointer(taskFile.path) }));
    assert.equal(records.at(-1)!.prompt, long, "the call's record holds the whole task");
  } finally {
    await runtime.close();
  }
  await assert.rejects(stat(taskFile.path), { code: "ENOENT" });
});

test("a zcode call is refused before any worker spawns only where its schema alone passes the argument bound", async () => {
  assert.doesNotThrow(() => assertZCodePromptFits("x".repeat(1_000_000), undefined));
  const schema = { type: "string", description: "x".repeat(130 * 1024) };
  assert.throws(() => assertZCodePromptFits("go", schema),
    (error: unknown) => error instanceof AgentPromptRejectedError &&
      /131072 bytes \(128 KiB\).*goes to the worker as a file.*schema is \d+ bytes/.test(error.message));
  const runner = new FakeZCodeRunner([]);
  const { runtime } = runtimeWith(runner);
  try {
    await assert.rejects(runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6.2-sol", schema }), AgentPromptRejectedError);
    const session = runtime.createWorkerSession({ engine: "zcode", model: "gateway/gpt-6.2-sol" });
    await assert.rejects(session.send("go", { schema }), AgentPromptRejectedError);
    await session.close();
    assert.equal(runner.runs.length, 0);
  } finally {
    await runtime.close();
  }
});

test("a zcode call is admitted to the byte with room for the task file's real path, not a worst-case path", async () => {
  const pointer = taskFilePointer(taskFilePathOfLength());
  const base = argumentBytes(openingPrompt({
    task: pointer, schema: { type: "string", description: "" }, previousFailure: { kind: "agy-background-silence", message: `${"\uFFFF".repeat(2_000)}…` }
  }));
  const fitting = { type: "string", description: "x".repeat(131_072 - base) };
  const long = "y".repeat(140_000);
  assert.doesNotThrow(() => assertZCodePromptFits(long, fitting));
  assert.throws(() => assertZCodePromptFits(long, { ...fitting, description: `${fitting.description}x` }), AgentPromptRejectedError);
  const runner = new FakeZCodeRunner([finishedRun("sess_s", "\"ok\"")]);
  const { runtime, records } = runtimeWith(runner, { maxAttempts: 1 });
  try {
    assert.equal(await runtime.agent(long, { engine: "zcode", model: "gateway/gpt-6.2-sol", schema: fitting }), "ok");
    assert.ok(zcodeTaskFile(records.at(-1)) !== undefined, "its task went by file");
    assert.equal(runner.runs[0]!.prompt.endsWith(`\nTask:\n${taskFilePointer(zcodeTaskFile(records.at(-1))!.path)}`), true);
  } finally {
    await runtime.close();
  }
});

test("a zcode retry and a held session's later turn point at the task's one file, and a correction stays in the session", async () => {
  const long = "y".repeat(140_000);
  const runner = new FakeZCodeRunner([
    failedRun("sess_a", "the model stream ended early"), finishedRun("sess_b", "first"),
    finishedRun("sess_c", "opened"), finishedRun("sess_c", "later")
  ]);
  const { runtime, records } = runtimeWith(runner);
  try {
    assert.equal(await runtime.agent(long, { engine: "zcode", model: "gateway/gpt-6.2-sol" }), "first");
    const [first, retry] = [zcodeTaskFile(records.at(-1), 0), zcodeTaskFile(records.at(-1), 1)];
    assert.ok(first !== undefined && retry !== undefined);
    assert.equal(retry.path, first.path, "the retry points at the file already written");
    assert.ok(runner.runs[1]!.prompt.endsWith(`\nTask:\n${taskFilePointer(first.path)}`), "the retry's task is the pointer");

    const session = runtime.createWorkerSession({ engine: "zcode", model: "gateway/gpt-6.2-sol" });
    assert.equal(await session.send("short"), "opened");
    assert.equal(await session.send(long), "later");
    assert.equal(runner.runs[3]!.prompt, laterTurnPrompt({ task: taskFilePointer(first.path) }));
    assert.equal(runner.runs[3]!.resume, "sess_c");
    await session.close();
  } finally {
    await runtime.close();
  }
});

test("a zcode retry repeats at most 2000 characters of a failure the worker can mend, in the words every engine's worker is given", async () => {
  const schema = { enum: ["y".repeat(5_000)] };
  const runner = new FakeZCodeRunner([finishedRun("sess_a", '"no"'), finishedRun("sess_b", JSON.stringify(schema.enum[0]))]);
  const { runtime, records } = runtimeWith(runner);
  try {
    assert.equal(await runtime.agent("work", { engine: "zcode", model: "gateway/gpt-6.2-sol", schema }), schema.enum[0]);
    const failure = records.at(-1)!.attempts[0]!.failure!;
    assert.ok(failure.message.length > 2_000);
    assert.equal(runner.runs[1]!.prompt, openingPrompt({
      task: "work", schema,
      previousFailure: { kind: failure.kind, message: `${failure.message.slice(0, 2_000)}…` }
    }));
  } finally {
    await runtime.close();
  }
});

test("a zcode turn that streams only whitespace, or passes its deadline, spends an attempt and keeps its text", async () => {
  for (const ending of ["whitespace", "deadline"] as const) {
    const cut = finishedRun("sess_w", "   \n\n  ");
    const runner = new FakeZCodeRunner([
      { events: cut.events.slice(0, 3), exitCode: null, signal: "SIGTERM",
        ...(ending === "whitespace" ? { whitespaceLimitReached: true } : { deadlineExpired: true }) },
      finishedRun("sess_x", "recovered")
    ]);
    const { runtime, records } = runtimeWith(runner);
    try {
      assert.equal(await runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6.2-sol", timeoutMs: 60_000 }), "recovered");
      const failed = records.at(-1)!.attempts[0]!;
      assert.equal(failed.failure?.kind, ending === "whitespace" ? "WhitespaceStreamError" : "TurnTimeoutError", ending);
      assert.equal(failed.rawOutput, "   ", ending);
      assert.deepEqual(records.at(-1)!.attempts.map(({ transcripts }) => transcripts[0]?.partial === true), [true, false], ending);
      assert.equal(records.at(-1)!.attempts.length, 2);
    } finally {
      await runtime.close();
    }
  }
});

test("a zcode transcript is partial unless the worker finished its turn, whatever then became of the process", async () => {
  const { events } = finishedRun("sess_e", "Done.");
  const [completed, result] = [events.at(-2)!, events.at(-1)!];
  const reply = (stopReason: string, querySource = "main_turn") =>
    ({ type: "session.updated", sessionId: "sess_e", payload: { querySource, stopReason, content: "Done.", toolCallCount: 0 } });
  const turn = (type: string, payload: object, sessionId = "sess_e") => ({ type, sessionId, payload });
  const begun = events.slice(0, -2);
  const killed = { exitCode: null, signal: "SIGKILL" } as const;
  for (const [name, run, partial] of [
    ["finished", { events: [...begun, reply("stop"), completed, result] }, false],
    ["stopped by a filter", { events: [...begun, reply("content-filter"), completed, result] }, true],
    ["went on after the output limit", { events: [...begun, reply("length"), reply("stop"), completed, result] }, false],
    ["finished before another request was cut", { events: [...begun, reply("stop"), reply("length", "session_title"), completed, result] }, false],
    ["ran out of output", { events: [...begun, reply("length"), { ...result, outcome: "failed", error: "exceeded the output token maximum" }], exitCode: 1 }, true],
    ["was killed after its turn", { events: [...begun, reply("stop"), completed], ...killed }, false],
    ["passed its deadline after its turn", { events: [...begun, reply("stop"), completed], ...killed, deadlineExpired: true }, false],
    ["was killed in a turn background work opened", { events: [...begun, reply("stop"), completed, turn("turn.started", {})], ...killed }, true],
    ["was killed while only a subagent had finished", { events: [...begun, turn("turn.completed", { resultType: "success" }, "sess_sub")], ...killed }, true],
    ["was cancelled", { events: [...begun, turn("turn.completed", { resultType: "cancelled" })], ...killed }, true]
  ] as const) {
    const { runtime, records } = runtimeWith(new FakeZCodeRunner([{ ...run, events: [...run.events] }]), { maxAttempts: 1 });
    try {
      await runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6.2-sol", timeoutMs: 60_000 }).catch(() => null);
      assert.equal(records.at(-1)!.attempts[0]!.transcripts[0]?.partial === true, partial, name);
    } finally {
      await runtime.close();
    }
  }
});

test("a killed zcode attempt keeps the text it had streamed", async () => {
  const killed = finishedRun("sess_k", "partial answer");
  const runner = new FakeZCodeRunner([{ events: killed.events.slice(0, 3), exitCode: null, signal: "SIGKILL" }]);
  const { runtime, records } = runtimeWith(runner, { maxAttempts: 1 });
  try {
    await runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6.2-sol" }).catch(() => null);
    const attempt = records.at(-1)!.attempts[0]!;
    assert.equal(attempt.failure?.kind, "zcode-worker-lost");
    assert.equal(attempt.rawOutput, "par");
    assert.equal(attempt.transcripts[0]?.partial, true);
  } finally {
    await runtime.close();
  }
});

test("a zcode strip of agents is recorded as enforced, as one of skills is", async () => {
  const runner = new FakeZCodeRunner([finishedRun("sess_s", "ok")]);
  const { runtime, records } = runtimeWith(runner);
  try {
    await runtime.agent("go", { engine: "zcode", model: "gateway/gpt-6.2-sol", strip: ["agents"] });
    assert.deepEqual(runner.runs[0]?.disallowedTools, ["Agent", "CreateWorkflow"]);
    assert.equal(records.at(-1)?.strip?.enforcement.agents?.route, "config");
  } finally {
    await runtime.close();
  }
});

test("a held session's creating turn is refused before it starts when a zcode fallback could not be given its schema", async () => {
  /** A Codex stand-in that holds sessions and records whether one was ever created. */
  class SessionEngine extends ChainEngine {
    sessions = 0;
    createSession(): never {
      this.sessions += 1;
      throw new Error("the creating turn started");
    }
  }
  const codex = new SessionEngine("codex", []);
  const runner = new FakeZCodeRunner([]);
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([codex, new ZCodeEngineAdapter({ cwd: "/fake/repo", runner })]),
    cwd: "/fake/repo",
    defaultMaxAttempts: 1
  });
  try {
    const session = runtime.createWorkerSession({
      engine: "codex", model: "gpt-6.2-sol", fallback: [{ engine: "zcode", model: "gateway/claude-haiku-5-5" }]
    });
    await assert.rejects(session.send("go", { schema: { type: "string", description: "x".repeat(140_000) } }), AgentPromptRejectedError);
    assert.equal(codex.sessions, 0);
    assert.equal(runner.runs.length, 0);
    await session.close();
  } finally {
    await runtime.close();
  }
});
