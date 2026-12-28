import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { EngineRegistry, OpenCodeEngineAdapter } from "../../src/engines.js";
import {
  CapabilityStripUnsupportedError, EngineShutdownError, LeanStartUnsupportedError, SubstrateRefusedError, failedTurnResultOf, partialWorkerTextOf
} from "../../src/errors.js";
import { OpenCodeCliRunner, OpenCodeEngineInvocation, type OpenCodeRunResult } from "../../src/opencode-engine.js";
import { OPENCODE_1, OPENCODE_2, openCodeReleaseOf } from "../../src/opencode-release.js";
import { createRuntime, EnsembleRuntime } from "../../src/runtime.js";
import { testOpenCodeModelRegistry, testOpenCodeModels } from "../fixtures/opencode/models.js";

const fixture = (name: string) => readFile(path.join("test/fixtures/opencode", name), "utf8");

test("each opencode release is told apart by its version line and given the arguments it takes", () => {
  for (const line of ["1.19.6\n", "opencode v1.20.0"]) assert.equal(openCodeReleaseOf(line), OPENCODE_1, line);
  for (const line of ["opencode v2.6.7\n", "2.0.0", "opencode v11.1.0", "local build"]) assert.equal(openCodeReleaseOf(line), OPENCODE_2, line);

  const selection = { providerModel: "gateway/proof", variant: "low", cwd: "/work" };
  assert.deepEqual(OPENCODE_1.runArguments(selection), [
    "run", "--auto", "--format", "json", "--model", "gateway/proof", "--dir", "/work", "--title", "ensemble-worker", "--variant", "low"
  ]);
  const opening = OPENCODE_2.runArguments(selection);
  assert.equal(opening[0], "run");
  for (const flag of ["--standalone", "--auto", "--archived"]) assert.ok(opening.includes(flag), flag);
  for (const [flag, value] of [["--format", "json"], ["--model", "gateway/proof#low"], ["--title", "ensemble-worker"]] as const) {
    assert.equal(opening[opening.indexOf(flag) + 1], value, flag);
  }
  assert.ok(!OPENCODE_1.runArguments({ ...selection, variant: undefined }).includes("--variant"));
  assert.ok(OPENCODE_2.runArguments({ ...selection, variant: undefined }).includes("gateway/proof"));
  // A run that continues a session keeps the title the session has.
  assert.deepEqual(OPENCODE_1.runArguments({ ...selection, sessionId: "ses_a" }), [
    "run", "--auto", "--format", "json", "--model", "gateway/proof", "--dir", "/work", "--session", "ses_a", "--variant", "low"
  ]);
  assert.deepEqual(OPENCODE_2.runArguments({ ...selection, sessionId: "ses_a" }), [
    "run", "--standalone", "--auto", "--format", "json", "--model", "gateway/proof#low", "--session", "ses_a"
  ]);
  assert.deepEqual(OPENCODE_1.exportArguments("ses_a"), ["export", "ses_a"]);
  assert.deepEqual(OPENCODE_2.exportArguments("ses_a"), ["--standalone", "session", "export", "ses_a"]);
});

