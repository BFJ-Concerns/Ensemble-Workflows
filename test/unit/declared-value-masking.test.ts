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
  await writeFile(file, "kept123\n");
  for (const engine of ["codex", "claude", "opencode", "agy", "zcode"] as const) {
    for (const [inline, name] of [
      ["the value written inline", "GATEWAY_AUTH"], ["abc1234", "DEMO_KEY"], ["/esHmltKP1KFX37nQa4nZg==", "DEMO_KEY"], ["local-demo-12", "GATEWAY"], ["dev", "DEMO_KEY"], ["17329", "GATEWAY"], ["error", "GATEWAY"],
      [null, "DEMO_KEY"]
    ] as const) {
      if (engine === "claude" && name === "GATEWAY") continue;
      const key = inline ?? "kept123";
      const declaration = inline ?? { file };
      const entry = engine === "claude" ? "ANTHROPIC_AUTH_TOKEN" : name;
      const workerEnvironment = { [engine]: { [entry]: declaration } };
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
          assert.ok(failure?.message.includes(`worker_environment.${engine}.${entry} (`), failure?.message);
          assert.ok(failure?.message.endsWith(`Invalid API key: <worker_environment.${engine}.${entry}>`), failure?.message);
        }
        // An ordinary word stays where it is no quotation, as in the name of a class.
        if (key !== "error" && key !== "dev") assert.ok(!JSON.stringify([attempts, events, adapter.dispatches]).includes(key), `${engine} ${key}`);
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
  readWorkerVariables("codex", { SHARED_KEY: first, HEADER_AUTH: `Bearer ${second}`, QUOTED_KEY: quoted, UNUSED_KEY: "unused", HOME_KEY: "/tmp" });
  readWorkerVariables("codex", { SHARED_KEY: "a key that replaced it" });
  assert.equal(maskDeclaredValues("codex", `${first} ${second}`, "failed"), "<worker_environment.codex.SHARED_KEY> <worker_environment.codex.HEADER_AUTH>");
  assert.equal(maskDeclaredValues("claude", first, "failed"), "<worker_environment.claude.ANTHROPIC_API_KEY>");
  assert.equal(maskDeclaredValues("codex", JSON.stringify({ data: JSON.stringify({ quoted }) }), "failed").includes("quoted\\\\\\\" key"), false);
  assert.equal(maskDeclaredValues("codex", "unused_1, read from /tmp", "failed"), "unused_1, read from /tmp");
  const error = attachAppServerDiagnostic(new Error(`outer ${first}`, { cause: new Error(first) }),
    { code: null, httpStatusCode: null, message: first, payload: first });
  assert.equal(maskDeclaredValues("codex", error, "failed"), error);
  assert.ok(![error.message, error.stack, (error.cause as Error).message, JSON.stringify(appServerDiagnosticOf(error))].join().includes(first));
});

test("a key declared with spaces around it is masked as the provider quotes it, without them", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-masking-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "key");
  for (const engine of ["codex", "claude", "opencode", "agy", "zcode"] as const) {
    for (const [index, around] of [["", "   "], ["", "\r"], ["  ", "\t"], ["", " \r\n"]].entries()) {
      for (const kept of ["inline", "file"] as const) {
        const [before, after] = around as [string, string];
        const key = `spaced-${engine}-${index}-${kept}`;
        const written = `${before}${key}${after}`;
        if (kept === "file") await writeFile(file, written);
        const name = `SPACED_${index}_${kept}`;
        const given = readWorkerVariables(engine, { [name]: kept === "file" ? { file } : written });
        assert.equal(given[name], kept === "file" ? written.replace(/[\r\n]+$/, "") : written, "the worker is given the value as declared");
        for (const evidence of ["failed", "transcript"] as const) {
          assert.equal(maskDeclaredValues(engine, `Invalid API key: ${key}.`, evidence), `Invalid API key: <worker_environment.${engine}.${name}>.`);
        }
      }
    }
  }
  readWorkerVariables("codex", { SPACED_SWITCH: "false  ", SPACED_BLANK_KEY: "   " });
  assert.equal(maskDeclaredValues("codex", "false,    indented", "failed"), "false,    indented");
});

test("a credential inside a header or an address is masked by itself", () => {
  readWorkerVariables("claude", { ANTHROPIC_CUSTOM_HEADERS: "X-Trace-Id: test\nX-Gateway: staging-demo\nX-Api-Key:demo-long-key-123456789\nAuthorization: Bearer brief77" });
  readWorkerVariables("opencode", { BASE_URL: "https://user:pass-word9@gateway.example/v1?api_key=in-the-query" });
  const headers = "<worker_environment.claude.ANTHROPIC_CUSTOM_HEADERS>";
  assert.equal(maskDeclaredValues("claude", "demo-long-key-123456789 brief77 staging-demo test", "failed"), `${headers} ${headers} ${headers} test`);
  assert.doesNotMatch(maskDeclaredValues("opencode", "pass-word9 in-the-query", "transcript"), /pass-word9|in-the-query/);
});

test("the key in a configuration given as JSON is masked, and the words of a setting's text are not", () => {
  readWorkerVariables("opencode", {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { p: { npm: "@ai-sdk/openai-compatible", options: { apiKey: "json-key-1" } }, q: { options: { apiKey: "{env:OTHER}" } } } }),
    GREETING: "RESOURCE_EXHAUSTED is a long word"
  });
  assert.equal(maskDeclaredValues("opencode", "json-key-1 @ai-sdk/openai-compatible {env:OTHER} RESOURCE_EXHAUSTED", "failed"),
    "<worker_environment.opencode.OPENCODE_CONFIG_CONTENT> @ai-sdk/openai-compatible {env:OTHER} RESOURCE_EXHAUSTED");
});

