import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { declareFailureEvidence, keepsFailureEvidence, testEvidenceLayout, type TestIdentity } from "./failure-evidence.js";

/** What the suite reporter writes under the evidence directory. `output/` holds what each test file printed, and its tests' diagnostics. */
export const suiteEvidenceLayout = { outcomes: "outcomes.jsonl", failures: "failures", output: "output" } as const;

/** One line of `outcomes.jsonl`. `test` is the full name, its parents' first. */
export interface TestOutcome {
  file: string;
  test: string;
  /** The test's own evidence directory. Null for one that never started, and for a whole file. */
  directory: string | null;
  /** The file settled as a whole: it exited before reporting its tests, or none of its tests ran. */
  wholeFile: boolean;
  result: "passed" | "failed" | "subtests-failed";
  /** The failure's whole error, causes and their fields included. */
  error?: string;
}

interface TestDirectory {
  directory: string;
  file: string;
  within: TestDirectory | undefined;
  /** Tests that ran at the same time, so that what one left can lie in the other's directory. */
  beside: Set<TestDirectory>;
  /** Undefined for a test that never finished. */
  result: TestOutcome["result"] | undefined;
  /** The run archives in the test's store and the private directories kept for it. */
  left: string[];
}

/** The file under `kind` in the evidence directory that belongs to one test file. */
export function perFilePath(root: string, kind: string, file: string): string {
  return path.join(root, kind, file.replaceAll(/[^\w.-]+/g, "_").slice(-200));
}

/** Whether files settled and no test in any of them did, so that the run tested nothing. */
export async function onlyWholeFilesSettled(evidenceRoot: string): Promise<boolean> {
  const outcomes = (await readLines(path.join(evidenceRoot, suiteEvidenceLayout.outcomes))) as TestOutcome[];
  return outcomes.length > 0 && outcomes.every((outcome) => outcome.wholeFile);
}

/**
 * Say on stderr, for each failed test, where its evidence is or that none
 * was kept. Where evidence is kept, what passing tests archived is removed
 * unless it may be a failed test's, so whatever stays belongs to a failure or
 * is named as traced to none.
 */
export async function reportFailureEvidence(suiteRoot: string, evidenceRoot: string): Promise<void> {
  const outcomes = (await readLines(path.join(evidenceRoot, suiteEvidenceLayout.outcomes))) as TestOutcome[];
  const failures = outcomes.filter((outcome) => outcome.result === "failed");
  if (!keepsFailureEvidence()) {
    for (const failure of failures) say(`${title(failure)}: none kept; ENSEMBLE_LIVE_FAILURE_EVIDENCE=1 keeps it`);
    return;
  }

  const tests = await testDirectories(evidenceRoot);
  for (const outcome of outcomes) {
    const test = tests.get(outcome.directory ?? "");
    if (test !== undefined) test.result = outcome.result;
  }
  for (const test of tests.values()) {
    if (test.result === "passed" && ![...test.beside].some((other) => other.result !== "passed") &&
        !ancestors(test).some((parent) => parent.result === "failed")) {
      await rm(test.directory, { recursive: true, force: true });
      test.left = [];
    }
  }

  const claimed = new Set<string>();
  for (const failure of failures) {
    // A file that dies reports nothing for the tests it was running.
    const own = [...tests.values()].filter((test) =>
      failure.wholeFile ? test.file === failure.file && test.result === undefined : test.directory === failure.directory);
    const parents = failure.wholeFile ? [] : own.flatMap(ancestors);
    const subtests = failure.wholeFile ? [] : [...tests.values()].filter((test) => ancestors(test).some((parent) => own.includes(parent)));
    const evidence = new Map<string, string>();
    const add = (label: string, from: readonly TestDirectory[]): void => {
      for (const directory of from.flatMap((test) => test.left)) if (!evidence.has(directory)) evidence.set(directory, label);
    };
    add("it left", own.filter((test) => failure.wholeFile || test.beside.size === 0));
    add("it or a test running beside it left", own.flatMap((test) => [test, ...test.beside]));
    add("a subtest of it left", subtests);
    add("the test it is part of left", parents.filter((test) => test.beside.size === 0));
    add("the test it is part of, or one running beside that, left", parents.flatMap((test) => [test, ...test.beside]));

    const output = perFilePath(evidenceRoot, suiteEvidenceLayout.output, failure.file);
    const printed = await readFile(output).then(() => true, () => false);
    say([
      `${title(failure)}:`,
      `error: ${failure.error}`,
      printed ? `its file's output: ${output}` : "its file printed nothing",
      ...(evidence.size === 0 ? ["no run archive or file of its own was kept"] : [...evidence].map(([directory, label]) => `${label}: ${directory}`))
    ].join("\n  "));
    for (const file of [failure.error!, ...(printed ? [output] : [])]) declareFailureEvidence(file);
    for (const directory of evidence.keys()) claimed.add(directory);
  }

  const retained = [...tests.values()].flatMap((test) => test.left);
  for (const directory of retained) if (isInside(directory, suiteRoot)) declareFailureEvidence(directory);
  const unclaimed = [...retained, ...(await runArchives(suiteRoot)).filter((archive) => !retained.some((directory) => isInside(archive, directory)))]
    .filter((directory) => !claimed.has(directory));
  for (const directory of unclaimed) say(`not traced to a failed test: ${directory}`);
}