/** An opencode that prints the contents of `version`, logs its other commands and fails them on request. */
async function withOpenCode(body: (opencode: {
  directory: string; bin: string; setVersion(text: string): Promise<void>; commands(): Promise<string[]>;
}) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-release-"));
  const bin = path.join(directory, "opencode");
  try {
    await writeFile(bin, `#!/bin/sh
cd '${directory}'
echo "$1 $2" >> commands
if [ "$1" = --version ]; then
  [ -s version ] || { echo 'no such interpreter' >&2; exit 126; }
  exec cat version
fi
[ "$(cat)" != fail ]
`, { mode: 0o700 });
    await body({
      directory, bin,
      setVersion: (text) => writeFile(path.join(directory, "version"), text),
      commands: async () => (await readFile(path.join(directory, "commands"), "utf8")).trim().split("\n")
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("a runner asks opencode's version once, and again after a run fails", async () => {
  await withOpenCode(async ({ directory, bin, setVersion, commands }) => {
    const runner = new OpenCodeCliRunner(bin);
    const run = (prompt: string) => runner.run({ prompt, cwd: directory, providerModel: "fixture/model" });
    await setVersion("1.19.6");
    assert.equal((await run("one")).exitCode, 0);
    assert.equal((await runner.exportSession("ses_a", directory)).status, "ok");
    await setVersion("opencode v2.6.7");
    assert.equal((await run("fail")).exitCode, 1);
    assert.equal((await run("two")).exitCode, 0);
    assert.equal((await runner.exportSession("ses_a", directory)).status, "ok");
    assert.deepEqual(await commands(), [
      "--version ", "run --auto", "export ses_a", "run --auto", "--version ", "--standalone session", "run --standalone", "--standalone session"
    ]);
  });
});

test("a session longer than a pipe carries is exported whole on both releases, and no file is left behind", async (t) => {
  const launcherTmp = process.env.TMPDIR;
  t.after(() => { if (launcherTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = launcherTmp; });
  await withOpenCode(async ({ directory, bin, setVersion }) => {
    const session = JSON.stringify({ info: { id: "ses_a" }, messages: ["é".repeat(400_000)] });
    await writeFile(path.join(directory, "session.json"), session);
    // As opencode 1.19.6 does, it ends well having written no more than the pipe held.
    await writeFile(bin, `#!/bin/sh
[ "$1" = --version ] && exec cat '${directory}/version'
case "$*" in *export*) ;; *) exit 0;; esac
echo 'Exporting session' >&2
if [ -p /dev/stdout ]; then head -c 131072 '${directory}/session.json'; else cat '${directory}/session.json'; fi
`);
    const scratch = path.join(directory, "tmp");
    await mkdir(scratch);
    for (const version of ["1.19.6", "opencode v2.6.7"]) {
      await setVersion(version);
      process.env.TMPDIR = scratch;
      const read = await new OpenCodeCliRunner(bin).exportSession("ses_a", directory);
      assert.ok(read.status === "ok" && read.stdout === session, version);
      assert.deepEqual(await readdir(scratch), []);

      process.env.TMPDIR = path.join(directory, "absent");
      const unread = await new OpenCodeCliRunner(bin).exportSession("ses_a", directory);
      assert.ok(unread.status === "command-failed" && unread.refusal === undefined, "opencode itself refused nothing");
      assert.deepEqual([unread.exitCode, unread.signal], [null, null]);
      assert.match(unread.stderr, /^`opencode export` was not run, because no temporary file could be opened for its output: ENOENT/);
    }
  });
});

test("a runner asks opencode's version again after a stripped worker is refused", async () => {
  await withOpenCode(async ({ directory, bin, setVersion, commands }) => {
    const runner = new OpenCodeCliRunner(bin);
    const stripped = () => runner.run({ prompt: "one", cwd: directory, providerModel: "fixture/model", strip: ["skills"] });
    await setVersion("1.19.6");
    await assert.rejects(stripped(), CapabilityStripUnsupportedError);
    await setVersion("opencode v2.6.7");
    await assert.rejects(stripped(), CapabilityStripUnsupportedError);
    assert.deepEqual(await commands(), ["--version ", "debug config", "--version ", "--standalone session", "--standalone debug"]);
  });
});

test("workers that start together wait for one opencode 2 command to open the data store", async () => {
  await withOpenCode(async ({ directory, bin, setVersion, commands }) => {
    // Until one command has finished, another started beside it fails, as two servers creating the store do.
    await writeFile(bin, `#!/bin/sh
cd '${directory}'
echo "$1 $2" >> commands
[ "$1" = --version ] && exec cat version
[ -e store ] && exit 0
mkdir opening || { echo 'Standalone server exited before reporting readiness' >&2; exit 1; }
sleep 0.2
touch store
`);
    await setVersion("opencode v2.6.7");
    const runner = new OpenCodeCliRunner(bin);
    const run = () => runner.run({ prompt: "one", cwd: directory, providerModel: "fixture/model" });
    const results = await Promise.all([run(), run(), run()]);
    assert.deepEqual(results.map(({ exitCode, stderr }) => ({ exitCode, stderr })), Array(3).fill({ exitCode: 0, stderr: "" }));
    assert.deepEqual(await commands(), ["--version ", "--standalone session", ...Array<string>(3).fill("run --standalone")]);
  });
});

test("an opencode 2 that could not open its data store is opened again for the next worker", async () => {
  await withOpenCode(async ({ directory, bin, setVersion, commands }) => {
    await writeFile(bin, `#!/bin/sh
cd '${directory}'
echo "$1 $2" >> commands
[ "$1" = --version ] && exec cat version
[ "$2" != session ] || [ -e store ] || { touch store; exit 1; }
`);
    await setVersion("opencode v2.6.7");
    const runner = new OpenCodeCliRunner(bin);
    const run = () => runner.run({ prompt: "one", cwd: directory, providerModel: "fixture/model" });
    for (let worker = 0; worker < 3; worker += 1) assert.equal((await run()).exitCode, 0);
    const opened = ["--version ", "--standalone session", "run --standalone"];
    assert.deepEqual(await commands(), [...opened, ...opened, "run --standalone"]);
  });
});

test("an opencode that cannot name its version is refused as the worker's substrate and is asked again", async () => {
  await withOpenCode(async ({ directory, bin, setVersion, commands }) => {
    const runner = new OpenCodeCliRunner(bin);
    const run = () => runner.run({ prompt: "one", cwd: directory, providerModel: "fixture/model" });
    await assert.rejects(run(), (error: unknown) => error instanceof SubstrateRefusedError &&
      error.message === "`opencode --version` failed with exit code 126: no such interpreter");
    // After a worker has run, the same trouble costs only its export.
    assert.deepEqual(await runner.exportSession("ses_a", directory), {
      status: "command-failed", exitCode: 126, signal: null, stderr: "`opencode --version` failed with exit code 126: no such interpreter"
    });
    await setVersion("opencode v2.6.7");
    assert.equal((await run()).exitCode, 0);
    assert.deepEqual(await commands(), ["--version ", "--version ", "--version ", "--standalone session", "run --standalone"]);
  });
});

test("a call to an opencode that cannot name its version is refused at once, whatever attempts it has left", async () => {
  await withOpenCode(async ({ directory, commands }) => {
    const runtime = await createRuntime({
      cwd: directory, openCodeModels: testOpenCodeModels,
      workerEnvironment: { opencode: { PATH: `${directory}:${process.env.PATH ?? ""}` } }
    });
    try {
      await assert.rejects(
        runtime.agent("answer", { engine: "opencode", model: testOpenCodeModels[0]!.key, maxAttempts: 3 }), SubstrateRefusedError);
    } finally {
      await runtime.close();
    }
    assert.deepEqual(await commands(), ["--version"]);
  });
});

function attempt(run: Partial<OpenCodeRunResult>, exported: string | null, timeoutMs?: number) {
  return new OpenCodeEngineInvocation({
    prompt: "answer", cwd: "/work", providerModel: "gateway/gpt-6-luna", modelKey: "luna",
    options: timeoutMs === undefined ? {} : { timeoutMs },
    runner: {
      run: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", durationMs: 1, ...run }),
      subagentSessions: async () => ({ sessions: [] }),
      exportSession: async () => exported === null
        ? { status: "command-failed", exitCode: 1, signal: null, stderr: "Session not found" }
        : { status: "ok", stdout: exported },
      deleteSession: async () => null
    }
  }).runAttempt({ attempt: 1 });
}

test("an opencode 2 session gives the same answer and usage from its stream and its export", async () => {
  const [stream, exported] = await Promise.all([fixture("release-2-run.jsonl"), fixture("release-2-export.json")]);
  for (const [stdout, session] of [
    [stream, null],
    // Without its text and usage events, only the export can supply them.
    [`${stream.split("\n")[0]}\n`, exported]
  ] as const) {
    const result = await attempt({ stdout }, session);
    assert.equal(result.attemptFailure, undefined);
    assert.equal(result.text, "```text\n/work\nMARK-9316\n```");
    assert.deepEqual(result.tokenUsageEvents[0]?.last, {
      cachedInputTokens: 5_292, cacheCreationInputTokens: 0, inputTokens: 5_348, outputTokens: 48, reasoningOutputTokens: 0, totalTokens: 10_688
    });
  }
});

test("an opencode attempt's spend is opencode's own total for the session, unless its messages show more", async () => {
  const stdout = lines({ type: "step_start", sessionID: "ses_a", part: { type: "step-start" } });
  const tokens = (input: number) => ({ input, output: 10, reasoning: 0, cache: { read: 0, write: 0 } });
  const messages = [100, 200].map((input) => ({ type: "assistant", content: [{ type: "text", text: "answer" }], tokens: tokens(input) }));
  for (const [info, total] of [[{ tokens: tokens(900) }, 910], [{ tokens: tokens(0) }, 320], [{}, 320]] as const) {
    const result = await attempt({ stdout }, JSON.stringify({ info, messages }));
    assert.equal(result.tokenUsageEvents[0]?.last.totalTokens, total);
  }
});

/** One session as each source tells it: the run's stream, and the export each release prints. */
function session(...messages: Array<{ text?: string; finish: string; summary?: boolean }>): { stream: string; exports: string[] } {
  const content = (text: string | undefined) => text === undefined ? [] : [{ type: "text", text }];
  return {
    stream: lines(...messages.flatMap(({ text, finish }) => [
      { type: "step_start", sessionID: "ses_a", part: { type: "step-start" } },
      ...content(text).map((part) => ({ type: "text", sessionID: "ses_a", part })),
      { type: "step_finish", sessionID: "ses_a", part: { type: "step-finish", reason: finish } }
    ])),
    exports: [
      JSON.stringify({ messages: messages.map(({ text, ...info }) => ({ info: { role: "assistant", ...info }, parts: content(text) })) }),
      JSON.stringify({ messages: messages.map(({ text, ...fields }) => ({ type: "assistant", ...fields, content: content(text) })) })
    ]
  };
}

test("an opencode worker's answer is the text of the message that ended its turn, from either release's export and from the stream", async () => {
  const narration = { text: "Looking at the file.", finish: "tool-calls" };
  const answer = { text: "The answer.", finish: "stop" };
  const silence = { finish: "stop" };
  for (const [name, messages, expected] of [
    ["narration before the answer", [narration, answer], answer.text],
    ["an answer cut at the output limit", [narration, { text: "The ans", finish: "length" }], "The ans"],
    ["an answer a filter stopped", [narration, { text: "The ans", finish: "content-filter" }], "The ans"],
    ["an answer whose provider named no reason", [narration, { text: "The answer.", finish: "unknown" }], "The answer."],
    ["a message with nothing to add after the answer", [narration, answer, silence], answer.text],
    ["narration, then a final message with no text", [narration, silence], null],
    ["an answer the worker then went back on with more work", [answer, narration, silence], null],
    ["a turn that ended on tool calls", [narration], null]
  ] as const) {
    const { stream, exports } = session(...messages);
    for (const exported of [null, ...exports]) {
      const result = await attempt({ stdout: stream }, exported);
      if (expected === null) {
        assert.equal(result.attemptFailure?.kind, "empty-output", name);
        assert.equal(result.text, messages.map((message) => "text" in message ? message.text : "").filter(Boolean).join("\n"), `${name}: the record keeps what was written`);
      } else {
        assert.equal(result.attemptFailure, undefined, name);
        assert.equal(result.text, expected, name);
      }
      assert.equal(result.transcripts?.[0]?.partial === true, ["tool-calls", "length", "content-filter"].includes(messages.at(-1)!.finish), name);
    }
  }
});

test("the summary opencode 1 writes when it compacts a session is not the worker's answer", async () => {
  const { stream, exports } = session({ text: "The answer.", finish: "stop" }, { text: "## Goal", finish: "stop", summary: true }, { finish: "stop" });
  assert.equal((await attempt({ stdout: stream }, exports[0]!)).text, "The answer.");
});

test("an opencode worker that only narrated is retried as one that gave an empty answer", async () => {
  const runs = [session({ text: "Looking.", finish: "tool-calls" }, { finish: "stop" }), session({ text: "The answer.", finish: "stop" })];
  const prompts: string[] = [];
  const runtime = new EnsembleRuntime({
    defaultMaxAttempts: 2,
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ modelRegistry: testOpenCodeModelRegistry, runner: {
      run: async ({ prompt }) => {
        prompts.push(prompt);
        return { exitCode: 0, signal: null, stdout: runs[prompts.length - 1]!.stream, stderr: "", durationMs: 1 };
      },
      subagentSessions: async () => ({ sessions: [] }),
      exportSession: async () => ({ status: "ok", stdout: runs[prompts.length - 1]!.exports[1]! }),
      deleteSession: async () => null
    } })])
  });
  assert.equal(await runtime.agent("answer", { engine: "opencode", model: testOpenCodeModels[0]!.key }), "The answer.");
  assert.match(prompts[1]!, /empty-output/);
  const [first] = runtime.lastAgentRecord()?.attempts ?? [];
  assert.equal(first?.rawOutput, "Looking.");
  assert.equal(first?.classification?.class, "output");
});

test("a refused opencode strip can be dropped, but a refused lean launch advances to an isolated fallback", async () => {
  const [first, second] = testOpenCodeModels;
  assert.ok(first && second && first.providerModel !== second.providerModel);
  const { stream, exports } = session({ text: "The answer.", finish: "stop" });
  for (const asked of ["lean", "strip"] as const) {
    const runs: unknown[] = [];
    const runtime = new EnsembleRuntime({
      defaultMaxAttempts: 1,
      engines: new EngineRegistry([new OpenCodeEngineAdapter({ modelRegistry: testOpenCodeModelRegistry, runner: {
        run: async ({ providerModel, lean, strip }) => {
          runs.push([providerModel, lean === true, strip ?? []]);
          if (lean === true && providerModel === first.providerModel) throw new LeanStartUnsupportedError("opencode", "`opencode models` failed with exit code 1");
          if (strip !== undefined && strip.length > 0) throw new CapabilityStripUnsupportedError("opencode", strip, "`opencode debug config` failed with exit code 1");
          return { stdout: stream, stderr: "", exitCode: 0, signal: null, durationMs: 1 };
        },
        subagentSessions: async () => ({ sessions: [] }),
        exportSession: async () => ({ status: "ok", stdout: exports[1]! }),
        deleteSession: async () => null
      } })])
    });
    assert.equal(await runtime.agent("answer", {
      engine: "opencode", model: first.key, fallback: [{ engine: "opencode", model: second.key }],
      ...(asked === "lean" ? { lean: true } : { strip: ["skills"] })
    }), "The answer.");
    const record = runtime.lastAgentRecord()!;
    if (asked === "lean") {
      assert.deepEqual(runs, [[first.providerModel, true, []], [second.providerModel, true, []]]);
      assert.equal(record.attempts[0]?.classification?.class, "availability");
      assert.match(record.attempts[0]?.failure?.message ?? "", /opencode models.*exit code 1/);
      assert.equal(record.unhonouredOptions, undefined);
    } else {
      assert.deepEqual(runs, [[first.providerModel, false, ["skills"]], [first.providerModel, false, []]]);
      assert.equal(record.attempts.length, 1);
      assert.deepEqual(record.unhonouredOptions?.map(({ option, requested }) => [option, requested]), [["strip", ["skills"]]]);
    }
    await runtime.close();
  }
});

test("a held opencode worker keeps provider isolation through extra context, retries and later turns", async () => {
  const runs: boolean[] = [];
  const { stream, exports } = session({ text: "Answered.", finish: "stop" });
  let available = false;
  const runtime = new EnsembleRuntime({
    lean: true, defaultMaxAttempts: 2,
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ modelRegistry: testOpenCodeModelRegistry, runner: {
      run: async ({ lean, onLeanContext }) => {
        runs.push(lean === true);
        if (!available) throw new LeanStartUnsupportedError("opencode", "cannot read the operator profile");
        onLeanContext?.("managed instructions");
        return { stdout: stream, stderr: "", exitCode: 0, signal: null, durationMs: 1 };
      },
      subagentSessions: async () => ({ sessions: [] }),
      exportSession: async () => ({ status: "ok", stdout: exports[1]! }),
      deleteSession: async () => null
    } })])
  });
  const options = { engine: "opencode", model: testOpenCodeModels[0]!.key } as const;
  const held = runtime.createWorkerSession(options);
  try {
    await assert.rejects(runtime.agent("one shot", options), SubstrateRefusedError);
    available = true;
    assert.equal(await held.send("first"), "Answered.");
    assert.equal(runtime.lastAgentRecord()?.unhonouredOptions?.[0]?.reason, "managed instructions");
    available = false;
    assert.equal(await held.send("next"), null);
    assert.equal(runtime.lastAgentRecord()?.attempts.length, 2);
    available = true;
    assert.equal(await held.send("last"), "Answered.");
    assert.deepEqual(runs, [true, true, true, true, true]);
  } finally {
    await held.close();
    await runtime.close();
  }
});

