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
  /** What an interruption does; unset, the session has no way to be interrupted. */
  interrupt?: () => Promise<void>;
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

test("a follow-up queued as delivery times out cannot claim the previous answer", async t => {
  let elapsed = 0;
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + elapsed);
  await withSession(async (session, message, index) => {
    if (index === 0) {
      session.onPoll = async () => {
        elapsed += TURN_MS;
        session.onPoll = async () => {};
      };
      return session.write(says("still working", "tool_use"));
    }
    await session.write(enqueued(message), says("the late answer to the first turn"));
    elapsed += TURN_MS;
  }, TURN_MS, async (session, plane) => {
    assert.equal(failed(await session.beginTurn("first", {}).runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
    const second = session.beginTurn("second", {});
    const unanswered = await second.runAttempt({ attempt: 1 });
    assert.equal(unanswered.text, "");
    assert.equal(failed(unanswered).kind, "claude-poll-timeout");
    assert.match(failed(unanswered).message ?? "", /still queued/);
    await plane.write(...absorbed(plane.messages[1]!), says("the second answer"));
    plane.status = IDLE;
    const result = await second.runAttempt({ attempt: 2, previousFailure: unanswered.attemptFailure! });
    assert.equal(result.text, "the second answer");
    assert.equal(plane.messages.length, 2);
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

/** The rows of a command put in the background as task `id`, in the native turn that is running. */
const startsTask = (id: string): object[] => [
  { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `call-${id}`, name: "Bash", input: { command: "make", description: `build ${id}`, run_in_background: true } }], stop_reason: "tool_use" } },
  { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `call-${id}`, content: `Command running in background with ID: ${id}.` }] } }
];
/** The rows of the worker stopping task `id` itself, which Claude Code reports in no notification. */
const stopsTask = (id: string): object[] => [
  { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `stop-${id}`, name: "TaskStop", input: { task_id: id } }], stop_reason: "tool_use" } },
  { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `stop-${id}`, content: JSON.stringify({ message: `Successfully stopped task: ${id} (make)`, task_id: id }) }] } }
];
const ended = (id: string): string => `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>`;
/** The end of a task, given to a session at rest as a native turn of its own. */
const wakes = (id: string): object => ({ type: "user", origin: { kind: "task-notification" }, message: { role: "user", content: ended(id) } });
/** The end of a task, taken in by the native turn that is running. */
const takenIn = (id: string): object => ({ type: "attachment", attachment: { type: "queued_command", prompt: ended(id), commandMode: "task-notification" } });
const TIMED_OUT = { kind: "claude-poll-timeout", message: "out of time" };

test("a retry waits for the background task the attempt before it started, and is answered by what follows the task", async () => {
  await withSession(async (session, message, index) => {
    session.status = IDLE;
    if (index === 0) return session.write(...startsTask("build1"), says("I'll wait for the build"));
    await session.write(user(message), says("still waiting for the build"));
    session.later(() => session.write(wakes("build1"), says("the build passed")));
  }, SHORT_TURN_MS * 3, async (session) => {
    const turn = session.beginTurn("build it", {});
    const first = await turn.runAttempt({ attempt: 1 });
    assert.equal(failed(first).kind, "claude-poll-timeout");
    const result = await turn.runAttempt({ attempt: 2, previousFailure: TIMED_OUT });
    assert.equal(result.attemptFailure, undefined);
    assert.equal(result.text, "the build passed");
    assert.deepEqual(result.backgroundWaits?.map(({ taskId, description }) => [taskId, description]), [["build1", "build build1"]]);
    assert.ok(result.backgroundWaits?.[0]?.endedAt);
  });
});

