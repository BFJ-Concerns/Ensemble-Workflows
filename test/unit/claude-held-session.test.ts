import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { ClaudeCliControlPlane } from "../../src/claude-control-plane.js";
import { ClaudeEngineAdapter, EngineRegistry } from "../../src/engines.js";
import { ClaudePollTimeoutError, wasUndispatched } from "../../src/errors.js";
import { RunRecordWriter } from "../../src/run-record.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { heldBytes } from "../held-memory.js";
import { waitForCondition } from "../wait-for-condition.js";
import type { ClaudeSessionHandle } from "../../src/claude-control-plane.js";
import type { EngineSessionLoss } from "../../src/engines.js";
import type { RuntimeAgentRecord, SessionEventRecord } from "../../src/run-record.js";
import type { RuntimeEvent, WorkerSessionOptions } from "../../src/types.js";

/** Real roster/watch/attachment ownership over controlled executable endpoints. */
async function fixture(watchMs = 60_000, multiple = false) {
  const dir = await mkdtemp(path.join(tmpdir(), "claude-held-"));
  const mode = path.join(dir, "mode");
  const actions = path.join(dir, "attachments");
  const transcript = path.join(dir, "transcript.jsonl");
  const cli = path.join(dir, "claude.mjs");
  const tmux = path.join(dir, "tmux.mjs");
  await writeFile(mode, "present");
  await writeFile(mode + ".names", "[]");
  await writeFile(actions, "");
  await writeFile(cli, `#!${process.execPath}
    import {readFile,writeFile,rename} from 'node:fs/promises';
    const mode=${JSON.stringify(mode)};
    const multiple=${JSON.stringify(multiple)};
    const names=async()=>JSON.parse(await readFile(mode+'.names','utf8'));
    const save=async values=>{await writeFile(mode+'.names-next',JSON.stringify(values));await rename(mode+'.names-next',mode+'.names');};
    if(process.argv[2]==='--bg') {
      await writeFile(mode+'.dispatch',JSON.stringify(process.argv.slice(3)));
      const name=process.argv[process.argv.indexOf('--name')+1];
      if(multiple) await save([...(await names()),name]); else await writeFile(mode+'.name',name);
      for await(const chunk of process.stdin) void chunk;
    }
    if(process.argv[2]==='agents') {
      const state=(await readFile(mode,'utf8')).trim();
      if(state==='unavailable') process.exit(1);
      const hidden=JSON.parse(await readFile(mode+'.hidden','utf8').catch(()=>'[]'));
      const listed=multiple?await names():[await readFile(mode+'.name','utf8')];
      process.stdout.write(JSON.stringify(state==='absent'?[]:listed.filter(name=>!hidden.includes(name)).map(name=>({id:multiple?name:'held',sessionId:multiple?'native-'+name:'native-held',name,kind:'background',pid:process.pid,cwd:${JSON.stringify(dir)},status:'idle',state:'done'}))));
    }
    if(['stop','rm'].includes(process.argv[2])) {
      if(multiple) await save((await names()).filter(name=>name!==process.argv[3])); else await writeFile(mode,'absent');
    }
  `, { mode: 0o700 });
  await writeFile(tmux, `#!${process.execPath}
    import {access,appendFile,writeFile,unlink,readFile} from 'node:fs/promises';
    const a=process.argv.slice(2), marker=a[1]+'.attached';
    if(a.includes('new-session')) {
      const name=a[a.indexOf('-s')+1];
      await appendFile(${JSON.stringify(mode)}+'.attempts',name+'\\n');
      if((await readFile(${JSON.stringify(mode)}+'.refused-attachment','utf8').catch(()=>''))===name) {
        process.stderr.write('controlled attachment refusal'); process.exit(1);
      }
      await writeFile(marker,'alive'); await appendFile(${JSON.stringify(actions)},marker+'\\n');
      await writeFile(${JSON.stringify(mode)}+'.attachment-env',JSON.stringify({worker:process.env.ENSEMBLE_CLAUDE_WORKER??null}));
      if((await readFile(${JSON.stringify(mode)}+'.attachment','utf8').catch(()=>''))==='hold') setInterval(()=>{},1000);
    }
    if(a.includes('has-session')) { try {await access(marker);} catch {process.exit(1);} }
    if(a.includes('kill-server')) await unlink(marker).catch(()=>{});
  `, { mode: 0o700 });
  class Plane extends ClaudeCliControlPlane {
    steers = 0;
    pending = false;
    /** Rows the worker's work leaves in its transcript before each answer. */
    work = "";
    /** The rows a typed message leaves in the transcript, in place of the message and an answer, where it gives any. */
    rowsFor: ((message: string) => Promise<object[] | undefined>) | undefined;
    handle: ClaudeSessionHandle | undefined;
    override async steer(handle: ClaudeSessionHandle, message: string) {
      this.handle = handle;
      this.steers++;
      const rows = await this.rowsFor?.(message);
      if (rows !== undefined) {
        await appendFile(transcript, rows.map((row) => JSON.stringify(row) + "\n").join(""));
        return { submitted: true as const };
      }
      await appendFile(transcript, JSON.stringify({ type: "user", message: { content: message } }) + "\n" + this.work);
      if (!this.pending) await appendFile(transcript, JSON.stringify({ type: "assistant", message: {
        model: "claude-fixture", content: [{ type: "text", text: "done" }], stop_reason: "end_turn"
      } }) + "\n");
      return { submitted: true as const };
    }
    override async transcriptPath() { return transcript; }
    override async tmuxAvailable() { return true; }
  }
  const events: RuntimeEvent[] = [];
  const plane = new Plane({ claudeBin: cli, tmuxBin: tmux, placementWatchIntervalMs: watchMs, valveAttachSettleMs: 0,
    onEvent: event => events.push(event) });
  return { dir, mode, actions, plane, events, async dispose() { await plane.close(); await rm(dir, { recursive: true, force: true }); } };
}

