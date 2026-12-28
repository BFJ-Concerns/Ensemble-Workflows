import assert from "node:assert/strict";
import { ChildProcess, execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, openSync } from "node:fs";
import { appendFile, chmod, link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";

import { AcpClient } from "../../src/acp-client.js";
import { agyConversationRecordPath } from "../../src/agy-conversation-record.js";
import { AGY_MESSAGE_BYTES, AgyEngineAdapter, assertAgyPromptFits } from "../../src/agy-engine.js";
import { CommandContainment, type CommandStop } from "../../src/contained-command.js";
import { DispatchRemap } from "../../src/dispatch-remap.js";
import { EngineRegistry, type EngineAdapter, type EngineAttemptResult, type PreviousAttemptFailure } from "../../src/engines.js";
import { AgentPromptRejectedError, AgyProviderUnreachableError, AgySubstrateRefusedError, CapabilityStripUnsupportedError, EngineShutdownError, InvalidAgentOptionValueError, TurnTimeoutError, WhitespaceStreamError, failedTurnResultOf } from "../../src/errors.js";
import { assertValidFallbackOption } from "../../src/engine-option-validation.js";
import { parallel } from "../../src/hooks.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { summariseUsage } from "../../src/usage-summary.js";
import { openingPrompt, previousFailureNotice, laterTurnPrompt, inSessionCorrection, LONGEST_CARRIED_FAILURE, taskFilePointer } from "../../src/worker-instructions.js";
import { taskFilePathOfLength } from "../../src/task-files.js";
import { NoWorkerScopes } from "../../src/worker-scopes.js";
import { transcriptText } from "../transcript-text.js";

import type { RunRecordWriter, RuntimeAgentRecord, SessionEventRecord } from "../../src/run-record.js";
import type { AgyStripWatcher, PreparedAgyStrip } from "../../src/agy-strip-preparation.js";
import type { PreparedStrip } from "../../src/capability-stripping.js";
import type { JsonObject, TokenUsageEvent } from "../../src/types.js";

// The tests that need a run started over SSH say so: the shell running them may be one.
for (const name of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]) delete process.env[name];

const scriptedAgent = path.resolve("test/fixtures/acp/scripted-agent.mjs");

/** What the scripted agent is told to do (`test/fixtures/acp/scripted-agent.mjs` lists the steps). */
interface AgentScript {
  signedOut?: boolean;
  unanswered?: boolean;
  renewals?: string[];
  modelListOnce?: string;
  signInAfterFirstRefusal?: string;
  turns?: Record<string, unknown>[][];
  counter?: string;
  record?: { bound: number | number[]; modelMessage?: string };
  skills?: string[];
  signedInSkills?: string[];
  skillsFrom?: string;
  unhideable?: string[];
  unhideableFrom?: string;
  agentsFail?: true | "signed-in";
  stillOffers?: string[];
  hooks?: "never" | "unheeded" | "signed-out";
  unhooked?: number[];
  unhookedOnce?: string;
  keepsNoRecord?: true;
  commands?: string[];
  addsFirst?: string;
  afterReply?: Record<string, unknown>[];
  onCancel?: Record<string, unknown>[];
  launches?: string;
  modelLists?: { lists: string[][]; opened: string };
  keyringSignIn?: true | "unanswered";
}

/** A message agy sends in one chunk of its own, as it sends its notices, and the reply it ends such a turn with. */
const notice = (text: string) => ({ update: { sessionUpdate: "agent_message_chunk", messageId: `notice-${text}`, content: { type: "text", text: `\n⚠ ${text}\n` } } });
const UNMETERED = { result: { stopReason: "end_turn" } };
const say = (text: string) => ({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
/** Text of the message `messageId` names, as agy sends every chunk. */
const write = (messageId: string, text: string) => ({ update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } } });
const tool = (toolCallId: string): Record<string, unknown> => ({ update: { sessionUpdate: "tool_call", toolCallId, title: "run", kind: "execute", status: "pending" } });
const ECHO = { echo: true };

/** Six readings, as the engine makes, without its waits. */
const RELIST_PAUSES = [1, 1, 1, 1, 1, 1];

