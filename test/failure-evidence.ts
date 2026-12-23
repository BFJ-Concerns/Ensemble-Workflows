import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { readdir, rm, writeFile } from "node:fs/promises";
import process from "node:process";
import path from "node:path";

export const failureEvidenceMarker = ".ensemble-retained-failure-evidence";

/** Where the suite runner collects what each test leaves. Unset outside a run it started. */
export const suiteEvidenceVariable = "ENSEMBLE_SUITE_EVIDENCE_DIRECTORY";

/**
 * One running test's place under the suite's evidence directory: `test.json`
 * says which test it is, `run-records/` is the store its runs write to, and
 * `retained.jsonl` names the private directories it left after failing.
 * `starts/` holds, for each test file, when each of its tests began.
 */
export const testEvidenceLayout = {
  tests: "tests",
  starts: "starts",
  identity: "test.json",
  runRecords: "run-records",
  retained: "retained.jsonl"
} as const;

/** The test a process is running. Files run their tests one at a time, so one is enough. */
let currentTest: { fullName: string; directory: string } | undefined;
let testsBegun = 0;
let assignedRecordStore = process.env.ENSEMBLE_RUN_RECORD_DIR;
const declaredEvidence = new Set<string>();

export function keepsFailureEvidence(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ENSEMBLE_LIVE_FAILURE_EVIDENCE === "1";
}

/** The file under `kind` in the evidence directory that belongs to one test file. */
export function perFilePath(root: string, kind: string, file: string): string {
  return path.join(root, kind, file.replaceAll(/[^\w.-]+/g, "_").slice(-200));
}

/**
 * Note when a test or subtest began. Only its own process knows: Node hands
 * the reporter a file's events late, once the files before it are done.
 */
export function recordTestStart(fullName: string, env: NodeJS.ProcessEnv = process.env): void {
  const root = env[suiteEvidenceVariable];
  if (root === undefined) return;
  mkdirSync(path.join(root, testEvidenceLayout.starts), { recursive: true });
  appendFileSync(
    perFilePath(root, testEvidenceLayout.starts, process.argv[1]!),
    `${JSON.stringify({ test: fullName, at: new Date().toISOString() })}\n`
  );
}

/**
 * Give the test that is starting its own run-record store, so its archives
 * are known to be its own. A subtest shares its parent's. A test file that
 * has chosen a store for its whole process keeps it.
 */
export function beginTestEvidence(fullName: string, env: NodeJS.ProcessEnv = process.env): void {
  const root = env[suiteEvidenceVariable];
  if (root === undefined || (currentTest !== undefined && isSameTestOrSubtest(fullName, currentTest.fullName))) return;
  const directory = path.join(root, testEvidenceLayout.tests, `${process.pid}-${++testsBegun}`);
  const recordStore = path.join(directory, testEvidenceLayout.runRecords);
  mkdirSync(recordStore, { recursive: true });
  writeFileSync(path.join(directory, testEvidenceLayout.identity), JSON.stringify({ file: process.argv[1], test: fullName }));
  currentTest = { fullName, directory };
  if (env.ENSEMBLE_RUN_RECORD_DIR === assignedRecordStore) {
    env.ENSEMBLE_RUN_RECORD_DIR = assignedRecordStore = recordStore;
  }
}

/** Node joins a subtest's name to its parent's with " > ". */
export function isSameTestOrSubtest(fullName: string, parent: string): boolean {
  return fullName === parent || fullName.startsWith(`${parent} > `);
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
    if (currentTest !== undefined) {
      appendFileSync(path.join(currentTest.directory, testEvidenceLayout.retained), `${JSON.stringify(path.resolve(directory))}\n`);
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
