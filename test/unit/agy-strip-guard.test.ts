import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { AgyStripGuard, type AgyStripWatcher } from "../../src/agy-strip-preparation.js";
import { CapabilityStripUnsupportedError } from "../../src/errors.js";

import type { DischargedEnforcement } from "../../src/capability-stripping.js";
import type { AgyTurnGate, AgyTurnJudge } from "../../src/agy-turn-gate.js";

const OWN = "own";
const ANSWERED = { answered: true, metered: true };
const HELD: Record<string, DischargedEnforcement> = { skills: { route: "config", detail: "held" } };
const AGENT_ID = "23161e6e-5e91-4faa-b56e-2f50de887fd6";
const present = new AbortController().signal;

/** A guard over the given look, and a way to put model calls to it as agy's hook does. */
async function guarded(confirm: () => Promise<CapabilityStripUnsupportedError | null> = async () => null, excluded = new Set<string>()): Promise<{
  guard: AgyStripGuard; call: (conversation: string, steps: number, invocation?: number, gone?: AbortSignal) => Promise<boolean>;
}> {
  let judge: AgyTurnJudge | undefined;
  const gate = { admit: async (given: AgyTurnJudge) => { judge = given; return { env: {}, close: () => undefined }; } } as unknown as AgyTurnGate;
  const guard = await new AgyStripGuard(excluded, confirm, () => HELD).open(gate);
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
const toolCalled = (step_index: number): string => `${JSON.stringify({ step_index, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "view_file", args: {} }] })}\n`;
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
    const look = Promise.withResolvers<null>();
    const excluded = new Set<string>();
    let looks = 0;
    const { guard, call } = await guarded(() => (looks += 1) === 1 ? look.promise : Promise.resolve(null), excluded);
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
    if (fails) look.reject(new CapabilityStripUnsupportedError("agy", ["skills"], "pinned")); else look.resolve(null);
    assert.equal(await late, false);
    assert.deepEqual([first.news, second.news], [["start"], []]);
    assert.equal(guard.leftStopped, false);
    assert.equal(await call(OWN, 2), true, "the next turn is judged on its own");
  }
});