/** A directory holding an `agy` that runs the scripted agent, removed when the test ends. */
async function scriptedAgy(t: TestContext): Promise<{ bin: string; dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-agy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "agy");
  await writeFile(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptedAgent)} "$@"\n`);
  await chmod(bin, 0o755);
  return { bin, dir };
}

async function scriptedAdapter(t: TestContext, script: AgentScript, events: unknown[] = [], workerEnv: Record<string, string> = {}): Promise<{ adapter: AgyEngineAdapter; dir: string }> {
  const { bin, dir } = await scriptedAgy(t);
  const commands = new CommandContainment(new NoWorkerScopes());
  const adapter = new AgyEngineAdapter({
    bin, cwd: dir, commands, stripLoadTimeoutMs: 1_000, modelRelistPausesMs: RELIST_PAUSES,
    // agy keeps its record of a conversation under HOME; the test's directory holds it.
    workerEnv: { SCRIPTED_ACP_AGENT: JSON.stringify(script), HOME: dir, ...workerEnv },
    onEvent: (event) => events.push(event)
  });
  t.after(async () => {
    await adapter.close();
    await commands.close();
  });
  return { adapter, dir };
}

async function scriptedRuntime(t: TestContext, script: AgentScript, maxAttempts = 3): Promise<{ runtime: EnsembleRuntime; dir: string }> {
  const { adapter, dir } = await scriptedAdapter(t, script);
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: maxAttempts, cwd: dir, engines: new EngineRegistry([adapter]) });
  t.after(() => runtime.close());
  return { runtime, dir };
}

test("a one-shot agy worker answers with the message after its last tool call, and its record carries the session's model, level, usage and transcript", async (t) => {
  const events: unknown[] = [];
  const { adapter, dir } = await scriptedAdapter(t, {
    turns: [[say("Let me look."), tool("t1"), { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hm" } } }, say("The answer"), say(" is 42.")]]
  }, events);
  const invocation = adapter.createInvocation("What is the answer?", { cwd: dir });
  const identities: unknown[] = [];
  const usage: TokenUsageEvent[] = [];
  let evidence = 0;
  const result = await invocation.runAttempt({
    attempt: 1,
    onIdentity: (identity) => identities.push(identity),
    onUsage: (event) => usage.push(event),
    onLiveEvidence: () => { evidence += 1; }
  });
  await invocation.close?.();

  assert.equal(result.text, "The answer is 42.");
  assert.equal(result.deltaText, "Let me look.\nThe answer is 42.");
  assert.equal(result.attemptFailure, undefined);
  assert.equal(result.resolvedModel, "tiered-model", "the agent's default model is reported when the call names none");
  assert.equal(result.resolvedEffort, "high");
  assert.deepEqual(identities, [{ resolvedModel: "tiered-model", resolvedEffort: "high" }]);
  assert.ok(evidence >= 1);
  assert.equal(result.tokenUsageEvents.length, 1);
  assert.deepEqual(result.tokenUsageEvents[0]?.last, {
    inputTokens: 100, cachedInputTokens: 40, cacheCreationInputTokens: 0, outputTokens: 7, reasoningOutputTokens: 3, totalTokens: 110
  });
  assert.deepEqual(usage, result.tokenUsageEvents, "the live view sees the usage the record keeps");
  assert.ok(events.some((event) => (event as { method: string }).method === "thread/tokenUsage/updated"), "the budget is told the spend");
  const transcript = result.transcripts?.[0];
  assert.equal(transcript?.filename, "transcript.agy.jsonl");
  assert.equal(transcript?.sessionId, "session-1");
  const lines = transcriptText(transcript).trim().split("\n").map((line) => JSON.parse(line) as { type: string; text?: string });
  assert.equal(lines[0]?.type, "prompt");
  assert.equal(lines[0]?.text, openingPrompt({ task: "What is the answer?" }));
  assert.equal(lines.at(-1)?.type, "reply");
  assert.deepEqual((result.diagnostics?.agy as { stop_reason: string }).stop_reason, "end_turn");
});

test("an agy worker's answer is its last message alone, for a text and a schema call", async (t) => {
  const report = '{"harbour": 7}';
  const messages = [tool("t1"), write("m1", "Both subagents are at work."), write("m2", "\n\nOne has reported"), write("m2", " back."), write("m3", report.slice(0, 5)), write("m3", report.slice(5))];
  const { runtime } = await scriptedRuntime(t, { turns: [messages] }, 1);
  assert.equal(await runtime.agent("count", { engine: "agy" }), report);
  const schema = { type: "object", required: ["harbour"], properties: { harbour: { type: "number" } } };
  assert.deepEqual(await runtime.agent("count", { engine: "agy", schema }), { harbour: 7 });
  assert.equal(runtime.lastAgentRecord()?.attempts[0]?.rawOutput, report, "the schema is checked against that message only");
});

test("agy text without a message id continues the message before it", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[write("m1", "The answer"), say(" is 42.")]] }, 1);
  assert.equal(await runtime.agent("go", { engine: "agy" }), "The answer is 42.");
});

test("an agy turn that completes with nothing written after its last tool call gives no answer", async (t) => {
  const turn = [write("m1", "Looking."), tool("t1"), write("m2", "Found it."), tool("t2"), write("m3", "\n")];
  for (const schema of [undefined, { type: "string" }]) {
    const { runtime } = await scriptedRuntime(t, { turns: [turn] }, 1);
    assert.equal(await runtime.agent("go", { engine: "agy", ...(schema === undefined ? {} : { schema }) }), null);
    const attempt = runtime.lastAgentRecord()?.attempts[0];
    assert.equal(attempt?.failure?.kind, "empty-output");
    assert.deepEqual(attempt.classification, { class: "output", rule: "output" });
    assert.equal(attempt.rawOutput?.trimEnd(), "Looking.\nFound it.", "what it wrote before is kept");
  }
  const { runtime } = await scriptedRuntime(t, { turns: [[tool("t1")]] }, 1);
  assert.equal(await runtime.agent("go", { engine: "agy" }), null);
  const silent = runtime.lastAgentRecord()?.attempts[0];
  assert.equal(silent?.failure?.kind, "empty-output");
  assert.equal(silent.rawOutput, "", "a worker that wrote nothing keeps nothing");
});

test("a held agy worker that ended a turn without an answer is asked for one in the same session", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[write("m1", "Looking."), tool("t1")], [say("Found it.")]] }, 2);
  const session = runtime.createWorkerSession({ engine: "agy" });
  assert.equal(await session.send("go"), "Found it.");
  await session.close();
  const attempts = runtime.lastAgentRecord()!.attempts;
  assert.deepEqual(attempts.map(({ failure, rawOutput }) => [failure?.kind, rawOutput]), [["empty-output", "Looking."], [undefined, "Found it."]]);
});

test("agy's notice is not the answer where a blank message follows it", async (t) => {
  for (const blanks of [[write("m2", "\n")], [write("m2", "\n"), write("m2", "\n")], [say("\n")]]) {
    const { runtime } = await scriptedRuntime(t, { turns: [[notice("Individual quota reached. Resets in 1h."), ...blanks, UNMETERED]] }, 1);
    assert.equal(await runtime.agent("go", { engine: "agy" }), null);
    assert.equal(runtime.lastAgentRecord()?.attempts[0]?.failure?.kind, "agy-quota-reached");
  }
});

test("a worker's line in the form of agy's notice is its answer where blank text continues that message", async (t) => {
  const line = "⚠ Individual quota reached. Resets in 1h.";
  const { runtime } = await scriptedRuntime(t, { turns: [[write("m1", `\n${line}\n`), write("m1", "\n"), UNMETERED]] }, 1);
  assert.equal((await runtime.agent("go", { engine: "agy" }))?.trim(), line);
});

test("an agy message with nothing in it leaves the answer before it standing", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[write("m1", "The answer."), write("m2", "\n")]] }, 1);
  assert.equal(await runtime.agent("go", { engine: "agy" }), "The answer.");
});

test("an agy answer is whole where news of a tool call arrives part-way through its message", async (t) => {
  const news = { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } };
  const { runtime } = await scriptedRuntime(t, { turns: [[tool("t1"), write("m1", "The answer"), news, write("m1", " is 42.")]] }, 1);
  assert.equal(await runtime.agent("go", { engine: "agy" }), "The answer is 42.");
});

test("an agy turn that ends without an answer keeps every message it wrote, each on its own line", async (t) => {
  const { runtime } = await scriptedRuntime(t, {
    turns: [[write("m1", "Looking."), tool("t1"), write("m2", "Found it."), write("m3", "Writing up."), { stop: "max_tokens" }]]
  }, 1);
  assert.equal(await runtime.agent("go", { engine: "agy" }), null);
  const attempt = runtime.lastAgentRecord()?.attempts[0];
  assert.equal(attempt?.failure?.kind, "agy-stop-reason");
  assert.equal(attempt.rawOutput, "Looking.\nFound it.\nWriting up.");
});

test("an agy worker runs on the model and level the call names", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[say("done")]] });
  assert.equal(await runtime.agent("go", { engine: "agy", model: "tiered-model", effort: "low" }), "done");
  const record = runtime.lastAgentRecord();
  assert.equal(record?.resolvedModel, "tiered-model");
  assert.equal(record?.resolvedEffort, "low");
});

test("a level the model does not serve is clamped from agy's own listing before dispatch", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[say("done")]] });
  assert.equal(await runtime.agent("go", { engine: "agy", model: "tiered-model", effort: "max" }), "done");
  const record = runtime.lastAgentRecord();
  assert.deepEqual(record?.effortResolution?.served, { source: "engine-report", level: "high" });
  assert.equal(record?.resolvedEffort, "high");
});

test("a model agy does not list is refused before any prompt, naming the models it lists", async (t) => {
  const { runtime } = await scriptedRuntime(t, {});
  await assert.rejects(
    runtime.agent("go", { engine: "agy", model: "gemini-4-hydrogen-low" }),
    (error: unknown) => error instanceof InvalidAgentOptionValueError &&
      /tiered-model \| single-level-model \| gpt-oss-120b-medium/.test(error.message) && /a name carries no level/.test(error.message)
  );
});

const WHOLE = ["tiered-model", "single-level-model", "gpt-oss-120b-medium"];
const SHORT = ["single-level-model"];

/** An agy whose sessions list these models in turn, beside a codex to fall back on, and how many sessions it has opened. */
async function listingAgy(t: TestContext, lists: string[][]) {
  const { dir } = await scriptedAgy(t);
  const opened = path.join(dir, "opened");
  const { adapter } = await scriptedAdapter(t, { modelLists: { lists, opened }, turns: [[say("done")]] });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 3, engines: new EngineRegistry([adapter, codexAnswering("from codex")]) });
  t.after(() => runtime.close());
  return { adapter, runtime, sessions: async () => (await readFile(opened, "utf8")).length };
}
const FROM_CODEX = { fallback: [{ engine: "codex" as const, model: "m" }] };

test("a model missing from one agy session's list is waited for, and the call runs on it", async (t) => {
  const { runtime, sessions } = await listingAgy(t, [SHORT, SHORT, WHOLE]);
  assert.equal(await runtime.agent("go", { engine: "agy", model: "tiered-model", ...FROM_CODEX }), "done");
  assert.equal(runtime.lastAgentRecord()?.resolvedModel, "tiered-model");
  assert.equal(await sessions(), 4, "the call's own, two readings, and the worker that ran");
});

test("a level is clamped by the list agy gives once a model missing from it is back", async (t) => {
  const { runtime } = await listingAgy(t, [SHORT, SHORT, WHOLE]);
  assert.equal(await runtime.agent("go", { engine: "agy", model: "tiered-model", effort: "max" }), "done");
  assert.equal(runtime.lastAgentRecord()?.resolvedEffort, "high");
});

test("a model that comes and goes from agy's list is still found, and its level clamped", async (t) => {
  const { runtime } = await listingAgy(t, [SHORT, WHOLE, SHORT, WHOLE, WHOLE, SHORT, WHOLE, SHORT, WHOLE]);
  assert.equal(await runtime.agent("go", { engine: "agy", model: "tiered-model", effort: "max" }), "done");
  assert.equal(runtime.lastAgentRecord()?.resolvedEffort, "high");
});

test("a held agy session waits for its model to be listed", async (t) => {
  const { runtime } = await listingAgy(t, [SHORT, WHOLE]);
  const session = runtime.createWorkerSession({ engine: "agy", model: "tiered-model" });
  assert.equal(await session.send("go"), "done");
  await session.close();
});

test("a model agy listed earlier in the run and then leaves out is an availability failure, and the chain moves on", async (t) => {
  const { runtime, sessions } = await listingAgy(t, [WHOLE, SHORT]);
  assert.equal(await runtime.agent("go", { engine: "agy", model: "tiered-model" }), "done");
  assert.equal(await runtime.agent("go", { engine: "agy", model: "tiered-model", ...FROM_CODEX }), "from codex");
  const attempt = runtime.lastAgentRecord()?.attempts[0];
  assert.equal(attempt?.failure?.kind, "AgyProviderUnreachableError");
  assert.deepEqual(attempt.classification, { class: "availability", rule: "agy.provider-unreachable" });
  assert.match(attempt.failure.message, /leaves out "tiered-model", which it listed earlier in this run; it now offers single-level-model$/);
  const before = await sessions();
  assert.equal(await runtime.agent("go", { engine: "agy", model: "tiered-model", ...FROM_CODEX }), "from codex");
  assert.equal(await sessions(), before + 1, "a call that meets the same omission straight after does not wait it out again");
});

test("a name agy never listed is not called misspelt while its list is short", async (t) => {
  const { runtime } = await listingAgy(t, [WHOLE, SHORT]);
  assert.equal(await runtime.agent("go", { engine: "agy" }), "done");
  assert.equal(await runtime.agent("go", { engine: "agy", model: "unseen-model", ...FROM_CODEX }), "from codex");
  assert.match(runtime.lastAgentRecord()?.attempts[0]?.failure?.message ?? "",
    /leaves out "unseen-model", and is short of models it listed earlier in this run \(tiered-model \| gpt-oss-120b-medium\)/);
});

test("a name refused as misspelt is one agy serves once a later session lists it", async (t) => {
  const { runtime } = await listingAgy(t, [SHORT, SHORT, SHORT, SHORT, SHORT, WHOLE, SHORT]);
  const call = () => runtime.agent("go", { engine: "agy", model: "tiered-model", ...FROM_CODEX });
  await assert.rejects(call(), InvalidAgentOptionValueError);
  assert.equal(await runtime.agent("go", { engine: "agy" }), "done");
  assert.equal(await call(), "from codex");
  assert.equal(runtime.lastAgentRecord()?.attempts[0]?.failure?.kind, "AgyProviderUnreachableError");
});

test("calls that misspell a model together share one search, and a later one is refused on its own list", async (t) => {
  const { runtime, sessions } = await listingAgy(t, [WHOLE]);
  const misspelt = () => assert.rejects(runtime.agent("go", { engine: "agy", model: "tierd-model", ...FROM_CODEX }), InvalidAgentOptionValueError);
  await Promise.all([misspelt(), misspelt(), misspelt()]);
  assert.equal(await sessions(), 3 + 4);
  await misspelt();
  assert.equal(await sessions(), 3 + 4 + 1);
});

test("closing agy, or one call on it, ends a wait for a missing model at once", async (t) => {
  for (const closes of ["adapter", "invocation"] as const) {
    const { bin, dir } = await scriptedAgy(t);
    const opened = path.join(dir, "opened");
    const adapter = new AgyEngineAdapter({
      bin, cwd: dir, modelRelistPausesMs: [600_000],
      workerEnv: { SCRIPTED_ACP_AGENT: JSON.stringify({ modelLists: { lists: [SHORT], opened } }), HOME: dir }
    });
    t.after(() => adapter.close());
    const invocation = adapter.createInvocation("go", { cwd: dir, model: "tiered-model" });
    const ended = assert.rejects(invocation.runAttempt({ attempt: 1 }), EngineShutdownError);
    while (!existsSync(opened)) await new Promise((resolve) => setTimeout(resolve, 10));
    await (closes === "adapter" ? adapter.close() : invocation.close?.());
    await ended;
  }
});

test("a level asked of a model that offers none is recorded as unhonoured, and the model runs as it is", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[say("done")]] });
  assert.equal(await runtime.agent("go", { engine: "agy", model: "single-level-model", effort: "low" }), "done");
  const record = runtime.lastAgentRecord();
  assert.equal(record?.resolvedEffort, null);
  assert.equal(record?.attempts.length, 1, "no worker was prompted at the level");
  assert.deepEqual(keptOptions(record), [["effort", "low"]]);
});

test("a model with no level setting runs, and reports no level", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[say("done")]] });
  assert.equal(await runtime.agent("go", { engine: "agy", model: "single-level-model" }), "done");
  assert.equal(runtime.lastAgentRecord()?.resolvedEffort, null);
});

test("a model with no thought-level setting serves the level in its name", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[say("done")]] });
  assert.equal(await runtime.agent("go", { engine: "agy", model: "gpt-oss-120b-medium", effort: "max" }), "done");
  const record = runtime.lastAgentRecord();
  assert.deepEqual(record?.effortResolution?.served, { source: "engine-report", level: "medium" });
  assert.equal(record?.resolvedEffort, "medium");
});

test("agy with no sign-in is a substrate refusal, classed as availability", async (t) => {
  const { runtime } = await scriptedRuntime(t, { signedOut: true });
  await assert.rejects(
    runtime.agent("go", { engine: "agy" }),
    (error: unknown) => error instanceof AgySubstrateRefusedError && /agy is not signed in/.test(error.message) && /Authentication required/.test(error.message)
  );
  const attempt = runtime.lastAgentRecord()?.attempts[0];
  assert.equal(attempt?.failure?.kind, "AgySubstrateRefusedError");
  assert.deepEqual(attempt?.classification, { class: "availability", rule: "agy.substrate-refused" });
});

/** How each server a test started was launched: whether under an SSH variable. */
const overSsh = async (launches: string) =>
  (await readFile(launches, "utf8")).trim().split("\n").map((line) => (JSON.parse(line) as { ssh: boolean }).ssh);

test("an agy worker started over SSH runs on a sign-in the desktop's keyring holds, found once for the run", async (t) => {
  for (const name of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]) {
    const { dir } = await scriptedAgy(t);
    const launches = path.join(dir, "launches");
    const { adapter } = await scriptedAdapter(t, { keyringSignIn: true, launches, turns: [[say("done")]] }, [], { [name]: "x" });
    const runtime = new EnsembleRuntime({ defaultMaxAttempts: 1, engines: new EngineRegistry([adapter]) });
    t.after(() => runtime.close());
    assert.equal(await runtime.agent("go", { engine: "agy" }), "done");
    assert.equal(runtime.lastAgentRecord()?.attempts.length, 1);
    assert.equal(await runtime.agent("go", { engine: "agy" }), "done");
    assert.deepEqual(await overSsh(launches), [true, false, false], name);
  }
});

test("an agy whose sign-in is in its token file keeps the SSH variables, and one with no sign-in at all is signed out", async (t) => {
  for (const [script, launched] of [[{ turns: [[say("done")]] }, [true]], [{ signedOut: true }, [true, false]]] as Array<[AgentScript, boolean[]]>) {
    const { dir } = await scriptedAgy(t);
    const launches = path.join(dir, "launches");
    const { adapter } = await scriptedAdapter(t, { ...script, launches }, [], { SSH_CONNECTION: "x" });
    const runtime = new EnsembleRuntime({ defaultMaxAttempts: 1, engines: new EngineRegistry([adapter]) });
    t.after(() => runtime.close());
    if (script.signedOut === true) await assert.rejects(runtime.agent("go", { engine: "agy" }), /agy is not signed in: run `agy` once/);
    else assert.equal(await runtime.agent("go", { engine: "agy" }), "done");
    assert.deepEqual(await overSsh(launches), launched);
  }
});

test("an agy whose keyring gives no answer is refused as that, and not as signed out", async (t) => {
  const { adapter } = await scriptedAdapter(t, { keyringSignIn: "unanswered" }, [], { SSH_TTY: "x" });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 1, engines: new EngineRegistry([adapter]) });
  t.after(() => runtime.close());
  await assert.rejects(runtime.agent("go", { engine: "agy" }), (error: unknown) =>
    error instanceof AgySubstrateRefusedError && /unlock the keyring/.test(error.message) && !/not signed in/.test(error.message));
  assert.deepEqual(runtime.lastAgentRecord()?.attempts[0]?.classification, { class: "availability", rule: "agy.substrate-refused" });
});

/** What agy 1.6.3 logs of an expired sign-in it could not renew: with no way to its provider, and where the provider refused it. */
const RENEWAL_CUT_OFF = 'token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": dial tcp 127.0.0.1:18499: connect: connection refused';
const RENEWAL_REFUSED = 'token refresh failed: oauth2: "invalid_grant" "Bad Request"';

test("an agy whose sign-in could not be renewed for a network error is out of reach, and the chain moves on", async (t) => {
  const { adapter } = await scriptedAdapter(t, { signedOut: true, renewals: [RENEWAL_REFUSED, RENEWAL_CUT_OFF] });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 3, engines: new EngineRegistry([adapter, codexAnswering("from codex")]) });
  t.after(() => runtime.close());
  for (const asked of [{}, { model: "tiered-model" }]) {
    assert.equal(await runtime.agent("go", { engine: "agy", ...asked, fallback: [{ engine: "codex", model: "m" }] }), "from codex");
    const attempts = runtime.lastAgentRecord()?.attempts;
    assert.equal(attempts?.length, 2, "nothing is retried on agy");
    assert.equal(attempts?.[0]?.failure?.kind, "AgyProviderUnreachableError");
    assert.deepEqual(attempts?.[0]?.classification, { class: "availability", rule: "agy.provider-unreachable" });
    const message = attempts?.[0]?.failure?.message ?? "";
    assert.match(message, /could not renew its sign-in because its provider could not be reached: .*Authentication required/);
    assert.ok(message.includes(RENEWAL_CUT_OFF), message);
    assert.doesNotMatch(message, /not signed in|run `agy`/);
  }
});

const LOADED_EXPIRED = "keyringAuth: loaded token, expiry=2026-12-20 16:40:43 +0000 UTC expired=true";
const LOADED_CURRENT = "keyringAuth: loaded token, expiry=2026-12-30 16:40:43 +0000 UTC expired=false"; // A date, and no credential. gitleaks:allow
const RENEWAL_TIMED_OUT = "keyringAuth: timed out after 15s, skipping keyring auth";

test("only a renewal the provider refused leaves agy signed out, whatever else stopped it", async (t) => {
  const post = 'token refresh failed: Post "https://oauth2.googleapis.com/token": ';
  const [unreachable, erring, signedOut] = [/provider could not be reached: /, /provider answered with an error: /, /agy is not signed in: run `agy` once/];
  // Each as agy 1.6.3 logged it, but for the keyring that would not open.
  await Promise.all(([
    [[`${post}Bad Gateway`], unreachable],
    [[`${post}Proxy Authentication Required`], unreachable],
    [[`${post}context deadline exceeded`], unreachable],
    [[`${post}tls: failed to verify certificate: x509: certificate signed by unknown authority`], unreachable],
    [[LOADED_EXPIRED, RENEWAL_TIMED_OUT, LOADED_EXPIRED, RENEWAL_TIMED_OUT], unreachable],
    [["token refresh failed: oauth2: cannot fetch token: 500 Internal Server Error\nResponse: <html>oops</html>"], erring],
    [["token refresh failed: oauth2: cannot parse json: invalid character '<' looking for beginning of value"], erring],
    [['token refresh failed: oauth2: "temporarily_unavailable" "later"'], erring],
    [[RENEWAL_CUT_OFF, RENEWAL_REFUSED], signedOut],
    [['token refresh failed: oauth2: "invalid_client" "x"'], signedOut],
    [[RENEWAL_TIMED_OUT], signedOut],
    [[LOADED_CURRENT, RENEWAL_TIMED_OUT], signedOut],
    [[], signedOut]
  ] as Array<[string[], RegExp]>).map(async ([renewals, said]) => {
    const { runtime } = await scriptedRuntime(t, { signedOut: true, renewals });
    await assert.rejects(runtime.agent("go", { engine: "agy" }), said, renewals.join(" | "));
    assert.deepEqual(runtime.lastAgentRecord()?.attempts[0]?.classification, {
      class: "availability", rule: said === signedOut ? "agy.substrate-refused" : "agy.provider-unreachable"
    }, renewals.join(" | "));
  }));
});

test("an agy still waiting on a renewal when its session is given up on is out of reach", async (t) => {
  for (const [renewals, expected] of [
    [[LOADED_EXPIRED, RENEWAL_TIMED_OUT, LOADED_EXPIRED], /could not renew its sign-in because its provider could not be reached: .*session\/new went unanswered.*timed out after 15s/],
    [[], /opened no session in .*session\/new went unanswered/]
  ] as Array<[string[], RegExp]>) {
    const { bin, dir } = await scriptedAgy(t);
    const commands = new CommandContainment(new NoWorkerScopes());
    const adapter = new AgyEngineAdapter({
      bin, cwd: dir, commands, requestTimeoutMs: 1_500, workerEnv: { SCRIPTED_ACP_AGENT: JSON.stringify({ unanswered: true, renewals }), HOME: dir }
    });
    t.after(async () => { await adapter.close(); await commands.close(); });
    const runtime = new EnsembleRuntime({ defaultMaxAttempts: 1, cwd: dir, engines: new EngineRegistry([adapter]) });
    t.after(() => runtime.close());
    await assert.rejects(runtime.agent("go", { engine: "agy" }), expected);
  }
});

test("an agy session-opening refusal advances to the next fallback entry without spending an attempt", async (t) => {
  const { dir } = await scriptedAgy(t);
  const { runtime } = await scriptedRuntime(t, {
    signInAfterFirstRefusal: path.join(dir, "refused"), turns: [[say("from fallback")]]
  }, 1);
  const target = { engine: "agy" as const, model: "single-level-model" };
  assert.equal(await runtime.agent("go", { engine: "agy", fallback: [target] }), "from fallback");
  const record = runtime.lastAgentRecord();
  assert.deepEqual(record?.attempts.map(({ status, target, classification }) => [status, target, classification]), [
    ["failed", { engine: "agy", model: null }, { class: "availability", rule: "agy.substrate-refused" }],
    ["complete", target, null]
  ]);
  assert.deepEqual(record?.answeredBy, { entry: 0, ...target });
});

/** What agy 1.6.3 says in a session that has no model to run on. */
const NO_MODEL_NOTICE = "failed to construct executor: plan model not specified; you must specify a valid model";

test("agy without its model list is a provider out of reach, whatever the call asks for, and the chain moves on", async (t) => {
  const { adapter } = await scriptedAdapter(t, { modelListOnce: "/nonexistent/listed", turns: [[notice(NO_MODEL_NOTICE), UNMETERED]] });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 3, engines: new EngineRegistry([adapter, codexAnswering("from codex")]) });
  t.after(() => runtime.close());
  for (const [asked, kind] of [
    [{ model: "tiered-model" }, "AgyProviderUnreachableError"],
    [{ effort: "low" }, "AgyProviderUnreachableError"],
    [{}, "agy-provider-unreachable"]
  ] as const) {
    assert.equal(await runtime.agent("go", { engine: "agy", ...asked, fallback: [{ engine: "codex", model: "m" }] }), "from codex");
    const refused = runtime.lastAgentRecord()?.attempts[0];
    assert.equal(refused?.failure?.kind, kind);
    assert.match(refused?.failure?.message ?? "", /could not fetch its model list/);
    assert.deepEqual(refused?.classification, { class: "availability", rule: "agy.provider-unreachable" });
    assert.equal(runtime.lastAgentRecord()?.attempts.length, 2, "nothing is retried on agy");
  }
  await assert.rejects(runtime.agent("go", { engine: "agy", model: "tiered-model" }), AgyProviderUnreachableError, "with no chain, no worker ran");
});

test("agy's model list is read again after a reading that found none", async (t) => {
  const listed = path.join((await scriptedAgy(t)).dir, "listed");
  const { adapter } = await scriptedAdapter(t, { modelListOnce: listed });
  const read = () => adapter.effortReport("tiered-model");
  assert.equal(await read(), null);
  await writeFile(listed, "");
  assert.equal((await read())?.identity, "tiered-model");
});

test("a one-shot schema answer that fails the check is retried on a fresh worker told of the failure", async (t) => {
  const { dir } = await scriptedAgy(t);
  const { runtime } = await scriptedRuntime(t, { counter: path.join(dir, "turns"), turns: [[say("not json")], [ECHO, say('\n{"ok": true}')]] });
  const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
  assert.deepEqual(await runtime.agent("check it", { engine: "agy", schema }), { ok: true });
  const record = runtime.lastAgentRecord();
  assert.equal(record?.attempts.length, 2);
  assert.equal(record?.attempts[0]?.failure?.kind, "invalid-json");
  const previousFailure = { kind: "invalid-json", message: String(record?.attempts[0]?.failure?.message) };
  assert.ok(String(record?.attempts[1]?.rawOutput).startsWith(openingPrompt({ task: "check it", schema, previousFailure })));
});

test("the opening prompt carries the standing instructions, the schema contract and the task", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[ECHO, say('\n{"ok": true}')]] });
  const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
  assert.deepEqual(await runtime.agent("check it", { engine: "agy", schema }), { ok: true });
  assert.ok(String(runtime.lastAgentRecord()?.attempts[0]?.rawOutput).startsWith(openingPrompt({ task: "check it", schema })));
});

test("a worker whose process ends mid-turn is replaced, and the new worker is given its task as a first attempt is", async (t) => {
  const { bin, dir } = await scriptedAgy(t);
  const counter = path.join(dir, "turns");
  const commands = new CommandContainment(new NoWorkerScopes());
  const adapter = new AgyEngineAdapter({
    bin, cwd: dir, commands,
    workerEnv: { SCRIPTED_ACP_AGENT: JSON.stringify({ counter, turns: [[say("partial"), { stderr: "agy crashed" }, { exit: 3 }], [ECHO]] }) }
  });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 2, cwd: dir, engines: new EngineRegistry([adapter]) });
  t.after(async () => {
    await runtime.close();
    await commands.close();
  });
  const answer = await runtime.agent("do it", { engine: "agy" });
  const record = runtime.lastAgentRecord();
  const first = record?.attempts[0];
  assert.equal(first?.failure?.kind, "agy-worker-lost");
  assert.match(String(first?.failure?.message), /agy acp exited with code 3; its last stderr: agy crashed/);
  assert.deepEqual(first?.classification, { class: "availability", rule: "agy.worker-lost" });
  assert.deepEqual(first?.workerExit, { exitCode: 3, signal: null });
  assert.equal(answer, openingPrompt({ task: "do it" }), "a lost process is nothing the new worker could mend");
});

test("a turn past its deadline is cancelled, classed as agy's deadline, and retried on a fresh worker told of it", async (t) => {
  const { dir } = await scriptedAgy(t);
  const { runtime } = await scriptedRuntime(t, { counter: path.join(dir, "turns"), turns: [[say("working"), { untilCancelled: true }], [ECHO]] }, 2);
  const answer = await runtime.agent("slow task", { engine: "agy", timeoutMs: 300 });
  const record = runtime.lastAgentRecord();
  const first = record?.attempts[0];
  assert.equal(first?.failure?.kind, "TurnTimeoutError");
  assert.deepEqual(first?.classification, { class: "unclassified", rule: "agy.deadline" });
  assert.equal(answer, openingPrompt({ task: "slow task", previousFailure: { kind: "TurnTimeoutError", message: String(first?.failure?.message), turnLimitMs: 300 } }));
  assert.match(String(answer), /A previous attempt failed \(TurnTimeoutError\): the turn ran past its time limit of 300 milliseconds\. Correct it this time\./);
});

test("the turn deadline throws with the turn's evidence attached", async (t) => {
  const { adapter, dir } = await scriptedAdapter(t, { turns: [[say("half"), { untilCancelled: true }]] });
  const invocation = adapter.createInvocation("slow", { cwd: dir, timeoutMs: 200 });
  const failure = await invocation.runAttempt({ attempt: 1 }).catch((error: unknown) => error);
  await invocation.close?.();
  assert.ok(failure instanceof TurnTimeoutError);
  const result = failedTurnResultOf(failure) as EngineAttemptResult;
  assert.equal(result.text, "half");
  assert.equal(result.tokenUsageEvents.length, 1, "a cancelled turn's usage is kept");
  assert.equal(result.transcripts?.[0]?.partial, true);
});

for (const stopReason of ["cancelled", "refusal", "max_tokens", "max_turn_requests"]) {
  test(`agy ending a turn with stop reason ${stopReason} is a returned failure under its own kind, its transcript partial`, async (t) => {
    const { runtime } = await scriptedRuntime(t, { turns: [[say("half"), { stop: stopReason }]] }, 1);
    assert.equal(await runtime.agent("go", { engine: "agy" }), null);
    const first = runtime.lastAgentRecord()?.attempts[0];
    assert.equal(first?.failure?.kind, "agy-stop-reason");
    assert.deepEqual(first?.classification, { class: "unclassified", rule: "agy.stop-reason" });
    assert.equal(first?.transcripts[0]?.partial, true);
  });
}

test("the transcript of an agy turn that ended on its answer is not partial", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[ECHO]] }, 1);
  assert.notEqual(await runtime.agent("go", { engine: "agy" }), null);
  assert.notEqual(runtime.lastAgentRecord()?.attempts[0]?.transcripts[0]?.partial, true);
});

test("a prompt agy refuses for want of a sign-in is an availability failure", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[{ error: { code: -32000, message: "Authentication required" } }]] }, 1);
  assert.equal(await runtime.agent("go", { engine: "agy" }), null);
  const first = runtime.lastAgentRecord()?.attempts[0];
  assert.equal(first?.failure?.kind, "agy-sign-in-required");
  assert.deepEqual(first?.classification, { class: "availability", rule: "agy.sign-in-required" });
});

test("a prompt agy refuses because it could not renew its sign-in in that turn is a provider out of reach", async (t) => {
  const refused = { error: { code: -32000, message: "Authentication required" } };
  const cases: Array<[AgentScript, string, string]> = [
    [{ turns: [[{ log: RENEWAL_CUT_OFF }, refused]] }, "agy-provider-unreachable", "agy.provider-unreachable"],
    [{ turns: [[{ log: LOADED_EXPIRED }, { log: RENEWAL_TIMED_OUT }, refused]] }, "agy-provider-unreachable", "agy.provider-unreachable"],
    [{ turns: [[{ log: RENEWAL_REFUSED }, refused]] }, "agy-sign-in-required", "agy.sign-in-required"],
    [{ renewals: [RENEWAL_CUT_OFF], turns: [[refused]] }, "agy-sign-in-required", "agy.sign-in-required"]
  ];
  for (const [script, kind, rule] of cases) {
    const { runtime } = await scriptedRuntime(t, script, 1);
    assert.equal(await runtime.agent("go", { engine: "agy" }), null);
    const attempt = runtime.lastAgentRecord()?.attempts[0];
    assert.equal(attempt?.failure?.kind, kind);
    assert.deepEqual(attempt?.classification, { class: "availability", rule });
  }
});

test("a malformed prompt reply fails as output without advancing the fallback chain", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[say("partial"), { result: {} }]] }, 1);
  assert.equal(await runtime.agent("go", {
    engine: "agy", fallback: [{ engine: "agy", model: "single-level-model" }]
  }), null);
  const attempts = runtime.lastAgentRecord()?.attempts;
  assert.equal(attempts?.length, 1);
  assert.equal(attempts?.[0]?.failure?.kind, "agy-invalid-prompt-reply");
  assert.deepEqual(attempts?.[0]?.classification, { class: "output", rule: "agy.invalid-prompt-reply" });
});

test("a held agy session retries a malformed reply in the same worker", async (t) => {
  const { adapter, dir } = await scriptedAdapter(t, { record: { bound: 192_000 }, turns: [[{ result: {} }], [ECHO]] });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 2, cwd: dir, engines: new EngineRegistry([adapter]) });
  t.after(() => runtime.close());
  const session = runtime.createWorkerSession({ engine: "agy" });
  const answer = await session.send("go");
  const attempts = runtime.lastAgentRecord()?.attempts;
  assert.equal(attempts?.length, 2);
  const failure = attempts?.[0]?.failure;
  assert.equal(failure?.kind, "agy-invalid-prompt-reply");
  assert.equal(answer, inSessionCorrection({ kind: "agy-invalid-prompt-reply", message: String(failure?.message) }));
});

test("every tool approval agy asks for is granted", async (t) => {
  const { adapter, dir } = await scriptedAdapter(t, { turns: [[{ permission: "t1" }, say("ran it")]] });
  const invocation = adapter.createInvocation("run something", { cwd: dir });
  const result = await invocation.runAttempt({ attempt: 1 });
  await invocation.close?.();
  assert.equal(result.text, "ran it");
  assert.match(transcriptText(result.transcripts![0]), /"status":"completed"/);
});

test("a held agy worker keeps one session across turns, and later turns carry only their own contract and task", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[ECHO], [ECHO, say('\n"ok"')]] });
  const session = runtime.createWorkerSession({ engine: "agy" });
  t.after(() => session.close());
  assert.equal(await session.send("first"), openingPrompt({ task: "first" }));
  const schema = { type: "string" };
  assert.equal(await session.send("second", { schema }), "ok");
  const record = runtime.lastAgentRecord();
  assert.ok(String(record?.attempts[0]?.rawOutput).startsWith(laterTurnPrompt({ task: "second", schema })));
});

test("a held agy worker whose process ends is lost, and its later turns settle as session-lost without a new worker", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[say("one")], [{ exit: 1 }]] });
  const session = runtime.createWorkerSession({ engine: "agy" });
  t.after(() => session.close());
  assert.equal(await session.send("first"), "one");
  assert.equal(await session.send("second"), null);
  assert.equal(runtime.lastAgentRecord()?.attempts[0]?.failure?.kind, "session-lost");
  assert.equal(await session.send("third"), null);
  const third = runtime.lastAgentRecord();
  assert.equal(third?.attempts.length, 1, "a lost session settles without a retry");
  assert.equal(third?.attempts[0]?.failure?.kind, "session-lost");
});

/** The file a script counts its turns in, so each one-shot worker plays the next. */
async function turnCounter(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-agy-turns-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, "turn");
}

/** A Codex stand-in that enforces any strip and answers every call: a chain's next entry. */
const codexAnswering = (text: string): EngineAdapter => ({
  name: "codex", concurrency: 1, schedule: (task) => task(), close: async () => undefined,
  capabilities: { skills: { route: "config", detail: "fixture" }, agents: { route: "config", detail: "fixture" } },
  createInvocation: () => ({
    runAttempt: async (): Promise<EngineAttemptResult> => ({ text, deltaText: "", durationMs: 1, firstDeltaMs: null, items: {}, tokenUsageEvents: [] })
  })
});

const QUOTA_NOTICES = [
  "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h12m5s.",
  "You have exhausted your quota on this model.",
  "RESOURCE_EXHAUSTED (code 429): Resource has been used up.",
  "You have exhausted your capacity on this model.",
  "Your prepaid balance is insufficient."
];

for (const text of QUOTA_NOTICES) {
  test(`an agy turn that ends in the notice ${JSON.stringify(text.slice(0, 40))} fails for availability on a text and a schema call`, async (t) => {
    const { runtime } = await scriptedRuntime(t, { counter: await turnCounter(t), turns: [[notice(text), UNMETERED], [say("Looking."), tool("t1"), notice(text)]] }, 1);
    for (const [options, before] of [[{}, ""], [{ schema: { type: "string" } }, "Looking."]] as const) {
      assert.equal(await runtime.agent("go", { engine: "agy", ...options }), null);
      const attempt = runtime.lastAgentRecord()?.attempts[0];
      assert.equal(attempt?.failure?.kind, "agy-quota-reached");
      assert.ok(attempt?.failure?.message.includes(text));
      assert.deepEqual(attempt?.classification, { class: "availability", rule: "agy.quota-reached" });
      assert.equal(attempt?.rawOutput, `${before}\n⚠ ${text}\n`, "what the worker wrote first is kept");
      assert.equal(attempt?.transcripts[0]?.partial, true);
    }
  });
}

test("a reached agy quota steps the call to its next chain entry", async (t) => {
  const { adapter } = await scriptedAdapter(t, { turns: [[notice(QUOTA_NOTICES[0]!), UNMETERED]] });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 3, engines: new EngineRegistry([adapter, codexAnswering("from codex")]) });
  t.after(() => runtime.close());
  assert.equal(await runtime.agent("go", { engine: "agy", fallback: [{ engine: "codex", model: "m" }] }), "from codex");
  assert.equal(runtime.lastAgentRecord()?.attempts.length, 2, "the quota is not retried on agy");
});

test("agy's other notices fail the turn under rules of their own, and a worker's own warning sign is an answer", async (t) => {
  const { runtime } = await scriptedRuntime(t, {
    counter: await turnCounter(t),
    turns: [
      [notice("Our servers are experiencing high traffic right now, please try again in a minute."), UNMETERED],
      [notice("UNAVAILABLE (code 503): busy"), UNMETERED],
      [notice("INVALID_ARGUMENT (code 400): the quota project is unavailable"), UNMETERED],
      [say("⚠ The quota table is empty.")],
      [say("Checked."), say("\n⚠ The quota table is empty.\n"), say("Nothing else.")]
    ]
  }, 1);
  const overloaded = { class: "availability", rule: "agy.overloaded" };
  for (const expected of [overloaded, overloaded, { class: "unclassified", rule: "agy.turn-error" }]) {
    assert.equal(await runtime.agent("go", { engine: "agy" }), null);
    assert.deepEqual(runtime.lastAgentRecord()?.attempts[0]?.classification, expected);
  }
  assert.equal(await runtime.agent("go", { engine: "agy" }), "⚠ The quota table is empty.");
  assert.equal(await runtime.agent("go", { engine: "agy" }), "Checked.\n⚠ The quota table is empty.\nNothing else.");
});

test("agy's notice of a provider's server error, or of one out of reach, is availability", async (t) => {
  const outage = { class: "availability", rule: "agy.provider-internal-error" };
  const unreachable = { class: "availability", rule: "agy.provider-unreachable" };
  const other = { class: "unclassified", rule: "agy.turn-error" };
  // As agy 1.6.3 words a failed model request once its retries are spent.
  const cases = [
    ["INTERNAL (code 500): Internal error encountered.", outage],
    ["UNKNOWN (code 502): Bad gateway", outage],
    ["request failed (code 502): <html>502 Bad Gateway</html>", outage],
    ["The request timed out waiting for a response from the server. Please try again.", outage],
    ["There was a network issue connecting to the server, please try again.", unreachable],
    ["INTERNAL (code 500): {\"type\":\"invalid_request_error\"}", other],
    ["INTERNAL (code 500): Invalid request: prompt is too long", outage],
    ["INVALID_ARGUMENT (code 500): The supplied data is incorrect.", other],
    ["request failed (code 500): {\"error\":{\"type\":\"server_error\",\"code\":\"context_length_exceeded\"}}", other],
    // A server error stands even when its message mentions authentication.
    ["INTERNAL (code 500): authentication failed", outage],
    ["INVALID_ARGUMENT (code 400): the tool answered INTERNAL (code 500)", other],
    // The session has a model here, so the words are not a missing list's.
    [NO_MODEL_NOTICE, other]
  ] as const;
  const { runtime } = await scriptedRuntime(t, { counter: await turnCounter(t), turns: cases.map(([text]) => [notice(text), UNMETERED]) }, 1);
  for (const [text, expected] of cases) {
    assert.equal(await runtime.agent("go", { engine: "agy" }), null);
    const attempt = runtime.lastAgentRecord()?.attempts[0];
    assert.deepEqual(attempt?.classification, expected, text);
    assert.ok(attempt?.failure?.message.includes(text));
  }
});

test("the provider's error in agy's log decides what a notice stands for, whatever either's words", async (t) => {
  const outage = { class: "availability", rule: "agy.provider-internal-error" };
  const unreachable = { class: "availability", rule: "agy.provider-unreachable" };
  const other = { class: "unclassified", rule: "agy.turn-error" };
  const overloaded = { class: "availability", rule: "agy.overloaded" };
  const refused = { class: "availability", rule: "agy.authentication-failure" };
  const quota = { class: "availability", rule: "agy.quota-reached" };
  const timedOut = "The request timed out waiting for a response from the server. Please try again.";
  const disconnected = "There was a network issue connecting to the server, please try again.";
  const long = "word ".repeat(4_000);
  // The notice's words, and the failure agy 1.6.3 logs beside them: a model gateway's JSON error gives the notice its message alone.
  const cases = [
    ["Something odd happened", "UNIMPLEMENTED (code 501): Something odd happened", outage],
    ["Something odd happened", "INVALID_ARGUMENT (code 400): Something odd happened", other],
    ["Internal server error", "INVALID_ARGUMENT (code 400): Internal server error", other],
    ["The supplied data is incorrect.", "INVALID_ARGUMENT (code 501): The supplied data is incorrect.", other],
    ["max_tokens: 0 is less than the minimum of 1", "INTERNAL (code 500): max_tokens: 0 is less than the minimum of 1", outage],
    ["{\"type\":\"invalid_request_error\"}", "request failed (code 501): {\"type\":\"invalid_request_error\"}", other],
    // Whitespace the notice drops, a line agy's log cuts, and a response the notice gives only the message of.
    ["Gateway failure\r\nDetails here", "INTERNAL (code 501): Gateway failure\r\nDetails here", outage],
    ["Gateway failure", "INTERNAL (code 501): \n\u00a0Gateway failure \n", outage],
    ["Internal server error", "INVALID_ARGUMENT (code 501):  Internal server error", other],
    ["INTERNAL (code 501):", "INTERNAL (code 501):   ", outage],
    [long.trim(), `INTERNAL (code 501): ${long}`.slice(0, 14_900), outage],
    ["Gateway failure", "request failed (code 501): {\"error\":{\"code\":501,\"status\":501,\"message\":\"Gateway failure\"}}", outage],
    // A name is the provider's own text.
    ["Gateway failure", "error (code 501): Gateway failure", outage],
    ["Internal server error", "invalid_argument (code 501): Internal server error", other],
    ["Internal server error", "Bad Request (code 501): Internal server error", other],
    ["Gateway failure", "Error: Internal Server Error (code 501): Gateway failure", outage],
    ["Gateway failure", "Error: Bad Request (code 501): Gateway failure", other],
    ["Gateway failure", "transport error (Unimplemented, HTTP 501): Gateway failure: Error: Bad Request (code 501): Gateway failure", other],
    ["{\"error\":{\"code\":\"Bad Request\"}}", "request failed (code 501): {\"error\":{\"code\":\"Bad Request\"}}", other],
    // A provider can write what agy does of a lost connection or a timeout.
    [timedOut, `INVALID_ARGUMENT (code 501): ${timedOut}`, other],
    [disconnected, `INVALID_ARGUMENT (code 501): ${disconnected}`, other],
    [disconnected, `request failed (code 400): ${disconnected}`, other],
    [disconnected, `INTERNAL (code 501): ${disconnected}`, outage],
    [disconnected, "request failed: Post \"http://127.0.0.1:9/v1beta/models/x\": EOF", unreachable],
    // On its own connection to Google agy logs the message twice, and words the notice of a 504 or 408 itself.
    [timedOut, "transport error (DeadlineExceeded, HTTP 504): Deadline expired: DEADLINE_EXCEEDED (code 504): Deadline expired", outage],
    [timedOut, "transport error (DeadlineExceeded, HTTP 408): too slow: ABORTED (code 408): too slow", outage],
    [timedOut, "transport error (DeadlineExceeded, HTTP 504): Bad data: INVALID_ARGUMENT (code 504): Bad data", other],
    // With no log to read, only the standard wording of a server error stands for its status.
    ["Internal server error", null, outage],
    ["Bad Gateway", null, outage],
    ["Something odd happened", null, other],
    // An overload is known by the provider's status and its exact name for it, not by what else it says.
    ["The model is overloaded", "UNAVAILABLE (code 503): The model is overloaded", overloaded],
    ["The model is overloaded", "transport error (Unavailable, HTTP 503): The model is overloaded: UNAVAILABLE (code 503): The model is overloaded", overloaded],
    ["Something odd happened", "UNAVAILABLE (code 503): Something odd happened", overloaded],
    ["The model is overloaded", "INTERNAL (code 500): The model is overloaded", outage],
    ["The model is overloaded", "request failed (code 503): The model is overloaded", outage],
    ["The model is overloaded", "SERVICE UNAVAILABLE (code 503): The model is overloaded", outage],
    ["SERVICE UNAVAILABLE (code 503): busy", null, outage],
    ["The model is overloaded", "UNAVAILABLE (code 502): The model is overloaded", outage],
    ['Prompt refused: "UNAVAILABLE (code 503)"', 'INVALID_ARGUMENT (code 400): Prompt refused: "UNAVAILABLE (code 503)"', other],
    ['INVALID_ARGUMENT (code 400): Prompt refused: "UNAVAILABLE (code 503)"', null, other],
    ['Prompt refused: "UNAVAILABLE (code 503)"', null, other],
    ['The prompt failed with "UNAVAILABLE (code 503)"', null, other],
    ["Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): busy)", null, overloaded],
    ["INVALID_ARGUMENT (code 400): Our servers are experiencing high traffic", null, other],
    ["Our servers are experiencing high traffic", "INVALID_ARGUMENT (code 400): Our servers are experiencing high traffic", other],
    ['Prompt refused: "Our servers are experiencing high traffic"', null, other],
    // A used-up quota is what the notice says of the account, not what a refused request quotes.
    ["RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Resets in 1h.", null, quota],
    ["Your organization's prepaid balance is insufficient. Contact your administrator to add funds.", null, quota],
    ["Your organization's prepaid balance is insufficient.", "FAILED_PRECONDITION (code 400): Your organization's prepaid balance is insufficient.", quota],
    ['request failed (code 429): {"error":{"code":429,"message":"Individual quota reached.","status":"RESOURCE_EXHAUSTED"}}', null, quota],
    ['INVALID_ARGUMENT (code 400): Prompt refused: "quota reached"', null, other],
    ['Prompt refused: "quota reached"', 'INVALID_ARGUMENT (code 400): Prompt refused: "quota reached"', other],
    ['Prompt refused: "quota reached"', null, other],
    ["Prompt refused: resource_exhausted", "request failed (code 400): Prompt refused: resource_exhausted", other],
    ["Individual quota reached", "INVALID_ARGUMENT (code 400): Individual quota reached", other],
    ['Slow down: "quota reached"', 'RESOURCE_EXHAUSTED (code 429): Slow down: "quota reached"', { class: "availability", rule: "agy.rate-limit" }],
    ["authentication failed", "UNAVAILABLE (code 503): authentication failed", overloaded],
    ["UNAVAILABLE (code 503): authentication failed", null, overloaded],
    ["UNAVAILABLE (code 503): API key not valid. Please pass a valid API key.", null, overloaded],
    ["UNAUTHENTICATED (code 401): Who are you", null, refused],
    ["INVALID_ARGUMENT (code 400): API key not valid. Please pass a valid API key.", null, refused],
    ["request failed (code 429): Slow down", null, { class: "availability", rule: "agy.rate-limit" }],
    ["Your API key is missing the required permissions for this model", null, other],
    ['INVALID_ARGUMENT (code 400): Prompt refused: "Missing bearer or basic authentication"', null, other],
    ['Prompt refused: "invalid_api_key"', null, other],
    ['UNAVAILABLE (code 503): Prompt refused: "Missing bearer or basic authentication"', null, overloaded],
    ["The prompt is refused: it quotes INTERNAL (code 500)", null, other],
    ["invalid_argument (code 501): Internal server error", null, other],
    ["request failed with empty body (code 500)", null, outage]
  ] as const;
  const { runtime } = await scriptedRuntime(t, {
    counter: await turnCounter(t),
    turns: cases.map(([text, logged]) => [
      ...(logged === null ? [] : [{ log: `generating and executing: ${logged}` }, { log: "conversation title generation failed" }]), notice(text), UNMETERED
    ])
  }, 1);
  for (const [text, logged, expected] of cases) {
    assert.equal(await runtime.agent("go", { engine: "agy" }), null);
    assert.deepEqual(runtime.lastAgentRecord()?.attempts[0]?.classification, expected, `${text.slice(0, 80)} (${logged?.slice(0, 80)})`);
  }
});

test("a rate limit and a refused key in agy's log are availability, and the failure gives the logged status and name", async (t) => {
  const rateLimit = { class: "availability", rule: "agy.rate-limit" };
  const refused = { class: "availability", rule: "agy.authentication-failure" };
  const quota = { class: "availability", rule: "agy.quota-reached" };
  const other = { class: "unclassified", rule: "agy.turn-error" };
  const openAiKey = '{"error":{"message":"Incorrect API key provided: x.","type":"invalid_request_error","code":"invalid_api_key"}}';
  // The notice, the status, name and message agy 1.6.3 logs beside it, and whether the notice gives the first two itself.
  const cases: [string, number, string, string, { class: string; rule: string }, boolean][] = [
    ["Slow down", 429, "RESOURCE_EXHAUSTED", "Slow down", rateLimit, false],
    ["request failed (code 429): Slow down", 429, "request failed", "Slow down", rateLimit, true],
    ["request failed with empty body (code 429)", 429, "request failed with empty body", "", rateLimit, true],
    ["You have exhausted your quota on this model.", 429, "RESOURCE_EXHAUSTED", "You have exhausted your quota on this model.", quota, false],
    ["Who are you", 401, "UNAUTHENTICATED", "Who are you", refused, false],
    ["request failed with empty body (code 401)", 401, "request failed with empty body", "", refused, true],
    [`request failed (code 401): ${openAiKey}`, 401, "request failed", openAiKey, refused, true],
    ["API key not valid. Please pass a valid API key.", 400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key.", refused, false],
    ["No entry", 403, "UNAUTHENTICATED", "No entry", refused, false],
    ["Your API key lacks a permission", 403, "PERMISSION_DENIED", "Your API key lacks a permission", other, false],
    ["Something odd happened", 400, "INVALID_ARGUMENT", "Something odd happened", other, false],
    ["Something odd happened", 501, "UNIMPLEMENTED", "Something odd happened", { class: "availability", rule: "agy.provider-internal-error" }, false]
  ];
  const { runtime } = await scriptedRuntime(t, {
    counter: await turnCounter(t),
    turns: cases.map(([text, status, name, message]) => [
      { log: `generating and executing: ${name} (code ${status})${message === "" ? "" : `: ${message}`}` }, notice(text), UNMETERED
    ])
  }, 1);
  for (const [text, status, name, message, expected, given] of cases) {
    assert.equal(await runtime.agent("go", { engine: "agy" }), null);
    const attempt = runtime.lastAgentRecord()?.attempts[0];
    const label = `${text} (${status})`;
    assert.deepEqual(attempt?.classification, expected, label);
    assert.deepEqual((attempt?.diagnostics?.agy as JsonObject).logged_error, { status, name, message }, label);
    const said = attempt?.failure?.message ?? "";
    assert.ok(said.endsWith(given ? `⚠ ${text}` : `⚠ ${text} (in agy's log: ${name} (code ${status}))`), said);
    assert.equal(/Run `agy` and sign in, or, .*AGY_LLM_GATEWAY_API_KEY/.test(said), expected === refused, said);
  }
});

