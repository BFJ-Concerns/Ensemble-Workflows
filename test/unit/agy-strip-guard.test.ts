import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { AgyStripGuard, type AgyStripWatcher } from "../../src/agy-strip-preparation.js";
import { CapabilityStripUnsupportedError } from "../../src/errors.js";

import type { AgyTurnGate, AgyTurnJudge } from "../../src/agy-turn-gate.js";

const OWN = "own";
const ANSWERED = { answered: true, metered: true };
const present = new AbortController().signal;

/** A guard over the given look, and a way to put model calls to it as agy's hook does. */
async function guarded(confirm: () => Promise<void> = async () => undefined, excluded = new Set<string>()): Promise<{
  guard: AgyStripGuard; call: (conversation: string, steps: number, invocation?: number, gone?: AbortSignal) => Promise<boolean>;
}> {
  let judge: AgyTurnJudge | undefined;
  const gate = { admit: async (given: AgyTurnJudge) => { judge = given; return { env: {}, close: () => undefined }; } } as unknown as AgyTurnGate;
  const guard = await new AgyStripGuard(excluded, confirm, () => ({})).open(gate);
  return { guard, call: (conversation, steps, invocation = 0, gone = present) => judge!({ conversation, invocation, steps, workspaces: [] }, gone) };
}

function watcher(): AgyStripWatcher & { news: string[] } {
  const news: string[] = [];
  return {
    news, onTurnStart: () => news.push("start"), onTurnStopped: () => news.push("stopped"), onRefused: () => news.push("refused")
  };
}

const step = (step_index: number, type: string, content: string): string => `${JSON.stringify({ step_index, type, status: "DONE", content })}\n`;
const said = (step_index: number, content = "ok"): string => step(step_index, "PLANNER_RESPONSE", content);
const asked = (step_index: number): string => step(step_index, "USER_INPUT", "go");

/** Writes agy's records of the given conversations, and says where each one's is. */
async function records(t: TestContext, contents: Record<string, string>): Promise<(conversation: string) => string> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-agy-guard-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(directory, { recursive: true });
  await Promise.all(Object.entries(contents).map(([conversation, content]) => writeFile(path.join(directory, conversation), content)));
  return (conversation) => path.join(directory, conversation);
}

test("a check that outlasts its turn tells the next turn nothing", async () => {
  for (const fails of [false, true]) {
    const look = Promise.withResolvers<void>();
    const excluded = new Set<string>();
    let looks = 0;
    const { guard, call } = await guarded(() => (looks += 1) === 1 ? look.promise : Promise.resolve(), excluded);
    const [first, second] = [watcher(), watcher()];
    guard.watch(first);
    guard.sending(OWN);
    const cancelled = new AbortController();
    const late = call(OWN, 1, 0, cancelled.signal);
    assert.equal(guard.checking, true);
    guard.watch(null);
    guard.watch(second);
    guard.sending(OWN);
    cancelled.abort();
    if (fails) look.reject(new CapabilityStripUnsupportedError("agy", "skills", "pinned")); else look.resolve();
    assert.equal(await late, false);
    assert.deepEqual([first.news, second.news], [["start"], []]);
    assert.equal(guard.leftStopped, false);
    assert.equal(await call(OWN, 2), true, "the next turn is judged on its own");
  }
});

test("a turn whose hook has gone is stopped without waiting for the look", async () => {
  const { guard, call } = await guarded(() => new Promise(() => undefined));
  const turn = watcher();
  guard.watch(turn);
  guard.sending(OWN);
  const gone = new AbortController();
  const judged = call(OWN, 1, 0, gone.signal);
  gone.abort();
  assert.equal(await judged, false);
  assert.deepEqual(turn.news, ["start", "stopped"]);
  assert.equal(guard.leftStopped, true);
});

test("an answer stands where every model call behind it was let through", async (t) => {
  const { guard, call } = await guarded();
  const header = "Created At: 2026-12-23T06:10:56Z\nCompleted At: 2026-12-23T06:10:56Z\n";
  const recordOf = await records(t, {
    [OWN]: asked(0) + said(1) + step(2, "GENERIC", `${header}Created the following subagent:\n{\n  "conversationId": "helper"\n}`) + said(3)
      + step(4, "SYSTEM_MESSAGE", "gone idle") + said(5),
    helper: step(0, "SYSTEM_MESSAGE", "go") + said(1)
  });
  guard.sending(OWN);
  await call(OWN, 1);
  await call("helper", 0);
  await call(OWN, 3, 1);
  // agy counts the message that starts a follow-up after it asks.
  await call(OWN, 4);
  assert.equal(await guard.unproven(recordOf, ANSWERED), null);
});

