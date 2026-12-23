import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { assertNotInsideSuiteSpawningTest, runNode, SUITE_SPAWNING_TEST_MARKER, type ProcessResult } from "./estate-process.js";

const runnerPath = path.resolve("scripts/run-test-suite.mjs");
const failureEvidence = path.resolve("dist/test/failure-evidence.js");

/** Listed first in the run, with a first test that outlasts all of `then-quick.test.js`. */
const slowFile = `
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { declareFailureEvidence, removeTestDirectory } from ${JSON.stringify(failureEvidence)};

const archive = async (name) => {
  const directory = path.join(process.env.ENSEMBLE_RUN_RECORD_DIR, name);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "manifest.json"), "{}");
};
test("a passing neighbour archives a run", async () => { await delay(1_000); await archive("passing-run"); });
test("a probe fails before any run", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "probe-"));
  const printed = path.join(directory, "engine.txt");
  declareFailureEvidence(printed);
  await writeFile(printed, "engine pane");
  await writeFile(path.join(directory, "settings.json"), "private");
  process.stderr.write("the probe said this\\n");
  try {
    throw new Error("probe did not answer", { cause: Object.assign(new Error("inner"), { screen: "sign in first" }) });
  } finally { await removeTestDirectory(directory, true); }
});
test("a parent", async (t) => {
  await t.test("fails in its subtest", async () => { await archive("failing-run"); throw new Error("subtest failed"); });
});
test("a bare failure", () => { throw new Error("bare"); });
test("not reached", { skip: "never runs" }, () => {});
`;

async function runSuite(files: Record<string, string>, env: NodeJS.ProcessEnv, inspect: (result: ProcessResult, directory: string, temporary: string) => Promise<void>): Promise<void> {
  assertNotInsideSuiteSpawningTest();
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-suite-evidence-estate-"));
  try {
    const temporary = path.join(directory, "temporary");
    await mkdir(temporary);
    for (const [name, source] of Object.entries(files)) await writeFile(path.join(directory, name), source);
    const result = await runNode([runnerPath, ...Object.keys(files).map((name) => path.join(directory, name))], {
      NODE_TEST_CONTEXT: undefined,
      TMPDIR: temporary,
      ENSEMBLE_RUN_RECORD_DIR: undefined,
      [SUITE_SPAWNING_TEST_MARKER]: "suite-runner-evidence-estate.test",
      ...env
    }, 20_000);
    await inspect(result, directory, temporary);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** The runner's report on one failed test: its lines, by what each names. */
function reportOn(result: ProcessResult, title: string): { error: string; output: string | undefined; left: string[] } {
  const start = result.stderr.indexOf(`[test-failure-evidence] ${title}:\n`);
  assert.ok(start >= 0, `no report on ${title}:\n${result.stderr}`);
  const lines = result.stderr.slice(start).split("\n").slice(1);
  const own = lines.slice(0, lines.findIndex((line) => !line.startsWith("  ")));
  const after = (prefix: string): string[] => own.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));
  return { error: after("  error: ")[0]!, output: after("  its file's output: ")[0], left: after("  it left: ") };
}

test("each result names its file and when the test started, and each failure its own evidence", { timeout: 30_000 }, async () => {
  await runSuite({
    "slow.test.js": slowFile,
    "then-quick.test.js": `import test from "node:test";\ntest("quick", () => {});\n`
  }, { ENSEMBLE_LIVE_FAILURE_EVIDENCE: "1" }, async (result, directory) => {
    assert.equal(result.code, 1, result.stderr);
    const started = (name: string, file: string): string => {
      const line = result.stdout.split("\n").find((candidate) => candidate.includes(` - ${name} (`));
      const match = /\((\S+), started (\S+Z)\)$/.exec(line ?? "");
      assert.ok(match, `${name}: ${line}`);
      assert.equal(match[1], path.join(directory, file));
      return match[2]!;
    };
    // The quick file's result is printed last, and still says it ran beside the slow one.
    assert.ok(result.stdout.indexOf(" - quick (") > result.stdout.indexOf(" - not reached ("), result.stdout);
    assert.ok(started("quick", "then-quick.test.js") < started("a probe fails before any run", "slow.test.js"), result.stdout);

    assert.match(result.stdout, /not reached \(.*\/slow\.test\.js, file started \S+Z\) # SKIP/);

    const slow = path.join(directory, "slow.test.js");
    const probe = reportOn(result, `"a probe fails before any run" (${slow})`);
    assert.match(await readFile(probe.error, "utf8"), /probe did not answer[^]*screen: 'sign in first'/);
    assert.match(await readFile(probe.output!, "utf8"), /the probe said this/);
    assert.equal(probe.left.length, 1);
    assert.equal(await readFile(path.join(probe.left[0]!, "engine.txt"), "utf8"), "engine pane");
    await assert.rejects(access(path.join(probe.left[0]!, "settings.json")), { code: "ENOENT" });

    const subtest = reportOn(result, `"a parent > fails in its subtest" (${slow})`);
    assert.deepEqual(subtest.left.map((left) => path.basename(left)), ["failing-run"]);
    await access(path.join(subtest.left[0]!, "manifest.json"));
    assert.doesNotMatch(result.stderr, /"a parent" \(/);

    assert.deepEqual(reportOn(result, `"a bare failure" (${slow})`).left, []);
    assert.match(result.stderr, /it left no run archive or files of its own/);
    assert.doesNotMatch(result.stderr, /passing-run|not traced to a failed test/);
    const kept = await readdir(directory, { recursive: true });
    assert.ok(!kept.some((entry) => entry.includes("passing-run")), "a passing test's archive was kept as evidence");
  });
});

test("a failure whose evidence was not asked for says none was kept", { timeout: 30_000 }, async () => {
  await runSuite({ "slow.test.js": slowFile }, {}, async (result, directory, temporary) => {
    assert.equal(result.code, 1, result.stderr);
    for (const name of ["a probe fails before any run", "a parent > fails in its subtest", "a bare failure"]) {
      assert.ok(result.stderr.includes(`"${name}" (${path.join(directory, "slow.test.js")}): none kept; ENSEMBLE_LIVE_FAILURE_EVIDENCE=1 keeps it`), result.stderr);
    }
    assert.deepEqual(await readdir(temporary), []);
  });
});

test("a file that dies mid-test is reported with what its unfinished test left", { timeout: 30_000 }, async () => {
  const source = slowFile.replace('test("a probe', 'test("dies", async () => { await archive("dying-run"); process.stderr.write("last words\\n"); process.exit(3); });\ntest("a probe');
  await runSuite({ "slow.test.js": source }, { ENSEMBLE_LIVE_FAILURE_EVIDENCE: "1" }, async (result, directory) => {
    assert.equal(result.code, 1, result.stderr);
    const report = reportOn(result, path.join(directory, "slow.test.js"));
    assert.match(await readFile(report.output!, "utf8"), /last words/);
    assert.ok(report.left.some((left) => path.basename(left) === "dying-run"), result.stderr);
  });
});
