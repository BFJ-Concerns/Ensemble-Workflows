import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { removeTestDirectory } from "../failure-evidence.js";
import { finalAssistantText, parseTranscriptText, type TranscriptEntry } from "../../src/claude-transcript.js";
import { selectLastValidJsonFromText } from "../../src/schema.js";
import type { JsonSchema } from "../../src/types.js";
import { WORKER_STANDING_INSTRUCTIONS } from "../../src/worker-instructions.js";
import { findOnlyFile, runNode } from "../integration/estate-process.js";
import { suiteClaudeDaemon } from "./suite-claude-daemon.js";

const bundle = path.resolve("plugin/skills/ensemble-workflow/scripts/ensemble.mjs");
const skip = process.env.ENSEMBLE_LIVE !== "1" ? "ENSEMBLE_LIVE must be 1" : false;
const worker = { engine: "claude", model: "claude-haiku-5-5", effort: "low", timeoutMs: 120_000, maxAttempts: 1 };

/*
 * These tests judge what the product did: what each session was sent, what
 * Claude Code made of it, and that the call settled in one attempt on what
 * that reply calls for. They read that from the run record and the session's
 * transcript. What a small model wrote in its reply is printed for a reader
 * and never asserted: a worker given everything correctly can still drop
 * part of an answer, or leave out the JSON it was asked for.
 */

const skillRule = "The harbour signal for a ship is `SIGNAL-`, then the ship name given as the arguments in upper case, then `-KESTREL`.";

/** A project whose only skill is one the test wrote, which places the caller's arguments in its body. */
async function projectWithSkill(dir: string): Promise<string> {
  const project = path.join(dir, "project");
  const skill = path.join(project, ".claude", "skills", "harbour-signal");
  await mkdir(skill, { recursive: true });
  await writeFile(path.join(skill, "SKILL.md"), [
    "---",
    "name: harbour-signal",
    "description: Give the harbour signal for a ship name.",
    "---",
    "",
    skillRule,
    "For the ship `oak` it is `SIGNAL-OAK-KESTREL`. With no ship name given, it is `SIGNAL-HARBOUR-KESTREL`.",
    "Answer with the signal and nothing else.",
    "",
    "Arguments: $ARGUMENTS",
    ""
  ].join("\n"));
  return project;
}

interface AgentRecord {
  status: string;
  attempts: Array<{ failure: { kind: string; message: string } | null; classification: unknown }>;
  transcripts: Array<{ path: string }>;
}

/** One `agent()` or `send()` call as the archive holds it. */
interface Call {
  record: AgentRecord;
  /** The call's first transcript; empty when it left none, as a command that opened a panel does. */
  transcript: TranscriptEntry[];
}

/** Run the workflow and read back its result and each call, in dispatch order. */
async function runWorkflow(dir: string, body: string): Promise<{ output: unknown; calls: Call[] }> {
  // The workers run under the suite's shared daemon; never let a launch
  // here start one on demand.
  const daemon = await suiteClaudeDaemon();
  assert.notEqual(daemon.origin, "unavailable", "the suite did not establish its Claude daemon");
  const workflow = path.join(dir, "workflow.mjs");
  await writeFile(workflow, `export const meta = { name: "claude-opening-skill" };\n${body}`);
  const store = path.join(dir, "records");
  const result = await runNode([bundle, "--timeout", "300000", workflow], {
    NODE_TEST_CONTEXT: undefined, ENSEMBLE_RUN_RECORD: "1", ENSEMBLE_RUN_RECORD_DIR: store, ENSEMBLE_STATUS: "0"
  }, 330_000);
  assert.equal(result.code, 0, result.stderr);
  const archive = path.dirname(await findOnlyFile(store, "manifest.json"));
  const files = (await readdir(archive, { recursive: true })).filter(file => path.basename(file) === "agent.json").sort();
  const calls: Call[] = [];
  for (const file of files) {
    const record = JSON.parse(await readFile(path.join(archive, file), "utf8")) as AgentRecord;
    const reference = record.transcripts[0];
    calls.push({ record, transcript: reference === undefined ? [] : parseTranscriptText(await readFile(path.join(archive, reference.path), "utf8")) });
  }
  return { output: JSON.parse(result.stdout), calls };
}

/** What a call settles on, in its one attempt, when its worker's reply is `reply`. */
function outcomeOf(reply: string, schema: JsonSchema | undefined): { failure: string | null; answer: unknown } {
  if (reply.trim() === "") return { failure: "empty-output", answer: null };
  if (schema === undefined) return { failure: null, answer: reply.trim() };
  const selection = selectLastValidJsonFromText(reply, schema);
  return selection.kind === "valid" ? { failure: null, answer: selection.parsed.value } : { failure: selection.kind, answer: null };
}

