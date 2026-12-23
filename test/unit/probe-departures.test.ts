import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { heldProbePrompt, probePaths, type HeldProbe } from "../live/held-worker-probes.js";
import { ProcedureNotFollowed, explainDepartures, procedureDepartures, untilProcedureFollowed, waitUntilHeld } from "../live/probe-departures.js";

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
async function withTurn(turn: Turn, use: (store: string, probe: HeldProbe) => Promise<void>): Promise<void> {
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
    await use(store, probe);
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
  test(`a worker did not follow the probe procedure where it ${name}`, () => withTurn(turn, async (store, probe) => {
    const [departure, ...others] = await procedureDepartures(store, [probe]);
    assert.match(departure ?? "", account);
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
  test(`${name} stays the test's own failure`, () => withTurn(turn, async (store, probe) => {
    const failure = new Error("the assertion the test met");
    assert.equal(await explainDepartures(failure, store, [probe]), failure);
  }));
}

test("a wait for a held worker ends when that worker ends its turn, and otherwise names the whole wait", async () => {
  await withTurn({ reply: DECLINED, seconds: 3 }, async (store, probe) => {
    await assert.rejects(waitUntilHeld(probe, store, 420_000), ProcedureNotFollowed);
  });
  await withTurn({ status: "in-progress", reply: "", seconds: 3 }, async (store, probe) => {
    await assert.rejects(waitUntilHeld(probe, store, 600), { message: `${probe.paths.ready} did not appear within 600ms` });
    const ended = new Error("the launcher ended");
    await assert.rejects(waitUntilHeld(probe, store, 420_000, AbortSignal.abort(ended)), (error) => error === ended);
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
