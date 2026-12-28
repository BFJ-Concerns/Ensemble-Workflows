import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { AcpClient } from "../../src/acp-client.js";
import { AgyEngineAdapter } from "../../src/agy-engine.js";
import { AgyProviderUnreachableError } from "../../src/errors.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { RunRecordWriter } from "../../src/run-record.js";

import type { RuntimeEvent } from "../../src/types.js";

/** The ACP peer can report any ID. The history command records every argument, even on failure. */
async function workspace(t: TestContext, sessionId: string = randomUUID(), listModels = true) {
  const cwd = await mkdtemp(path.join(tmpdir(), "ensemble-agy-history-"));
  const home = path.join(cwd, "private");
  const conversations = path.join(home, ".gemini", "antigravity-cli", "conversations");
  await mkdir(conversations, { recursive: true });
  const database = path.join(conversations, sessionId + ".db");
  const log = path.join(home, "cleanup");
  const answer = { update: { sessionUpdate: "agent_message_chunk", messageId: "1", content: { type: "text", text: "answer" } } };
  await writeFile(path.join(cwd, "agy"), `#!/bin/sh
if [ "$1" = acp ]; then
  [ -f "$DB" ] || echo worker > "$DB"
  unset AGY_LLM_GATEWAY_URL
  exec "$NODE" "$PEER" "$@"
fi
printf '%s\\n' "$@" >> "$HOME/cleanup"
echo 'private conversation title' >&2
exit 3
`, { mode: 0o700 });
  const workerEnv = {
    HOME: home, PATH: cwd, NODE: process.execPath, DB: database, PEER: path.resolve("test/fixtures/acp/scripted-agent.mjs"),
    SCRIPTED_ACP_AGENT: JSON.stringify({ sessionId, modelListOnce: listModels ? undefined : path.join(cwd, "listed"), turns: [[answer], [answer]] })
  };
  const runtime = await EnsembleRuntime.create({ cwd, defaultMaxAttempts: 1, workerEnvironment: { agy: workerEnv } });
  const events: RuntimeEvent[] = [];
  runtime.onEvent(event => events.push(event));
  t.after(async () => {
    try { await runtime.close(); } finally { await rm(cwd, { recursive: true, force: true }); }
  });
  const record = async () => {
    const writer = await RunRecordWriter.start({
      cwd, storeDir: path.join(cwd, "runs"), runUuid: "agy-history", workflowPath: path.join(cwd, "workflow.js"),
      workflowSource: "export const meta = { task: 'agy history' };\n", args: [], cliFlags: { jsonArgs: false }
    });
    runtime.setRunRecorder(writer);
    return writer;
  };
  return { cwd, workerEnv, runtime, database, sessionId, events, log, record };
}

test("one-shot agy removal waits for the transcript write, reports a refusal privately and preserves the answer", async t => {
  const { runtime, sessionId, events, log, record } = await workspace(t);
  const writer = await record();
  const save = writer.recordAgent.bind(writer);
  let premature = false;
  writer.recordAgent = async row => {
    await save(row);
    premature ||= existsSync(log);
  };
  assert.equal(await runtime.agent("one", { engine: "agy" }), "answer");
  await runtime.close();
  await writer.finish({ status: "complete", exitCode: 0, result: null });
  assert.equal(premature, false);
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n"), ["conversations", "clean", "--yes", sessionId]);
  const warnings = events.filter(event => event.method === "agy/sessionNotDeleted");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]!.params.sessionId, sessionId);
  assert.match(String(warnings[0]!.params.reason), /exit code 3/);
  assert.ok(!JSON.stringify(events).includes("private conversation title"));
  const row = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8"));
  assert.ok((await readFile(path.join(writer.archiveDir, row.transcripts[0].path), "utf8")).includes("answer"));
});

test("one missing transcript keeps the whole held agy conversation even after a later turn is archived", async t => {
  const { runtime, log, database, record, events } = await workspace(t);
  const writer = await record();
  const save = writer.recordAgent.bind(writer);
  writer.recordAgent = async row => {
    if (row.id === 1 && row.attempts.length > 0) throw new Error("archive full");
    await save(row);
  };
  const session = runtime.createWorkerSession({ engine: "agy" });
  assert.equal(await session.send("one"), "answer");
  assert.equal(await session.send("two"), "answer");
  await runtime.close();
  await writer.finish({ status: "complete", exitCode: 0, result: null });
  assert.ok(events.some(event => event.method === "runRecord/writeFailed"));
  assert.ok(existsSync(database));
  assert.ok(!existsSync(log));
});

