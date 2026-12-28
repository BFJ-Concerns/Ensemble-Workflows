import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { RunRecordWriter } from "../../src/run-record.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { startGeminiGateway } from "../fixtures/agy/gemini-gateway.js";

import type { RuntimeEvent } from "../../src/types.js";

const answers = [
  { text: "opening answer", input: 30_000, output: 20 },
  { text: "first checkpoint", input: 31_000, output: 50 },
  { text: "second answer", input: 2_000, output: 12 },
  { text: "focused checkpoint", input: 22_000, output: 30 },
  { text: "acknowledgement", input: 1_000, output: 7 },
  { text: "separate answer", input: 800, output: 10 }
];

test("real agy compacts on demand, reports the latest occupancy and removes only finished conversations after capture", { timeout: 60_000 }, async (t: TestContext) => {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const home = await mkdtemp(path.join(tmpdir(), "ensemble-agy-gateway-"));
  cleanup.defer(() => rm(home, { recursive: true, force: true }));
  const gateway = await startGeminiGateway(answers);
  cleanup.defer(() => gateway.close());

  // Even the version check and the list reader see only this empty home.
  // SSH forces file-only credentials, and the private bus address prevents
  // a fallback to the desktop keyring.
  const env = {
    HOME: home, PATH: process.env.PATH!, TMPDIR: home, SSH_CONNECTION: "test",
    DBUS_SESSION_BUS_ADDRESS: "disabled:", AGY_LLM_GATEWAY_URL: gateway.url,
    AGY_LLM_GATEWAY_API_KEY: "stand-in", AGY_LLM_GATEWAY_MODELS: "gemini-4-hydrogen"
  };
  const version = spawnSync("agy", ["--version"], { cwd: home, env });
  if ((version.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    t.skip("agy is not installed");
    return;
  }
  assert.equal(version.status, 0);
  const listing = () => execFileSync("agy", ["conversations", "list", "--limit", "0"], { cwd: home, env, encoding: "utf8" });
  const bin = path.join(home, "bin");
  await mkdir(bin);
  // Worker launches normally inherit the runner's environment. Pass only
  // the variables above through to the real executable.
  await writeFile(path.join(bin, "agy"), `#!/bin/sh
exec /usr/bin/env -i PATH="$TEST_PATH" ${Object.keys(env).filter(key => key !== "PATH").map(key => `${key}="$${key}"`).join(" ")} agy "$@"
`, { mode: 0o700 });
  const runtime = await EnsembleRuntime.create({
    cwd: home, defaultMaxAttempts: 1, workerEnvironment: { agy: { ...env, TEST_PATH: env.PATH, PATH: bin } }
  });
  cleanup.defer(() => runtime.close());
  const events: RuntimeEvent[] = [];
  runtime.onEvent(event => events.push(event));
  const writer = await RunRecordWriter.start({
    storeDir: path.join(home, "store"), cwd: home, runUuid: "agy-history", workflowPath: path.join(home, "workflow.js"),
    workflowSource: "export const meta = { task: 'agy history' };\n", args: [], cliFlags: { jsonArgs: false }
  });
  runtime.setRunRecorder(writer);
  const session = runtime.createWorkerSession({ engine: "agy", timeoutMs: 10_000 });
  assert.equal(await session.send("opening"), "opening answer");
  const held = gateway.calls[0]!.session;
  assert.ok(listing().includes(held));
  assert.equal(session.contextTokens, 30_020);
  assert.ok(session.contextWindow! > 30_020);
  assert.equal(await session.compact(), true);
  assert.equal(session.contextTokens, null);
  assert.equal(await session.send("next"), "second answer");
  assert.ok(gateway.calls[2]!.text.includes("first checkpoint"));
  assert.equal(session.contextTokens, 2_012);
  assert.equal(await session.compact("blue marble"), true);
  assert.ok(gateway.calls[3]!.text.includes("blue marble"));
  assert.ok(gateway.calls[4]!.text.includes("focused checkpoint"));
  assert.equal(session.contextTokens, 1_007);
  assert.equal(runtime.budget.spent("agy"), answers.slice(0, 5).reduce((total, a) => total + a.input + a.output, 0));

  assert.equal(await runtime.agent("another", { engine: "agy", timeoutMs: 10_000 }), "separate answer");
  const separate = gateway.calls[5]!.session;
  assert.notEqual(separate, held);
  const remaining = listing();
  assert.ok(remaining.includes(held), remaining);
  assert.ok(!remaining.includes(separate), remaining);
  await session.close();
  assert.ok(!listing().includes(held));
  assert.deepEqual(events.filter(event => event.method === "agy/sessionNotDeleted"), []);
  await runtime.close();
  await writer.finish({ status: "complete", exitCode: 0, result: null });
  for (const [id, sessionId, text] of [["000001", held, "opening answer"], ["000005", separate, "separate answer"]] as const) {
    const agent = JSON.parse(await readFile(path.join(writer.archiveDir, "agents", id, "agent.json"), "utf8"));
    const [reference] = agent.transcripts;
    assert.equal(reference.session_id, sessionId);
    assert.ok((await readFile(path.join(writer.archiveDir, reference.path), "utf8")).includes(text));
  }
});
