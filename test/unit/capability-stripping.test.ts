import assert from "node:assert/strict";
import test from "node:test";

import {
  assertValidStripOption,
  effectiveStrip,
  judgeStrip,
  STRIPPABLE_CAPABILITIES
} from "../../src/capability-stripping.js";
import { InvalidAgentOptionValueError } from "../../src/errors.js";

import type { EngineCapabilityTable } from "../../src/capability-stripping.js";

test("the strip option accepts known capabilities and rejects everything else", () => {
  assertValidStripOption([]);
  assertValidStripOption([...STRIPPABLE_CAPABILITIES]);
  assertValidStripOption(["skills", "skills"]);
  assert.throws(() => assertValidStripOption("skills"), InvalidAgentOptionValueError);
  assert.throws(() => assertValidStripOption(["shells"]), InvalidAgentOptionValueError);
  assert.throws(() => assertValidStripOption([42]), InvalidAgentOptionValueError);
});

test("the effective strip is the deduplicated union of run-wide and per-call lists", () => {
  assert.deepEqual(effectiveStrip(undefined, undefined), []);
  assert.deepEqual(effectiveStrip(["agents"], undefined), ["agents"]);
  assert.deepEqual(effectiveStrip(undefined, ["skills"]), ["skills"]);
  assert.deepEqual(effectiveStrip(["agents"], ["skills", "agents"]), ["agents", "skills"]);
});

test("judging a strip separates the capabilities an engine has a route for from those it has none for", () => {
  const table: EngineCapabilityTable = {
    skills: { route: "config", detail: "settings deny rules" },
    agents: { route: "unsupported", detail: "no measured route" }
  };
  assert.deepEqual(judgeStrip(table, ["skills", "agents"]), {
    enforcement: { skills: { route: "config", detail: "settings deny rules" } },
    unsupported: [{ capability: "agents", detail: "no measured route" }]
  });
  // An adapter that declares no table never claims a strip is in force.
  const undeclared = judgeStrip(undefined, ["skills"]);
  assert.deepEqual(undeclared.enforcement, {});
  assert.deepEqual(undeclared.unsupported.map(({ capability }) => capability), ["skills"]);
});
