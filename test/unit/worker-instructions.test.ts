import assert from "node:assert/strict";
import test from "node:test";

import {
  LONGEST_CARRIED_FAILURE,
  WORKER_STANDING_INSTRUCTIONS,
  inSessionCorrection,
  laterTurnPrompt,
  openingPrompt,
  previousFailureNotice,
  schemaContract
} from "../../src/worker-instructions.js";

const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };

test("an opening prompt leads with the standing instructions and ends with the task under its own label", () => {
  const failure = { kind: "TurnTimeoutError", message: "turn timed out after 50ms", turnLimitMs: 50 };

  assert.equal(openingPrompt({ task: "Count the files.\n" }), `${WORKER_STANDING_INSTRUCTIONS}\n\nTask:\nCount the files.\n`);
  assert.equal(
    openingPrompt({ task: "Count the files.", schema, previousFailure: failure }),
    [WORKER_STANDING_INSTRUCTIONS, schemaContract(schema, "opening"), "A previous attempt failed (TurnTimeoutError): the turn ran past its time limit of 50 milliseconds. Correct it this time.", "", "Task:", "Count the files."].join("\n")
  );
});

test("a later turn carries its own schema contract ahead of the task, and nothing but the task without one", () => {
  assert.equal(laterTurnPrompt({ task: "And the directories?" }), "And the directories?");
  assert.equal(laterTurnPrompt({ task: "And the directories?", schema }), `${schemaContract(schema, "later")}\n\nAnd the directories?`);
});

test("the schema contract says which turn it binds and allows the answer inside prose or fences", () => {
  const opening = schemaContract(schema, "opening");
  const later = schemaContract(schema, "later");

  assert.ok(opening.startsWith("When finished, include in your FINAL message a JSON value that conforms to this JSON Schema."));
  assert.ok(later.startsWith("For this reply, include in your FINAL message a JSON value that conforms to this JSON Schema."));
  for (const contract of [opening, later]) {
    assert.match(contract, /You may surround the value with prose, explanation, or markdown code fences:\n/);
    assert.ok(contract.endsWith(`\n${JSON.stringify(schema)}`));
  }
});

test("an in-session correction has a sentence for each failure every engine shares, and reports any other the worker can mend as observed", () => {
  const shared = ["schema-validation", "invalid-json", "empty-output", "WhitespaceStreamError"];
  const corrections = shared.map((kind) => inSessionCorrection({ kind, message: "the harness's account" }));

  assert.equal(new Set(corrections).size, shared.length);
  assert.match(corrections[0]!, /Validation errors: the harness's account\./);
  assert.match(
    inSessionCorrection({ kind: "agy-stop-reason", message: 'agy ended the turn with stop reason "max_tokens"' }),
    /did not complete \(agy-stop-reason: agy ended the turn with stop reason "max_tokens"\)\. /
  );
});

test("a turn its call's time limit ended is told so in the same words under any kind, with the limit the new turn has", () => {
  const expected =
    "Your last turn ran out of time: its limit of 10 minutes passed before you gave a final answer. " +
    "The work you have already done stands. A command you started may still be running, so check on it before you start it again. " +
    "This message begins a new turn with the same limit of 10 minutes: finish what remains and give your final answer within it.";

  for (const kind of ["TurnTimeoutError", "claude-poll-timeout"]) {
    assert.equal(inSessionCorrection({ kind, message: "turn on thread-1 timed out after 600000ms", turnLimitMs: 600_000 }), expected);
  }
});

test("a deadline that was not the call's time limit is told only as a turn that did not complete", () => {
  assert.equal(
    inSessionCorrection({ kind: "TurnTimeoutError", message: "turn/start request 7 timed out after 500ms" }),
    "Your last turn did not complete. " +
      "Please complete the task and output your final answer now."
  );
});

test("the time limit is given exactly, in every unit it has a share of", () => {
  for (const [turnLimitMs, words] of [
    [50, "50 milliseconds"],
    [1_000, "1 second"],
    [90_000, "1 minute 30 seconds"],
    [3_600_000, "1 hour"],
    [2_147_483_647, "596 hours 31 minutes 23 seconds 647 milliseconds"]
  ] as const) {
    const correction = inSessionCorrection({ kind: "TurnTimeoutError", message: "", turnLimitMs });
    assert.ok(correction.includes(`its limit of ${words} passed`), correction);
    assert.ok(correction.includes(`the same limit of ${words}:`), correction);
  }
});

test("no time-limit correction outgrows the correction an engine judges its prompt bound with", () => {
  const longest = inSessionCorrection({ kind: "claude-poll-timeout", message: "", turnLimitMs: 2_147_483_647 });

  assert.ok(Buffer.byteLength(longest) < Buffer.byteLength(inSessionCorrection(LONGEST_CARRIED_FAILURE)));
});

const REMEDY = "Its workers are given the credential declared in Ensemble's configuration as worker_environment (read from /home/a/keys/claude). Correct it there.";

test("a failure that is not the worker's to mend is never described to it, on a fresh session or the one that made it", () => {
  for (const kind of [
    "authentication-failure", "model-not-found", "claude-worker-diagnostic", "claude-worker-lost", "claude-delivery-error", "claude-valve-error",
    "opencode-run-error", "opencode-configuration-error", "agy-quota-reached", "agy-sign-in-required", "agy-turn-error", "agy-prompt-cut",
    "zcode-run-error", "AppServerSystemError", "TurnTimeoutError", "a-kind-nobody-has-named"
  ]) {
    const failure = { kind, message: REMEDY };
    assert.equal(previousFailureNotice(failure), null, kind);
    assert.equal(openingPrompt({ task: "Count.", previousFailure: failure }), openingPrompt({ task: "Count." }), kind);
    assert.equal(inSessionCorrection(failure), "Your last turn did not complete. Please complete the task and output your final answer now.", kind);
  }
});

test("a failure the worker can mend is told in the harness's words, or its own answer's, and never in a provider's or a tool's", () => {
  assert.equal(
    previousFailureNotice({ kind: "schema-validation", message: "must have required property 'ok'" }),
    "A previous attempt failed (schema-validation): must have required property 'ok'. Correct it this time."
  );
  assert.equal(
    previousFailureNotice({ kind: "opencode-run-error", message: `opencode run failed: tool bash failed: ${REMEDY}`, failedTool: "bash" }),
    "A previous attempt failed (opencode-run-error): the turn ended with no answer after its bash tool failed. Correct it this time."
  );
  // opencode's account of a deadline quotes the provider it was still trying.
  assert.equal(
    previousFailureNotice({ kind: "TurnTimeoutError", message: `opencode turn timed out after 90000ms: ${REMEDY}`, turnLimitMs: 90_000 }),
    "A previous attempt failed (TurnTimeoutError): the turn ran past its time limit of 1 minute 30 seconds. Correct it this time."
  );
  // A deadline spent on a refused credential is recorded as the refusal.
  assert.equal(previousFailureNotice({ kind: "authentication-failure", message: REMEDY, turnLimitMs: 90_000 }), null);
});