test("run end releases a held agy conversation once even when no archive is enabled", async t => {
  const { runtime, log, sessionId } = await workspace(t);
  const session = runtime.createWorkerSession({ engine: "agy" });
  assert.equal(await session.send("one"), "answer");
  assert.ok(!existsSync(log));
  await runtime.close();
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n"), ["conversations", "clean", "--yes", sessionId]);
});

function simulateUnconfirmedStop(t: TestContext): void {
  // Reap the real peer, then simulate a stop that could not establish the worker's end.
  const close = AcpClient.prototype.close;
  t.mock.method(AcpClient.prototype, "close", async function (this: AcpClient) {
    await close.call(this);
    return { outcome: { kind: "unconfirmed", reason: "private stop detail" }, attemptAccount: null };
  });
}

for (const [stage, script, expectedWarnings] of [
  ["initialisation", { protocolVersion: 99 }, 1],
  ["session timeout", { unanswered: true }, 1],
  ["session refusal and local sign-in retry", { signedOut: true }, 2],
  ["initialisation with a confirmed stop", { protocolVersion: 99 }, 0]
] as const) {
  test(`agy warns only for unconfirmed stops before a session ID is known at ${stage}`, async t => {
    const { cwd, workerEnv, database, log, events } = await workspace(t);
    if (expectedWarnings > 0) simulateUnconfirmedStop(t);
    const adapter = new AgyEngineAdapter({
      cwd, requestTimeoutMs: 750, onEvent: event => events.push(event),
      workerEnv: { ...workerEnv, SSH_CONNECTION: "remote", SCRIPTED_ACP_AGENT: JSON.stringify(script) }
    });
    try {
      assert.equal(await adapter.effortReport(undefined), null);
    } finally {
      await adapter.close();
    }
    assert.ok(existsSync(database));
    assert.ok(!existsSync(log));
    const warnings = events.filter(event => event.method === "agy/sessionNotDeleted");
    assert.equal(warnings.length, expectedWarnings);
    for (const warning of warnings) {
      assert.equal(warning.params.sessionId, null);
      assert.match(String(warning.params.reason), /stop/);
    }
    assert.ok(!JSON.stringify(warnings).includes("private stop detail"));
  });
}

for (const stage of ["one-shot", "held", "start-up"] as const) {
  test(`agy retains the conversation and warns when a ${stage} worker's stop is unconfirmed`, async t => {
    const { runtime, log, database, events, sessionId } = await workspace(t, randomUUID(), stage !== "start-up");
    simulateUnconfirmedStop(t);
    if (stage === "start-up") {
      await assert.rejects(runtime.agent("one", { engine: "agy", model: "tiered-model" }), AgyProviderUnreachableError);
    } else if (stage === "held") {
      const session = runtime.createWorkerSession({ engine: "agy" });
      assert.equal(await session.send("one"), "answer");
    } else {
      assert.equal(await runtime.agent("one", { engine: "agy" }), "answer");
    }
    await runtime.close();
    assert.ok(existsSync(database));
    assert.ok(!existsSync(log));
    const warnings = events.filter(event => event.method === "agy/sessionNotDeleted");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]!.params.sessionId, sessionId);
    assert.match(String(warnings[0]!.params.reason), /stop/);
    assert.ok(!JSON.stringify(warnings).includes("private stop detail"));
  });
}

for (const kind of ["existing", "replaced", "prefix", "option"] as const) {
  test(`agy declines unsafe conversation removal (${kind})`, async t => {
    const { runtime, log, database, events } = await workspace(t, kind === "prefix" ? "abc123" : kind === "option" ? "--older-than=0s" : randomUUID());
    if (kind === "existing") await writeFile(database, "personal");
    const session = runtime.createWorkerSession({ engine: "agy" });
    assert.equal(await session.send("task"), "answer");
    if (kind === "replaced") {
      await rename(database, database + ".previous");
      await writeFile(database, "personal");
    }
    await session.close();
    assert.ok(!existsSync(log));
    assert.ok(events.some(event => event.method === "agy/sessionNotDeleted"));
  });
}