test("a held opencode worker keeps its session where a strip stops holding on a later turn, and the turn runs without it", async () => {
  const runs: unknown[] = [];
  let holds = true;
  const answers = ["First.", "Second.", "Third."].map((text) => session({ text, finish: "stop" }));
  let answered = 0;
  const runtime = new EnsembleRuntime({
    defaultMaxAttempts: 1,
    engines: new EngineRegistry([new OpenCodeEngineAdapter({ modelRegistry: testOpenCodeModelRegistry, runner: {
      run: async ({ strip, sessionId }) => {
        runs.push([strip ?? [], sessionId]);
        if (!holds && strip !== undefined && strip.length > 0) throw new CapabilityStripUnsupportedError("opencode", ["skills"], "a rule allows skill");
        return { stdout: answers[answered++]!.stream, stderr: "", exitCode: 0, signal: null, durationMs: 1 };
      },
      subagentSessions: async () => ({ sessions: [] }),
      exportSession: async () => ({ status: "ok", stdout: answers[answered - 1]!.exports[1]! }),
      deleteSession: async () => null
    } })])
  });
  const held = runtime.createWorkerSession({ engine: "opencode", model: testOpenCodeModels[0]!.key, strip: ["skills"] });
  try {
    assert.equal(await held.send("one"), "First.");
    assert.equal(runtime.lastAgentRecord()?.unhonouredOptions, undefined);
    holds = false;
    for (const text of ["Second.", "Third."]) {
      assert.equal(await held.send("next"), text);
      const record = runtime.lastAgentRecord();
      assert.equal(record?.attempts.length, 1);
      assert.deepEqual(record.unhonouredOptions?.map(({ requested, reason }) => [requested, reason]), [[["skills"], "a rule allows skill"]]);
      assert.deepEqual(record.strip, { requested: ["skills"], enforcement: {} });
    }
    assert.deepEqual(runs, [[["skills"], undefined], [["skills"], "ses_a"], [[], "ses_a"], [[], "ses_a"]]);
  } finally {
    await held.close();
    await runtime.close();
  }
});

