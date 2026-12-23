import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { unestablishedStopsOf } from "../../src/contained-command.js";
import type { EngineAttemptResult } from "../../src/engines.js";
import { EngineShutdownError, failedTurnResultOf } from "../../src/errors.js";
import { OpenCodeCliRunner, OpenCodeEngineInvocation, type OpenCodeRunResult } from "../../src/opencode-engine.js";
import { presentOperationalError } from "../../src/operator-diagnosis.js";
import { OPENCODE_1, OPENCODE_2, type OpenCodeRelease } from "../../src/opencode-release.js";
import { waitForCondition } from "../wait-for-condition.js";

const SESSION = "ses_open";

/**
 * An opencode 2 as far as a stop sees it. `opencode run` drives a turn on a
 * server it started, which dies at once of any SIGTERM. Told to end, it has
 * that server cancel the turn and exits 143; without the server it exits 1
 * and the turn stays open. `turn` says which it was, and `commands` lists
 * what else opencode was asked.
 */
async function withOpenCode2(body: (opencode: {
  directory: string; bin: string; turn(): Promise<string>; commands(): Promise<string[]>;
}) => Promise<void>, { stuck = false, undeletable = false, output = "" } = {}): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-open-turn-"));
  const bin = path.join(directory, "opencode");
  const read = (name: string) => readFile(path.join(directory, name), "utf8").catch(() => "");
  try {
    await writeFile(bin, `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
process.chdir(${JSON.stringify(directory)});
const args = process.argv.slice(2);
if (args[0] !== "run") {
  appendFileSync("commands", args.join(" ") + "\\n");
  if (${undeletable}) console.error("the store is locked");
  process.exit(${undeletable ? 1 : 0});
}
const server = spawn("sleep", ["infinity"], { detached: true, stdio: "ignore" });
process.on("SIGTERM", () => setTimeout(() => {
  if (${stuck}) return;
  if (server.exitCode !== null || server.signalCode !== null) process.exit(1);
  writeFileSync("turn", "cancelled");
  server.kill();
  process.exit(143);
}, 200));
writeFileSync("turn", "open");
const say = (type, text) => console.log(JSON.stringify({ type, sessionID: "${SESSION}", part: { type, text } }));
say("text", "half the work");
${output}
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    await body({ directory, bin, turn: () => read("turn"), commands: async () => (await read("commands")).split("\n").filter(Boolean) });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function invocationOf(runner: OpenCodeCliRunner, cwd: string, timeoutMs?: number) {
  return new OpenCodeEngineInvocation({
    prompt: "work", cwd, providerModel: "fixture/model", modelKey: "fixture", runner,
    options: timeoutMs === undefined ? {} : { timeoutMs }
  });
}

const promise = `console.log(JSON.stringify({ type: "retry", sessionID: "${SESSION}", error: { message: "busy" } }));`;
for (const [ending, output] of [
  ["cancellation", ""], ["deadline", ""],
  ["broken retry promise", promise]
] as const) {
  test(`an opencode 2 worker stopped by ${ending} cancels its turn before its server ends`, async () => {
    await withOpenCode2(async ({ directory, bin, turn, commands }) => {
      const runner = new OpenCodeCliRunner(bin, { release: OPENCODE_2, retryPromiseSilenceTimeoutMs: 100 });
      const invocation = invocationOf(runner, directory, ending === "deadline" ? 2_000 : undefined);
      const settled = invocation.runAttempt({ attempt: 1 }).then(() => undefined, (error: unknown) => error);
      if (ending === "cancellation") {
        await waitForCondition(async () => await turn() === "open", "the turn to start");
        await invocation.close();
      }
      await settled;
      assert.equal(await turn(), "cancelled");
      assert.deepEqual((await commands()).filter((command) => command.includes("delete")), [], "a cancelled turn's session stays in the operator's list");
    }, { output });
  });
}

for (const undeletable of [false, true]) test(`an opencode 2 worker that does not cancel its turn in time has its session deleted${undeletable ? ", or disclosed where opencode cannot" : ""}`, async () => {
  await withOpenCode2(async ({ directory, bin, turn, commands }) => {
    const release: OpenCodeRelease = { ...OPENCODE_2, openTurns: { ...OPENCODE_2.openTurns!, cancelMs: 300 } };
    const invocation = invocationOf(new OpenCodeCliRunner(bin, { release, killGraceMs: 100 }), directory);
    const attempt = assert.rejects(invocation.runAttempt({ attempt: 1 }), (error: unknown) => {
      const stops = unestablishedStopsOf(failedTurnResultOf(error)?.diagnostics);
      assert.equal(stops.length, undeletable ? 1 : 0);
      if (undeletable) assert.match(stops[0]!.reason, /could not be deleted: the store is locked\./);
      return true;
    });
    await waitForCondition(async () => await turn() === "open", "the turn to start");
    await invocation.close();
    await attempt;
    assert.equal(await turn(), "open");
    assert.deepEqual(await commands(), [SUBAGENT_READ, `--standalone session delete ${SESSION}`]);
  }, { stuck: true, undeletable });
});

test("only a stopped or killed opencode 2 run that did not cancel its turn leaves it open", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-left-open-"));
  try {
    const bin = path.join(directory, "opencode");
    const leftOpen = async (ending: string, release: OpenCodeRelease, timeoutMs?: number) => {
      await writeFile(bin, `#!/bin/sh\n${ending}\n`, { mode: 0o700 });
      const result = await new OpenCodeCliRunner(bin, { release }).run({
        prompt: "work", cwd: directory, providerModel: "fixture/model", ...(timeoutMs === undefined ? {} : { timeoutMs })
      });
      return result.turnLeftOpen === true;
    };
    const stopped = (code: number) => `trap 'exit ${code}' TERM; while :; do sleep 0.05; done`;
    assert.deepEqual(await Promise.all([OPENCODE_2].map(async (release) => [
      await leftOpen("exit 0", release),
      await leftOpen("exit 1", release),
      await leftOpen("kill -9 $$", release),
      await leftOpen(stopped(143), release, 500),
      await leftOpen(stopped(0), release, 500),
      await leftOpen(stopped(1), release, 500)
    ])), [[false, false, true, false, false, true]]);
    assert.equal(await leftOpen("kill -9 $$", OPENCODE_1), false, "opencode 1 resumes nothing");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a lean opencode worker's deadline says to drop lean beside the deadline, and an ordinary one's does not", async () => {
  for (const lean of [true, false]) {
    const invocation = new OpenCodeEngineInvocation({
      prompt: "work", cwd: "/work", providerModel: "fixture/model", modelKey: "fixture", options: { timeoutMs: 10, lean },
      runner: {
        run: async () => ({ exitCode: 143, signal: null, stdout: "", stderr: "", durationMs: 1, deadlineExpired: true }),
        subagentSessions: async () => ({ sessions: [] }),
        exportSession: async () => assert.fail("a stopped run is not exported"),
        deleteSession: async () => assert.fail("its turn was cancelled")
      }
    });
    const error = await invocation.runAttempt({ attempt: 1 }).catch((failure: unknown) => failure);
    const notice = presentOperationalError(error) ?? "";
    assert.match(notice, /raise or remove timeoutMs/);
    for (const account of [(error as Error).message, notice]) {
      assert.equal(/drop `lean` from the call/.test(account), lean, account);
    }
  }
});

