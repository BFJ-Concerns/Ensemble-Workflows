import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { EngineRegistry } from "../../src/engines.js";
import { RunRecordWriter } from "../../src/run-record.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { ChainEngine } from "./chain-engine-fakes.js";
import { heldBytes } from "../held-memory.js";

import type { EngineAttemptResult, EngineTurnOptions, EngineWorkerSession } from "../../src/engines.js";

const TURNS = 10;
const TRANSCRIPT_BYTES = 1_500_000;

class HeldEngine extends ChainEngine {
  createSession(options: EngineTurnOptions): EngineWorkerSession {
    return { beginTurn: (prompt) => this.createInvocation(prompt, options), close: async () => {} };
  }
}

/** The one row, that a turn leaves in its transcript. */
const transcriptOf = (number: number): string => `${JSON.stringify({ turn: number, output: `—${"x".repeat(TRANSCRIPT_BYTES)}` })}\n`;

/** A turn whose transcript is long, and whose answer and spend are not. */
function turn(number: number): () => Promise<EngineAttemptResult> {
  const spent = { totalTokens: 11, inputTokens: 10, cachedInputTokens: 0, outputTokens: 1 };
  return async () => ({
    text: `answer ${number}`, deltaText: `answer ${number}`, durationMs: 1, firstDeltaMs: 1, items: {},
    tokenUsageEvents: [{ threadId: "thread", turnId: `turn-${number}`, receivedAt: number, last: spent, total: spent, raw: {} }],
    transcripts: [{ filename: "transcript.jsonl", format: "jsonl", source: "a scripted engine", content: transcriptOf(number) }]
  });
}

for (const archived of [true, false]) {
  test(`a run ${archived ? "that keeps an archive" : "without an archive"} does not hold its finished turns' transcripts in memory`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "finished-turns-"));
    const engine = new HeldEngine("codex", Array.from({ length: TURNS }, (_, index) => turn(index + 1)));
    const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), cwd: dir, defaultMaxAttempts: 1 });
    const writer = archived ? await RunRecordWriter.start({
      storeDir: path.join(dir, "records"), runUuid: "finished-turns", cwd: dir,
      workflowPath: path.join(dir, "workflow.js"), workflowSource: "return true;", args: [], cliFlags: { jsonArgs: false }
    }) : null;
    runtime.setRunRecorder(writer);
    const session = runtime.createWorkerSession({ engine: "codex", model: "model" });
    try {
      assert.equal(await session.send("go"), "answer 1");
      const before = await heldBytes();
      for (let number = 2; number <= TURNS; number += 1) assert.equal(await session.send("go"), `answer ${number}`);
      const grown = await heldBytes() - before;
      assert.ok(grown < TRANSCRIPT_BYTES, `${TURNS - 1} finished turns with ${TRANSCRIPT_BYTES}-byte transcripts still hold ${grown} bytes`);
      await runtime.close();
      if (writer === null) return;

      await writer.finish({ status: "complete", exitCode: 0, result: null });
      const manifest = JSON.parse(await readFile(path.join(writer.archiveDir, "manifest.json"), "utf8")) as {
        files: Array<{ path: string; size: number; sha256: string }>;
        cost_rollup: { codex: { unresolved: { tokens: { totalTokens: number } } } };
      };
      assert.equal(manifest.cost_rollup.codex.unresolved.tokens.totalTokens, TURNS * 11);
      for (let number = 1; number <= TURNS; number += 1) {
        const agentDir = `agents/${String(number).padStart(6, "0")}`;
        const record = JSON.parse(await readFile(path.join(writer.archiveDir, agentDir, "agent.json"), "utf8")) as { transcripts: Array<{ path: string }> };
        assert.equal(record.transcripts.length, 1);
        const bytes: Buffer = await readFile(path.join(writer.archiveDir, record.transcripts[0]!.path));
        assert.equal(bytes.toString("utf8"), transcriptOf(number));
        const attested = manifest.files.find((file) => file.path === record.transcripts[0]!.path);
        assert.deepEqual([attested?.size, attested?.sha256], [bytes.length, createHash("sha256").update(bytes).digest("hex")]);
      }
    } finally {
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
