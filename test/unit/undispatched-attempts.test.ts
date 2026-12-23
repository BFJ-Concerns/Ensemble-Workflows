import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { AgyEngineAdapter } from "../../src/agy-engine.js";
import { ClaudeCliControlPlane } from "../../src/claude-control-plane.js";
import { ClaudeEngineAdapter, CodexEngineAdapter, EngineRegistry, OpenCodeEngineAdapter, type EngineAdapter } from "../../src/engines.js";
import { AppServerRequestError } from "../../src/errors.js";
import { OpenCodeCliRunner } from "../../src/opencode-engine.js";
import { OPENCODE_1, OPENCODE_2 } from "../../src/opencode-release.js";
import { RunRecordWriter } from "../../src/run-record.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { ZCodeEngineAdapter, type ZCodeRunner } from "../../src/zcode-engine.js";
import { testOpenCodeModelRegistry, testOpenCodeModels } from "../fixtures/opencode/models.js";

import type { AgentOptions, RuntimeTransport } from "../../src/types.js";

/** Longer than agy shows a worker whole and than zcode takes as an argument, so the task goes to a file. */
const LONG_TASK = "x".repeat(220_000);
const zcodeModel = "gateway/gpt-6-luna";
const HELP = "  models  Print the models\n  --provider <id> --model <id> --reasoning-level <level>";
const listing = JSON.stringify({ models: [{ provider: "gateway", model: "gpt-6-luna", reasoningLevels: ["low"] }], listings: [] });
const ended = { exitCode: 0, signal: null, stderr: "", durationMs: 1 };

const zcodeRunner = (run: ZCodeRunner["run"]): ZCodeRunner => ({
  bin: "zcode", run, inspect: async ([command]) => ({ ...ended, stdout: command === "models" ? listing : HELP })
});

/** Runs `use` with every temporary directory unmakeable, as on a machine whose disk is full. */
async function withoutTemporaryDirectory<T>(use: () => Promise<T>): Promise<T> {
  const before = process.env.TMPDIR;
  process.env.TMPDIR = path.join(tmpdir(), "ensemble-no-such-directory");
  try {
    return await use();
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
}

const neverRun = (): never => assert.fail("a worker was started");

const preparations: [string, () => EngineAdapter, string, AgentOptions, RegExp][] = [
  ["agy", () => new AgyEngineAdapter({ bin: "/bin/false" }), LONG_TASK, { engine: "agy" }, /no directory for task files/],
  ["zcode", () => new ZCodeEngineAdapter({ runner: zcodeRunner(neverRun) }), LONG_TASK, { engine: "zcode", model: zcodeModel }, /no directory for task files/],
  ...[OPENCODE_1, OPENCODE_2].map((release, index): (typeof preparations)[number] => [
    `opencode ${index + 1}`,
    () => new OpenCodeEngineAdapter({ modelRegistry: testOpenCodeModelRegistry, runner: new OpenCodeCliRunner("/bin/false", { release }) }),
    "work", { engine: "opencode", model: testOpenCodeModels[0]!.key, lean: true }, /./
  ]),
  ["claude", () => new ClaudeEngineAdapter({
    controlPlane: new ClaudeCliControlPlane({ claudeBin: "/bin/false", tmuxBin: "/bin/false" })
  }), "work", { engine: "claude", model: "haiku" }, /ENOENT/],
  ["codex", () => new CodexEngineAdapter({ concurrency: 1, transport: {
    cwd: process.cwd(), close: async () => {}, runTurn: neverRun,
    openThread: async () => { throw new AppServerRequestError("thread/start", { code: -32600, message: "no such profile" }); }
  } as RuntimeTransport }), "work", { engine: "codex" }, /no such profile/]
];

for (const [name, adapter, prompt, options, message] of preparations) {
  test(`a ${name} attempt that fails while its worker is prepared is recorded as having spent nothing`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-undispatched-"));
    const recorder = await RunRecordWriter.start({
      storeDir: directory, cwd: directory, runUuid: "undispatched", workflowPath: path.join(directory, "workflow.js"),
      workflowSource: "", args: [], cliFlags: { jsonArgs: false }
    });
    const runtime = new EnsembleRuntime({ cwd: directory, engines: new EngineRegistry([adapter()]), defaultMaxAttempts: 2 });
    runtime.setRunRecorder(recorder);
    try {
      await withoutTemporaryDirectory(() => runtime.agent(prompt, options).catch(() => null));
      const record = runtime.lastAgentRecord();
      assert.ok(record !== null && record.attempts.length > 0);
      for (const attempt of record.attempts) assert.match(attempt.failure?.message ?? "", message);
      await runtime.close();
      const leaves = Object.values(recorder.manifest.cost_rollup[record.engine] ?? {});
      assert.deepEqual(leaves.map(({ tokens, complete, unobserved }) => ({ tokens, complete, unobserved })), [
        { tokens: { unavailable: "substrate-never-started" }, complete: true, unobserved: [] }
      ]);
    } finally {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("a held worker's turn that could not be sent spent nothing, and its earlier turn stands", async () => {
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 1, engines: new EngineRegistry([new ZCodeEngineAdapter({
    runner: zcodeRunner(async (options) => {
      options.onStarted?.();
      const stdout = `${JSON.stringify({ type: "result", sessionId: "ses", outcome: "finished", response: "done",
        usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } })}\n`;
      options.onData?.(stdout);
      return { ...ended, stdout };
    })
  })]) });
  try {
    const worker = runtime.createWorkerSession({ engine: "zcode", model: zcodeModel });
    await worker.send("first");
    assert.equal(runtime.lastAgentRecord()?.attempts[0]?.dispatched, undefined);
    await withoutTemporaryDirectory(() => worker.send(LONG_TASK).catch(() => null));
    assert.equal(runtime.lastAgentRecord()?.attempts[0]?.dispatched, false);
  } finally {
    await runtime.close();
  }
});

test("an attempt whose worker started and then failed is not recorded as undispatched", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-dispatched-"));
  const bin = path.join(directory, "opencode");
  await writeFile(bin, "#!/bin/sh\ncat > /dev/null\nexit 1\n", { mode: 0o700 });
  const runtime = new EnsembleRuntime({ cwd: directory, defaultMaxAttempts: 1, engines: new EngineRegistry([
    new OpenCodeEngineAdapter({ modelRegistry: testOpenCodeModelRegistry, runner: new OpenCodeCliRunner(bin, { release: OPENCODE_1 }) }),
    new ZCodeEngineAdapter({ runner: zcodeRunner(async (options) => {
      options.onStarted?.();
      throw new Error("the pipe broke");
    }) })
  ]) });
  try {
    for (const options of [
      { engine: "opencode", model: testOpenCodeModels[0]!.key }, { engine: "zcode", model: zcodeModel }
    ] satisfies AgentOptions[]) {
      await runtime.agent("work", options).catch(() => null);
      const [attempt] = runtime.lastAgentRecord()?.attempts ?? [];
      assert.match(attempt?.failure?.message ?? "", /exit code 1|the pipe broke/);
      assert.equal(attempt?.dispatched, undefined, options.engine);
    }
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});
