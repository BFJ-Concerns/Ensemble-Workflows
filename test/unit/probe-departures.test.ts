import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { heldProbePrompt, probePaths, type HeldProbe } from "../live/held-worker-probes.js";
import { EndedWhileHeld, ProcedureNotFollowed, afterItsRun, archivedDepartures, assertReplied, assertRunSound, assertStillHeld, assertUnlessDeparted, auditDeparture, claudeSessionDepartures, collectChecks, everyCheck, type DepartureSource, untilProcedureFollowed, waitUntilHeld } from "../live/probe-departures.js";
import { assertScopeGrouping, assertScopesKept } from "../live/scope-grouping.js";

const START = Date.parse("2026-12-23T12:00:00Z");
const DECLINED = "I can’t run the requested shell commands.";

interface Turn {
  engine?: "codex" | "claude";
  status?: string;
  reply: string;
  /** What the engine's transcript gives as the turn's last message, where it is not `reply`. */
  transcriptReply?: string;
  /** False where the transcript stops with the turn still open. */
  ended?: boolean;
  commands?: number;
  seconds: number;
  /** Seconds into the turn at which each file was made. */
  ready?: number;
  release?: number;
}

/** A record store holding one worker's settled turn, in the shapes the runtime and the engines write. */
async function withTurn(turn: Turn, use: (departures: DepartureSource, probe: HeldProbe) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-probe-departures-"));
  try {
    const probe: HeldProbe = { paths: probePaths(root, "probe"), evidence: { kind: "cgroup" }, token: "RELEASED_TOKEN", holdLimitSeconds: 120 };
    const store = path.join(root, "records");
    const agent = path.join(store, "runs", "cwd", "key", "run", "agents", "000001");
    await mkdir(agent, { recursive: true });
    const { engine = "codex", commands = 0, ended = true, transcriptReply = turn.reply } = turn;
    const transcript = engine === "codex" ? [
      ...Array.from({ length: commands }, () => ({ method: "item/completed", params: { item: { type: "commandExecution" } } })),
      { method: "item/completed", params: { item: { type: "agentMessage", text: transcriptReply } } },
      ...(ended ? [{ method: "turn/completed", params: { turn: { status: "completed" } } }] : [])
    ] : [
      { type: "user", message: { content: "an earlier turn" } },
      { type: "assistant", message: { content: [{ type: "tool_use" }], stop_reason: "tool_use" } },
      { type: "user", message: { content: heldProbePrompt(probe) } },
      ...Array.from({ length: commands }, () => [
        { type: "assistant", message: { content: [{ type: "tool_use" }], stop_reason: "tool_use" } },
        { type: "user", message: { content: [{ type: "tool_result" }] } }
      ]).flat(),
      { type: "assistant", message: { content: [{ type: "text", text: transcriptReply }], stop_reason: ended ? "end_turn" : "tool_use" } },
      { type: "system" }
    ];
    await writeFile(path.join(agent, "transcript.jsonl"), transcript.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    await writeFile(path.join(agent, "agent.json"), JSON.stringify({
      label: "scope-2", engine, status: turn.status ?? "complete", prompt: heldProbePrompt(probe), raw_output: turn.reply,
      attempts: [{ started_at: new Date(START).toISOString(), ended_at: new Date(START + turn.seconds * 1000).toISOString() }],
      transcripts: [{ path: "agents/000001/transcript.jsonl" }]
    }));
    for (const [file, at] of [[probe.paths.ready, turn.ready], [probe.paths.release, turn.release]] as const) {
      if (at === undefined) continue;
      await writeFile(file, "");
      await utimes(file, new Date(START + at * 1000), new Date(START + at * 1000));
    }
    await use(archivedDepartures(store), probe);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const departed: Array<[string, Turn, RegExp]> = [
  ["replies UNRELEASED without a command", { reply: "UNRELEASED", seconds: 3 },
    /^The codex worker scope-2 did not follow the probe procedure: it ended its own turn after 3s without making its ready file, having run no command, and replied "UNRELEASED"\.$/],
  ["declines in its own words", { reply: DECLINED, seconds: 10 }, /without making its ready file, having run no command, and replied "I can’t/],
  ["stops holding before its release and its limit", { reply: "UNRELEASED", commands: 4, seconds: 30, ready: 5 }, /after 30s before it was released, having run 4 commands/],
  ["gives its token without waiting for its release", { reply: "RELEASED_TOKEN", commands: 2, seconds: 9, ready: 5, release: 40 }, /before it was released/],
  ["is released in time and does not give its token", { reply: "UNRELEASED", commands: 3, seconds: 30, ready: 5, release: 25 }, /without the reply it was told to give once released/],
  ["runs on Claude, whose transcript holds its earlier turns", { engine: "claude", reply: "UNRELEASED", commands: 1, seconds: 6 }, /^The claude worker .* having run 1 command, and/]
];
for (const [name, turn, account] of departed) {
  test(`a worker did not follow the probe procedure where it ${name}`, () => withTurn(turn, async (departures, probe) => {
    const [departure, ...others] = await departures([probe]);
    assert.match(departure?.account ?? "", account);
    assert.deepEqual(others, []);
  }));
}

const notDeparted: Array<[string, Turn]> = [
  ["a worker that held until its release and gave its token", { reply: "RELEASED_TOKEN", commands: 5, seconds: 40, ready: 5, release: 35 }],
  ["a worker released after the limit it was told to stop at", { reply: "UNRELEASED", commands: 20, seconds: 200, ready: 5, release: 190 }],
  ["a worker never released within its limit", { reply: "UNRELEASED", commands: 20, seconds: 130, ready: 5 }],
  ["a turn that failed", { status: "failed", reply: "", seconds: 3 }],
  ["a turn recorded as complete that the engine had not ended", { reply: DECLINED, ended: false, seconds: 3 }],
  ["a Claude turn recorded as complete between two tool calls", { engine: "claude", reply: DECLINED, ended: false, seconds: 3 }],
  ["a reply recorded otherwise than the engine gave it", { reply: "UNRELEASED", transcriptReply: "RELEASED_TOKEN", commands: 5, seconds: 40, ready: 5, release: 35 }]
];
for (const [name, turn] of notDeparted) {
  test(`${name} stays the test's own failure`, () => withTurn(turn, async (departures, probe) => {
    assert.deepEqual(await departures([probe]), []);
    await assert.rejects(assertUnlessDeparted(false, "the worker is gone", [probe], departures, { settlementMs: 0 }), { constructor: Error, message: /^the worker is gone \(within a further 0ms, 0 of the 1 / });
  }));
}

test("a wait for a held worker ends when that worker ends its turn, and otherwise names the whole wait", async () => {
  await withTurn({ reply: DECLINED, seconds: 3 }, async (departures, probe) => {
    await assert.rejects(waitUntilHeld(probe, departures, 420_000), ProcedureNotFollowed);
  });
  await withTurn({ status: "in-progress", reply: "", seconds: 3 }, async (departures, probe) => {
    await assert.rejects(waitUntilHeld(probe, departures, 600), { message: `${probe.paths.ready} did not appear within 600ms` });
    const ended = new Error("the launcher ended");
    await assert.rejects(waitUntilHeld(probe, departures, 420_000, AbortSignal.abort(ended)), (error) => error === ended);
  });
});

test("a test of held workers runs again only where a worker did not follow the procedure, and no more than three times", async () => {
  const diagnostics: string[] = [];
  const t = { diagnostic: (message: string) => { diagnostics.push(message); } };
  const met = new Error("the launcher's reply lacked the token");
  const departure = new ProcedureNotFollowed("The worker declined.", { cause: met });

  let runs = 0;
  await untilProcedureFollowed(t, async () => { runs += 1; if (runs === 1) throw departure; });
  assert.equal(runs, 2);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0]!, /The worker declined\. The test had met: the launcher's reply lacked the token/);

  runs = 0;
  await assert.rejects(untilProcedureFollowed(t, async () => { runs += 1; throw departure; }), (error: Error) => {
    assert.ok(error instanceof ProcedureNotFollowed);
    assert.match(error.message, /in any of 3 runs of this test, so it shows nothing about Ensemble\. The worker declined\./);
    assert.equal(error.cause, met);
    return true;
  });
  assert.equal(runs, 3);

  runs = 0;
  await assert.rejects(untilProcedureFollowed(t, async () => { runs += 1; throw met; }), (error) => error === met);
  assert.equal(runs, 1);
});

test("a departure excuses the check it made false and no other failure of the test", () =>
  withTurn({ reply: "UNRELEASED", commands: 3, seconds: 30, ready: 5, release: 25 }, async (departures, probe) => {
    // The worker departed, and the test meets a fault that has nothing to do with it.
    let runs = 0;
    const fault = new assert.AssertionError({ message: "held sessions changed scope between turns" });
    await assert.rejects(untilProcedureFollowed({ diagnostic: () => undefined }, async () => {
      runs += 1;
      await assertUnlessDeparted(true, "the worker is gone", [probe], departures);
      if (runs === 1) throw fault;
    }), (error) => error === fault);
    assert.equal(runs, 1);

    // A run that failed is a fault of its own; one that merely ended is what a departure brings about.
    const crashed = new Error("the launcher failed");
    await assert.rejects(assertStillHeld(AbortSignal.abort(crashed), [probe], departures), (error) => error === crashed);
    await assert.rejects(assertStillHeld(AbortSignal.abort(new EndedWhileHeld("the launcher ended")), [probe], departures), ProcedureNotFollowed);
    await assertStillHeld(new AbortController().signal, [probe], departures);
    // Another worker's departure explains nothing about this one.
    await assert.rejects(assertUnlessDeparted(false, "gone", [{ ...probe, token: "ANOTHER" }], departures, { settlementMs: 0 }), { constructor: Error, message: /^gone / });
  }));

test("a missing token is excused only where the worker never wrote it", async () => {
  await withTurn({ reply: "UNRELEASED", commands: 3, seconds: 30, ready: 5, release: 25 }, async (departures, probe) => {
    await assertReplied(`["${probe.token}"]`, probe, departures, "lost", 0);
    await assert.rejects(assertReplied("UNRELEASED", probe, departures, "lost", 0), ProcedureNotFollowed);
  });
  await withTurn({ reply: "RELEASED_TOKEN", commands: 2, seconds: 9, ready: 5, release: 40 }, async (departures, probe) => {
    await assert.rejects(assertReplied("", probe, departures, "lost", 0), { constructor: Error, message: /^lost / });
  });
});

test("a Claude session the test dispatched itself is judged by Claude's transcript", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-probe-session-"));
  try {
    const probe: HeldProbe = { paths: probePaths(root, "sibling"), evidence: { kind: "cgroup" }, token: "SIBLING_TOKEN", holdLimitSeconds: 120 };
    const departures = claudeSessionDepartures(path.join(root, "projects"), "session");
    assert.deepEqual(await departures([probe]), [], "no transcript yet");
    await mkdir(path.join(root, "projects", "-cwd"), { recursive: true });
    const at = (seconds: number) => new Date(START + seconds * 1000).toISOString();
    const write = (...entries: object[]) => writeFile(path.join(root, "projects", "-cwd", "session.jsonl"),
      [{ type: "user", timestamp: at(0), message: { content: heldProbePrompt(probe) } }, ...entries].map((entry) => `${JSON.stringify(entry)}\n`).join("") + '{"type":"assis');
    await write({ type: "assistant", timestamp: at(4), message: { content: [{ type: "tool_use" }], stop_reason: "tool_use" } });
    assert.deepEqual(await departures([probe]), [], "still in its turn");
    await write({ type: "assistant", timestamp: at(4), message: { content: [{ type: "text", text: DECLINED }], stop_reason: "end_turn" } });
    const [departure] = await departures([probe]);
    assert.match(departure?.account ?? "", /^The claude worker outside the run did not follow the probe procedure: it ended its own turn after 4s without making its ready file, having run no command/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("one worker's departure hides nothing that went wrong with another", () =>
  withTurn({ reply: "UNRELEASED", seconds: 3 }, async (departures, declined) => {
    const lost: HeldProbe = { ...declined, token: "LOST_TOKEN" };
    const output = JSON.stringify(["UNRELEASED", null]);
    let runs = 0;
    for (const order of [[declined, lost], [lost, declined]]) {
      runs = 0;
      await assert.rejects(untilProcedureFollowed({ diagnostic: () => undefined }, async () => {
        runs += 1;
        if (runs > 1) return;
        await everyCheck(order.map((probe) => () => assertReplied(output, probe, departures, `lost ${probe.token}`, 0)));
      }), { constructor: Error, message: /^lost LOST_TOKEN / });
      assert.equal(runs, 1);
    }
    await assert.rejects(everyCheck([() => assertReplied(output, declined, departures, "lost", 0), async () => undefined]), ProcedureNotFollowed);
    const collected = await collectChecks([async () => 1, async () => { throw new ProcedureNotFollowed("declined"); }, async () => 3]);
    assert.deepEqual(collected.results, [1, null, 3]);
    assert.ok(collected.departure instanceof ProcedureNotFollowed);
    assert.equal((await collectChecks([async () => 1])).departure, null);

    // One departure accounts for one missing worker, not for two, nor for the end of a run another should hold.
    const both = [declined, lost];
    await assert.rejects(assertUnlessDeparted(false, "one of two is gone", both, departures, { needed: 1 }), ProcedureNotFollowed);
    await assert.rejects(assertUnlessDeparted(false, "both are gone", both, departures, { settlementMs: 25 }),
      { constructor: Error, message: /^both are gone \(within a further 25ms, 1 of the 2 departures/ });
  }));

test("a departure gives way to the failure of anything that ran alongside", async () => {
  const departure = new ProcedureNotFollowed("The worker declined.");
  const crashed = new Error("live transcript lost previously read bytes");
  const audit = () => { assertRunSound(AbortSignal.abort(crashed)); };
  await assert.rejects(auditDeparture(departure, [() => undefined, audit]), (error) => error === crashed);
  await auditDeparture(departure, [() => { assertRunSound(AbortSignal.abort(new EndedWhileHeld("ended"))); }, () => { assertRunSound(new AbortController().signal); }]);
  // A test failing for a reason of its own keeps that reason.
  await auditDeparture(new Error("its own"), [audit]);
});

test("scopes are judged among the workers that wrote theirs", () => {
  const engines = ["claude", "claude", "codex", "codex"];
  assertScopeGrouping(["a", "b", "c", "c"], engines, "worker");
  assertScopeGrouping(["a", "a", "a", "a"], engines, "run");
  assertScopeGrouping([null, "b", null, "c"], engines, "worker");
  assertScopesKept(["a", "b", null], ["a", null, "c"]);
  for (const [groups, grouping] of [
    [[null, "b", "c", "d"], "worker"], [["a", "a", "c", null], "worker"], [[null, "c", "c", "c"], "worker"], [[null, "a", "a", "b"], "run"]
  ] as const) {
    assert.throws(() => assertScopeGrouping(groups, engines, grouping), /should (share a scope|have scopes of their own)/, JSON.stringify(groups));
  }
  assert.throws(() => assertScopesKept(["a", "b"], [null, "c"]), /held session 1 changed scope between turns/);
});

test("a reader that gives up on a failing run is heard after the run, and one that fails by itself is still heard", async () => {
  const heard: string[] = [];
  let endRun = (): void => undefined;
  const run = new Promise<void>((resolve) => { endRun = resolve; }).then(() => { heard.push("run"); });
  const reader = afterItsRun(Promise.reject(new Error("gave up")), run, 60_000).catch(() => { heard.push("reader"); });
  await new Promise((resolve) => setTimeout(resolve, 20));
  endRun();
  await Promise.all([run, reader]);
  assert.deepEqual(heard, ["run", "reader"]);

  await assert.rejects(afterItsRun(Promise.reject(new Error("at fault")), new Promise(() => undefined), 20), /at fault/);
});