test("an opencode attempt cut short keeps the text of every step it had finished", async () => {
  const { stream } = session({ text: "First.", finish: "tool-calls" }, { text: "Second.", finish: "tool-calls" });
  await assert.rejects(attempt({ stdout: stream, exitCode: null, signal: "SIGTERM", deadlineExpired: true }, null, 50), (error: unknown) =>
    partialWorkerTextOf(error) === "First.\nSecond." && failedTurnResultOf(error)?.text === "First.\nSecond.");
  const failed = await attempt({ stdout: stream, stderr: "disk full", exitCode: 1 }, null);
  assert.equal(failed.text, "First.\nSecond.");

  const invocation: OpenCodeEngineInvocation = new OpenCodeEngineInvocation({
    prompt: "answer", cwd: process.cwd(), providerModel: "gateway/proof", modelKey: "proof", options: {},
    runner: {
      run: async () => {
        void invocation.close();
        return { exitCode: null, signal: "SIGTERM", stdout: stream, stderr: "", durationMs: 1 };
      },
      subagentSessions: async () => ({ sessions: [] }),
      exportSession: async () => assert.fail("a cancelled run must not export"),
      deleteSession: async () => null
    }
  });
  await assert.rejects(invocation.runAttempt({ attempt: 1 }), (error: unknown) =>
    error instanceof EngineShutdownError && partialWorkerTextOf(error) === "First.\nSecond.");
});

