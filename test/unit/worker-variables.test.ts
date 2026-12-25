import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { AgyEngineAdapter } from "../../src/agy-engine.js";
import { ClaudeCliControlPlane } from "../../src/claude-control-plane.js";
import { CommandContainment } from "../../src/contained-command.js";
import { SubstrateRefusedError } from "../../src/errors.js";
import { OpenCodeCliRunner } from "../../src/opencode-engine.js";
import { createRuntime } from "../../src/runtime.js";
import { NoWorkerScopes } from "../../src/worker-scopes.js";
import { declaredCredentials, inlineCredentialEntries, readWorkerVariables, valueFilePath } from "../../src/worker-variables.js";
import { ZCodeCliRunner } from "../../src/zcode-engine.js";

import type { WorkerVariable } from "../../src/types.js";

const scriptedAgent = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../test/fixtures/acp/scripted-agent.mjs");

/** A directory with a key file in it, and a command there that appends the key each of its processes was given. */
async function keyFixture(t: TestContext, body: string) {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-worker-variables-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = path.join(dir, "key");
  const seen = path.join(dir, "seen");
  const bin = path.join(dir, "engine");
  await writeFile(key, "first-key\n");
  await writeFile(bin, `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const dir = ${JSON.stringify(dir)};
const note = () => appendFileSync(${JSON.stringify(seen)}, (process.env.GATEWAY_KEY ?? "none") + "\\n");
${body}
`, { mode: 0o700 });
  return {
    dir, key, bin, declared: { GATEWAY_KEY: { file: key } },
    seen: async () => (await readFile(seen, "utf8").catch(() => "")).split("\n").filter(Boolean)
  };
}

test("a declared value is the text of its file without the closing line ending", async (t) => {
  const { dir } = await keyFixture(t, "");
  for (const [content, value] of [["key", "key"], ["key\n", "key"], ["key\r\n", "key"], [" two\nlines \n\n", " two\nlines "]] as const) {
    const file = path.join(dir, "value");
    await writeFile(file, content);
    assert.deepEqual(readWorkerVariables("claude", { TOKEN: { file }, URL: "inline\n" }), { TOKEN: value, URL: "inline\n" });
  }
  assert.deepEqual(readWorkerVariables("claude", undefined), {});
  assert.equal(valueFilePath("~/keys/gateway"), path.join(homedir(), "keys/gateway"));
  assert.equal(valueFilePath("keys/gateway"), null);
});

test("a file that gives no usable value refuses the dispatch by entry and path, without its content", async (t) => {
  const { dir } = await keyFixture(t, "");
  await writeFile(path.join(dir, "empty"), "\n");
  await writeFile(path.join(dir, "nul"), "sentinel\0value");
  await mkdir(path.join(dir, "directory"));
  for (const [file, reason] of [
    [path.join(dir, "absent"), "which does not exist"],
    [path.join(dir, "directory"), "which is not a regular file"],
    [path.join(dir, "empty"), "which is empty"],
    [path.join(dir, "nul"), "which holds a NUL byte, so it cannot be an environment variable's value"],
    ["relative", "which is neither an absolute path nor one starting with ~/"]
  ] as const) {
    assert.throws(() => readWorkerVariables("codex", { TOKEN: { file } }), (error: unknown) =>
      error instanceof SubstrateRefusedError &&
      error.message === `worker_environment.codex.TOKEN takes its value from ${file}, ${reason}`);
  }
});

test("an inline value looks like a credential by its variable's name and its length", () => {
  const long = "0123456789abcdef";
  assert.deepEqual(inlineCredentialEntries({
    claude: { ANTHROPIC_AUTH_TOKEN: long, ANTHROPIC_API_KEY: "unused", ANTHROPIC_BASE_URL: `https://${long}` },
    codex: { OPENAI_API_KEY: { file: "/keys/openai" }, db_password: long, TLS_KEY: `/keys/${long}`, MAX_TOKENS: long }
  }), ["worker_environment.claude.ANTHROPIC_AUTH_TOKEN", "worker_environment.codex.db_password"]);
});

test("a declared credential is told by the engine's own variable names, or taken from all that could be one", () => {
  const variables = {
    ANTHROPIC_AUTH_TOKEN: { file: "~/keys/gateway" }, ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "short",
    GITHUB_TOKEN: "for-a-tool", ANTHROPIC_BASE_URL: "https://gateway", ANTHROPIC_CUSTOM_HEADERS: "X-Team: core"
  };
  assert.deepEqual(declaredCredentials("claude", variables), [
    { entry: "worker_environment.claude.ANTHROPIC_AUTH_TOKEN", file: "~/keys/gateway", certain: true },
    { entry: "worker_environment.claude.CLAUDE_CODE_OAUTH_TOKEN", file: null, certain: true },
    { entry: "worker_environment.claude.ANTHROPIC_CUSTOM_HEADERS", file: null, certain: false }
  ]);
  for (const engine of ["codex", "opencode", "zcode", "agy"] as const) {
    assert.deepEqual(declaredCredentials(engine, { GATEWAY: "local-demo-12", DEMO_KEY: { file: "/keys/demo" }, BASE_URL: "https://gateway", UNSET_KEY: "" }), [
      { entry: `worker_environment.${engine}.DEMO_KEY`, file: "/keys/demo", certain: false },
      { entry: `worker_environment.${engine}.GATEWAY`, file: null, certain: false }
    ]);
  }
  assert.deepEqual(declaredCredentials("claude", undefined), []);
});

