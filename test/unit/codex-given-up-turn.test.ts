import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CodexAppServerTransport } from "../../src/app-server.js";
import { AppServerRequestError, TurnTimeoutError } from "../../src/errors.js";

/**
 * An app-server that leaves the first `turn/start` unanswered, then tells of
 * that turn once a second one is asked for:
 *
 * - `answered-late` — it answers the first request then, and the turn's
 *   frames follow, as Codex writes them.
 * - `never-answered` — the turn's frames come with no answer to name it.
 * - `after-the-answer` — they come once the second turn has been named.
 * - `failed` — the turn ends in an error rather than an answer.
 * - `refused` — it refuses the first request outright.
 * - `mixed` — both turns' frames come by turns, before the second is named.
 * - `mixed-prompt` — the same, with the item recording the second prompt first.
 * - `mixed-late` — the first request is answered among them, and the second
 *   only once its turn is over.
 * - `second-refused` — it refuses the second request, and the first turn's
 *   frames follow at once.
 */
const MODES = [
  "answered-late", "never-answered", "after-the-answer", "failed", "refused", "mixed", "mixed-prompt", "mixed-late", "second-refused"
] as const;
type Mode = (typeof MODES)[number];

async function givenUpTurnServer(directory: string, mode: Mode): Promise<string> {
  const bin = path.join(directory, "codex");
  await writeFile(bin, `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const mode = ${JSON.stringify(mode)};
// What answers one request goes out in one write, so it is read together.
let out = "";
const send = message => { out += JSON.stringify(message) + "\\n"; };
const threadId = "thread-1";
const usage = tokens => ({ cachedInputTokens: 0, inputTokens: tokens, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: tokens });
const frames = (turnId, text, tokens) => {
  const whole = out;
  out = "";
  turn(turnId, text, tokens);
  const lines = out.trim().split("\\n");
  out = whole;
  return lines;
};
const turn = (turnId, text, tokens) => {
  send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
  send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: turnId + "-item", delta: text } });
  const command = { type: "commandExecution", id: turnId + "-command", command: "true" };
  send({ method: "item/started", params: { threadId, turnId, item: command } });
  send({ method: "item/completed", params: { threadId, turnId, item: command } });
  send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: turnId + "-item", text } } });
  send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { last: usage(tokens), total: usage(tokens) } } });
  if (mode === "failed" && turnId === "turn-1") {
    send({ method: "error", params: { threadId, turnId, willRetry: false, error: { message: "the first turn broke" } } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "the first turn broke" } } } });
  } else send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
};
let first;
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  answer(line);
  process.stdout.write(out);
  out = "";
});
const answer = line => {
  const message = JSON.parse(line);
  appendFileSync(${JSON.stringify(path.join(directory, "requests.jsonl"))}, line + "\\n");
  if (message.method === "initialize") send({ id: message.id, result: {} });
  if (message.method === "config/read") send({ id: message.id, result: { config: {}, origins: {} } });
  if (message.method === "thread/start") send({ id: message.id, result: { thread: { id: threadId }, model: "test" } });
  if (message.method !== "turn/start") return;
  if (first === undefined) {
    first = message.id;
    if (mode === "refused") send({ id: first, error: { code: -32600, message: "no such model" } });
    return;
  }
  if (mode === "second-refused") {
    send({ id: message.id, error: { code: -32600, message: "no such model" } });
    return turn("turn-1", "first answer", 1000);
  }
  if (mode.startsWith("mixed")) {
    const clientId = message.params.clientUserMessageId;
    if (mode === "mixed-prompt") {
      send({ method: "item/completed", params: { threadId, turnId: "turn-2", item: { type: "userMessage", id: "prompt-2", clientId } } });
    }
    const second = frames("turn-2", "second answer", 7);
    frames("turn-1", "first answer", 1000).forEach((line, index) => {
      out += line + "\\n" + second[index] + "\\n";
      if (mode === "mixed-late" && index === 1) send({ id: first, result: { turn: { id: "turn-1" } } });
    });
    return send({ id: message.id, result: { turn: { id: "turn-2" } } });
  }
  if (mode === "answered-late") send({ id: first, result: { turn: { id: "turn-1" } } });
  if (mode !== "refused" && mode !== "after-the-answer") turn("turn-1", "first answer", 1000);
  send({ id: message.id, result: { turn: { id: "turn-2" } } });
  if (mode === "after-the-answer") turn("turn-1", "first answer", 1000);
  turn("turn-2", "second answer", 7);
};
`);
  await chmod(bin, 0o755);
  return bin;
}

for (const mode of MODES) {
  test(`a Codex turn given up before it was named is stopped, and gives the next turn on its thread nothing: ${mode}`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-given-up-turn-"));
    const transport = await CodexAppServerTransport.start({
      cwd: process.cwd(), codexBin: await givenUpTurnServer(directory, mode), requestTimeoutMs: 400, startupHandshakeTimeoutMs: 5_000,
      clientName: "ensemble-test", clientVersion: "0.0.0"
    });
    try {
      const threadId = await transport.openThread({});
      await assert.rejects(transport.runTurn(threadId, "first", {}), mode === "refused" ? AppServerRequestError : TurnTimeoutError);
      const second = transport.runTurn(threadId, "second", mode === "mixed-prompt" ? { onPromptRecorded: () => {} } : {});
      if (mode === "second-refused") await assert.rejects(second, AppServerRequestError);
      else {
        const result = await second;
        assert.equal(result.text, "second answer");
        assert.equal(result.deltaText, "second answer");
        assert.deepEqual(result.tokenUsageEvents.map(event => event.last.totalTokens), [7]);
        assert.equal(result.items.commandExecution, 1);
      }
      // One more answer means everything sent before it has been read.
      await transport.openThread({});

      const sent = (await readFile(path.join(directory, "requests.jsonl"), "utf8")).trim().split("\n")
        .map(line => JSON.parse(line) as { method: string; params: { turnId?: string } })
        .filter(({ method }) => method.startsWith("turn/"))
        .map(({ method, params }) => method === "turn/interrupt" ? `stop ${JSON.stringify(params.turnId)}` : "start");
      // Codex adds a prompt sent during a turn to that turn, so the first
      // turn is stopped before the second is asked for.
      assert.deepEqual(sent.slice(0, 3), mode === "refused" ? ["start", "start"] : ["start", 'stop ""', "start"]);
      assert.ok(!sent.includes('stop "turn-2"'), "the live turn was stopped");
      // The unnamed request to stop can come too early to find the turn.
      if (mode !== "refused" && mode !== "second-refused") assert.ok(sent.includes('stop "turn-1"'), "the given-up turn was left running once it was named");
    } finally {
      await transport.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}