/**
 * Keep what the tests left when `reportFailureEvidence` could not finish:
 * its own directory whole, and the private directories tests kept after
 * failing. Anything else may hold a credential, so it is not named here.
 */
export async function declareUnreportedEvidence(suiteRoot: string, evidenceRoot: string): Promise<void> {
  declareFailureEvidence(evidenceRoot);
  for (const { left } of (await testDirectories(evidenceRoot)).values()) {
    for (const directory of left) if (isInside(directory, suiteRoot)) declareFailureEvidence(directory);
  }
}

function isInside(candidate: string, directory: string): boolean {
  return candidate === directory || candidate.startsWith(directory + path.sep);
}

/** The tests a subtest is part of, nearest first. */
function ancestors(test: TestDirectory): TestDirectory[] {
  return test.within === undefined ? [] : [test.within, ...ancestors(test.within)];
}

/** A test file as a person names it: relative to the repository, or whole when it lies outside. */
export function shownTestFile(file: string): string {
  const relative = path.relative(path.resolve(import.meta.dirname, "../.."), file);
  return relative.startsWith("..") ? file : relative;
}

function title(outcome: TestOutcome): string {
  const shown = shownTestFile(outcome.file);
  return outcome.wholeFile ? shown : `${JSON.stringify(outcome.test)} (${shown})`;
}

function say(message: string): void {
  process.stderr.write(`[test-failure-evidence] ${message}\n`);
}

async function testDirectories(evidenceRoot: string): Promise<Map<string, TestDirectory>> {
  const root = path.join(evidenceRoot, testEvidenceLayout.tests);
  const tests = new Map<string, TestDirectory>();
  const parents = new Map<TestDirectory, string>();
  for (const { name } of await entriesOf(root)) {
    const directory = path.join(root, name);
    let identity: TestIdentity;
    try {
      identity = JSON.parse(await readFile(path.join(directory, testEvidenceLayout.identity), "utf8")) as TestIdentity;
    } catch {
      // Killed between making the directory and saying whose it is: its
      // archives, if any, are found with those no test claims.
      continue;
    }
    const retained = (await readLines(path.join(directory, testEvidenceLayout.retained))) as string[];
    const left = [...await runArchives(path.join(directory, testEvidenceLayout.runRecords)), ...retained];
    const test: TestDirectory = { directory, file: identity.file, within: undefined, beside: new Set(), result: undefined, left };
    tests.set(directory, test);
    if (identity.parent !== null) parents.set(test, identity.parent);
  }
  for (const test of tests.values()) {
    test.within = tests.get(parents.get(test) ?? "");
    for (const directory of (await readLines(path.join(test.directory, testEvidenceLayout.overlaps))) as string[]) {
      const other = tests.get(directory);
      if (other === undefined) continue;
      test.beside.add(other);
      other.beside.add(test);
    }
  }
  return tests;
}

/** Every directory below `root` that holds a manifest, which is what makes one a run archive. */
async function runArchives(root: string): Promise<string[]> {
  const entries = await entriesOf(root);
  if (entries.some((entry) => entry.name === "manifest.json" && entry.isFile())) return [root];
  const below = await Promise.all(entries.filter((entry) => entry.isDirectory()).map((entry) => runArchives(path.join(root, entry.name))));
  return below.flat();
}

async function entriesOf(directory: string) {
  return readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
}

async function readLines(file: string): Promise<unknown[]> {
  const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  // A killed run can leave its last line unfinished.
  return text.split("\n").slice(0, -1).map((line) => JSON.parse(line) as unknown);
}