test("held Claude roster loss excludes failed queries, parking gaps and intentional close", async () => {
  const f = await fixture();
  const losses: EngineSessionLoss[] = [];
  const handle = await f.plane.dispatch({ prompt: "first", name: "held", cwd: f.dir, onLost: loss => { losses.push(loss); throw new Error("observer"); } });
  try {
    await writeFile(f.mode, "unavailable");
    for (let i = 0; i < 4; i++) assert.equal((await f.plane.poll(handle)).present, true);
    assert.equal(losses.length, 0);
    await writeFile(f.mode, "absent");
    await f.plane.poll(handle); await f.plane.poll(handle);
    await writeFile(f.mode, "present");
    await f.plane.poll(handle);
    assert.equal(losses.length, 0, "a parking gap became a permanent loss");
    await writeFile(f.mode, "absent");
    await f.plane.poll(handle); await f.plane.poll(handle);
    assert.equal(losses.length, 0);
    await f.plane.poll(handle);
    assert.equal(losses.length, 1);
    assert.equal(losses[0]?.nativeSession, handle.sessionId);
    await f.plane.poll(handle);
    assert.equal(losses.length, 1, "loss repeated after confirmation");
    await f.plane.stop(handle);
    await writeFile(f.mode, "present");
    const next = await f.plane.dispatch({ prompt: "first", name: "held", cwd: f.dir, onLost: loss => losses.push(loss) });
    await f.plane.stop(next);
    for (let i = 0; i < 3; i++) await f.plane.poll(next);
    assert.equal(losses.length, 1, "intentional close was reported lost");
  } finally { await f.plane.stop(handle); await f.dispose(); }
});

test("a held Claude worker removed before its prompt was submitted is a failure that spent nothing", async () => {
  const before = process.env.TMUX_TMPDIR;
  process.env.TMUX_TMPDIR = path.join(tmpdir(), "ensemble-no-such-directory");
  const f = await fixture().finally(() => {
    if (before === undefined) delete process.env.TMUX_TMPDIR;
    else process.env.TMUX_TMPDIR = before;
  });
  try {
    const failure = await f.plane.dispatch({ prompt: "first", name: "held", cwd: f.dir, keepAlive: true }).then(() => null, (error: unknown) => error);
    assert.match(String(failure), /ENOENT/);
    assert.equal(f.plane.steers, 0);
    assert.equal(wasUndispatched(failure), true);
  } finally { await f.dispose(); }
});

test("held Claude keeps its attachment, repairs a dead client between turns and removes it on close", async () => {
  const f = await fixture(10);
  const handle = await f.plane.dispatch({ prompt: "first", name: "held", cwd: f.dir, keepAlive: true });
  const markers = async () => (await readFile(f.actions, "utf8")).trim().split("\n");
  try {
    const first = (await markers())[0]!;
    assert.deepEqual(JSON.parse(await readFile(f.mode + ".attachment-env", "utf8")), {
      worker: process.env.ENSEMBLE_CLAUDE_WORKER ?? null
    }, "an attach client that can start the shared daemon must not receive this session's ownership tag");
    assert.equal((await readFile(first, "utf8")), "alive");
    await rm(first);
    await waitForCondition(async () => (await markers()).length === 2, "idle client to be reattached", 10_000, 10);
    assert.equal(f.plane.steers, 1, "attachment recovery submitted another prompt");
    const current = (await markers())[1]!;
    assert.equal(await readFile(current, "utf8"), "alive");
    await f.plane.stop(handle);
    await assert.rejects(readFile(current), { code: "ENOENT" });
  } finally { await f.plane.stop(handle); await f.dispose(); }
});