const retrying = { type: "retry", sessionID: "ses_a", attempt: 1, error: { type: "provider.rate-limit", message: "slow down", status: 429 } };
const lines = (...events: object[]) => events.map((event) => `${JSON.stringify(event)}\n`).join("");

test("an error opencode 2 retried past is not the run's failure, and names what held up a run cut off by its deadline", async () => {
  const recovered = lines(retrying, { type: "text", sessionID: "ses_a", part: { type: "text", text: "recovered" } });
  const result = await attempt({ stdout: recovered }, null);
  assert.equal(result.attemptFailure, undefined);
  assert.equal(result.text, "recovered");

  await assert.rejects(attempt({ stdout: lines(retrying), exitCode: null, signal: "SIGTERM", deadlineExpired: true }, null, 50),
    /opencode turn timed out after 50ms: opencode run failed: slow down/);

  const later = await attempt({ stdout: recovered, stderr: "disk full", exitCode: 1 }, null);
  assert.equal(later.attemptFailure?.message, "opencode run failed: disk full");
});

test("an opencode 2 error keeps its type and status, and one raised before a session exists is not exported", async () => {
  const refused = await attempt({ exitCode: 1, stdout: lines(retrying, {
    type: "error", sessionID: "ses_a", error: { type: "provider.quota", message: "no credit", status: 402 }
  }) }, null);
  assert.equal(refused.attemptFailure?.message, "opencode run failed: no credit");
  const { session_export: refusedExport, ...refusal } = refused.diagnostics?.opencode as Record<string, unknown>;
  assert.deepEqual(refusal, { http_status: 402, error_type: "provider.quota" });
  assert.equal((refusedExport as { status: string }).status, "command-failed");

  const early = await attempt({ exitCode: 1, stdout: lines({
    type: "error", sessionID: "", error: { type: "provider.no-route", message: "Model unavailable: gateway/nope" }
  }) }, "{}");
  assert.deepEqual(early.diagnostics?.opencode, { session_export: { status: "no-session-id" }, error_type: "provider.no-route" });
});