/**
 * The session received the call's message, its worker's turn ran to its
 * end, and the call settled in one attempt on the reply that turn left.
 * `isMessage` recognises the message among the session's submissions, which
 * can also hold earlier turns and a nudge to a worker that stopped to ask.
 * Returns the message as recorded and the entries after it.
 */
function assertTurn(call: Call | undefined, isMessage: (text: string) => boolean, answer: unknown, schema?: JsonSchema): { text: string; after: TranscriptEntry[] } {
  assert.ok(call, "the run recorded the call");
  const failures = call.record.attempts.map(attempt => attempt.failure);
  const submissions = call.transcript.map(entry =>
    entry.type === "user" && !entry.isMeta && typeof entry.message?.content === "string" ? entry.message.content : null);
  const index = submissions.findLastIndex(text => text !== null && isMessage(text));
  assert.ok(index >= 0, `the session did not record the message as expected: ${JSON.stringify({ failures, submissions: submissions.filter(text => text !== null) }).slice(0, 2_000)}`);
  const after = call.transcript.slice(index + 1);
  assert.ok(after.some(entry => entry.type === "assistant" && entry.message?.stop_reason === "end_turn"), `the worker's turn did not end: ${JSON.stringify(failures)}`);
  const outcome = outcomeOf(finalAssistantText(after) ?? "", schema);
  assert.deepEqual(failures.map(failure => failure?.kind ?? null), [outcome.failure], `one attempt settles on the worker's reply: ${JSON.stringify(failures)}`);
  assert.equal(call.record.status, outcome.failure === null ? "complete" : "failed");
  assert.deepEqual(answer, outcome.answer, "the call returns what its own worker replied");
  return { text: submissions[index] ?? "", after };
}

/**
 * The message reached the session as plain text, exactly. `afterPanel` is
 * for a turn sent while a panel stood open: Ensemble closes the panel and
 * says so ahead of the message.
 */
function assertPlainTurn(call: Call | undefined, message: string, answer: unknown, afterPanel = false): void {
  assertTurn(call, text => text === message ||
    (afterPanel && text.replace(/^Ensemble closed a prompt you were waiting on [^\n]*\n\n/, "") === message), answer);
}

const skillCommand = /^<command-message>[^]*?<\/command-message>\n<command-name>\/harbour-signal<\/command-name>\n<command-args>([^]*)<\/command-args>$/;

/**
 * Claude Code ran the skill natively for the call's message: the message is
 * recorded as the command, and the skill's body follows it with the same
 * arguments in place. Returns those arguments.
 */
function assertSkillRan(call: Call | undefined, answer: unknown, schema?: JsonSchema): string {
  const { text, after } = assertTurn(call, candidate => skillCommand.test(candidate), answer, schema);
  const args = skillCommand.exec(text)?.[1] ?? "";
  const body = after.flatMap(entry =>
    entry.type === "user" && entry.isMeta && Array.isArray(entry.message?.content) ? entry.message.content as Array<{ text?: unknown }> : [])
    .map(block => block.text).find((block): block is string => typeof block === "string" && block.includes(skillRule));
  assert.ok(body, "the skill's body did not reach the worker");
  assert.ok(body.includes(`\nArguments: ${args}`), `the skill's body does not hold its arguments: ${body}`);
  return args;
}

function ship(): string {
  return `brig${randomBytes(3).toString("hex")}`;
}

test("a one-shot Claude worker runs a project skill named at the head of its task, a trailing newline included", { skip, timeout: 360_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-opening-skill-"));
  let testFailed = false;
  try {
    const project = await projectWithSkill(dir);
    const names = [ship(), ship()];
    // The second task ends in a newline, as a template literal's often does.
    const tasks = [`/harbour-signal ${names[0]}`, `/harbour-signal ${names[1]}\n`];
    const { output, calls } = await runWorkflow(dir, `
      const options = ${JSON.stringify({ ...worker, cwd: project })};
      const answers = [];
      for (const task of ${JSON.stringify(tasks)}) answers.push(await agent(task, options));
      return answers;
    `);
    assert.equal(calls.length, 2);
    const args = calls.map((call, index) => assertSkillRan(call, (output as unknown[])[index]));
    assert.equal(args[0], names[0]);
    assert.ok(args[1]?.startsWith(`${names[1]}\n`), "the task's trailing newline arrives with its argument");
    for (const each of args) assert.equal(each.includes("automated worker dispatched"), false);
    console.log(JSON.stringify({ case: "one-shot", asked: names.map(name => `SIGNAL-${name.toUpperCase()}-KESTREL`), answer: output }));
  } catch (error) {
    testFailed = true;
    throw error;
  } finally { await removeTestDirectory(dir, testFailed); }
});