test("a rate limit in agy's log steps the call to its next chain entry", async (t) => {
  const { adapter } = await scriptedAdapter(t, { turns: [[{ log: "generating and executing: RESOURCE_EXHAUSTED (code 429): Slow down" }, notice("Slow down"), UNMETERED]] });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 3, engines: new EngineRegistry([adapter, codexAnswering("from codex")]) });
  t.after(() => runtime.close());
  assert.equal(await runtime.agent("go", { engine: "agy", fallback: [{ engine: "codex", model: "m" }] }), "from codex");
});

test("a notice with nothing in agy's log is recorded and read by its own words", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[notice("Slow down"), UNMETERED]] }, 1);
  assert.equal(await runtime.agent("go", { engine: "agy" }), null);
  const attempt = runtime.lastAgentRecord()?.attempts[0];
  assert.equal(attempt?.classification?.rule, "agy.turn-error");
  assert.ok(attempt?.failure?.message.endsWith("⚠ Slow down"));
  assert.equal("logged_error" in (attempt?.diagnostics?.agy as JsonObject), false);
});

test("a held agy session's failed turn is not judged by an earlier turn's error", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [
    [{ log: "generating and executing: INVALID_ARGUMENT (code 501): Bad data" }, notice("Bad data"), UNMETERED],
    [notice("There was a network issue connecting to the server, please try again."), UNMETERED]
  ] }, 1);
  const session = runtime.createWorkerSession({ engine: "agy" });
  for (const rule of ["agy.turn-error", "agy.provider-unreachable"]) {
    assert.equal(await session.send("go"), null);
    assert.equal(runtime.lastAgentRecord()?.attempts[0]?.classification?.rule, rule);
  }
});

test("a worker's message in the form of agy's notice is its answer where agy reports or records the model's words", async (t) => {
  const usage = { update: { sessionUpdate: "usage_update", used: 109, size: 1000 } };
  const text = "The quota table is empty.";
  await Promise.all(([
    [{ turns: [[notice(text), usage]] }, `⚠ ${text}`],
    [{ turns: [[notice(text), UNMETERED]], record: { bound: 192_000, modelMessage: `\n⚠ ${text}\n` } }, `⚠ ${text}`],
    [{ turns: [[notice("You have exhausted your quota on this model."), UNMETERED]], record: { bound: 192_000 } }, null]
  ] as [AgentScript, string | null][]).map(async ([script, answer]) => {
    const { runtime } = await scriptedRuntime(t, script, 1);
    assert.equal(await runtime.agent("go", { engine: "agy" }), answer);
  }));
});

test("a held agy turn that met a notice is sent again whole", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[notice(QUOTA_NOTICES[1]!), UNMETERED], [ECHO]] }, 2);
  const session = runtime.createWorkerSession({ engine: "agy" });
  t.after(() => session.close());
  assert.ok(String(await session.send("the task")).includes("the task"));
});

test("a lean start asked of agy leaves the worker to start as usual, and the record says so", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[say("done")]] });
  assert.equal(await runtime.agent("go", { engine: "agy", lean: true }), "done");
  const record = runtime.lastAgentRecord();
  assert.equal(record?.lean?.route, "unsupported");
  assert.deepEqual(keptOptions(record), [["lean", true]]);
});

/** The options a call's workers ran without, as its record names them. */
function keptOptions(record: RuntimeAgentRecord | null): unknown[] {
  return (record?.unhonouredOptions ?? []).map(({ option, requested }) => [option, requested]);
}

/** A runtime on a scripted agy, with an account of every `agy` it started. */
async function launchedRuntime(t: TestContext, script: AgentScript): Promise<{
  runtime: EnsembleRuntime; adapter: AgyEngineAdapter; launches: () => Promise<{ args: string[]; gateway: boolean }[]>;
}> {
  const log = path.join(await mkdtemp(path.join(tmpdir(), "ensemble-agy-launches-")), "launches");
  t.after(() => rm(path.dirname(log), { recursive: true, force: true }));
  const { adapter, dir } = await scriptedAdapter(t, { ...script, launches: log, counter: await turnCounter(t) });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 2, cwd: dir, engines: new EngineRegistry([adapter]) });
  t.after(() => runtime.close());
  return {
    runtime, adapter,
    launches: async () => existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; gateway: boolean }) : []
  };
}

test("a stripped agy worker runs as an agent without subagent tools, and with every listed skill excluded", async (t) => {
  const { runtime, adapter, launches } = await launchedRuntime(t, { skills: ["/skills/review", "/project/.agents/skills/deploy"], turns: [[say("one")], [say("two")]] });
  assert.equal(await runtime.agent("go", { engine: "agy", strip: ["skills", "agents"] }), "one");
  const strip = runtime.lastAgentRecord()?.strip;
  assert.deepEqual(strip?.requested, ["skills", "agents"]);
  assert.equal(strip?.enforcement.skills?.route, "config");
  assert.match(strip?.enforcement.skills?.detail ?? "", /deploy, review/);
  assert.equal(strip?.enforcement.agents?.route, "config");
  assert.doesNotMatch(strip?.enforcement.agents?.detail ?? "", /invoke_subagent/);

  assert.equal(await runtime.agent("again", { engine: "agy", strip: ["skills", "agents"] }), "two");
  const started = await launches();
  assert.ok(started.slice(0, 2).every(({ gateway }) => gateway), "the strip is confirmed before any worker starts");
  const workers = started.filter(({ gateway }) => !gateway);
  assert.equal(workers.length, 2, "no worker keeps the stand-in gateway");
  for (const { args } of started) assert.deepEqual(args, workers[0]!.args, "every worker loads what was confirmed");
  const directory = workers[0]!.args.at(-1)!;
  assert.ok(existsSync(directory));
  await adapter.close();
  assert.ok(!existsSync(directory), "the strip's directory goes with the adapter");
});

async function skillsDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-agy-skills-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const LIST = { listSkills: true };
const NOTHING_LISTED = "skills:";

for (const strip of [["skills"], ["skills", "agents"]] as const) {
  test(`a skill added while a worker stripped of ${strip.join(" and ")} runs is hidden from every turn agy starts`, async (t) => {
    const skillsFrom = await skillsDirectory(t);
    const add = (name: string): string => path.join(skillsFrom, name);
    const { runtime } = await launchedRuntime(t, {
      skillsFrom, addsFirst: add("before-the-first-message"),
      turns: [
        [LIST],
        [LIST, { add: add("during-a-command") }, tool("t1"), { turn: true }, LIST],
        [{ add: add("one") }, tool("t2"), { turn: true }, { add: add("two") }, tool("t3"), { turn: true }, LIST],
        [say("first")],
        [LIST],
        [{ add: add("held-during") }, tool("t4"), { turn: true }, LIST],
        [say("last")]
      ]
    });
    const go = (): Promise<unknown> => runtime.agent("go", { engine: "agy", strip: [...strip] });
    assert.equal(await go(), NOTHING_LISTED, "added between the preparation and the first message");
    assert.equal(await go(), NOTHING_LISTED, "added before an automatic follow-up");
    assert.equal(await go(), NOTHING_LISTED, "added before each of two automatic follow-ups");
    const session = runtime.createWorkerSession({ engine: "agy", strip: [...strip] });
    t.after(() => session.close());
    assert.equal(await session.send("one"), "first");
    await mkdir(add("between-messages"));
    assert.equal(await session.send("two"), NOTHING_LISTED, "added between two messages");
    assert.equal(await session.send("three"), NOTHING_LISTED, "added during a held worker's turn");
    assert.equal(await go(), "last");
    assert.match(runtime.lastAgentRecord()?.strip?.enforcement.skills?.detail ?? "", /before-the-first-message.*held-during/);
  });
}