test("an opencode 2 export reports the message and tool errors that ended a session without an answer", async () => {
  const stdout = lines({ type: "step_start", sessionID: "ses_a", part: { type: "step-start" } });
  const tool = { type: "tool", name: "shell", state: { status: "error", error: { type: "tool.failed", message: "not allowed" } } };
  for (const [message, expected] of [
    [{ content: [tool] }, "opencode run failed: tool shell failed: not allowed"],
    [{ content: [tool], error: { type: "provider.internal", message: "upstream broke" } }, "opencode run failed: upstream broke"]
  ] as const) {
    const exported = JSON.stringify({ messages: [{ type: "user", text: "answer" }, { type: "assistant", ...message }, { type: "idle" }] });
    assert.equal((await attempt({ stdout }, exported)).attemptFailure?.message, expected);
  }
});

test("an opencode 2 worker that died reports how it ended, not the marks its death left on the session", async () => {
  const stdout = lines({ type: "step_start", sessionID: "ses_a", part: { type: "step-start" } });
  const error = { type: "aborted", message: "Step interrupted" };
  for (const message of [
    { content: [], error },
    { content: [{ type: "tool", name: "shell", state: { status: "error", error } }] }
  ]) {
    const exported = JSON.stringify({ messages: [{ type: "assistant", ...message }] });
    const killed = await attempt({ stdout, exitCode: null, signal: "SIGKILL" }, exported);
    assert.deepEqual(killed.attemptFailure, {
      kind: "opencode-worker-lost", message: "the worker was lost: its opencode process was ended by signal SIGKILL before its turn completed"
    });
    const interrupted = await attempt({ stdout }, exported);
    assert.equal(interrupted.attemptFailure?.kind, "opencode-run-error");
    assert.match(interrupted.attemptFailure?.message ?? "", /Step interrupted/);
  }
});