for (const schema of [undefined, { type: "string" }] as const) {
  test(`Claude loss between turns is archived once and later ${schema ? "schema" : "text"} sends spend one attempt without steering`, async () => {
    const f = await fixture(10);
    const runtime = new EnsembleRuntime({ defaultMaxAttempts: 3, engines: new EngineRegistry([new ClaudeEngineAdapter({ controlPlane: f.plane, config: { pollIntervalMs: 1 } })]) });
    const writer = await RunRecordWriter.start({ storeDir: path.join(f.dir, "records"), runUuid: "held-loss", cwd: f.dir,
      workflowPath: path.join(f.dir, "workflow.js"), workflowSource: "return true;", args: [], cliFlags: { jsonArgs: false } });
    runtime.setRunRecorder(writer);
    const held = runtime.createWorkerSession({ engine: "claude", maxAttempts: 3 });
    try {
      assert.equal(await held.send("first"), "done");
      await writeFile(f.mode, "absent");
      await waitForCondition(async () => held.lost, "idle roster loss to reach the handle", 10_000, 10);
      assert.equal(await held.send("second", schema ? { schema } : {}), null);
      assert.equal(await held.send("third"), null);
      assert.equal(f.plane.steers, 1);
      await runtime.close();
      await writer.finish({ status: "complete", exitCode: 0, result: null });
      const manifest = JSON.parse(await readFile(path.join(writer.archiveDir, "manifest.json"), "utf8"));
      assert.equal(manifest.session_events.length, 1);
      assert.equal(manifest.session_events[0].native_session, "native-held");
      for (const id of [2, 3]) {
        const record = JSON.parse(await readFile(path.join(writer.archiveDir, `agents/${String(id).padStart(6, "0")}/agent.json`), "utf8"));
        assert.equal(record.attempts.length, 1);
        assert.equal(record.attempts[0].failure.kind, "session-lost");
        assert.equal(record.attempts[0].classification.rule, "session.lost");
      }
    } finally { await runtime.close(); await f.dispose(); }
  });
}

test("a send that discovers Claude missing reports loss before returning and never opens the valve", async () => {
  const f = await fixture();
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 3, engines: new EngineRegistry([new ClaudeEngineAdapter({ controlPlane: f.plane, config: { pollIntervalMs: 1 } })]) });
  const held = runtime.createWorkerSession({ engine: "claude" });
  try {
    assert.equal(await held.send("first"), "done");
    await writeFile(f.mode, "absent");
    assert.equal(await held.send("second"), null);
    assert.equal(held.lost, true);
    assert.equal(f.plane.steers, 1);
  } finally { await runtime.close(); await f.dispose(); }
});

test("loss during preflight delay leaves the unsent turn's archived output empty", { timeout: 10_000 }, async () => {
  const f = await fixture();
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 3,
    engines: new EngineRegistry([new ClaudeEngineAdapter({ controlPlane: f.plane, config: { pollIntervalMs: 60_000 } })]) });
  const records: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({ recordAgent: async record => { records.push(structuredClone(record)); } } as RunRecordWriter);
  const held = runtime.createWorkerSession({ engine: "claude" });
  try {
    assert.equal(await held.send("first"), "done");
    const handle = f.plane.handle;
    assert.ok(handle);
    const poll = f.plane.poll.bind(f.plane);
    const preflight = Promise.withResolvers<void>();
    f.plane.poll = async current => {
      const status = await poll(current);
      if (!status.present) preflight.resolve();
      return status;
    };
    await writeFile(f.mode, "absent");
    const pending = held.send("second");
    await preflight.promise;
    // Let the engine enter its poll delay, then supply the two remaining
    // observations through the watch's real presence accounting.
    await new Promise<void>(setImmediate);
    await poll(handle);
    await poll(handle);
    assert.equal(await pending, null);
    assert.equal(held.lost, true);
    const record = records.at(-1)!;
    assert.equal(record.attempts.length, 1);
    assert.equal(record.attempts[0]?.failure?.kind, "session-lost");
    assert.equal(record.attempts[0]?.rawOutput, null);
    assert.equal(record.rawOutput, null);
    assert.equal(f.plane.steers, 1);
  } finally { await runtime.close(); await f.dispose(); }
});

test("Claude reports a mid-turn loss before settling its sole attempt and keeps partial evidence", async () => {
  const f = await fixture(10);
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 3,
    engines: new EngineRegistry([new ClaudeEngineAdapter({ controlPlane: f.plane, config: { pollIntervalMs: 1 } })]) });
  const writer = await RunRecordWriter.start({ storeDir: path.join(f.dir, "records"), runUuid: "held-mid-loss", cwd: f.dir,
    workflowPath: path.join(f.dir, "workflow.js"), workflowSource: "return true;", args: [], cliFlags: { jsonArgs: false } });
  runtime.setRunRecorder(writer);
  const held = runtime.createWorkerSession({ engine: "claude" });
  try {
    assert.equal(await held.send("first"), "done");
    f.plane.pending = true;
    const pending = held.send("second");
    await waitForCondition(async () => f.plane.steers === 2, "the second turn to submit", 10_000, 10);
    const transcript = await f.plane.transcriptPath();
    await appendFile(transcript, JSON.stringify({ type: "assistant", message: {
      content: [{ type: "text", text: "partial answer" }], stop_reason: "tool_use"
    } }) + "\n");
    await writeFile(f.mode, "absent");
    assert.equal(await pending, null);
    assert.equal(held.lost, true);
    assert.equal(writer.manifest.session_events.length, 1);
    const record = JSON.parse(await readFile(path.join(writer.archiveDir, "agents/000002/agent.json"), "utf8"));
    assert.equal(record.attempts.length, 1);
    assert.equal(record.attempts[0].failure.kind, "session-lost");
    assert.equal(record.attempts[0].raw_output, "partial answer");
    const [reference] = record.transcripts;
    assert.equal(reference.partial, true);
    const evidence = await readFile(path.join(writer.archiveDir, reference.path), "utf8");
    assert.match(evidence, /partial answer/);
    assert.doesNotMatch(evidence, /"first"/);
    assert.equal(f.plane.steers, 2);
  } finally { await runtime.close(); await f.dispose(); }
});

