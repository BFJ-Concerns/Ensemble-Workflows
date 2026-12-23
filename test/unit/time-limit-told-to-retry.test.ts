import assert from "node:assert/strict";
import test from "node:test";

import { EngineRegistry } from "../../src/engines.js";
import type { EngineAttemptResult, EngineTurnOptions, PreviousAttemptFailure } from "../../src/engines.js";
import { TurnTimeoutError } from "../../src/errors.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import type { EngineName } from "../../src/types.js";
import { ChainEngine } from "./chain-engine-fakes.js";

const LIMIT_MS = 90_000;
const result = (text: string, attemptFailure?: EngineAttemptResult["attemptFailure"]): EngineAttemptResult => ({
  text, deltaText: text, durationMs: 1, firstDeltaMs: 1, items: {}, tokenUsageEvents: [], ...(attemptFailure === undefined ? {} : { attemptFailure })
});

for (const [name, engine, first, expected] of [
  ["a turn stopped at the call's limit", "codex", async () => {
    throw new TurnTimeoutError("turn timed out", { kind: "turn", timeoutMs: LIMIT_MS, threadId: "t" });
  }, LIMIT_MS],
  ["a Claude turn Ensemble stopped waiting for", "claude", async () =>
    result("", { kind: "claude-poll-timeout", message: "worker did not complete" }), LIMIT_MS],
  ["a request the engine left unanswered", "codex", async () => {
    throw new TurnTimeoutError("turn/start timed out", { kind: "request", timeoutMs: 1_000, method: "turn/start" });
  }, undefined],
  ["any other failure", "claude", async () => result("", { kind: "claude-worker-lost", message: "gone" }), undefined]
] as ReadonlyArray<[string, EngineName, () => Promise<EngineAttemptResult>, number | undefined]>) {
  test(`the attempt after ${name} is ${expected === undefined ? "given no time limit as its cause" : "told the limit that ended it"}`, async () => {
    const told: Array<PreviousAttemptFailure | undefined> = [];
    class Listening extends ChainEngine {
      override createInvocation(prompt: string, options: EngineTurnOptions): ReturnType<ChainEngine["createInvocation"]> {
        const invocation = super.createInvocation(prompt, options);
        return { runAttempt: context => { told.push(context.previousFailure); return invocation.runAttempt(context); } };
      }
    }
    const runtime = new EnsembleRuntime({
      engines: new EngineRegistry([new Listening(engine, [first, async () => result("done")])]), cwd: "/fake/repo", defaultMaxAttempts: 2
    });
    try {
      assert.equal(await runtime.agent("go", { engine, timeoutMs: LIMIT_MS }), "done");
      assert.equal(told.length, 2);
      assert.ok(told[1] !== undefined);
      assert.equal(told[1].turnLimitMs, expected);
    } finally { await runtime.close(); }
  });
}