test("an open turn whose session was never named is disclosed with how to find it", async () => {
  for (const [signal, deadlineExpired] of [["SIGKILL", true], ["SIGTERM", true], ["SIGKILL", false]] as const) {
    const settled = await new OpenCodeEngineInvocation({
      prompt: "work", cwd: "/work", providerModel: "fixture/model", modelKey: "fixture", options: { timeoutMs: 10 },
      runner: {
        run: async () => ({ exitCode: null, signal, stdout: "", stderr: "", durationMs: 1, deadlineExpired, turnLeftOpen: true }),
        subagentSessions: async () => ({ sessions: [] }),
        exportSession: async () => assert.fail("there is no session to export"),
        deleteSession: async () => assert.fail("there is no session to delete")
      }
    }).runAttempt({ attempt: 1 }).catch((failure: unknown) => failedTurnResultOf(failure));
    const stops = unestablishedStopsOf(settled?.diagnostics);
    if (signal === "SIGTERM") {
      assert.deepEqual(stops, [], "opencode had not yet opened a session");
    } else {
      assert.equal(stops.length, 1);
      assert.match(stops[0]!.reason, /in \/work with `opencode --standalone session list`.*`opencode --standalone session delete <id>`/);
    }
  }
});

for (const lost of [false, true]) {
  test(`an open turn that cannot be deleted is disclosed with the command that clears it, ${lost ? "after its session is read" : "with no export"}`, async () => {
    const asked: string[] = [];
    const run: OpenCodeRunResult = {
      exitCode: null, signal: "SIGKILL", stdout: `${JSON.stringify({ type: "text", sessionID: SESSION, part: { type: "text", text: "half" } })}\n`,
      stderr: "", durationMs: 1, deadlineExpired: !lost, turnLeftOpen: true
    };
    const result = await new OpenCodeEngineInvocation({
      prompt: "work", cwd: "/work", providerModel: "fixture/model", modelKey: "fixture", options: { timeoutMs: 10 },
      runner: {
        run: async () => run,
        subagentSessions: async (id) => { asked.push(`subagents ${id}`); return { sessions: [] }; },
        exportSession: async (id) => { asked.push(`export ${id}`); return { status: "command-failed", exitCode: 1, signal: null, stderr: "" }; },
        deleteSession: async (id) => { asked.push(`delete ${id}`); return "the store is locked"; }
      }
    }).runAttempt({ attempt: 1 }).catch((error: unknown) => failedTurnResultOf(error));
    assert.deepEqual(asked, [...(lost ? [`export ${SESSION}`] : []), `subagents ${SESSION}`, `delete ${SESSION}`]);
    assert.equal(result?.text, "half");
    const [stop, ...others] = unestablishedStopsOf(result?.diagnostics);
    assert.equal(others.length, 0);
    assert.equal(stop?.owner, `opencode session ${SESSION}`);
    assert.match(stop?.reason ?? "", /the store is locked.*`opencode --standalone session delete ses_open`/);
  });
}

