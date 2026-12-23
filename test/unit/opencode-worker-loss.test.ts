import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { EngineRegistry, OpenCodeEngineAdapter } from "../../src/engines.js";
import { RunRecordWriter } from "../../src/run-record.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { testOpenCodeModelRegistry } from "../fixtures/opencode/models.js";

import type { OpenCodeRunResult } from "../../src/opencode-engine.js";

const SESSION = "ses_lost";
const event = (type: string, rest: object) => ({ type, sessionID: SESSION, ...rest });
const text = (words: string) => event("text", { part: { type: "text", text: words } });
const step = (reason: string, words: string) => [
  event("step_start", { part: { type: "step-start" } }), text(words), event("step_finish", { part: { type: "step-finish", reason } })
];
/** A step as opencode names its message, and the promise to try one again. */
const namedStep = (messageID: string, reason: string, words: string) => [
  event("step_start", { part: { type: "step-start", messageID } }), event("text", { part: { type: "text", text: words, messageID } }),
  event("step_finish", { part: { type: "step-finish", reason, messageID } })
];
const overloaded = (messageID?: string) =>
  event("retry", { attempt: 2, ...(messageID === undefined ? {} : { messageID }), error: { type: "provider.internal", message: "overloaded" } });
const fetchAdvice = "For more information, pass `verbose: true` in the second argument to fetch()";
const reset = "ECONNRESET: The socket connection was closed unexpectedly.";
/** What `opencode run` 2.6.7 prints when its private server is killed, and what it prints of a provider's own lost connection. */
const serverGone = { type: "unknown", message: `Transport: ${reset} ${fetchAdvice}` };
const providerGone = { type: "provider.transport", message: `${reset} ${fetchAdvice}` };
const user = { type: "user", text: "work" };
const assistant = (finish: string, words: string, rest: object = {}) =>
  ({ type: "assistant", finish, content: [{ type: "text", text: words }], ...rest });
const succeeded = { type: "idle", outcome: "succeeded" };
const interrupted = assistant("error", "half an ans", { error: { type: "aborted", message: "Step interrupted" } });

interface Ending {
  how: string;
  run: Partial<OpenCodeRunResult>;
  events: object[];
  /** The exported session's messages; absent, the export fails. */
  messages?: object[];
  kind: "opencode-worker-lost" | "opencode-run-error" | "opencode-configuration-error";
  /** The rule that sends the call down its chain, where the kind alone does not say. */
  rule?: string;
  message: RegExp;
  kept: string;
  partial: boolean;
}

