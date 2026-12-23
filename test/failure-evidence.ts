import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { readdir, rm, writeFile } from "node:fs/promises";
import process from "node:process";
import path from "node:path";

export const failureEvidenceMarker = ".ensemble-retained-failure-evidence";

/** Where the suite runner collects what each test leaves. Unset outside a run it started. */
export const suiteEvidenceVariable = "ENSEMBLE_SUITE_EVIDENCE_DIRECTORY";

/**
 * Each test and subtest that starts has a directory of its own under
 * `tests/`: `test.json` is its `TestIdentity`, `run-records/` is the store
 * its runs write to, `retained.jsonl` names the private directories it left
 * after failing, and `overlaps.jsonl` names the directories of tests that
 * were still running when it started, those it is a subtest of apart.
 *
 * A process has one environment and so one store in force, that of the test
 * started last. What overlapping tests leave can lie in either's directory,
 * so the runner reports it as theirs together.
 */
export const testEvidenceLayout = {
  tests: "tests",
  identity: "test.json",
  runRecords: "run-records",
  retained: "retained.jsonl",
  overlaps: "overlaps.jsonl"
} as const;

export interface TestIdentity {
  file: string;
  /** The evidence directory of the test this one is a subtest of. */
  parent: string | null;
}

/** Opens the diagnostic that ties a test's result to its `TestStart`; the reporter takes it out of the output. */
export const testStartMarker = "[test-start] ";

export interface TestStart {
  at: string;
  directory: string;
}

interface RunningTest {
  fullName: string;
  directory: string;
  parent: RunningTest | undefined;
}

/** The tests this process is running, in the order they started. */
let running: RunningTest[] = [];
/** Tests that reached their time limit. Node reports them and goes on, while their bodies can still be running. */
const abandoned: RunningTest[] = [];
const baseRecordStore = process.env.ENSEMBLE_RUN_RECORD_DIR;
let testsBegun = 0;
let assignedRecordStore = baseRecordStore;
const declaredEvidence = new Set<string>();

export function keepsFailureEvidence(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ENSEMBLE_LIVE_FAILURE_EVIDENCE === "1";
}

/**
 * Give the test or subtest that is starting its own directory and its own
 * run-record store, so what it leaves is known to be its own. A test file
 * that has chosen a store for its whole process keeps it. Undefined outside
 * a run the suite runner started.
 */
export function beginTestEvidence(fullName: string, env: NodeJS.ProcessEnv = process.env): TestStart | undefined {
  const root = env[suiteEvidenceVariable];
  if (root === undefined) return undefined;
  const directory = path.join(root, testEvidenceLayout.tests, `${process.pid}-${++testsBegun}`);
  mkdirSync(path.join(directory, testEvidenceLayout.runRecords), { recursive: true });
  // Node joins a subtest's name to its parent's with " > ".
  const parent = running.findLast((test) => fullName.startsWith(`${test.fullName} > `));
  const identity: TestIdentity = { file: process.argv[1]!, parent: parent?.directory ?? null };
  writeFileSync(path.join(directory, testEvidenceLayout.identity), JSON.stringify(identity));
  const test: RunningTest = { fullName, directory, parent };
  for (const other of [...running, ...abandoned]) {
    if (!isWithin(test, other)) {
      appendFileSync(path.join(directory, testEvidenceLayout.overlaps), `${JSON.stringify(other.directory)}\n`);
    }
  }
  running.push(test);
  assignRecordStore(recordStoreInForce(), env);
  return { at: new Date().toISOString(), directory };
}

/** Whether `test` is `other` or a subtest of it, at any depth. */
function isWithin(test: RunningTest | undefined, other: RunningTest): boolean {
  return test !== undefined && (test === other || isWithin(test.parent, other));
}

/** Put the store of whichever test is still running back in force. `timedOut` says the test's body may not have stopped. */
export function endTestEvidence(directory: string, timedOut: boolean, env: NodeJS.ProcessEnv = process.env): void {
  const ended = running.find((test) => test.directory === directory);
  if (ended === undefined) return;
  running = running.filter((test) => !isWithin(test, ended));
  if (timedOut) abandoned.push(ended);
  assignRecordStore(recordStoreInForce(), env);
}

function recordStoreInForce(): string | undefined {
  const test = running.at(-1);
  return test === undefined ? baseRecordStore : path.join(test.directory, testEvidenceLayout.runRecords);
}

function assignRecordStore(store: string | undefined, env: NodeJS.ProcessEnv): void {
  if (env.ENSEMBLE_RUN_RECORD_DIR === assignedRecordStore) {
    if (store === undefined) delete env.ENSEMBLE_RUN_RECORD_DIR;
    else env.ENSEMBLE_RUN_RECORD_DIR = store;
  }
  assignedRecordStore = store;
}

/**
 * Name a file or directory that `removeTestDirectory` keeps beside the run
 * archives after an opted-in failure, such as what an engine printed before
 * any run began. It is kept whole, so it must hold no real credential.
 */
export function declareFailureEvidence(evidence: string): void {
  declaredEvidence.add(path.resolve(evidence));
}

/** Clean a test's private files, retaining its evidence in place after an opted-in failure. */
export async function removeTestDirectory(directory: string, failed: boolean, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!failed || !keepsFailureEvidence(env)) {
    await rm(directory, { recursive: true, force: true });
    return;
  }
  if (await retainEvidence(path.resolve(directory))) {
    await writeFile(path.join(directory, failureEvidenceMarker), "Evidence retained after a test failure. Remove this directory after inspection.\n");
    const test = running.at(-1);
    if (test !== undefined) {
      appendFileSync(path.join(test.directory, testEvidenceLayout.retained), `${JSON.stringify(path.resolve(directory))}\n`);
    }
    process.stderr.write(`[test-failure-evidence] retained evidence under ${directory}\n`);
  }
}

async function retainEvidence(directory: string): Promise<boolean> {
  if (declaredEvidence.has(directory)) return true;
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  // Even an incomplete or malformed manifest is failure evidence. Keep the
  // entire archive, including transcripts and the files table, at its
  // announced path; discard private configuration and other fixture files.
  if (entries.some(entry => entry.name === "manifest.json" && entry.isFile())) return true;
  let retained = false;
  for (const entry of entries) {
    const child = path.join(directory, entry.name);
    if (declaredEvidence.has(child) || (entry.isDirectory() && await retainEvidence(child))) {
      retained = true;
    } else {
      await rm(child, { recursive: true, force: true });
    }
  }
  if (!retained) await rm(directory, { recursive: true, force: true });
  return retained;
}
