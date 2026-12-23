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
  const failure = { kind: "TurnTimeoutError", message: "turn timed out after 50ms" };

  assert.equal(openingPrompt({ task: "Count the files.\n" }), `${WORKER_STANDING_INSTRUCTIONS}\n\nTask:\nCount the files.\n`);
  assert.equal(
    openingPrompt({ task: "Count the files.", schema, previousFailure: failure }),
    [WORKER_STANDING_INSTRUCTIONS, schemaContract(schema, "opening"), previousFailureNotice(failure), "", "Task:", "Count the files."].join("\n")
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

test("an in-session correction has a sentence for each failure every engine shares, and reports any other as observed", () => {
  const shared = ["schema-validation", "invalid-json", "empty-output", "WhitespaceStreamError"];
  const corrections = shared.map((kind) => inSessionCorrection({ kind, message: "the harness's account" }));

  assert.equal(new Set(corrections).size, shared.length);
  assert.match(corrections[0]!, /Validation errors: the harness's account\./);
  assert.match(
    inSessionCorrection({ kind: "agy-request-error", message: "session/prompt failed (-32000)" }),
    /did not complete \(agy-request-error: session\/prompt failed \(-32000\)\)/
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

test("a deadline that was not the call's time limit is reported as observed", () => {
  assert.equal(
    inSessionCorrection({ kind: "TurnTimeoutError", message: "turn/start request 7 timed out after 500ms" }),
    "Your last turn did not complete (TurnTimeoutError: turn/start request 7 timed out after 500ms). " +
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
