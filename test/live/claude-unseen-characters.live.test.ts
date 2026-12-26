import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { removeTestDirectory } from "../failure-evidence.js";
import { ClaudeCliControlPlane } from "../../src/claude-control-plane.js";
import { parseTranscriptText, submittedUserText } from "../../src/claude-transcript.js";
import { ClaudeEngineAdapter, EngineRegistry } from "../../src/engines.js";
import type { RunRecordWriter, RuntimeAgentRecord } from "../../src/run-record.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { transcriptText } from "../transcript-text.js";

const SLOW = "Take your time";
/** Asks for a reply that is as slow, and of which nothing but thinking is written until its end. */
const PONDER = "Think it over";
const WORD = "brindlewock";
const ASK_WORD = "What was the word?";
const SLOW_REPLY_MS = 60_000;
/** Well under the sixty seconds a worker that never starts is given. */
const AT_ONCE_MS = 45_000;

/**
 * A provider that answers "heron" at once, or over a minute to a request
 * whose latest message asks for it. Asked for the word, it answers with the
 * word where the conversation it was sent holds one.
 */
function startScriptedProvider(): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    if (request.url?.includes("count_tokens")) return void response.end(JSON.stringify({ input_tokens: 10 }));
    if (!request.url?.includes("/messages")) return void response.writeHead(404).end();
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean; messages: Array<{ role: string }> };
    const latest = JSON.stringify(body.messages.findLast(({ role }) => role === "user"));
    const ponders = latest.includes(PONDER);
    const slow = ponders || latest.includes(SLOW);
    const answer = !latest.includes(ASK_WORD) ? "heron" : JSON.stringify(body.messages).includes(WORD) ? WORD : "no word";
    const message = {
      id: `msg_${Math.random().toString(36).slice(2)}`, type: "message", role: "assistant", model: "claude-haiku-5-5",
      content: [{ type: "text", text: answer }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 }
    };
    if (body.stream !== true) return void response.setHeader("Content-Type", "application/json").end(JSON.stringify(message));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const event = (type: string, fields: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    event("message_start", { message: { ...message, content: [], stop_reason: null } });
    const text = ponders ? 1 : 0;
    if (ponders) event("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "", signature: "" } });
    else event("content_block_start", { index: text, content_block: { type: "text", text: "" } });
    for (const until = Date.now() + SLOW_REPLY_MS; slow && Date.now() < until && !response.destroyed;) {
      event("content_block_delta", { index: 0, delta: ponders ? { type: "thinking_delta", thinking: "hm " } : { type: "text_delta", text: "still going " } });
      await delay(500);
    }
    if (ponders) {
      event("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "fixture" } });
      event("content_block_stop", { index: 0 });
      event("content_block_start", { index: text, content_block: { type: "text", text: "" } });
    }
    event("content_block_delta", { index: text, delta: { type: "text_delta", text: answer } });
    event("content_block_stop", { index: text });
    event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
    event("message_stop", {});
    response.end();
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    resolve({ origin: `http://127.0.0.1:${address.port}`, close: async () => {
      server.closeAllConnections();
      await new Promise<void>(closed => server.close(() => closed()));
    } });
  }));
}