test("a turn agy leaves stopped is taken up by a blank message, and the attempt counts what both replies used", async (t) => {
  const skillsFrom = await skillsDirectory(t);
  const { adapter, dir } = await scriptedAdapter(t, { skillsFrom, turns: [[say("so far"), { add: path.join(skillsFrom, "new") }, { turn: true }, say("the answer")]] });
  const strip: ("skills" | "agents")[] = ["skills", "agents"];
  const invocation = adapter.createInvocation("go", { cwd: dir, strip, preparedStrip: await adapter.prepareStrip(strip, { cwd: dir }) });
  const result = await invocation.runAttempt({ attempt: 1 });
  assert.equal(result.text, "the answer");
  assert.equal(result.deltaText, "so far\nthe answer");
  assert.deepEqual(result.tokenUsageEvents.map(({ total }) => total.totalTokens), [110, 220]);
  const prompts = transcriptText(result.transcripts![0]).trim().split("\n").map((line) => JSON.parse(line) as { type: string; text?: string }).filter(({ type }) => type === "prompt");
  assert.deepEqual(prompts.map(({ text }) => text!.trim() === ""), [false, true], "the task is sent once");
});

test("a reply without usage beside one that has it is spend agy did not tell", async (t) => {
  const skillsFrom = await skillsDirectory(t);
  const { adapter, dir } = await scriptedAdapter(t, { skillsFrom, turns: [[
    say("so far"), { add: path.join(skillsFrom, "new") }, { turn: true }, say("the answer"), UNMETERED
  ]] });
  const strip: ("skills" | "agents")[] = ["skills", "agents"];
  const invocation = adapter.createInvocation("go", { cwd: dir, strip, preparedStrip: await adapter.prepareStrip(strip, { cwd: dir }) });
  const { tokenUsageEvents } = await invocation.runAttempt({ attempt: 1 });
  assert.deepEqual(tokenUsageEvents.map(({ last }) => [last.totalTokens, last.unreadable]), [[110, undefined], [0, 1]]);
});

test("a stopped follow-up is taken up while a command agy already replied for still runs", async (t) => {
  const skillsFrom = await skillsDirectory(t);
  const command = { update: { sessionUpdate: "tool_call", name: "run_command", toolCallId: "long", status: "in_progress" } };
  const finished = { update: { sessionUpdate: "tool_call_update", toolCallId: "long", status: "completed" } };
  const { runtime } = await launchedRuntime(t, { skillsFrom, turns: [[command, { add: path.join(skillsFrom, "new") }, { turn: true }, finished, LIST]] });
  assert.equal(await runtime.agent("go", { engine: "agy", strip: ["skills", "agents"], timeoutMs: 20_000 }), NOTHING_LISTED);
});

test("a follow-up the guard stops once agy has already replied is taken up by a blank message", async (t) => {
  const skillsFrom = await skillsDirectory(t);
  const { runtime } = await launchedRuntime(t, { skillsFrom, turns: [[
    { update: command("long") }, { reply: true }, { add: path.join(skillsFrom, "new") }, { update: ended("long") }, { turn: true }, LIST
  ]] });
  // The deadline is far below the silence bound, which would end the wait if nothing took the turn up.
  assert.equal(await runtime.agent("go", { engine: "agy", strip: ["skills", "agents"], timeoutMs: 30_000, maxAttempts: 1 }), NOTHING_LISTED);
  const { attempts } = runtime.lastAgentRecord()!;
  assert.equal(attempts.length, 1);
});

/** A guard whose checks the test plays, and the prepared strip that carries it. */
function scriptedGuard(): { guard: { checking: boolean; leftStopped: boolean; showedMessage: boolean }; preparedStrip: PreparedStrip; watcher: () => AgyStripWatcher } {
  let watching: AgyStripWatcher | null = null;
  const guard = {
    env: {}, enforcement: {}, checking: false, leftStopped: false, showedMessage: true, close: () => undefined, unproven: async () => null,
    watch: (given: AgyStripWatcher | null) => { watching = given; },
    sending: () => { guard.leftStopped = false; }
  };
  const customisation = { directory: "/strip", agent: null, marker: "loaded" };
  return {
    guard, watcher: () => watching!,
    preparedStrip: { engine: "agy", requested: ["skills"], enforcement: {}, customisation, guard: async () => guard } as unknown as PreparedStrip
  };
}

/** Shows a stripped worker's strip loaded, and waits for its first message. */
const untilPrompted = (agent: ReturnType<typeof inProcessAgent>): Promise<void> => until(() => {
  agent.update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "loaded" }] });
  return agent.prompts.length === 1;
});

/** Waits until nothing holds the named pipe open to read: a writer can open one only while something does. */
const untilUnread = (pipe: string): Promise<void> => until(() => {
  try {
    closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK));
    return false;
  } catch {
    return true;
  }
});

const command = (toolCallId: string): Record<string, unknown> => ({ sessionUpdate: "tool_call", name: "run_command", toolCallId, status: "in_progress" });
const ended = (toolCallId: string): Record<string, unknown> => ({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
const OCCUPANCY = { sessionUpdate: "usage_update", used: 500, size: 1000 };

test("the silence bound of a wait does not run on through the message that takes up its stopped turn", async (t) => {
  const agent = inProcessAgent(t);
  const adapter = new AgyEngineAdapter({ commands: agent.commands });
  t.after(() => adapter.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const { guard, preparedStrip, watcher } = scriptedGuard();
  const pending = adapter.createInvocation("go", { cwd: process.cwd(), strip: ["skills"], preparedStrip }).runAttempt({ attempt: 1 });
  await untilPrompted(agent);
  agent.update(command("short"));
  agent.prompts[0]?.answer("end_turn");
  await flush();
  agent.update(ended("short"));
  await flush();
  watcher().onTurnStart();
  guard.leftStopped = true;
  watcher().onTurnStopped();
  t.mock.timers.tick(2_000);
  await until(() => agent.prompts.length === 2);
  t.mock.timers.tick(20 * 60_000);
  assert.equal(agent.cancels(), 0);
  agent.update(say("Done.").update);
  agent.prompts[1]?.answer("end_turn");
  assert.equal((await pending).text, "Done.");
});

test("a restarted turn still being checked when agy replies is waited for, and its follow-up is the answer", async (t) => {
  const agent = inProcessAgent(t);
  const adapter = new AgyEngineAdapter({ commands: agent.commands });
  t.after(() => adapter.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const { guard, preparedStrip, watcher } = scriptedGuard();
  let settled = false;
  const pending = adapter.createInvocation("go", { cwd: process.cwd(), strip: ["skills"], preparedStrip }).runAttempt({ attempt: 1 })
    .finally(() => { settled = true; });
  await untilPrompted(agent);
  agent.update(say("Waiting on it.").update);
  guard.checking = true;
  watcher().onTurnStart();
  agent.prompts[0]?.answer("end_turn");
  await flush();
  // The usage of the words before it can come after the check began.
  agent.update(say("Still waiting.").update);
  agent.update(OCCUPANCY);
  await flush();
  t.mock.timers.tick(30_000);
  await flush();
  assert.equal(settled, false);
  assert.equal(agent.prompts.length, 1, "no blank message is sent beside the restart");
  guard.checking = false;
  agent.update(tool("t1").update as Record<string, unknown>);
  agent.update(say("Done.").update);
  agent.update(OCCUPANCY);
  await flush();
  t.mock.timers.tick(1_000);
  assert.equal((await pending).text, "Done.");
});

/** An in-process agent whose worker keeps agy's record of its conversation in a directory of the test's. */
async function recordedAgent(t: TestContext, options: Parameters<typeof inProcessAgent>[1] = {}): Promise<{ agent: ReturnType<typeof inProcessAgent>; adapter: AgyEngineAdapter; record: string }> {
  const home = await skillsDirectory(t);
  const record = agyConversationRecordPath({ HOME: home }, home, "held");
  await mkdir(path.dirname(record), { recursive: true });
  const agent = inProcessAgent(t, options);
  const adapter = new AgyEngineAdapter({ commands: agent.commands, workerEnv: { HOME: home } });
  t.after(() => adapter.close());
  return { agent, adapter, record };
}

test("a worker's own warning line does not end the wait when its last command ends just after it", async (t) => {
  const { agent, adapter, record } = await recordedAgent(t);
  const warning = notice("Nearly there.");
  await writeFile(record, `${JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", content: warning.update.content.text })}\n`);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  let settled = false;
  const pending = adapter.createInvocation("go", { cwd: process.cwd() }).runAttempt({ attempt: 1 }).finally(() => { settled = true; });
  await until(() => agent.prompts.length === 1);
  agent.update(command("long"));
  agent.prompts[0]?.answer("end_turn");
  await flush();
  agent.update(warning.update);
  agent.update(ended("long"));
  await flush();
  t.mock.timers.tick(250);
  await new Promise((resolve) => setImmediate(() => void readFile(record).then(resolve)));
  for (let turns = 0; turns < 20; turns += 1) await flush();
  assert.equal(settled, false);
  agent.update(say("All done.").update);
  agent.update(OCCUPANCY);
  await flush();
  t.mock.timers.tick(250);
  assert.equal((await pending).text, "All done.");
});

test("a notice whose words are still being looked up when its turn ends does not cancel the next turn", async (t) => {
  const { agent, adapter, record } = await recordedAgent(t);
  // Reading a named pipe lasts until its writer closes it.
  const pipe = path.join(path.dirname(record), "pipe");
  execFileSync("mkfifo", [pipe]);
  await link(pipe, record);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const session = adapter.createSession({ cwd: process.cwd() }, { onLost: () => assert.fail("the held session was lost") });
  const first = session.beginTurn("one", {}).runAttempt({ attempt: 1 });
  await until(() => agent.prompts.length === 1);
  agent.update(command("long"));
  agent.prompts[0]?.answer("end_turn");
  await flush();
  agent.update(notice("Nearly there.").update);
  await flush();
  t.mock.timers.tick(250);
  let writer: number | undefined;
  await until(() => {
    try { writer ??= openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK); } catch { /* Nobody reads it yet. */ }
    return writer !== undefined;
  });
  await rm(record);
  await writeFile(record, "");
  agent.update(ended("long"));
  agent.update(say("One.").update);
  agent.update(OCCUPANCY);
  await flush();
  t.mock.timers.tick(250);
  assert.equal((await first).text, "One.");

  const second = session.beginTurn("two", {}).runAttempt({ attempt: 1 });
  await until(() => agent.prompts.length === 2);
  agent.update(command("another"));
  closeSync(writer!);
  await untilUnread(pipe);
  for (let turns = 0; turns < 20; turns += 1) await flush();
  assert.equal(agent.cancels(), 0);
  agent.update(ended("another"));
  agent.update(say("Two.").update);
  agent.prompts[1]?.answer("end_turn");
  assert.equal((await second).text, "Two.");
});

test("a notice still being looked up when its wait ends does not cancel the message that takes up a stopped turn", async (t) => {
  const { agent, adapter, record } = await recordedAgent(t);
  const pipe = path.join(path.dirname(record), "pipe");
  execFileSync("mkfifo", [pipe]);
  await link(pipe, record);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const { guard, preparedStrip, watcher } = scriptedGuard();
  const pending = adapter.createInvocation("go", { cwd: process.cwd(), strip: ["skills"], preparedStrip }).runAttempt({ attempt: 1 });
  await untilPrompted(agent);
  agent.update(command("long"));
  agent.prompts[0]?.answer("end_turn");
  await flush();
  agent.update(notice("Nearly there.").update);
  await flush();
  t.mock.timers.tick(250);
  let writer: number | undefined;
  await until(() => {
    try { writer ??= openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK); } catch { /* Nobody reads it yet. */ }
    return writer !== undefined;
  });
  await rm(record);
  await writeFile(record, "");
  agent.update(ended("long"));
  await flush();
  watcher().onTurnStart();
  guard.leftStopped = true;
  watcher().onTurnStopped();
  t.mock.timers.tick(2_000);
  await until(() => agent.prompts.length === 2);
  closeSync(writer!);
  await untilUnread(pipe);
  for (let turns = 0; turns < 20; turns += 1) await flush();
  assert.equal(agent.cancels(), 0);
  agent.update(say("Done.").update);
  agent.prompts[1]?.answer("end_turn");
  assert.equal((await pending).text, "Done.");
});

for (const restarts of [false, true]) {
  test(`a follow-up stopped after agy's reply ${restarts ? "is agy's to start again" : "is taken up by a blank message where agy leaves it"}`, async (t) => {
    const agent = inProcessAgent(t);
    const adapter = new AgyEngineAdapter({ commands: agent.commands });
    t.after(() => adapter.close());
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
    const { guard, preparedStrip, watcher } = scriptedGuard();
    const pending = adapter.createInvocation("go", { cwd: process.cwd(), strip: ["skills"], preparedStrip }).runAttempt({ attempt: 1 });
    await untilPrompted(agent);
    agent.update({ sessionUpdate: "tool_call", name: "run_command", toolCallId: "short", status: "in_progress" });
    agent.prompts[0]?.answer("end_turn", { totalTokens: 42 });
    await flush();
    agent.update({ sessionUpdate: "tool_call_update", toolCallId: "short", status: "completed" });
    await flush();
    watcher().onTurnStart();
    guard.leftStopped = true;
    watcher().onTurnStopped();
    t.mock.timers.tick(1_000);
    if (restarts) {
      watcher().onTurnStart();
      guard.leftStopped = false;
    }
    t.mock.timers.tick(5_000);
    if (!restarts) await until(() => agent.prompts.length === 2);
    await flush();
    agent.update(say("Done.").update);
    agent.update({ sessionUpdate: "usage_update", used: 500, size: 1000 });
    if (!restarts) agent.prompts[1]?.answer("end_turn", { totalTokens: 7 });
    await flush();
    t.mock.timers.tick(1_000);
    assert.equal((await pending).text, "Done.");
    assert.equal(agent.prompts.length, restarts ? 1 : 2);
  });
}

test("a skill in a subagent's own workspace is hidden from its turn", async (t) => {
  const workspace = await skillsDirectory(t);
  const { runtime } = await launchedRuntime(t, {
    turns: [[{ add: path.join(workspace, ".agents", "skills", "in-the-branch") }, { turn: workspace }, LIST]]
  });
  assert.equal(await runtime.agent("go", { engine: "agy", strip: ["skills"] }), NOTHING_LISTED);
});

test("a skill one stripped worker's look excluded is hidden from a turn another had already started", async (t) => {
  const skillsFrom = await skillsDirectory(t);
  const { runtime } = await launchedRuntime(t, {
    skillsFrom, turns: Array.from({ length: 4 }, (_, index) => [{ add: path.join(skillsFrom, `by-${index}`) }, tool("t1"), { turn: true }, LIST])
  });
  const answers = await Promise.all([1, 2, 3, 4].map(() => runtime.agent("go", { engine: "agy", strip: ["skills"] })));
  assert.deepEqual(answers, [NOTHING_LISTED, NOTHING_LISTED, NOTHING_LISTED, NOTHING_LISTED]);
});

test("a skill agy cannot hide, added while a stripped worker runs, ends the turn and fails the attempt with what it showed", async (t) => {
  const unhideableFrom = await skillsDirectory(t);
  const { adapter, dir } = await scriptedAdapter(t, { unhideableFrom, turns: [
    [say("so far"), { add: path.join(unhideableFrom, "pinned") }, { turn: true }, say("listed it")],
    [say("after")]
  ] });
  const preparedStrip = await adapter.prepareStrip(["skills"], { cwd: dir });
  const session = adapter.createSession({ cwd: dir, strip: ["skills"], preparedStrip });
  const first = await session.beginTurn("first", {}).runAttempt({ attempt: 1 });
  assert.equal(first.attemptFailure?.kind, "agy-strip-refused");
  assert.match(first.attemptFailure.message, /still lists .*pinned/);
  assert.equal(first.text, "so far");
  assert.equal(first.transcripts?.length, 1);
  assert.deepEqual(first.stripEnforcement, {});
  assert.equal((await session.beginTurn("second", {}).runAttempt({ attempt: 1 })).attemptFailure?.kind, "agy-strip-refused", "while it is there");
  await rm(path.join(unhideableFrom, "pinned"), { recursive: true });
  assert.equal((await session.beginTurn("third", {}).runAttempt({ attempt: 1 })).attemptFailure, undefined, "the session takes messages once it is gone");
  await session.close();
});

test("a held agy worker whose message was stopped before its model saw it is sent the task again", async (t) => {
  const unhideableFrom = await skillsDirectory(t);
  const { adapter, dir } = await scriptedAdapter(t, { unhideableFrom, addsFirst: path.join(unhideableFrom, "pinned"), turns: [[ECHO]] });
  const preparedStrip = await adapter.prepareStrip(["skills"], { cwd: dir });
  const session = adapter.createSession({ cwd: dir, strip: ["skills"], preparedStrip });
  t.after(() => session.close());
  const task = "Count the lighthouses in atlas.txt.";
  const turn = session.beginTurn(task, {});
  const { attemptFailure } = await turn.runAttempt({ attempt: 1 });
  assert.equal(attemptFailure?.kind, "agy-strip-refused");
  await rm(path.join(unhideableFrom, "pinned"), { recursive: true });
  const { text } = await turn.runAttempt({ attempt: 2, previousFailure: attemptFailure });
  assert.equal(text, laterTurnPrompt({ task }), "the refused strip is not the worker's to mend");
});

for (const [when, shown, resends] of [
  ["before its model saw the task", [false], true],
  ["as a blank message took up a follow-up", [true, false], false]
] as const) {
  for (const by of ["a refused strip", "the deadline"] as const) {
    test(`a held agy worker stopped by ${by} ${when} is sent ${resends ? "the task again" : "a correction alone"}`, async (t) => {
      const agent = inProcessAgent(t);
      const adapter = new AgyEngineAdapter({ commands: agent.commands });
      t.after(() => adapter.close());
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
      const { guard, preparedStrip, watcher } = scriptedGuard();
      const session = adapter.createSession({ cwd: process.cwd(), strip: ["skills"], preparedStrip, timeoutMs: 60_000 });
      const task = "Count the lighthouses in atlas.txt.";
      const turn = session.beginTurn(task, {});
      const first = turn.runAttempt({ attempt: 1 }).then(({ attemptFailure }) => attemptFailure!, (error: Error) => ({ kind: error.name, message: error.message }));
      await untilPrompted(agent);
      guard.showedMessage = shown[0];
      if (shown.length > 1) {
        guard.leftStopped = true;
        agent.prompts[0]!.answer("end_turn");
        await until(() => agent.prompts.length === 2);
        guard.showedMessage = false;
      }
      if (by === "the deadline") t.mock.timers.tick(60_000);
      else watcher().onRefused({ kind: "agy-strip-refused", message: "still listed" });
      const failure = await first;
      assert.equal(failure.kind, by === "the deadline" ? "TurnTimeoutError" : "agy-strip-refused");
      const before = agent.prompts.length;
      const second = turn.runAttempt({ attempt: 2, previousFailure: failure });
      await until(() => agent.prompts.length === before + 1);
      const { text } = agent.prompts[before]!;
      // This agent keeps no record, so nothing shows the session holds the opening.
      assert.equal(text, resends ? openingPrompt({ task, previousFailure: failure }) : inSessionCorrection(failure));
      guard.showedMessage = true;
      agent.update(say("Three.").update);
      agent.prompts[before]!.answer("end_turn");
      assert.equal((await second).text, "Three.");
    });
  }
}

test("a held agy worker's correction stopped before its model saw it does not have the task sent twice", async (t) => {
  const unhideableFrom = await skillsDirectory(t);
  const pinned = path.join(unhideableFrom, "pinned");
  const { adapter, dir } = await scriptedAdapter(t, { unhideableFrom, turns: [[say("not an answer")], [ECHO]] });
  const preparedStrip = await adapter.prepareStrip(["skills"], { cwd: dir });
  const session = adapter.createSession({ cwd: dir, strip: ["skills"], preparedStrip });
  t.after(() => session.close());
  const turn = session.beginTurn("Count the lighthouses in atlas.txt.", {});
  assert.equal((await turn.runAttempt({ attempt: 1 })).text, "not an answer");
  await mkdir(pinned);
  const { attemptFailure } = await turn.runAttempt({ attempt: 2, previousFailure: { kind: "invalid-json", message: "none" } });
  assert.equal(attemptFailure?.kind, "agy-strip-refused");
  await rm(pinned, { recursive: true });
  const { text } = await turn.runAttempt({ attempt: 3, previousFailure: attemptFailure });
  assert.equal(text, inSessionCorrection(attemptFailure));
});

test("a skill agy cannot hide, added while a stripped worker runs, has a fresh agy worker answer without the strip and moves no chain on, whatever the skill is called", async (t) => {
  const unhideableFrom = await skillsDirectory(t);
  const { adapter, dir } = await scriptedAdapter(t, {
    unhideableFrom, turns: [[say("so far"), tool("t1"), { add: path.join(unhideableFrom, "invalid-api-key") }, { turn: true }, say("listed it")]]
  });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 2, cwd: dir, engines: new EngineRegistry([adapter, codexAnswering("from codex")]) });
  t.after(() => runtime.close());
  assert.equal(await runtime.agent("go", { engine: "agy", strip: ["skills"], fallback: [{ engine: "codex", model: "m" }], maxAttempts: 1 }), "listed it");
  const record = runtime.lastAgentRecord()!;
  const { attempts } = record;
  assert.deepEqual(attempts.map(({ failure, classification }) => [failure?.kind, classification?.class, classification?.rule]),
    [["agy-strip-refused", "unclassified", "agy.strip-refused"], [undefined, undefined, undefined]], "the bound of one attempt is not spent on it");
  assert.deepEqual(keptOptions(record), [["strip", ["skills"]]]);
  assert.match(record.unhonouredOptions?.[0]?.reason ?? "", /invalid-api-key/);
  assert.deepEqual(record.strip, { requested: ["skills"], enforcement: {} });
  assert.equal(attempts[0]?.rawOutput, "so far", "what came before a tool call is kept");
});

test("an unchecked worker's words are all kept where its turn failed for another reason", async (t) => {
  const { runtime } = await scriptedRuntime(t, { unhooked: [0], turns: [[say("Looking."), tool("t1"), say("Stopped."), { stop: "refusal" }]] }, 1);
  assert.equal(await runtime.agent("go", { engine: "agy", strip: ["skills"] }), null);
  const attempt = runtime.lastAgentRecord()?.attempts[0];
  assert.equal(attempt?.failure?.kind, "agy-stop-reason");
  assert.equal(attempt.rawOutput, "Looking.\nStopped.");
});