test("a key quoted in any field of a provider's JSON is masked, and a record's own names are not", () => {
  const key = "kept-with-the-gateway-1";
  for (const engine of ["codex", "claude", "opencode", "agy", "zcode"] as const) {
    readWorkerVariables(engine, { FIELD_KEY: key, BRIEF_KEY: "brf7", WORD_KEY: "provider" });
    const [marker, brief] = [`<worker_environment.${engine}.FIELD_KEY>`, `<worker_environment.${engine}.BRIEF_KEY>`];
    for (const field of ["type", "subtype", "method", "status", "role", "kind", "code", "name", "reason", "source", "model", "engine", "param", "detail"]) {
      for (const evidence of ["failed", "transcript"] as const) {
        const body = JSON.stringify({ error: { [field]: `Rejected key ${key}, not brf7` } });
        const masked = maskDeclaredValues(engine, { data: { responseBody: body }, line: JSON.stringify({ responseBody: body }) }, evidence);
        const expected = JSON.stringify({ error: { [field]: `Rejected key ${marker}, not ${brief}` } });
        assert.deepEqual(masked, { data: { responseBody: expected }, line: JSON.stringify({ responseBody: expected }) }, `${engine} ${field}`);
      }
    }
    for (const field of ["code", "reason", "name"]) assert.deepEqual(maskDeclaredValues(engine, { [field]: key }, "failed"), { [field]: marker });
    assert.deepEqual(maskDeclaredValues(engine, { [key]: "rejected" }, "failed"), { [marker]: "rejected" });
    const own = { type: "provider", kind: "provider-run-error", engine, model: "provider/brf7", provider: 1 };
    assert.deepEqual(maskDeclaredValues(engine, own, "failed"), own);
  }
});

test("every credential in a configuration given as JSON is masked as the provider quotes it", () => {
  const key = (name: string) => `sk-local-${name}-7398`;
  const configured = (options: unknown) => JSON.stringify({ provider: { p: { npm: "@ai-sdk/openai-compatible", options } } });
  const cases: Array<[string, string, string]> = [
    ["SPACED", configured({ apiKey: `${key("spaced")}   ` }), key("spaced")],
    ["HEADER", configured({ headers: { "X-Gateway": key("header"), "X-Trace-Id": "trace-header-1" } }), key("header")],
    ["SPACED_HEADER", configured({ headers: { "X-Gateway": ` ${key("spaced-header")}\t` } }), key("spaced-header")],
    ["SCHEME", configured({ headers: { "X-Gateway": `Bearer ${key("scheme")}  ` } }), key("scheme")],
    ["MODEL_HEADER", JSON.stringify({ provider: { p: { models: { m: { headers: { "X-Gateway": key("model-header") } } } } } }), key("model-header")],
    ["LINE_COMMENT", `// local provider\n${configured({ apiKey: key("line") })}`, key("line")],
    ["BLOCK_COMMENT", `/* a */ {"provider": /* b */ {"p": {"options": {"apiKey": "${key("block")}", /* c */},},}} // d`, key("block")],
    ["COMMENTED_HEADER", `{\n  // the gateway's own\n  "headers": {"X-Gateway": "${key("commented//header")}"},\n}`, key("commented//header")],
    ["ADDRESS", configured({ baseURL: `https://user:${key("address")}@gateway.example/v1` }), key("address")],
    ["QUERY", configured({ baseURL: `https://gateway.example/v1?api_key=${key("query")}` }), key("query")],
    ["LIST", configured({ apiKey: [key("list")] }), key("list")],
    ["SIGN_IN", JSON.stringify({ p: { type: "oauth", access: key("access"), refresh: "r", expires: 1 } }), key("access")]
  ];
  for (const engine of ["codex", "opencode", "agy", "zcode"] as const) {
    for (const [name, value, quoted] of cases) {
      readWorkerVariables(engine, { [name]: `${value}\n` });
      for (const evidence of ["failed", "transcript"] as const) {
        assert.equal(maskDeclaredValues(engine, `Invalid token: ${quoted}.`, evidence), `Invalid token: <worker_environment.${engine}.${name}>.`, name);
      }
    }
  }
  readWorkerVariables("opencode", {
    PLAIN_CONFIG_KEY: configured({ apiKey: "", headers: { "X-Api-Key": "false", "X-Team": "blue-team", Authorization: "Bearer {env:OTHER}", "X-Url": "https://gateway.example" } })
  });
  const text = "a false start for blue-team at https://gateway.example with @ai-sdk/openai-compatible, trace-header-1, Bearer {env:OTHER}";
  assert.equal(maskDeclaredValues("opencode", text, "failed"), text);
});

test("masking leaves the structure of JSON whole, and a transcript the words of an ordinary setting", () => {
  readWorkerVariables("zcode", { LEVEL: "assistant", GATEWAY_KEY: "result" });
  const line = JSON.stringify({ type: "result", role: "assistant", result: 'said "result"', model: "result" });
  const marked = JSON.stringify({ type: "result", role: "assistant", result: 'said "<worker_environment.zcode.GATEWAY_KEY>"', model: "result" });
  assert.equal(maskDeclaredValues("zcode", `${line}\n${line}\n`, "transcript"), `${marked}\n${marked}\n`);
  assert.equal(maskDeclaredValues("zcode", "the assistant", "transcript"), "the assistant");
  assert.equal(maskDeclaredValues("zcode", "the assistant", "failed"), "the <worker_environment.zcode.LEVEL>");
});