for (const [name, wake] of [
  ["wakes the session", [wakes("build1"), says("the build passed")]],
  ["wakes the session into work of its own", [
    wakes("build1"), ...startsTask("deploy"), says("the build passed, deploying"), wakes("deploy"), says("deployed")
  ]]
] as const) {
  test(`a later turn waits for an earlier turn's task, and keeps its own answer when the task ${name}`, async () => {
    await withSession(async (session, message, index) => {
      session.status = IDLE;
      if (index === 0) return session.write(...startsTask("build1"), says("I'll wait for the build"));
      if (index === 2) return session.write(user(message), says("the third answer"));
      await session.write(user(message), says("the second answer"));
      session.later(async () => {
        session.status = BUSY;
        for (const row of wake) {
          await session.write(row);
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        session.status = IDLE;
      });
    }, SHORT_TURN_MS * 3, async (session) => {
      assert.equal(failed(await session.beginTurn("build it", {}).runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
      const started = Date.now();
      const second = await session.beginTurn("second", {}).runAttempt({ attempt: 1 });
      assert.equal(second.attemptFailure, undefined);
      assert.equal(second.text, "the second answer");
      assert.ok(Date.now() - started >= QUEUED_MS - 5, "answered while the earlier turn's task was running");
      assert.equal(second.backgroundWaits?.[0]?.taskId, "build1");
      assert.equal(second.transcripts?.[0]?.partial, undefined);
      const third = await session.beginTurn("third", {}).runAttempt({ attempt: 1 });
      assert.equal(third.text, "the third answer");
      assert.equal(third.backgroundWaits, undefined, "the wait belongs to the turn that waited");
    });
  });
}

test("a turn is answered by the reply that covers its own task, whatever an earlier turn's task says in between", async () => {
  await withSession(async (session, message, index) => {
    session.status = IDLE;
    if (index === 0) return session.write(...startsTask("build1"), says("I'll wait for the build"));
    await session.write(user(message), ...startsTask("tests"), says("waiting for the tests"));
    session.later(() => session.write(
      wakes("tests"), says("the tests passed"), wakes("build1"), says("the build passed")
    ));
  }, SHORT_TURN_MS * 3, async (session) => {
    assert.equal(failed(await session.beginTurn("build it", {}).runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
    const result = await session.beginTurn("run the tests", {}).runAttempt({ attempt: 1 });
    assert.equal(result.text, "the tests passed");
  });
});

test("a turn whose own task is stopped while the worker answers an earlier turn's is answered by what follows the stop", async () => {
  await withSession(async (session, message, index) => {
    session.status = IDLE;
    if (index === 0) return session.write(...startsTask("build1"), says("I'll wait for the build"));
    await session.write(user(message), ...startsTask("tests"), says("waiting for the tests"));
    session.later(() => session.write(wakes("build1"), ...stopsTask("tests"), says("the build failed, so I stopped the tests")));
  }, SHORT_TURN_MS * 3, async (session) => {
    assert.equal(failed(await session.beginTurn("build it", {}).runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
    const result = await session.beginTurn("run the tests", {}).runAttempt({ attempt: 1 });
    assert.equal(result.attemptFailure, undefined);
    assert.equal(result.text, "the build failed, so I stopped the tests");
  });
});

for (const [name, received] of [
  ["in a native turn of its own", (nudge: string) => [user(nudge)]],
  ["in the blocked native turn", (nudge: string) => [enqueued(nudge), ...absorbed(nudge)]]
] as const) {
  test(`a nudge that frees an earlier turn's work, received ${name}, leaves the later turn its own answer`, async () => {
    await withSession(async (session, message, index) => {
      session.status = IDLE;
      if (index === 0) return session.write(...startsTask("build1"), says("I'll wait for the build"));
      if (index === 2) return session.write(...received(message), says("the build is deployed"));
      await session.write(user(message), says("the second answer"));
      session.later(async () => {
        session.status = { status: "idle", state: "blocked", waitingFor: "input needed" };
        await session.write(wakes("build1"), says("shall I deploy it?", "tool_use"));
      });
    }, SHORT_TURN_MS * 3, async (session, plane) => {
      assert.equal(failed(await session.beginTurn("build it", {}).runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
      const result = await session.beginTurn("second", {}).runAttempt({ attempt: 1 });
      assert.equal(result.attemptFailure, undefined);
      assert.equal(result.text, "the second answer");
      assert.equal(plane.messages.length, 3, "the blocked work was nudged once");
    });
  });
}

test("a retry keeps its own answer when work an earlier turn's task led to ends after it", async () => {
  await withSession(async (session, message, index) => {
    session.status = IDLE;
    if (index === 0) return session.write(...startsTask("build1"), says("I'll wait for the build"));
    if (index === 1) {
      return session.write(user(message), says("the second answer"), wakes("build1"), ...startsTask("deploy"), says("the build passed, deploying"));
    }
    await session.write(user(message), says("the second answer, again"));
    session.later(() => session.write(wakes("deploy"), says("deployed")));
  }, SHORT_TURN_MS * 3, async (session) => {
    assert.equal(failed(await session.beginTurn("build it", {}).runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
    const turn = session.beginTurn("second", {});
    assert.equal(failed(await turn.runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
    const result = await turn.runAttempt({ attempt: 2, previousFailure: TIMED_OUT });
    assert.equal(result.attemptFailure, undefined);
    assert.equal(result.text, "the second answer, again");
    assert.equal(result.backgroundWaits?.[0]?.taskId, "deploy");
  });
});

test("stopping a task nobody saw start, while the worker answers an earlier turn's, leaves the later turn its own answer", async () => {
  await withSession(async (session, message, index) => {
    session.status = IDLE;
    if (index === 0) return session.write(...startsTask("build1"), says("I'll wait for the build"));
    await session.write(user(message), says("the second answer"));
    session.later(() => session.write(wakes("build1"), ...stopsTask("unseen"), says("the build passed")));
  }, SHORT_TURN_MS * 3, async (session) => {
    assert.equal(failed(await session.beginTurn("build it", {}).runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
    const result = await session.beginTurn("second", {}).runAttempt({ attempt: 1 });
    assert.equal(result.text, "the second answer");
  });
});

test("an earlier turn's task that ends while the worker is on a later turn leaves that turn's reply its answer", async () => {
  await withSession(async (session, message, index) => {
    session.status = IDLE;
    if (index === 0) return session.write(...startsTask("build1"), says("I'll wait for the build"));
    await session.write(user(message), says("looking", "tool_use"), takenIn("build1"), says("the second answer"));
  }, SHORT_TURN_MS, async (session) => {
    assert.equal(failed(await session.beginTurn("build it", {}).runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
    const result = await session.beginTurn("second", {}).runAttempt({ attempt: 1 });
    assert.equal(result.text, "the second answer");
  });
});

test("a task started by earlier work after a follow-up was queued holds the follow-up open and does not answer it", async () => {
  await withSession(async (session, message, index) => {
    if (index === 0) return session.write(says("on it", "tool_use"));
    await session.write(enqueued(message), ...startsTask("build1"), says("I'll wait for the build"));
    await session.write(...dequeued(message), says("the second answer"));
    session.status = IDLE;
    session.later(() => session.write(wakes("build1"), says("the build passed")));
  }, SHORT_TURN_MS * 3, async (session) => {
    assert.equal(failed(await session.beginTurn("build it", {}).runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
    const result = await session.beginTurn("second", {}).runAttempt({ attempt: 1 });
    assert.equal(result.text, "the second answer");
    assert.equal(result.backgroundWaits?.[0]?.taskId, "build1");
  });
});

test("a later turn that runs out of time on an earlier turn's task fails with its own text kept and the wait open", async () => {
  await withSession(async (session, message, index) => {
    session.status = IDLE;
    if (index === 0) return session.write(...startsTask("server"), says("the server is up"));
    await session.write(user(message), says("the second answer"));
  }, SHORT_TURN_MS, async (session) => {
    assert.equal(failed(await session.beginTurn("start it", {}).runAttempt({ attempt: 1 })).kind, "claude-poll-timeout");
    const result = await session.beginTurn("second", {}).runAttempt({ attempt: 1 });
    assert.equal(failed(result).kind, "claude-poll-timeout");
    assert.equal(result.text, "the second answer");
    assert.equal(result.transcripts?.[0]?.partial, true);
    assert.deepEqual(result.backgroundWaits?.map(({ taskId, endedAt }) => [taskId, endedAt]), [["server", null]]);
  });
});

const CLEANED = /^the follow-up turn holds U\+200B \(zero-width space\) at line 1, column 5 of the prompt/;
const interruption = { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } };
const runTurn = (session: ReturnType<ClaudeEngineAdapter["createSession"]>, prompt: string): Promise<EngineAttemptResult> =>
  session.beginTurn(prompt, {}).runAttempt({ attempt: 1 });

for (const queued of [false, true]) {
  test(`a follow-up Claude Code cleaned${queued ? " and queued" : ""} is interrupted, and the session takes its next turn`, async () => {
    let interruptions = 0;
    await withSession(async (session, message, index) => {
      session.status = index === 1 ? BUSY : IDLE;
      if (index !== 1) return session.write(...(index === 0 ? [] : [user(message)]), says(`answer ${index}`));
      const cleaned = message.replaceAll("\u200b", "");
      session.interrupt = async () => {
        interruptions += 1;
        await session.write(interruption);
        session.status = IDLE;
      };
      if (!queued) return session.write(user(cleaned), says("working on it", "tool_use"));
      await session.write(enqueued(cleaned));
      session.later(() => session.write(...absorbed(cleaned)));
    }, TURN_MS, async (session, plane) => {
      assert.equal((await runTurn(session, "first")).text, "answer 0");
      const altered = failed(await runTurn(session, "zero\u200bwidth"));
      assert.equal(altered.kind, "claude-prompt-altered");
      assert.match(altered.message ?? "", CLEANED);
      assert.equal(interruptions, 1);
      assert.equal((await runTurn(session, "next")).text, "answer 2");
      assert.equal(plane.messages.at(-1), "next");
    });
  });
}

test("a cleaned follow-up whose turn cannot be interrupted is followed to its end", async () => {
  await withSession(async (session, message, index) => {
    session.status = index === 0 ? IDLE : BUSY;
    if (index === 0) return session.write(says("answer 0"));
    await session.write(user(message.replaceAll("\u200b", "")));
    session.later(async () => {
      await session.write(says("reply to other text"));
      session.status = IDLE;
    });
  }, TURN_MS, async (session) => {
    await runTurn(session, "first");
    const altered = await runTurn(session, "zero\u200bwidth");
    assert.match(failed(altered).message ?? "", CLEANED);
    assert.equal(altered.text, "reply to other text");
  });
});

test("a follow-up Claude Code kept in its prompt fails its turn alone, with nothing left to account for", async () => {
  await withSession(async (session, message, index) => {
    session.status = IDLE;
    await session.write(...(index === 0 ? [] : [user(message)]), says(`answer ${index}`));
  }, TURN_MS, async (session, plane) => {
    await runTurn(session, "first");
    const steer = plane.steer.bind(plane);
    plane.steer = async () => ({ submitted: false, reason: "kept", keptText: "zerowidth" });
    const altered = failed(await runTurn(session, "zero\u200bwidth"));
    assert.equal(altered.kind, "claude-prompt-altered");
    assert.match(altered.message ?? "", CLEANED);
    plane.steer = steer;
    assert.equal((await runTurn(session, "next")).text, "answer 1");
    assert.deepEqual(plane.messages, [plane.messages[0], "next"]);
  });
});

test("a cleaned follow-up interrupted before the worker wrote anything leaves no row, and the session takes its next turn", async () => {
  await withSession(async (session, message, index) => {
    session.status = index === 1 ? BUSY : IDLE;
    if (index !== 1) return session.write(...(index === 0 ? [] : [user(message)]), says(`answer ${index}`));
    session.interrupt = async () => { session.status = { status: "idle", state: "working" }; };
    await session.write(user(message.replaceAll("\u200b", "")));
  }, TURN_MS, async (session, plane) => {
    assert.equal((await runTurn(session, "first")).text, "answer 0");
    const altered = failed(await runTurn(session, "zero\u200bwidth\nand a second line"));
    assert.equal(altered.kind, "claude-prompt-altered");
    assert.match(altered.message ?? "", CLEANED);
    assert.equal((await runTurn(session, "next")).text, "answer 2");
    assert.deepEqual(plane.messages.slice(1), ["zero\u200bwidth\nand a second line", "next"]);
  });
});

test("a cleaned follow-up whose turn outlasts its time limit still names the character, and a later turn waits for it to end", async () => {
  await withSession(async (session, message, index) => {
    session.status = index === 1 ? BUSY : IDLE;
    if (index !== 1) return session.write(...(index === 0 ? [] : [user(message)]), says(`answer ${index}`));
    session.interrupt = async () => {};
    await session.write(user(message.replaceAll("\u200b", "")));
    session.later(async () => {
      await session.write(says("reply to other text"));
      session.status = IDLE;
    });
  }, SHORT_TURN_MS, async (session, plane) => {
    await runTurn(session, "first");
    const altered = failed(await runTurn(session, "zero\u200bwidth"));
    assert.equal(altered.kind, "claude-prompt-altered");
    assert.match(altered.message ?? "", CLEANED);
    const next = session.beginTurn("next", {});
    const waited = await next.runAttempt({ attempt: 1 });
    assert.match(failed(waited).message ?? "", /^the follow-up turn submitted earlier reached the session late/);
    assert.equal(waited.text, "reply to other text");
    assert.equal((await next.runAttempt({ attempt: 2 })).text, "answer 2");
    assert.deepEqual(plane.messages.slice(1), ["zero\u200bwidth", "next"]);
  });
});

test("a turn on different text that ends without a reply fails by the text, and the retry sends the message again", async () => {
  await withSession(async (session, message, index) => {
    session.status = IDLE;
    if (index === 1) return session.write(user("warped"));
    await session.write(...(index === 0 ? [] : [user(message)]), says(`answer ${index}`));
  }, TURN_MS, async (session) => {
    await runTurn(session, "first");
    const turn = session.beginTurn("wanted", {});
    const altered = failed(await turn.runAttempt({ attempt: 1 }));
    assert.equal(altered.kind, "claude-delivery-error");
    assert.match(altered.message ?? "", /the session received different text/);
    assert.equal((await turn.runAttempt({ attempt: 2 })).text, "answer 2");
  });
});

test("an earlier turn's message that arrived late and drew no reply is accounted for once", async () => {
  await withSession(async (session, message, index) => {
    session.status = IDLE;
    // The second message is submitted, and its row appears only once its turn has failed.
    if (index !== 1) await session.write(...(index === 0 ? [] : [user(message)]), says(`answer ${index}`));
  }, TURN_MS, async (session, plane) => {
    await runTurn(session, "first");
    assert.match(failed(await runTurn(session, "second")).message ?? "", /no receipt for it appeared/);
    await plane.write(user("second"));
    const next = session.beginTurn("next", {});
    assert.equal(failed(await next.runAttempt({ attempt: 1 })).kind, "claude-collection-error");
    assert.equal((await next.runAttempt({ attempt: 2 })).text, "answer 2");
    assert.deepEqual(plane.messages.slice(1), ["second", "next"]);
  });
});