test("an agy that does not stop a turn at the hook a skills strip needs runs without the strip where that can be seen before a worker starts, and fails the turn where it cannot", async (t) => {
  const go = async (hooks: "never" | "unheeded" | "signed-out"): Promise<{ workers: number; settled: unknown; failures: string[]; record: RuntimeAgentRecord }> => {
    const { runtime, launches } = await launchedRuntime(t, { turns: [[say("unguarded")]], hooks });
    const settled = await runtime.agent("go", { engine: "agy", strip: ["skills"] }).catch((error: unknown) => error);
    const record = runtime.lastAgentRecord()!;
    const failures = record.attempts.map(({ failure }) => `${failure?.kind}: ${failure?.message}`);
    return { workers: (await launches()).filter(({ gateway }) => !gateway).length, settled, failures, record };
  };
  const [never, unheeded, signedOut] = await Promise.all([go("never"), go("unheeded"), go("signed-out")]);
  for (const [{ workers, settled, record }, reason] of [[never, /did not run the hook/], [unheeded, /did not heed the hook/]] as const) {
    assert.equal(workers, 1);
    assert.equal(settled, "unguarded");
    assert.deepEqual(keptOptions(record), [["strip", ["skills"]]]);
    assert.match(record.unhonouredOptions?.[0]?.reason ?? "", reason);
    assert.deepEqual(record.strip, { requested: ["skills"], enforcement: {} });
  }
  assert.equal(signedOut.settled, null, "a worker that ran is a failed call");
  assert.equal(signedOut.workers, 2, "each attempt has a worker of its own");
  assert.equal(signedOut.failures.length, 2);
  for (const failure of signedOut.failures) assert.match(failure, /^agy-strip-unchecked: .*called its model without running the hook/);
});

for (const [kind, script, messages] of [
  ["a first message, whose reply carries no usage", { unhooked: [0], turns: [[say("unguarded"), UNMETERED]] }, 1],
  ["a later message", { unhooked: [1], turns: [[say("guarded")], [say("unguarded")]] }, 2],
  ["an automatic follow-up", { unhooked: [1], turns: [[tool("t1"), { turn: true }, say("unguarded")]] }, 1],
  ["a subagent's", { unhooked: [1], turns: [[{ turn: tmpdir() }, say("told by an unguarded subagent")]] }, 1]
] as [string, AgentScript, number][]) {
  test(`a stripped agy worker's answer is dropped where the hook did not run for a turn: ${kind}`, async (t) => {
    const { runtime } = await scriptedRuntime(t, script, 1);
    const session = runtime.createWorkerSession({ engine: "agy", strip: ["skills"] });
    t.after(() => session.close());
    for (let guarded = 1; guarded < messages; guarded += 1) assert.equal(await session.send("go"), "guarded");
    assert.equal(await session.send("go"), null);
    const attempt = runtime.lastAgentRecord()?.attempts.at(-1);
    assert.equal(attempt?.failure?.kind, "agy-strip-unchecked");
    assert.match(attempt.failure.message, /called its model without running the hook/);
    assert.deepEqual(attempt.classification, { class: "unclassified", rule: "agy.strip-unchecked" });
    assert.match(String(attempt.rawOutput), /unguarded/, "the record keeps what the worker said");
    assert.deepEqual(runtime.lastAgentRecord()?.strip, { requested: ["skills"], enforcement: {} }, "the record claims no strip");
  });
}

test("a held agy worker's later turn that ran unchecked ends the session, which sends its worker nothing more", async (t) => {
  const { runtime, launches } = await launchedRuntime(t, { unhooked: [1], turns: [[say("guarded")], [say("unguarded")], [say("after")]] });
  const session = runtime.createWorkerSession({ engine: "agy", strip: ["skills"] });
  t.after(() => session.close());
  assert.equal(await session.send("one"), "guarded");
  assert.equal(await session.send("two"), null);
  assert.deepEqual(runtime.lastAgentRecord()?.attempts.map(({ failure }) => failure?.kind), ["agy-strip-unchecked", "session-lost"]);
  assert.match(runtime.lastAgentRecord()?.attempts[1]?.failure?.message ?? "", /ran without the check its "skills" strip needs/);
  assert.ok(session.lost);
  assert.equal(await session.send("three"), null);
  const later = runtime.lastAgentRecord();
  assert.deepEqual(later?.attempts.map(({ failure }) => failure?.kind), ["session-lost"]);
  assert.deepEqual(later?.strip, { requested: ["skills"], enforcement: {} });
  assert.equal((await launches()).filter(({ gateway }) => !gateway).length, 1);
});

test("a held agy session is lost to a turn that ran unchecked after one nothing shows it holds", async (t) => {
  const agent = inProcessAgent(t);
  const adapter = new AgyEngineAdapter({ commands: agent.commands });
  t.after(() => adapter.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const { guard, preparedStrip } = scriptedGuard();
  const session = adapter.createSession({ cwd: process.cwd(), strip: ["skills"], preparedStrip, timeoutMs: 60_000 });
  const first = assert.rejects(session.beginTurn("one", {}).runAttempt({ attempt: 1 }), TurnTimeoutError);
  await untilPrompted(agent);
  t.mock.timers.tick(60_000);
  agent.prompts[0]!.answer("cancelled");
  await first;
  const second = session.beginTurn("two", {}).runAttempt({ attempt: 1 });
  await until(() => agent.prompts.length === 2);
  Object.assign(guard, { broken: true, unproven: async () => ({ kind: "agy-strip-unchecked", message: "no check ran" }) });
  agent.prompts[1]!.answer("end_turn");
  assert.equal((await second).attemptFailure?.kind, "agy-strip-unchecked");
  assert.equal((await session.beginTurn("three", {}).runAttempt({ attempt: 1 })).attemptFailure?.kind, "session-lost");
});

for (const [when, maxAttempts] of [["its retry", 2], ["the next message", 1]] as const) {
  test(`a held agy session whose first turn ran unchecked opens another worker for ${when}`, async (t) => {
    const { adapter, dir } = await scriptedAdapter(t, {
      unhookedOnce: await turnCounter(t), counter: await turnCounter(t), turns: [[say("unguarded")], [ECHO], [say("two")]]
    });
    const runtime = new EnsembleRuntime({ defaultMaxAttempts: maxAttempts, cwd: dir, engines: new EngineRegistry([adapter]) });
    t.after(() => runtime.close());
    const session = runtime.createWorkerSession({ engine: "agy", strip: ["skills"] });
    t.after(() => session.close());
    const task = "Count the lighthouses in atlas.txt.";
    if (maxAttempts === 1) assert.equal(await session.send(task), null);
    const answer = await session.send(task);
    const failure = runtime.lastAgentRecord()!.attempts[0]!.failure;
    assert.equal(answer, openingPrompt({ task }), "the new worker is given the opening whole");
    assert.equal(failure?.kind, maxAttempts === 2 ? "agy-strip-unchecked" : undefined);
    assert.match(runtime.lastAgentRecord()?.strip?.enforcement.skills?.detail ?? "", /checked again as each turn starts/);
    assert.equal(await session.send("next"), "two");
    assert.equal(session.lost, false);
  });
}

test("a stripped leg whose answer cannot be shown to be checked leaves a fan-out its other answers", async (t) => {
  const { adapter, dir } = await scriptedAdapter(t, { keepsNoRecord: true, turns: [[say("who knows")]] });
  const codex = codexAnswering("from codex");
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 2, cwd: dir, engines: new EngineRegistry([adapter, codex]) });
  t.after(() => runtime.close());
  const [envelope, other, plain] = await parallel<unknown>([
    () => runtime.agent("go", { engine: "agy", strip: ["skills"], fallback: [{ engine: "codex", model: "m" }], identity: true }),
    () => runtime.agent("go", { engine: "codex", model: "m" }),
    () => runtime.agent("go", { engine: "agy", strip: ["skills"], maxAttempts: 1 })
  ], () => undefined) as [{ output: unknown; failure: { kind: string; message: string } | null }, unknown, unknown];
  assert.deepEqual([other, plain], ["from codex", null]);
  assert.equal(envelope.output, null, "a worker that answered moves no chain on");
  assert.equal(envelope.failure?.kind, "agy-strip-unchecked");
  assert.match(envelope.failure.message, /does not show the answer's model call/);
});

for (const fallback of [true, false]) {
  test(`a stripped agy worker whose skills cannot be read again ${fallback ? "passes the call to its next fallback entry" : "spends its attempts where no fallback entry is left"}`, async (t) => {
    const skillsFrom = await skillsDirectory(t);
    const { adapter, dir } = await scriptedAdapter(t, { skillsFrom, addsFirst: path.join(skillsFrom, "new"), turns: [[say("unseen")]] });
    const prepare = adapter.prepareStrip.bind(adapter);
    t.mock.method(adapter, "prepareStrip", async (...given: Parameters<typeof prepare>) => {
      const prepared = await prepare(...given) as PreparedAgyStrip;
      // In the way of the exclusion the skill added next needs.
      await mkdir(path.join(prepared.customisation.directory, ".agents", "skills.json.next"));
      return prepared;
    });
    const runtime = new EnsembleRuntime({ defaultMaxAttempts: 2, cwd: dir, engines: new EngineRegistry([adapter, codexAnswering("from codex")]) });
    t.after(() => runtime.close());
    const answer = await runtime.agent("go", { engine: "agy", strip: ["skills"], ...(fallback ? { fallback: [{ engine: "codex", model: "m" }] } : {}) });
    assert.equal(answer, fallback ? "from codex" : null);
    const unread = runtime.lastAgentRecord()!.attempts.filter(({ failure }) => failure?.kind === "agy-strip-unread");
    assert.equal(unread.length, fallback ? 1 : 2);
    assert.deepEqual(unread[0]?.classification, { class: "availability", rule: "agy.strip-unread" });
    assert.match(unread[0]?.failure?.message ?? "", /could not be checked as a turn of the agy worker started.*skills\.json/);
    assert.equal(unread[0]?.rawOutput, null, "its model was never called");
  });
}

test("a quota agy reports is the failure of a stripped worker's turn, whatever its strip shows", async (t) => {
  const { adapter, dir } = await scriptedAdapter(t, { unhooked: [0], turns: [[notice(QUOTA_NOTICES[0]!)]] });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 1, cwd: dir, engines: new EngineRegistry([adapter, codexAnswering("from codex")]) });
  t.after(() => runtime.close());
  assert.equal(await runtime.agent("go", { engine: "agy", strip: ["skills"], fallback: [{ engine: "codex", model: "m" }] }), "from codex");
  assert.equal(runtime.lastAgentRecord()?.attempts[0]?.failure?.kind, "agy-quota-reached");
});

test("a strip that agy does not load again while a worker runs fails the turn being started", async (t) => {
  const { adapter, dir } = await scriptedAdapter(t, { turns: [[say("one")], [say("two")]] });
  const preparedStrip = await adapter.prepareStrip(["skills"], { cwd: dir }) as PreparedAgyStrip;
  const session = adapter.createSession({ cwd: dir, strip: ["skills"], preparedStrip }, { onLost: () => undefined });
  t.after(() => session.close());
  assert.equal((await session.beginTurn("one", {}).runAttempt({ attempt: 1 })).text, "one");
  const { directory, marker } = preparedStrip.customisation;
  const skills = path.join(directory, ".agents", "skills");
  await Promise.all([skills, path.join(skills, marker)].map((sealed) => chmod(sealed, 0o700)));
  await rm(path.join(skills, marker), { recursive: true });
  const { attemptFailure } = await session.beginTurn("two", {}).runAttempt({ attempt: 1 });
  assert.equal(attemptFailure?.kind, "agy-strip-unread");
  assert.match(attemptFailure.message, /did not show the strip loaded/);
});

test("a stripped agy worker's answer is dropped where agy's record does not show its model call", async (t) => {
  const { runtime } = await scriptedRuntime(t, { keepsNoRecord: true, turns: [[say("who knows")]] }, 1);
  assert.equal(await runtime.agent("go", { engine: "agy", strip: ["skills"] }), null);
  assert.match(runtime.lastAgentRecord()?.attempts[0]?.failure?.message ?? "", /record of the conversation \(.*transcript_full\.jsonl\) does not show/);
  assert.equal(await runtime.agent("go", { engine: "agy", strip: ["agents"] }), "who knows", "an agents strip rests on the agent agy loaded");
});

test("a stripped agy worker's record names the skills hidden while it ran", async (t) => {
  const skillsFrom = await skillsDirectory(t);
  const { runtime } = await scriptedRuntime(t, { skillsFrom, turns: [[tool("t1"), { add: path.join(skillsFrom, "mid-turn") }, { turn: true }, say("one")], [say("two")], [{ exit: 1 }]] });
  const session = runtime.createWorkerSession({ engine: "agy", strip: ["skills", "agents"] });
  t.after(() => session.close());
  const detail = (): string => runtime.lastAgentRecord()?.strip?.enforcement.skills?.detail ?? "";
  assert.equal(await session.send("one"), "one");
  assert.match(detail(), /excluding mid-turn;/);
  await mkdir(path.join(skillsFrom, "between-turns"));
  assert.equal(await session.send("two"), "two");
  assert.match(detail(), /excluding between-turns, mid-turn;/);
  for (const lost of ["three", "four"]) {
    assert.equal(await session.send(lost), null);
    assert.match(detail(), /excluding between-turns, mid-turn;/, "a turn the worker never took keeps the account of those it did");
  }
  assert.equal(runtime.lastAgentRecord()?.strip?.enforcement.agents?.route, "config");
});

test("a skill agy ships and offers only a signed-in session is hidden from the worker", async (t) => {
  const { adapter, dir } = await scriptedAdapter(t, { signedInSkills: ["/builtin/skills/shipped"], turns: [[LIST]] });
  await mkdir(path.join(dir, ".gemini", "antigravity-cli", "builtin", "skills", "shipped"), { recursive: true });
  const preparedStrip = await adapter.prepareStrip(["skills"], { cwd: dir });
  const result = await adapter.createInvocation("go", { cwd: dir, strip: ["skills"], preparedStrip }).runAttempt({ attempt: 1 });
  assert.equal(result.text.trim(), NOTHING_LISTED);
});

test("a strip whose exclusions could not be written once is prepared again when they can be", async (t) => {
  const skillsFrom = await skillsDirectory(t);
  const { adapter, dir } = await scriptedAdapter(t, { skillsFrom });
  const { customisation } = await adapter.prepareStrip(["skills"], { cwd: dir }) as PreparedAgyStrip;
  await mkdir(path.join(skillsFrom, "late"));
  const inTheWay = path.join(customisation.directory, ".agents", "skills.json.next");
  await mkdir(inTheWay);
  await assert.rejects(adapter.prepareStrip(["skills"], { cwd: dir }), AgySubstrateRefusedError);
  await rm(inTheWay, { recursive: true });
  await adapter.prepareStrip(["skills"], { cwd: dir });
});

test("a held agy worker is stripped when it opens", async (t) => {
  const { runtime, launches } = await launchedRuntime(t, { turns: [[say("one")], [say("two")]] });
  const session = runtime.createWorkerSession({ engine: "agy", strip: ["agents"] });
  t.after(() => session.close());
  assert.equal(await session.send("first"), "one");
  assert.equal(await session.send("second"), "two");
  const started = await launches();
  assert.deepEqual(started.map(({ gateway }) => gateway), [true, false]);
  assert.deepEqual(started.map(({ args }) => args.slice(0, 2)), [["acp", "--agent"], ["acp", "--agent"]]);
});

test("agy runs a worker unstripped where its preparation shows it would not deliver the strip", async (t) => {
  const cases: [AgentScript, "skills" | "agents", RegExp][] = [
    [{ unhideable: ["/home/.gemini/antigravity-cli/skills/pinned"] }, "skills", /still lists \/home\/\.gemini\/antigravity-cli\/skills\/pinned/],
    [{ agentsFail: true }, "agents", /did not show the strip loaded/],
    [{ stillOffers: ["invoke_subagent"] }, "agents", /still offers invoke_subagent/],
    [{ stillOffers: ["browser_subagent"] }, "agents", /still offers browser_subagent/]
  ];
  await Promise.all(cases.map(async ([script, capability, reason]) => {
    const { runtime, launches } = await launchedRuntime(t, { ...script, turns: [[say("done")]] });
    assert.equal(await runtime.agent("go", { engine: "agy", strip: [capability] }), "done");
    assert.deepEqual(keptOptions(runtime.lastAgentRecord()), [["strip", [capability]]]);
    assert.match(runtime.lastAgentRecord()?.unhonouredOptions?.[0]?.reason ?? "", reason);
    assert.equal((await launches()).filter(({ gateway }) => !gateway).length, 1, "no worker started under the strip");
  }));
});

test("a later worker in a directory where agy has gained a skill it cannot hide runs without the strip, one-shot or held", async (t) => {
  const unhideableFrom = await skillsDirectory(t);
  const { runtime, launches } = await launchedRuntime(t, { unhideableFrom, turns: [[say("one")], [say("unstripped")], [say("held")], [say("held again")]] });
  const workers = async (): Promise<number> => (await launches()).filter(({ gateway }) => !gateway).length;
  assert.equal(await runtime.agent("go", { engine: "agy", strip: ["skills"] }), "one");
  await mkdir(path.join(unhideableFrom, "pinned"));
  const ranWithout = (): void => {
    assert.deepEqual(keptOptions(runtime.lastAgentRecord()), [["strip", ["skills"]]]);
    assert.match(runtime.lastAgentRecord()?.unhonouredOptions?.[0]?.reason ?? "", /still lists .*pinned/);
  };
  assert.equal(await runtime.agent("again", { engine: "agy", strip: ["skills"] }), "unstripped");
  ranWithout();
  const session = runtime.createWorkerSession({ engine: "agy", strip: ["skills"] });
  t.after(() => session.close());
  assert.equal(await session.send("held"), "held");
  ranWithout();
  assert.equal(await session.send("more"), "held again");
  ranWithout();
  assert.equal(await workers(), 3, "each call had the one worker");
});

test("an agy worker that does not load its prepared strip is stopped before its prompt, and one without the strip answers", async (t) => {
  const { runtime, launches } = await launchedRuntime(t, { agentsFail: "signed-in", turns: [[say("unstripped")]] });
  assert.equal(await runtime.agent("go", { engine: "agy", strip: ["agents"] }), "unstripped");
  assert.equal(runtime.lastAgentRecord()?.attempts.length, 1);
  assert.deepEqual(keptOptions(runtime.lastAgentRecord()), [["strip", ["agents"]]]);
  assert.deepEqual((await launches()).filter(({ gateway }) => !gateway).map(({ args }) => args.includes("--agent")), [true, false]);
});

test("an agy dispatch carrying a strip nobody prepared refuses", async (t) => {
  const { adapter, dir } = await scriptedAdapter(t, { turns: [[say("unstripped")]] });
  const invocation = adapter.createInvocation("go", { cwd: dir, strip: ["skills"] });
  await assert.rejects(invocation.runAttempt({ attempt: 1 }), CapabilityStripUnsupportedError);
});

test("a stripped call steps past an agy that is not signed in", async (t) => {
  const { adapter } = await scriptedAdapter(t, { signedOut: true });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 1, engines: new EngineRegistry([adapter, codexAnswering("from codex")]) });
  t.after(() => runtime.close());
  assert.equal(await runtime.agent("go", { engine: "agy", strip: ["agents"], fallback: [{ engine: "codex", model: "m" }] }), "from codex");
});

/**
 * `agy acp` held in this process, for timing under mocked timers and for
 * observing stops: every worker gets a fresh process that answers
 * `initialize` (held back with `holdOpen` until `releaseOpen()`),
 * `session/new` and a model setting at once, and leaves each prompt to the
 * test. Each stop reports `stopAccount` as its attempt account.
 */
