import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { EngineRegistry, OpenCodeEngineAdapter } from "../../src/engines.js";
import { failedTurnResultOf } from "../../src/errors.js";
import { OpenCodeCliRunner, OpenCodeEngineInvocation, type OpenCodeRunner, type OpenCodeRunResult } from "../../src/opencode-engine.js";
import { OPENCODE_1, OPENCODE_2 } from "../../src/opencode-release.js";
import { openCode1SubagentSessions, openCode2SubagentSessions, type SubagentSessions } from "../../src/opencode-subagent-sessions.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { testOpenCodeModelRegistry, testOpenCodeModels } from "../fixtures/opencode/models.js";

import type { AgentOptions } from "../../src/types.js";

const ids = (read: SubagentSessions) => read.failure ?? read.sessions.map(({ id }) => id);
const stdout = (value: unknown) => ({ stdout: JSON.stringify(value) });

test("opencode 1's subagents are read level by level, each session once", async () => {
  const children: Record<string, string[]> = { ses_a: ["ses_b", "ses_c"], ses_b: ["ses_d"], ses_d: ["ses_a", "ses_c"] };
  const asked: string[] = [];
  const read = await openCode1SubagentSessions("ses_a", async (request) => {
    asked.push(request);
    return stdout((children[request.split("/")[2]!] ?? []).map((id) => ({ id })));
  });
  assert.deepEqual(ids(read), ["ses_b", "ses_c", "ses_d"]);
  assert.deepEqual(asked, ["a", "b", "c", "d"].map((name) => `/session/ses_${name}/children`));

  // A child that names no session is one whose own children cannot be asked for.
  assert.deepEqual(await openCode1SubagentSessions("ses_a", async (request) =>
    stdout(request.includes("ses_a") ? [{ id: "ses_b" }, { title: "no id" }, "ses_c"] : [])),
  { sessions: [{ id: "ses_b" }, { title: "no id" }, {}] });

  assert.deepEqual(await openCode1SubagentSessions("ses_a", async () => ({ failure: "no answer" })), { sessions: [], failure: "no answer" });
  // One session that cannot be asked about costs neither what is known nor what its siblings can tell.
  assert.deepEqual(await openCode1SubagentSessions("ses_a", async (request) =>
    request.includes("ses_b") ? { failure: "HTTP 503" }
      : stdout(request.includes("ses_a") ? [{ id: "ses_b" }, { id: "ses_c" }] : request.includes("ses_c") ? [{ id: "ses_d" }] : [])),
  { sessions: [{ id: "ses_b" }, { id: "ses_c" }, { id: "ses_d" }], failure: "HTTP 503" });
  assert.match(String(ids(await openCode1SubagentSessions("ses_a", async () => ({ stdout: "<html>" })))), /not a JSON list/);
});

