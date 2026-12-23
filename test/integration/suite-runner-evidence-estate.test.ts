import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { assertNotInsideSuiteSpawningTest, runNode, runProcess, SUITE_SPAWNING_TEST_MARKER, type ProcessResult } from "./estate-process.js";
import { failureEvidenceMarker } from "../failure-evidence.js";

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
test("a probe fails before any run", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "probe-"));
  const printed = path.join(directory, "engine.txt");
  declareFailureEvidence(printed);
  await writeFile(printed, "engine pane");
  await writeFile(path.join(directory, "settings.json"), "private");
  process.stderr.write("the probe said this\\n");
  t.diagnostic("engine stderr from the probe");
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

const relatedFile = `
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { describe, test } from "node:test";

const archive = async (name) => {
  const directory = path.join(process.env.ENSEMBLE_RUN_RECORD_DIR, name);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "manifest.json"), "{}");
};
test("parent", async (t) => {
  await archive("parent-run");
  t.diagnostic("parent account");
  await t.test("passes", () => archive("passing-subtest-run"));
  await t.test("fails before a run", () => { throw new Error("early"); });
  await t.test("fails after a run", async (u) => {
    u.after(() => archive("after-hook-run"));
    await archive("failing-subtest-run");
    throw new Error("late");
  });
  await archive("parent-tail-run");
});
test("same", { skip: "never starts" }, () => {});
test("same", () => archive("first-same-run"));
test("same", async () => { await archive("second-same-run"); throw new Error("second same"); });
test("same", () => archive("third-same-run"));
test("skips itself", async (t) => { await archive("skipping-run"); t.skip("part-way"); });
describe("suite", () => {
  test("same", () => archive("suite-passing-run"));
  test("same", () => { throw new Error("in a suite"); });
});
`;

const overlappingFile = `
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const archive = async (name, wait) => {
  await delay(wait);
  const directory = path.join(process.env.ENSEMBLE_RUN_RECORD_DIR, name);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "manifest.json"), "{}");
};
const fail = () => { throw new Error("failed"); };
test("one of two", { concurrency: true }, (t) => Promise.all([
  t.test("fails", async () => { await archive("a-failed-run", 20); fail(); }),
  t.test("passes", () => archive("a-passed-run", 60))
]));
test("both", { concurrency: true }, (t) => Promise.all([
  t.test("first", async () => { await archive("b-first-run", 20); fail(); }),
  t.test("second", async () => { await archive("b-second-run", 60); fail(); })
]));
test("neither", { concurrency: true }, (t) => Promise.all([
  t.test("first", () => archive("c-first-run", 20)),
  t.test("second", () => archive("c-second-run", 60))
]));
describe("suite", { concurrency: true }, () => {
  test("fails", async () => { await archive("d-failed-run", 20); fail(); });
  test("passes", () => archive("d-passed-run", 60));
});
test("checks its subtest's run", async (t) => {
  await t.test("runs", () => archive("e-checked-run", 0));
  fail();
});
test("clean", () => archive("f-clean-run", 0));
test("times out", { timeout: 50 }, () => archive("g-late-run", 250));
test("runs on beside it", () => archive("g-next-run", 500));
`;

