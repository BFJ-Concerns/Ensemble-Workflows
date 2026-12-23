import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { removeTestDirectory } from "../failure-evidence.js";
import { CLAUDE_TASK_END_LINE } from "../../src/claude-engine.js";
import { finalAssistantText, parseTranscriptText, turnComplete, type TranscriptEntry } from "../../src/claude-transcript.js";
import { selectLastValidJsonFromText } from "../../src/schema.js";
import type { JsonSchema } from "../../src/types.js";
import { inSessionCorrection, WORKER_STANDING_INSTRUCTIONS } from "../../src/worker-instructions.js";
import { findOnlyFile } from "../integration/estate-process.js";
import { suiteClaudeDaemon } from "./suite-claude-daemon.js";
import { runNodeWithMachineConfiguration } from "./worker-credentials.js";

const bundle = path.resolve("plugin/skills/ensemble-workflow/scripts/ensemble.mjs");
const skip = process.env.ENSEMBLE_LIVE !== "1" ? "ENSEMBLE_LIVE must be 1" : false;
const worker = { engine: "claude", model: "claude-haiku-5-5", effort: "low", timeoutMs: 120_000, maxAttempts: 1 };

/*
 * These tests judge what the product did: what each session was sent, what
 * Claude Code made of it, and that each attempt settled on what its reply
 * calls for. They read that from the run record and the session's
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
  attempts: Array<{
    status: string;
    failure: { kind: string; message: string } | null;
    classification: unknown;
    raw_output: unknown;
    validated_output: unknown;
  }>;
  transcripts: Array<{ path: string }>;
}

/** One `agent()` or `send()` call as the archive holds it. */
interface Call {
  record: AgentRecord;
  /** The call's last transcript, which in a held session holds every earlier attempt too; empty when it left none, as a command that opened a panel does. */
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
  const result = await runNodeWithMachineConfiguration([bundle, "--timeout", "300000", workflow], {
    NODE_TEST_CONTEXT: undefined, ENSEMBLE_RUN_RECORD: "1", ENSEMBLE_RUN_RECORD_DIR: store, ENSEMBLE_STATUS: "0"
  }, 330_000);
  assert.equal(result.code, 0, result.stderr);
  const archive = path.dirname(await findOnlyFile(store, "manifest.json"));
  const files = (await readdir(archive, { recursive: true })).filter(file => path.basename(file) === "agent.json").sort();
  const calls: Call[] = [];
  for (const file of files) {
    const record = JSON.parse(await readFile(path.join(archive, file), "utf8")) as AgentRecord;
    const reference = record.transcripts.at(-1);
    calls.push({ record, transcript: reference === undefined ? [] : parseTranscriptText(await readFile(path.join(archive, reference.path), "utf8")) });
  }
  return { output: JSON.parse(result.stdout), calls };
}

/** What an attempt settles on when its worker's reply is `reply`: the value it validates, or its output failure. */
function outcomeOf(reply: string, schema: JsonSchema | undefined): { failure: string | null; validated: unknown } {
  if (reply.trim() === "") return { failure: "empty-output", validated: null };
  if (schema === undefined) return { failure: null, validated: reply };
  const selection = selectLastValidJsonFromText(reply, schema);
  return selection.kind === "valid" ? { failure: null, validated: selection.parsed.value } : { failure: selection.kind, validated: null };
}

/** Ensemble's account of a panel or question it closed, which goes ahead of the message that closed it. */
const closedPromptAccount = /^Ensemble closed a prompt you were waiting on [^\n]*\n\n/;

/** Whether a submission is Ensemble's correction of an output failure, whichever attempt it answers. */
function isCorrection(text: string): boolean {
  return ["empty-output", "invalid-json", "schema-validation"].some(kind => {
    const [head = "", tail = ""] = inSessionCorrection({ kind, message: "\0" }).split("\0");
    return text.startsWith(head) && text.endsWith(tail);
  });
}

interface TurnExpectation {
  schema?: JsonSchema;
  /** The call's attempt bound. More than one is for a held session, whose transcript carries every attempt. */
  maxAttempts?: number;
  /** The turn follows others in its session; any other call's message must be the first the session was sent. */
  followUp?: boolean;
}

/**
 * The session received the call's message, and each attempt settled on the
 * reply its worker's turn left: the first on the message, and any after it
 * on the correction Ensemble sent for the failure before. The attempts end
 * at the first usable reply or at the bound, with no correction after.
 * `isMessage` recognises the message among the session's submissions, which
 * can also hold a nudge to a worker that stopped to ask. Returns the
 * message as recorded and the entries after it.
 */