const killed = { exitCode: null, signal: "SIGKILL" } as const;
const failed = { exitCode: 1, signal: null } as const;
const endings: Ending[] = [
  { how: "was killed between two steps, on opencode 1", run: killed, events: step("tool-calls", "I will look first."),
    messages: [{ info: { role: "assistant", finish: "tool-calls" }, parts: [{ type: "text", text: "I will look first." }] }, { info: { role: "assistant" }, parts: [] }],
    kind: "opencode-worker-lost", message: /its opencode process was ended by signal SIGKILL before its turn completed$/, kept: "I will look first.", partial: true },
  { how: "was killed in the middle of a message, on opencode 2", run: killed, events: step("tool-calls", "").slice(0, 1), messages: [user, interrupted],
    kind: "opencode-worker-lost", message: /ended by signal SIGKILL/, kept: "half an ans", partial: true },
  { how: "answered SIGTERM by exiting", run: { exitCode: 143, signal: null }, events: [text("so far")],
    kind: "opencode-worker-lost", message: /ended by signal SIGTERM/, kept: "so far", partial: true },
  { how: "was killed after a tool of its own failed", run: killed,
    events: [text("so far"), event("tool_use", { part: { type: "tool", tool: "bash", state: { status: "error", error: "no such file" } } })],
    kind: "opencode-worker-lost", message: /ended by signal SIGKILL/, kept: "so far", partial: true },
  { how: "was killed while opencode waited to try its provider again", run: killed,
    events: [text("so far"), event("retry", { attempt: 2, error: { type: "provider.internal", message: "overloaded" } })],
    kind: "opencode-worker-lost", message: /ended by signal SIGKILL .*trying again after: overloaded$/, kept: "so far", partial: true },
  { how: "lost its server", run: failed, events: [...step("tool-calls", "I will look first."), event("error", { error: serverGone })],
    messages: [user, assistant("tool-calls", "I will look first.")],
    kind: "opencode-worker-lost", message: new RegExp(`private opencode server it ran on died before the run ended \\(${reset}\\)$`), kept: "I will look first.", partial: true },
  { how: "lost its server, with no session to read", run: failed, events: [text("so far"), event("error", { error: serverGone })],
    kind: "opencode-worker-lost", message: /private opencode server it ran on died/, kept: "so far", partial: true },
  { how: "lost its server once its turn was over", run: failed, events: [...step("stop", "Done."), event("error", { error: serverGone })],
    messages: [user, assistant("stop", "Done."), succeeded],
    kind: "opencode-worker-lost", message: /private opencode server it ran on died/, kept: "Done.", partial: false },
  { how: "lost its server once its turn was over, with no session to read", run: failed,
    events: [...step("stop", "Done."), event("error", { error: serverGone })],
    kind: "opencode-worker-lost", message: /private opencode server it ran on died/, kept: "Done.", partial: false },
  { how: "lost its server after its answer was cut at the output limit", run: failed,
    events: [...step("length", "The ans"), event("error", { error: serverGone })], messages: [user, assistant("length", "The ans"), succeeded],
    kind: "opencode-worker-lost", message: /private opencode server it ran on died/, kept: "The ans", partial: true },
  { how: "lost its server in a turn that background work had opened", run: failed,
    events: [...step("stop", "Done."), event("error", { error: serverGone })], messages: [user, assistant("stop", "Done."), succeeded, user],
    kind: "opencode-worker-lost", message: /private opencode server it ran on died/, kept: "Done.", partial: true },
  { how: "lost its server after its turn had failed", run: failed,
    events: [text("so far"), event("error", { error: serverGone })],
    messages: [user, assistant("error", "so far", { error: providerGone }), { type: "idle", outcome: "failed", error: providerGone }],
    kind: "opencode-worker-lost", message: /private opencode server it ran on died/, kept: "so far", partial: true },
  // What a call still being retried leaves undone, and what only the stream or only the session holds.
  ...([
    ["its process", killed, []], ["its server", failed, [event("error", { error: serverGone })]]
  ] as const).flatMap(([what, run, ending]): Ending[] => {
    const kind = "opencode-worker-lost" as const;
    const message = what === "its process" ? /ended by signal SIGKILL/ : /private opencode server it ran on died/;
    const looked = assistant("tool-calls", "Checking.");
    const opened = [event("step_start", { part: { type: "step-start" } }), text("More text")];
    const both = { run, kind, message };
    return [
      { ...both, how: `lost ${what} with a call being retried after an answer`, events: [...step("stop", "Done."), overloaded(), ...ending],
        kept: "Done.", partial: true },
      { ...both, how: `lost ${what} with a call being retried after a reply cut at the output limit`,
        events: [...step("length", "The ans"), overloaded(), ...ending], kept: "The ans", partial: true },
      { ...both, how: `lost ${what} with a call being retried that the session, over by its record, does not show`,
        events: [...step("stop", "Done."), overloaded(), ...ending], messages: [user, assistant("stop", "Done."), succeeded], kept: "Done.", partial: true },
      { ...both, how: `lost ${what} with a retried message its session marks as failed`,
        events: [...namedStep("msg_1", "tool-calls", "Checking."), overloaded("msg_2"), ...ending],
        messages: [user, { id: "msg_1", ...looked }, { id: "msg_2", ...assistant("error", "", { error: { type: "aborted", message: "Step interrupted" } }) }],
        kept: "Checking.", partial: true },
      { ...both, how: `lost ${what} in a step its session had not stored`, events: [...step("tool-calls", "Checking."), ...opened, ...ending],
        messages: [user, looked], kept: "Checking.\nMore text", partial: true },
      { ...both, how: `lost ${what} in a later turn its session had not stored`, events: [...step("stop", "Done."), ...opened, ...ending],
        messages: [user, assistant("stop", "Done."), succeeded], kept: "Done.\nMore text", partial: true },
      { ...both, how: `lost ${what} in a step its session had stored in part`,
        events: [...namedStep("msg_1", "tool-calls", "Checking."), ...namedStep("msg_2", "tool-calls", "More text"), ...ending],
        messages: [user, { id: "msg_1", ...looked }, { id: "msg_2", ...assistant("error", "More", { error: { type: "aborted", message: "Step interrupted" } }) }],
        kept: "Checking.\nMore text", partial: true },
      { ...both, how: `lost ${what} in a step that its session shows more of than its stream`, events: [...step("tool-calls", "Checking."), ...ending],
        messages: [user, looked, assistant("error", "More text", { error: { type: "aborted", message: "Step interrupted" } })],
        kept: "Checking.\nMore text", partial: true }
    ];
  }),
  { how: "was killed after a retried message was finished in its session", run: killed,
    events: [...namedStep("msg_1", "tool-calls", "Checking."), overloaded("msg_2")],
    messages: [user, { id: "msg_1", ...assistant("tool-calls", "Checking.") }, { id: "msg_2", ...assistant("stop", "Done.") }, succeeded],
    kind: "opencode-run-error", message: /was ended by signal SIGKILL$/, kept: "Checking.\nDone.", partial: false },
  { how: "was killed once an answer its session had not stored was over", run: killed,
    events: [...step("tool-calls", "Checking."), ...step("stop", "Done.")], messages: [user, assistant("tool-calls", "Checking.")],
    kind: "opencode-run-error", message: /was ended by signal SIGKILL$/, kept: "Checking.\nDone.", partial: false },
  { how: "never had its server ready", run: failed,
    events: [{ type: "error", sessionID: "", error: { type: "unknown", message: "Standalone server exited before reporting readiness" } }],
    kind: "opencode-worker-lost", message: /private opencode server it was to run on ended as it started/, kept: "", partial: true },
  { how: "lost its provider's connection", run: failed, events: [text("so far"), event("error", { error: providerGone })],
    messages: [user, assistant("error", "so far", { error: providerGone }), { type: "idle", outcome: "failed", error: providerGone }],
    kind: "opencode-run-error", rule: "opencode.provider-unreachable", message: new RegExp(`^opencode run failed: ${reset}$`), kept: "so far", partial: true },
  { how: "met a configuration file it could not parse", run: { ...failed, stderr: "Error: Config file at /a/opencode.json is not valid JSON(C): \n{ fixture-key" }, events: [],
    kind: "opencode-configuration-error", rule: "opencode.configuration-error", message: /^opencode run failed: Config file at \/a\/opencode\.json is not valid JSON\(C\)$/, kept: "", partial: true },
  { how: "failed on an error its session records, worded as a lost server's", run: failed, events: [text("so far"), event("error", { error: serverGone })],
    messages: [user, assistant("stop", "so far"), { type: "idle", outcome: "failed", error: serverGone }],
    kind: "opencode-run-error", message: new RegExp(`^opencode run failed: Transport: ${reset}$`), kept: "so far", partial: true },
  { how: "was killed once its turn was over", run: killed, events: step("stop", "the answer"),
    kind: "opencode-run-error", message: /was ended by signal SIGKILL$/, kept: "the answer", partial: false },
  { how: "was killed once its answer was cut at the output limit", run: killed, events: step("length", "The ans"),
    kind: "opencode-run-error", message: /was ended by signal SIGKILL$/, kept: "The ans", partial: true }
];