test("any entry could be the credential but one that is plainly another setting", () => {
  const named = (name: string, value: WorkerVariable) => declaredCredentials("codex", { [name]: value }).length === 1;
  for (const [name, value] of [
    ["GATEWAY_AUTH", "short"], ["OPENAI_KEY_2", "short"], ["AWS_ACCESS_KEY_ID", "short"], ["PROXY_AUTHORIZATION", "true"], ["GATEWAY", { file: "~/keys/gateway" }],
    ["GATEWAY", "local-demo-12"], ["GATEWAY", "abc1234"], ["GATEWAY", "/esHmltKP1KFX37nQa4nZg=="], ["GATEWAY", "12345678"], ["GATEWAY", "17329"], ["GATEWAY", "dev"],
    ["GATEWAY", "https://user:pass@gateway.example"], ["GATEWAY", "https://gateway.example?api_key=abc"]
  ] as const) {
    assert.ok(named(name, value), JSON.stringify(value));
  }
  for (const [name, value] of [
    ["BASE_URL", "https://gateway.example/v1"], ["CODEX_HOME", tmpdir()], ["CONFIG", "~/somewhere/else"], ["VERBOSE", "true"]
  ] as const) {
    assert.ok(!named(name, value), name);
  }
});

test("each opencode and zcode worker is launched with what its key file then holds", async (t) => {
  for (const engine of ["opencode", "zcode"] as const) {
    const { dir, key, bin, declared, seen } = await keyFixture(t,
      `if (args[0] === "--version") console.log("1.19.6"); else note();`);
    const opencode = new OpenCodeCliRunner(bin, { workerEnv: declared });
    const zcode = new ZCodeCliRunner(bin, { workerEnv: declared });
    const run = () => engine === "opencode"
      ? opencode.run({ prompt: "work", cwd: dir, providerModel: "fixture/model" })
      : zcode.inspect(["models"], new AbortController().signal);
    assert.equal((await run()).exitCode, 0);
    await writeFile(key, "second-key\n");
    assert.equal((await run()).exitCode, 0);
    assert.deepEqual(await seen(), ["first-key", "second-key"], engine);
    await rm(key);
    await assert.rejects(run(), SubstrateRefusedError);
    assert.equal((await seen()).length, 2, `${engine} started without its key`);
  }
});