test("Claude loss after the opening transcript settles the creating send once and stays lost", { timeout: 10_000 }, async () => {
  const f = await fixture();
  f.plane.pending = true;
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 3,
    engines: new EngineRegistry([new ClaudeEngineAdapter({ controlPlane: f.plane, config: { pollIntervalMs: 1 } })]) });
  const records: RuntimeAgentRecord[] = [];
  const losses: unknown[] = [];
  runtime.setRunRecorder({
    recordAgent: async record => { records.push(structuredClone(record)); },
    recordSessionEvent: async event => { losses.push(event); }
  } as RunRecordWriter);
  const held = runtime.createWorkerSession({ engine: "claude" });
  const firstLife = Promise.withResolvers<void>();
  const disappear = Promise.withResolvers<void>();
  const poll = f.plane.poll.bind(f.plane);
  f.plane.poll = async handle => {
    firstLife.resolve();
    await disappear.promise;
    return poll(handle);
  };
  try {
    const pending = held.send("first");
    // The engine polls only after reading and verifying its opening receipt.
    await firstLife.promise;
    assert.equal(held.lost, false);
    await appendFile(await f.plane.transcriptPath(), JSON.stringify({ type: "assistant", message: {
      content: [{ type: "text", text: "opening partial answer" }], stop_reason: "tool_use"
    } }) + "\n");
    await writeFile(f.mode, "absent");
    disappear.resolve();
    assert.equal(await pending, null);
    assert.equal(held.lost, true);
    assert.equal(records.at(-1)?.attempts.length, 1);
    assert.equal(records.at(-1)?.attempts[0]?.failure?.kind, "session-lost");
    assert.equal(records.at(-1)?.status, "failed");
    assert.equal(records.at(-1)?.rawOutput, "opening partial answer");
    assert.equal(await held.send("second"), null);
    assert.equal(records.at(-1)?.attempts.length, 1);
    assert.equal(records.at(-1)?.attempts[0]?.failure?.kind, "session-lost");
    assert.equal(losses.length, 1);
    assert.equal(f.plane.steers, 1, "a lost opening worker received more input");
  } finally { disappear.resolve(); await runtime.close(); await f.dispose(); }
});

test("a throwing Claude session-loss observer cannot fail later attempts or repeat the notice", async () => {
  const f = await fixture(10);
  const adapter = new ClaudeEngineAdapter({ controlPlane: f.plane, cwd: f.dir });
  let notices = 0;
  const session = adapter.createSession({}, { onLost: () => { notices++; throw new Error("observer refused"); } });
  try {
    assert.equal((await session.beginTurn("first", {}).runAttempt({ attempt: 1 })).text, "done");
    await writeFile(f.mode, "absent");
    await waitForCondition(async () => notices === 1, "loss observer to run", 10_000, 10);
    for (let i = 0; i < 2; i++) {
      const result = await session.beginTurn("next", {}).runAttempt({ attempt: 1 });
      assert.equal(result.attemptFailure?.kind, "session-lost");
    }
    assert.equal(notices, 1);
    assert.equal(f.plane.steers, 1);
  } finally { await adapter.close(); await f.dispose(); }
});

for (const closing of [false, true]) {
  test(`a held attachment being established is reclaimed on ${closing ? "control-plane close" : "dispatch cancellation"}`, async () => {
    const f = await fixture();
    await writeFile(f.mode + ".attachment", "hold");
    const controller = new AbortController();
    const pending = f.plane.dispatch({ prompt: "first", name: "held", cwd: f.dir, keepAlive: true, signal: controller.signal });
    // Observe the rejection immediately; cancellation may settle it before
    // the close-side reclamation returns.
    const rejected = assert.rejects(pending);
    try {
      await waitForCondition(async () => (await readFile(f.actions, "utf8")).trim().length > 0,
        "the held attachment launch to begin", 10_000, 10);
      if (closing) await f.plane.close();
      else controller.abort(new Error("dispatch cancelled"));
      await rejected;
      await f.plane.close();
      assert.equal(f.plane.steers, 0, "cancelling attachment setup submitted the opening");
      const markers = (await readFile(f.actions, "utf8")).trim().split("\n");
      for (const marker of markers) await assert.rejects(readFile(marker), { code: "ENOENT" });
    } finally { controller.abort(); await f.dispose(); }
  });
}

test("a refused attachment repair cannot starve another worker's loss or client repair", { timeout: 15_000 }, async () => {
  const f = await fixture(10, true);
  const handles: ClaudeSessionHandle[] = [];
  const losses: EngineSessionLoss[] = [];
  try {
    for (const name of ["first", "second", "third"]) handles.push(await f.plane.dispatch({
      prompt: "first", name, cwd: f.dir, keepAlive: true, onLost: loss => losses.push(loss)
    }));
    const markers = (await readFile(f.actions, "utf8")).trim().split("\n");
    assert.equal(markers.length, 3);
    await writeFile(f.mode + ".refused-attachment", "ensemble-held-first");
    await writeFile(f.mode + ".hidden", JSON.stringify(["second"]));
    await rm(markers[0]!);
    await rm(markers[2]!);
    await waitForCondition(async () => (await readFile(f.mode + ".attempts", "utf8")).split("\n")
      .filter(name => name === "ensemble-held-first").length >= 7,
    "six unsuccessful first-client repairs", 10_000, 10);
    assert.deepEqual(losses.map(loss => loss.nativeSession), ["native-second"],
      "the first client's refusal starved the missing worker's observations");
    const created = (await readFile(f.actions, "utf8")).trim().split("\n");
    assert.equal(created.length, 4, "the third worker's dead client was not repaired");
    assert.equal(await readFile(created[3]!, "utf8"), "alive");
    assert.equal(f.plane.steers, 3, "repair submitted a model turn");
    assert.ok(f.events.some(event => event.method === "claude/workerScopeWatchError" && event.params.sessionId === "native-first"));
  } finally {
    for (const handle of handles) await f.plane.stop(handle);
    await f.dispose();
  }
});

