import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { EnsembleRuntime } from "../../src/runtime.js";
import { WORKER_STANDING_INSTRUCTIONS } from "../../src/worker-instructions.js";
import { startAnsweringProvider } from "../fixtures/codex/answering-provider.js";
import { seedCodexHome } from "../fixtures/codex/provider-wire.js";

import type { RunRecordWriter, SessionEventRecord } from "../../src/run-record.js";
import type { RuntimeEvent } from "../../src/types.js";

/**
 * Compaction on the installed `codex` CLI: what a session's settings and
 * `compact()` make it do, read off what it sends a provider that answers it.
 */

const PROMPT = "Write down the plan and every open question.";

/** Codex writes to its home until its runtime has closed, so what is in `closings` ends before the directory is removed. */
interface Workspace { root: string; cwd: string; closings: Array<() => Promise<void>> }

async function codexRuntime({ cwd, closings }: Workspace, codexHome: string, home: string, environment: Record<string, string> = {}): Promise<{
  runtime: EnsembleRuntime; sessionEvents: SessionEventRecord[]; events: RuntimeEvent[];
}> {
  const runtime = await EnsembleRuntime.create({ cwd, defaultMaxAttempts: 1, workerEnvironment: { codex: { ...environment, HOME: home, CODEX_HOME: codexHome } } });
  closings.push(() => runtime.close());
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

async function workspace(t: TestContext): Promise<Workspace> {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-codex-compaction-"));
  const closings: Workspace["closings"] = [];
  t.after(async () => {
    try { for (const close of closings) await close(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  const cwd = path.join(root, "work");
  await mkdir(cwd);
  return { root, cwd, closings };
}

test("a held Codex session compacts itself at the threshold it was given and when asked, to the session's own prompt, and pays for each call once", async (t) => {
  const place = await workspace(t);
  const { root } = place;
  // The second turn passes the threshold; Codex compacts as the third begins.
  const provider = await startAnsweringProvider((request) => [30_000, 60_000, 61_000, 9_000, 9_500, 5_000][request - 1]!);
  t.after(() => provider.close());
  const { home, codexHome } = await seedCodexHome(root, provider.baseUrl);
  const { runtime, sessionEvents, events } = await codexRuntime(place, codexHome, home);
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
  assert.deepEqual(events.filter(({ method }) => method === "dispatch/optionUnhonoured"), []);
});

/** A model provider of the operator's own, with whatever else its configuration says. */
function customProvider(name: string, baseUrl: string, more = ""): string {
  return `model_provider = "gateway"
[model_providers.gateway]
name = ${JSON.stringify(name)}
base_url = ${JSON.stringify(baseUrl)}
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
${more}`;
}

const DECLARED = (support: string) => `capabilities = { remote_compaction = "${support}" }`;

// Codex has some providers' own service write the summary, and then says nothing of the prompt it leaves out.
const PROVIDERS: readonly [what: string, promptIsSent: boolean, config: (baseUrl: string) => string][] = [
  ["Codex's own OpenAI provider", false, (url) => `openai_base_url = ${JSON.stringify(url)}`],
  ["Amazon Bedrock", false, (url) => `model_provider = "amazon-bedrock"\n[model_providers.amazon-bedrock]\nbase_url = ${JSON.stringify(url)}`],
  ["a provider named OpenAI", false, (url) => customProvider("OpenAI", url)],
  ["a provider named Azure", false, (url) => customProvider("Azure", url)],
  ["a provider at an Azure address", false, (url) => customProvider("Gateway", `${url}/Example.OpenAI.Azure.com/v1`)],
  ["a provider declared to compact by itself", false, (url) => customProvider("Gateway", url, DECLARED("v2"))],
  ["a provider named OpenAI and declared not to compact", true, (url) => customProvider("OpenAI", url, DECLARED("unsupported"))],
  ["a provider at an Azure address and declared not to compact", true, (url) => customProvider("Gateway", `${url}/openai.azure.com/v1`, DECLARED("unsupported"))],
  ["a provider named openai", true, (url) => customProvider("openai", url)],
  ["any other provider", true, (url) => customProvider("Azure gateway", url)]
];

for (const [what, promptIsSent, config] of PROVIDERS) {
  test(`a compaction prompt on ${what} is ${promptIsSent ? "sent, and nothing is said against it" : "never sent, and is said not to apply"}`, async (t) => {
    const place = await workspace(t);
    const { root } = place;
    const provider = await startAnsweringProvider(() => 1_000);
    t.after(() => provider.close());
    const codexHome = path.join(root, ".codex");
    await mkdir(codexHome);
    await writeFile(path.join(codexHome, "config.toml"), `model = "provider-wire-probe"\n${config(provider.baseUrl)}\n`);
    await writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-none" }));
    const { runtime, events } = await codexRuntime(place, codexHome, root, { AWS_BEARER_TOKEN_BEDROCK: "none", AWS_REGION: "us-east-1" });
    const session = runtime.createWorkerSession({ engine: "codex", timeoutMs: 20_000, compaction: { prompt: PROMPT } });
    await session.send("task");
    // Said before the session's first compaction, so a script's author can act on it.
    const unhonoured = () => runtime.lastAgentRecord()!.unhonouredOptions?.map(({ option }) => option) ?? [];
    assert.deepEqual(unhonoured(), promptIsSent ? [] : ["compaction.prompt"]);
    assert.equal(await session.compact(), true);
    const compaction = provider.requests().at(-1)!;
    assert.equal(compaction.serviceCompaction, !promptIsSent);
    assert.equal(compaction.messages.some(({ text }) => text === PROMPT), promptIsSent);
    assert.deepEqual(unhonoured(), promptIsSent ? [] : ["compaction.prompt"]);
    assert.equal(events.filter(({ method }) => method === "dispatch/optionUnhonoured").length, promptIsSent ? 0 : 1);
  });
}

test("a session's compaction threshold counts the whole context, whatever the operator's Codex configuration has it count", async (t) => {
  const place = await workspace(t);
  const { root } = place;
  // All but the last few tokens stood before the conversation began.
  const provider = await startAnsweringProvider(() => 60_000);
  t.after(() => provider.close());
  const { home, codexHome } = await seedCodexHome(root, provider.baseUrl);
  const config = path.join(codexHome, "config.toml");
  await writeFile(config, `model_auto_compact_token_limit_scope = "body_after_prefix"\n${await readFile(config, "utf8")}`);
  const { runtime, sessionEvents } = await codexRuntime(place, codexHome, home);
  const session = runtime.createWorkerSession({ engine: "codex", compaction: { atTokens: 50_000 } });
  await session.send("first task");
  await session.send("second task");
  assert.deepEqual(sessionEvents.map(({ event }) => event), ["compacted"]);
});