for (const { how, run, events, messages, kind, message, kept, partial, rule = kind === "opencode-worker-lost" ? "opencode.worker-lost" : undefined } of endings) {
  test(`an opencode worker that ${how} is recorded as ${kind === "opencode-worker-lost" ? "lost" : "a failed run"}${rule === undefined ? "" : ", and the chain takes the call"}`, async () => {
    const store = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-lost-"));
    const jsonl = (lines: object[]) => lines.map((line) => `${JSON.stringify(line)}\n`).join("");
    const runs: OpenCodeRunResult[] = [
      { stdout: jsonl(events), stderr: "", durationMs: 1, exitCode: null, signal: null, ...run },
      { stdout: jsonl(step("stop", "from the fallback")), stderr: "", durationMs: 1, exitCode: 0, signal: null }
    ];
    const exports = [messages];
    const runtime = new EnsembleRuntime({
      engines: new EngineRegistry([new OpenCodeEngineAdapter({
        cwd: store, modelRegistry: testOpenCodeModelRegistry,
        runner: {
          run: async () => runs.shift() ?? assert.fail("an unscripted run"),
          exportSession: async () => {
            const exported = exports.shift();
            return exported === undefined
              ? { status: "command-failed", exitCode: 1, signal: null, stderr: "no session" }
              : { status: "ok", stdout: JSON.stringify({ info: { id: SESSION }, messages: exported }) };
          },
          subagentSessions: async () => ({ sessions: [] }),
          deleteSession: async () => null
        }
      })]),
      defaultMaxAttempts: 1
    });
    const writer = await RunRecordWriter.start({
      storeDir: store, cwd: store, runUuid: "run-opencode-lost", workflowPath: path.join(store, "workflow.js"),
      workflowSource: "export const meta = { name: 'opencode-lost' };\n", args: [], cliFlags: { jsonArgs: false }
    });
    runtime.setRunRecorder(writer);
    try {
      assert.equal(await runtime.agent("work", {
        engine: "opencode", model: "glm-5.2", fallback: [{ engine: "opencode", model: "glm-5.2" }]
      }), rule === undefined ? null : "from the fallback");
      const agent = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000001/agent.json"), "utf8")) as {
        attempts: Array<{ raw_output: string | null; failure: { kind: string; message: string } | null; classification: unknown }>;
        transcripts: Array<{ attempt: number; partial: boolean }>;
      };
      const [attempt] = agent.attempts;
      assert.equal(attempt?.failure?.kind, kind);
      assert.match(attempt.failure.message, message);
      assert.doesNotMatch(attempt.failure.message, /verbose/);
      assert.deepEqual(attempt.classification, rule !== undefined
        ? { class: "availability", rule } : { class: "unclassified", rule: "opencode.run-error" });
      assert.equal(attempt.raw_output ?? "", kept);
      assert.deepEqual(agent.transcripts.map((transcript) => transcript.partial),
        [...(events.length === 0 ? [] : [partial]), ...(rule === undefined ? [] : [false])]);
    } finally {
      await runtime.close();
      await rm(store, { recursive: true, force: true });
    }
  });
}