test("opening absences keep the watch available until the native worker is established", async () => {
  const f = await fixture();
  const losses: EngineSessionLoss[] = [];
  let ready = false;
  const handle = await f.plane.dispatch({ prompt: "first", name: "held", cwd: f.dir,
    lossReady: () => ready, onLost: loss => losses.push(loss) });
  try {
    await writeFile(f.mode, "absent");
    for (let i = 0; i < 4; i++) await f.plane.poll(handle);
    assert.equal(losses.length, 0, "opening availability became a held-worker loss");
    await writeFile(f.mode, "present");
    await f.plane.poll(handle);
    ready = true;
    await writeFile(f.mode, "absent");
    for (let i = 0; i < 3; i++) await f.plane.poll(handle);
    assert.equal(losses.length, 1, "early absence permanently removed the worker's watch");
  } finally { await f.plane.stop(handle); await f.dispose(); }
});

/** A tool result `bytes` long, as Claude Code writes one, with a character that has V8 keep two bytes for every one. */
function toolResultRow(bytes: number): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "call", content: `—${"x".repeat(bytes)}` }
  ] } }) + "\n";
}

test("a held Claude session archives each byte once and releases finished transcripts from memory", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const workBytes = 1_000_000;
  const turns = 10;
  const writer = await RunRecordWriter.start({ storeDir: path.join(f.dir, "records"), runUuid: "held-long", cwd: f.dir,
    workflowPath: path.join(f.dir, "workflow.js"), workflowSource: "return true;", args: [], cliFlags: { jsonArgs: false } });
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 1, engines: new EngineRegistry([new ClaudeEngineAdapter({ controlPlane: f.plane, config: { pollIntervalMs: 1 } })]) });
  runtime.setRunRecorder(writer);
  const held = runtime.createWorkerSession({ engine: "claude" });
  const ends: number[] = [];
  const send = async (): Promise<void> => {
    f.plane.work = toolResultRow(workBytes);
    assert.equal(await held.send("go on"), "done");
    ends.push((await stat(await f.plane.transcriptPath())).size);
  };
  try {
    await send();
    await send();
    const before = await heldBytes();
    while (ends.length < turns) await send();
    const grown = await heldBytes() - before;
    assert.ok(grown < workBytes, `${turns - 2} finished turns of ${workBytes} bytes still hold ${grown} bytes`);
    await runtime.close();
    await writer.finish({ status: "complete", exitCode: 0, result: null });

    const manifest = JSON.parse(await readFile(path.join(writer.archiveDir, "manifest.json"), "utf8")) as { files: Array<{ path: string; sha256: string; size: number }> };
    const whole = await readFile(await f.plane.transcriptPath());
    const parts: Buffer[] = [];
    for (const [index, end] of ends.entries()) {
      const record = JSON.parse(await readFile(path.join(writer.archiveDir, `agents/${String(index + 1).padStart(6, "0")}/agent.json`), "utf8"));
      const [reference] = record.transcripts;
      const archived = await readFile(path.join(writer.archiveDir, reference.path));
      assert.equal(reference.start_byte, ends[index - 1] ?? 0);
      assert.equal(reference.partial, false);
      assert.equal(manifest.files.find((file) => file.path === reference.path)?.sha256, createHash("sha256").update(archived).digest("hex"));
      parts.push(archived);
      assert.ok(Buffer.concat(parts).equals(whole.subarray(0, end)), `cannot reconstruct the session through turn ${index + 1}`);
    }
    const copies = manifest.files.filter(file => file.path.endsWith(".jsonl"));
    assert.equal(copies.length, turns);
    assert.equal(copies.reduce((sum, file) => sum + file.size, 0), whole.length);
  } finally { await runtime.close(); await f.dispose(); }
});