test("a look that fails after its turn has ended, before the hook is seen to go, tells the next turn nothing", async () => {
  const look = Promise.withResolvers<null>();
  const { guard, call } = await guarded(() => look.promise);
  const [first, second] = [watcher(), watcher()];
  guard.watch(first);
  guard.sending(OWN);
  const late = call(OWN, 1);
  guard.watch(second);
  guard.sending(OWN);
  look.reject(new CapabilityStripUnsupportedError("agy", ["skills"], "pinned"));
  assert.equal(await late, false);
  assert.deepEqual([first.news, second.news], [["start"], []]);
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
    const { guard, call } = await guarded(async () => null, excluded);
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
  const workflow = step(2, "SYSTEM_MESSAGE", 'finished with result:\nDuration: 1s\nWorkflow "d" completed.\nLogs:\n- ok\n- [agent:self] Look: done (' + AGENT_ID + '): "ok"\nLog: x');
  assert.match(await unproven({ [OWN]: one + workflow + said(3), [AGENT_ID]: agent }, async (call) => { await call(OWN, 1); await call(OWN, 2); }), withoutHook, "a workflow's agent");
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

test("an answer waits for its own model call to reach the record", async (t) => {
  const result = step(2, "GENERIC", "a tool's result");
  for (const [begun, late, what] of [
    [asked(0) + toolCalled(1) + result, said(3), "the last call of a turn"],
    [asked(0) + said(1) + step(2, "SYSTEM_MESSAGE", "done"), said(3), "a follow-up"],
    [asked(0) + said(1) + step(2, "SYSTEM_MESSAGE", "done") + toolCalled(3), said(4), "a follow-up that calls a tool"]
  ] as const) {
    const { guard, call } = await guarded();
    const recordOf = await records(t, { [OWN]: begun });
    guard.sending(OWN);
    await call(OWN, 1);
    if (what === "a follow-up that calls a tool") await call(OWN, 2);
    const judged = guard.unproven(recordOf, ANSWERED);
    await delay(60);
    await appendFile(recordOf(OWN), late);
    assert.match((await judged)?.message ?? "proven", /called its model without running the hook/, what);
  }
  const { guard, call } = await guarded();
  const recordOf = await records(t, { [OWN]: asked(0) + toolCalled(1) + result });
  guard.sending(OWN);
  await call(OWN, 1);
  assert.match((await guard.unproven(recordOf, ANSWERED))?.message ?? "proven", /does not show the answer's model call/, "a call that never reaches it");
  await call(OWN, 3, 1);
  assert.match((await guard.unproven(recordOf, ANSWERED))?.message ?? "proven", /does not show the answer's model call/, "nor a checked one, which may not have been the last");
});

test("a call cancelled before it was answered vouches for no later message", async (t) => {
  const { guard, call } = await guarded();
  const cancelled = asked(0) + said(1) + asked(2) + asked(3);
  const recordOf = await records(t, { [OWN]: cancelled + said(4) + step(5, "SYSTEM_MESSAGE", "done") + said(6) });
  guard.sending(OWN);
  await call(OWN, 1);
  guard.sending(OWN);
  await call(OWN, 3);
  guard.sending(OWN);
  await call(OWN, 5);
  assert.match((await guard.unproven(recordOf, ANSWERED))?.message ?? "proven", /called its model without running the hook/);
  assert.deepEqual(guard.enforcement, {}, "the record claims no strip");
  await writeFile(recordOf(OWN), cancelled + asked(4) + said(5));
  guard.sending(OWN);
  await call(OWN, 5);
  assert.match((await guard.unproven(recordOf, ANSWERED))?.message ?? "proven", /called its model without running the hook/, "nor is a later message answered, whatever the record shows");

  const checked = await guarded();
  checked.guard.sending(OWN);
  await checked.call(OWN, 1);
  await checked.call(OWN, 3);
  await writeFile(recordOf(OWN), cancelled);
  assert.match((await checked.guard.unproven(recordOf, ANSWERED))?.message ?? "proven", /does not show the answer's model call/, "nor while the answer's own is missing");
  await checked.call(OWN, 4);
  await writeFile(recordOf(OWN), cancelled + said(4));
  assert.equal(await checked.guard.unproven(recordOf, ANSWERED), null);
  assert.deepEqual(checked.guard.enforcement, HELD);
});

test("each agent of a workflow is found whatever its prompt and answer read like, and nothing they name is taken for one", async (t) => {
  const [first, quoting, brief, nested, copying, unclosed, numeric, cut, cutQuoting, digit, shortened, earlier, other] = [
    "3bf88cc0-271c-4c22-8c1c-dfe5817e0c59", "e8c81e8a-3870-4fc1-a787-3028af3b42e1", "39f7b494-70ac-4b06-9156-d131958a0c88", "8000b900-d278-471b-8989-7b02ca9a15c0",
    "a6c80054-5b45-4e4a-ba39-1e5bce29f47f", "c8aac191-4151-4d90-953d-808ef8be70b3", "cd6042fe-912f-4b90-8633-2cf9b6788bcb", "75ed6c45-e8d4-42a5-abad-6f1d24faf128",
    "57e7ca6d-6aad-4038-80ab-990cb6c83103", "792b46b5-f43d-40dc-bac4-5fd8a7bb26b6", "044052f9-9363-451d-b09d-8df332fb628f",
    "b143605c-dd7a-4214-9292-996f651c48f7", "3903ed13-c5c6-43a8-b0da-b31fecd2bb69"
  ] as const;
  const agents = [first, AGENT_ID, quoting, brief, nested, copying, unclosed, numeric, cut, cutQuoting, digit, shortened];
  const lines = [
    `- [agent:self] First: done (${first}): "Tests: passed (unit), last run: done (${other})"`,
    `- [agent:self] ${"\u{1f600}".repeat(59)}…: done (${AGENT_ID}): {"k":"v"}`,
    `- [agent:self] Redo: done (${earlier}): error (${quoting}): failed to run agent "${quoting}": last run: done (${other})`,
    `- [agent:self] Go: done (${brief}): "x: done (${earlier})"`,
    `- [agent:self] Do: done (${nested}): {"a":"b: done (${earlier})"}`,
    `- [agent:self] N: done (${numeric}): [1e+21,": done (${earlier})",tru...`,
    `- [agent:self] A: done (${earlier}): "ok": done (${copying}): "b"`,
    `- [agent:self] B: done (${earlier}): "ok: done (${unclosed}): "b"`,
    `- [agent:self] Do: this: done (${earlier}): {"k…: done (${cut}): 1`,
    `- [agent:self] ${"Do: this".padEnd(11, "!")}: done (${earlier}): "…: done (${cutQuoting}): "\\": 1"`,
    `- [agent:self] C: done (${earlier}): "ok: done (${digit}): "1"`,
    `- [agent:self] D: done (${shortened}): "x: done (${earlier}) and lo...`
  ];
  const recordOf = await records(t, {
    [OWN]: asked(0) + toolCalled(1) + step(2, "SYSTEM_MESSAGE", `Workflow "d" completed.\nLogs:\n${lines.join("\n")}\nLog: x`) + said(3),
    ...Object.fromEntries([...agents, earlier, other].map((agent) => [agent, asked(0) + said(1)]))
  });
  for (const unhooked of [null, ...agents]) {
    const { guard, call } = await guarded();
    guard.sending(OWN);
    await call(OWN, 1);
    for (const agent of agents) if (agent !== unhooked) await call(agent, 1);
    await call(OWN, 2);
    assert.match((await guard.unproven(recordOf, ANSWERED))?.message ?? "proven", unhooked === null ? /^proven$/ : /called its model without running the hook/, unhooked ?? "all hooked");
  }
});

test("a checked turn still running as agy replies does not hold the answer back", async (t) => {
  const { guard, call } = await guarded();
  const recordOf = await records(t, { [OWN]: asked(0) + said(1) + step(2, "SYSTEM_MESSAGE", "a swarm worker is done") });
  guard.sending(OWN);
  await call(OWN, 1);
  assert.match((await guard.unproven(recordOf, ANSWERED))?.message ?? "proven", /does not show the answer's model call/, "an unchecked one does");
  await call(OWN, 2);
  assert.equal(await guard.unproven(recordOf, ANSWERED), null);
  await appendFile(recordOf(OWN), toolCalled(3));
  assert.equal(await guard.unproven(recordOf, ANSWERED), null, "nor once it has called a tool");
});

test("no call of a turn begun before a message was sent marks where its answer may start", async (t) => {
  const look = Promise.withResolvers<null>();
  let looks = 0;
  const { guard, call } = await guarded(() => (looks += 1) === 2 ? look.promise : Promise.resolve(null));
  const recordOf = await records(t, { [OWN]: asked(0) + said(1) + step(2, "SYSTEM_MESSAGE", "a swarm worker is done") + said(3) });
  guard.sending(OWN);
  await call(OWN, 1);
  const late = call(OWN, 2);
  guard.sending(OWN);
  look.resolve(null);
  assert.equal(await late, true);
  await call(OWN, 3, 1);
  await call(OWN, 5);
  assert.match((await guard.unproven(recordOf, ANSWERED))?.message ?? "proven", /does not show the answer's model call/);
});

test("a cancelled message's response is not taken for the next message's answer", async (t) => {
  const { guard, call } = await guarded();
  const recordOf = await records(t, { [OWN]: asked(0) + said(1) });
  guard.sending(OWN);
  await call(OWN, 1);
  guard.sending(OWN);
  await call(OWN, 3);
  assert.match((await guard.unproven(recordOf, ANSWERED))?.message ?? "proven", /does not show the answer's model call/);
});

test("a record that is there but cannot be read, an agent's or the worker's own, leaves the answer unproven", async (t) => {
  const { guard, call } = await guarded();
  const start = step(2, "GENERIC", 'Created At: x\nCompleted At: y\nCreated the following subagent:\n{\n  "conversationId": "helper"\n}');
  const recordOf = await records(t, { [OWN]: asked(0) + toolCalled(1) + start + said(3) });
  guard.sending(OWN);
  await call(OWN, 1);
  await call(OWN, 3, 1);
  assert.equal(await guard.unproven(recordOf, ANSWERED), null, "an agent with no record called no model");
  await mkdir(recordOf("helper"));
  assert.match((await guard.unproven(recordOf, { answered: false, metered: false }))?.message ?? "proven", /helper\) could not be read/);
  await rm(recordOf(OWN));
  await mkdir(recordOf(OWN));
  const error = await guard.unproven(recordOf, ANSWERED);
  assert.equal(error?.kind, "agy-strip-unchecked");
  assert.match(error.message, /own\) could not be read, so nothing shows that the hook ran/);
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