test("a held Claude session's first turn runs a skill named at its head, its schema contract after the task", { skip, timeout: 360_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-opening-skill-session-"));
  let testFailed = false;
  try {
    const project = await projectWithSkill(dir);
    const name = ship();
    const schema = { type: "object", additionalProperties: false, required: ["signal"], properties: { signal: { type: "string" } } };
    const { output, calls } = await runWorkflow(dir, `
      const held = session(${JSON.stringify({ ...worker, cwd: project })});
      try {
        return await held.send(${JSON.stringify(`/harbour-signal ${name}`)}, { schema: ${JSON.stringify(schema)} });
      } finally { await held.close(); }
    `);
    const args = assertSkillRan(calls[0], output, schema);
    assert.ok(args.startsWith(`${name}\n\nWhen finished`), `the schema contract follows the task: ${args}`);
    assert.ok(args.includes(JSON.stringify(schema)), "the contract carries the schema");
    console.log(JSON.stringify({ case: "session-first-turn", asked: `SIGNAL-${name.toUpperCase()}-KESTREL`, answer: output }));
  } catch (error) {
    testFailed = true;
    throw error;
  } finally { await removeTestDirectory(dir, testFailed); }
});

test("a one-shot Claude worker runs a skill named with no arguments, its schema contract on the next lines", { skip, timeout: 360_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-opening-skill-bare-"));
  let testFailed = false;
  try {
    const project = await projectWithSkill(dir);
    const schema = { type: "object", additionalProperties: false, required: ["signal"], properties: { signal: { type: "string" } } };
    // Claude records no separator between a bare command and the contract
    // after it; the engine requires its exact receipt before it reads a reply.
    const { output, calls } = await runWorkflow(dir, `
      return await agent("/harbour-signal", ${JSON.stringify({ ...worker, cwd: project, schema })});
    `);
    const args = assertSkillRan(calls[0], output, schema);
    assert.ok(args.startsWith("When finished"), `the schema contract follows the command: ${args}`);
    assert.ok(args.includes(JSON.stringify(schema)), "the contract carries the schema");
    console.log(JSON.stringify({ case: "bare-command-schema", asked: "SIGNAL-HARBOUR-KESTREL", answer: output }));
  } catch (error) {
    testFailed = true;
    throw error;
  } finally { await removeTestDirectory(dir, testFailed); }
});

test("a lean Claude worker holds the standing instructions in its system prompt, not its first message", { skip, timeout: 360_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-opening-standing-"));
  let testFailed = false;
  try {
    const task = "Reply with exactly the word OK and nothing else.";
    const { output, calls } = await runWorkflow(dir, `
      return await agent(${JSON.stringify(task)}, ${JSON.stringify({ ...worker, cwd: dir, lean: true })});
    `);
    assertPlainTurn(calls[0], task, output);
    // Claude Code records the system prompt of the request it made.
    const request = calls[0]?.transcript.find(entry => entry.type === "api-request-shape") as
      { shape?: { system?: Array<{ text?: string }> } } | undefined;
    const system = request?.shape?.system?.map(block => block.text ?? "").join("\n");
    assert.ok(system, "the transcript records no system prompt for the worker's request");
    assert.ok(system.trimEnd().endsWith(WORKER_STANDING_INSTRUCTIONS), `the system prompt ends otherwise: ${system.slice(-400)}`);
    console.log(JSON.stringify({ case: "lean-standing", answer: output }));
  } catch (error) {
    testFailed = true;
    throw error;
  } finally { await removeTestDirectory(dir, testFailed); }
});

/** A record's single attempt failed at once on the command, named, and was not retried. */
function assertCommandNotSkill(record: AgentRecord | undefined, what: string, command: string): void {
  assert.ok(record);
  assert.equal(record.status, "failed");
  assert.equal(record.attempts.length, 1, "the call is not retried");
  const failure = record.attempts[0]?.failure;
  assert.equal(failure?.kind, "claude-command-not-skill", failure?.message);
  assert.deepEqual(record.attempts[0]?.classification, { class: "unclassified", rule: "claude.command-not-skill" });
  assert.ok(failure?.message.startsWith(`${what} opens with ${command}, which Claude Code took as a command, and no skill named ${command} ran: `), failure?.message);
}