test("following a held Claude worker reads what its transcript gained, not the history before it", { timeout: 60_000 }, async (t) => {
  const f = await fixture();
  const history = 8_000_000;
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 1, engines: new EngineRegistry([new ClaudeEngineAdapter({ controlPlane: f.plane, config: { pollIntervalMs: 1 } })]) });
  const held = runtime.createWorkerSession({ engine: "claude" });
  try {
    f.plane.work = toolResultRow(history);
    assert.equal(await held.send("a long turn"), "done");
    f.plane.work = "";
    f.plane.pending = true;
    const parse = JSON.parse;
    let parsed = 0;
    let looks = 0;
    t.mock.method(JSON, "parse", (text: string, reviver?: Parameters<typeof JSON.parse>[1]) => { parsed += text.length; return parse(text, reviver) as unknown; });
    const poll = f.plane.poll.bind(f.plane);
    f.plane.poll = async (handle) => { looks += 1; return poll(handle); };
    const answer = held.send("a short one");
    await waitForCondition(async () => looks >= 5, "the worker to be looked at five times", 10_000, 10);
    await appendFile(await f.plane.transcriptPath(), JSON.stringify({ type: "assistant", message: {
      model: "claude-fixture", content: [{ type: "text", text: "short answer" }], stop_reason: "end_turn"
    } }) + "\n");
    assert.equal(await answer, "short answer");
    assert.ok(parsed < history / 10, `a short turn after ${history} bytes of history parsed ${parsed} characters`);
  } finally { await runtime.close(); await f.dispose(); }
});

/** The settings file the worker was dispatched with, as Claude Code reads it. */
async function dispatchedSettings(mode: string): Promise<{
  env: Record<string, string>; autoCompactEnabled?: boolean; hooks?: { PreCompact: Array<{ hooks: Array<{ type: string; command: string }> }> };
}> {
  const args = JSON.parse(await readFile(mode + ".dispatch", "utf8")) as string[];
  return JSON.parse(await readFile(args[args.indexOf("--settings") + 1]!, "utf8"));
}

/** What the settings' `PreCompact` hooks add to a summary's instructions. */
async function hookOutput(settings: Awaited<ReturnType<typeof dispatchedSettings>>): Promise<string> {
  const printed = await Promise.all((settings.hooks?.PreCompact ?? []).flatMap(({ hooks }) => hooks)
    .map(({ command }) => promisify(execFile)("/bin/sh", ["-c", command])));
  return printed.map(({ stdout }) => stdout).join("");
}

/** Where Claude Code 2.1.358 compacts under a settings file's variables, for a model whose own window holds `modelWindow` tokens. */
function compactsAt({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: size, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: percentage }: Record<string, string>, modelWindow: number): number {
  const usable = Math.min(modelWindow, Math.max(100_000, Number(size))) - 20_000;
  return Math.min(usable - 13_000, Math.floor(usable * Number(percentage) / 100));
}

const reply = (id: string, text: string, tokens: number): object => ({ type: "assistant", message: {
  id, model: "claude-fixture", content: [{ type: "text", text }], stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: tokens - 15, cache_creation_input_tokens: 0 }
} });
const boundary = (trigger: "manual" | "auto", preTokens: number): object[] => [
  { type: "system", subtype: "compact_boundary", content: "Conversation compacted", compactMetadata: { trigger, preTokens, postTokens: 5_000 } },
  { type: "user", isCompactSummary: true, message: { role: "user", content: "This session is being continued from a previous conversation." } }
];
const printed = (stream: "stdout" | "stderr", text: string): object =>
  ({ type: "system", subtype: "local_command", content: `<local-command-${stream}>${text}</local-command-${stream}>` });

/** A held Claude worker over the fixture, and what its run records. */
async function heldForCompaction(session: Partial<WorkerSessionOptions>, body: (worker: {
  f: Awaited<ReturnType<typeof fixture>>; held: ReturnType<EnsembleRuntime["createWorkerSession"]>;
  records: RuntimeAgentRecord[]; sessionEvents: SessionEventRecord[];
}) => Promise<void>): Promise<void> {
  const f = await fixture();
  const runtime = new EnsembleRuntime({ defaultMaxAttempts: 1, engines: new EngineRegistry([new ClaudeEngineAdapter({ controlPlane: f.plane, config: { pollIntervalMs: 1 } })]) });
  const records: RuntimeAgentRecord[] = [];
  const sessionEvents: SessionEventRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: async () => {}, recordAttemptEnd: async () => {},
    recordAgent: async (record: RuntimeAgentRecord) => { if (record.status !== "in-progress") records.push(structuredClone(record)); },
    recordSessionEvent: async (event: SessionEventRecord) => { sessionEvents.push(event); }
  } as unknown as RunRecordWriter);
  try {
    await body({ f, records, sessionEvents, held: runtime.createWorkerSession({ engine: "claude", ...session } as WorkerSessionOptions) });
  } finally { await runtime.close(); await f.dispose(); }
}

const compactions = (events: SessionEventRecord[]) => events.flatMap((event) => event.event === "compacted" ? [[event.trigger, event.tokensBefore, event.tokensAfter]] : []);
/** What each turn's record says its worker ran without, and why. */
const unhonoured = (records: RuntimeAgentRecord[]) => records.map(({ unhonouredOptions }) => (unhonouredOptions ?? []).map(({ option, reason }) => [option, reason] as const));