/** The runner's report on one failed test: its lines, by what each names. */
function reportOn(result: ProcessResult, title: string): { error: string; output: string | undefined; left: string[]; parentLeft: string[]; besideLeft: string[]; subtestLeft: string[] } {
  const start = result.stderr.indexOf(`[test-failure-evidence] ${title}:\n`);
  assert.ok(start >= 0, `no report on ${title}:\n${result.stderr}`);
  const lines = result.stderr.slice(start).split("\n").slice(1);
  const own = lines.slice(0, lines.findIndex((line) => !line.startsWith("  ")));
  const after = (prefix: string): string[] => own.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));
  return { error: after("  error: ")[0]!, output: after("  its file's output: ")[0], left: after("  it left: "), parentLeft: after("  the test it is part of left: "),
    besideLeft: after("  it or a test running beside it left: "), subtestLeft: after("  a subtest of it left: ") };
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
    assert.match(await readFile(probe.error, "utf8"), /^diagnostic: engine stderr from the probe$/m);
    assert.match(await readFile(probe.output!, "utf8"), /the probe said this[^]*engine stderr from the probe/);
    assert.doesNotMatch(result.stdout, /test-start/);
    assert.equal(probe.left.length, 1);
    assert.equal(await readFile(path.join(probe.left[0]!, "engine.txt"), "utf8"), "engine pane");
    await assert.rejects(access(path.join(probe.left[0]!, "settings.json")), { code: "ENOENT" });

    const subtest = reportOn(result, `"a parent > fails in its subtest" (${slow})`);
    assert.deepEqual(subtest.left.map((left) => path.basename(left)), ["failing-run"]);
    await access(path.join(subtest.left[0]!, "manifest.json"));
    assert.doesNotMatch(result.stderr, /"a parent" \(/);

    assert.deepEqual(reportOn(result, `"a bare failure" (${slow})`).left, []);
    assert.match(result.stderr, /no run archive or file of its own was kept/);
    assert.doesNotMatch(result.stderr, /passing-run|not traced to a failed test/);
    const kept = await readdir(directory, { recursive: true });
    assert.ok(!kept.some((entry) => entry.includes("passing-run")), "a passing test's archive was kept as evidence");
  });
});

test("subtests and tests that share a name are each given only their own evidence", { timeout: 30_000 }, async () => {
  await runSuite({ "related.test.js": relatedFile }, { ENSEMBLE_LIVE_FAILURE_EVIDENCE: "1" }, async (result, directory) => {
    assert.equal(result.code, 1, result.stderr);
    const file = path.join(directory, "related.test.js");
    const names = (paths: string[]): string[] => paths.map((left) => path.basename(left)).sort();
    const parentRuns = ["parent-run", "parent-tail-run"];

    const early = reportOn(result, `"parent > fails before a run" (${file})`);
    assert.deepEqual([names(early.left), names(early.parentLeft)], [[], parentRuns]);
    const late = reportOn(result, `"parent > fails after a run" (${file})`);
    assert.deepEqual([names(late.left), names(late.parentLeft)], [["after-hook-run", "failing-subtest-run"], parentRuns]);
    assert.match(await readFile(late.output!, "utf8"), /diagnostic of "parent": parent account/);
    assert.doesNotMatch(await readFile(late.error, "utf8"), /parent account/);

    const same = reportOn(result, `"same" (${file})`);
    assert.match(await readFile(same.error, "utf8"), /second same/);
    assert.deepEqual([names(same.left), same.parentLeft], [["second-same-run"], []]);
    assert.deepEqual(reportOn(result, `"suite > same" (${file})`).left, []);

    const kept = (await readdir(directory, { recursive: true })).map((entry) => path.basename(entry)).filter((name) => name.endsWith("-run"));
    assert.deepEqual(kept.sort(), ["after-hook-run", "failing-subtest-run", ...parentRuns, "second-same-run"]);
    assert.doesNotMatch(result.stderr, /not traced to a failed test/);
  });
});