// Claude Code cleans what it submits, so only the real CLI can show what
// becomes of a character. No model answers here.
test("a Claude prompt with unseen characters arrives whole or fails at once naming the one that was taken", {
  skip: process.env.ENSEMBLE_LIVE !== "1" ? "ENSEMBLE_LIVE must be 1" : false, timeout: 240_000, concurrency: true
}, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-unseen-live-"));
  const configDir = path.join(dir, "claude");
  const provider = await startScriptedProvider();
  const records: RuntimeAgentRecord[] = [];
  const cli = execFileSync("claude", ["--version"], { encoding: "utf8" }).trim();
  let runtime: EnsembleRuntime | undefined;
  let testFailed = false;
  try {
    await mkdir(configDir);
    await writeFile(path.join(configDir, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
    await writeFile(path.join(configDir, "settings.json"), JSON.stringify({ skipDangerousModePermissionPrompt: true }));
    const plane = new ClaudeCliControlPlane({ workerEnv: {
      CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_BASE_URL: provider.origin, ANTHROPIC_AUTH_TOKEN: "fixture-only", DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_USE_BEDROCK: "0", CLAUDE_CODE_USE_VERTEX: "0", CLAUDE_CODE_USE_FOUNDRY: "0"
    } });
    const ensemble = new EnsembleRuntime({ engines: new EngineRegistry([new ClaudeEngineAdapter({ controlPlane: plane })]), defaultMaxAttempts: 3 });
    runtime = ensemble;
    ensemble.setRunRecorder({ recordAgent: async (record: RuntimeAgentRecord) => void records.push(structuredClone(record)) } as unknown as RunRecordWriter);
    const options = { engine: "claude", model: "claude-haiku-5-5", effort: "low", cwd: dir, timeoutMs: 120_000 } as const;
    const recordOf = (label: string) => records.findLast(record => record.label === label);

    /** Send a session a message Claude Code cleans, and return how long its one attempt took to fail. */
    const failsAtOnce = async (
      session: ReturnType<EnsembleRuntime["createWorkerSession"]>, label: string, message: string, account: RegExp
    ): Promise<number> => {
      const started = Date.now();
      assert.equal(await session.send(message), null);
      const elapsed = Date.now() - started;
      const attempts = records.findLast(record => record.label?.startsWith(label))?.attempts;
      assert.deepEqual(attempts?.map(attempt => attempt.failure?.kind), ["claude-prompt-altered"], JSON.stringify(attempts?.map(attempt => attempt.failure)));
      assert.match(attempts?.[0]?.failure?.message ?? "", account);
      assert.ok(elapsed < AT_ONCE_MS, `the turn took ${elapsed}ms to fail`);
      return elapsed;
    };

    // A failed subtest rejects nothing here, so each notes its own failure.
    const checks: Array<Promise<void>> = [];
    const check = (name: string, body: () => Promise<void>): void => void checks.push(t.test(name, async () => {
      try { await body(); } catch (error) {
        testFailed = true;
        throw error;
      }
    }));

    const filler = "Repository text, line by line.\n".repeat(11_000);
    for (const { label, prompt, place } of [
      { label: "zero-width space", prompt: `${SLOW}.\n\nzero\u200bwidth.`, place: /holds U\+200B \(zero-width space\) at line 3, column 5 of the prompt/ },
      { label: "zero-width space after CRLF", prompt: `${SLOW}.\r\n\r\nzero\u200bwidth.\r\nend`, place: /holds U\+200B \(zero-width space\) at line 3, column 5 of the prompt, and Claude Code removed it instead of giving it to the worker\. / },
      { label: "direction mark after CRLF", prompt: `${SLOW}.\r\nright\u202eleft`, place: /holds U\+202E \(right-to-left override\) at line 2, column 6 of the prompt/ },
      { label: "direction mark", prompt: `${SLOW}.\nright\u202eleft and zero\u200bwidth.`, place: /holds U\+202E \(right-to-left override\) at line 2, column 6 of the prompt.*the first of 2 characters/ },
      { label: "340 KB", prompt: `${SLOW}.\n${filler}zero\u200bwidth.`, place: /holds U\+200B \(zero-width space\) at line 11002, column 5 of the prompt/ },
      { label: "form feed", prompt: `${SLOW}.\nabove\fbelow`, place: /holds U\+000C \(form feed\) at line 2, column 6 of the prompt, and Claude Code (?:turned it into a line feed|removed it)/ }
    ]) {
      check(`${label} fails a one-shot call`, async () => {
        const started = Date.now();
        assert.equal(await ensemble.agent(prompt, { ...options, label }), null);
        const elapsed = Date.now() - started;
        const failures = recordOf(label)?.attempts.map(attempt => attempt.failure);
        assert.equal(failures?.length, 1, JSON.stringify(failures));
        assert.equal(failures?.[0]?.kind, "claude-prompt-altered", JSON.stringify(failures));
        assert.match(failures?.[0]?.message ?? "", place);
        assert.ok(elapsed < AT_ONCE_MS, `the call took ${elapsed}ms to fail`);
        console.log(JSON.stringify({ cli, label, elapsed, message: failures?.[0]?.message }));
      });
    }

    check("characters Claude Code keeps reach the worker", async () => {
      const prompt = "Answer heron.\r\n\u26a0\ufe0f \u{1f468}\u200d\u{1f469}\u200d\u{1f467} \u1780\u200b\u1781 \u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645";
      assert.equal(await ensemble.agent(prompt, { ...options, label: "kept" }), "heron", JSON.stringify(recordOf("kept")?.attempts));
      const transcript = transcriptText(recordOf("kept")?.attempts[0]?.transcripts[0]);
      assert.ok(transcript);
      assert.ok(parseTranscriptText(transcript).some(entry => submittedUserText(entry)?.includes(prompt)), "the prompt did not arrive whole");
    });

    const passage = "Parcels are weighed twice.\nThe second weigh\u200bing is the one that counts.\n\nWhich one counts?";
    for (const { label, message, name } of [
      { label: "session, zero-width space", message: `${SLOW}.\nzero\u200bwidth`, name: /^the follow-up turn holds U\+200B/ },
      { label: "session, CRLF before a zero-width space", message: `${SLOW}.\nabove\r\nzero\u200bwidth`, name: /^the follow-up turn holds U\+200B \(zero-width space\) at line 3, column 5 of the prompt/ },
      { label: "session, direction mark", message: `${SLOW}.\nright\u202eleft`, name: /^the follow-up turn holds U\+202E/ },
      { label: "session, a passage the worker is still thinking over", message: `${PONDER}:\n\n${passage}`, name: /^the follow-up turn holds U\+200B \(zero-width space\) at line 4, column 17 of the prompt/ }
    ]) {
      check(`${label}: the turn fails at once and the session goes on`, async () => {
        const session = ensemble.createWorkerSession({ ...options, label });
        try {
          assert.equal(await session.send(`Remember ${WORD}. Answer heron.`), "heron");
          const elapsed = await failsAtOnce(session, label, message, name);
          assert.equal(await session.send(ASK_WORD), WORD, JSON.stringify(records.findLast(record => record.label?.startsWith(label))?.attempts));
          console.log(JSON.stringify({ cli, label, elapsed }));
        } finally { await session.close(); }
      });
    }

    check("session, a cleaned first message: the turn fails at once and the session goes on", async () => {
      const label = "session, opening";
      const session = ensemble.createWorkerSession({ ...options, label });
      try {
        const elapsed = await failsAtOnce(session, label, `${PONDER}:\n\n${passage}`, /^the opening prompt holds U\+200B \(zero-width space\) at line 4, column 17 of the prompt/);
        assert.equal(await session.send("Answer heron."), "heron", JSON.stringify(records.findLast(record => record.label?.startsWith(label))?.attempts));
        console.log(JSON.stringify({ cli, label, elapsed }));
      } finally { await session.close(); }
    });
    await Promise.all(checks);
  } catch (error) {
    testFailed = true;
    throw error;
  } finally {
    await runtime?.close();
    // This configuration directory owns its daemon; the operator's is separate.
    try { execFileSync("claude", ["daemon", "stop", "--any"], { env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }, stdio: "ignore", timeout: 10_000 }); }
    catch { /* The daemon can already have stopped after its last session. */ }
    await provider.close();
    await removeTestDirectory(dir, testFailed);
  }
});