function inProcessAgent(t: TestContext, options: {
  holdOpen?: boolean;
  ignoreCancel?: boolean;
  cancelError?: { code: number; message: string };
  holdPipes?: boolean;
  stopAccount?: { owner: string; reason: string };
} = {}): {
  commands: CommandContainment;
  children: ChildProcess[];
  update: (body: Record<string, unknown>) => void;
  prompts: { text: string; answer: (stopReason: string, usage?: { totalTokens: number }) => void; reject: (error: { code: number; message: string }) => void }[];
  cancels: () => number;
  stops: () => number;
  started: () => number;
  releaseOpen: () => void;
} {
  const commands = new CommandContainment(new NoWorkerScopes());
  const children: ChildProcess[] = [];
  const prompts: { text: string; answer: (stopReason: string, usage?: { totalTokens: number }) => void; reject: (error: { code: number; message: string }) => void }[] = [];
  let cancels = 0;
  let stops = 0;
  let started = 0;
  let send: (value: object) => void = () => undefined;
  const heldOpen: (() => void)[] = [];
  let released = options.holdOpen !== true;
  t.mock.method(commands, "contain", async () => {
    started += 1;
    const child = new ChildProcess();
    children.push(child);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    Object.assign(child, { stdin, stdout, stderr: new PassThrough() });
    const write = (value: object): void => { stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`); };
    send = write;
    let buffer = "";
    stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const { id, method, params } = JSON.parse(line) as { id?: number; method: string; params: { prompt?: { text: string }[] } };
        if (method === "initialize") {
          const answer = (): void => write({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
          if (released) answer(); else heldOpen.push(answer);
        }
        if (method === "session/new") {
          write({ id, result: { sessionId: "held", configOptions: [{ id: "model", category: "model", type: "select", currentValue: "m", options: [{ value: "m" }] }] } });
        }
        if (method === "session/prompt") {
          prompts.push({
            text: params.prompt?.[0]?.text ?? "",
            answer: (stopReason, usage) => write({ id, result: { stopReason, usage } }),
            reject: (error) => write({ id, error })
          });
        }
        if (method === "session/cancel") {
          cancels += 1;
          if (options.cancelError !== undefined) prompts.at(-1)?.reject(options.cancelError);
          else if (!options.ignoreCancel) prompts.at(-1)?.answer("cancelled");
        }
      }
    });
    let stopped: Promise<CommandStop> | undefined;
    return {
      child, reach: { kind: "scope", unit: "fixture.scope" },
      stop: () => stopped ??= (async () => {
        stops += 1;
        await Promise.resolve();
        if (options.holdPipes) {
          return { outcome: { kind: "unconfirmed", reason: "fixture pipes still open" }, attemptAccount: null };
        }
        child.emit("exit", null, "SIGTERM");
        child.emit("close", null, "SIGTERM");
        return { outcome: { kind: "stopped" }, attemptAccount: options.stopAccount ?? null };
      })()
    };
  });
  return {
    commands,
    children,
    update: (body) => send({ method: "session/update", params: { sessionId: "held", update: body } }),
    prompts,
    cancels: () => cancels,
    stops: () => stops,
    started: () => started,
    releaseOpen: () => {
      released = true;
      for (const answer of heldOpen.splice(0)) answer();
    }
  };
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Flushes until the condition holds, for up to five seconds of real time:
 * a held session reads agy's record from disk between turns, so the wait
 * is bounded by the clock the tests do not mock, not by a count of ticks.
 */
async function until(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!condition() && performance.now() < deadline) await flush();
  assert.ok(condition(), "the condition was never met");
}

test("ACP releases the child and its pipes when they outlive the drain deadline", async (t) => {
  const agent = inProcessAgent(t, { holdPipes: true });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const client = await AcpClient.start({
    name: "fixture agy",
    file: "agy", args: ["acp"], cwd: process.cwd(), env: process.env, commands: agent.commands,
    clientInfo: { name: "ensemble-test", version: "0" },
    permissionPolicy: () => null
  });
  const child = agent.children[0]!;
  const unref = t.mock.method(child, "unref");
  const session = await client.newSession({ cwd: process.cwd(), onUpdate: () => undefined });
  const rejected = assert.rejects(session.prompt("wait"), /was stopped by the harness/);
  assert.equal((await client.close()).outcome.kind, "unconfirmed");
  t.mock.timers.tick(999);
  assert.equal(child.stdout?.destroyed, false);
  t.mock.timers.tick(1);
  await client.exited;
  await rejected;
  assert.equal(child.stdin?.destroyed, true);
  assert.equal(child.stdout?.destroyed, true);
  assert.equal(child.stderr?.destroyed, true);
  assert.equal(unref.mock.callCount(), 1);
});

test("an agy attempt waits for every background command and uses the automatic follow-up as its answer", async (t) => {
  const agent = inProcessAgent(t);
  const adapter = new AgyEngineAdapter({ commands: agent.commands });
  t.after(() => adapter.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const invocation = adapter.createInvocation("run commands", { cwd: process.cwd() });
  const pending = invocation.runAttempt({ attempt: 1 });
  await until(() => agent.prompts.length === 1);
  const start = (id: string): void => agent.update({ sessionUpdate: "tool_call", name: "run_command", toolCallId: id, status: "in_progress" });
  const finish = (id: string, status = "completed"): void => agent.update({ sessionUpdate: "tool_call_update", toolCallId: id, status });
  const text = (value: string): void => agent.update(say(value).update);
  const usage = (): void => agent.update({ sessionUpdate: "usage_update", used: 500, size: 1000 });

  start("short");
  start("long");
  text("Command still running. ");
  agent.prompts[0]?.answer("end_turn", { totalTokens: 42 });
  // Frames after the reply can arrive in the same read.
  finish("short");
  text("Short command done. ");
  usage();
  await flush();
  assert.equal(agent.stops(), 0);
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(agent.stops(), 0, "the second command is still running");

  finish("long", "failed");
  usage();
  await flush();
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(agent.stops(), 0, "a usage update alone is not a follow-up answer");

  text("Checking results. ");
  usage();
  await flush();
  start("check");
  await flush();
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(agent.stops(), 0, "a new tool call supersedes the answer in progress");

  finish("check");
  text("Final ");
  text("answer.");
  usage();
  await flush();
  t.mock.timers.tick(1_000);
  const result = await pending;
  assert.equal(result.text, "Final answer.");
  assert.equal(result.deltaText, "Command still running. \nShort command done. \nChecking results. \nFinal answer.");
  assert.equal(result.tokenUsageEvents[0]?.last.totalTokens, 42);
  const transcript = transcriptText(result.transcripts?.[0]);
  assert.ok(transcript.indexOf('"type":"reply"') < transcript.indexOf("Short command done."));
  assert.match(transcript, /"status":"failed"/);
  assert.equal(agent.prompts.length, 1, "agy follows up without a new prompt");
  assert.equal(agent.stops(), 1);
});

test("a silent background command cancels the agy attempt even without a turn deadline", async (t) => {
  const agent = inProcessAgent(t, { ignoreCancel: true });
  const adapter = new AgyEngineAdapter({ commands: agent.commands });
  t.after(() => adapter.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const invocation = adapter.createInvocation("start command", { cwd: process.cwd() });
  const pending = invocation.runAttempt({ attempt: 1 });
  void pending.catch(() => undefined);
  await until(() => agent.prompts.length === 1);
  agent.update({ sessionUpdate: "tool_call", toolCallId: "quiet", name: "run_command", status: "in_progress" });
  agent.update(say("Started.").update);
  agent.prompts[0]?.answer("end_turn", { totalTokens: 42 });
  await flush();

  t.mock.timers.tick(15 * 60_000 - 1);
  assert.equal(agent.cancels(), 0);
  t.mock.timers.tick(1);
  assert.equal(agent.cancels(), 1);
  assert.equal(agent.stops(), 0);
  t.mock.timers.tick(10_000);
  const result = await pending;
  assert.equal(result.attemptFailure?.kind, "agy-background-silence");
  assert.match(result.attemptFailure?.message ?? "", /quiet/);
  assert.equal(result.deltaText, "Started.");
  assert.equal(result.tokenUsageEvents[0]?.last.totalTokens, 42);
  assert.equal(result.transcripts?.[0]?.partial, true);
  assert.equal(agent.stops(), 1);
});

test("agy's notice in the automatic follow-up ends the attempt, though no usage follows it", async (t) => {
  const agent = inProcessAgent(t);
  const adapter = new AgyEngineAdapter({ commands: agent.commands });
  t.after(() => adapter.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const pending = adapter.createInvocation("run commands", { cwd: process.cwd() }).runAttempt({ attempt: 1 });
  await until(() => agent.prompts.length === 1);
  agent.update({ sessionUpdate: "tool_call", name: "run_command", toolCallId: "long", status: "in_progress" });
  agent.prompts[0]?.answer("end_turn", { totalTokens: 42 });
  await flush();
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "long", status: "completed" });
  agent.update(notice(QUOTA_NOTICES[1]!).update);
  await flush();
  t.mock.timers.tick(1_000);
  const result = await pending;
  assert.equal(result.attemptFailure?.kind, "agy-quota-reached");
  assert.equal(result.transcripts?.[0]?.partial, true);
});

test("news of a running command does not put off the check of agy's notice in a follow-up", async (t) => {
  const agent = inProcessAgent(t, { ignoreCancel: true });
  const adapter = new AgyEngineAdapter({ commands: agent.commands });
  t.after(() => adapter.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const pending = adapter.createInvocation("run commands", { cwd: process.cwd() }).runAttempt({ attempt: 1 });
  await until(() => agent.prompts.length === 1);
  for (const toolCallId of ["short", "long"]) agent.update({ sessionUpdate: "tool_call", name: "run_command", toolCallId, status: "in_progress" });
  agent.prompts[0]?.answer("end_turn");
  await flush();
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "short", status: "completed" });
  agent.update(notice(QUOTA_NOTICES[1]!).update);
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "long", status: "in_progress" });
  await flush();
  t.mock.timers.tick(250);
  await until(() => agent.cancels() === 1);
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "long", status: "failed" });
  assert.equal((await pending).attemptFailure?.kind, "agy-quota-reached");
});

for (const after of ["the message", "a follow-up"]) {
  for (const text of [QUOTA_NOTICES[1]!, "Our servers are experiencing high traffic right now, please try again in a minute.", "bad"]) {
    test(`agy's notice ${JSON.stringify(text.slice(0, 12))} in place of ${after} fails a held turn at once while a command still runs, and the command is cancelled`, async (t) => {
      const agent = inProcessAgent(t, { ignoreCancel: true });
      const adapter = new AgyEngineAdapter({ commands: agent.commands });
      t.after(() => adapter.close());
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
      const session = adapter.createSession({ cwd: process.cwd(), timeoutMs: 8_000 }, { onLost: () => assert.fail("the held session was lost") });
      const pending = session.beginTurn("run commands", {}).runAttempt({ attempt: 1 });
      await until(() => agent.prompts.length === 1);
      for (const toolCallId of ["short", "long"]) agent.update({ sessionUpdate: "tool_call", name: "run_command", toolCallId, status: "in_progress" });
      if (after === "the message") {
        agent.update(notice(text).update);
        agent.prompts[0]?.answer("end_turn", { totalTokens: 42 });
      } else {
        agent.prompts[0]?.answer("end_turn", { totalTokens: 42 });
        await flush();
        agent.update({ sessionUpdate: "tool_call_update", toolCallId: "short", status: "completed" });
        agent.update(notice(text).update);
        await flush();
        t.mock.timers.tick(250);
      }
      await until(() => agent.cancels() === 1);
      for (const toolCallId of ["short", "long"]) agent.update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
      const result = await pending;
      const kind = text === "bad" ? "agy-turn-error" : text === QUOTA_NOTICES[1] ? "agy-quota-reached" : "agy-overloaded";
      assert.equal(result.attemptFailure?.kind, kind);
      assert.ok(result.attemptFailure?.message.includes(text));
      assert.equal(result.tokenUsageEvents[0]?.last.totalTokens, 42);
      assert.equal(result.transcripts?.[0]?.partial, true);

      const next = session.beginTurn("next", {}).runAttempt({ attempt: 1 });
      await until(() => agent.prompts.length === 2);
      agent.update(say("Still here.").update);
      agent.prompts[1]?.answer("end_turn");
      assert.equal((await next).text, "Still here.");
      assert.equal(agent.started(), 1);
    });
  }
}

test("a notice keeps standing when a command ends before agy's reply", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[
    tool("t1"), notice(QUOTA_NOTICES[1]!), { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } }, UNMETERED
  ]] }, 1);
  assert.equal(await runtime.agent("go", { engine: "agy" }), null);
  assert.equal(runtime.lastAgentRecord()?.attempts?.[0]?.failure?.kind, "agy-quota-reached");
});

test("a worker's own warning line does not end the wait for its running command", async (t) => {
  const command = { sessionUpdate: "tool_call", name: "run_command", toolCallId: "long", status: "in_progress" };
  const { runtime } = await scriptedRuntime(t, {
    record: { bound: 192_000, modelMessage: "\n⚠ Still running.\n" },
    turns: [[
      { update: command }, notice("Still running."), UNMETERED
    ]],
    afterReply: [
      { update: { sessionUpdate: "tool_call_update", toolCallId: "long", status: "completed" } },
      say("All done."), { update: { sessionUpdate: "usage_update", used: 109, size: 1000 } }
    ]
  }, 1);
  assert.equal(await runtime.agent("go", { engine: "agy" }), "All done.");
});

test("a quota agy reaches while a command runs steps a text and a schema call to the next chain entry", async (t) => {
  const command = { update: { sessionUpdate: "tool_call", name: "run_command", toolCallId: "long", status: "in_progress" } };
  const { adapter } = await scriptedAdapter(t, {
    turns: [1, 2].map(() => [command, notice(QUOTA_NOTICES[1]!), UNMETERED]),
    onCancel: [{ update: { sessionUpdate: "tool_call_update", toolCallId: "long", status: "failed" } }], counter: await turnCounter(t)
  });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 1, engines: new EngineRegistry([adapter, codexAnswering('"from codex"')]) });
  t.after(() => runtime.close());
  const fallback = [{ engine: "codex" as const, model: "m" }];
  for (const [options, answer] of [[{}, '"from codex"'], [{ schema: { type: "string" } }, "from codex"]] as const) {
    assert.equal(await runtime.agent("go", { engine: "agy", fallback, ...options }), answer);
    const attempts = runtime.lastAgentRecord()?.attempts;
    assert.equal(attempts?.[0]?.failure?.kind, "agy-quota-reached");
    assert.deepEqual(attempts?.map(({ status }) => status), ["failed", "complete"]);
  }
});

test("command completion resets the silence bound before a missing automatic follow-up", async (t) => {
  const agent = inProcessAgent(t, { ignoreCancel: true });
  const adapter = new AgyEngineAdapter({ commands: agent.commands });
  t.after(() => adapter.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const session = adapter.createSession({ cwd: process.cwd() }, { onLost: () => undefined });
  const pending = session.beginTurn("start command", {}).runAttempt({ attempt: 1 });
  void pending.catch(() => undefined);
  await until(() => agent.prompts.length === 1);
  agent.update({ sessionUpdate: "tool_call", toolCallId: "quiet", name: "run_command", status: "in_progress" });
  agent.prompts[0]?.answer("end_turn");
  await flush();

  t.mock.timers.tick(10 * 60_000);
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "quiet", status: "completed" });
  await flush();
  t.mock.timers.tick(15 * 60_000 - 1);
  assert.equal(agent.cancels(), 0);
  t.mock.timers.tick(1);
  assert.equal(agent.cancels(), 1);
  t.mock.timers.tick(10_000);
  const result = await pending;
  assert.equal(result.attemptFailure?.kind, "agy-background-silence");
  assert.match(result.attemptFailure?.message ?? "", /automatic follow-up/);
  assert.equal((await session.beginTurn("next", {}).runAttempt({ attempt: 1 })).attemptFailure?.kind, "session-lost");
});

test("a held agy turn's deadline still applies after the prompt reply", async (t) => {
  const agent = inProcessAgent(t, { ignoreCancel: true });
  const adapter = new AgyEngineAdapter({ commands: agent.commands });
  t.after(() => adapter.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const session = adapter.createSession({ cwd: process.cwd(), timeoutMs: 500 }, { onLost: () => undefined });
  const pending = session.beginTurn("wait", {}).runAttempt({ attempt: 1 }).catch((error: unknown) => error);
  await until(() => agent.prompts.length === 1);
  agent.update({ sessionUpdate: "tool_call", toolCallId: "pending", name: "run_command", status: "in_progress" });
  agent.prompts[0]?.answer("end_turn", { totalTokens: 42 });
  await flush();
  t.mock.timers.tick(500);
  await flush();
  assert.equal(agent.cancels(), 1);
  t.mock.timers.tick(10_000);
  const failure = await pending;
  assert.ok(failure instanceof TurnTimeoutError);
  assert.equal(failedTurnResultOf(failure)?.tokenUsageEvents[0]?.last.totalTokens, 42);
  assert.equal((await session.beginTurn("next", {}).runAttempt({ attempt: 1 })).attemptFailure?.kind, "session-lost");
});

for (const bound of [
  { name: "deadline", timeoutMs: 500, expiry: 500, error: TurnTimeoutError },
  { name: "whitespace bound", timeoutMs: 3_600_000, expiry: 120_000, error: WhitespaceStreamError }
]) {
  test(`a held agy session survives its ${bound.name} when cancel ends the background commands`, async (t) => {
    const agent = inProcessAgent(t, { ignoreCancel: true });
    const adapter = new AgyEngineAdapter({ commands: agent.commands });
    t.after(() => adapter.close());
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
    const session = adapter.createSession({ cwd: process.cwd(), timeoutMs: bound.timeoutMs }, {
      onLost: () => assert.fail("the held session was lost")
    });
    let settled = false;
    const pending = session.beginTurn("wait", {}).runAttempt({ attempt: 1 })
      .catch((error: unknown) => error).finally(() => { settled = true; });
    await until(() => agent.prompts.length === 1);
    for (const toolCallId of ["first", "last"]) {
      agent.update({ sessionUpdate: "tool_call", toolCallId, name: "run_command", status: "in_progress" });
    }
    agent.prompts[0]?.answer("end_turn", { totalTokens: 42 });
    if (bound.error === WhitespaceStreamError) agent.update(say("  ").update);
    await flush();

    t.mock.timers.tick(bound.expiry);
    await flush();
    assert.equal(agent.cancels(), 1);
    for (const toolCallId of ["unrelated", "first"]) {
      agent.update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
      await flush();
      assert.equal(settled, false, "another command was still running");
    }
    agent.update({ sessionUpdate: "tool_call_update", toolCallId: "last", status: "failed" });
    await flush();
    assert.equal(settled, true, "cancellation finished without waiting for the stop grace");
    const failure = await pending;
    assert.ok(failure instanceof bound.error);
    assert.equal(failedTurnResultOf(failure)?.tokenUsageEvents[0]?.last.totalTokens, 42);
    assert.equal(agent.stops(), 0);

    const next = session.beginTurn("next", {}).runAttempt({ attempt: 1 });
    await until(() => agent.prompts.length === 2);
    agent.update(say("Still here.").update);
    agent.prompts[1]?.answer("end_turn");
    assert.equal((await next).deltaText, "Still here.");
    assert.equal(agent.started(), 1);
  });
}

test("an agy worker that exits during its automatic follow-up keeps partial text and prompt usage", async (t) => {
  const agent = inProcessAgent(t);
  const adapter = new AgyEngineAdapter({ commands: agent.commands });
  t.after(() => adapter.close());
  const invocation = adapter.createInvocation("wait", { cwd: process.cwd() });
  const pending = invocation.runAttempt({ attempt: 1 });
  await until(() => agent.prompts.length === 1);
  agent.update({ sessionUpdate: "tool_call", toolCallId: "pending", name: "run_command", status: "in_progress" });
  agent.update(say("Started.").update);
  agent.prompts[0]?.answer("end_turn", { totalTokens: 42 });
  agent.children[0]?.emit("exit", 3, null);
  agent.children[0]?.emit("close", 3, null);
  const result = await pending;
  assert.equal(result.attemptFailure?.kind, "agy-worker-lost");
  assert.deepEqual(result.workerExit, { exitCode: 3, signal: null });
  assert.equal(result.deltaText, "Started.");
  assert.equal(result.tokenUsageEvents[0]?.last.totalTokens, 42);
  assert.equal(result.transcripts?.[0]?.partial, true);
});

test("an agy worker that ignores cancel is stopped after ten seconds and its attempt accounts for one stop", async (t) => {
  const stopAccount = { owner: "agy acp", reason: "the process group's end could not be established" };
  const agent = inProcessAgent(t, { ignoreCancel: true, stopAccount });
  const adapter = new AgyEngineAdapter({ commands: agent.commands });
  t.after(() => adapter.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const invocation = adapter.createInvocation("wait", { cwd: process.cwd(), timeoutMs: 500 });
  const pending = invocation.runAttempt({ attempt: 1 }).catch((error: unknown) => error);
  await until(() => agent.prompts.length === 1);
  t.mock.timers.tick(500);
  await flush();
  assert.equal(agent.cancels(), 1);
  t.mock.timers.tick(9_999);
  await flush();
  assert.equal(agent.stops(), 0);
  t.mock.timers.tick(1);
  const failure = await pending;
  assert.ok(failure instanceof TurnTimeoutError);
  assert.deepEqual(failedTurnResultOf(failure)?.diagnostics?.unestablishedStops, [stopAccount]);
  await invocation.close?.();
  assert.equal(agent.stops(), 1);
});

for (const bound of [
  { name: "deadline", timeoutMs: 500, expiry: 500, error: TurnTimeoutError, text: "partial" },
  { name: "whitespace bound", timeoutMs: 3_600_000, expiry: 120_000, error: WhitespaceStreamError, text: "  " }
]) {
  test(`a held agy turn stopped at its ${bound.name} keeps that failure and the stop account, then the session is lost`, async (t) => {
    const stopAccount = { owner: "agy acp", reason: "the process group's end could not be established" };
    const agent = inProcessAgent(t, { ignoreCancel: true, stopAccount });
    const adapter = new AgyEngineAdapter({ commands: agent.commands });
    t.after(() => adapter.close());
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
    const losses: unknown[] = [];
    const session = adapter.createSession({ cwd: process.cwd(), timeoutMs: bound.timeoutMs }, { onLost: (loss) => losses.push(loss) });
    const pending = session.beginTurn("wait", {}).runAttempt({ attempt: 1 }).catch((error: unknown) => error);
    await until(() => agent.prompts.length === 1);
    agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: bound.text } });
    await flush();
    t.mock.timers.tick(bound.expiry);
    await flush();
    assert.equal(agent.cancels(), 1);
    assert.equal(agent.stops(), 0);
    t.mock.timers.tick(10_000);
    const failure = await pending;
    assert.ok(failure instanceof bound.error);
    assert.equal(failedTurnResultOf(failure)?.deltaText, bound.text);
    assert.deepEqual(failedTurnResultOf(failure)?.diagnostics?.unestablishedStops, [stopAccount]);
    assert.equal(losses.length, 1);
    const later = await session.beginTurn("next", {}).runAttempt({ attempt: 1 });
    assert.equal(later.attemptFailure?.kind, "session-lost");
    assert.equal(later.diagnostics, undefined);
    assert.equal(agent.prompts.length, 1);
    assert.equal(agent.stops(), 1);
  });
}

test("an agy RPC error after deadline cancellation preserves the deadline and keeps the RPC diagnostic", async (t) => {
  const cancelError = { code: -32603, message: "interrupting the prompt" };
  const agent = inProcessAgent(t, { cancelError });
  const adapter = new AgyEngineAdapter({ commands: agent.commands });
  t.after(() => adapter.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const invocation = adapter.createInvocation("wait", { cwd: process.cwd(), timeoutMs: 500 });
  const pending = invocation.runAttempt({ attempt: 1 }).catch((error: unknown) => error);
  await until(() => agent.prompts.length === 1);
  t.mock.timers.tick(500);
  const failure = await pending;
  assert.ok(failure instanceof TurnTimeoutError);
  assert.deepEqual(failedTurnResultOf(failure)?.diagnostics?.agy, {
    session_id: "held", stop_reason: null, error: { code: cancelError.code, message: "agy acp: session/prompt failed (-32603): interrupting the prompt" }
  });
});

test("agy's whitespace bound is reset by text, tool activity and thought, and a stop spends one attempt and is retried", async (t) => {
  const agent = inProcessAgent(t);
  const runtime = new EnsembleRuntime({
    defaultMaxAttempts: 2,
    engines: new EngineRegistry([new AgyEngineAdapter({ commands: agent.commands })])
  });
  t.after(() => runtime.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  t.after(() => t.mock.timers.reset());
  const chunk = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const pending = runtime.agent("answer", { engine: "agy", timeoutMs: 3_600_000 });
  await until(() => agent.prompts.length === 1);
  for (const activity of [
    chunk("partial answer"),
    { sessionUpdate: "tool_call", toolCallId: "t", status: "pending" },
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } }
  ]) {
    agent.update(chunk(" "));
    await flush();
    t.mock.timers.tick(110_000);
    agent.update(activity);
    await flush();
  }
  agent.update(chunk("\t\n"));
  await flush();
  t.mock.timers.tick(119_999);
  await flush();
  assert.equal(agent.cancels(), 0, "the bound has not passed");
  t.mock.timers.tick(1);
  await until(() => agent.prompts.length === 2);
  assert.equal(agent.cancels(), 1, "the bound cancels the turn");
  assert.equal(agent.prompts[1]?.text, openingPrompt({
    task: "answer", previousFailure: { kind: "WhitespaceStreamError", message: "worker streamed only whitespace for two minutes" }
  }));
  agent.update(chunk("the answer"));
  await flush();
  agent.prompts[1]?.answer("end_turn");
  assert.equal(await pending, "the answer");
  const record = runtime.lastAgentRecord();
  assert.equal(record?.attempts.length, 2);
  assert.equal(record?.attempts[0]?.failure?.kind, "WhitespaceStreamError");
  assert.deepEqual(record?.attempts[0]?.classification, { class: "output", rule: "output" });
});

