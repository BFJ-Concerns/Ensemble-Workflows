import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { maskDeclaredValues } from "../../src/declared-value-masking.js";
import { EngineRegistry } from "../../src/engines.js";
import { appServerDiagnosticOf, attachAppServerDiagnostic } from "../../src/errors.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { readWorkerVariables } from "../../src/worker-variables.js";
import { ChainEngine } from "./chain-engine-fakes.js";

test("no engine's failure, returned or thrown, repeats a declared key the provider quoted", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-masking-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "key");
  await writeFile(file, "the value kept in a file\n");
  for (const engine of ["codex", "claude", "opencode", "agy", "zcode"] as const) {
    for (const [declaration, key] of [["the value written inline", "the value written inline"], [{ file }, "the value kept in a file"]] as const) {
      const name = engine === "claude" ? "ANTHROPIC_AUTH_TOKEN" : "GATEWAY_AUTH";
      const workerEnvironment = { [engine]: { [name]: declaration } };
      readWorkerVariables(engine, workerEnvironment[engine]);
      const message = `HTTP 401: Invalid API key: ${key}`;
      const adapter = new ChainEngine(engine, [
        async () => ({
          text: "", deltaText: "", durationMs: 1, firstDeltaMs: null, items: {}, tokenUsageEvents: [],
          attemptFailure: { kind: "claude-worker-diagnostic", message }, diagnostics: { provider: { said: [message] } },
          transcripts: [{ filename: "t", format: "text" as const, source: "t", content: message }]
        }),
        async () => { throw attachAppServerDiagnostic(new Error(message), { code: null, httpStatusCode: 401, message, payload: JSON.stringify({ message }) }); }
      ]);
      const runtime = new EnsembleRuntime({ engines: new EngineRegistry([adapter]), defaultMaxAttempts: 2, workerEnvironment });
      const events: unknown[] = [];
      runtime.onEvent((event) => events.push(event));
      try {
        assert.equal(await runtime.agent("work", { engine, model: "m/m" }), null);
        const attempts = runtime.lastAgentRecord()?.attempts ?? [];
        assert.equal(attempts.length, 2);
        for (const { failure } of attempts) {
          assert.equal(failure?.kind, "authentication-failure");
          assert.ok(failure?.message.endsWith(`Invalid API key: <worker_environment.${engine}.${name}>`), failure?.message);
        }
        assert.ok(!JSON.stringify([attempts, events, adapter.dispatches]).includes(key), engine);
      } finally {
        await runtime.close();
      }
    }
  }
});

test("a worker's answer is given as it stands, whatever it holds", async () => {
  readWorkerVariables("codex", { ANSWER_KEY: "a value the worker repeats" });
  const engine = new ChainEngine("codex", [async () => ({
    text: "a value the worker repeats", deltaText: "", durationMs: 1, firstDeltaMs: null, items: {}, tokenUsageEvents: []
  })]);
  const runtime = new EnsembleRuntime({ engines: new EngineRegistry([engine]), defaultMaxAttempts: 1 });
  try {
    assert.equal(await runtime.agent("work", { engine: "codex" }), "a value the worker repeats");
  } finally {
    await runtime.close();
  }
});

test("a key is masked inside a header, inside JSON and after its file is replaced, and an ordinary word is not", () => {
  const [first, second, quoted] = ["first-of-two-shared-keys", "second-key-in-the-file", 'a "quoted" key value'];
  readWorkerVariables("claude", { ANTHROPIC_API_KEY: first });
  readWorkerVariables("codex", { SHARED_KEY: first, HEADER_AUTH: `Bearer ${second}`, QUOTED_KEY: quoted, UNUSED_KEY: "unused", HOME_KEY: "/keys/for/codex" });
  readWorkerVariables("codex", { SHARED_KEY: "a key that replaced it" });
  assert.equal(maskDeclaredValues("codex", `${first} ${second}`), "<worker_environment.codex.SHARED_KEY> <worker_environment.codex.HEADER_AUTH>");
  assert.equal(maskDeclaredValues("claude", first), "<worker_environment.claude.ANTHROPIC_API_KEY>");
  assert.equal(maskDeclaredValues("codex", JSON.stringify({ data: JSON.stringify({ quoted }) })).includes("quoted\\\\\\\" key"), false);
  assert.equal(maskDeclaredValues("codex", "unused, read from /keys/for/codex"), "unused, read from /keys/for/codex");
  const error = attachAppServerDiagnostic(new Error(`outer ${first}`, { cause: new Error(first) }),
    { code: null, httpStatusCode: null, message: first, payload: first });
  assert.equal(maskDeclaredValues("codex", error), error);
  assert.ok(![error.message, error.stack, (error.cause as Error).message, JSON.stringify(appServerDiagnosticOf(error))].join().includes(first));
});