test("what overlapping tests left is kept for each that failed, and said to be either's", { timeout: 30_000 }, async () => {
  await runSuite({ "overlapping.test.js": overlappingFile }, { ENSEMBLE_LIVE_FAILURE_EVIDENCE: "1" }, async (result, directory) => {
    assert.equal(result.code, 1, result.stderr);
    const file = path.join(directory, "overlapping.test.js");
    const names = (paths: string[]): string[] => paths.map((left) => path.basename(left)).sort();
    const shared: Array<[string, string[]]> = [
      ["one of two > fails", ["a-failed-run", "a-passed-run"]],
      ["both > first", ["b-first-run", "b-second-run"]],
      ["both > second", ["b-first-run", "b-second-run"]],
      ["suite > fails", ["d-failed-run", "d-passed-run"]],
      // Its body goes on after the limit, into the next test.
      ["times out", ["g-late-run", "g-next-run"]]
    ];
    for (const [name, runs] of shared) {
      const report = reportOn(result, `"${name}" (${file})`);
      assert.deepEqual([report.left, names(report.besideLeft)], [[], runs], name);
    }
    const checked = reportOn(result, `"checks its subtest's run" (${file})`);
    assert.deepEqual([checked.left, names(checked.subtestLeft)], [[], ["e-checked-run"]]);
    const kept = (await readdir(directory, { recursive: true })).map((entry) => path.basename(entry)).filter((name) => name.endsWith("-run"));
    assert.deepEqual(kept.sort(), [...new Set(shared.flatMap(([, runs]) => runs)), "e-checked-run"].sort());
    assert.doesNotMatch(result.stderr, /not traced to a failed test/);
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

const unparsableResults = `appendFileSync(path.join(process.env.ENSEMBLE_SUITE_EVIDENCE_DIRECTORY, "outcomes.jsonl"), "not a result\\n");`;
for (const { fault, breakEvidence, env, skip } of [
  { fault: "an unreadable directory under the suite root", env: { ENSEMBLE_LIVE_FAILURE_EVIDENCE: "1" } as NodeJS.ProcessEnv,
    // Root reads it whatever its mode.
    skip: process.getuid?.() === 0,
    breakEvidence: `mkdirSync(path.join(process.env.TMPDIR, "unreadable"), { mode: 0 });` },
  { fault: "a list of results that does not parse, with evidence kept,", env: { ENSEMBLE_LIVE_FAILURE_EVIDENCE: "1" }, skip: false,
    breakEvidence: unparsableResults },
  { fault: "a list of results that does not parse", env: {}, skip: false, breakEvidence: unparsableResults }
]) {
  test(`a failed suite exits 1 and says so when ${fault} stops the pass over its evidence`, { skip, timeout: 30_000 }, async () => {
    await runSuite({ "failing.test.js": `
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { declareFailureEvidence, removeTestDirectory } from ${JSON.stringify(failureEvidence)};
test("fails", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "probe-"));
  declareFailureEvidence(path.join(directory, "engine.txt"));
  for (const name of ["engine.txt", "settings.json"]) writeFileSync(path.join(directory, name), name);
  await removeTestDirectory(directory, true);
  ${breakEvidence}
  throw new Error("the tested fault");
});
` }, env, async (result, _directory, temporary) => {
      await runProcess("chmod", ["-R", "u+rwX", temporary]);
      assert.match(result.stdout, /^not ok 1 - fails/m);
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stderr, /Suite runner could not finish reporting the failed tests' evidence: /);
      const [root, ...others] = await readdir(temporary);
      assert.deepEqual(others, []);
      if (env.ENSEMBLE_LIVE_FAILURE_EVIDENCE === undefined) {
        assert.equal(root, undefined, "a suite asked to keep no evidence left some");
        return;
      }
      const kept = await readdir(path.join(temporary, root!), { recursive: true });
      assert.ok(kept.includes(failureEvidenceMarker), "a later suite would clear what this one kept");
      assert.deepEqual(kept.filter((entry) => /^(engine\.txt|settings\.json)$/.test(path.basename(entry))).map((entry) => path.basename(entry)), ["engine.txt"],
        "the runner keeps what a failed test declared, and nothing private");
      const errors = kept.filter((entry) => path.basename(path.dirname(entry)) === "failures");
      assert.equal(errors.length, 1, kept.join("\n"));
      assert.match(await readFile(path.join(temporary, root!, errors[0]!), "utf8"), /the tested fault/);
    });
  });
}

test("a passing suite whose directory cannot be cleared exits 0 and says so", { skip: process.getuid?.() === 0, timeout: 30_000 }, async () => {
  await runSuite({ "passing.test.js": `
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
test("passes", () => {
  const directory = path.join(process.env.TMPDIR, "unreadable");
  mkdirSync(directory);
  writeFileSync(path.join(directory, "file"), "");
  chmodSync(directory, 0);
});
` }, {}, async (result, _directory, temporary) => {
    await runProcess("chmod", ["-R", "u+rwX", temporary]);
    assert.match(result.stdout, /^ok 1 - passes/m);
    assert.match(result.stderr, /Suite runner could not finish clearing /);
    assert.equal(result.code, 0, result.stderr);
  });
});