test("agy's usage summarises with the cached share beside the input and thought tokens inside the output", () => {
  // agy 1.5.14's counts for a second turn on gemini-4-hydrogen at low, 2026-11-22.
  const last = { inputTokens: 2217, cachedInputTokens: 7331, cacheCreationInputTokens: 0, outputTokens: 74, reasoningOutputTokens: 59, totalTokens: 9622 };
  assert.deepEqual(summariseUsage("agy", [{ threadId: "s", turnId: "s:agy-1", last, total: last, raw: {} }]), {
    freshInputTokens: 2217, cachedInputTokens: 7331, cacheReadTokens: 7331, cacheCreationTokens: 0,
    outputTokens: 15, reasoningOutputTokens: 59, unclassifiedTokens: 0, totalTokens: 9622
  });
});

test("an agy count that is no count of tokens is left out and marks the usage partial", async (t) => {
  const { adapter, dir } = await scriptedAdapter(t, { turns: [[say("done"), { result: {
    stopReason: "end_turn", usage: { inputTokens: -100, outputTokens: 7, totalTokens: -93 }
  } }]] });
  const invocation = adapter.createInvocation("go", { cwd: dir });
  const [event] = (await invocation.runAttempt({ attempt: 1 })).tokenUsageEvents;
  await invocation.close?.();
  assert.deepEqual(event?.last, { inputTokens: 0, cachedInputTokens: 0, outputTokens: 7, totalTokens: 7, unreadable: 1 });
});

test("an agy count that is not a number, or is left out with no total to cover it, marks the usage", async (t) => {
  for (const [usage, total, unreadable] of [
    [{ inputTokens: "10", outputTokens: 2 }, 2, 1], [{ outputTokens: 2 }, 2, 1], [{ inputTokens: "10", outputTokens: 2, totalTokens: 12 }, 12, 1],
    ["malformed", 0, 1], [{ totalTokens: 12 }, 12, undefined],
    [{ inputTokens: 10, outputTokens: 2, cachedReadTokens: null, thoughtTokens: null }, 12, undefined]
  ] as const) {
    const { adapter, dir } = await scriptedAdapter(t, { turns: [[say("done"), { result: { stopReason: "end_turn", usage } }]] });
    const invocation = adapter.createInvocation("go", { cwd: dir });
    const [event] = (await invocation.runAttempt({ attempt: 1 })).tokenUsageEvents;
    await invocation.close?.();
    assert.deepEqual([event?.last.totalTokens, event?.last.unreadable], [total, unreadable], JSON.stringify(usage));
  }
});

test("a held agy worker reads stale after five minutes idle", async (t) => {
  const { runtime } = await scriptedRuntime(t, {});
  const session = runtime.createWorkerSession({ engine: "agy" });
  t.after(() => session.close());
  assert.equal(session.staleAfterMs, 300_000);
});

test("a fallback chain may name an agy entry", () => {
  assert.doesNotThrow(() => assertValidFallbackOption([{ engine: "agy", model: "gemini-4-hydrogen" }]));
});

test("a dispatch remap routes a call to agy and records the move", async (t) => {
  const { adapter, dir } = await scriptedAdapter(t, { turns: [[say("from agy")]] });
  const remap = new DispatchRemap(["codex=agy:tiered-model"]);
  const runtime = new EnsembleRuntime({ dispatchRemap: remap, defaultMaxAttempts: 1, cwd: dir, engines: new EngineRegistry([adapter]) });
  t.after(() => runtime.close());
  assert.equal(await runtime.agent("go", { engine: "codex", model: "gpt-6.2-sol" }), "from agy");
  const record = runtime.lastAgentRecord();
  assert.equal(record?.resolvedModel, "tiered-model");
  assert.deepEqual(record?.attempts[0]?.remap, { key: "codex", requested: { engine: "codex", model: "gpt-6.2-sol" } });
});

test("a one-shot agy turn cut short by its invocation closing keeps its text, usage and transcript on the shutdown", async (t) => {
  const { adapter, dir } = await scriptedAdapter(t, { turns: [[say("partial-evidence"), { untilCancelled: true }]] });
  const invocation = adapter.createInvocation("long task", { cwd: dir });
  let seen!: () => void;
  const output = new Promise<void>((resolve) => (seen = resolve));
  const pending = invocation.runAttempt({ attempt: 1, onOutput: () => seen() }).catch((error: unknown) => error);
  await output;
  await invocation.close?.();
  const failure = await pending;
  assert.ok(failure instanceof EngineShutdownError);
  const result = failedTurnResultOf(failure) as EngineAttemptResult;
  assert.equal(result.text, "partial-evidence");
  assert.match(transcriptText(result.transcripts![0]), /partial-evidence/);
  assert.equal(result.transcripts![0]!.partial, true);
});

test("a held agy turn cut short by its session closing keeps the stop account and transcript", async (t) => {
  const { adapter, dir } = await scriptedAdapter(t, { turns: [[say("partial-evidence"), { untilCancelled: true }]] });
  const session = adapter.createSession({ cwd: dir }, { onLost: () => assert.fail("closing a session is not a loss") });
  let seen!: () => void;
  const output = new Promise<void>((resolve) => (seen = resolve));
  const pending = session.beginTurn("long task", {}).runAttempt({ attempt: 1, onOutput: () => seen() }).catch((error: unknown) => error);
  await output;
  await session.close();
  const failure = await pending;
  assert.ok(failure instanceof EngineShutdownError);
  const evidence = failedTurnResultOf(failure);
  assert.match(transcriptText(evidence?.transcripts?.[0]), /partial-evidence/);
  assert.equal((evidence?.diagnostics?.unestablishedStops as unknown[])?.length, 1);
  assert.match(JSON.stringify(evidence?.diagnostics?.unestablishedStops), /agy acp in process group/);
});

test("run teardown owns the stop of a held agy worker, and its attempt keeps the partial transcript", async (t) => {
  const { bin, dir } = await scriptedAgy(t);
  const commands = new CommandContainment(new NoWorkerScopes());
  const adapter = new AgyEngineAdapter({
    bin, cwd: dir, commands,
    workerEnv: { SCRIPTED_ACP_AGENT: JSON.stringify({ turns: [[say("partial-evidence"), { untilCancelled: true }]] }) }
  });
  const runtime = new EnsembleRuntime({ cwd: dir, defaultMaxAttempts: 1, engines: new EngineRegistry([adapter], [commands]) });
  t.after(() => runtime.close().catch(() => undefined));
  const session = runtime.createWorkerSession({ engine: "agy" });
  const output = new Promise<void>((resolve) => {
    const unsubscribe = runtime.progress.onChange(() => {
      if (!runtime.progress.snapshot().agents.some((entry) => entry.firstEvidenceAtMs !== null)) return;
      unsubscribe();
      resolve();
    });
  });
  const pending = session.send("long task").catch((error: unknown) => error);
  await output;
  await assert.rejects(runtime.close(), /agy acp in process group/);
  assert.ok(await pending instanceof EngineShutdownError);
  const attempt = runtime.lastAgentRecord()?.attempts[0];
  assert.equal(attempt?.rawOutput, "partial-evidence");
  assert.equal(attempt?.diagnostics?.unestablishedStops, undefined);
});

test("a worker that replaces a dead one accounts its session's usage from zero", async (t) => {
  const { bin, dir } = await scriptedAgy(t);
  const commands = new CommandContainment(new NoWorkerScopes());
  const adapter = new AgyEngineAdapter({
    bin, cwd: dir, commands,
    workerEnv: { SCRIPTED_ACP_AGENT: JSON.stringify({ counter: path.join(dir, "turns"), turns: [[say("not a number")], [{ exit: 1 }], [say("7")]] }) }
  });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 3, cwd: dir, engines: new EngineRegistry([adapter]) });
  t.after(async () => {
    await runtime.close();
    await commands.close();
  });
  assert.equal(await runtime.agent("count", { engine: "agy", schema: { type: "number" } }), 7);
  const attempts = runtime.lastAgentRecord()!.attempts;
  assert.equal(attempts.length, 3);
  const [first] = attempts[0]!.tokenUsageEvents;
  const [replaced] = attempts[2]!.tokenUsageEvents;
  assert.equal(first?.total.totalTokens, 110);
  assert.equal(replaced?.last.totalTokens, 110);
  assert.equal(replaced?.total.totalTokens, 110, "the new session's total starts at its own first turn");
  assert.match(String(replaced?.turnId), /:agy-1$/);
});

test("a one-shot agy worker is stopped when its attempt ends, and the stop's account rides that attempt", async (t) => {
  const stopAccount = { owner: "agy acp", reason: "the process group's end could not be established" };
  const agent = inProcessAgent(t, { stopAccount });
  const adapter = new AgyEngineAdapter({ commands: agent.commands });
  t.after(() => adapter.close());
  const invocation = adapter.createInvocation("answer", { cwd: process.cwd() });
  const pending = invocation.runAttempt({ attempt: 1 });
  await until(() => agent.prompts.length === 1);
  agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
  await flush();
  agent.prompts[0]?.answer("end_turn");
  const result = await pending;
  assert.equal(result.text, "done");
  assert.equal(agent.stops(), 1, "the worker is stopped before the attempt settles");
  assert.deepEqual(result.diagnostics?.unestablishedStops, [stopAccount]);
  await invocation.close?.();
  assert.equal(agent.stops(), 1);
});

test("a one-shot agy worker that finishes opening after its invocation closed is stopped", async (t) => {
  const agent = inProcessAgent(t, { holdOpen: true });
  const adapter = new AgyEngineAdapter({ commands: agent.commands });
  t.after(() => adapter.close());
  const invocation = adapter.createInvocation("answer", { cwd: process.cwd() });
  const pending = invocation.runAttempt({ attempt: 1 }).catch((error: unknown) => error);
  await until(() => agent.started() === 1);
  const closing = invocation.close?.();
  agent.releaseOpen();
  assert.ok((await pending) instanceof EngineShutdownError);
  await closing;
  assert.equal(agent.stops(), 1, "the worker the close raced is not left running");
  assert.equal(agent.prompts.length, 0, "nothing was prompted");
});

/** The task file an attempt's diagnostics name, or undefined where its task went whole. */
const agyTaskFile = (record: RuntimeAgentRecord | null | undefined, attempt = 0): { path: string; bytes: number } | undefined =>
  (record?.attempts[attempt]?.diagnostics as { agy?: { task_file?: { path: string; bytes: number } } } | undefined)?.agy?.task_file;

test("an agy task too long for what agy shows whole goes to the worker as a file the message names, and the file goes when the run ends", async (t) => {
  // agy shows a worker at most 192,000 bytes of one message, its own wrapper
  // included; 4096 of those are kept for the wrapper, which agy 1.5.29 and
  // 1.6.1 made 411 to 414 bytes.
  assert.equal(AGY_MESSAGE_BYTES, 192_000 - 4_096);
  const room = AGY_MESSAGE_BYTES - Buffer.byteLength(openingPrompt({ task: "" }), "utf8");
  const fits = "x".repeat(room);
  // Bytes, not characters: one three-byte character takes the task past the bound.
  const long = `${"x".repeat(room - 2)}\u20ac`;
  const { runtime } = await scriptedRuntime(t, { turns: [[ECHO], [ECHO]] });
  assert.equal(await runtime.agent(fits, { engine: "agy" }), openingPrompt({ task: fits }));
  assert.equal(agyTaskFile(runtime.lastAgentRecord()), undefined, "a task that fits goes whole");

  const answer = await runtime.agent(long, { engine: "agy" });
  const taskFile = agyTaskFile(runtime.lastAgentRecord());
  assert.ok(taskFile !== undefined, "the attempt's diagnostics name the task file");
  assert.equal(answer, openingPrompt({ task: taskFilePointer(taskFile.path) }));
  assert.equal(taskFile.bytes, Buffer.byteLength(long, "utf8"));
  assert.equal(await readFile(taskFile.path, "utf8"), long);
  assert.equal(runtime.lastAgentRecord()?.prompt, long, "the call's record holds the whole task");
  await runtime.close();
  assert.ok(!existsSync(taskFile.path), "the run's ending removed the file");
});

test("an agy call is refused before any worker spawns only where its schema alone passes what agy shows whole", async (t) => {
  assert.doesNotThrow(() => assertAgyPromptFits("x".repeat(1_000_000), undefined));
  const schema = { type: "string", description: "x".repeat(200_000) };
  assert.throws(() => assertAgyPromptFits("go", schema),
    (error: unknown) => error instanceof AgentPromptRejectedError &&
      /at most 192000 bytes of one message.*goes to the worker as a file.*schema is \d+ bytes/.test(error.message));
  const counter = path.join((await scriptedAgy(t)).dir, "turns");
  const { runtime } = await scriptedRuntime(t, { counter, turns: [[say("never sent")]] });
  await assert.rejects(runtime.agent("go", { engine: "agy", schema }), AgentPromptRejectedError);
  const session = runtime.createWorkerSession({ engine: "agy" });
  await assert.rejects(session.send("go", { schema }), AgentPromptRejectedError);
  await session.close();
  assert.ok(!existsSync(counter), "no agy worker was given a turn");
});

test("an agy call is admitted to the byte with room for the task file's real path, not a worst-case path", async (t) => {
  const pointer = taskFilePointer(taskFilePathOfLength());
  assert.ok(taskFilePathOfLength().length < 4_096 - 1_000, "the launcher's own temporary directory gives a path far shorter than PATH_MAX");
  const base = Buffer.byteLength(openingPrompt({
    task: pointer, schema: { type: "string", description: "" }, previousFailure: LONGEST_CARRIED_FAILURE
  }), "utf8");
  const fitting = { type: "string", description: "x".repeat(AGY_MESSAGE_BYTES - base) };
  const long = "x".repeat(200_000);
  assert.doesNotThrow(() => assertAgyPromptFits(long, fitting));
  assert.throws(() => assertAgyPromptFits(long, { ...fitting, description: `${fitting.description}x` }), AgentPromptRejectedError);
  const { runtime } = await scriptedRuntime(t, { turns: [[say("sent")]] }, 1);
  await runtime.agent(long, { engine: "agy", schema: fitting });
  const attempt = runtime.lastAgentRecord()?.attempts[0];
  assert.notEqual(attempt?.failure?.kind, "agy-message-too-long", "the admitted call's message was sent");
  assert.ok(agyTaskFile(runtime.lastAgentRecord()) !== undefined, "its task went by file");
});

test("agy's record still judges a message that points at a task file: a cut fails, and the retry points at the same file", async (t) => {
  const long = "x".repeat(200_000);
  const { dir } = await scriptedAgy(t);
  const { runtime } = await scriptedRuntime(t, {
    counter: path.join(dir, "turns"), record: { bound: [600, 192_000] }, turns: [[say("part")], [ECHO]]
  });
  const answer = await runtime.agent(long, { engine: "agy" });
  const record = runtime.lastAgentRecord();
  assert.deepEqual(record?.attempts.map((attempt) => attempt.failure?.kind ?? null), ["agy-prompt-cut", null]);
  const [first, retry] = [agyTaskFile(record, 0), agyTaskFile(record, 1)];
  assert.ok(first !== undefined && retry !== undefined);
  assert.equal(retry.path, first.path, "the retry points at the file already written");
  assert.equal(answer, openingPrompt({ task: taskFilePointer(first.path) }));
});

test("a held agy session's later turn too long to send whole points at its task's file", async (t) => {
  const long = "x".repeat(200_000);
  const { runtime } = await scriptedRuntime(t, { turns: [[say("first")], [ECHO]] }, 1);
  const session = runtime.createWorkerSession({ engine: "agy" });
  t.after(() => session.close());
  assert.equal(await session.send("short"), "first");
  const answer = await session.send(long);
  const taskFile = agyTaskFile(runtime.lastAgentRecord());
  assert.ok(taskFile !== undefined);
  assert.equal(answer, laterTurnPrompt({ task: taskFilePointer(taskFile.path) }));
  assert.equal(await readFile(taskFile.path, "utf8"), long);
});

test("an agy turn whose message agy's own record shows cut fails and retries within the bound, and its reply is never the answer", async (t) => {
  const { dir } = await scriptedAgy(t);
  const { runtime, dir: home } = await scriptedRuntime(t, {
    counter: path.join(dir, "turns"), record: { bound: 600 }, turns: [[say("I only saw part of it.")], [say("again")], [say("and again")]]
  });
  assert.equal(await runtime.agent("x".repeat(1_000), { engine: "agy" }), null);
  const record = runtime.lastAgentRecord();
  assert.equal(record?.status, "failed");
  assert.deepEqual(record?.attempts.map((attempt) => attempt.failure?.kind), ["agy-prompt-cut", "agy-prompt-cut", "agy-prompt-cut"],
    "each retry is judged on its own message");
  const attempt = record?.attempts[0];
  assert.deepEqual(attempt?.classification, { class: "unclassified", rule: "agy.prompt-cut" });
  assert.notEqual(attempt?.transcripts[0]?.partial, true, "the worker finished its turn, on part of its message");
  const agy = (attempt?.diagnostics as { agy?: { session_id: string; prompt_cut?: unknown } } | undefined)?.agy;
  const agyRecord = path.join(home, ".gemini/antigravity-cli/brain", String(agy?.session_id), ".system_generated/logs/transcript_full.jsonl");
  // The scripted agent wraps a message in 125 bytes, as agy wraps it in its own sections.
  const cutBytes = Buffer.byteLength(openingPrompt({ task: "x".repeat(1_000) }), "utf8") + 125 - 600;
  assert.match(String(attempt?.failure?.message), new RegExp(`first 600 bytes .* cut the last ${cutBytes} .*<truncated ${cutBytes} bytes>`));
  assert.ok(String(attempt?.failure?.message).includes(agyRecord));
  assert.deepEqual(agy?.prompt_cut, { kept_bytes: 600, cut_bytes: cutBytes, record: agyRecord });
});

test("a one-shot agy retry after a cut sends a fresh worker the whole task, and answers once agy keeps it whole", async (t) => {
  const { dir } = await scriptedAgy(t);
  const { runtime } = await scriptedRuntime(t, {
    counter: path.join(dir, "turns"), record: { bound: [600, 192_000] }, turns: [[say("part")], [ECHO]]
  });
  const task = "x".repeat(1_000);
  const answer = await runtime.agent(task, { engine: "agy" });
  const attempts = runtime.lastAgentRecord()!.attempts;
  assert.deepEqual(attempts.map((attempt) => attempt.failure?.kind ?? null), ["agy-prompt-cut", null]);
  assert.equal(answer, openingPrompt({ task }));
});

test("a held agy session catches a cut after its first message: a later turn, and a retry that is itself cut", async (t) => {
  const later = await scriptedRuntime(t, { record: { bound: [192_000, 1_000] }, turns: [[say("first")], [say("part")]] }, 1);
  const session = later.runtime.createWorkerSession({ engine: "agy" });
  t.after(() => session.close());
  assert.equal(await session.send("short"), "first");
  assert.equal(await session.send("x".repeat(2_000)), null);
  assert.equal(later.runtime.lastAgentRecord()?.attempts[0]?.failure?.kind, "agy-prompt-cut");

  const task = "x".repeat(2_000);
  const retried = await scriptedRuntime(t, { record: { bound: [1_000, 1_000, 192_000] }, turns: [[say("p1")], [say("p2")], [ECHO]] }, 3);
  const held = retried.runtime.createWorkerSession({ engine: "agy" });
  t.after(() => held.close());
  const answer = await held.send(task);
  const attempts = retried.runtime.lastAgentRecord()!.attempts;
  assert.deepEqual(attempts.map((attempt) => attempt.failure?.kind ?? null), ["agy-prompt-cut", "agy-prompt-cut", null]);
  assert.equal(answer, laterTurnPrompt({ task }));
});

test("a schema agy cannot be given is refused before the primary opens when agy is only a fallback entry", async (t) => {
  const { adapter } = await scriptedAdapter(t, { turns: [[say("never sent")]] });
  let opened = 0;
  const primary: EngineAdapter = {
    name: "claude",
    concurrency: 1,
    schedule: async (task) => task(),
    createInvocation: () => { opened += 1; return { runAttempt: () => assert.fail("the primary ran") }; },
    createSession: () => { opened += 1; return { beginTurn: () => ({ runAttempt: () => assert.fail("the primary ran") }), close: async () => undefined }; },
    close: async () => undefined
  };
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([primary, adapter]), cwd: process.cwd(), defaultMaxAttempts: 1 });
  t.after(() => runtime.close());
  const schema = { type: "string", description: "x".repeat(200_000) };
  await assert.rejects(runtime.agent("go", { engine: "claude", schema, fallback: [{ engine: "agy", model: "tiered-model" }] }), AgentPromptRejectedError);
  const session = runtime.createWorkerSession({ engine: "claude", fallback: [{ engine: "agy", model: "tiered-model" }] });
  await assert.rejects(session.send("go", { schema }), AgentPromptRejectedError);
  await session.close();
  assert.equal(opened, 0);
});