test("a model call agy made without asking, or against the answer, leaves the turn unproven", async (t) => {
  let excluded = new Set<string>();
  const unproven = async (contents: Record<string, string>, calls: (put: Awaited<ReturnType<typeof guarded>>["call"]) => Promise<unknown>): Promise<string> => {
    excluded = new Set();
    const { guard, call } = await guarded(async () => undefined, excluded);
    guard.sending(OWN);
    await calls(call);
    const error = await guard.unproven(await records(t, contents), ANSWERED);
    return error?.message ?? "proven";
  };
  const started = (result: string): string => step(2, "GENERIC", `Created At: x\nCompleted At: y\n${result}`);
  const withoutHook = /called its model without running the hook/;
  const one = asked(0) + said(1);
  assert.match(await unproven({ [OWN]: one }, async () => undefined), withoutHook, "the message's own turn");
  assert.match(await unproven({ [OWN]: one + step(2, "SYSTEM_MESSAGE", "done") + said(3) }, (call) => call(OWN, 1)), withoutHook, "a follow-up");
  assert.match(await unproven({ [OWN]: one + said(3) }, async (call) => {
    await call(OWN, 1);
    excluded.add("new");
    assert.equal(await call(OWN, 2), false);
  }), withoutHook, "a turn told to stop");
  const agent = asked(0) + said(1, "unguarded");
  for (const result of [
    'Created the following subagent:\n{\n  "conversationId": "agent"\n}',
    '{"status":"added","name":"w1","model":"m","conversation_id":"agent","note":""}'
  ]) {
    assert.match(await unproven({ [OWN]: one + started(result) + said(3), agent }, async (call) => { await call(OWN, 1); await call(OWN, 3, 1); }), withoutHook, result);
  }
  const workflow = step(2, "SYSTEM_MESSAGE", 'finished with result:\nDuration: 1s\nWorkflow "d" completed.\nLogs:\n- ok\n- [agent:self] Look: done (agent): "ok"\nLog: x');
  assert.match(await unproven({ [OWN]: one + workflow + said(3), agent }, async (call) => { await call(OWN, 1); await call(OWN, 2); }), withoutHook, "a workflow's agent");
  assert.equal(await unproven({ [OWN]: one + step(2, "GENERIC", 'Created At: x\nCompleted At: y\n1: {"conversationId": "agent"}') + said(3), agent },
    async (call) => { await call(OWN, 1); await call(OWN, 3, 1); }), "proven", "a file that names a conversation starts none");
});

test("a conversation forked from a checked one is not blamed for the steps it copied", async (t) => {
  const { guard, call } = await guarded();
  const recordOf = await records(t, { [OWN]: asked(0) + said(1, "shared") + said(3), fork: asked(0) + said(1, "shared") + step(4, "SYSTEM_MESSAGE", "[Message] your assignment")
    + step(5, "SYSTEM_MESSAGE", "important information.\n\n<SYSTEM_MESSAGE>\nYou are @w1. Everything before this turn is @coordinator's memory, copied when you were started, and it goes on.\n</SYSTEM_MESSAGE>")
    + said(6, "its own") });
  guard.sending(OWN);
  await call(OWN, 1);
  await call(OWN, 3, 1);
  await call("fork", 4);
  assert.equal(await guard.unproven(recordOf, ANSWERED), null);
});

test("an unchecked agent is not excused by a checked one that said the same", async (t) => {
  const { guard, call } = await guarded();
  const helper = step(0, "SYSTEM_MESSAGE", "go") + said(1);
  const start = (at: number, conversation: string): string =>
    step(at, "GENERIC", `Created At: x\nCompleted At: y\nCreated the following subagent:\n{\n  "conversationId": "${conversation}"\n}`);
  const recordOf = await records(t, { [OWN]: asked(0) + said(1) + start(2, "checked") + start(3, "unchecked") + said(4), checked: helper, unchecked: helper });
  guard.sending(OWN);
  await call(OWN, 1);
  await call("checked", 0);
  await call(OWN, 4, 1);
  assert.match((await guard.unproven(recordOf, ANSWERED))?.message ?? "", /called its model without running the hook/);
});

test("an answer agy's record does not show is unproven, and a turn that gave none needs no record", async (t) => {
  const { guard, call } = await guarded();
  const recordOf = await records(t, { [OWN]: asked(0) + said(1) });
  guard.sending(OWN);
  await call(OWN, 1);
  assert.equal(await guard.unproven(recordOf, ANSWERED), null);
  guard.sending(OWN);
  await call(OWN, 3);
  assert.match((await guard.unproven(recordOf, ANSWERED))?.message ?? "", /does not show the answer's model call/);
  assert.equal(await guard.unproven(recordOf, { answered: false, metered: false }), null);
});
