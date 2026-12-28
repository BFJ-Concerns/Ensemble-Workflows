import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { removeTestDirectory } from "../failure-evidence.js";
import { resolveAmbientSettings } from "../../src/ambient-settings.js";
import type { RuntimeAgentRecord } from "../../src/run-record.js";
import { createRuntime } from "../../src/index.js";
import { liveAgyModel } from "./live-models.js";
import { explainMissingCredentials } from "./worker-credentials.js";

const isLive = process.env.ENSEMBLE_LIVE === "1";
const skip = !isLive ? "ENSEMBLE_LIVE must be 1" : liveAgyModel === undefined ? "ENSEMBLE_LIVE_AGY_MODEL is unset" : false;

/** The variables this machine declares for its workers, as the operator's own runs give them to agy. */
const machineWorkerEnvironment = () => resolveAmbientSettings({ env: process.env, cwd: process.cwd() }).workerEnvironment;

// Every turn here spends the operator's own agy subscription, so the leg is
// two turns of one held worker at `low`. Assertions read the records, never
// the wording of a reply beyond the word carried across turns.
test("a held agy worker answers on the named model and level, remembers its first turn, and accounts its usage", { skip, timeout: 300_000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-agy-live-"));
  let passed = false;
  t.after(() => removeTestDirectory(dir, !passed));
  const runtime = await createRuntime({ cwd: dir, defaultMaxAttempts: 2, workerEnvironment: machineWorkerEnvironment() });
  t.after(() => runtime.close());
  const explain = explainMissingCredentials(runtime);
  const session = runtime.createWorkerSession({ engine: "agy", model: liveAgyModel!, effort: "low" });
  t.after(() => session.close());

  try {
    const first = await session.send("Remember the word 'cobalt'. Reply with the single word: ready. Use no tools.");
    assert.equal(typeof first, "string");
    const opening = runtime.lastAgentRecord();
    assert.equal(opening?.resolvedModel, liveAgyModel);
    assert.equal(opening?.resolvedEffort, "low");

    const schema = {
      type: "object", required: ["word"], additionalProperties: false,
      properties: { word: { type: "string" } }
    };
    assert.deepEqual(await session.send("Which word did I ask you to remember? Use no tools.", { schema }), { word: "cobalt" });
    assert.ok(runtime.budget.spent("agy") > 0, "agy's usage reaches the budget");
    // agy's own counts beside the breakdown they were mapped to, for reconciling the usage rule.
    for (const { event } of runtime.budget.events) t.diagnostic(JSON.stringify({ agy: event.raw.usage, last: event.last }));
    passed = true;
  } catch (error) {
    throw explain(error);
  }
});

// The strip is there because agy checks no skills for a compaction, and the
// worker's guard must not take that for a turn that escaped it.
test("a held agy worker, stripped of skills, is compacted bare and with a focus, and still knows what it was told", { skip, timeout: 300_000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-agy-live-"));
  let passed = false;
  t.after(() => removeTestDirectory(dir, !passed));
  const runtime = await createRuntime({ cwd: dir, defaultMaxAttempts: 1, workerEnvironment: machineWorkerEnvironment() });
  t.after(() => runtime.close());
  const explain = explainMissingCredentials(runtime);
  const session = runtime.createWorkerSession({ engine: "agy", model: liveAgyModel!, effort: "low", strip: ["skills"] });
  t.after(() => session.close());
  const failure = () => JSON.stringify(runtime.lastAgentRecord()?.attempts.at(-1)?.failure);

  try {
    assert.equal(typeof await session.send("Remember the word 'cobalt'. Reply with the single word: ready. Use no tools."), "string", failure());
    const opening = session.contextTokens;
    assert.ok(opening !== null && opening > 0 && session.contextWindow! > opening, "agy tells how full the context is, and its window");
    assert.equal(await session.compact(), true, failure());
    assert.equal(session.contextTokens, null, "agy does not say what a bare compaction left");
    assert.match(String(await session.send("Which word did I ask you to remember? Reply with it alone. Use no tools.")), /cobalt/i, failure());
    assert.equal(await session.compact("the word to remember"), true, failure());
    t.diagnostic(JSON.stringify({ opening, afterFocus: session.contextTokens, window: session.contextWindow }));
    assert.ok(session.contextTokens! > 0, "with a focus it does");
    assert.match(String(await session.send("Which word did I ask you to remember? Reply with it alone. Use no tools.")), /cobalt/i, failure());
    passed = true;
  } catch (error) {
    throw explain(error);
  }
});