/** How opencode 2 is asked for a worker's subagents where no usable export shows whether it started any. */
const SUBAGENT_READ = "--standalone api get /api/session?limit=1000&order=desc";
const lostServer = { type: "unknown", message: "Transport: ECONNRESET: The socket connection was closed unexpectedly." };
const refused = { type: "provider.auth", message: "refused", status: 401 };
const idle = (error?: object) => ({ type: "idle", outcome: error === undefined ? "succeeded" : "failed", ...(error === undefined ? {} : { error }) });
for (const { ending, printed, messages, deleted } of [
  { ending: "lost its server in the middle of the turn", printed: lostServer, messages: [{ type: "user" }], deleted: true },
  { ending: "lost its server while a subagent worked on after the turn", printed: lostServer, messages: [idle()], deleted: true },
  { ending: "lost its server while a subagent worked on after the turn failed", printed: lostServer, messages: [idle(refused)], deleted: true },
  { ending: "left a session that cannot be read", printed: refused, messages: null, deleted: true },
  { ending: "ended with its turn's failure", printed: refused, messages: [{ type: "user" }, idle(refused)], deleted: false },
  { ending: "ended with an earlier turn's failure, after its background work", printed: refused, messages: [idle(refused), idle()], deleted: false }
]) {
  for (const undeletable of deleted ? [false, true] : [false]) {
    test(`an opencode 2 run that ${ending} ${deleted ? undeletable ? "is disclosed where its session cannot be deleted" : "has its session deleted" : "keeps its session"}`, async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-failed-run-"));
      try {
        const bin = path.join(directory, "opencode");
        const asked = path.join(directory, "asked");
        await writeFile(bin, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "run") {
  console.log(${JSON.stringify(JSON.stringify({ type: "error", sessionID: SESSION, error: printed }))});
  process.exit(1);
}
appendFileSync(${JSON.stringify(asked)}, args.join(" ") + "\\n");
if (args.includes("export") && ${messages !== null}) console.log(${JSON.stringify(JSON.stringify({ info: { id: SESSION }, messages }))});
if (args.includes("export") ? ${messages === null} : ${undeletable}) {
  console.error("the store is locked");
  process.exit(1);
}
`, { mode: 0o700 });
        const result = await invocationOf(new OpenCodeCliRunner(bin, { release: OPENCODE_2 }), directory).runAttempt({ attempt: 1 });
        assert.deepEqual((await readFile(asked, "utf8")).trim().split("\n"), [
          `--standalone session export ${SESSION}`,
          SUBAGENT_READ,
          ...(deleted ? [`--standalone session delete ${SESSION}`] : [])
        ]);
        assert.equal(result.attemptFailure?.kind, printed === lostServer ? "opencode-worker-lost" : "opencode-run-error");
        const stops = unestablishedStopsOf(result.diagnostics);
        assert.equal(stops.length, undeletable ? 1 : 0);
        if (undeletable) {
          assert.equal(stops[0]!.owner, `opencode session ${SESSION}`);
          assert.match(stops[0]!.reason, /the store is locked.*may resume it.*`opencode --standalone session delete ses_open`/);
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
}

test("a run that failed before it had a session leaves nothing to delete or disclose", async () => {
  const result = await new OpenCodeEngineInvocation({
    prompt: "work", cwd: "/work", providerModel: "fixture/model", modelKey: "fixture", options: {},
    runner: {
      run: async () => ({
        exitCode: 1, signal: null, stderr: "", durationMs: 1, turnMayBeOpen: true,
        stdout: `${JSON.stringify({ type: "error", sessionID: "", error: lostServer })}\n`
      }),
      subagentSessions: async () => assert.fail("there is no session to read subagents of"),
      exportSession: async () => assert.fail("there is no session to export"),
      deleteSession: async () => assert.fail("there is no session to delete")
    }
  }).runAttempt({ attempt: 1 });
  assert.deepEqual(unestablishedStopsOf(result.diagnostics), []);
});

for (const cancelled of [true, false]) for (const profileStays of cancelled ? [false, true] : [true]) {
  const when = [
    ...(cancelled ? ["the worker is cancelled just after"] : []),
    ...(profileStays ? ["its private profile cannot be removed"] : [])
  ].join(" and ");
  for (const undeletable of [false, true]) {
    test(`a run that lost its server has its session ${undeletable ? "disclosed where it cannot be deleted" : "deleted"} when ${when}`, async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-late-cancel-"));
      try {
        const bin = path.join(directory, "opencode");
        const asked = path.join(directory, "asked");
        await writeFile(bin, `#!/bin/sh
if [ "$1" = run ]; then
  echo '${JSON.stringify({ type: "error", sessionID: SESSION, error: lostServer })}'
  exit 1
fi
echo "$*" >> '${asked}'
case "$*" in *delete*) ;; *) exit 1 ;; esac
${undeletable ? "echo 'the store is locked' >&2; exit 1" : "exit 0"}
`, { mode: 0o700 });
        let closing: Promise<void> | undefined;
        const release: OpenCodeRelease = {
          ...OPENCODE_2,
          prepareLaunch: async ({ env }) => ({
            env,
            close: async () => {
              // The run is over and its result not yet read.
              if (cancelled) closing = invocation.close();
              if (profileStays) throw new Error("the profile is busy");
            }
          })
        };
        const invocation = invocationOf(new OpenCodeCliRunner(bin, { release }), directory);
        const settled = await invocation.runAttempt({ attempt: 1 }).catch((error: unknown) => error);
        await closing;
        assert.equal(settled instanceof EngineShutdownError, cancelled);
        assert.deepEqual((await readFile(asked, "utf8")).trim().split("\n"), [
          ...(cancelled ? [] : [`--standalone session export ${SESSION}`]),
          SUBAGENT_READ,
          `--standalone session delete ${SESSION}`
        ]);
        const { diagnostics } = settled instanceof Error ? failedTurnResultOf(settled) ?? {} : settled as EngineAttemptResult;
        const stops = unestablishedStopsOf(diagnostics);
        assert.equal(stops.length, undeletable ? 1 : 0);
        if (undeletable) assert.match(stops[0]!.reason, /the store is locked.*may resume it.*`opencode --standalone session delete ses_open`/);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
}
