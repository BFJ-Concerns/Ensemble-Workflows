import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { AgyTurnGate, gateHook } from "../../src/agy-turn-gate.js";

const STOP = { terminationBehavior: "terminate" };

/** Runs the hook as agy does, and returns what it answers. */
async function hookRunner(t: TestContext): Promise<(env: Record<string, string>, invocationNum?: number) => Promise<unknown>> {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-agy-gate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const scriptPath = path.join(dir, "it's a gate.mjs");
  const { script, hooks } = gateHook(scriptPath);
  await writeFile(scriptPath, script);
  const { command } = (JSON.parse(hooks) as Record<string, { PreInvocation: [{ command: string }] }>)["ensemble-turn-gate"]!.PreInvocation[0];
  return async (env, invocationNum = 0) => {
    const child = spawn("sh", ["-c", command], { env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "ignore"] });
    child.stdin.end(JSON.stringify({ invocationNum, conversationId: "c", cwd: "/work", workspacePaths: ["/work"] }));
    let output = "";
    for await (const chunk of child.stdout) output += String(chunk);
    return JSON.parse(output) as unknown;
  };
}

test("the hook lets a turn go on only where its judge says so, and asks only at the turn's first model call", async (t) => {
  const run = await hookRunner(t);
  const gate = new AgyTurnGate();
  t.after(() => gate.close());
  const [go, stop, fail, closed] = await Promise.all([
    gate.admit(async () => true), gate.admit(async () => false), gate.admit(() => Promise.reject(new Error("no look"))), gate.admit(async () => true)
  ]);
  closed.close();
  assert.deepEqual(await Promise.all([run(go.env), run(stop.env), run(fail.env), run(closed.env), run(stop.env, 1)]), [{}, STOP, STOP, STOP, {}]);
});

test("the hook stops the turn where nobody answers it", async (t) => {
  const run = await hookRunner(t);
  const silent = net.createServer((socket) => { socket.on("error", () => undefined).resume().end(); });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const { port } = silent.address() as net.AddressInfo;
  assert.deepEqual(await run({ AGY_TURN_GATE: `${port}:pass` }), STOP, "a gate that hangs up");
  await new Promise((resolve) => silent.close(resolve));
  assert.deepEqual(await Promise.all([run({ AGY_TURN_GATE: `${port}:pass` }), run({})]), [STOP, STOP], "no gate, and no pass");
});

test("a gate that could not listen once listens for the next pass", async (t) => {
  const gate = new AgyTurnGate();
  t.after(() => gate.close());
  const listen = t.mock.method(net.Server.prototype, "listen", function (this: net.Server) {
    process.nextTick(() => this.emit("error", new Error("too many open files")));
    return this;
  });
  await assert.rejects(gate.admit(async () => true), /too many open files/);
  listen.mock.restore();
  assert.match((await gate.admit(async () => true)).env.AGY_TURN_GATE ?? "", /^\d+:/);
});