test("opencode 2's session list is read back to the worker's start, and only its own descendants are kept", async () => {
  const session = (id: string, parentID: string | undefined, created: number, updated: number) => ({ id, parentID, time: { created, updated } });
  const others = (count: number, updated: number) => Array.from({ length: count }, (_, index) => session(`ses_other_${updated}_${index}`, undefined, 1, updated));
  const pages = [
    // A subagent can be updated after the worker, and a grandchild listed before its parent.
    [session("ses_grandchild", "ses_child", 120, 210), session("ses_a", undefined, 100, 200), ...others(998, 190)],
    // The grandchild and the worker are listed again, having moved between the two requests. The page
    // ends at the moment the worker started, when its first subagent can have been updated too.
    [session("ses_grandchild", "ses_child", 120, 215), session("ses_a", undefined, 100, 200), session("ses_child", "ses_a", 110, 180),
      session("ses_stranger", "ses_other_190_0", 110, 170), ...others(996, 100)],
    [session("ses_first", "ses_a", 100, 100), ...others(999, 99)],
    assert.fail
  ];
  const asked: string[] = [];
  const read = await openCode2SubagentSessions("ses_a", async (request) => {
    asked.push(request);
    return stdout({ data: pages[asked.length - 1], cursor: { next: `page-${asked.length + 1}` } });
  });
  assert.deepEqual(ids(read), ["ses_grandchild", "ses_child", "ses_first"]);
  // The cursor carries the order, and opencode is asked for nothing beside it.
  assert.deepEqual(asked, ["limit=1000&order=desc", "limit=1000&cursor=page-2", "limit=1000&cursor=page-3"].map((query) => `/api/session?${query}`));

  // A later page that fails, or cannot be understood, leaves the subagents already listed.
  for (const [broken, failure] of [[{ failure: "no answer" }, "no answer"], [{ stdout: "<html>" }, "opencode's answer to /api/session holds no list of sessions"]] as const) {
    let page = 0;
    const partial = await openCode2SubagentSessions("ses_a", async () => page++ === 0 ? stdout({ data: pages[0], cursor: { next: "page-2" } }) : broken);
    assert.deepEqual(partial, { sessions: [], failure });
    page = 0;
    const child = session("ses_child", "ses_a", 110, 205);
    assert.deepEqual(await openCode2SubagentSessions("ses_a", async () => page++ === 0
      ? stdout({ data: [child, session("ses_a", undefined, 100, 200), ...others(998, 190)], cursor: { next: "page-2" } }) : broken),
    { sessions: [child], failure });
  }

  const unnamed = { parentID: "ses_a", title: "no id" };
  assert.deepEqual(await openCode2SubagentSessions("ses_a", async () =>
    stdout({ data: [unnamed, { id: "ses_a" }, { title: "a stranger" }] })), { sessions: [unnamed] });

  assert.match(String(ids(await openCode2SubagentSessions("ses_a", async () => stdout({ data: [] })))), /does not list the worker's session ses_a/);
  assert.match(String(ids(await openCode2SubagentSessions("ses_a", async () => stdout({ error: "moved" })))), /no list of sessions/);
});

test("an entry opencode 2 lists unreadably is disclosed, and hides neither its page's subagents nor the next page", async () => {
  const worker = { id: "ses_a", time: { created: 100, updated: 200 } };
  const child = { id: "ses_b", parentID: "ses_a", time: { created: 110, updated: 180 } };
  const others = Array.from({ length: 998 }, (_, index) => ({ id: `ses_other_${index}`, time: { created: 1, updated: 190 } }));
  for (const unreadable of [null, "ses_c", { id: "ses_c", parentID: 7, time: { created: 110, updated: 190 } }]) {
    for (const first of [[worker, ...others, unreadable], [unreadable, worker, ...others]]) {
      let page = 0;
      const read = await openCode2SubagentSessions("ses_a", async () => page++ === 0
        ? stdout({ data: first, cursor: { next: "two" } }) : stdout({ data: [child] }));
      assert.deepEqual(read, { sessions: [child], failure: "opencode listed a session in a form that cannot be read" });
    }
  }
  // A full page that offers no way on is not the end of the list.
  const cut = await openCode2SubagentSessions("ses_a", async () => stdout({ data: [worker, child, ...others] }));
  assert.deepEqual(cut.sessions, [child]);
  assert.match(cut.failure ?? "", /stopped short/);
});

test("a runner asks an opencode 1 server or an opencode 2 command for a worker's subagents", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-subagents-"));
  const bin = path.join(directory, "opencode");
  try {
    await writeFile(bin, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(path.join(directory, "log"))}, args.join(" ") + "\\n");
if (args[0] === "--standalone") console.log(JSON.stringify({ data: [{ id: "ses_a" }, { id: "ses_b", parentID: "ses_a" }] }));
else createServer((request, response) => {
  const children = request.url === "/session/ses_a/children" ? [{ id: "ses_b" }] : [];
  response.writeHead(request.headers.authorization ? 200 : 401).end(JSON.stringify(children));
}).listen(0, "127.0.0.1", function () { console.log("opencode server listening on http://127.0.0.1:" + this.address().port); });
`, { mode: 0o700 });
    for (const release of [OPENCODE_1, OPENCODE_2]) {
      assert.deepEqual(ids(await new OpenCodeCliRunner(bin, { release }).subagentSessions("ses_a", directory)), ["ses_b"]);
    }
    assert.deepEqual((await readFile(path.join(directory, "log"), "utf8")).trim().split("\n"), [
      "serve --hostname 127.0.0.1 --port 0 --mdns=false", "--standalone api get /api/session?limit=1000&order=desc"
    ]);
    const missing = await new OpenCodeCliRunner(path.join(directory, "absent"), { release: OPENCODE_2 }).subagentSessions("ses_a", directory);
    assert.ok("failure" in missing, "an opencode that no longer starts costs the reading alone");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a runner keeps an opencode 2 subagent it was told of when the next request cannot be started", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-removed-"));
  const bin = path.join(directory, "opencode");
  try {
    await writeFile(bin, `#!/usr/bin/env node
import { unlinkSync } from "node:fs";
const others = Array.from({ length: 998 }, (_, index) => ({ id: "ses_other_" + index }));
console.log(JSON.stringify({ data: [{ id: "ses_a" }, { id: "ses_b", parentID: "ses_a" }, ...others], cursor: { next: "two" } }));
unlinkSync(process.argv[1]);
`, { mode: 0o700 });
    const read = await new OpenCodeCliRunner(bin, { release: OPENCODE_2 }).subagentSessions("ses_a", directory);
    assert.deepEqual(read.sessions, [{ id: "ses_b", parentID: "ses_a" }]);
    assert.match(read.failure ?? "", /could not be started \(ENOENT\)/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a runner keeps the subagents opencode told of before it stopped answering, on both releases", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-partial-"));
  const bin = path.join(directory, "opencode");
  try {
    await writeFile(bin, `#!/usr/bin/env node
import { createServer } from "node:http";
const args = process.argv.slice(2);
const child = { id: "ses_b", parentID: "ses_a" };
if (args[0] === "--standalone") {
  if (args.at(-1).includes("cursor=")) process.exit(3);
  const others = Array.from({ length: 998 }, (_, index) => ({ id: "ses_other_" + index }));
  console.log(JSON.stringify({ data: [{ id: "ses_a" }, child, ...others], cursor: { next: "two" } }));
} else createServer((request, response) => {
  if (request.url === "/session/ses_a/children") response.end(JSON.stringify([child]));
  else response.writeHead(503).end();
}).listen(0, "127.0.0.1", function () { console.log("opencode server listening on http://127.0.0.1:" + this.address().port); });
`, { mode: 0o700 });
    for (const [release, failure] of [[OPENCODE_1, /HTTP 503/], [OPENCODE_2, /cursor=two.*exit code 3/]] as const) {
      const read = await new OpenCodeCliRunner(bin, { release }).subagentSessions("ses_a", directory);
      assert.deepEqual(read.sessions, [{ id: "ses_b", parentID: "ses_a" }]);
      assert.match(read.failure ?? "", failure);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const tokens = (input: number, output: number, read = 0) => ({ input, output, reasoning: 0, cache: { read, write: 0 } });
const line = (type: string, part: object) => `${JSON.stringify({ type, sessionID: "ses_a", part: { type: type.replace("_", "-"), ...part } })}\n`;
const answered = line("text", { text: "answer" }) + line("step_finish", { reason: "stop", tokens: tokens(10, 5), cost: 0.5 });

/** One opencode call against a scripted worker, with what its runner was asked after the run. */
async function call(worker: {
  tool?: string; exported?: boolean; exportData?: unknown; exportTokens?: { session?: unknown; message?: unknown }; run?: Partial<OpenCodeRunResult>; subagents?: SubagentSessions; options?: Partial<AgentOptions>;
}) {
  const asked: string[] = [];
  const runner: OpenCodeRunner = {
    run: async () => ({ exitCode: 0, signal: null, stdout: answered, stderr: "", durationMs: 1, ...worker.run }),
    exportSession: async () => {
      asked.push("export");
      if (worker.exported === false) return { status: "command-failed", exitCode: 1, signal: null, stderr: "no export" };
      if (worker.exportData !== undefined) return { status: "ok", ...stdout(worker.exportData) };
      return {
        status: "ok",
        ...stdout({
          info: { tokens: worker.exportTokens === undefined ? tokens(10, 5) : worker.exportTokens.session, cost: 0.5 },
          messages: [{ info: { role: "assistant", finish: "stop", tokens: worker.exportTokens?.message }, parts: [
            ...(worker.tool === undefined ? [] : [{ type: "tool", tool: worker.tool }]), { type: "text", text: "answer" }
          ] }]
        })
      };
    },
    subagentSessions: async (sessionId) => {
      asked.push(`subagents of ${sessionId}`);
      return worker.subagents ?? { sessions: [
        { id: "ses_b", model: { providerID: "gateway", id: "haiku" }, tokens: tokens(100, 20, 300), cost: 0.25 },
        { id: "ses_c", tokens: tokens(1, 1), cost: 0.25 }
      ] };
    },
    deleteSession: async (sessionId) => {
      asked.push(`delete ${sessionId}`);
      return null;
    }
  };
  const runtime: EnsembleRuntime = new EnsembleRuntime({
    engines: new EngineRegistry([new OpenCodeEngineAdapter({
      runner, modelRegistry: testOpenCodeModelRegistry, onEvent: (event) => runtime.handleEngineEvent("opencode", event)
    })]),
    defaultMaxAttempts: 1, budgetCeilings: { opencode: 400 }
  });
  const agent = () => runtime.agent("work", { engine: "opencode", model: testOpenCodeModels[0]!.key, ...worker.options });
  try {
    const output = await agent();
    const attempt = runtime.lastAgentRecord()?.attempts[0];
    const opencode = attempt?.diagnostics?.opencode as { subagent_sessions?: unknown } | undefined;
    return {
      output, asked, spent: runtime.budget.spent("opencode"), usage: attempt?.tokenUsageEvents ?? [],
      diagnostic: opencode?.subagent_sessions,
      next: await agent().then(() => "admitted", (error: Error) => error.name)
    };
  } finally {
    await runtime.close();
  }
}

test("an opencode worker's usage, and the budget that reads it, take in its subagents'", async () => {
  for (const tool of ["task", "subagent", "execute"]) {
    const { spent, usage, diagnostic, next } = await call({ tool });
    assert.equal(spent, 15 + 420 + 2, tool);
    assert.deepEqual(usage.map(({ threadId, last, subagent, raw }) => [threadId, last.totalTokens, subagent, raw.providerModel, raw.cost]), [
      ["ses_a", 15, undefined, testOpenCodeModels[0]!.providerModel, 0.5],
      ["ses_b", 420, { model: "gateway/haiku" }, "gateway/haiku", 0.25],
      ["ses_c", 2, { model: null }, null, 0.25]
    ]);
    assert.deepEqual(usage[1]?.last, {
      inputTokens: 100, cachedInputTokens: 300, cacheCreationInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 0, totalTokens: 420
    });
    assert.deepEqual(diagnostic, { status: "counted", sessions: 2 });
    assert.equal(next, "BudgetExceededError");
  }
});

test("a delegation is seen in opencode 2's own export, and where the stream alone shows it", async () => {
  const exported = (tool?: string) => ({
    info: { tokens: tokens(10, 5), cost: 0.5 },
    messages: [{ type: "assistant", finish: "stop", tokens: tokens(10, 5), content: [
      ...(tool === undefined ? [] : [{ type: "tool", name: tool }]), { type: "text", text: "answer" }
    ] }]
  });
  for (const tool of ["subagent", "execute"]) {
    const streamed = line("tool_use", { type: "tool", tool }) + answered;
    for (const worker of [{ exportData: exported(tool) }, { exportData: exported(), run: { stdout: streamed } }]) {
      const { spent, diagnostic } = await call(worker);
      assert.equal(spent, 437, JSON.stringify(worker));
      assert.deepEqual(diagnostic, { status: "counted", sessions: 2 });
    }
  }
  assert.equal((await call({ exportData: exported("shell") })).spent, 15);
});

test("every step's cache reads and writes are counted, whichever account of the worker is read", async () => {
  const step = (input: number, read: number, write: number) => ({ input, output: 1, reasoning: 2, cache: { read, write } });
  const steps = [step(10, 100, 40), step(20, 30, 5), step(5, 7, 0)];
  const streamed = steps.map((spent, index) =>
    line("text", { text: index === 2 ? "answer" : "working" }) + line("step_finish", { reason: index === 2 ? "stop" : "tool-calls", tokens: spent })).join("");
  const messages = steps.map((spent, index) => ({
    type: "assistant", finish: index === 2 ? "stop" : "tool-calls", tokens: spent, content: [{ type: "text", text: index === 2 ? "answer" : "working" }]
  }));
  const whole = { input: 35, output: 3, reasoning: 6, cache: { read: 137, write: 45 } };
  for (const worker of [
    { run: { stdout: streamed }, exported: false, options: { strip: ["agents"] } },
    { exportData: { info: {}, messages } },
    { exportData: { info: { tokens: whole }, messages: messages.slice(-1) } }
  ] as Parameters<typeof call>[0][]) {
    const { spent, usage } = await call(worker);
    assert.deepEqual(usage.map(({ last }) => last), [{
      inputTokens: 35, cachedInputTokens: 182, cacheCreationInputTokens: 45, outputTokens: 3, reasoningOutputTokens: 6, totalTokens: 226
    }]);
    assert.equal(spent, 226);
  }
});

test("opencode is asked for subagents only where a worker could have had one", async () => {
  for (const [worker, asks] of [
    [{}, false], [{ tool: "bash" }, false], [{ exported: false }, true],
    [{ exported: false, options: { strip: ["agents"] } }, false]
  ] as const) {
    const { asked, spent } = await call(worker as Parameters<typeof call>[0]);
    assert.equal(asked.some((request) => request.startsWith("subagents")), asks, JSON.stringify(worker));
    assert.equal(spent, asks ? 437 : 15);
  }
});

test("a stopped opencode worker's subagents are counted before its session is deleted", async () => {
  const { asked, spent, usage, diagnostic } = await call({
    run: { deadlineExpired: true, exitCode: null, signal: "SIGKILL", turnLeftOpen: true }, options: { timeoutMs: 500 }
  });
  assert.deepEqual(asked.slice(0, 2), ["subagents of ses_a", "delete ses_a"]);
  assert.equal(spent, 437);
  assert.deepEqual(usage.map(({ last }) => last.totalTokens), [15, 420, 2], "the failed attempt keeps what the budget was charged");
  assert.deepEqual(diagnostic, { status: "counted", sessions: 2 });
});

/** A run cancelled once its worker has written, with what its runner was asked and what the archive's roll-up reads. */
async function cancelled(
  read: OpenCodeRunner["subagentSessions"], onReading: () => void = () => undefined
) {
  const deletions: (number | undefined)[] = [];
  let working!: () => void;
  const ready = new Promise<void>((resolve) => { working = resolve; });
  const runner: OpenCodeRunner = {
    run: async ({ signal, onData }) => {
      onData?.(answered);
      working();
      await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
      return { exitCode: null, signal: "SIGKILL", stdout: answered, stderr: "", durationMs: 1, turnLeftOpen: true };
    },
    exportSession: async () => assert.fail("a cancelled run must not export"),
    subagentSessions: (...asked) => { const reading = read(...asked); onReading(); return reading; },
    deleteSession: async (_sessionId, _cwd, _onCommandStop, timeoutMs) => { deletions.push(timeoutMs); return null; }
  };
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ runner, modelRegistry: testOpenCodeModelRegistry })]), defaultMaxAttempts: 1
  });
  const call = runtime.agent("work", { engine: "opencode", model: testOpenCodeModels[0]!.key }).catch(() => undefined);
  await ready;
  await runtime.close("interrupted");
  await call;
  const attempt = runtime.lastAgentRecord()?.attempts[0];
  assert.equal(attempt?.failure?.kind, "run-interrupted");
  assert.equal(attempt?.rawOutput, "answer");
  assert.equal(attempt?.workerExit?.signal, "SIGKILL");
  return {
    deletions, resolvedModel: attempt?.resolvedModel,
    spent: attempt?.tokenUsageEvents.map(({ last, subagent }) => [last.totalTokens, subagent?.model]),
    diagnostic: (attempt?.diagnostics?.opencode as { subagent_sessions?: unknown } | undefined)?.subagent_sessions
  };
}

const haiku = { id: "ses_b", model: { providerID: "gateway", id: "haiku" }, tokens: tokens(100, 20) };

test("a cancelled opencode worker's subagents are read before its session is deleted, and booked under their own model", async () => {
  const { deletions, spent, diagnostic, resolvedModel } = await cancelled(async (_sessionId, _cwd, signal) => {
    assert.equal(signal?.aborted, false, "the cancellation that stopped the worker must not stop the reading");
    return { sessions: [haiku] };
  });
  assert.deepEqual(spent, [[15, undefined], [120, "gateway/haiku"]]);
  assert.deepEqual(diagnostic, { status: "counted", sessions: 1 });
  assert.equal(resolvedModel, testOpenCodeModels[0]!.providerModel);
  assert.equal(deletions.length, 1);
});

test("a cancelled worker with no subagent keeps its own usage and says nothing of subagents", async () => {
  const { spent, diagnostic } = await cancelled(async () => ({ sessions: [] }));
  assert.deepEqual(spent, [[15, undefined]]);
  assert.equal(diagnostic, undefined);
});

test("reading a cancelled worker's subagents ends after five seconds, disclosed, and leaves the deletion the rest of ten", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const sessions of [[], [haiku]]) {
    const { deletions, spent, diagnostic } = await cancelled((_sessionId, _cwd, signal) => new Promise((resolve) => {
      signal!.addEventListener("abort", () => resolve({ sessions, failure: "ended by SIGTERM" }), { once: true });
    }), () => context.mock.timers.tick(5_000));
    assert.deepEqual(deletions, [5_000]);
    assert.deepEqual(spent, [[15, undefined], ...sessions.map(() => [120, "gateway/haiku"])]);
    const { status, error } = diagnostic as { status: string; error: string };
    assert.equal(status, sessions.length === 0 ? "unavailable" : "incomplete");
    assert.match(error, /being stopped.*within 5 seconds/);
  }
});

test("a worker stopped by a bound of its own has its subagents read within the same five seconds", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const bound of [{ deadlineExpired: true }, { whitespaceLimitReached: true }, { brokenRetryPromise: "went silent" }] as Partial<OpenCodeRunResult>[]) {
    const deletions: (number | undefined)[] = [];
    const settled = await new OpenCodeEngineInvocation({
      prompt: "work", cwd: "/work", providerModel: "fixture/model", modelKey: "fixture", options: { timeoutMs: 500 },
      runner: {
        run: async () => ({ exitCode: null, signal: "SIGKILL", stdout: answered, stderr: "", durationMs: 1, turnLeftOpen: true, ...bound }),
        exportSession: async () => assert.fail("a stopped run must not export"),
        subagentSessions: (_sessionId, _cwd, signal) => new Promise((resolve) => {
          signal!.addEventListener("abort", () => resolve({ sessions: [haiku], failure: "ended by SIGTERM" }), { once: true });
          context.mock.timers.tick(5_000);
        }),
        deleteSession: async (_sessionId, _cwd, _onCommandStop, timeoutMs) => { deletions.push(timeoutMs); return null; }
      }
    }).runAttempt({ attempt: 1 }).catch((error: unknown) => failedTurnResultOf(error));
    assert.deepEqual(deletions, [5_000], JSON.stringify(bound));
    assert.deepEqual(settled?.tokenUsageEvents.map(({ last }) => last.totalTokens), [15, 120]);
    assert.match(JSON.stringify(settled?.diagnostics), /"incomplete".*within 5 seconds/);
  }
});

test("subagents opencode cannot report leave the worker's answer and own usage, and are disclosed", async () => {
  const { output, usage, diagnostic } = await call({ tool: "task", subagents: { sessions: [], failure: "no answer" } });
  assert.equal(output, "answer");
  assert.deepEqual(usage.map(({ last }) => last.totalTokens), [15]);
  assert.deepEqual(diagnostic, { status: "unavailable", error: "no answer" });
});

test("a subagent session that cannot be read whole is named as unread, with what could be read still counted", async () => {
  const model = { providerID: "gateway", id: "haiku" };
  const { usage, diagnostic } = await call({ tool: "task", subagents: { sessions: [
    { id: "ses_b", model, tokens: tokens(100, 20) },
    { id: "ses_c", model },
    { id: "ses_d", tokens: { input: 7, output: "many" } },
    { model, tokens: tokens(1, 1) }
  ] } });
  assert.deepEqual(usage.map(({ last }) => last.totalTokens), [15, 120, 7, 2]);
  assert.deepEqual(diagnostic, { status: "incomplete", sessions: 4, unread: [
    { session_id: "ses_c", model: "gateway/haiku" }, { session_id: "ses_d", model: null }, { session_id: null, model: "gateway/haiku" }
  ] });
});

test("a worker whose session was never named has its subagents disclosed as unread, unless it did nothing", async () => {
  const unnamed = answered.replaceAll('"sessionID":"ses_a",', "");
  for (const run of [{ stdout: unnamed }, { stdout: unnamed, deadlineExpired: true, exitCode: null }]) {
    const { asked, diagnostic } = await call({ run, options: { timeoutMs: 500 } });
    assert.deepEqual(asked, []);
    assert.equal((diagnostic as { status?: string } | undefined)?.status, "unavailable");
  }
  assert.equal((await call({ run: { stdout: unnamed }, options: { strip: ["agents"] } })).diagnostic, undefined);
  assert.equal((await call({ run: { stdout: "", exitCode: 1 } })).diagnostic, undefined);
});

test("a subagent already read keeps its spend and model where opencode then stops answering", async () => {
  const { usage, diagnostic } = await call({ tool: "task", subagents: {
    sessions: [{ id: "ses_b", model: { providerID: "gateway", id: "haiku" }, tokens: tokens(10, 4) }], failure: "HTTP 503"
  } });
  assert.deepEqual(usage.map(({ last, subagent }) => [last.totalTokens, subagent?.model]), [[15, undefined], [14, "gateway/haiku"]]);
  assert.deepEqual(diagnostic, { status: "incomplete", sessions: 1, unread: [], error: "HTTP 503" });
});

test("a subagent's count that is no count of tokens is left out and named as unread", async () => {
  const model = { providerID: "gateway", id: "haiku" };
  for (const count of [-12, 1.5, "12"]) {
    const { usage, spent, diagnostic } = await call({ tool: "task", subagents: { sessions: [
      { id: "ses_b", model, tokens: { ...tokens(0, 2), input: count } }
    ] } });
    assert.deepEqual(usage.map(({ last }) => last.totalTokens), [15, 2]);
    assert.equal(spent, 17);
    assert.deepEqual(diagnostic, { status: "incomplete", sessions: 1, unread: [{ session_id: "ses_b", model: "gateway/haiku" }] });
  }
});

test("a worker's streamed usage stands where its export shows none or less, whatever its subagents report", async () => {
  for (const exportTokens of [{}, { session: tokens(0, 0) }, { session: null, message: tokens(3, 1) }, { session: { ...tokens(0, 5), input: -10 } }]) {
    for (const tool of ["task", "bash"]) {
      const { usage, spent } = await call({ tool, exportTokens });
      assert.deepEqual(usage.map(({ threadId, last }) => [threadId, last.totalTokens]),
        [["ses_a", 15], ...(tool === "task" ? [["ses_b", 420], ["ses_c", 2]] : [])], JSON.stringify(exportTokens));
      assert.equal(usage[0]?.last.unreadable, undefined);
      assert.equal(spent, tool === "task" ? 437 : 15);
    }
  }
});

test("a worker's own count that is no count of tokens marks its usage", async () => {
  const stdout = line("text", { text: "answer" }) + line("step_finish", { reason: "stop", tokens: { ...tokens(0, 5), input: -10 } });
  const { usage, spent } = await call({ exported: false, run: { stdout }, options: { strip: ["agents"] } });
  assert.deepEqual(usage.map(({ last }) => [last.totalTokens, last.unreadable]), [[5, 1]]);
  assert.equal(spent, 5);
});

test("a worker's step that does not tell its spend whole marks its usage, unless the export tells it", async () => {
  const step = (part: object) => line("step_finish", { reason: "stop", ...part });
  for (const [bad, total] of [
    [{}, 12], [{ tokens: "14" }, 12], [{ tokens: { ...tokens(0, 2), input: null } }, 14], [{ tokens: { input: 1, output: 1 } }, 14],
    [{ tokens: { ...tokens(1, 1), cache: undefined } }, 14]
  ] as const) {
    const run = { stdout: line("text", { text: "answer" }) + step({ tokens: tokens(10, 2) }) + step(bad) };
    for (const worker of [{ exportTokens: {} }, { exported: false }, { exportTokens: { message: tokens(10, 2) } }]) {
      const { usage } = await call({ ...worker, tool: "task", run });
      assert.deepEqual([usage[0]?.last.totalTokens, usage[0]?.last.unreadable], [total, 1], JSON.stringify([bad, worker]));
      assert.deepEqual(usage.slice(1).map(({ last }) => last.totalTokens), [420, 2]);
    }
    const { usage: [told] } = await call({ run, exportTokens: { session: tokens(20, 6) } });
    assert.deepEqual([told?.last.totalTokens, told?.last.unreadable], [26, undefined]);
  }
  const totalAlone = { stdout: line("text", { text: "answer" }) + step({ tokens: { total: 9 } }) };
  const { usage: [event] } = await call({ run: totalAlone, exported: false, options: { strip: ["agents"] } });
  assert.deepEqual([event?.last.totalTokens, event?.last.unreadable], [9, undefined]);
});

test("an export that cannot be used does not show that a worker delegated nothing", async () => {
  const assistant = (parts: unknown) => ({ messages: [{ info: { role: "assistant" }, parts }] });
  for (const exportData of [{}, { messages: "bad" }, { messages: [] }, { messages: ["bad"] }, assistant("bad"), assistant([{ type: "text", text: " " }])]) {
    const told = await call({ exportData });
    assert.deepEqual(told.usage.map(({ last }) => last.totalTokens), [15, 420, 2], JSON.stringify(exportData));
    assert.deepEqual(told.diagnostic, { status: "counted", sessions: 2 });
    const untold = await call({ exportData, subagents: { sessions: [], failure: "no answer" } });
    assert.deepEqual(untold.diagnostic, { status: "unavailable", error: "no answer" });
    assert.equal((await call({ exportData, subagents: { sessions: [] } })).diagnostic, undefined);
  }
});

test("a subagent whose model or provider name is missing or blank ran on a model opencode did not name", async () => {
  for (const model of [{ providerID: "p", id: "" }, { providerID: "p", id: "  " }, { providerID: "", id: "child" }, { providerID: "\t", id: "child" }, { id: "child" }]) {
    const { usage, diagnostic } = await call({ tool: "task", subagents: { sessions: [{ id: "ses_b", model, tokens: tokens(12, 2) }, { id: "ses_c", model }] } });
    assert.deepEqual([usage[1]?.last.totalTokens, usage[1]?.subagent, usage[1]?.raw.providerModel], [14, { model: null }, null], JSON.stringify(model));
    assert.deepEqual(diagnostic, { status: "incomplete", sessions: 2, unread: [{ session_id: "ses_c", model: null }] });
  }
});
