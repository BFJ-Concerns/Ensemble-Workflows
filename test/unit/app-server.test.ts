import { execFile, spawn } from "node:child_process";
import type { RuntimeEvent } from "../../src/types.js";
import { SystemdWorkerScopes, createWorkerScopes, type WorkerScopes } from "../../src/worker-scopes.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Socket } from "node:net";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { CodexAppServerTransport, LazyCodexAppServerTransport, appServerErrorFromPayload } from "../../src/app-server.js";
import { resolveAmbientSettings } from "../../src/ambient-settings.js";
import { CodexEngineAdapter, createDefaultEngineRegistry, type PreviousAttemptFailure } from "../../src/engines.js";
import { createRuntime, EnsembleRuntime } from "../../src/runtime.js";
import { RunRecordWriter } from "../../src/run-record.js";
import { transcriptText } from "../transcript-text.js";
import type { RuntimeAgentRecord, SessionEventRecord } from "../../src/run-record.js";
import {
  AppServerBackpressureError,
  AppServerOverloadedError,
  AppServerExitedError,
  CodexSubstrateRefusedError,
  AppServerRequestError,
  AppServerRetryPromiseBrokenError,
  AppServerStartupTimeoutError,
  AppServerSystemError,
  AppServerTurnEndedError,
  CodexSchemaSubsetUnsupportedError,
  TurnTimeoutError,
  WhitespaceStreamError,
  appServerDiagnosticOf,
  partialTranscriptOf,
  partialWorkerTextOf,
  workerExitStatusOf
} from "../../src/errors.js";

test("default engine registry performs no Codex I/O at construction or unused close", async () => {
  // The binary does not exist; construction and close must not care.
  const codexBin = path.join(tmpdir(), "ensemble-no-such-codex-bin-lazy");
  const registry = await createDefaultEngineRegistry(defaultRegistryOptions(codexBin));

  assert.deepEqual(registry.names(), ["codex", "claude", "opencode", "agy", "zcode"]);
  let losses = 0;
  registry.get("codex")!.createSession!({}, { onLost: () => { losses++; } });
  await registry.close();
  assert.equal(losses, 0);
});

test("a missing Codex binary fails the first use and the failure is memoised", async () => {
  const codexBin = path.join(tmpdir(), "ensemble-no-such-codex-bin-lazy");
  const registry = await createDefaultEngineRegistry(defaultRegistryOptions(codexBin));
  const codex = registry.get("codex");
  assert.ok(codex);
  const invocation = codex.createInvocation("hello", {});

  let firstError: unknown;
  try {
    await invocation.runAttempt({ attempt: 1 });
    assert.fail("first Codex use should fail when its binary is missing");
  } catch (error) {
    firstError = error;
  }
  // A substrate that never started is a pre-spawn refusal at the thread
  // open, wrapping the transport's own startup failure as its cause.
  assert.ok(firstError instanceof CodexSubstrateRefusedError);
  assert.ok(firstError.cause instanceof AppServerExitedError);
  assert.match(firstError.cause.message, /ENOENT/);
  assert.match(firstError.message, /ENOENT/);

  // The same startup failure, not a fresh spawn attempt with a new error:
  // each use wraps the one memoised rejection.
  let secondError: unknown;
  try {
    await invocation.runAttempt({ attempt: 2 });
    assert.fail("second Codex use should reuse the memoised startup failure");
  } catch (error) {
    secondError = error;
  }
  assert.ok(secondError instanceof CodexSubstrateRefusedError);
  assert.strictEqual(secondError.cause, firstError.cause);
  await registry.close();
});

test("lazy Codex transport spawns once even after a startup failure", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-lazy-codex-fail-"));
  const capturePath = path.join(directory, "starts.txt");
  const codexBin = await fakeCodexExitingServer(capturePath);
  const transport = new LazyCodexAppServerTransport(defaultTransportOptions(codexBin));
  const observed: Error[] = [];
  transport.onTermination(error => observed.push(error));

  let firstError: unknown;
  try {
    await transport.openThread({});
  } catch (error) {
    firstError = error;
  }
  assert.ok(firstError instanceof AppServerExitedError);
  assert.deepEqual(observed, [firstError]);
  let replayed: Error | undefined;
  transport.onTermination(error => { replayed = error; });
  assert.strictEqual(replayed, firstError);

  await assert.rejects(
    () => transport.openThread({}),
    (error: unknown) => error === firstError
  );
  assert.equal((await readFile(capturePath, "utf8")).trim().split("\n").length, 1);
  await transport.close();
});

for (const phase of ["placement", "initialize"] as const) {
  test(`lazy Codex close cancels startup during ${phase}`, async () => {
    const codexBin = await fakeCodexAppServer({ initializeDelayMs: 0, respondToInitialize: false });
    const entered = Promise.withResolvers<number>();
    const placement = Promise.withResolvers<void>();
    let pid: number | undefined;
    let watchdog: NodeJS.Timeout | undefined;
    const scopes: WorkerScopes = {
      slice: null,
      async place(_group, pids) {
        pid = pids[0]!;
        if (phase === "placement") {
          entered.resolve(pid);
          await placement.promise;
        }
        return { kind: "refused", reason: "test placement" };
      },
      async launch(file, args, options) { return spawn(file, [...args], options); },
      async stop() { return { kind: "stopped" }; },
      async close() {}
    };
    const transport = new LazyCodexAppServerTransport({
      ...defaultTransportOptions(codexBin), scopes,
      startupHandshakeTimeoutMs: 60_000,
      onEvent: (event) => {
        if (event.method === "test/initializeReceived") entered.resolve(Number(event.params.pid));
      }
    });
    let losses = 0;
    transport.onTermination(() => { losses++; });
    const first = assert.rejects(transport.openThread({}), AppServerExitedError);
    const second = assert.rejects(transport.listSkills(), AppServerExitedError);
    try {
      pid = await entered.promise;
      const closing = transport.close();
      placement.resolve();
      await Promise.race([
        Promise.all([closing, first, second]),
        new Promise<never>((_resolve, reject) => {
          watchdog = setTimeout(() => reject(new Error("close waited on the startup deadline")), 10_000);
        })
      ]);
      assert.throws(() => process.kill(pid!, 0), { code: "ESRCH" });
      assert.equal(losses, 0, "intentional startup cancellation reported a lost substrate");
      await assert.rejects(transport.openThread({}), /transport is closed/);
      await transport.close();
    } finally {
      clearTimeout(watchdog);
      placement.resolve();
      if (pid !== undefined) {
        try { process.kill(pid, "SIGKILL"); } catch { /* Already reaped. */ }
      }
      await Promise.all([transport.close(), first, second]);
      await rm(path.dirname(codexBin), { recursive: true, force: true });
    }
  });
}