/** Runs one worker, on the runtime's own engine, over an opencode 2 whose run is the shell commands given. */
async function withRetryingOpenCode(
  run: string, options: { retryPromiseSilenceTimeoutMs?: number; maxAttempts?: number },
  body: (answer: unknown, attempts: NonNullable<ReturnType<EnsembleRuntime["lastAgentRecord"]>>["attempts"]) => void
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-retry-"));
  const bin = path.join(directory, "opencode");
  const line = (event: object) => `echo '${JSON.stringify({ sessionID: "ses_a", ...event })}'`;
  await writeFile(bin, `#!/bin/sh
[ "$1" = --version ] && { echo 'opencode v2.6.7'; exit 0; }
[ "$1" = --standalone ] && { echo '{"data":[{"id":"ses_a"}]}'; exit 0; }
retry() { ${line({ type: "retry", error: retrying.error })}; }
finish() { ${line({ type: "step_finish", part: { type: "step-finish", reason: "tool-calls" } })}; }
say() { ${line({ type: "text", part: { type: "text", text: "WORDS" } })}; }
${line({ type: "step_start", part: { type: "step-start" } })}
${run}
`, { mode: 0o700 });
  const { retryPromiseSilenceTimeoutMs, maxAttempts = 1 } = options;
  const runtime = await createRuntime({
    cwd: directory, openCodeModels: testOpenCodeModels,
    workerEnvironment: { opencode: { PATH: `${directory}:${process.env.PATH ?? ""}` } },
    ...(retryPromiseSilenceTimeoutMs === undefined ? {} : { retryPromiseSilenceTimeoutMs })
  });
  try {
    const answer = await runtime.agent("answer", { engine: "opencode", model: testOpenCodeModels[0]!.key, maxAttempts });
    body(answer, runtime.lastAgentRecord()?.attempts ?? []);
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test("an opencode 2 worker that promises a retry and goes silent is stopped, and its next attempt runs", async () => {
  const run = "if [ -e tried ]; then say; exit 0; fi; touch tried; say; finish; retry; exec sleep 60";
  await withRetryingOpenCode(run, { retryPromiseSilenceTimeoutMs: 200, maxAttempts: 2 }, (answer, attempts) => {
    assert.equal(answer, "WORDS");
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0]?.failure, {
      kind: "opencode-retry-promise-broken", message: "opencode was silent for 200ms after a promised retry: slow down"
    });
    assert.equal(attempts[0]?.classification?.rule, "opencode.retry-promise-broken");
    assert.equal(attempts[0]?.rawOutput, "WORDS");
    assert.deepEqual(attempts[0]?.diagnostics?.opencode, { http_status: 429, error_type: "provider.rate-limit" });
  });
});

test("an opencode 2 worker is stopped at its eleventh promise in a row, and not for retries it recovers from", async () => {
  await withRetryingOpenCode("for i in $(seq 20); do retry; done; say; exec sleep 60", {}, (answer, attempts) => {
    assert.equal(answer, null);
    assert.deepEqual(attempts.map(({ failure }) => failure), [{
      kind: "opencode-retry-promise-broken", message: "opencode promised 11 retries in a row without progress: slow down"
    }]);
  });
  const ten = "for i in $(seq 10); do retry; done";
  await withRetryingOpenCode(`${ten}; finish; ${ten}; say`, {}, (answer, attempts) => {
    assert.equal(answer, "WORDS");
    assert.equal(attempts.length, 1);
  });
});