test("a held Claude session compacts when asked, to the focus it is given, and says why when Claude Code does not", async () => {
  await heldForCompaction({}, async ({ f, held, records, sessionEvents }) => {
    assert.equal(await held.compact(), false);
    assert.equal(f.plane.steers, 0, "there is no conversation yet, so no worker is started for it");
    const typed: string[] = [];
    f.plane.rowsFor = async (message) => {
      typed.push(message);
      if (message.startsWith("/compact")) {
        return typed.length < 4 ? [...boundary("manual", 41_000), printed("stdout", "\u001b[2mCompacted\u001b[22m")]
          : [printed("stderr", "Compaction blocked by PreCompact hook: not now")];
      }
      return [{ type: "user", message: { content: message } }, reply(`msg-${typed.length}`, `answer ${typed.length}`, 40_000 + typed.length)];
    };
    assert.equal(await held.send("one"), "answer 1");
    assert.equal(held.contextTokens, 40_001);
    assert.equal(await held.compact("the plan\nand the open questions"), true);
    assert.equal(typed[1], "/compact the plan\nand the open questions");
    assert.equal(held.contextTokens, null, "no call has measured what the summary left");
    assert.equal(await held.send("two"), "answer 3");
    assert.equal(held.contextTokens, 40_003);
    assert.equal(await held.compact(), false);
    assert.equal(typed[3], "/compact");
    assert.equal(held.contextTokens, 40_003);
    assert.equal(await held.send("three"), "answer 5");
    assert.deepEqual(compactions(sessionEvents), [["requested", 41_000, null]]);
    assert.deepEqual(records.map(({ attempts }) => attempts.map(({ failure }) => failure?.message ?? null)), [
      [null], [null], [null],
      ["Claude Code did not compact the session: Compaction blocked by PreCompact hook: not now"], [null]
    ]);
  });
});

test("a timed-out Claude compaction finishes before another command or message can reach the worker", async (t) => {
  await heldForCompaction({ timeoutMs: 10_000 }, async ({ f, held, sessionEvents }) => {
    assert.equal(await held.send("one"), "done");
    const poll = f.plane.poll.bind(f.plane);
    const now = Date.now;
    let elapsed = 0;
    t.mock.method(Date, "now", () => now() + elapsed);
    let busy = false;
    f.plane.poll = async (handle) => {
      if (!busy) return poll(handle);
      elapsed += 10_000;
      return { present: true, status: "busy", state: "working" };
    };
    f.plane.rowsFor = async () => { busy = true; return []; };
    assert.equal(await held.compact("first"), false);
    assert.equal(await held.send("too soon"), null);
    assert.equal(await held.compact("too soon"), false);
    assert.equal(f.plane.steers, 2, "only the opening and the first command reached the worker");

    const late = [...boundary("manual", 42_000), printed("stdout", "Compacted")];
    await appendFile(await f.plane.transcriptPath(), late.map(row => JSON.stringify(row) + "\n").join(""));
    busy = false;
    f.plane.rowsFor = async () => [printed("stderr", "Nothing left to compact")];
    assert.equal(await held.compact("again"), false);
    assert.equal(f.plane.steers, 3);
    assert.deepEqual(compactions(sessionEvents), [["requested", 42_000, null]]);
    f.plane.rowsFor = undefined;
    assert.equal(await held.send("two"), "done");
  });
});

for (const wait of [6_000, 10_000]) {
  test(`waiting ${wait}ms for a previous Claude summary leaves only the remainder of the attempt for delivery`, async (t) => {
    await heldForCompaction({ timeoutMs: 10_000 }, async ({ f, held, sessionEvents }) => {
      assert.equal(await held.send("one"), "done");
      const now = Date.now;
      let elapsed = 0;
      t.mock.method(Date, "now", () => now() + elapsed);
      f.plane.rowsFor = async () => {
        elapsed += 10_000;
        return [];
      };
      assert.equal(await held.compact("first"), false);

      // While the session is being checked, the earlier command finishes.
      const poll = f.plane.poll.bind(f.plane);
      f.plane.poll = async () => {
        f.plane.poll = poll;
        elapsed += wait;
        const late = [...boundary("manual", 42_000), printed("stdout", "Compacted")];
        await appendFile(await f.plane.transcriptPath(), late.map(row => JSON.stringify(row) + "\n").join(""));
        return { present: true, status: "idle", state: "done" };
      };
      f.plane.rowsFor = async () => {
        elapsed += 5_000;
        return undefined;
      };
      assert.equal(await held.send("second"), null);
      assert.equal(f.plane.steers, wait === 10_000 ? 2 : 3, "delivery starts only with time remaining");
      assert.deepEqual(compactions(sessionEvents), [["requested", 42_000, null]]);
    });
  });
}

test("the final Claude failure read reports its summary and size once, and an unmetered reply inherits neither", async () => {
  await heldForCompaction({}, async ({ f, held, records, sessionEvents }) => {
    assert.equal(await held.send("one"), "done");
    const poll = f.plane.poll.bind(f.plane);
    f.plane.rowsFor = async (message) => {
      f.plane.poll = async () => {
        f.plane.poll = poll;
        const late = [...boundary("auto", 90_000), reply("msg-2", "late", 12_000)];
        await appendFile(await f.plane.transcriptPath(), late.map(row => JSON.stringify(row) + "\n").join(""));
        throw new ClaudePollTimeoutError("deadline reached");
      };
      return [{ type: "user", message: { content: message } }];
    };
    assert.equal(await held.send("two"), null);
    assert.equal(held.contextTokens, 12_000);
    f.plane.rowsFor = undefined;
    assert.equal(await held.send("three"), "done");
    assert.equal(held.contextTokens, 12_000);
    assert.deepEqual(records.map(record => record.context?.tokens ?? null), [null, 12_000, null]);
    assert.deepEqual(compactions(sessionEvents), [["automatic", 90_000, null]]);
  });
});