function assertTurn(call: Call | undefined, isMessage: (text: string) => boolean, answer: unknown, { schema, maxAttempts = 1, followUp = false }: TurnExpectation = {}): { text: string; after: TranscriptEntry[] } {
  assert.ok(call, "the run recorded the call");
  const attempts = call.record.attempts;
  const recorded = JSON.stringify(attempts.map(attempt => attempt.failure));
  const submissions = call.transcript.map(entry =>
    entry.type === "user" && !entry.isMeta && typeof entry.message?.content === "string" ? entry.message.content : null);
  const index = followUp
    ? submissions.findLastIndex(text => text !== null && isMessage(text))
    : submissions.findIndex(text => text !== null);
  const text = submissions[index] ?? "";
  assert.ok(index >= 0 && isMessage(text), `the session was not sent the message as expected: ${JSON.stringify({ recorded, submissions: submissions.filter(sent => sent !== null) }).slice(0, 2_000)}`);
  const replies: Array<{ reply: string; outcome: ReturnType<typeof outcomeOf> }> = [];
  let start = index;
  while (true) {
    const next = submissions.findIndex((sent, at) => at > start && sent !== null && isCorrection(sent.replace(closedPromptAccount, "")));
    const turn = call.transcript.slice(start + 1, next < 0 ? undefined : next);
    assert.ok(turnComplete(turn), `the worker's turn did not end: ${recorded}`);
    const reply = finalAssistantText(turn) ?? "";
    const outcome = outcomeOf(reply, schema);
    replies.push({ reply, outcome });
    if (outcome.failure === null || replies.length === maxAttempts) {
      assert.ok(next < 0, `the worker was asked again after its call had settled: ${recorded}`);
      break;
    }
    const failure = attempts[replies.length - 1]?.failure;
    assert.ok(next >= 0 && failure, `the worker was not asked again after ${outcome.failure}: ${recorded}`);
    assert.equal(submissions[next]?.replace(closedPromptAccount, ""), inSessionCorrection(failure), "the correction names the failure recorded before it");
    start = next;
  }
  assert.deepEqual(attempts.map(attempt => ({
    status: attempt.status, failure: attempt.failure?.kind ?? null, classification: attempt.classification,
    raw_output: attempt.raw_output, validated_output: attempt.validated_output
  })), replies.map(({ reply, outcome }) => ({
    status: outcome.failure === null ? "complete" : "failed", failure: outcome.failure,
    classification: outcome.failure === null ? null : { class: "output", rule: "output" },
    raw_output: reply, validated_output: outcome.validated
  })), "each attempt is recorded as its worker's reply calls for");
  const settled = replies.at(-1)!.outcome;
  assert.equal(call.record.status, settled.failure === null ? "complete" : "failed");
  assert.deepEqual(answer, typeof settled.validated === "string" ? settled.validated.trim() : settled.validated, "the call returns what its own worker replied");
  return { text, after: call.transcript.slice(index + 1) };
}

/**
 * The message reached the session as plain text, exactly. `afterPanel` is
 * for a follow-up sent while a panel stood open.
 */
function assertPlainTurn(call: Call | undefined, message: string, answer: unknown, { afterPanel = false, maxAttempts = 1 } = {}): void {
  assertTurn(call, text => text === message || (afterPanel && text.replace(closedPromptAccount, "") === message), answer, { maxAttempts, followUp: afterPanel });
}

const skillCommand = /^<command-message>[^]*?<\/command-message>\n<command-name>\/harbour-signal<\/command-name>\n<command-args>([^]*)<\/command-args>$/;

/**
 * Claude Code ran the skill natively for the call's message: the message is
 * recorded as the command, and the skill's body follows it with the same
 * arguments in place. Returns those arguments.
 */
function assertSkillRan(call: Call | undefined, answer: unknown, options: TurnExpectation = {}): string {
  const { text, after } = assertTurn(call, candidate => skillCommand.test(candidate), answer, options);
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
    // The task's own newline, then the two that set the closing line apart.
    assert.equal(args[1], `${names[1]}\n\n\n${CLAUDE_TASK_END_LINE}`);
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
    const args = assertSkillRan(calls[0], output, { schema });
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
    const args = assertSkillRan(calls[0], output, { schema });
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
    // Above one, so that a bad command's single attempt shows it is not
    // retried; a turn the worker answers with nothing may use the rest.
    const maxAttempts = 3;
    const { output, calls } = await runWorkflow(dir, `
      const held = session(${JSON.stringify({ ...worker, cwd: dir, maxAttempts })});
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
    assertPlainTurn(calls[0], first, result.first, { maxAttempts });
    assert.equal(result.unknown, null);
    assert.equal(result.panel, null);
    assertPlainTurn(calls[3], third, result.third, { afterPanel: true, maxAttempts });
    assertCommandNotSkill(calls[1]?.record, "the follow-up turn", "/frobnicate-xyz");
    assertCommandNotSkill(calls[2]?.record, "the follow-up turn", "/help");
    console.log(JSON.stringify({ case: "unknown-command-session", answer: output }));
  } catch (error) {
    testFailed = true;
    throw error;
  } finally { await removeTestDirectory(dir, testFailed); }
});
