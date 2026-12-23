import assert from "node:assert/strict";
import test from "node:test";

import { credentialRefusal, runNodeWithMachineConfiguration } from "../live/worker-credentials.js";
import { runNode } from "./estate-process.js";

test("the disabled live suite publishes a reason for every TAP skip", async () => {
  const result = await runNode([
    "--test", "--test-reporter=tap", "dist/test/live/**/*.live.test.js"
  ], { NODE_TEST_CONTEXT: undefined }, 60_000);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const skips = result.stdout.split("\n").filter(line => /# SKIP\b/.test(line));
  assert.ok(skips.length > 0, result.stdout);
  for (const line of skips) assert.match(line, /# SKIP \S.+/, line);
  assert.match(result.stdout, /partial opencode text.*# SKIP ENSEMBLE_LIVE must be 1/);
});

test("partial-output live skips explain the destructive opt-in even with models set", async () => {
  const result = await runNode([
    "--test", "--test-reporter=tap", "dist/test/live/failure-evidence.live.test.js"
  ], {
    NODE_TEST_CONTEXT: undefined, ENSEMBLE_LIVE: "1",
    ENSEMBLE_LIVE_CODEX_MODEL: "diagnostic-codex-model",
    ENSEMBLE_LIVE_OPENCODE_MODEL: "diagnostic-opencode-model"
  }, 10_000);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  for (const engine of ["claude", "opencode"]) {
    assert.match(result.stdout, new RegExp(`partial ${engine} text.*# SKIP ENSEMBLE_LIVE_FAILURE_EVIDENCE must be 1`));
  }
});

test("an opted-in opencode partial-output skip names the missing model", async () => {
  const result = await runNode([
    "--test", "--test-reporter=tap", "--test-name-pattern=partial opencode text",
    "dist/test/live/failure-evidence.live.test.js"
  ], {
    NODE_TEST_CONTEXT: undefined, ENSEMBLE_LIVE: "1", ENSEMBLE_LIVE_FAILURE_EVIDENCE: "1"
  }, 10_000);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /partial opencode text.*# SKIP ENSEMBLE_LIVE_OPENCODE_MODEL is unset/);
});

for (const model of [undefined, "   "]) {
  test(`live Codex prerequisites skip consistently with ${model === undefined ? "an unset" : "a blank"} model`, async () => {
    const result = await runNode([
      "--test", "--test-reporter=tap",
      "--test-name-pattern=built launcher scopes: (?!direct claude$|unreachable manager claude$)|live codex status alone|current Codex model",
      "dist/test/live/worker-scopes.live.test.js",
      "dist/test/live/live-status.live.test.js",
      "dist/test/live/script-surface.live.test.js"
    ], {
      NODE_TEST_CONTEXT: undefined, ENSEMBLE_LIVE: "1", ENSEMBLE_LIVE_CODEX_MODEL: model
    }, 15_000);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    const skipped = result.stdout.split("\n").filter(line => /# SKIP ENSEMBLE_LIVE_CODEX_MODEL is unset/.test(line));
    assert.equal(skipped.length, 10, result.stdout);
    assert.doesNotMatch(result.stdout, /UNPROVEN|not ok/);
  });
}

test("a live launcher reads the caller's machine configuration, which other estate launchers never see", async () => {
  const printConfigHome = ["-e", "process.stdout.write(process.env.XDG_CONFIG_HOME ?? '<default>')"];
  const live = await runNodeWithMachineConfiguration(printConfigHome, {}, 10_000);
  assert.equal(live.stdout, process.env.XDG_CONFIG_HOME ?? "<default>");
  const estate = await runNode(printConfigHome, {}, 10_000);
  assert.equal(estate.stdout, "/definitely/absent");
});

test("a live test whose worker had no credential fails saying so, with the worker's own failure", async () => {
  for (const refusal of [
    "[claude] agent 1 failed after 1 attempt — authentication-failure: claude authentication failed. Not logged in",
    "  attempt 1 (authentication-failure): claude authentication failed. Not logged in",
    "[codex] agent 2 (held) failed after 1 attempt — AppServerRequestError: turn notification failed (other): Missing environment variable: `GATEWAY_KEY`."
  ]) {
    await assert.rejects(
      runNodeWithMachineConfiguration(["-e", `process.stderr.write(${JSON.stringify(`[phase] draft\n${refusal}\n`)})`], {}, 10_000),
      (error: Error) => {
        assert.match(error.message, /stopped for want of a credential.*worker_environment in \/.*config\.json/);
        assert.ok(error.message.endsWith(refusal.trim()), error.message);
        return true;
      }
    );
  }
  assert.equal(credentialRefusal("[claude] agent 1 failed after 1 attempt — claude-worker-lost: worker left the roster"), null);
});