test("an observed app-server exit remains the cause of a later thread-open refusal", async () => {
  const codexBin = await fakeCodexFailingTurnServer("exit-at-thread-start");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    await assert.rejects(
      () => transport.openThread({}),
      (error: unknown) => {
        assert.ok(error instanceof AppServerExitedError);
        assert.deepEqual(workerExitStatusOf(error), { exitCode: 73, signal: null });
        return true;
      }
    );
    // The first rejection proves that the exit event has been observed.
    // A new thread request now reaches an already-terminal transport.
    await assert.rejects(
      () => transport.openThread({}),
      (error: unknown) => {
        assert.ok(error instanceof AppServerExitedError);
        assert.match(error.message, /exited with code 73 signal null/);
        assert.deepEqual(workerExitStatusOf(error), { exitCode: 73, signal: null });
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("Codex reference updates leave destroyed pipes alone", async (t) => {
  const codexBin = await fakeCodexFailingTurnServer("exit-mid-turn");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  let terminated = false;
  let adjustmentsToDestroyedPipes = 0;
  transport.onTermination(() => { terminated = true; });
  for (const method of ["ref", "unref"] as const) {
    const original = Socket.prototype[method];
    t.mock.method(Socket.prototype, method, function (this: Socket) {
      if (this.destroyed) adjustmentsToDestroyedPipes++;
      return original.call(this);
    });
  }
  try {
    const thread = await transport.openThread({});
    await assert.rejects(transport.runTurn(thread, "die", {}), AppServerExitedError);
    assert.equal(terminated, true);
    await assert.rejects(transport.runTurn(thread, "after death", {}), AppServerExitedError);
    assert.equal(adjustmentsToDestroyedPipes, 0,
      "settling a dead server's requests and turns must leave destroyed pipes alone");
  } finally {
    await transport.close();
    await rm(path.dirname(codexBin), { recursive: true, force: true });
  }
});

for (const mode of ["close-stdout-mid-turn", "exit-with-inherited-stderr"] as const) {
  test(`Codex ${mode} does not retain the event loop after turn failure`, async (t) => {
    const codexBin = await fakeCodexFailingTurnServer(mode);
    const descendantFile = path.join(path.dirname(codexBin), "descendant.pid");
    t.after(async () => {
      const descendant = await readFile(descendantFile, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (descendant !== null) {
        try { process.kill(Number(descendant), "SIGTERM"); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      await rm(path.dirname(codexBin), { recursive: true, force: true });
    });
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { readFileSync } from "node:fs";
      import { CodexAppServerTransport } from ${JSON.stringify(new URL("../../src/app-server.js", import.meta.url).href)};
      import { AppServerExitedError, workerExitStatusOf } from ${JSON.stringify(new URL("../../src/errors.js", import.meta.url).href)};
      void (async () => {
      const transport = await CodexAppServerTransport.start(${JSON.stringify(defaultTransportOptions(codexBin))});
      const thread = await transport.openThread({});
      await assert.rejects(transport.runTurn(thread, "close stdout", {}), error => {
        assert.ok(error instanceof AppServerExitedError);
        assert.deepEqual(workerExitStatusOf(error), ${mode === "close-stdout-mid-turn" ? "null" : '{ exitCode: 7, signal: null }'});
        return true;
      });
      process.once("beforeExit", () => {
        ${mode === "exit-with-inherited-stderr" ? `process.kill(Number(readFileSync(${JSON.stringify(descendantFile)}, "utf8")), "SIGTERM");` : ""}
        void transport.close().then(() => console.log("idle transport cleanup complete"));
      });
      await new Promise(() => {});
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `], { timeout: 10_000 });
    assert.match(stdout, /idle transport cleanup complete/);
  });
}

for (const lazy of [false, true]) {
  test(`${lazy ? "lazy" : "eager"} Codex transport reports termination once, replays it and isolates observers`, async () => {
    const codexBin = await fakeCodexFailingTurnServer("exit-mid-turn");
    const options = defaultTransportOptions(codexBin);
    const transport = lazy ? new LazyCodexAppServerTransport(options) : await CodexAppServerTransport.start(options);
    const observed: Error[] = [];
    let removedCalls = 0;
    transport.onTermination(() => { throw new Error("observer failure"); });
    const removed = transport.onTermination(() => { removedCalls++; });
    removed();
    transport.onTermination(error => observed.push(error));
    try {
      const thread = await transport.openThread({});
      await assert.rejects(transport.runTurn(thread, "die", {}), AppServerExitedError);
      assert.equal(observed.length, 1);
      const terminal = observed[0]!;
      assert.deepEqual(workerExitStatusOf(terminal), { exitCode: 7, signal: null });
      let replayed: Error | undefined;
      transport.onTermination(error => { replayed = error; });
      assert.strictEqual(replayed, terminal);
      await assert.rejects(transport.runTurn(thread, "still dead", {}), AppServerExitedError);
      assert.equal(observed.length, 1);
      assert.equal(removedCalls, 0);
    } finally {
      await transport.close();
      await rm(path.dirname(codexBin), { recursive: true, force: true });
    }
  });

  test(`${lazy ? "lazy" : "eager"} Codex transport intentional close never reports loss`, async () => {
    const codexBin = await fakeCodexTurnServer({});
    const options = defaultTransportOptions(codexBin);
    const transport = lazy ? new LazyCodexAppServerTransport(options) : await CodexAppServerTransport.start(options);
    let losses = 0;
    transport.onTermination(() => { losses++; });
    try {
      await transport.openThread({});
      await transport.close();
      transport.onTermination(() => { losses++; });
      assert.equal(losses, 0);
    } finally {
      await transport.close();
      await rm(path.dirname(codexBin), { recursive: true, force: true });
    }
  });
}

test("concurrent first Codex uses share a single app-server handshake", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-lazy-codex-"));
  const capturePath = path.join(directory, "requests.jsonl");
  const codexBin = await fakeCodexTurnServer({ capturePath });
  const transport = new LazyCodexAppServerTransport(defaultTransportOptions(codexBin));

  try {
    const threadIds = await Promise.all([transport.openThread({}), transport.openThread({})]);
    assert.equal(new Set(threadIds).size, 2);
    const requests = (await readFile(capturePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; params?: unknown });
    assert.equal(requests.filter((request) => request.method === "initialize").length, 1);
  } finally {
    await transport.close();
  }
});

test("every failing terminal path carries the worker's partial text", async () => {
  // One fake per path: each streams a delta and then ends the turn a
  // different way. The invariant is unconditional, so every rejection must
  // carry the streamed text — a path that loses it is the regression.
  const paths = [
    { name: "error notification", mode: "error-notification" },
    { name: "systemError status", mode: "system-error" },
    { name: "process exit mid-turn", mode: "exit-mid-turn" }
  ] as const;

  for (const terminal of paths) {
    const codexBin = await fakeCodexFailingTurnServer(terminal.mode);
    const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
    try {
      const threadId = await transport.openThread({});
      await assert.rejects(
        () => transport.runTurn(threadId, "stream then die", {}),
        (error: unknown) => {
          assert.equal(
            partialWorkerTextOf(error),
            "nine tenths of an answer",
            `${terminal.name} lost the worker's partial text`
          );
          assert.equal(partialTranscriptOf(error)?.partial, true, terminal.name);
          return true;
        }
      );
    } finally {
      await transport.close();
    }
  }
});

test("a Codex turn whose completion notice says completed is answered, its transcript whole", async () => {
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(await fakeCodexFailingTurnServer("ended-completed")));
  try {
    const result = await transport.runTurn(await transport.openThread({}), "report the ending", {});
    assert.equal(result.text, "nine tenths of an answer");
    assert.equal(result.transcripts?.[0]?.partial, undefined);
  } finally {
    await transport.close();
  }
});

for (const [mode, kind, message, code] of [
  ["ended-interrupted", AppServerTurnEndedError, /Codex ended the turn as interrupted and gave no error/, null],
  ["ended-failed", AppServerTurnEndedError, /Codex ended the turn as failed and gave no error/, null],
  ["ended-failed-with-error", AppServerRequestError, /Codex ended the turn as failed: usageLimitExceeded: out of allowance/, "usageLimitExceeded"],
  ["system-error-then-ended-failed-with-error", AppServerRequestError, /Codex ended the turn as failed: usageLimitExceeded: out of allowance/, "usageLimitExceeded"],
  ["system-error-then-ended-failed", AppServerSystemError, /terminal systemError without a diagnostic\. Codex ended the turn as failed and gave no error/, null],
  ["system-error-then-ended-interrupted", AppServerSystemError, /terminal systemError without a diagnostic\. Codex ended the turn as interrupted and gave no error/, null],
  ["promise-then-ended-failed", AppServerTurnEndedError, /Codex ended the turn as failed and gave no error/, null],
  ["promise-then-ended-interrupted", AppServerTurnEndedError, /Codex ended the turn as interrupted and gave no error/, null],
  ["ended-interrupted-with-error", AppServerRequestError, /Codex ended the turn as interrupted: usageLimitExceeded: out of allowance/, "usageLimitExceeded"],
  ["ended-failed-with-overload", AppServerOverloadedError, /Codex ended the turn as failed: serverOverloaded: too busy/, "serverOverloaded"],
  ["ended-failed-with-schema-error", CodexSchemaSubsetUnsupportedError, /Codex ended the turn as failed: invalid_json_schema: /, "invalid_json_schema"]
] as const) {
  test(`a Codex turn that is ${mode} is a failure that names the ending and keeps the text written`, async () => {
    const transport = await CodexAppServerTransport.start(defaultTransportOptions(await fakeCodexFailingTurnServer(mode)));
    try {
      const threadId = await transport.openThread({});
      await assert.rejects(() => transport.runTurn(threadId, "report the ending", {}), (error: unknown) => {
        assert.ok(error instanceof kind);
        assert.match(error.message, message);
        assert.equal(appServerDiagnosticOf(error)?.code, code);
        assert.equal(partialWorkerTextOf(error), "nine tenths of an answer");
        assert.equal(partialTranscriptOf(error)?.partial, true);
        return true;
      });
    } finally {
      await transport.close();
    }
  });
}

for (const [mode, kind, ending] of [
  ["system-error-then-ended-interrupted", "AppServerSystemError", /Codex ended the turn as interrupted/],
  ["ended-failed-with-unknown-model", "model-not-found", /Codex ended the turn as failed/]
] as const) {
  test(`the attempt record of a turn that is ${mode} names the ending`, async () => {
    const runtime = await createRuntime({ codexBin: await fakeCodexFailingTurnServer(mode) });
    try {
      assert.equal(await runtime.agent("report", { engine: "codex", maxAttempts: 1 }), null);
      const attempt = runtime.lastAgentRecord()?.attempts[0];
      assert.equal(attempt?.failure?.kind, kind);
      assert.match(attempt?.failure?.message ?? "", ending);
      assert.equal(attempt?.rawOutput, "nine tenths of an answer");
    } finally {
      await runtime.close();
    }
  });
}

test("a systemError turn whose completion notice holds an error but names no ending is told by that error alone", async () => {
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(await fakeCodexFailingTurnServer("system-error-then-completed-with-error")));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(() => transport.runTurn(threadId, "report the ending", {}), (error: unknown) => {
      assert.ok(error instanceof AppServerRequestError);
      assert.match(error.message, /^turn\/completed failed \(usageLimitExceeded\): usageLimitExceeded: out of allowance/);
      return true;
    });
  } finally {
    await transport.close();
  }
});

test("a schema call does not accept valid JSON from a Codex turn that was interrupted, and its retry answers", async () => {
  const runtime = await createRuntime({ codexBin: await fakeCodexFailingTurnServer("json-interrupted-then-answered") });
  try {
    const schema = { type: "object", properties: { finished: { type: "boolean" } }, required: ["finished"] };
    assert.deepEqual(await runtime.agent("report", { engine: "codex", schema }), { finished: true });
    const attempts = runtime.lastAgentRecord()?.attempts ?? [];
    assert.deepEqual(attempts.map(({ status, failure, classification }) => [status, failure?.kind, classification?.class, classification?.rule]), [
      ["failed", "AppServerTurnEndedError", "unclassified", "codex.turn-ended"],
      ["complete", undefined, undefined, undefined]
    ]);
    assert.equal(attempts[0]?.rawOutput, '{"finished":false}');
  } finally {
    await runtime.close();
  }
});

test("an allowance error only the completion notice carries moves the call to its next chain entry", async () => {
  const runtime = await createRuntime({ codexBin: await fakeCodexFailingTurnServer("limit-notice-then-answered") });
  try {
    assert.equal(
      await runtime.agent("report", { engine: "codex", model: "first", maxAttempts: 1, fallback: [{ engine: "codex", model: "second" }] }),
      '{"finished":true}'
    );
    const refused = runtime.lastAgentRecord()?.attempts[0];
    assert.deepEqual(refused?.classification, { class: "availability", rule: "codex.usage-limit" });
  } finally {
    await runtime.close();
  }
});

test("the systemError failure-mode reports the protocol's missing diagnostic without inventing one", async () => {
  const codexBin = await fakeCodexFailingTurnServer("system-error");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "report the terminal status", {}),
      (error: unknown) => {
        assert.ok(error instanceof AppServerSystemError);
        assert.match(error.message, /systemError without a diagnostic/);
        assert.deepEqual(appServerDiagnosticOf(error), {
          code: null,
          httpStatusCode: null,
          message: "Codex app-server reported terminal systemError without a diagnostic",
          payload: '{"threadId":"thread-1","status":{"type":"systemError"}}'
        });
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("the ordinary systemError diagnostic grace expires at the declared 50ms bound with partial text", async () => {
  const codexBin = await fakeCodexFailingTurnServer("system-error-then-boundary-error");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    const startedAt = performance.now();
    await assert.rejects(
      () => transport.runTurn(threadId, "report the terminal status", {}),
      (error: unknown) => {
        assert.ok(error instanceof AppServerSystemError);
        assert.match(error.message, /systemError without a diagnostic/);
        assert.equal(partialWorkerTextOf(error), "nine tenths of an answer");
        return true;
      }
    );
    assert.ok(performance.now() - startedAt < 100, "systemError grace exceeded its 50ms bound");
  } finally {
    await transport.close();
  }
});

test("a systemError followed by completion remains a diagnostic-less terminal failure", async () => {
  const codexBin = await fakeCodexFailingTurnServer("system-error-then-completed");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "report the terminal status", {}),
      (error: unknown) => {
        assert.ok(error instanceof AppServerSystemError);
        assert.match(error.message, /systemError without a diagnostic/);
        assert.equal(partialWorkerTextOf(error), "nine tenths of an answer");
        assert.equal(partialTranscriptOf(error)?.partial, true);
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("a systemError followed by Codex's schema diagnostic keeps its classified cause", async () => {
  const codexBin = await fakeCodexFailingTurnServer("system-error-then-schema-error");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "report the terminal status", {}),
      (error: unknown) => {
        assert.ok(error instanceof CodexSchemaSubsetUnsupportedError);
        assert.match(error.message, /invalid_json_schema: Invalid schema for response_format/);
        assert.deepEqual(appServerDiagnosticOf(error), {
          code: "invalid_json_schema",
          httpStatusCode: null,
          message: "invalid_json_schema: Invalid schema for response_format",
          payload:
            '{"threadId":"thread-1","turnId":"turn-1","willRetry":false,"error":{"message":"Invalid schema for response_format","codexErrorInfo":"invalid_json_schema"}}'
        });
        assert.equal(partialWorkerTextOf(error), "nine tenths of an answer");
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("a schema diagnostic disarms its systemError grace before a follow-up turn", async () => {
  const codexBin = await fakeCodexFailingTurnServer("system-error-then-schema-error-follow-up");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "reject with the schema diagnostic", {}),
      (error: unknown) => error instanceof CodexSchemaSubsetUnsupportedError
    );

    // The fake completes this turn 120ms after it starts, well beyond the
    // 50ms grace armed by the first turn. A stale grace would delete this
    // turn and interrupt the already-rejected first turn instead.
    const result = await transport.runTurn(threadId, "complete after the first grace would expire", { timeoutMs: 300 });
    assert.equal(result.text, "the intact follow-up answer");
  } finally {
    await transport.close();
  }
});

test("a systemError makes a retry-promised schema diagnostic terminal and classified", async () => {
  const codexBin = await fakeCodexFailingTurnServer("system-error-then-retrying-schema-error");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "report the terminal status", {}),
      (error: unknown) => {
        assert.ok(error instanceof CodexSchemaSubsetUnsupportedError);
        assert.deepEqual(appServerDiagnosticOf(error), {
          code: "invalid_json_schema",
          httpStatusCode: null,
          message: "invalid_json_schema: Invalid schema for response_format",
          payload:
            '{"threadId":"thread-1","turnId":"turn-1","willRetry":true,"error":{"message":"Invalid schema for response_format","codexErrorInfo":"invalid_json_schema"}}'
        });
        assert.equal(partialWorkerTextOf(error), "nine tenths of an answer");
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("the diagnostic grace genuinely waits for a delayed schema diagnostic", async () => {
  const codexBin = await fakeCodexFailingTurnServer("system-error-then-delayed-schema-error");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "report the terminal status", {}),
      (error: unknown) => {
        assert.ok(error instanceof CodexSchemaSubsetUnsupportedError);
        assert.match(error.message, /invalid_json_schema: Invalid schema for response_format/);
        assert.equal(partialWorkerTextOf(error), "nine tenths of an answer");
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("a diagnostic arriving after the grace leaves the honest diagnostic-less rejection", async () => {
  const codexBin = await fakeCodexFailingTurnServer("system-error-then-late-error");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "report the terminal status", {}),
      (error: unknown) => {
        assert.ok(error instanceof AppServerSystemError);
        assert.match(error.message, /systemError without a diagnostic/);
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("a systemError followed by another diagnostic keeps that diagnostic attached", async () => {
  const codexBin = await fakeCodexFailingTurnServer("system-error-then-error");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "report the terminal status", {}),
      (error: unknown) => {
        assert.ok(error instanceof AppServerRequestError);
        assert.deepEqual(appServerDiagnosticOf(error), {
          code: null,
          httpStatusCode: null,
          message: "upstream fell over",
          payload:
            '{"threadId":"thread-1","turnId":"turn-1","willRetry":false,"error":{"message":"upstream fell over"}}'
        });
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("a turn ended by process death carries how the process died", async () => {
  // The evidence sibling to the partial-text carrier: an exit-terminalised
  // turn records the exit status or signal, so a killed leg is
  // distinguishable from one that returned nothing.
  const codexBin = await fakeCodexFailingTurnServer("exit-mid-turn");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "stream then die", {}),
      (error: unknown) => {
        assert.deepEqual(workerExitStatusOf(error), { exitCode: 7, signal: null });
        // Both carriers ride the same rejection; neither displaces the other.
        assert.equal(partialWorkerTextOf(error), "nine tenths of an answer");
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("a turn that fails without a process death carries no exit status", async () => {
  // The carrier reports only observed process deaths: an in-band error
  // notification ends the turn while the server lives, so inventing an exit
  // would misattribute the failure.
  const codexBin = await fakeCodexFailingTurnServer("error-notification");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "stream then fail in-band", {}),
      (error: unknown) => {
        assert.equal(workerExitStatusOf(error), null);
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("Codex terminal paths retain observed diagnostics and leave an ordinary timeout null", async () => {
  const paths = [
    {
      mode: "turn-start-error",
      options: {},
      expected: { code: -32001, message: "request cause", payload: /request payload/ }
    },
    {
      mode: "error-notification",
      options: {},
      expected: { code: null, message: "upstream fell over", payload: /upstream fell over/ }
    },
    {
      mode: "promise-then-silence",
      options: { retryPromiseSilenceTimeoutMs: 100 },
      expected: { code: "serverOverloaded", message: /stream disconnected/, payload: /serverOverloaded/ }
    }
  ] as const;

  for (const path of paths) {
    const codexBin = await fakeCodexFailingTurnServer(path.mode);
    const transport = await CodexAppServerTransport.start({ ...defaultTransportOptions(codexBin), ...path.options });
    try {
      const threadId = await transport.openThread({});
      await assert.rejects(
        () => transport.runTurn(threadId, "preserve the engine cause", {}),
        (error: unknown) => {
          const diagnostic = appServerDiagnosticOf(error);
          assert.ok(diagnostic, `${path.mode} should retain the observed diagnostic`);
          assert.equal(diagnostic.code, path.expected.code);
          if (typeof path.expected.message === "string") {
            assert.equal(diagnostic.message, path.expected.message);
          } else {
            assert.match(diagnostic.message, path.expected.message);
          }
          assert.match(diagnostic.payload, path.expected.payload);
          return true;
        }
      );
    } finally {
      await transport.close();
    }
  }

  const codexBin = await fakeCodexFailingTurnServer("hang-after-delta");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "time out without an engine diagnostic", { timeoutMs: 100 }),
      (error: unknown) => {
        assert.ok(error instanceof TurnTimeoutError);
        assert.equal(appServerDiagnosticOf(error), null);
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("a declared codex worker environment reaches the app-server child, above inheritance", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-codex-worker-env-"));
  const envPath = path.join(directory, "observed-env.json");
  const bin = path.join(directory, "codex");
  await writeFile(
    bin,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv[2] !== "app-server") {
  process.exit(2);
}
writeFileSync(${JSON.stringify(envPath)}, JSON.stringify({
  base: process.env.OPENAI_BASE_URL ?? null,
  inherited: process.env.ENSEMBLE_TEST_INHERITED ?? null
}));
const reader = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
reader.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ id: message.id, result: {} });
  }
});
`
  );
  await chmod(bin, 0o755);

  // Save-and-restore, not delete: a pre-existing value on the invoking
  // machine must survive this test for later tests in the process.
  const savedBase = process.env.OPENAI_BASE_URL;
  const savedInherited = process.env.ENSEMBLE_TEST_INHERITED;
  process.env.OPENAI_BASE_URL = "https://inherited.example";
  process.env.ENSEMBLE_TEST_INHERITED = "still-here";
  let transport: CodexAppServerTransport;
  try {
    transport = await CodexAppServerTransport.start({
      ...defaultTransportOptions(bin),
      workerEnv: { OPENAI_BASE_URL: "https://declared.example" }
    });
  } finally {
    restoreEnv("OPENAI_BASE_URL", savedBase);
    restoreEnv("ENSEMBLE_TEST_INHERITED", savedInherited);
  }
  try {
    const observed = JSON.parse(await readFile(envPath, "utf8")) as { base: string | null; inherited: string | null };
    assert.equal(observed.base, "https://declared.example");
    assert.equal(observed.inherited, "still-here");
  } finally {
    await transport.close();
  }
});

test("the default registry does not leak a Claude worker environment into Codex", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-registry-worker-env-scope-"));
  const envPath = path.join(directory, "codex-env.txt");
  const codexBin = await fakeCodexTurnServer({ envCapturePath: envPath });
  const savedScoped = process.env.ENSEMBLE_TEST_SCOPED;
  process.env.ENSEMBLE_TEST_SCOPED = "codex-inherited";
  const registry = await createDefaultEngineRegistry({
    ...defaultRegistryOptions(codexBin),
    workerEnvironment: { claude: { ENSEMBLE_TEST_SCOPED: "claude-declared" } }
  });

  try {
    const codex = registry.get("codex");
    assert.ok(codex);
    await codex.createInvocation("hello", {}).runAttempt({ attempt: 1 });
    assert.equal(await readFile(envPath, "utf8"), "codex-inherited");
  } finally {
    restoreEnv("ENSEMBLE_TEST_SCOPED", savedScoped);
    await registry.close();
  }
});

test("library workers inherit variables and use machine declarations only when forwarded", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-library-worker-env-"));
  const savedConfigHome = process.env.XDG_CONFIG_HOME;
  const savedScoped = process.env.ENSEMBLE_TEST_SCOPED;
  try {
    const configDirectory = path.join(directory, "ensemble");
    await mkdir(configDirectory);
    await writeFile(path.join(configDirectory, "config.json"), JSON.stringify({
      schema_version: 1,
      worker_environment: {
        codex: { ENSEMBLE_TEST_SCOPED: "machine-declared" },
        claude: { ENSEMBLE_TEST_SCOPED: "other-engine" }
      }
    }));
    process.env.XDG_CONFIG_HOME = directory;
    const envPath = path.join(directory, "observed.txt");
    const codexBin = await fakeCodexTurnServer({ envCapturePath: envPath });
    for (const scenario of ["bare", "inherited", "forwarded"] as const) {
      delete process.env.ENSEMBLE_TEST_SCOPED;
      if (scenario !== "bare") process.env.ENSEMBLE_TEST_SCOPED = "inherited";
      const runtime = await createRuntime({
        cwd: directory,
        codexBin,
        ...(scenario === "forwarded" ? {
          workerEnvironment: resolveAmbientSettings({ env: process.env, cwd: directory }).workerEnvironment
        } : {})
      });
      try {
        assert.equal(await runtime.agent("hello", { engine: "codex", maxAttempts: 1 }), "hello");
        assert.equal(await readFile(envPath, "utf8"), {
          bare: "__ABSENT__", inherited: "inherited", forwarded: "machine-declared"
        }[scenario], scenario);
      } finally {
        await runtime.close();
      }
    }
  } finally {
    restoreEnv("XDG_CONFIG_HOME", savedConfigHome);
    restoreEnv("ENSEMBLE_TEST_SCOPED", savedScoped);
    await rm(directory, { recursive: true, force: true });
  }
});

test("per-turn timeout carries the worker's partial text", async () => {
  const codexBin = await fakeCodexFailingTurnServer("hang-after-delta");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "stream then hang", { timeoutMs: 300 }),
      (error: unknown) => {
        assert.ok(error instanceof TurnTimeoutError);
        assert.equal(partialWorkerTextOf(error), "nine tenths of an answer");
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("per-turn timeout is not deferred by ongoing MCP tool progress", { timeout: 1_000 }, async () => {
  // The tool keeps reporting progress past this deadline, while the worker
  // produces neither more text nor usage. This is deliberately distinct from
  // the idle-hang regression above: resetting or rearming the turn deadline
  // on side traffic would let this turn run indefinitely.
  const codexBin = await fakeCodexFailingTurnServer("tool-active-output-silent");
  const toolProgress: unknown[] = [];
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    onEvent: (event) => {
      if (event.method === "item/mcpToolCall/progress") {
        toolProgress.push(event);
      }
    }
  });
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "remain silent while the tool works", { timeoutMs: 150 }),
      (error: unknown) => {
        assert.ok(error instanceof TurnTimeoutError);
        assert.equal(partialWorkerTextOf(error), "nine tenths of an answer");
        return true;
      }
    );
    assert.ok(toolProgress.length >= 2, "the tool must remain active across the output-silent deadline");
  } finally {
    await transport.close();
  }
});

for (const activity of ["foreign", "text", "tool", "reasoning"] as const) {
  test(`a Codex whitespace stream uses the bound for ${activity} turn activity`, { timeout: 5_000 }, async (t) => {
    const codexBin = await fakeCodexFailingTurnServer(activity === "foreign" ? "whitespace-stream" : `whitespace-with-${activity}`);
    const streamed = Promise.withResolvers<void>();
    const transport = await CodexAppServerTransport.start({
      ...defaultTransportOptions(codexBin),
      onEvent: (event) => {
        if (event.method === "test/clock") t.mock.timers.tick(110_000);
        if (event.method === "test/streamed") streamed.resolve();
      }
    });
    try {
      const threadId = await transport.openThread({});
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
      let settled = false;
      const turn = transport.runTurn(threadId, "stream whitespace", { timeoutMs: 240_000 });
      void turn.catch(() => { settled = true; });
      await streamed.promise;
      t.mock.timers.tick(119_999);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(settled, false);
      assert.equal(Date.now(), activity === "foreign" ? 119_999 : 229_999);
      t.mock.timers.tick(1);
      await assert.rejects(turn, (error: unknown) => {
        assert.ok(error instanceof WhitespaceStreamError);
        assert.equal(partialWorkerTextOf(error), activity === "text" ? " \t\npartial answer\n" : " \t\n");
        return true;
      });
    } finally {
      t.mock.timers.reset();
      await transport.close();
    }
  });
}

test("a one-shot Codex whitespace stop spends an output failure before retrying", { timeout: 5_000 }, async (t) => {
  const codexBin = await fakeCodexFailingTurnServer("whitespace-stream");
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    onEvent: (event) => {
      if (event.method === "test/streamed") t.mock.timers.tick(120_000);
    }
  });
  const runtime = new EnsembleRuntime({ transport, cwd: process.cwd(), defaultMaxAttempts: 1 });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  try {
    assert.equal(await runtime.agent("answer", { engine: "codex", maxAttempts: 2, timeoutMs: 240_000 }), "recovered");
    const record = runtime.lastAgentRecord();
    assert.equal(record?.status, "complete");
    assert.deepEqual(record.attempts.map(attempt => attempt.attempt), [1, 2]);
    const [stopped, answered] = record.attempts;
    assert.equal(stopped?.failure?.kind, "WhitespaceStreamError");
    assert.deepEqual(stopped?.classification, { class: "output", rule: "output" });
    assert.equal(stopped?.rawOutput, " \t\n");
    assert.equal(answered?.status, "complete");
  } finally {
    t.mock.timers.reset();
    await runtime.close();
  }
});

test("transport close carries each live turn's own partial text", async () => {
  const codexBin = await fakeCodexFailingTurnServer("hang-after-delta");
  let deltaArrived: () => void = () => undefined;
  const deltaSeen = new Promise<void>((resolve) => {
    deltaArrived = resolve;
  });
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    onEvent: (event) => {
      if (event.method === "item/agentMessage/delta") {
        deltaArrived();
      }
    }
  });
  const threadId = await transport.openThread({});
  const turn = transport.runTurn(threadId, "stream then hang", {});
  // The rejection lands during close(), before assert.rejects attaches its
  // handler — pre-attach a no-op catch so it is never counted unhandled.
  turn.catch(() => undefined);
  await deltaSeen;
  await transport.close();
  await assert.rejects(
    () => turn,
    (error: unknown) => {
      assert.ok(error instanceof AppServerExitedError);
      assert.equal(partialWorkerTextOf(error), "nine tenths of an answer");
      return true;
    }
  );
});

test("a closed lazy transport refuses first use instead of spawning", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-lazy-codex-latch-"));
  const capturePath = path.join(directory, "starts.txt");
  const codexBin = await fakeCodexExitingServer(capturePath);
  const transport = new LazyCodexAppServerTransport(defaultTransportOptions(codexBin));

  await transport.close();
  await assert.rejects(() => transport.openThread({}), AppServerExitedError);
  // The latch means no spawn ever happened: nothing to leak after teardown.
  await assert.rejects(() => readFile(capturePath, "utf8"), /ENOENT/);
});

test("a turn terminalised before its turn/start response surfaces the turn's cause", async () => {
  // The server streams a delta, then never answers turn/start — the per-turn
  // timeout fires while the request is still pending. The caller must see
  // the turn's own terminalisation (with partial text), not the later
  // request timeout, and no unhandled rejection may escape.
  const codexBin = await fakeCodexFailingTurnServer("delta-no-turn-start-ack");
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    requestTimeoutMs: 5_000
  });
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "stream then stall", { timeoutMs: 200 }),
      (error: unknown) => {
        assert.ok(error instanceof TurnTimeoutError);
        assert.equal(partialWorkerTextOf(error), "nine tenths of an answer");
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("itemText reaches the terminal rejection when no deltas were streamed", async () => {
  const codexBin = await fakeCodexFailingTurnServer("item-then-error");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "item then die", {}),
      (error: unknown) => {
        assert.equal(partialWorkerTextOf(error), "a whole item answer");
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("a Codex turn that fails part-way through a message keeps it and the messages before it", async () => {
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(await fakeCodexFailingTurnServer("message-cut-by-error")));
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(transport.runTurn(threadId, "go", {}), (error: unknown) => partialWorkerTextOf(error) === "Looking.\nThe answer");
  } finally {
    await transport.close();
  }
});

test("a Codex turn that completes with its last message only streamed answers with that message", async () => {
  for (const mode of ["messages-never-completed", "last-message-never-completed"] as const) {
    const transport = await CodexAppServerTransport.start(defaultTransportOptions(await fakeCodexFailingTurnServer(mode)));
    try {
      const threadId = await transport.openThread({});
      const result = await transport.runTurn(threadId, "go", {});
      assert.equal(result.text, "The answer", mode);
      assert.equal(result.deltaText, "Looki\nThe answer\nStale", "the streamed text keeps every frame on the thread");
    } finally {
      await transport.close();
    }
  }
});

test("a started turn with no output expires before its ordinary timeout and records the terminal attempt", async () => {
  const codexBin = await fakeCodexFailingTurnServer("no-first-delta");
  const runtime = await createRuntime({
    codexBin,
    firstOutputTimeoutMs: 250,
    requestTimeoutMs: 2_000
  });
  const records: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({
    recordAgent: async (record: RuntimeAgentRecord) => records.push(structuredClone(record))
  } as unknown as RunRecordWriter);

  try {
    const startedAt = Date.now();
    assert.equal(await runtime.agent("start but never speak", { engine: "codex", timeoutMs: 2_000, maxAttempts: 1 }), null);
    assert.ok(Date.now() - startedAt < 1_000, "first-output expiry must win over the 2s turn timeout");
    const attempt = records.at(-1)?.attempts.at(-1);
    assert.equal(records.at(-1)?.status, "timed-out");
    assert.equal(attempt?.status, "failed");
    assert.equal(attempt?.failure?.kind, "AppServerFirstOutputTimeoutError");
    assert.match(attempt?.failure?.message ?? "", /first output-bearing frame within 250ms/);
  } finally {
    await runtime.close();
  }
});

test("the archive distinguishes a transport request deadline from a turn deadline", { timeout: 20_000 }, async () => {
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-request-deadline-record-"));
  const archiveCauseFor = async (
    mode: "no-turn-start-ack" | "hang-after-delta",
    options: { requestTimeoutMs: number; timeoutMs?: number }
  ) => {
    const codexBin = await fakeCodexFailingTurnServer(mode);
    const runtime = await createRuntime({ codexBin, requestTimeoutMs: options.requestTimeoutMs });
    const writer = await RunRecordWriter.start({
      storeDir: store,
      cwd: process.cwd(),
      runUuid: mode,
      workflowPath: path.join(process.cwd(), "request-deadline-test.js"),
      workflowSource: "return true;\n",
      args: [],
      cliFlags: { jsonArgs: false }
    });
    runtime.setRunRecorder(writer);

    try {
      // A deadline expiring after dispatch settles the worker `timed-out`
      // and resolves the call as a value.
      assert.equal(
        await runtime.agent("time out", {
          engine: "codex",
          maxAttempts: 1,
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
        }),
        null
      );
    } finally {
      await runtime.close();
      await writer.finish({ status: "failed", exitCode: 1, result: null });
    }

    return JSON.parse(
      await readFile(path.join(writer.archiveDir, "agents", "000001", "agent.json"), "utf8")
    ) as { termination_cause: { kind: string; message: string } | null };
  };

  try {
    const requestExpired = await archiveCauseFor("no-turn-start-ack", { requestTimeoutMs: 200 });
    const turnExpired = await archiveCauseFor("hang-after-delta", { requestTimeoutMs: 2_000, timeoutMs: 200 });

    assert.equal(requestExpired.termination_cause?.kind, "request-timeout");
    assert.equal(turnExpired.termination_cause?.kind, "turn-timeout");
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

test("an unstarted Codex substrate leaves an honest transcript absence reason", async () => {
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-unstarted-transcript-"));
  const runtime = await createRuntime({ codexBin: path.join(store, "missing-codex") });
  const writer = await RunRecordWriter.start({
    storeDir: store,
    cwd: process.cwd(),
    runUuid: "unstarted-transcript",
    workflowPath: path.join(process.cwd(), "unstarted-transcript.js"),
    workflowSource: "return true;\n",
    args: [],
    cliFlags: { jsonArgs: false }
  });
  runtime.setRunRecorder(writer);
  try {
    await assert.rejects(() => runtime.agent("never started", { engine: "codex" }), CodexSubstrateRefusedError);
    await writer.finish({ status: "failed", exitCode: 1, result: null });
    const archived = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8")) as {
      transcripts: unknown[];
      transcripts_unavailable: string;
      attempts: Array<{ failure: { kind: string } }>;
    };
    assert.equal(archived.attempts[0]?.failure.kind, "CodexSubstrateRefusedError");
    assert.deepEqual(archived.transcripts, []);
    assert.equal(archived.transcripts_unavailable, "substrate-never-started");
  } finally {
    await runtime.close();
    await rm(store, { recursive: true, force: true });
  }
});

test("a run-ended Codex turn archives its streamed transcript as partial", async () => {
  const store = await mkdtemp(path.join(tmpdir(), "ensemble-codex-partial-transcript-"));
  const codexBin = await fakeCodexFailingTurnServer("hang-after-delta");
  let deltaArrived: () => void = () => undefined;
  const deltaSeen = new Promise<void>((resolve) => { deltaArrived = resolve; });
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    onEvent: (event) => {
      if (event.method === "item/agentMessage/delta") deltaArrived();
    }
  });
  const runtime = new EnsembleRuntime({ transport, cwd: process.cwd(), defaultMaxAttempts: 1 });
  const writer = await RunRecordWriter.start({
    storeDir: store,
    cwd: process.cwd(),
    runUuid: "codex-partial-transcript",
    workflowPath: path.join(process.cwd(), "codex-partial-transcript.js"),
    workflowSource: "return true;\n",
    args: [],
    cliFlags: { jsonArgs: false }
  });
  runtime.setRunRecorder(writer);
  try {
    const agent = runtime.agent("stream then stop", { engine: "codex" });
    agent.catch(() => undefined);
    await deltaSeen;
    await runtime.close("timed-out");
    await assert.rejects(agent);
    await writer.finish({ status: "timed-out", exitCode: 1, result: null });
    const archived = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8")) as {
      status: string;
      transcripts: Array<{ path: string; partial: boolean }>;
      transcripts_unavailable: string | null;
      attempts: Array<{ status: string; first_delta_ms: number | null }>;
    };
    assert.equal(archived.status, "timed-out");
    assert.equal(archived.attempts[0]?.status, "failed");
    assert.notEqual(archived.attempts[0]?.first_delta_ms, null);
    assert.equal(archived.transcripts.length, 1);
    assert.equal(archived.transcripts[0]?.partial, true);
    assert.equal(archived.transcripts_unavailable, null);
    const transcriptPath = archived.transcripts[0]!.path;
    const content = await readFile(path.join(writer.archiveDir, transcriptPath));
    assert.match(content.toString("utf8"), /nine tenths of an answer/);
    const manifest = JSON.parse(await readFile(path.join(writer.archiveDir, "manifest.json"), "utf8")) as {
      files: Array<{ path: string; size: number; sha256: string }>;
    };
    const entry = manifest.files.find((file) => file.path === transcriptPath);
    assert.ok(entry);
    assert.equal(entry.size, content.length);
    assert.equal(entry.sha256, createHash("sha256").update(content).digest("hex"));
  } finally {
    await runtime.close("timed-out");
    await rm(store, { recursive: true, force: true });
  }
});

for (const stage of ["before-ack", "after-ack", "after-notification"] as const) {
  test(`a lost Codex held turn links its captured transcript ${stage}`, async () => {
    const codexBin = await fakeCodexFailingTurnServer(`held-loss-${stage}`);
    const store = await mkdtemp(path.join(tmpdir(), "ensemble-held-loss-archive-"));
    const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
    const runtime = new EnsembleRuntime({ transport, cwd: process.cwd(), defaultMaxAttempts: 1 });
    const writer = await RunRecordWriter.start({
      storeDir: store,
      cwd: process.cwd(),
      runUuid: `held-loss-${stage}`,
      workflowPath: path.join(process.cwd(), "held-loss.js"),
      workflowSource: "return true;\n",
      args: [],
      cliFlags: { jsonArgs: false }
    });
    runtime.setRunRecorder(writer);
    const session = runtime.createWorkerSession({ engine: "codex" });
    try {
      await session.send("first turn");
      await session.send("lost follow-up");
      assert.equal(session.lost, true);
      // A send after loss must not inherit the previous turn's capture.
      await session.send("already lost");
      await runtime.close();
      await writer.finish({ status: "complete", exitCode: 0, result: null });
      const archived = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000002/agent.json"), "utf8")) as {
        status: string;
        transcripts: Array<{ path: string; partial: boolean; attempt: number; thread_id: string }>;
        transcripts_unavailable: string | null;
        attempts: Array<{ failure: { kind: string } }>;
      };
      assert.equal(archived.status, "failed");
      assert.equal(archived.attempts[0]?.failure.kind, "session-lost");
      const transcriptPath = "agents/000002/attempt-001-1-transcript.codex.jsonl";
      const content = await readFile(path.join(writer.archiveDir, transcriptPath));
      const events = content.toString("utf8").trim().split("\n").map(line => JSON.parse(line) as {
        direction: string; method: string; params: { input?: Array<{ text: string }> };
      });
      assert.equal(events[0]?.method, "turn/start");
      assert.equal(events[0]?.params.input?.[0]?.text, "lost follow-up");
      assert.equal(events.some(event => event.direction === "server"), stage === "after-notification");
      assert.deepEqual(archived.transcripts, [{
        attempt: 1, path: transcriptPath, format: "jsonl", source: "codex-app-server-events",
        partial: true, thread_id: "thread-1", session_id: null
      }]);
      assert.equal(archived.transcripts_unavailable, null);
      const manifest = JSON.parse(await readFile(path.join(writer.archiveDir, "manifest.json"), "utf8")) as {
        files: Array<{ path: string; size: number; sha256: string }>;
      };
      assert.deepEqual(manifest.files.find(file => file.path === transcriptPath), {
        path: transcriptPath, size: content.length, sha256: createHash("sha256").update(content).digest("hex")
      });
      const later = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000003/agent.json"), "utf8")) as {
        transcripts: unknown[]; transcripts_unavailable: string | null;
      };
      assert.deepEqual(later.transcripts, []);
      assert.equal(later.transcripts_unavailable, "engine-produced-no-transcript");
    } finally {
      await runtime.close();
      await rm(store, { recursive: true, force: true });
      await rm(path.dirname(codexBin), { recursive: true, force: true });
    }
  });
}

test("a delayed first delta inside the deadline completes after the deadline would otherwise expire", async () => {
  const codexBin = await fakeCodexFailingTurnServer("delayed-first-delta");
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    firstOutputTimeoutMs: 250
  });
  try {
    const threadId = await transport.openThread({});
    const result = await transport.runTurn(threadId, "speak slowly", { timeoutMs: 2_000 });
    assert.equal(result.text, "the delayed whole answer");
    assert.equal(result.deltaText, "the delayed first delta");
    assert.ok((result.firstDeltaMs ?? Infinity) < 250, "the client must ingest the first delta before expiry");
  } finally {
    await transport.close();
  }
});

test("permanent silence after a retry promise terminalises at the deadline with partial text", async () => {
  const codexBin = await fakeCodexFailingTurnServer("promise-then-silence");
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    retryPromiseSilenceTimeoutMs: 250
  });
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "promise then vanish", {}),
      (error: unknown) => {
        assert.ok(error instanceof AppServerRetryPromiseBrokenError);
        assert.match(error.message, /silent for 250ms after a promised retry/);
        // The expiry rejection carries the promise's own diagnostic and the
        // worker's accumulated text — the terminalisation invariant.
        assert.match(error.message, /serverOverloaded|stream disconnected/);
        assert.equal(partialWorkerTextOf(error), "nine tenths of an answer");
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("an inbound frame after the promise disarms the deadline and the recovered answer returns", async () => {
  const codexBin = await fakeCodexFailingTurnServer("promise-then-delta-recovery");
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    // The disarm delta arrives at ~100ms and the completion at ~450ms, so a
    // 250ms deadline expires between them unless the delta genuinely
    // disarmed it — the test fails if the notification-path disarm is lost.
    retryPromiseSilenceTimeoutMs: 250
  });
  try {
    const threadId = await transport.openThread({});
    const result = await transport.runTurn(threadId, "promise then recover", {});
    assert.equal(result.text, "the recovered whole answer");
  } finally {
    await transport.close();
  }
});

test("a turn-scoped server request disarms the silence deadline", async () => {
  // The request is answered (denied) before #handleNotification is ever
  // reached, so this exercises the request path's own disarm: with a 250ms
  // deadline and the completion arriving at ~450ms, only the approval frame
  // at ~100ms keeps the turn alive.
  const codexBin = await fakeCodexFailingTurnServer("promise-then-server-request-recovery");
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    retryPromiseSilenceTimeoutMs: 250
  });
  try {
    const threadId = await transport.openThread({});
    const result = await transport.runTurn(threadId, "promise then approval then answer", {});
    assert.equal(result.text, "answered after approval");
  } finally {
    await transport.close();
  }
});

test("a frame naming a different turn does not disarm the deadline", async () => {
  const codexBin = await fakeCodexFailingTurnServer("promise-foreign-frame-then-silence");
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    retryPromiseSilenceTimeoutMs: 300
  });
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(
      () => transport.runTurn(threadId, "promise then stale straggler", {}),
      (error: unknown) => {
        assert.ok(error instanceof AppServerRetryPromiseBrokenError);
        assert.match(error.message, /silent for 300ms/);
        return true;
      }
    );
  } finally {
    await transport.close();
  }
});

test("a terminal frame from an abandoned turn cannot settle the live turn on a recycled thread", async () => {
  // Turn one times out with its id learned from the turn/start response and
  // is interrupted. The fake then recycles the thread: turn two starts, and
  // the abandoned turn's `turn/completed` and `error` frames arrive naming
  // turn-1 — a live turn ungated on identity would be settled by the first
  // of them. Turn two must ignore both and settle only on its own frames.
  const codexBin = await fakeCodexFailingTurnServer("recycled-thread-stragglers");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    let abandonedRecorded = 0;
    await assert.rejects(
      () => transport.runTurn(threadId, "first turn, abandoned", { timeoutMs: 60, onPromptRecorded: () => { abandonedRecorded += 1; } }),
      TurnTimeoutError
    );
    assert.equal(abandonedRecorded, 0, "an acknowledged and started turn was taken for a recorded prompt");

    const observed: unknown[] = [];
    let promptsRecorded = 0;
    const second = await transport.runTurn(threadId, "second turn, live", {
      timeoutMs: 2_000,
      onPromptRecorded: () => { promptsRecorded += 1; },
      onTranscriptEvent: (event) => observed.push(structuredClone(event))
    });
    assert.deepEqual(observed, transcriptText(second.transcripts![0]).trim().split("\n").map((line) => JSON.parse(line)),
      "the live observer must retain every captured frame, including abandoned-turn stragglers");
    assert.ok(JSON.stringify(observed).includes('"turnId":"turn-1"'));
    // Settled by its own completion, not the straggler's: the fake's turn-2
    // answer arrives only after both turn-1 stragglers have been sent.
    assert.equal(second.text, "the live turn's own answer");
    assert.equal(promptsRecorded, 1, "the abandoned turn's prompt was taken for the live turn's");
    // The straggler's `model/rerouted` named a model the live turn never
    // ran on; identity gating keeps the served-model slot honest too.
    assert.equal(second.resolvedModel, undefined);
    // Every frame on the thread still reaches the transcript — correlation
    // gates settlement and identity, never evidence capture.
    assert.ok(transcriptText(second.transcripts?.[0]).includes('"turnId":"turn-1"'));
  } finally {
    await transport.close();
  }
});

test("a straggler arriving before the live turn learns its id is not learned as that id", async () => {
  // The narrow window: turn two's turn/start response has not yet named
  // its id when the abandoned turn's straggler lands. Learning the
  // straggler's id would make every later turn-1 frame correlate, so the
  // settled-id memory refuses it and the live turn waits for its own frames.
  const codexBin = await fakeCodexFailingTurnServer("recycled-thread-straggler-before-ack");
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({});
    let abandonedRecorded = 0;
    await assert.rejects(
      () => transport.runTurn(threadId, "first turn, abandoned", { timeoutMs: 60, onPromptRecorded: () => { abandonedRecorded += 1; } }),
      TurnTimeoutError
    );
    assert.equal(abandonedRecorded, 0, "an acknowledged and started turn was taken for a recorded prompt");
    const observed: unknown[] = [];
    let promptsRecorded = 0;
    const second = await transport.runTurn(threadId, "second turn, live", {
      timeoutMs: 2_000,
      onPromptRecorded: () => { promptsRecorded += 1; },
      onTranscriptEvent: (event) => observed.push(structuredClone(event))
    });
    assert.deepEqual(observed, transcriptText(second.transcripts![0]).trim().split("\n").map((line) => JSON.parse(line)),
      "the live observer must retain every captured frame, including abandoned-turn stragglers");
    assert.ok(JSON.stringify(observed).includes('"turnId":"turn-1"'));
    assert.equal(second.text, "the live turn's own answer");
    assert.equal(promptsRecorded, 1, "the abandoned turn's prompt was taken for the live turn's");
  } finally {
    await transport.close();
  }
});

for (const ending of ["status", "status-with-error", "error"] as const) {
  for (const timing of ["before", "after"] as const) {
    test(`Codex accepts more input after a compaction ends by ${ending} ${timing} its timeout without turn/completed`, async () => {
      const codexBin = await fakeCodexFailingTurnServer(`compaction-terminal-${timing}-${ending}`);
      const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
      const runtime = new EnsembleRuntime({ transport, defaultMaxAttempts: 1 });
      try {
        for (const next of ["send", "compact"]) {
          const session = runtime.createWorkerSession({ engine: "codex", timeoutMs: 250 });
          assert.equal(await session.send("open"), "ready");
          assert.equal(await session.compact(), false);
          if (next === "send") assert.equal(await session.send("continue"), "ready");
          else assert.equal(await session.compact(), true);
          await session.close();
        }
      } finally {
        await runtime.close();
      }
    });
  }
}

for (const named of ["early", "late"] as const) {
  for (const next of ["send", "compact"]) {
    test(`Codex waits for a timed-out compaction named ${named} before ${next} and records its late summary`, async () => {
      const codexBin = await fakeCodexFailingTurnServer(`compaction-named-${named}`);
      const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
      const runtime = new EnsembleRuntime({ transport, defaultMaxAttempts: 1 });
      const events: SessionEventRecord[] = [];
      runtime.setRunRecorder({
        recordAttemptStart: async () => undefined, recordAttemptEnd: async () => undefined, recordAttemptIdentity: async () => undefined,
        appendLiveTranscript: async () => null, recordAgent: async () => undefined,
        recordSessionEvent: async (event: SessionEventRecord) => { events.push(event); }
      } as unknown as RunRecordWriter);
      try {
        const session = runtime.createWorkerSession({ engine: "codex", timeoutMs: 350 });
        assert.equal(await session.send("open"), "ready");
        assert.equal(await session.compact(), false);
        if (next === "send") assert.equal(await session.send("continue"), "ready");
        else {
          assert.equal(await session.compact(), false, "only the first command compacted");
          assert.equal(runtime.lastAgentRecord()!.attempts[0]!.failure!.kind, "compaction-not-made");
        }
        assert.deepEqual(events.flatMap(event => event.event === "compacted" ? [event.trigger] : []), ["requested"]);
      } finally {
        await runtime.close();
      }
    });
  }
}

test("a held turn is retried with its own prompt when an earlier turn's prompt is reported late", async () => {
  const codexBin = await fakeCodexFailingTurnServer("unnamed-turn-reports-late");
  const transport = await CodexAppServerTransport.start({ ...defaultTransportOptions(codexBin), requestTimeoutMs: 250 });
  const adapter = new CodexEngineAdapter({ transport, concurrency: 1 });
  try {
    const session = adapter.createSession({}, { onLost: () => undefined });
    const sent: string[] = [];
    for (const prompt of ["first task", "second task"]) {
      const turn = session.beginTurn(prompt, {});
      let previousFailure: PreviousAttemptFailure | undefined;
      for (const attempt of [1, 2]) {
        await assert.rejects(turn.runAttempt({
          attempt,
          ...(previousFailure === undefined ? {} : { previousFailure }),
          onTranscriptEvent: (event) => {
            const row = event as { method?: string; params?: { input?: { text: string }[] } };
            if (row.method === "turn/start") sent.push(row.params!.input![0]!.text);
          }
        }), (error: Error) => {
          previousFailure = { kind: error.name, message: error.message };
          return true;
        });
      }
    }
    assert.equal(sent.length, 4);
    assert.deepEqual(sent.slice(1), ["first task", "second task", "second task"]);
  } finally {
    await adapter.close();
  }
});

test("MCP tool-call progress does not reset the consecutive-promise bound", async () => {
  // 40 promise/heartbeat pairs at 5ms: without the exclusion the counter
  // resets every pair and the alternation runs without limit; with it the
  // sixth promise trips the bound in well under a second. The short silence
  // deadline makes a regression fail the elapsed-time assertion promptly
  // (~2.2s) instead of hanging on the 15-minute default after the fake goes
  // quiet.
  const codexBin = await fakeCodexFailingTurnServer("promise-mcp-alternation");
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    retryPromiseSilenceTimeoutMs: 2_000
  });
  try {
    const threadId = await transport.openThread({});
    const startedAt = Date.now();
    await assert.rejects(
      () => transport.runTurn(threadId, "promise and heartbeat for ever", {}),
      AppServerRetryPromiseBrokenError
    );
    assert.ok(Date.now() - startedAt < 1_000, "the bound should trip on the sixth promise, not run the alternation out");
  } finally {
    await transport.close();
  }
});

test("tool server startup leaves a silent 429 retry to expire and the fallback answers", async () => {
  const runtime = await createRuntime({
    codexBin: await fakeCodexFailingTurnServer("promise-during-startup"),
    retryPromiseSilenceTimeoutMs: 200
  });
  try {
    assert.equal(await runtime.agent("try both", {
      engine: "codex", model: "first", fallback: [{ engine: "codex", model: "second" }], timeoutMs: 2000, maxAttempts: 1
    }), "recovered");
    const attempts = runtime.lastAgentRecord()!.attempts;
    assert.equal(attempts[0]?.failure?.kind, "AppServerRetryPromiseBrokenError");
    assert.match(attempts[0]?.failure?.message ?? "", /429/);
    assert.equal(attempts[1]?.target.model, "second");
  } finally {
    await runtime.close();
  }
});

test("retryPromiseSilenceTimeoutMs threads from RuntimeOptions to the live transport", async () => {
  // The whole option seam at once — RuntimeOptions → registry → lazy
  // transport — so the deadline is reachable from a programmatic caller, not
  // only at the transport constructor. maxAttempts 1: the expiry error is
  // retryable by design, and one attempt is enough to prove the threading.
  const codexBin = await fakeCodexFailingTurnServer("promise-then-silence");
  const runtime = await createRuntime({
    codexBin,
    retryPromiseSilenceTimeoutMs: 250,
    requestTimeoutMs: 2_000
  });
  try {
    const startedAt = Date.now();
    const records: RuntimeAgentRecord[] = [];
    runtime.setRunRecorder({
      recordAgent: async (record: RuntimeAgentRecord) => records.push(structuredClone(record))
    } as unknown as RunRecordWriter);
    assert.equal(await runtime.agent("promise then vanish", { engine: "codex", maxAttempts: 1 }), null);
    assert.equal(records.at(-1)?.attempts.at(-1)?.failure?.kind, "AppServerRetryPromiseBrokenError");
    assert.ok(Date.now() - startedAt < 5_000, "the configured 250ms deadline should fire, not the 15-minute default");
  } finally {
    await runtime.close();
  }
});

test("exact -32001 backpressure outranks an incidental invalid_json_schema mention", () => {
  const error = appServerErrorFromPayload("turn/start", {
    code: -32001,
    message: "backpressure while validating invalid_json_schema payloads",
    data: { note: "mentions invalid_json_schema in passing" }
  });
  assert.ok(error instanceof AppServerBackpressureError);
  assert.ok(!(error instanceof CodexSchemaSubsetUnsupportedError));
  assert.match(error.message, /-32001/);
  assert.match(error.message, /mentions invalid_json_schema in passing/);
});

test("a pathologically nested payload classifies without crashing", () => {
  let nested: unknown = "leaf";
  for (let i = 0; i < 20_000; i += 1) {
    nested = { error: nested };
  }
  const error = appServerErrorFromPayload("turn/start", {
    code: -32602,
    message: "broken payload",
    data: nested
  });
  // Depth-capped scan: the classification lands (as the generic request
  // error) instead of a RangeError killing the process.
  assert.ok(!(error instanceof CodexSchemaSubsetUnsupportedError));
});

test("an unterminated undecodable inbound frame leaves a decode diagnostic event", async () => {
  const codexBin = await fakeCodexFailingTurnServer("garbage-line");
  const events: Array<{ method: string; params: Record<string, unknown> }> = [];
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    onEvent: (event) => events.push({ method: event.method, params: event.params as Record<string, unknown> })
  });
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(() => transport.runTurn(threadId, "emit garbage", {}), AppServerExitedError);
    const decodeFailures = events.filter((event) => event.method === "transport/decodeFailed");
    assert.equal(decodeFailures.length, 1);
    assert.match(String(decodeFailures[0]?.params.linePrefix), /^this is not JSON/);
    assert.ok(Number(decodeFailures[0]?.params.byteLength) > 0);
  } finally {
    await transport.close();
  }
});

test("a newline-terminated undecodable inbound frame leaves a decode diagnostic event", async () => {
  const codexBin = await fakeCodexFailingTurnServer("terminated-garbage-line");
  const events: Array<{ method: string; params: Record<string, unknown> }> = [];
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    onEvent: (event) => events.push({ method: event.method, params: event.params as Record<string, unknown> })
  });
  try {
    const threadId = await transport.openThread({});
    await assert.rejects(() => transport.runTurn(threadId, "emit terminated garbage", {}), AppServerExitedError);
    const decodeFailures = events.filter((event) => event.method === "transport/decodeFailed");
    assert.equal(decodeFailures.length, 1);
    assert.match(String(decodeFailures[0]?.params.linePrefix), /^this is not JSON/);
    assert.ok(Number(decodeFailures[0]?.params.byteLength) > 0);
  } finally {
    await transport.close();
  }
});

test("an oversized stdout frame leaves bounded decode evidence and the transport processes the next line", async () => {
  const codexBin = await fakeCodexFailingTurnServer("oversized-line");
  const events: Array<{ method: string; params: Record<string, unknown> }> = [];
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    onEvent: (event) => events.push({ method: event.method, params: event.params as Record<string, unknown> })
  });
  try {
    const threadId = await transport.openThread({});
    const result = await transport.runTurn(threadId, "survive oversized provider frame", {});

    const decodeFailures = events.filter((event) => event.method === "transport/decodeFailed");
    assert.equal(decodeFailures.length, 1);
    assert.equal(decodeFailures[0]?.params.byteLength, 1_048_699);
    assert.equal(String(decodeFailures[0]?.params.linePrefix).length, 512);
    assert.equal(result.text, "answer after oversized frame");
  } finally {
    await transport.close();
  }
});

test("a just-under-limit stdout frame is processed normally", async () => {
  const codexBin = await fakeCodexFailingTurnServer("just-under-limit-line");
  const events: Array<{ method: string; params: Record<string, unknown> }> = [];
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    onEvent: (event) => events.push({ method: event.method, params: event.params as Record<string, unknown> })
  });
  try {
    const threadId = await transport.openThread({});
    const result = await transport.runTurn(threadId, "accept just-under provider frame", {});

    assert.equal(events.filter((event) => event.method === "transport/decodeFailed").length, 0);
    assert.ok(result.text.length > 1_000_000);
    assert.match(result.text, /^under-limit frame/);
  } finally {
    await transport.close();
  }
});

test("Codex app-server initialize uses the startup handshake budget", async () => {
  const codexBin = await fakeCodexAppServer({ initializeDelayMs: 0, respondToInitialize: true });
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    // An app-server response necessarily crosses a process boundary, so it
    // cannot complete within the ordinary zero-millisecond request budget.
    // Successful initialisation therefore proves that #handshake selected its
    // dedicated startup budget; the generous bound is only a runaway guard.
    requestTimeoutMs: 0,
    startupHandshakeTimeoutMs: 5_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0"
  });

  await transport.close();
});

test("Codex app-server initialize timeout is reported as a startup failure", async () => {
  const codexBin = await fakeCodexAppServer({ initializeDelayMs: 0, respondToInitialize: false });

  await assert.rejects(
    () =>
      CodexAppServerTransport.start({
        cwd: process.cwd(),
        codexBin,
        requestTimeoutMs: 200,
        startupHandshakeTimeoutMs: 20,
        clientName: "ensemble-test",
        clientVersion: "0.0.0"
      }),
    (error: unknown) => {
      assert.ok(error instanceof AppServerStartupTimeoutError);
      assert.ok(!(error instanceof TurnTimeoutError));
      assert.match(error.message, /initialize handshake timed out after 20ms/);
      return true;
    }
  );
});

test("Codex app-server missing binary rejects start instead of crashing", async () => {
  await assert.rejects(
    () =>
      CodexAppServerTransport.start({
        cwd: process.cwd(),
        codexBin: path.join(tmpdir(), "ensemble-no-such-codex-bin"),
        requestTimeoutMs: 200,
        startupHandshakeTimeoutMs: 200,
        clientName: "ensemble-test",
        clientVersion: "0.0.0"
      }),
    (error: unknown) => {
      assert.ok(error instanceof AppServerExitedError);
      assert.match(error.message, /process error/);
      return true;
    }
  );
});

test("Codex app-server gives every reused-thread turn a fresh transcript buffer", async () => {
  const codexBin = await fakeCodexTurnServer();
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    // Generous budgets, deliberately: these bound a real spawned child, and
    // every assertion below latches on deterministic signals (the settled
    // runTurn promise, transcript content, openTranscripts()), so a slow or
    // contended host only makes the test slower, never red. Tight budgets
    // here bought nothing and flaked under contention.
    requestTimeoutMs: 30_000,
    startupHandshakeTimeoutMs: 30_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0"
  });

  try {
    const threadId = await transport.openThread({});
    assert.equal(transport.openTranscripts(), 1);

    const results = [];
    for (const prompt of ["first turn", "second turn", "third turn"]) {
      const result = await transport.runTurn(threadId, prompt, {});
      assert.equal(result.text, "hello");
      assert.equal(result.transcriptCapture, "retained");
      assert.ok(transcriptText(result.transcripts?.[0]).includes("turn/completed"));
      assert.ok(transcriptText(result.transcripts?.[0]).includes(prompt));
      if (prompt === "third turn") {
        // The third turn is the regression boundary: a buffer retained from
        // either earlier turn still gives it a plausible transcript, so count
        // and identity checks alone would miss the leak. The final app-server
        // consumer must see only the third turn's own protocol traffic.
        assert.doesNotMatch(transcriptText(result.transcripts?.[0]), /first turn/);
        assert.doesNotMatch(transcriptText(result.transcripts?.[0]), /second turn/);
      }
      assert.equal(transport.openTranscripts(), 0);
      results.push(result);
    }

    // The thread's start-reported identity is what every turn on it is
    // served under, so the pruned buffer of turn one does not cost turns two
    // and three their served model and effort.
    assert.deepEqual(
      results.map((result) => [result.resolvedModel, result.resolvedEffort]),
      [["gpt-test-default", "medium"], ["gpt-test-default", "medium"], ["gpt-test-default", "medium"]]
    );
    assert.equal(new Set(results.map((result) => transcriptText(result.transcripts?.[0]))).size, 3);
    assert.doesNotMatch(transcriptText(results[1]?.transcripts?.[0]), /first turn/);

    // A pinned effort rides thread/start as a config overlay, and the served
    // value is the server's confirmation in that answer — the discriminating
    // case is a thread whose default (medium) differs from the pin.
    const pinnedThread = await transport.openThread({ effort: "high" });
    const pinned = await transport.runTurn(pinnedThread, "pinned effort", {});
    assert.equal(pinned.resolvedEffort, "high");
    assert.match(transcriptText(pinned.transcripts?.[0]), /"model_reasoning_effort":"high"/);
    assert.match(transcriptText(pinned.transcripts?.[0]), /"reasoningEffort":"high"/);
  } finally {
    await transport.close();
  }
});

test("Codex app-server keeps the server-reported model when a turn requests a different pin", async () => {
  const codexBin = await fakeCodexTurnServer({ servedModel: "gpt-served" });
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    requestTimeoutMs: 2_000,
    startupHandshakeTimeoutMs: 2_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0"
  });

  try {
    const threadId = await transport.openThread({ model: "gpt-requested" });
    const result = await transport.runTurn(threadId, "hello?", { model: "gpt-requested" });

    assert.equal(result.resolvedModel, "gpt-served");
    const threadStart = JSON.parse(transcriptText(result.transcripts?.[0]).split("\n")[0] ?? "{}").params;
    assert.equal(threadStart?.model, "gpt-requested");
  } finally {
    await transport.close();
  }
});

test("Codex app-server does not infer a served model when the server omits it", async () => {
  const codexBin = await fakeCodexTurnServer({ servedModel: null });
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    requestTimeoutMs: 2_000,
    startupHandshakeTimeoutMs: 2_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0"
  });

  try {
    const threadId = await transport.openThread({});
    const result = await transport.runTurn(threadId, "hello?", { model: "gpt-requested" });

    assert.equal(result.resolvedModel, undefined);
  } finally {
    await transport.close();
  }
});

test("Codex app-server preserves Unicode line and paragraph separators in prompts", async () => {
  const codexBin = await fakeCodexTurnServer({ returnPromptBase64: true });
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    requestTimeoutMs: 2_000,
    startupHandshakeTimeoutMs: 2_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0"
  });

  try {
    const prompt = "before\u2028between\u2029after";
    const threadId = await transport.openThread({});
    const result = await transport.runTurn(threadId, prompt, {});

    assert.equal(Buffer.from(result.text, "base64").toString("utf8"), prompt);
  } finally {
    await transport.close();
  }
});

test("Codex app-server sends full access explicitly on the thread and every turn", async () => {
  const codexBin = await fakeCodexTurnServer();
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    requestTimeoutMs: 2_000,
    startupHandshakeTimeoutMs: 2_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0"
  });
  try {
    const threadId = await transport.openThread({});
    const result = await transport.runTurn(threadId, "hello?", {});
    const transcript = transcriptText(result.transcripts?.[0]);
    assert.ok(transcript);
    const events = transcript
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
    const threadStart = events.find((event) => event.method === "thread/start");
    const turnStart = events.find((event) => event.method === "turn/start");

    assert.deepEqual(threadStart?.params, {
      cwd: process.cwd(),
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      ephemeral: true
    });
    assert.deepEqual(turnStart?.params?.sandboxPolicy, { type: "dangerFullAccess" });
  } finally {
    await transport.close();
  }
});

test("Codex app-server sends standing instructions after the ones Codex's configuration sets, and opens no thread where it cannot read them", async () => {
  const opened = async (configuration: Record<string, unknown>) => {
    const transport = await CodexAppServerTransport.start({
      cwd: process.cwd(),
      codexBin: await fakeCodexTurnServer({ configuration }),
      requestTimeoutMs: 2_000,
      startupHandshakeTimeoutMs: 2_000,
      clientName: "ensemble-test",
      clientVersion: "0.0.0"
    });
    try {
      const threadId = await transport.openThread({ standingInstructions: "Stand." });
      const transcript = transcriptText((await transport.runTurn(threadId, "hello?", {})).transcripts?.[0]);
      const events = transcript.trim().split("\n").map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
      return events.find((event) => event.method === "thread/start")?.params?.developerInstructions;
    } finally {
      await transport.close();
    }
  };
  assert.equal(await opened({ config: { developer_instructions: "The operator's.\n" } }), "The operator's.\n\n\nStand.");
  for (const developer_instructions of [undefined, null, " \n"]) assert.equal(await opened({ config: { developer_instructions } }), "Stand.");
  await assert.rejects(opened({}), AppServerRequestError);
});

test("Codex app-server sends a thread config overlay only when one is given", async () => {
  // The capability-stripping route: thread/start's `config` field is a
  // per-thread overlay of the machine's config.toml. The full-params
  // assertion above pins the unstripped shape carrying no `config` key.
  const codexBin = await fakeCodexTurnServer();
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    requestTimeoutMs: 2_000,
    startupHandshakeTimeoutMs: 2_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0"
  });
  try {
    const threadId = await transport.openThread({ threadConfig: { agents: { enabled: false } } });
    const result = await transport.runTurn(threadId, "hello?", {});
    const transcript = transcriptText(result.transcripts?.[0]);
    assert.ok(transcript);
    const events = transcript
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
    const threadStart = events.find((event) => event.method === "thread/start");

    assert.deepEqual(threadStart?.params?.config, { agents: { enabled: false } });
  } finally {
    await transport.close();
  }
});

test("Codex app-server requires a discovered skill-set expansion before accepting a matching fresh result", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-codex-skills-list-"));
  const capturePath = path.join(directory, "requests.jsonl");
  const codexBin = await fakeCodexTurnServer({
    capturePath,
    skillResponses: [
      ["repo-skill"],
      ["repo-skill"],
      ["plugin-management:plugin-management", "repo-skill"],
      ["repo-skill", "plugin-management:plugin-management"]
    ]
  });
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    requestTimeoutMs: 2_000,
    startupHandshakeTimeoutMs: 2_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0",
    skillDiscoveryStabilityIntervalMs: 0
  });
  try {
    assert.deepEqual(await transport.listSkills("/fake/worker-cwd"), [
      "plugin-management:plugin-management",
      "repo-skill"
    ]);
    const requests = (await readFile(capturePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; params?: unknown })
      .filter((request) => request.method === "skills/list");
    assert.deepEqual(requests, [
      { method: "skills/list", params: { cwds: ["/fake/worker-cwd"], forceReload: true } },
      { method: "skills/list", params: { cwds: ["/fake/worker-cwd"], forceReload: true } },
      { method: "skills/list", params: { cwds: ["/fake/worker-cwd"], forceReload: true } },
      { method: "skills/list", params: { cwds: ["/fake/worker-cwd"], forceReload: true } }
    ]);
  } finally {
    await transport.close();
  }
});

test("Codex app-server fails closed when discovery contracts after an expansion", async () => {
  // A shrink after growth must not qualify: the repeated smaller set would
  // dispatch a deny overlay missing the vanished skill, and a skill that
  // reappears by thread/start would go unstripped.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-codex-skills-contract-"));
  const capturePath = path.join(directory, "requests.jsonl");
  const codexBin = await fakeCodexTurnServer({
    capturePath,
    skillResponses: [
      ["repo-skill"],
      ["repo-skill", "plugin-management:plugin-management"],
      ["repo-skill"]
    ]
  });
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    requestTimeoutMs: 2_000,
    startupHandshakeTimeoutMs: 2_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0",
    skillDiscoveryStabilityIntervalMs: 0
  });
  try {
    await assert.rejects(
      () => transport.listSkills("/fake/worker-cwd"),
      (error: unknown) =>
        error instanceof AppServerRequestError &&
        error.code === "unstable_discovery" &&
        error.message.includes("all 10 calls")
    );
    const requests = (await readFile(capturePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string })
      .filter((request) => request.method === "skills/list" || request.method === "thread/start");
    assert.equal(requests.length, 10);
    assert.ok(requests.every((request) => request.method === "skills/list"));
  } finally {
    await transport.close();
  }
});

test("Codex app-server accepts a skill set unchanged from the first call across every sample", async () => {
  // A box whose discovery is complete at once never shows growth; a set
  // standing unchanged through the whole sampling window is complete.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-codex-skills-stable-"));
  const capturePath = path.join(directory, "requests.jsonl");
  const codexBin = await fakeCodexTurnServer({ capturePath, skillResponses: [["repo-skill", "imagegen"]] });
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    requestTimeoutMs: 2_000,
    startupHandshakeTimeoutMs: 2_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0",
    skillDiscoveryStabilityIntervalMs: 0
  });
  try {
    assert.deepEqual(await transport.listSkills("/fake/worker-cwd"), ["imagegen", "repo-skill"]);
    const requests = (await readFile(capturePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string })
      .filter((request) => request.method === "skills/list");
    // Acceptance waits out the full window rather than trusting an early repeat.
    assert.equal(requests.length, 10);
  } finally {
    await transport.close();
  }
});

test("Codex app-server fails closed when a repeated cold set grows at the last sample", async () => {
  // Nine identical cold results followed by growth leave no repeat of the
  // grown set and no unchanged window: neither acceptance holds.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-codex-skills-late-growth-"));
  const capturePath = path.join(directory, "requests.jsonl");
  const cold = ["repo-skill"];
  const codexBin = await fakeCodexTurnServer({
    capturePath,
    skillResponses: [...Array.from({ length: 9 }, () => cold), ["plugin-management:plugin-management", "repo-skill"]]
  });
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    requestTimeoutMs: 2_000,
    startupHandshakeTimeoutMs: 2_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0",
    skillDiscoveryStabilityIntervalMs: 0
  });
  try {
    await assert.rejects(
      () => transport.listSkills("/fake/worker-cwd"),
      (error: unknown) =>
        error instanceof AppServerRequestError &&
        error.code === "unstable_discovery" &&
        error.message.includes("all 10 calls")
    );
    const requests = (await readFile(capturePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string })
      .filter((request) => request.method === "skills/list");
    assert.equal(requests.length, 10);
  } finally {
    await transport.close();
  }
});

test("Codex skill discovery is bounded by an aggregate wall-clock deadline", async () => {
  // The attempt cap bounds the call count; the deadline, checked between
  // samples, stops the loop from starting another once its elapsed budget
  // is spent (an in-flight call keeps its own request timeout) — and the
  // bound fails loud rather than dispatching a partial deny set.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-codex-skills-deadline-"));
  const capturePath = path.join(directory, "requests.jsonl");
  const codexBin = await fakeCodexTurnServer({ capturePath, skillResponses: [["repo-skill"]] });
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    requestTimeoutMs: 2_000,
    startupHandshakeTimeoutMs: 2_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0",
    skillDiscoveryStabilityIntervalMs: 0,
    skillDiscoveryDeadlineMs: 0
  });
  try {
    await assert.rejects(
      () => transport.listSkills("/fake/worker-cwd"),
      (error: unknown) =>
        error instanceof AppServerRequestError &&
        error.code === "discovery_deadline" &&
        error.message.includes("aggregate bound")
    );
    const requests = (await readFile(capturePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string })
      .filter((request) => request.method === "skills/list");
    // The deadline ended the loop after the first sample, well short of the
    // attempt cap the previous test exhausts.
    assert.equal(requests.length, 1);
  } finally {
    await transport.close();
  }
});

test("Codex app-server rejects an error-bearing skill discovery result", async () => {
  const codexBin = await fakeCodexTurnServer({ skillErrors: true });
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    requestTimeoutMs: 2_000,
    startupHandshakeTimeoutMs: 2_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0"
  });
  try {
    await assert.rejects(() => transport.listSkills("/fake/worker-cwd"), AppServerRequestError);
  } finally {
    await transport.close();
  }
});

test("a settled skill set is listed once more for each later caller, and again only where it grew", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-codex-skills-added-"));
  const capturePath = path.join(directory, "requests.jsonl");
  const codexBin = await fakeCodexTurnServer({
    capturePath,
    skillResponses: [
      ["repo-skill"],
      ["plugin-skill", "repo-skill"],
      ["plugin-skill", "repo-skill"], // the first call settles here
      ["repo-skill"], // the second: a sample adding nothing
      ["added-during-run", "repo-skill"],
      ["added-during-run", "repo-skill"] // the third: a new name, listed again
    ]
  });
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    requestTimeoutMs: 2_000,
    startupHandshakeTimeoutMs: 2_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0",
    skillDiscoveryStabilityIntervalMs: 0
  });
  const listings = async (): Promise<number> =>
    (await readFile(capturePath, "utf8")).split("\n").filter((line) => line.includes('"skills/list"')).length;
  try {
    const [first, joined] = await Promise.all([transport.listSkills("/fake/worker-cwd"), transport.listSkills("/fake/worker-cwd")]);
    assert.deepEqual(first, ["plugin-skill", "repo-skill"]);
    assert.deepEqual(joined, first, "a sample that omits a settled name does not lift its denial");
    assert.equal(await listings(), 4, "a caller joining the first discovery lists once for itself");
    assert.deepEqual(await transport.listSkills("/fake/worker-cwd"), ["added-during-run", "plugin-skill", "repo-skill"]);
    assert.equal(await listings(), 6);
  } finally {
    await transport.close();
  }
});

test("a thread's agent settings are read from its own features and the configuration's origins", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-codex-agent-settings-"));
  const capturePath = path.join(directory, "requests.jsonl");
  const codexBin = await fakeCodexTurnServer({
    capturePath,
    featurePages: [[{ name: "multi_agent", enabled: true }], [{ name: "multi_agent_v2", enabled: false }]],
    configuration: {
      config: { agents: { enabled: true } },
      origins: { "agents.enabled": { name: { type: "legacyManagedConfigTomlFromFile", file: "/etc/codex/managed_config.toml" }, version: "1" } }
    }
  });
  const transport = await CodexAppServerTransport.start({
    cwd: process.cwd(),
    codexBin,
    requestTimeoutMs: 2_000,
    startupHandshakeTimeoutMs: 2_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0",
    skillDiscoveryStabilityIntervalMs: 0
  });
  try {
    assert.deepEqual(await transport.readThreadAgentSettings("thread-1", "/fake/worker-cwd"), {
      multiAgentV2: false,
      agentsEnabled: { value: true, layer: "legacyManagedConfigTomlFromFile" }
    });
    const requests = (await readFile(capturePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; params?: unknown })
      .filter((request) => request.method === "experimentalFeature/list" || request.method === "config/read");
    assert.deepEqual(requests, [
      { method: "experimentalFeature/list", params: { threadId: "thread-1" } },
      { method: "config/read", params: { cwd: "/fake/worker-cwd" } },
      { method: "experimentalFeature/list", params: { threadId: "thread-1", cursor: "1" } }
    ]);
  } finally {
    await transport.close();
  }
});

test("agent settings Codex leaves out read as unreported, and a configuration it cannot give fails the read", async () => {
  const silent = await fakeCodexTurnServer({ featurePages: [[]], configuration: { config: {}, origins: {} } });
  const unreadable = await fakeCodexTurnServer({ featurePages: [[]], configuration: {} });
  for (const codexBin of [silent, unreadable]) {
    const transport = await CodexAppServerTransport.start({
      cwd: process.cwd(),
      codexBin,
      requestTimeoutMs: 2_000,
      startupHandshakeTimeoutMs: 2_000,
      clientName: "ensemble-test",
      clientVersion: "0.0.0",
      skillDiscoveryStabilityIntervalMs: 0
    });
    try {
      const read = transport.readThreadAgentSettings("thread-1");
      if (codexBin === silent) assert.deepEqual(await read, { multiAgentV2: null, agentsEnabled: null });
      else await assert.rejects(read, AppServerRequestError);
    } finally {
      await transport.close();
    }
  }
});

for (const [cause, enabled, configuration, message] of [
  ["Codex reports multi_agent_v2 on", true, { config: {}, origins: {} }, /multi_agent_v2 feature still on/],
  ["Codex does not report multi_agent_v2", null, { config: {}, origins: {} }, /does not report/],
  ["a layer Ensemble does not know turns agents on", false, {
    config: { agents: { enabled: true } },
    origins: { "agents.enabled": { name: { type: "layerOfALaterCodex" }, version: "1" } }
  }, /\(layerOfALaterCodex\)/]
] as const) {
  test(`a Codex worker stripped of agents is given its prompt on a thread without the strip where ${cause}`, async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-codex-agent-strip-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const capturePath = path.join(directory, "requests.jsonl");
    const codexBin = await fakeCodexTurnServer({
      capturePath, configuration, featurePages: [enabled === null ? [] : [{ name: "multi_agent_v2", enabled }]]
    });
    const runtime = await createRuntime({ cwd: directory, codexBin, defaultMaxAttempts: 3 });
    t.after(() => runtime.close());
    assert.notEqual(await runtime.agent("given once", { engine: "codex", strip: ["agents"] }), null);
    const record = runtime.lastAgentRecord();
    assert.equal(record?.attempts.length, 1);
    assert.deepEqual(record.strip, { requested: ["agents"], enforcement: {} });
    assert.match(record.unhonouredOptions?.[0]?.reason ?? "", message);
    const requests = (await readFile(capturePath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { method: string; params?: { config?: unknown } });
    const started = requests.filter(({ method }) => method === "thread/start").map(({ params }) => JSON.stringify(params?.config ?? {}).includes("multi_agent_v2"));
    assert.deepEqual(started, [true, false], "the strip's thread is left for one that never claimed it");
    assert.equal(requests.filter(({ method }) => method === "turn/start").length, 1);
  });
}

/** A fake app-server that answers the handshake, opens threads, and completes one text turn per thread. */
async function fakeCodexTurnServer(
  options: {
    returnPromptBase64?: boolean;
    capturePath?: string;
    envCapturePath?: string;
    cgroupCapturePath?: string;
    servedModel?: string | null;
    emitUsage?: boolean;
    skillResponses?: string[][];
    skillErrors?: boolean;
    /** What `experimentalFeature/list` answers, one entry per page. */
    featurePages?: Array<Array<{ name: string; enabled: boolean }>>;
    /** What `config/read` answers. */
    configuration?: Record<string, unknown>;
  } = {}
): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-fake-codex-"));
  const bin = path.join(directory, "codex");
  await writeFile(
    bin,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv[2] !== "app-server") {
  process.exit(2);
}

let threadCounter = 0;
const returnPromptBase64 = ${JSON.stringify(options.returnPromptBase64 ?? false)};
const capturePath = ${JSON.stringify(options.capturePath ?? null)};
const envCapturePath = ${JSON.stringify(options.envCapturePath ?? null)};
const cgroupCapturePath = ${JSON.stringify(options.cgroupCapturePath ?? null)};
const servedModel = ${JSON.stringify(options.servedModel === undefined ? "gpt-test-default" : options.servedModel)};
const skillResponses = ${JSON.stringify(options.skillResponses ?? [[]])};
const skillErrors = ${JSON.stringify(options.skillErrors ?? false)};
const featurePages = ${JSON.stringify(options.featurePages ?? [[]])};
const configuration = ${JSON.stringify(options.configuration ?? { config: {}, origins: {} })};
const emitUsage = ${JSON.stringify(options.emitUsage ?? false)};
let skillResponseIndex = 0;
if (envCapturePath !== null) {
  writeFileSync(envCapturePath, process.env.ENSEMBLE_TEST_SCOPED ?? "__ABSENT__");
}
const reader = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

reader.on("line", (line) => {
  const message = JSON.parse(line);
  if (capturePath !== null) {
    appendFileSync(capturePath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
  }
  if (message.method === "initialize") {
    if (cgroupCapturePath !== null) writeFileSync(cgroupCapturePath, readFileSync("/proc/self/cgroup", "utf8"));
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "thread/start") {
    threadCounter += 1;
    send({
      id: message.id,
      result: {
        thread: { id: "thread-" + threadCounter },
        ...(servedModel === null ? {} : { model: servedModel }),
        // Like the live server: a thread-start config overlay's
        // model_reasoning_effort is confirmed back; otherwise the default.
        reasoningEffort: (message.params.config && message.params.config.model_reasoning_effort) || "medium"
      }
    });
    return;
  }
  if (message.method === "experimentalFeature/list") {
    const page = Number(message.params.cursor ?? 0);
    send({ id: message.id, result: { data: featurePages[page], nextCursor: page + 1 < featurePages.length ? String(page + 1) : null } });
    return;
  }
  if (message.method === "config/read") {
    send({ id: message.id, result: configuration });
    return;
  }
  if (message.method === "skills/list") {
    const names = skillResponses[Math.min(skillResponseIndex, skillResponses.length - 1)];
    skillResponseIndex += 1;
    send({
      id: message.id,
      result: {
        data: [{
          cwd: message.params.cwds[0],
          errors: skillErrors ? [{ path: "/fake/broken-skill", message: "broken skill" }] : [],
          skills: names.map((name) => ({ name }))
        }]
      }
    });
    return;
  }
  if (message.method === "turn/start") {
    const threadId = message.params.threadId;
    const text = returnPromptBase64
      ? Buffer.from(message.params.input[0].text, "utf8").toString("base64")
      : "hello";
    send({ id: message.id, result: {} });
    send({ method: "turn/started", params: { threadId } });
    if (emitUsage) {
      const usage = { cachedInputTokens: 0, inputTokens: 3, outputTokens: 2, totalTokens: 5 };
      send({ method: "thread/tokenUsage/updated", params: { threadId, turnId: "turn-1", tokenUsage: { last: usage, total: usage } } });
    }
    send({ method: "item/completed", params: { threadId, item: { itemType: "agentMessage", text } } });
    send({ method: "turn/completed", params: { threadId } });
  }
});
`
  );
  await chmod(bin, 0o755);
  return bin;
}

/**
 * A fake app-server that streams one agent-message delta ("nine tenths of an
 * answer") and then ends the turn per the requested failure mode.
 */
async function fakeCodexFailingTurnServer(
  mode:
    | "error-notification"
    | `ended-${"completed" | "interrupted" | "interrupted-with-error" | "failed"}`
    | `ended-failed-with-${"error" | "schema-error" | "overload" | "unknown-model"}`
    | `system-error-then-ended-${"failed" | "interrupted" | "failed-with-error"}`
    | `promise-then-ended-${"failed" | "interrupted"}`
    | "json-interrupted-then-answered"
    | "limit-notice-then-answered"
    | "system-error"
    | "system-error-then-boundary-error"
    | "system-error-then-completed"
    | "system-error-then-completed-with-error"
    | "system-error-then-schema-error"
    | "system-error-then-schema-error-follow-up"
    | "system-error-then-retrying-schema-error"
    | "system-error-then-error"
    | "system-error-then-delayed-schema-error"
    | "system-error-then-late-error"
    | "exit-mid-turn"
    | "close-stdout-mid-turn"
    | "exit-with-inherited-stderr"
    | "held-loss-before-ack"
    | "held-loss-after-ack"
    | "held-loss-after-notification"
    | "hang-after-delta"
    | "whitespace-stream"
    | "whitespace-with-text"
    | "whitespace-with-tool"
    | "whitespace-with-reasoning"
    | "no-turn-start-ack"
    | "garbage-line"
    | "terminated-garbage-line"
    | "delta-no-turn-start-ack"
    | "item-then-error"
    | "message-cut-by-error"
    | "messages-never-completed"
    | "last-message-never-completed"
    | "promise-during-startup"
    | "promise-then-silence"
    | "promise-then-delta-recovery"
    | "promise-then-server-request-recovery"
    | "promise-foreign-frame-then-silence"
    | "promise-mcp-alternation"
    | "turn-start-error"
    | "exit-at-thread-start"
    | "oversized-line"
    | "just-under-limit-line"
    | "tool-active-output-silent"
    | "no-first-delta"
    | "delayed-first-delta"
    | "recycled-thread-stragglers"
    | "recycled-thread-straggler-before-ack"
    | `compaction-terminal-${"before" | "after"}-${"status" | "status-with-error" | "error"}`
    | `compaction-named-${"early" | "late"}`
    | "unnamed-turn-reports-late"
): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-fake-codex-failing-"));
  const bin = path.join(directory, "codex");
  await writeFile(
    bin,
    `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

if (process.argv[2] !== "app-server") {
  process.exit(2);
}

const mode = ${JSON.stringify(mode)};
let threadCounter = 0;
let turnCounter = 0;
let firstPromptId;
let firstRequestId;
const reader = createInterface({ input: process.stdin });
const send = (message, afterWrite) => process.stdout.write(JSON.stringify(message) + "\\n", afterWrite);

reader.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "config/read") {
    send({ id: message.id, result: { config: {}, origins: {} } });
    return;
  }
  if (message.method === "thread/start") {
    if (mode === "exit-at-thread-start") {
      process.stderr.write("fake app-server exits while opening a thread\\n", () => process.exit(73));
      return;
    }
    threadCounter += 1;
    send({ id: message.id, result: { thread: { id: "thread-" + threadCounter } } });
    return;
  }
  if (mode.startsWith("compaction-terminal-")) {
    const threadId = message.params.threadId;
    const finish = () => {
      if (mode.includes("-status")) {
        send({ method: "thread/status/changed", params: { threadId, status: { type: "systemError" } } });
      }
      if (mode.endsWith("-error")) {
        send({ method: "error", params: { threadId, turnId: threadId + "-failed", willRetry: false, error: { message: "summary failed" } } });
      }
    };
    if (message.method === "turn/interrupt") {
      send({ id: message.id, result: {} });
      if (mode.includes("-after-")) setTimeout(finish, 30);
    } else if (message.method === "thread/compact/start" || message.method === "turn/start") {
      send({ id: message.id, result: {} });
      if (++turnCounter % 3 === 2) {
        send({ method: "turn/started", params: { threadId, turn: { id: threadId + "-failed" } } });
        if (mode.includes("-before-")) finish();
        return;
      }
      const id = "turn-" + turnCounter;
      const item = message.method === "turn/start" ? { type: "agentMessage", text: "ready" } : { type: "contextCompaction" };
      send({ method: "item/completed", params: { threadId, turnId: id, item } });
      send({ method: "turn/completed", params: { threadId, turn: { id } } });
    }
    return;
  }
  if (mode.startsWith("compaction-named-")) {
    const threadId = message.params.threadId;
    const started = () => send({ method: "turn/started", params: { threadId, turn: { id: "slow" } } });
    if (message.method === "turn/interrupt") {
      send({ id: message.id, result: {} });
      if (!message.params.turnId) started();
      else {
        send({ method: "error", params: { threadId, turnId: "slow", willRetry: true, error: { message: "retrying" } } });
        setTimeout(() => send({ method: "item/completed", params: { threadId, turnId: "slow", item: { type: "contextCompaction" } } }), 30);
        setTimeout(() => {
          turnCounter++;
          send({ method: "turn/completed", params: { threadId, turn: { id: "slow" } } });
        }, 100);
      }
    } else if (message.method === "thread/compact/start" || message.method === "turn/start") {
      if (turnCounter === 2) {
        send({ id: message.id, error: { code: -32602, message: "still compacting" } });
        return;
      }
      send({ id: message.id, result: {} });
      if (++turnCounter === 2) {
        if (mode === "compaction-named-early") started();
        return;
      }
      const id = "turn-" + turnCounter;
      if (message.method === "turn/start") {
        send({ method: "item/completed", params: { threadId, turnId: id, item: { type: "agentMessage", text: "ready" } } });
      }
      send({ method: "turn/completed", params: { threadId, turn: { id } } });
    }
    return;
  }
  if (message.method === "turn/start") {
    const threadId = message.params.threadId;
    turnCounter += 1;
    if (turnCounter === 1) firstPromptId = message.params.clientUserMessageId;
    if (mode === "unnamed-turn-reports-late") {
      // Turn one's start is never answered in time and the rest are refused.
      // Its answer and its prompt's record arrive while turn three waits.
      if (turnCounter === 1) {
        firstRequestId = message.id;
        return;
      }
      if (turnCounter === 3) {
        send({ id: firstRequestId, result: { turn: { id: "turn-1" } } });
        send({ method: "turn/started", params: { threadId, turn: { id: "turn-1" } } });
        send({ method: "item/completed", params: { threadId, turnId: "turn-1", item: { type: "userMessage", id: "prompt-1", clientId: firstPromptId, content: [] } } });
      }
      send({ id: message.id, error: { code: -32602, message: "turn refused" } });
      return;
    }
    if (mode.startsWith("held-loss-")) {
      if (turnCounter === 1) {
        send({ id: message.id, result: {} });
        send({ method: "item/completed", params: { threadId, item: { itemType: "agentMessage", text: "READY" } } });
        send({ method: "turn/completed", params: { threadId } });
      } else if (mode === "held-loss-before-ack") {
        process.kill(process.pid, "SIGKILL");
      } else if (mode === "held-loss-after-ack") {
        send({ id: message.id, result: {} }, () => process.kill(process.pid, "SIGKILL"));
      } else {
        send({ id: message.id, result: {} });
        send({ method: "turn/started", params: { threadId } }, () => process.kill(process.pid, "SIGKILL"));
      }
      return;
    }
    if (mode === "json-interrupted-then-answered" || mode === "limit-notice-then-answered") {
      const turnId = "turn-" + turnCounter;
      const first = turnCounter === 1;
      const limit = { message: "out of allowance", codexErrorInfo: "usageLimitExceeded" };
      send({ id: message.id, result: { turn: { id: turnId } } });
      send({ method: "item/completed", params: { threadId, turnId, item: { id: "message", type: "agentMessage", text: JSON.stringify({ finished: !first }) } } });
      send({ method: "turn/completed", params: { threadId, turn: {
        id: turnId, items: [],
        status: !first ? "completed" : mode === "limit-notice-then-answered" ? "failed" : "interrupted",
        error: first && mode === "limit-notice-then-answered" ? limit : null
      } } });
      return;
    }
    if (mode === "turn-start-error") {
      send({ id: message.id, error: { code: -32001, message: "request cause", data: { detail: "request payload" } } });
      return;
    }
    if (mode === "delta-no-turn-start-ack") {
      // Stream the delta but never acknowledge turn/start: the turn's own
      // deadline must fire while the request is still pending.
      send({ method: "turn/started", params: { threadId } });
      send({ method: "item/agentMessage/delta", params: { threadId, delta: "nine tenths of an answer" } });
      return;
    }
    if (mode === "no-turn-start-ack") {
      // The server accepted the connection but never acknowledges turn/start:
      // only the transport's request deadline can end this call.
      return;
    }
    if (mode === "message-cut-by-error" || mode === "messages-never-completed" || mode === "last-message-never-completed") {
      // One write, so the client reads the response and every frame together.
      const frames = [
        { id: message.id, result: { turn: { id: "turn-1" } } },
        { method: "turn/started", params: { threadId } },
        { method: "item/agentMessage/delta", params: { threadId, itemId: "message-1", delta: "Looki" } },
        ...(mode === "messages-never-completed"
          ? []
          : [{ method: "item/completed", params: { threadId, item: { id: "message-1", itemType: "agentMessage", text: "Looking." } } }]),
        { method: "item/agentMessage/delta", params: { threadId, itemId: "message-2", delta: "The answer" } },
        // An earlier turn's late frames are no part of this one's text.
        { method: "item/agentMessage/delta", params: { threadId, turnId: "turn-0", itemId: "message-0", delta: "Stale" } },
        { method: "item/completed", params: { threadId, turnId: "turn-0", item: { id: "message-0", itemType: "agentMessage", text: "Stale text." } } },
        mode === "message-cut-by-error"
          ? { method: "error", params: { threadId, willRetry: false, error: { message: "upstream fell over" } } }
          : { method: "turn/completed", params: { threadId } }
      ];
      process.stdout.write(frames.map((frame) => JSON.stringify(frame) + "\\n").join(""));
      return;
    }
    if (mode === "item-then-error") {
      send({ id: message.id, result: {} });
      send({ method: "turn/started", params: { threadId } });
      send({ method: "item/completed", params: { threadId, item: { itemType: "agentMessage", text: "a whole item answer" } } });
      send({ method: "error", params: { threadId, willRetry: false, error: { message: "upstream fell over" } } });
      return;
    }
    if (mode === "recycled-thread-stragglers" || mode === "recycled-thread-straggler-before-ack") {
      if (turnCounter === 1) {
        // Turn one: acknowledged with its id (so the client learns turn-1
        // from the response, as the real server names it), then silence
        // until the client's deadline interrupts it. Its terminal frames
        // straggle in during the next turn.
        send({ id: message.id, result: { turn: { id: "turn-1" } } });
        send({ method: "turn/started", params: { threadId, turn: { id: "turn-1" } } });
        return;
      }
      const stragglers = () => {
        send({ method: "item/completed", params: { threadId, turnId: "turn-1", item: { type: "userMessage", id: "prompt-1", clientId: firstPromptId, content: [] } } });
        send({ method: "model/rerouted", params: { threadId, turnId: "turn-1", fromModel: "gpt-live", toModel: "gpt-straggler" } });
        send({ method: "turn/completed", params: { threadId, turn: { id: "turn-1" } } });
        send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: false, error: { message: "abandoned turn fell over" } } });
      };
      if (mode === "recycled-thread-straggler-before-ack") {
        // Stragglers land before turn two's turn/start response, so the live
        // turn has no id yet when they arrive.
        stragglers();
        send({ id: message.id, result: { turn: { id: "turn-2" } } });
        send({ method: "turn/started", params: { threadId, turn: { id: "turn-2" } } });
      } else {
        send({ id: message.id, result: { turn: { id: "turn-2" } } });
        send({ method: "turn/started", params: { threadId, turn: { id: "turn-2" } } });
        setTimeout(stragglers, 50);
      }
      setTimeout(() => {
        send({ method: "item/completed", params: { threadId, turnId: "turn-2", item: { type: "userMessage", id: "prompt-2", clientId: message.params.clientUserMessageId, content: [] } } });
        send({ method: "item/completed", params: { threadId, turnId: "turn-2", item: { itemType: "agentMessage", text: "the live turn's own answer" } } });
        send({ method: "turn/completed", params: { threadId, turn: { id: "turn-2" } } });
      }, 200);
      return;
    }
    send({ id: message.id, result: {} });
    send({ method: "turn/started", params: { threadId } });
    if (mode === "system-error-then-schema-error-follow-up") {
      if (turnCounter === 1) {
        send({ method: "item/agentMessage/delta", params: { threadId, turnId: "turn-1", delta: "nine tenths of an answer" } });
        send({ method: "thread/status/changed", params: { threadId, status: { type: "systemError" } } });
        send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: false, error: { message: "Invalid schema for response_format", codexErrorInfo: "invalid_json_schema" } } });
      } else {
        // This lands after the first turn's 50ms diagnostic grace. If the
        // first rejection leaves that timer armed, it terminalises this
        // follow-up turn before the answer can arrive.
        setTimeout(() => {
          send({ method: "item/completed", params: { threadId, item: { itemType: "agentMessage", text: "the intact follow-up answer" } } });
          send({ method: "turn/completed", params: { threadId, turn: { id: "turn-2" } } });
        }, 120);
      }
      return;
    }
    if (mode.startsWith("whitespace-")) {
      if (turnCounter === 2) {
        send({ method: "item/completed", params: { threadId, item: { itemType: "agentMessage", text: "recovered" } } });
        send({ method: "turn/completed", params: { threadId } });
        return;
      }
      send({ method: "turn/started", params: { threadId, turn: { id: "turn-1" } } });
      send({ method: "item/agentMessage/delta", params: { threadId, turnId: "turn-1", itemId: "message-1", delta: " \\t" } });
      if (mode !== "whitespace-stream") {
        send({ method: "test/clock", params: { threadId } });
        if (mode === "whitespace-with-text") {
          send({ method: "item/agentMessage/delta", params: { threadId, turnId: "turn-1", itemId: "message-2", delta: "partial answer" } });
        } else if (mode === "whitespace-with-tool") {
          send({ method: "item/mcpToolCall/progress", params: { threadId, turnId: "turn-1", itemId: "tool-1", message: "working" } });
        } else {
          send({ method: "item/reasoning/textDelta", params: { threadId, turnId: "turn-1", delta: "current turn" } });
        }
      }
      send({ method: "item/agentMessage/delta", params: { threadId, turnId: "turn-1", itemId: mode === "whitespace-with-text" ? "message-2" : "message-1", delta: "\\n" } });
      send({ method: "item/reasoning/textDelta", params: { threadId, turnId: "turn-0", delta: "old turn" } });
      send({ method: "test/streamed", params: { threadId } });
      return;
    }
    if (mode === "no-first-delta" || mode === "promise-during-startup") {
      if (turnCounter > 1) {
        send({ method: "item/completed", params: { threadId, turnId: "turn-2", item: { type: "agentMessage", text: "recovered" } } });
        send({ method: "turn/completed", params: { threadId, turn: { id: "turn-2" } } });
        return;
      }
      if (mode === "promise-during-startup") {
        send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: true, error: { message: "HTTP 429: too many requests" } } });
      }
      send({ method: "mcpServer/startupStatus/updated", params: { threadId, name: "tools", status: "ready" } });
      send({ method: "thread/status/changed", params: { threadId, status: { type: "active" } } });
      return;
    }
    if (mode === "delayed-first-delta") {
      // The first delta arrives inside the test deadline, while completion is
      // deliberately after it. This proves the client, not the fixture log,
      // disarmed the deadline when it ingested the delta.
      setTimeout(() => {
        send({ method: "item/agentMessage/delta", params: { threadId, turnId: "turn-1", delta: "the delayed first delta" } });
      }, 100);
      setTimeout(() => {
        send({ method: "item/completed", params: { threadId, item: { itemType: "agentMessage", text: "the delayed whole answer" } } });
        send({ method: "turn/completed", params: { threadId, turn: { id: "turn-1" } } });
      }, 450);
      return;
    }
    if (mode === "exit-with-inherited-stderr") {
      const descendant = spawn("sleep", ["infinity"], { stdio: ["ignore", "ignore", "inherit"] });
      writeFileSync(${JSON.stringify(path.join(directory, "descendant.pid"))}, String(descendant.pid));
      process.exit(7);
    }
    if (mode === "close-stdout-mid-turn") {
      // The stdin reader keeps the child alive after its output pipe closes.
      process.stdout.end();
      return;
    }
    if (mode === "exit-mid-turn") {
      // Exit only after the delta has flushed, or the partial text never
      // reaches the transport and the test measures the pipe, not the code.
      send(
        { method: "item/agentMessage/delta", params: { threadId, delta: "nine tenths of an answer" } },
        () => process.exit(7)
      );
      return;
    }
    if (mode === "oversized-line" || mode === "just-under-limit-line") {
      const prefix = mode === "oversized-line" ? "over-limit frame" : "under-limit frame";
      const targetByteLength = mode === "oversized-line" ? 1_048_699 : 1_048_575;
      const frame = { method: "item/agentMessage/delta", params: { threadId, delta: prefix } };
      const delta = prefix + "x".repeat(targetByteLength - Buffer.byteLength(JSON.stringify(frame)));
      send({ method: "item/agentMessage/delta", params: { threadId, delta } });
      if (mode === "oversized-line") {
        send({ method: "item/completed", params: { threadId, item: { itemType: "agentMessage", text: "answer after oversized frame" } } });
      }
      send({ method: "turn/completed", params: { threadId } });
      return;
    }
    send({ method: "item/agentMessage/delta", params: { threadId, turnId: "turn-1", delta: "nine tenths of an answer" } });
    if (/(^|-)ended-/.test(mode)) {
      if (mode.startsWith("system-error-then-")) {
        send({ method: "thread/status/changed", params: { threadId, status: { type: "systemError" } } });
      }
      if (mode.startsWith("promise-then-")) {
        send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: true, error: { message: "stream disconnected before completion" } } });
      }
      const status = /ended-([a-z]+)/.exec(mode)[1];
      const error = mode.endsWith("-with-error") ? { message: "out of allowance", codexErrorInfo: "usageLimitExceeded" }
        : mode.endsWith("-with-overload") ? { message: "too busy", codexErrorInfo: "serverOverloaded" }
        : mode.endsWith("-with-unknown-model") ? { message: "no such model", codexErrorInfo: "modelNotFound" }
        : mode.endsWith("-with-schema-error") ? { message: "Invalid schema for response_format", codexErrorInfo: "invalid_json_schema" } : null;
      send({ method: "turn/completed", params: { threadId, turn: { id: "turn-1", items: [], status, error } } });
    } else if (mode === "error-notification") {
      send({ method: "error", params: { threadId, willRetry: false, error: { message: "upstream fell over" } } });
    } else if (mode === "system-error") {
      send({ method: "thread/status/changed", params: { threadId, status: { type: "systemError" } } });
    } else if (mode === "system-error-then-boundary-error") {
      send({ method: "thread/status/changed", params: { threadId, status: { type: "systemError" } } });
      // A 75ms diagnostic falls outside the declared 50ms grace but inside a
      // doubled grace, so this real transport journey rejects a widened bound.
      setTimeout(() => {
        send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: false, error: { message: "boundary diagnostic", codexErrorInfo: "invalid_json_schema" } } });
      }, 75);
    } else if (mode === "system-error-then-completed" || mode === "system-error-then-completed-with-error") {
      const error = mode.endsWith("-with-error") ? { message: "out of allowance", codexErrorInfo: "usageLimitExceeded" } : null;
      send({ method: "thread/status/changed", params: { threadId, status: { type: "systemError" } } });
      send({ method: "turn/completed", params: { threadId, turn: { id: "turn-1", error } } });
    } else if (mode === "system-error-then-schema-error") {
      send({ method: "thread/status/changed", params: { threadId, status: { type: "systemError" } } });
      send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: false, error: { message: "Invalid schema for response_format", codexErrorInfo: "invalid_json_schema" } } });
    } else if (mode === "system-error-then-retrying-schema-error") {
      send({ method: "thread/status/changed", params: { threadId, status: { type: "systemError" } } });
      send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: true, error: { message: "Invalid schema for response_format", codexErrorInfo: "invalid_json_schema" } } });
    } else if (mode === "system-error-then-error") {
      send({ method: "thread/status/changed", params: { threadId, status: { type: "systemError" } } });
      send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: false, error: { message: "upstream fell over" } } });
    } else if (mode === "system-error-then-delayed-schema-error") {
      send({ method: "thread/status/changed", params: { threadId, status: { type: "systemError" } } });
      // The diagnostic lands asynchronously, inside the client's grace
      // window: only a grace that genuinely waits can attach it — a zero or
      // synchronous-only grace rejects before this timer fires.
      setTimeout(() => {
        send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: false, error: { message: "Invalid schema for response_format", codexErrorInfo: "invalid_json_schema" } } });
      }, 10);
    } else if (mode === "system-error-then-late-error") {
      send({ method: "thread/status/changed", params: { threadId, status: { type: "systemError" } } });
      // Well beyond the grace: the client must already have fallen back to
      // the diagnostic-less rejection rather than waiting indefinitely.
      setTimeout(() => {
        send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: false, error: { message: "Invalid schema for response_format", codexErrorInfo: "invalid_json_schema" } } });
      }, 400);
    } else if (mode === "garbage-line") {
      process.stdout.write("this is not JSON at all", () => process.exit(7));
    } else if (mode === "terminated-garbage-line") {
      process.stdout.write("this is not JSON at all\\n", () => process.exit(7));
    } else if (mode === "promise-then-silence") {
      send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: true, error: { message: "stream disconnected before completion", codexErrorInfo: "serverOverloaded" } } });
      // Then nothing at all: the silence deadline is the only way out.
    } else if (mode === "promise-then-delta-recovery") {
      send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: true, error: { message: "stream disconnected before completion" } } });
      // Disarm delta well before the test's deadline; completion well after
      // it. Only the notification-path disarm carries the turn across the
      // gap — with it removed, the deadline fires before the completion.
      setTimeout(() => {
        send({ method: "item/agentMessage/delta", params: { threadId, turnId: "turn-1", delta: " and the last tenth" } });
      }, 100);
      setTimeout(() => {
        send({ method: "item/completed", params: { threadId, item: { itemType: "agentMessage", text: "the recovered whole answer" } } });
        send({ method: "turn/completed", params: { threadId, turn: { id: "turn-1" } } });
      }, 450);
    } else if (mode === "promise-then-server-request-recovery") {
      send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: true, error: { message: "stream disconnected before completion" } } });
      // A turn-scoped server request (an approval) after the promise: it must
      // disarm the clock. The turn then completes normally well after the
      // short test deadline would have fired.
      setTimeout(() => {
        send({ id: 999, method: "item/commandExecution/requestApproval", params: { threadId, turnId: "turn-1", itemId: "item-1", startedAtMs: Date.now() } });
      }, 100);
      setTimeout(() => {
        send({ method: "item/completed", params: { threadId, item: { itemType: "agentMessage", text: "answered after approval" } } });
        send({ method: "turn/completed", params: { threadId, turn: { id: "turn-1" } } });
      }, 450);
    } else if (mode === "promise-foreign-frame-then-silence") {
      send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: true, error: { message: "stream disconnected before completion" } } });
      // A straggler naming a different turn: it must NOT disarm the clock,
      // so the deadline still fires despite this frame arriving after the
      // promise.
      setTimeout(() => {
        send({ method: "item/agentMessage/delta", params: { threadId, turnId: "turn-0-stale", delta: "stale text from an abandoned turn" } });
      }, 100);
    } else if (mode === "promise-mcp-alternation") {
      // Alternate retry promises with MCP tool-call heartbeats. The heartbeat
      // must not reset the consecutive-promise counter, so the sixth promise
      // trips the bound; without the exclusion this alternation runs without
      // limit.
      let round = 0;
      const tick = setInterval(() => {
        round += 1;
        send({ method: "error", params: { threadId, turnId: "turn-1", willRetry: true, error: { message: "stream disconnected before completion" } } });
        send({ method: "item/mcpToolCall/progress", params: { threadId, turnId: "turn-1", itemId: "item-1", message: "tool still alive" } });
        if (round >= 40) {
          clearInterval(tick);
        }
      }, 5);
    } else if (mode === "tool-active-output-silent") {
      // The product must not mistake ongoing tool activity for worker output:
      // the scripted heartbeats cross the per-turn deadline without a later
      // delta, item completion, or usage update.
      setInterval(() => {
        send({ method: "item/mcpToolCall/progress", params: { threadId, turnId: "turn-1", itemId: "item-1", message: "tool still active" } });
      }, 20);
    }
    // hang-after-delta: send nothing further.
  }
});
`
  );
  await chmod(bin, 0o755);
  return bin;
}

/** A fake codex binary that records each spawn and exits immediately. */
async function fakeCodexExitingServer(capturePath: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-fake-codex-exit-"));
  const bin = path.join(directory, "codex");
  await writeFile(
    bin,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(capturePath)}, "start\\n");
process.exit(23);
`
  );
  await chmod(bin, 0o755);
  return bin;
}

function defaultTransportOptions(codexBin: string) {
  return {
    cwd: process.cwd(),
    codexBin,
    requestTimeoutMs: 2_000,
    startupHandshakeTimeoutMs: 2_000,
    clientName: "ensemble-test",
    clientVersion: "0.0.0"
  };
}

function defaultRegistryOptions(codexBin: string) {
  return {
    ...defaultTransportOptions(codexBin),
    onEvent: () => undefined,
    onClaudeEvent: () => undefined,
    onOpenCodeEvent: () => undefined,
    onAgyEvent: () => undefined,
    onZCodeEvent: () => undefined
  };
}

async function fakeCodexAppServer(options: {
  initializeDelayMs: number;
  respondToInitialize: boolean;
}): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-fake-codex-"));
  const bin = path.join(directory, "codex");
  await writeFile(
    bin,
    `#!/usr/bin/env node
import { createInterface } from "node:readline";

if (process.argv[2] !== "app-server") {
  process.exit(2);
}

const initializeDelayMs = ${JSON.stringify(options.initializeDelayMs)};
const respondToInitialize = ${JSON.stringify(options.respondToInitialize)};
const reader = createInterface({ input: process.stdin });

reader.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    if (!respondToInitialize) {
      process.stdout.write(JSON.stringify({ method: "test/initializeReceived", params: { pid: process.pid } }) + "\\n");
      return;
    }
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + "\\n");
    }, initializeDelayMs);
  }
});
`
  );
  await chmod(bin, 0o755);
  return bin;
}

function restoreEnv(name: string, saved: string | undefined): void {
  if (saved === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = saved;
  }
}

test("the first output-bearing frame fires the supervisor-facing liveness callback once", async () => {
  const codexBin = await fakeCodexFailingTurnServer("delayed-first-delta");
  const transport = await CodexAppServerTransport.start({
    ...defaultTransportOptions(codexBin),
    firstOutputTimeoutMs: 250
  });
  try {
    const threadId = await transport.openThread({});
    let fires = 0;
    let outputs = 0;
    const result = await transport.runTurn(threadId, "speak slowly", {
      onOutput: () => { outputs += 1; },
      timeoutMs: 2_000,
      onFirstOutput: () => {
        fires += 1;
      }
    });
    assert.equal(result.text, "the delayed whole answer");
    // Later output frames (the completed item, turn completion) must not
    // re-fire it: once per turn is the contract.
    assert.equal(fires, 1);
    assert.ok(outputs > 1, "continuing output must remain observable after the first frame");
  } finally {
    await transport.close();
  }
});


test("Codex is placed before handshake and shares its assigned group across lazy workers", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-codex-placement-"));
  try {
    for (const grouping of ["worker", "run"] as const) {
      const capturePath = path.join(directory, `${grouping}.jsonl`);
      const codexBin = await fakeCodexTurnServer({ capturePath });
      const manager = await createWorkerScopes({ label: `codex-placement-${process.pid}-${grouping}` });
      assert.ok(manager instanceof SystemdWorkerScopes, "test needs the real user manager");
      const placements: { group: string; pid: number }[] = [];
      const scopes: WorkerScopes = {
        slice: manager.slice,
        launch: manager.launch.bind(manager),
        stop: manager.stop.bind(manager),
        close: manager.close.bind(manager),
        async place(group, pids) {
          assert.equal(await readFile(capturePath, "utf8").catch(() => ""), "", "the handshake began before placement");
          const outcome = await manager.place(group, pids);
          assert.equal(outcome.kind, "placed", JSON.stringify(outcome));
          assert.ok(outcome.kind === "placed");
          for (const pid of pids) {
            assert.ok((await readFile(`/proc/${pid}/cgroup`, "utf8")).trim().endsWith(`/${outcome.unit}`));
            placements.push({ group, pid });
          }
          return outcome;
        }
      };
      const registry = await createDefaultEngineRegistry({ ...defaultRegistryOptions(codexBin), requestTimeoutMs: 30_000, startupHandshakeTimeoutMs: 60_000, workerScopes: scopes, workerScope: grouping });
      try {
        assert.equal(placements.length, 0, "construction spawned Codex");
        const engine = registry.get("codex")!;
        await Promise.all(["hello", "hello"].map(async (prompt) => {
          const invocation = engine.createInvocation(prompt, {});
          try { await invocation.runAttempt({ attempt: 1 }); } finally { await invocation.close?.(); }
        }));
        assert.equal(placements.length, 1, "concurrent workers did not share one app-server placement");
        assert.equal(placements[0]?.group, grouping === "run" ? "run" : "codex");
        assert.match(await readFile(capturePath, "utf8"), /initialize/);
      } finally {
        await registry.close();
        await manager.close();
        await rm(path.dirname(codexBin), { recursive: true, force: true });
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("runtime forwards run grouping to the real Codex process", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-runtime-scopes-"));
  const capture = path.join(directory, "cgroup");
  const codexBin = await fakeCodexTurnServer({ cgroupCapturePath: capture });
  const runtime = await createRuntime({ cwd: directory, codexBin, workerScope: "run" });
  let unit: string | undefined;
  try {
    await runtime.agent("hello", { engine: "codex" });
    const cgroup = (await readFile(capture, "utf8")).trim();
    unit = cgroup.split("/").at(-1);
    assert.match(unit ?? "", /^ensemble-.*-run.scope$/, "the runtime's grouping did not reach the app-server");
    const launcher = (await readFile("/proc/self/cgroup", "utf8")).trim().split("/");
    const userManager = launcher.findIndex((part) => /^user@\d+\.service$/.test(part));
    const slice = userManager < 0 ? undefined : launcher.slice(userManager + 1).filter((part) => part.endsWith(".slice")).at(-1);
    if (slice !== undefined) assert.ok(cgroup.split("/").includes(slice));
  } finally {
    await runtime.close();
    await rm(path.dirname(codexBin), { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  }
});


test("separate runtimes in one process keep distinct scopes and independent teardown", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-runtime-scope-ownership-"));
  const captures = [path.join(directory, "first"), path.join(directory, "second")];
  const bins: string[] = [];
  const runtimes: EnsembleRuntime[] = [];
  try {
    for (const capture of captures) {
      const codexBin = await fakeCodexTurnServer({ cgroupCapturePath: capture });
      bins.push(codexBin);
      runtimes.push(await createRuntime({ cwd: directory, codexBin, workerScope: "run" }));
    }
    await Promise.all(runtimes.map((runtime) => runtime.agent("hello", { engine: "codex" })));
    const cgroups = await Promise.all(captures.map((capture) => readFile(capture, "utf8")));
    assert.notEqual(cgroups[0], cgroups[1], "two runtimes adopted the same scope");
    await runtimes[0]!.close();
    assert.equal(await runtimes[1]!.agent("hello", { engine: "codex" }), "hello", "closing another runtime ended this app-server");
  } finally {
    await Promise.all(runtimes.map((runtime) => runtime.close()));
    await Promise.all(bins.map((bin) => rm(path.dirname(bin), { recursive: true, force: true })));
    await rm(directory, { recursive: true, force: true });
  }
});

test("live transcript events stay ordered across concurrent threads and successive turns", async () => {
  const codexBin = await fakeCodexTurnServer();
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threads = await Promise.all([transport.openThread({}), transport.openThread({})]);
    const captures: unknown[][] = [[], []];
    const results = await Promise.all(threads.map((thread, index) =>
      transport.runTurn(thread, "hello", {
        onTranscriptEvent: (event) => {
          captures[index]!.push(structuredClone(event));
          if (index === 1) throw new Error("observer failed");
        }
      })));
    for (const [index, result] of results.entries()) {
      assert.deepEqual(captures[index], transcriptText(result.transcripts![0]).trim().split("\n").map((line) => JSON.parse(line)),
        "concurrent live observers must receive their own complete ordered capture");
      assert.equal(result.text, "hello");
    }
    const previous = structuredClone(captures[0]);
    const next: unknown[] = [];
    const result = await transport.runTurn(threads[0]!, "again", {
      onTranscriptEvent: (event) => next.push(structuredClone(event))
    });
    assert.deepEqual(captures[0], previous);
    assert.deepEqual(next, transcriptText(result.transcripts![0]).trim().split("\n").map((line) => JSON.parse(line)));
  } finally {
    await transport.close();
  }
});


test("served identity and usage observers receive transport evidence and cannot fail the turn", async () => {
  const codexBin = await fakeCodexTurnServer({ servedModel: "gpt-observed", emitUsage: true });
  const transport = await CodexAppServerTransport.start(defaultTransportOptions(codexBin));
  try {
    const threadId = await transport.openThread({ effort: "high" });
    const identities: unknown[] = [];
    const usage: unknown[] = [];
    const result = await transport.runTurn(threadId, "observe", {
      onIdentity: (identity) => { identities.push(identity); throw new Error("observer"); },
      onUsage: (event) => { usage.push(event); throw new Error("observer"); },
      onOutput: () => { throw new Error("observer"); }
    });
    assert.deepEqual(identities[0], { resolvedModel: "gpt-observed", resolvedEffort: "high" });
    assert.ok(usage.length > 0);
    assert.deepEqual(usage, result.tokenUsageEvents);
  } finally {
    await transport.close();
  }
});

test("Codex placement refusal is observable while its app-server remains usable", async () => {
  const codexBin = await fakeCodexTurnServer();
  const events: RuntimeEvent[] = [];
  const scopes: WorkerScopes = {
    slice: null,
    async place() { return { kind: "refused", reason: "controlled scope refusal" }; },
    async launch(file, args, options) { return spawn(file, [...args], options); },
    async stop() { return { kind: "stopped" }; },
    async close() {}
  };
  let transport: CodexAppServerTransport | undefined;
  try {
    transport = await CodexAppServerTransport.start({ ...defaultTransportOptions(codexBin), scopes, onEvent: (event) => events.push(event) });
    const thread = await transport.openThread({});
    assert.equal((await transport.runTurn(thread, "hello", {})).text, "hello");
    const notice = events.find((event) => event.method === "codex/workerScopePlacement");
    assert.equal(notice?.params.kind, "refused", "the app-server discarded the placement outcome");
    assert.equal(notice?.params.reason, "controlled scope refusal");
    assert.equal(typeof notice?.params.pid, "number");
  } finally {
    await transport?.close();
    await rm(path.dirname(codexBin), { recursive: true, force: true });
  }
});