test("a Claude task opening with an unknown /word fails at once naming it, unretried, while one opening with a path is answered", { skip, timeout: 360_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-opening-unknown-"));
  let testFailed = false;
  try {
    const project = await projectWithSkill(dir);
    const name = ship();
    const pathTask = "/etc/hostname is a file on this machine. Reply with exactly the word OK and nothing else.";
    // maxAttempts above one where a command fails: its record must still
    // hold one attempt. The lean worker loads no installed skills, the
    // project's included.
    const { output, calls } = await runWorkflow(dir, `
      const options = ${JSON.stringify({ ...worker, cwd: project, maxAttempts: 3 })};
      const started = Date.now();
      const unknown = await agent("/frobnicate-xyz is not a command. Reply with exactly the word OK.", options);
      const unknownMs = Date.now() - started;
      const lean = await agent(${JSON.stringify(`/harbour-signal ${name}`)}, { ...options, lean: true });
      const path = await agent(${JSON.stringify(pathTask)}, { ...options, maxAttempts: 1 });
      const panelStarted = Date.now();
      const panel = await agent("/help please. Reply with exactly the word OK.", options);
      const panelMs = Date.now() - panelStarted;
      const clearStarted = Date.now();
      const clear = await agent("/clear", options);
      const clearMs = Date.now() - clearStarted;
      return { unknown, unknownMs, lean, path, panel, panelMs, clear, clearMs };
    `);
    const result = output as { unknown: unknown; unknownMs: number; lean: unknown; path: unknown; panel: unknown; panelMs: number; clear: unknown; clearMs: number };
    assert.equal(result.unknown, null);
    assert.equal(result.lean, null);
    assert.equal(result.panel, null);
    assert.ok(result.panelMs < 30_000, `the panel command took ${result.panelMs}ms, as long as a missing receipt`);
    assert.equal(result.clear, null);
    assert.ok(result.clearMs < 30_000, `the session-replacing command took ${result.clearMs}ms, as long as a missing receipt`);
    assert.ok(result.unknownMs < 30_000, `the unknown command took ${result.unknownMs}ms, as long as a missing receipt`);
    assert.equal(calls.length, 5);
    const records = calls.map(call => call.record);
    assertCommandNotSkill(records[0], "the opening prompt", "/frobnicate-xyz");
    assert.match(records[0]!.attempts[0]!.failure!.message, /knows no skill or command named \/frobnicate-xyz where the worker runs/);
    assertCommandNotSkill(records[1], "the opening prompt", "/harbour-signal");
    assertPlainTurn(calls[2], pathTask, result.path);
    assertCommandNotSkill(records[3], "the opening prompt", "/help");
    assert.match(records[3]!.attempts[0]!.failure!.message, /opened an interactive panel/);
    assertCommandNotSkill(records[4], "the opening prompt", "/clear");
    console.log(JSON.stringify({ case: "unknown-command", unknownMs: result.unknownMs, path: result.path, panelMs: result.panelMs, clearMs: result.clearMs }));
  } catch (error) {
    testFailed = true;
    throw error;
  } finally { await removeTestDirectory(dir, testFailed); }
});

test("a held Claude session's follow-up opening with an unknown /word fails that turn alone, and the session answers the next", { skip, timeout: 360_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-opening-unknown-session-"));
  let testFailed = false;
  try {
    const first = "Reply with exactly the word FIRST and nothing else.";
    const third = "Reply with exactly the word THIRD and nothing else.";
    const { output, calls } = await runWorkflow(dir, `
      const held = session(${JSON.stringify({ ...worker, cwd: dir, maxAttempts: 3 })});
      try {
        const first = await held.send(${JSON.stringify(first)});
        const unknown = await held.send("/frobnicate-xyz now. Reply with exactly the word OK.");
        const panel = await held.send("/help now. Reply with exactly the word OK.");
        const third = await held.send(${JSON.stringify(third)});
        return { first, unknown, panel, third };
      } finally { await held.close(); }
    `);
    const result = output as { first: unknown; unknown: unknown; panel: unknown; third: unknown };
    assert.equal(calls.length, 4);
    assertPlainTurn(calls[0], first, result.first);
    assert.equal(result.unknown, null);
    assert.equal(result.panel, null);
    assertPlainTurn(calls[3], third, result.third, true);
    assertCommandNotSkill(calls[1]?.record, "the follow-up turn", "/frobnicate-xyz");
    assertCommandNotSkill(calls[2]?.record, "the follow-up turn", "/help");
    console.log(JSON.stringify({ case: "unknown-command-session", answer: output }));
  } catch (error) {
    testFailed = true;
    throw error;
  } finally { await removeTestDirectory(dir, testFailed); }
});