for (const position of ["opening", "follow-up"] as const) {
  const whole = (task: string, failure: PreviousAttemptFailure): string => {
    if (position === "opening") return openingPrompt({ task, previousFailure: failure });
    const notice = previousFailureNotice(failure);
    return `${notice === null ? "" : `${notice}\n\n`}${laterTurnPrompt({ task })}`;
  };

  test(`a held agy ${position} refused as its deadline cancels it is sent again whole`, async (t) => {
    const agent = inProcessAgent(t, { cancelError: { code: -32602, message: "prompt refused before submission" } });
    const adapter = new AgyEngineAdapter({ commands: agent.commands });
    t.after(() => adapter.close());
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
    const session = adapter.createSession({ cwd: process.cwd(), timeoutMs: 500 }, { onLost: () => assert.fail("the held session was lost") });
    if (position === "follow-up") {
      const first = session.beginTurn("first", {}).runAttempt({ attempt: 1 });
      await until(() => agent.prompts.length === 1);
      agent.prompts[0]!.answer("end_turn");
      await first;
    }
    const sent = agent.prompts.length;
    const turn = session.beginTurn("TASKMARK", {});
    const refused = turn.runAttempt({ attempt: 1 }).catch((error: unknown) => error);
    await until(() => agent.prompts.length === sent + 1);
    t.mock.timers.tick(500);
    assert.ok(await refused instanceof TurnTimeoutError);
    const previousFailure = { kind: "TurnTimeoutError", message: "agy turn timed out after 500ms", turnLimitMs: 500 };
    const retry = turn.runAttempt({ attempt: 2, previousFailure });
    await until(() => agent.prompts.length === sent + 2);
    assert.equal(agent.prompts.at(-1)!.text, whole("TASKMARK", previousFailure));
    agent.prompts.at(-1)!.answer("end_turn");
    await retry;
  });

  for (const { ending, step, timeoutMs, recorded, resent } of [
    { ending: "stopped at its deadline and absent from agy's record", step: { untilCancelled: true }, timeoutMs: 300, recorded: false, resent: true },
    { ending: "stopped at its deadline and shown by agy's record", step: { untilCancelled: true }, timeoutMs: 300, recorded: true, resent: false },
    { ending: "answered malformed and absent from agy's record", step: { result: {} }, timeoutMs: undefined, recorded: false, resent: true },
    { ending: "agy itself cancelled, absent from its record", step: { result: { stopReason: "cancelled" } }, timeoutMs: undefined, recorded: false, resent: true },
    // agy stops at a limit only once it has worked on the message, so no record is needed.
    { ending: "ended at its token limit", step: { result: { stopReason: "max_tokens" } }, timeoutMs: undefined, recorded: false, resent: false },
    { ending: "ended at its request limit", step: { result: { stopReason: "max_turn_requests" } }, timeoutMs: undefined, recorded: false, resent: false },
    // ACP leaves a refused message out of the conversation, whatever the record shows.
    { ending: "answered with a refusal", step: { result: { stopReason: "refusal" } }, timeoutMs: undefined, recorded: true, resent: true }
  ]) {
    test(`a held agy ${position} ${ending} is retried with ${resent ? "its task" : "a correction alone"}`, async (t) => {
      const { runtime } = await scriptedRuntime(t, {
        ...(recorded ? { record: { bound: 192_000 } } : {}),
        turns: [...(position === "opening" ? [] : [[say("first")]]), [step], [ECHO]]
      }, 2);
      const session = runtime.createWorkerSession({ engine: "agy", ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
      t.after(() => session.close());
      if (position === "follow-up") assert.equal(await session.send("go"), "first");
      const answer = await session.send("TASKMARK");
      const { kind, message } = runtime.lastAgentRecord()!.attempts[0]!.failure!;
      const failure = { kind, message, ...(timeoutMs !== undefined ? { turnLimitMs: timeoutMs } : {}) };
      assert.equal(answer, resent ? whole("TASKMARK", failure) : inSessionCorrection(failure));
    });
  }
}

/** A `USER_INPUT` step of agy's record holding this message. */
const inputStep = (text: string): string => `${JSON.stringify({
  step_index: 0, type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-23T11:50:50Z.\n</ADDITIONAL_METADATA>`
})}\n`;

type LastWord = { stopReason: string } | { code: number; message: string };

/**
 * Plays held turns that agy answers, then one it ends with `lastWord`, before
 * or after the turn's deadline, and gives what the retry of that turn sends.
 * `recorded` picks which of the messages sent are in agy's record by then.
 */
async function heldRetry(t: TestContext, options: {
  answered: string[]; task: string; lastWord: LastWord; afterDeadline: boolean; recorded: (sent: string[]) => string[];
}): Promise<string> {
  const { agent, adapter, record } = await recordedAgent(t, { ignoreCancel: true });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const session = adapter.createSession({ cwd: process.cwd(), timeoutMs: 500 }, { onLost: () => assert.fail("the held session was lost") });
  for (const task of options.answered) {
    const answered = session.beginTurn(task, {}).runAttempt({ attempt: 1 });
    const count = agent.prompts.length;
    await until(() => agent.prompts.length === count + 1);
    agent.prompts.at(-1)!.answer("end_turn");
    await answered;
  }
  const count = agent.prompts.length;
  const turn = session.beginTurn(options.task, {});
  const ended = turn.runAttempt({ attempt: 1 }).catch((error: unknown) => error);
  await until(() => agent.prompts.length === count + 1);
  await writeFile(record, options.recorded(agent.prompts.map(({ text }) => text)).map(inputStep).join(""));
  if (options.afterDeadline) t.mock.timers.tick(500);
  if ("stopReason" in options.lastWord) agent.prompts.at(-1)!.answer(options.lastWord.stopReason);
  else agent.prompts.at(-1)!.reject(options.lastWord);
  assert.equal(await ended instanceof TurnTimeoutError, options.afterDeadline);
  const retry = turn.runAttempt({ attempt: 2, previousFailure: PREVIOUS });
  await until(() => agent.prompts.length === count + 2);
  agent.prompts.at(-1)!.answer("end_turn");
  await retry;
  return agent.prompts.at(-1)!.text;
}

const PREVIOUS = { kind: "agy-stop-reason", message: "the attempt failed" };
const REFUSAL: LastWord = { stopReason: "refusal" };
const REJECTED: LastWord = { code: -32602, message: "prompt refused" };
const CANCELLED: LastWord = { stopReason: "cancelled" };

for (const afterDeadline of [false, true]) {
  const when = afterDeadline ? "after its deadline" : "before its deadline";
  for (const [name, lastWord] of [["refuses", REFUSAL], ["rejects", REJECTED]] as const) {
    test(`a held agy turn agy ${name} ${when} is sent again whole though its record holds it`, async (t) => {
      const opening = await heldRetry(t, { answered: [], task: "TASKMARK", lastWord, afterDeadline, recorded: (sent) => sent });
      assert.equal(opening, openingPrompt({ task: "TASKMARK", previousFailure: PREVIOUS }));
      t.mock.timers.reset();
      const later = await heldRetry(t, { answered: ["first"], task: "TASKMARK", lastWord, afterDeadline, recorded: (sent) => sent });
      assert.equal(later, `${previousFailureNotice(PREVIOUS)}\n\nTASKMARK`);
    });
  }

  test(`a held agy turn ended ${when} is not credited with an earlier turn's step that agy recorded late`, async (t) => {
    // The earlier turn's text holds this one's, or is the very same.
    for (const answered of [["Do not deploy"], ["first", "deploy"]]) {
      const endings: LastWord[] = [CANCELLED, REJECTED];
      for (const ending of endings) {
        const sent = await heldRetry(t, { answered, task: "deploy", lastWord: ending, afterDeadline, recorded: (all) => all.slice(0, -1) });
        assert.equal(sent, `${previousFailureNotice(PREVIOUS)}\n\ndeploy`, JSON.stringify({ answered, ending }));
        t.mock.timers.reset();
      }
      const held = await heldRetry(t, { answered, task: "deploy", lastWord: CANCELLED, afterDeadline, recorded: (all) => all });
      assert.equal(held, inSessionCorrection(PREVIOUS), "its own step is proof");
      t.mock.timers.reset();
    }
  });
}

test("a held agy turn after one that never arrived still opens the session, and is not credited with the earlier turn", async (t) => {
  const { runtime } = await scriptedRuntime(t, { turns: [[{ untilCancelled: true }], [ECHO]] }, 1);
  const session = runtime.createWorkerSession({ engine: "agy", timeoutMs: 300 });
  t.after(() => session.close());
  assert.equal(await session.send("lost"), null);
  assert.equal(await session.send("next"), openingPrompt({ task: "next" }));
});

test("a held agy turn whose message agy cut is retried by sending it again whole, never by a correction", async (t) => {
  const task = "x".repeat(2_000);
  const replied = await scriptedRuntime(t, { record: { bound: [1_000, 192_000] }, turns: [[say("part")], [ECHO]] }, 2);
  const session = replied.runtime.createWorkerSession({ engine: "agy" });
  t.after(() => session.close());
  const answer = await session.send(task);
  const failure = replied.runtime.lastAgentRecord()!.attempts[0]!.failure!;
  assert.equal(failure.kind, "agy-prompt-cut");
  assert.equal(answer, laterTurnPrompt({ task }));

  // A turn that ended without a reply is judged before its retry: a deadline, or a reply agy malformed.
  for (const [ending, timeoutMs, kind] of [[{ untilCancelled: true }, 300, "TurnTimeoutError"], [{ result: {} }, undefined, "agy-invalid-prompt-reply"]] as const) {
    const { runtime } = await scriptedRuntime(t, { record: { bound: [1_000, 192_000] }, turns: [[ending], [ECHO]] }, 2);
    const held = runtime.createWorkerSession({ engine: "agy", ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
    t.after(() => held.close());
    const echoed = await held.send(task);
    const first = runtime.lastAgentRecord()!.attempts[0]!.failure!;
    assert.equal(first.kind, kind);
    assert.equal(echoed, openingPrompt({ task, previousFailure: { kind: first.kind, message: first.message, ...(timeoutMs !== undefined ? { turnLimitMs: timeoutMs } : {}) } }), `${kind}: the retry sent the task again`);
  }
});

test("a call whose schema grows past agy's bound after it was made fails each attempt unsent, and resolves its failure value", async (t) => {
  const counter = path.join((await scriptedAgy(t)).dir, "turns");
  const { runtime } = await scriptedRuntime(t, { counter, turns: [[say("42")]] }, 2);
  const oneShot = { type: "integer", description: "short" };
  const pending = runtime.agent("go", { engine: "agy", schema: oneShot });
  oneShot.description = "x".repeat(200_000);
  assert.equal(await pending, null);
  const attempts = runtime.lastAgentRecord()!.attempts;
  assert.deepEqual(attempts.map((attempt) => attempt.failure?.kind), ["agy-message-too-long", "agy-message-too-long"]);
  assert.deepEqual(attempts[0]?.classification, { class: "unclassified", rule: "agy.message-too-long" });
  assert.match(String(attempts[0]?.failure?.message), /did not send this attempt's message: it is \d+ bytes, over the 187904/);

  const session = runtime.createWorkerSession({ engine: "agy" });
  t.after(() => session.close());
  const held = { type: "integer", description: "short" };
  const sent = session.send("go", { schema: held });
  held.description = "x".repeat(200_000);
  assert.equal(await sent, null);
  assert.equal(runtime.lastAgentRecord()?.attempts[0]?.failure?.kind, "agy-message-too-long");
  assert.ok(!existsSync(counter), "no message reached agy");
});

test("a schema that grows while an agy attempt runs fails the retry unsent, as a value, on a one-shot call and a held turn", async (t) => {
  const waitFor = async (file: string): Promise<void> => {
    for (let tries = 0; tries < 500 && !existsSync(file); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(existsSync(file), "the first attempt's prompt reached the agent");
  };
  for (const held of [false, true]) {
    const { dir } = await scriptedAgy(t);
    const counter = path.join(dir, "turns");
    const grown = path.join(dir, "grown");
    // The first attempt fails only once the schema has grown, so its retry always meets the grown schema.
    const { runtime } = await scriptedRuntime(t, {
      counter, turns: [[{ untilExists: grown }, { error: { code: -32099, message: "failed after the schema grew" } }], [say("42")]]
    }, 2);
    const schema = { type: "integer", description: "short" };
    let pending: Promise<unknown>;
    if (held) {
      const session = runtime.createWorkerSession({ engine: "agy" });
      t.after(() => session.close());
      pending = session.send("go", { schema });
    } else {
      pending = runtime.agent("go", { engine: "agy", schema });
    }
    await waitFor(counter);
    schema.description = "x".repeat(200_000);
    await writeFile(grown, "");
    assert.equal(await pending, null, held ? "held" : "one-shot");
    assert.deepEqual(runtime.lastAgentRecord()?.attempts.map((attempt) => attempt.failure?.kind), ["agy-prompt-error", "agy-message-too-long"]);
  }
});

test("an agy message agy keeps whole answers, a mark the prompt itself quotes included, as does a turn with no record of agy's to read", async (t) => {
  const quoted = "Explain this line from a log:\n<truncated 12 bytes>\n";
  const { runtime } = await scriptedRuntime(t, { record: { bound: 192_000 }, turns: [[say("whole")]] });
  assert.equal(await runtime.agent(quoted, { engine: "agy" }), "whole");
  const unrecorded = await scriptedRuntime(t, { turns: [[say("unrecorded")]] });
  assert.equal(await unrecorded.runtime.agent("x".repeat(1_000), { engine: "agy" }), "unrecorded");
});

test("a held agy turn is judged on its own message: a cut turn fails and the next turn, kept whole, answers", async (t) => {
  const { runtime } = await scriptedRuntime(t, { record: { bound: 1_000 }, turns: [[say("part")], [say("whole")]] }, 1);
  const session = runtime.createWorkerSession({ engine: "agy" });
  t.after(() => session.close());
  assert.equal(await session.send("x".repeat(2_000)), null);
  assert.equal(runtime.lastAgentRecord()?.attempts[0]?.failure?.kind, "agy-prompt-cut");
  assert.equal(await session.send("short"), "whole");
  assert.equal(runtime.lastAgentRecord()?.attempts[0]?.failure, null);
});

test("an agy retry repeats at most 2000 characters of a failure the worker can mend", async (t) => {
  const { dir } = await scriptedAgy(t);
  const { runtime } = await scriptedRuntime(t, {
    counter: path.join(dir, "turns"), turns: [[say('"an answer outside the schema"')], [ECHO]]
  });
  const schema = { enum: ["y".repeat(5_000)] };
  await runtime.agent("work", { engine: "agy", schema });
  const answer = runtime.lastAgentRecord()!.attempts[1]!.rawOutput;
  const failure = runtime.lastAgentRecord()!.attempts[0]!.failure!;
  assert.ok(failure.message.length > 2_000);
  assert.equal(answer, openingPrompt({ task: "work", schema, previousFailure: { kind: failure.kind, message: `${failure.message.slice(0, 2_000)}…` } }));
});

test("a held agy turn that ended without a reply leaves its cut message behind, and the next turn is not blamed for it", async (t) => {
  const { runtime } = await scriptedRuntime(t, {
    record: { bound: 1_000 }, turns: [[{ error: { code: -32099, message: "refused" } }], [say("whole")]]
  }, 1);
  const session = runtime.createWorkerSession({ engine: "agy" });
  t.after(() => session.close());
  assert.equal(await session.send("x".repeat(2_000)), null);
  assert.equal(runtime.lastAgentRecord()?.attempts[0]?.failure?.kind, "agy-prompt-error");
  assert.equal(await session.send("short"), "whole");
});

/** agy's report after a model call of what the context holds, and the step its record keeps of a compaction. */
const holds = (used: number) => ({ update: { sessionUpdate: "usage_update", used, size: 1_000_000 } });
const CHECKPOINT = { checkpoint: "The code word is HERON-42." };

test("a held agy session tells how full its context is, and is compacted bare and with a focus in one attempt each", async (t) => {
  const { runtime, dir } = await scriptedRuntime(t, {
    commands: ["compact"], record: { bound: 192_000 },
    turns: [
      [holds(60_000), tool("t1"), holds(90_000), say("read it")],
      // agy ends a bare compaction with no text, and its one report is the compaction call's own.
      [holds(91_000), CHECKPOINT],
      [holds(12_000), say("HERON-42")],
      // With a focus the model answers after it, and that call measures the context left.
      [holds(13_000), CHECKPOINT, say("Compacted. Ready for your next instruction."), holds(9_000)]
    ]
  });
  const events: { method: string }[] = [];
  runtime.onEvent((event) => events.push(event));
  const session = runtime.createWorkerSession({ engine: "agy" });
  assert.equal(await session.send("read the files"), "read it");
  assert.deepEqual([session.contextTokens, session.contextWindow], [90_000, 1_000_000], "the last call alone, not the turn's sum");

  assert.equal(await session.compact(), true);
  const bare = runtime.lastAgentRecord()!;
  assert.deepEqual(bare.attempts.map(({ status, failure }) => [status, failure]), [["complete", null]], "an empty reply is no failure here");
  assert.deepEqual([session.contextTokens, session.contextWindow], [null, 1_000_000], "the compaction's own size is not what it left");

  assert.equal(await session.send("what was the word?"), "HERON-42");
  assert.equal(session.contextTokens, 12_000);
  assert.equal(await session.compact("the code word"), true);
  assert.equal(session.contextTokens, 9_000);
  await session.close();
  assert.deepEqual(events.filter(({ method }) => method === "agy/agentFailed" || method === "agy/attemptRetried"), []);

  const brain = path.join(dir, ".gemini", "antigravity-cli", "brain");
  const [conversation] = await readdir(brain);
  const steps = (await readFile(path.join(brain, conversation!, ".system_generated", "logs", "transcript_full.jsonl"), "utf8")).trim().split("\n");
  const received = steps.map((line) => JSON.parse(line) as { type: string; content: string }).filter(({ type }) => type === "USER_INPUT")
    .map(({ content }) => /<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>/.exec(content)![1]);
  assert.deepEqual([received[1], received[3]], ["/compact", "/compact the code word"], "agy takes a command only as a message of its own");
});

function recordSummaries(runtime: EnsembleRuntime): SessionEventRecord[] {
  const summaries: SessionEventRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: async () => {}, recordAttemptEnd: async () => {}, recordAgent: async () => {},
    recordSessionEvent: async (event: SessionEventRecord) => { if (event.event === "compacted") summaries.push(event); }
  } as unknown as RunRecordWriter);
  return summaries;
}

test("an agy checkpoint written between turns belongs to the earlier work, even if the next request is declined", async (t) => {
  const declined = [notice("Rate limited."), UNMETERED];
  const { runtime, dir } = await scriptedRuntime(t, {
    record: { bound: 192_000 }, turns: [[holds(5_000), say("one")], [say("Too short.")], declined, [say("again")]]
  });
  const events = recordSummaries(runtime);
  const session = runtime.createWorkerSession({ engine: "agy" });
  await session.send("go");
  const [id] = await readdir(path.join(dir, ".gemini", "antigravity-cli", "brain"));
  const record = agyConversationRecordPath({ HOME: dir }, dir, id!);
  const late = JSON.stringify({ type: "CHECKPOINT", content: "A summary." }) + "\n";
  await appendFile(record, late);
  assert.equal(await session.compact(), false);
  assert.equal(session.contextTokens, 5_000);
  await appendFile(record, late);
  assert.equal(await session.compact(), false);
  assert.equal(session.contextTokens, null);
  assert.equal(await session.send("next"), "again");
  assert.deepEqual(events.map(event => event.event === "compacted" && [event.trigger, event.tokensBefore, event.tokensAfter]),
    [["automatic", null, 5_000], ["requested", 5_000, null]]);
});

test("agy replacing the conversation survives a failed follow-up, whose failure remains visible", async (t) => {
  for (const [followUp, failure, left] of [
    [[holds(9_000), { result: { stopReason: "max_tokens" } }], "agy-stop-reason", 9_000],
    [[{ untilCancelled: true }], "TurnTimeoutError", null],
    [[{ error: { code: -32603, message: "unavailable" } }], "agy-prompt-error", null],
    [[{ exit: 1 }], "session-lost", null]
  ] as const) {
    const { runtime } = await scriptedRuntime(t, {
      record: { bound: 192_000 }, turns: [[holds(60_000), say("one")], [holds(61_000), CHECKPOINT, ...followUp], [say("again")]]
    });
    const events = recordSummaries(runtime);
    const session = runtime.createWorkerSession({ engine: "agy", timeoutMs: 500 });
    await session.send("go");
    assert.equal(await session.compact("the plan"), true, failure);
    assert.equal(session.contextTokens, left);
    assert.deepEqual(runtime.lastAgentRecord()!.attempts.map(attempt => attempt.failure?.kind), [failure]);
    if (failure === "session-lost") assert.equal(session.lost, true);
    else assert.equal(await session.send("next"), "again");
    assert.deepEqual(events.map(event => event.event === "compacted" && [event.trigger, event.tokensBefore, event.tokensAfter]),
      [["requested", 60_000, left]]);
  }
});

test("an agy compaction its record does not show is not one, and the session goes on", async (t) => {
  const { runtime } = await scriptedRuntime(t, {
    record: { bound: 192_000 }, turns: [[holds(5_000), say("one")], [say("There is not enough to compact.")], [notice("Rate limited."), UNMETERED], [holds(5_500), say("two")]]
  });
  const session = runtime.createWorkerSession({ engine: "agy" });
  assert.equal(await session.send("go"), "one");
  assert.equal(await session.compact(), false);
  assert.deepEqual(runtime.lastAgentRecord()!.attempts.map(({ failure }) => failure?.kind), ["compaction-not-made"]);
  assert.equal(await session.compact(), false);
  assert.match(runtime.lastAgentRecord()!.attempts[0]!.failure!.message, /Rate limited/, "agy's own notice is the reason where it gave one");
  assert.equal(session.contextTokens, 5_000);
  assert.equal(await session.send("again"), "two");
  await session.close();
});

test("an agy session that does not offer /compact is not sent it", async (t) => {
  const { runtime } = await scriptedRuntime(t, { commands: ["review"], turns: [[say("one")], [ECHO]] });
  const session = runtime.createWorkerSession({ engine: "agy" });
  assert.equal(await session.send("go"), "one");
  assert.equal(await session.compact(), false);
  assert.equal(runtime.lastAgentRecord()!.attempts[0]!.failure?.kind, "compaction-not-made");
  assert.equal(await session.send("what did I say?"), "what did I say?", "the message agy sees next is this one");
  await session.close();
});

test("a compaction agy makes by itself is told of with the turn it came in", async (t) => {
  const { adapter, dir } = await scriptedAdapter(t, { record: { bound: 192_000 }, turns: [[holds(700_000), CHECKPOINT, holds(20_000), say("done")]] });
  const compactions: unknown[] = [];
  const session = adapter.createSession({ cwd: dir });
  const { text } = await session.beginTurn("go", {}).runAttempt({ attempt: 1, onCompacted: ({ tokensAfter }) => compactions.push(tokensAfter) });
  await session.close();
  assert.equal(text, "done");
  assert.deepEqual(compactions, [20_000]);
});

test("a held agy worker stripped of skills is compacted, though agy runs no hook for a compaction, and its next turn is still checked", async (t) => {
  const { runtime } = await scriptedRuntime(t, { commands: ["compact"], unhooked: [1], turns: [[say("one")], [holds(9_000), CHECKPOINT], [{ listSkills: true }]] });
  const session = runtime.createWorkerSession({ engine: "agy", strip: ["skills"] });
  assert.equal(await session.send("go"), "one");
  assert.equal(await session.compact(), true);
  assert.equal(await session.send("list"), NOTHING_LISTED);
  assert.equal(session.lost, false);
  await session.close();
});