test("an opencode run Ensemble stops leaves a partial transcript, unless its turn was over by then", async () => {
  const retrying = event("retry", { attempt: 2, error: { type: "provider.internal", message: "overloaded" } });
  for (const [bound, events, partial] of [
    [{ deadlineExpired: true }, [text("so far")], true],
    [{ whitespaceLimitReached: true }, [text("so far")], true],
    [{ brokenRetryPromise: "went silent" }, [text("so far")], true],
    [{ deadlineExpired: true }, step("tool-calls", "I will look first."), true],
    [{ deadlineExpired: true }, step("length", "The ans"), true],
    [{ brokenRetryPromise: "went silent" }, [...step("stop", "Done."), retrying], true],
    [{ deadlineExpired: true }, step("stop", "Done."), false]
  ] as const) {
    const runtime = new EnsembleRuntime({
      engines: new EngineRegistry([new OpenCodeEngineAdapter({
        modelRegistry: testOpenCodeModelRegistry,
        runner: {
          run: async () => ({ stdout: events.map((line) => `${JSON.stringify(line)}\n`).join(""), stderr: "", durationMs: 1, exitCode: null, signal: "SIGTERM", ...bound }),
          exportSession: async () => assert.fail("a stopped run is not exported"),
          subagentSessions: async () => ({ sessions: [] }),
          deleteSession: async () => null
        }
      })]),
      defaultMaxAttempts: 1
    });
    try {
      assert.equal(await runtime.agent("work", { engine: "opencode", model: "glm-5.2", timeoutMs: 1_000 }), null);
      const attempt = runtime.lastAgentRecord()?.attempts[0];
      assert.notEqual(attempt?.failure?.kind, "opencode-worker-lost", "Ensemble stopped it");
      assert.equal(attempt?.transcripts[0]?.partial === true, partial, JSON.stringify([bound, events]));
    } finally {
      await runtime.close();
    }
  }
});