test("a held Claude session is lost, not left waiting, when its worker goes before or during a compaction", async () => {
  for (const during of [false, true]) {
    await heldForCompaction({}, async ({ f, held, records }) => {
      assert.equal(await held.send("one"), "done");
      f.plane.rowsFor = async () => { await writeFile(f.mode, "absent"); return []; };
      if (!during) await writeFile(f.mode, "absent");
      assert.equal(await held.compact(), false);
      assert.equal(held.lost, true);
      assert.equal(f.plane.steers, during ? 2 : 1);
      assert.equal(records.at(-1)?.attempts.at(-1)?.failure?.kind, "session-lost");
    });
  }
});

test("a compaction Claude Code makes by itself is recorded against its turn, whose answer and occupancy are those after it", async () => {
  await heldForCompaction({}, async ({ f, held, sessionEvents }) => {
    f.plane.rowsFor = async (message) => [
      { type: "user", message: { content: message } }, reply("msg-1", "looking", 90_000), ...boundary("auto", 91_000), reply("msg-2", "found it", 12_000)
    ];
    assert.equal(await held.send("one"), "found it");
    assert.equal(held.contextTokens, 12_000);
    assert.deepEqual(compactions(sessionEvents), [["automatic", 91_000, null]]);
  });
});

test("a held Claude session's compaction threshold holds at any size, and is not switched off by the operator's own settings", async () => {
  for (const atTokens of [20_000, 67_000, 67_001, 80_000, 150_000]) {
    await heldForCompaction({ compaction: { atTokens } }, async ({ f, held, sessionEvents }) => {
      assert.equal(await held.send("one"), "done");
      const settings = await dispatchedSettings(f.mode);
      assert.ok(Math.abs(compactsAt(settings.env, 200_000) - atTokens) <= 1, `${atTokens}: ${JSON.stringify(settings.env)}`);
      assert.deepEqual([settings.autoCompactEnabled, settings.env.DISABLE_AUTO_COMPACT, settings.env.DISABLE_COMPACT], [true, "0", "0"]);
      assert.equal(settings.hooks, undefined);
      assert.deepEqual(sessionEvents, []);
    });
  }
  await heldForCompaction({}, async ({ f, held }) => {
    await held.send("one");
    const { env, autoCompactEnabled } = await dispatchedSettings(f.mode);
    assert.deepEqual([autoCompactEnabled, env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, env.DISABLE_AUTO_COMPACT], [undefined, undefined, undefined],
      "a session that sets nothing leaves the operator's own compaction as it is");
  });
});

test("a held Claude session's compaction prompt reaches its summaries whole, and one that does not is reported", async () => {
  const prompt = "Keep the plan's 'open' questions, $HOME and `ls`.\n- and every \"file\" changed";
  /** Has the worker's Claude Code compact when asked, running its hooks or, as where its settings turn them off, not. */
  const compacting = (f: Awaited<ReturnType<typeof fixture>>, hooksRun: boolean): string[] => {
    const given: string[] = [];
    f.plane.rowsFor = async (message) => {
      if (message !== "/compact") return undefined;
      if (hooksRun) given.push(await hookOutput(await dispatchedSettings(f.mode)));
      return [...boundary("manual", 30_000), printed("stdout", "Compacted")];
    };
    return given;
  };
  await heldForCompaction({ compaction: { prompt } }, async ({ f, held, records }) => {
    await held.send("one");
    const given = compacting(f, true);
    assert.equal(await held.compact(), true);
    assert.deepEqual(given, [prompt]);
    await held.send("two");
    assert.deepEqual(unhonoured(records), [[], [], []]);
  });
  await heldForCompaction({ compaction: { prompt } }, async ({ f, held, records }) => {
    await held.send("one");
    compacting(f, false);
    assert.equal(await held.compact(), true, "the compaction was made, to Claude Code's own instructions");
    assert.equal(await held.compact(), true);
    await held.send("two");
    // The first compaction shows it, and every record from there on says so.
    assert.deepEqual(unhonoured(records).map((noted) => noted.map(([option]) => option)), [[], ...[1, 2, 3].map(() => ["compaction.prompt"])]);
    assert.match(unhonoured(records)[1]![0]![1], /without running the hook/);
  });
  for (const [session, reason] of [
    [{ lean: true, compaction: { prompt, atTokens: 50_000 } }, /a lean worker's Claude Code runs no hooks/],
    [{ compaction: { prompt: "x".repeat(10_001), atTokens: 50_000 } }, /reads 10000 characters, and this prompt has 10001/]
  ] as const) {
    await heldForCompaction(session, async ({ f, held, records }) => {
      assert.equal(await held.send("one"), "done");
      const settings = await dispatchedSettings(f.mode);
      assert.equal(settings.hooks, undefined);
      assert.ok(Math.abs(compactsAt(settings.env, 200_000) - 50_000) <= 1, "the threshold is applied without it");
      assert.deepEqual(unhonoured(records).map((noted) => noted.map(([option]) => option)), [["compaction.prompt"]]);
      assert.match(unhonoured(records)[0]![0]![1], reason);
    });
  }
});
