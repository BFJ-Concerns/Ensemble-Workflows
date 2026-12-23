import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { ClaudeControlPlane, ClaudeDispatchOptions, ClaudeSessionHandle, ClaudeSessionStatus, ValveSubmission } from "../../src/claude-control-plane.js";
import { ClaudeEngineAdapter, EngineRegistry } from "../../src/engines.js";
import type { EngineAttemptResult } from "../../src/engines.js";
import { EnsembleRuntime } from "../../src/runtime.js";

/** How long a receipt may take here; a queued message outlasts it several times over. */
const RECEIPT_MS = 40;
const QUEUED_MS = 250;
/** A turn's limit where the queued message outlasts it, and where it does not. */
const SHORT_TURN_MS = 180;
const TURN_MS = 900;

const user = (content: string): object => ({ type: "user", message: { role: "user", content } });
const says = (text: string, stop = "end_turn"): object => ({
  type: "assistant", message: { role: "assistant", content: [{ type: "text", text }], stop_reason: stop }
});
const enqueued = (content: string): object => ({ type: "queue-operation", operation: "enqueue", content });
/** The rows Claude Code writes on giving a queued message to the turn that is running. */
const absorbed = (content: string): object[] => [
  { type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", content },
  { type: "attachment", attachment: { type: "queued_command", prompt: content, commandMode: "prompt", origin: { kind: "human" }, delivery_id: "d1" } }
];
/** The rows it writes on opening a turn of its own with one. */
const dequeued = (content: string): object[] => [{ type: "queue-operation", operation: "dequeue" }, user(content)];

type Status = Pick<ClaudeSessionStatus, "status" | "state" | "waitingFor">;
const BUSY: Status = { status: "busy", state: "working" };
const IDLE: Status = { status: "idle", state: "done" };

/** A session whose transcript and roster entry the test writes, step by step, in answer to each message. */
class ScriptedSession implements ClaudeControlPlane {
  readonly messages: string[] = [];
  status: Status = BUSY;
  #path = "";

  constructor(readonly dir: string, readonly onMessage: (session: ScriptedSession, message: string, index: number) => Promise<void>) {}

  async write(...rows: object[]): Promise<void> {
    await appendFile(this.#path, rows.map(row => `${JSON.stringify(row)}\n`).join(""));
  }
  /** Do something once a queued message has waited well past the receipt limit. */
  later(step: () => Promise<void>): void {
    this.pending = new Promise(resolve => setTimeout(resolve, QUEUED_MS)).then(step);
  }
  pending: Promise<void> = Promise.resolve();

  async dispatch(options: ClaudeDispatchOptions): Promise<ClaudeSessionHandle> {
    this.#path = path.join(this.dir, "session.jsonl");
    await writeFile(this.#path, "");
    await this.write(user(options.prompt));
    await this.#take(options.prompt);
    return { id: "s", sessionId: "session", name: options.name, cwd: options.cwd };
  }
  async steer(_handle: ClaudeSessionHandle, message: string): Promise<ValveSubmission> {
    await this.#take(message);
    return { submitted: true };
  }
  async #take(message: string): Promise<void> {
    this.messages.push(message);
    await this.onMessage(this, message, this.messages.length - 1);
  }
  /** Something that happens while the roster is being asked. */
  onPoll: () => Promise<void> = async () => {};
  async poll(): Promise<ClaudeSessionStatus> {
    await this.onPoll();
    return { ...this.status, present: true };
  }
  async transcriptPath(): Promise<string> { return this.#path; }
  async stop(): Promise<void> {}
  async close(): Promise<void> {}
  async tmuxAvailable(): Promise<boolean> { return true; }
}

type Turns = (session: ReturnType<ClaudeEngineAdapter["createSession"]>, plane: ScriptedSession) => Promise<void>;

async function withSession(onMessage: ScriptedSession["onMessage"], turnTimeoutMs: number, body: Turns): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-queued-"));
  const plane = new ScriptedSession(dir, onMessage);
  const adapter = new ClaudeEngineAdapter({ controlPlane: plane, config: { pollIntervalMs: 2, receiptTimeoutMs: RECEIPT_MS, blockedRecoveryBound: 2 } });
  const session = adapter.createSession({ timeoutMs: turnTimeoutMs });
  try {
    await body(session, plane);
  } finally {
    await session.close();
    await plane.pending;
    await rm(dir, { recursive: true, force: true });
  }
}

const failed = (result: EngineAttemptResult): { kind: string | undefined; message: string | undefined } =>
  ({ kind: result.attemptFailure?.kind, message: result.attemptFailure?.message });

test("a correction the running turn takes in late is delivered, and only what follows it is its answer", async () => {
  await withSession(async (session, message, index) => {
    if (index === 0) return session.write(says("still working", "tool_use"));
    await session.write(enqueued(message));
    session.later(async () => {
      await session.write(says("an answer to the first prompt"));
      await new Promise(resolve => setTimeout(resolve, 30));
      await session.write(...absorbed(message));
      await new Promise(resolve => setTimeout(resolve, 30));
      await session.write(says("the corrected answer"));
      session.status = IDLE;
    });
  }, TURN_MS, async (session, plane) => {
    const turn = session.beginTurn("first", {});
    assert.equal(failed(await turn.runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
    const result = await turn.runAttempt({ attempt: 2, previousFailure: { kind: "claude-poll-timeout", message: "out of time" } });
    assert.equal(result.attemptFailure, undefined);
    assert.equal(result.text, "the corrected answer");
    assert.equal(plane.messages.length, 2, "the message was sent again although the session had it");
  });
});

for (const [name, rows] of [["the running turn", absorbed], ["a turn of its own", dequeued]] as const) {
  test(`a follow-up queued past the receipt limit is delivered once ${name} takes it, and an earlier turn's answer is not taken for its own`, async () => {
    await withSession(async (session, message, index) => {
      if (index === 0) return session.write(says("on it", "tool_use"));
      await session.write(enqueued(message), says("the late answer to the first turn"));
      session.later(async () => {
        await session.write(...rows(message));
        await new Promise(resolve => setTimeout(resolve, 30));
        await session.write(says("the second answer"));
        session.status = IDLE;
      });
    }, TURN_MS, async (session, plane) => {
      assert.equal(failed(await session.beginTurn("first", {}).runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
      const result = await session.beginTurn("second", {}).runAttempt({ attempt: 1 });
      assert.equal(result.attemptFailure, undefined);
      assert.equal(result.text, "the second answer");
      assert.equal(plane.messages.length, 2);
    });
  });
}

test("a turn that runs out of time with its message still queued sends nothing more, and its retry takes the answer", async () => {
  await withSession(async (session, message, index) => {
    if (index === 0) return session.write(says("on it", "tool_use"));
    await session.write(enqueued(message), says("the late answer to the first turn"));
    session.later(async () => {
      await session.write(...absorbed(message), says("the second answer"));
      session.status = IDLE;
    });
  }, SHORT_TURN_MS, async (session, plane) => {
    assert.equal(failed(await session.beginTurn("first", {}).runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
    const second = session.beginTurn("second", {});
    const unanswered = await second.runAttempt({ attempt: 1 });
    assert.equal(unanswered.text, "", "the first turn's answer was kept as the second's");
    const timedOut = failed(unanswered);
    assert.deepEqual(timedOut, {
      kind: "claude-poll-timeout", message: `worker did not complete within ${SHORT_TURN_MS}ms, and the follow-up turn was still queued behind its running turn`
    });
    const result = await second.runAttempt({ attempt: 2, previousFailure: { kind: timedOut.kind!, message: timedOut.message! } });
    assert.equal(result.attemptFailure, undefined);
    assert.equal(result.text, "the second answer");
    assert.equal(plane.messages.length, 2, "the retry sent on top of the queued message");
  });
});

for (const [name, account, end] of [
  ["a session at rest never takes", /the session settled before the worker received it/, async (session: ScriptedSession) => { session.status = IDLE; }],
  ["Claude Code drops", /Claude Code dropped it from its queue before the worker received it/, async (session: ScriptedSession, message: string) => {
    session.later(() => session.write({ type: "queue-operation", operation: "remove", content: message }));
  }]
] as const) {
  test(`a queued message ${name} fails the attempt as undelivered, and the next attempt sends it again`, async () => {
    await withSession(async (session, message, index) => {
      if (index === 0) {
        session.status = IDLE;
        return session.write(says("first answer"));
      }
      if (index === 1) {
        session.status = BUSY;
        await session.write(enqueued(message));
        return end(session, message);
      }
      await session.write(user(message), says("second answer"));
    }, TURN_MS, async (session, plane) => {
      assert.equal((await session.beginTurn("first", {}).runAttempt({ attempt: 1 })).text, "first answer");
      const second = session.beginTurn("second", {});
      const undelivered = failed(await second.runAttempt({ attempt: 1 }));
      assert.equal(undelivered.kind, "claude-delivery-error");
      assert.match(undelivered.message ?? "", /^the follow-up turn was submitted and queued behind the running turn, but /);
      assert.match(undelivered.message ?? "", account);
      const result = await second.runAttempt({ attempt: 2, previousFailure: { kind: undelivered.kind!, message: undelivered.message! } });
      assert.equal(result.text, "second answer");
      assert.match(plane.messages[2] ?? "", /^An earlier copy of the message below/);
    });
  });
}

test("a queued message answered while the roster is being asked whether the session is at rest is not taken for undelivered", async () => {
  await withSession(async (session, message, index) => {
    if (index === 0) {
      session.status = IDLE;
      return session.write(says("first answer"));
    }
    await session.write(enqueued(message));
    // The fifth reading of a session at rest is the one that settles it.
    let polls = 0;
    session.onPoll = async () => {
      polls += 1;
      if (polls === 5) await session.write(...absorbed(message), says("second answer"));
    };
  }, TURN_MS, async (session, plane) => {
    assert.equal((await session.beginTurn("first", {}).runAttempt({ attempt: 1 })).text, "first answer");
    const result = await session.beginTurn("second", {}).runAttempt({ attempt: 1 });
    assert.equal(result.attemptFailure, undefined);
    assert.equal(result.text, "second answer");
    assert.equal(plane.messages.length, 2);
  });
});

test("a nudge the blocked turn takes in is delivered, and the answer it resumed is taken", async () => {
  await withSession(async (session, message, index) => {
    if (index === 0) {
      session.status = { status: "idle", state: "blocked", waitingFor: "input needed" };
      return session.write(says("which one?", "tool_use"));
    }
    session.status = BUSY;
    await session.write(enqueued(message));
    session.later(async () => {
      // The turn the nudge freed can answer before the nudge itself is read.
      await session.write(says("the answer"), ...absorbed(message));
      session.status = IDLE;
    });
  }, TURN_MS, async (session, plane) => {
    const result = await session.beginTurn("first", {}).runAttempt({ attempt: 1 });
    assert.equal(result.attemptFailure, undefined);
    assert.equal(result.text, "the answer");
    assert.equal(plane.messages.length, 2);
  });
});

test("a follow-up still queued behind a blocked turn is the one accounted for once a nudge frees it", async () => {
  await withSession(async (session, message, index) => {
    if (index === 0) return session.write(says("on it", "tool_use"));
    await session.write(enqueued(message));
    if (index === 1) {
      session.status = { status: "idle", state: "blocked", waitingFor: "input needed" };
      return;
    }
    session.status = BUSY;
    session.later(async () => {
      await session.write(...absorbed(session.messages[1]!), ...absorbed(message), says("the second answer"));
      session.status = IDLE;
    });
  }, TURN_MS, async (session, plane) => {
    assert.equal(failed(await session.beginTurn("first", {}).runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
    const result = await session.beginTurn("second", {}).runAttempt({ attempt: 1 });
    assert.equal(result.attemptFailure, undefined);
    assert.equal(result.text, "the second answer");
    assert.equal(plane.messages.length, 3);
  });
});

test("a queued message opening with a command that runs no skill fails naming the command", async () => {
  await withSession(async (session, message, index) => {
    if (index === 0) return session.write(says("on it", "tool_use"));
    await session.write(enqueued(message));
    session.later(async () => {
      await session.write({ type: "queue-operation", operation: "dequeue" }, { type: "system", content: "Unknown command: /nonesuch" });
      session.status = IDLE;
    });
  }, TURN_MS, async (session) => {
    assert.equal(failed(await session.beginTurn("first", {}).runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
    const result = failed(await session.beginTurn("/nonesuch now", {}).runAttempt({ attempt: 1 }));
    assert.equal(result.kind, "claude-command-not-skill");
    assert.match(result.message ?? "", /\/nonesuch/);
  });
});

test("a held worker still busy at its call's limit is told the turn ran out of time, and answers in the same session", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-claude-time-limit-"));
  const plane = new ScriptedSession(dir, async (session, message, index) => {
    if (index === 0) return session.write(says("running it", "tool_use"));
    await session.write(enqueued(message), ...absorbed(message), says("the answer"));
    session.status = IDLE;
  });
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([new ClaudeEngineAdapter({ controlPlane: plane, config: { pollIntervalMs: 2, receiptTimeoutMs: RECEIPT_MS } })]),
    cwd: dir, defaultMaxAttempts: 2
  });
  const session = runtime.createWorkerSession({ engine: "claude", timeoutMs: SHORT_TURN_MS });
  try {
    assert.equal(await session.send("the task"), "the answer");
    assert.equal(plane.messages.length, 2);
    assert.match(plane.messages[1]!, new RegExp(`^Your last turn ran out of time: its limit of ${SHORT_TURN_MS} milliseconds passed .*A command you started may still be running`));
  } finally {
    await session.close();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});