// On a machine whose sign-in is in the desktop's keyring this fails unless agy
// is started again as from a local session; on one that keeps it in agy's file
// it shows that a run over SSH still finds it there.
test("an agy worker started over SSH finds the machine's sign-in", { skip, timeout: 120_000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-agy-live-"));
  let passed = false;
  t.after(() => removeTestDirectory(dir, !passed));
  const overSsh = { SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22", SSH_CLIENT: "192.0.2.1 50000 22" };
  const runtime = await createRuntime({
    cwd: dir, defaultMaxAttempts: 1, workerEnvironment: { ...machineWorkerEnvironment(), agy: { ...machineWorkerEnvironment()?.agy, ...overSsh } }
  });
  t.after(() => runtime.close());
  const explain = explainMissingCredentials(runtime);
  try {
    assert.equal(typeof await runtime.agent("Reply with the single word: ready. Use no tools.", { engine: "agy", model: liveAgyModel!, effort: "low" }), "string");
    passed = true;
  } catch (error) {
    throw explain(error);
  }
});

/**
 * The skills an unhonoured strip names, where every one is in a place agy's
 * exclusions do not reach; null for any other reason. Running without the
 * strip then is what Ensemble promises, so it shows no fault, and nothing of
 * the strip either.
 */
function skillsNoStripCanHide(record: RuntimeAgentRecord | null): string | null {
  const reason = record?.unhonouredOptions?.find(({ option }) => option === "strip")?.reason;
  const listed = /^agy still lists (.+): its exclusions/.exec(reason ?? "")?.[1];
  const outOfReach = /\/\.gemini\/(?:antigravity-cli\/skills|skills|(?:.+\/)?plugins\/.+)\//;
  return listed?.split(", ").every((directory) => outOfReach.test(directory)) === true ? listed : null;
}

// One turn each, whose reply is not read: the preparation confirms the surface
// on what agy sends a model, and the record claims no strip agy no longer honours.
for (const strip of [["agents"], ["skills", "agents"]] as const) {
  test(`agy delivers a strip of ${strip.join(" and ")} to a worker that answers`, { skip, timeout: 120_000 }, async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "ensemble-agy-live-"));
    let passed = false;
    t.after(() => removeTestDirectory(dir, !passed));
    const runtime = await createRuntime({ cwd: dir, defaultMaxAttempts: 2, workerEnvironment: machineWorkerEnvironment() });
    t.after(() => runtime.close());
    const explain = explainMissingCredentials(runtime);
    try {
      const answer = await runtime.agent("Reply with the single word: ready.", {
        engine: "agy", model: liveAgyModel!, effort: "low", strip: [...strip]
      });
      assert.equal(typeof answer, "string");
      const record = runtime.lastAgentRecord();
      const unhideable = skillsNoStripCanHide(record);
      if (unhideable !== null) {
        t.skip(`this machine's agy has skills no strip can hide, so the worker ran without the strip as documented: ${unhideable}`);
      } else {
        for (const capability of strip) {
          assert.equal(record?.strip?.enforcement[capability]?.route, "config", `${capability}: ${JSON.stringify(record?.unhonouredOptions)}`);
        }
      }
      passed = true;
    } catch (error) {
      throw explain(error);
    }
  });
}