test("each agy worker is launched with what its value file then holds", async (t) => {
  const { dir, key } = await keyFixture(t, "");
  const bin = path.join(dir, "agy");
  await writeFile(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptedAgent)} "$@"\n`, { mode: 0o700 });
  const commands = new CommandContainment(new NoWorkerScopes());
  // The scripted agent's whole script is the declared value, so its answer shows which one it was given.
  const adapter = new AgyEngineAdapter({ bin, cwd: dir, commands, workerEnv: { SCRIPTED_ACP_AGENT: { file: key }, HOME: dir } });
  t.after(async () => {
    await adapter.close();
    await commands.close();
  });
  for (const answer of ["first", "second"]) {
    await writeFile(key, JSON.stringify({
      turns: [[{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } } }]]
    }));
    const invocation = adapter.createInvocation("work", { cwd: dir });
    assert.equal((await invocation.runAttempt({ attempt: 1 })).text, answer);
    await invocation.close?.();
  }
});

/** An app-server's body for `keyFixture`: it notes its key at each turn, and `dir/starts` gains a line as it starts. */
const APP_SERVER = `
if (args[0] !== "app-server") process.exit(2);
appendFileSync(dir + "/starts", "started\\n");
let threads = 0;
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: {} });
  else if (method === "config/read") send({ id, result: { config: {}, origins: {} } });
  else if (method === "thread/start") send({ id, result: { thread: { id: "thread-" + ++threads }, model: "fixture" } });
  else if (method === "turn/start") {
    note();
    const { threadId } = params;
    send({ id, result: {} });
    send({ method: "turn/started", params: { threadId } });
    send({ method: "item/completed", params: { threadId, item: { itemType: "agentMessage", text: "done" } } });
    send({ method: "turn/completed", params: { threadId } });
  } else if (id !== undefined) send({ id, error: { code: -32601, message: "no " + method } });
});`;

test("Codex workers are given the key their file holds, and the shared app-server keeps the one it started with", async (t) => {
  const { dir, key, bin, declared, seen } = await keyFixture(t, APP_SERVER);
  const runtime = await createRuntime({ cwd: dir, codexBin: bin, workerEnvironment: { codex: declared } });
  t.after(() => runtime.close());
  assert.equal(await runtime.agent("work", { engine: "codex", maxAttempts: 1 }), "done");
  assert.deepEqual(await seen(), ["first-key"]);
  await writeFile(key, "second-key\n");
  assert.equal(await runtime.agent("work", { engine: "codex", maxAttempts: 1 }), "done");
  assert.deepEqual(await seen(), ["first-key", "first-key"]);
  assert.equal(await readFile(path.join(dir, "starts"), "utf8"), "started\n");
});

test("a held worker's later turn is refused, with no prompt sent, once its key file has gone", async (t) => {
  const { dir, key, bin, declared, seen } = await keyFixture(t, APP_SERVER);
  const runtime = await createRuntime({ cwd: dir, codexBin: bin, workerEnvironment: { codex: declared } });
  t.after(() => runtime.close());
  const session = runtime.createWorkerSession({ engine: "codex", maxAttempts: 2 });
  t.after(() => session.close());
  assert.equal(await session.send("one"), "done");
  assert.equal(await session.send("two"), "done");
  await rm(key);
  assert.equal(await session.send("three"), null);
  assert.equal((await seen()).length, 2, "the refused turn reached the worker");
  const { attempts } = runtime.lastAgentRecord()!;
  assert.equal(attempts.length, 2, "the refusal spends the turn's attempts");
  for (const { failure } of attempts) {
    assert.equal(failure?.kind, "SubstrateRefusedError");
    assert.ok(failure.message.includes(`worker_environment.codex.GATEWAY_KEY takes its value from ${key}, which does not exist`), failure.message);
  }
  await writeFile(key, "back\n");
  assert.equal(await session.send("four"), "done", "the session takes turns again once the file is back");
});

test("each Claude dispatch reads the key file, and a session it owns is stopped after the file has gone", async (t) => {
  const { dir, key, bin, declared, seen } = await keyFixture(t, `
if (args[0] === "--bg") {
  const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1], "utf8"));
  appendFileSync(dir + "/settings", settings.env.GATEWAY_KEY + "\\n");
  note();
  const id = String(Date.now());
  writeFileSync(dir + "/session", JSON.stringify([{ id, sessionId: id, name: args[args.indexOf("--name") + 1],
    kind: "background", cwd: dir, status: "busy", state: "working" }]));
} else if (args[0] === "agents") {
  const rows = existsSync(dir + "/session") ? JSON.parse(readFileSync(dir + "/session", "utf8")) : [];
  console.log(JSON.stringify(rows.map((row) => ({ ...row, pid: process.pid }))));
} else if (args[0] === "stop") {
  writeFileSync(dir + "/session", "[]");
}`);
  class Plane extends ClaudeCliControlPlane {
    override async steer() { return { submitted: true as const }; }
  }
  const plane = new Plane({ claudeBin: bin, projectsDir: dir, reapGraceMs: 0, workerEnv: declared, holdScope: null });
  t.after(() => plane.close());
  await plane.stop(await plane.dispatch({ prompt: "work", name: "one", cwd: dir }));
  await writeFile(key, "second-key\n");
  const second = await plane.dispatch({ prompt: "work", name: "two", cwd: dir });
  assert.deepEqual((await readFile(path.join(dir, "settings"), "utf8")).trim().split("\n"), ["first-key", "second-key"]);
  assert.deepEqual(await seen(), ["first-key", "second-key"]);

  await rm(key);
  await assert.rejects(plane.dispatch({ prompt: "work", name: "three", cwd: dir }), SubstrateRefusedError);
  await plane.stop(second);
  assert.equal(await readFile(path.join(dir, "session"), "utf8"), "[]");
});

test("a run that never uses an engine does not need its key file", async (t) => {
  const { dir, key, declared } = await keyFixture(t, "");
  await rm(key);
  const runtime = await createRuntime({
    cwd: dir, workerEnvironment: { codex: declared, claude: declared, opencode: declared, agy: declared, zcode: declared }
  });
  await runtime.close();
});

test("a call whose key file is missing is refused before its engine starts, whatever attempts it has left", async (t) => {
  const { dir, key, bin, declared, seen } = await keyFixture(t, "note();");
  await rm(key);
  const runtime = await createRuntime({ cwd: dir, codexBin: bin, workerEnvironment: { codex: declared } });
  t.after(() => runtime.close());
  await assert.rejects(runtime.agent("work", { engine: "codex", maxAttempts: 3 }), (error: unknown) =>
    error instanceof SubstrateRefusedError &&
    error.message.includes(`worker_environment.codex.GATEWAY_KEY takes its value from ${key}, which does not exist`));
  assert.deepEqual(await seen(), []);
});
