import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { EnsembleRuntime } from "../../src/runtime.js";
import { WORKER_STANDING_INSTRUCTIONS } from "../../src/worker-instructions.js";
import { startAnsweringProvider } from "../fixtures/codex/answering-provider.js";
import { seedCodexHome } from "../fixtures/codex/provider-wire.js";
import { startCaptureProvider } from "../fixtures/provider-capture.js";

import type { RunRecordWriter, SessionEventRecord } from "../../src/run-record.js";
import type { RuntimeEvent } from "../../src/types.js";

/**
 * Compaction on the installed `codex` CLI: what a session's settings and
 * `compact()` make it do, read off what it sends a provider that answers it.
 */

const PROMPT = "Write down the plan and every open question.";

async function codexRuntime(t: TestContext, codexHome: string, home: string, cwd: string): Promise<{
  runtime: EnsembleRuntime; sessionEvents: SessionEventRecord[]; events: RuntimeEvent[];
}> {
  const runtime = await EnsembleRuntime.create({ cwd, defaultMaxAttempts: 1, workerEnvironment: { codex: { HOME: home, CODEX_HOME: codexHome } } });
  t.after(() => runtime.close());
  const sessionEvents: SessionEventRecord[] = [];
  const events: RuntimeEvent[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: async () => undefined, recordAttemptEnd: async () => undefined, recordAttemptIdentity: async () => undefined,
    appendLiveTranscript: async () => null, recordAgent: async () => undefined,
    recordSessionEvent: async (event: SessionEventRecord) => { sessionEvents.push(event); }
  } as unknown as RunRecordWriter);
  runtime.onEvent((event) => events.push(event));
  return { runtime, sessionEvents, events };
}

async function workspace(t: TestContext): Promise<{ root: string; cwd: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-codex-compaction-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, "work");
  await mkdir(cwd);
  return { root, cwd };
}

test("a held Codex session compacts itself at the threshold it was given and when asked, to the session's own prompt, and pays for each call once", async (t) => {
  const { root, cwd } = await workspace(t);
  // The second turn passes the threshold; Codex compacts as the third begins.
  const provider = await startAnsweringProvider((request) => [30_000, 60_000, 61_000, 9_000, 9_500, 5_000][request - 1]!);
  t.after(() => provider.close());
  const { home, codexHome } = await seedCodexHome(root, provider.baseUrl);
  const { runtime, sessionEvents, events } = await codexRuntime(t, codexHome, home, cwd);
  const session = runtime.createWorkerSession({ engine: "codex", compaction: { atTokens: 50_000, prompt: PROMPT } });
  const last = (request: number) => provider.requests()[request - 1]!.messages.at(-1)!;
  const spent = () => provider.requests().reduce((sum, { totalTokens }) => sum + totalTokens, 0);

  assert.equal(await session.send("first task"), "answer 1");
  assert.equal(await session.send("second task"), "answer 2");
  assert.equal(session.contextTokens, 60_010);
  assert.ok(session.contextWindow! > 60_010, "Codex tells the window too");

  assert.equal(await session.send("third task"), "answer 4");
  assert.deepEqual(last(3), { role: "user", text: PROMPT });
  assert.equal(session.contextTokens, 9_010);
  assert.equal(runtime.budget.spent("codex"), spent(), "Codex's own estimate of the compacted context is no spend");

  assert.equal(await session.compact(), true);
  assert.deepEqual(last(5), { role: "user", text: PROMPT });
  assert.ok(session.contextTokens! < 9_010, `Codex tells what is left: ${session.contextTokens}`);
  assert.equal(await session.send("fourth task"), "answer 6");
  assert.equal(runtime.budget.spent("codex"), spent());

  // The turns after a compaction read the summary in place of the conversation, under the same instructions.
  for (const [request, summary] of [[4, "answer 3"], [6, "answer 5"]] as const) {
    const { messages } = provider.requests()[request - 1]!;
    assert.ok(messages.some(({ text }) => text.includes(summary)), `request ${request} holds the summary`);
    assert.ok(!messages.some(({ role }) => role === "assistant"), `request ${request} holds no earlier reply`);
    assert.ok(messages.some(({ role, text }) => role === "user" && text === "first task"), `request ${request} keeps what the worker was sent`);
    assert.equal(messages.filter(({ role, text }) => role === "developer" && text.includes(WORKER_STANDING_INSTRUCTIONS)).length, 1);
  }
  assert.deepEqual(sessionEvents.map((event) => event.event === "compacted" && [event.trigger, event.turnInFlight, event.tokensBefore]),
    [["automatic", 3, 60_010], ["requested", 4, 9_010]]);
  assert.deepEqual(events.filter(({ method }) => method === "session/compactionUnavailable"), []);
});

test("a compaction prompt set on Codex's own OpenAI provider, which never sends it, is said not to apply", async (t) => {
  const { root, cwd } = await workspace(t);
  const provider = await startCaptureProvider();
  t.after(() => provider.close());
  const codexHome = path.join(root, ".codex");
  await mkdir(codexHome);
  await writeFile(path.join(codexHome, "config.toml"), `model = "provider-wire-probe"\nopenai_base_url = ${JSON.stringify(provider.baseUrl)}\n`);
  await writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-none" }));
  const { runtime, sessionEvents } = await codexRuntime(t, codexHome, root, cwd);
  const session = runtime.createWorkerSession({ engine: "codex", timeoutMs: 20_000, compaction: { atTokens: 50_000, prompt: PROMPT } });
  await session.send("task");
  assert.deepEqual(sessionEvents.map((event) => event.event === "compaction-unavailable" && event.control), ["prompt"]);
  assert.deepEqual(Object.keys(runtime.lastAgentRecord()!.compaction!.unavailable), ["prompt"]);
});
