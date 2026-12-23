import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { declareFailureEvidence, isSameTestOrSubtest, keepsFailureEvidence, perFilePath, testEvidenceLayout } from "./failure-evidence.js";

/** What the suite reporter writes under the evidence directory. `output/` holds what each test file printed. */
export const suiteEvidenceLayout = { outcomes: "outcomes.jsonl", failures: "failures", output: "output" } as const;

/** One line of `outcomes.jsonl`. `test` is the full name, its parents' first. */
export interface TestOutcome {
  file: string;
  test: string;
  /** The file failed as a whole, as one that exits before reporting its tests does. */
  wholeFile: boolean;
  failed: boolean;
  /** The failure's whole error, causes and their fields included. */
  error?: string;
}

interface TestDirectory {
  directory: string;
  file: string;
  test: string;
}

/**
 * Say on stderr, for each failed test, where its evidence is or that it left
 * none. Where evidence is kept, what passing tests archived is removed, so
 * whatever stays belongs to a failure or is named as belonging to none.
 */
export async function reportFailureEvidence(suiteRoot: string, evidenceRoot: string): Promise<void> {
  const outcomes = (await readLines(path.join(evidenceRoot, suiteEvidenceLayout.outcomes))) as TestOutcome[];
  const failures = outcomes.filter((outcome) => outcome.failed);
  if (!keepsFailureEvidence()) {
    for (const failure of failures) say(`${title(failure)}: none kept; ENSEMBLE_LIVE_FAILURE_EVIDENCE=1 keeps it`);
    return;
  }

  const claimed = new Set<string>();
  const directories = await testDirectories(evidenceRoot);
  const found = new Map<TestDirectory, string[]>();
  for (const directory of directories) {
    const owned = (outcome: TestOutcome): boolean => outcome.file === directory.file && isSameTestOrSubtest(outcome.test, directory.test);
    const passed = outcomes.some((outcome) => owned(outcome) && outcome.test === directory.test);
    if (passed && !failures.some(owned)) {
      await rm(directory.directory, { recursive: true, force: true });
      continue;
    }
    const retained = (await readLines(path.join(directory.directory, testEvidenceLayout.retained))) as string[];
    found.set(directory, [...await runArchives(path.join(directory.directory, testEvidenceLayout.runRecords)), ...retained]);
  }

  for (const failure of failures) {
    const kept = directories.flatMap((directory) =>
      directory.file === failure.file && (failure.wholeFile || isSameTestOrSubtest(failure.test, directory.test))
        ? found.get(directory) ?? []
        : []);
    const output = perFilePath(evidenceRoot, suiteEvidenceLayout.output, failure.file);
    const printed = await readFile(output).then(() => true, () => false);
    say([
      `${title(failure)}:`,
      `error: ${failure.error}`,
      printed ? `its file's output: ${output}` : "its file printed nothing",
      ...(kept.length === 0 ? ["it left no run archive or files of its own"] : kept.map((directory) => `it left: ${directory}`))
    ].join("\n  "));
    for (const file of [failure.error!, ...(printed ? [output] : [])]) declareFailureEvidence(file);
    for (const directory of kept) claimed.add(directory);
  }

  const retained = [...found.values()].flat();
  const inside = (candidate: string, directory: string): boolean => candidate === directory || candidate.startsWith(directory + path.sep);
  for (const directory of retained) if (inside(directory, suiteRoot)) declareFailureEvidence(directory);
  const unclaimed = [...retained, ...(await runArchives(suiteRoot)).filter((archive) => !retained.some((directory) => inside(archive, directory)))]
    .filter((directory) => !claimed.has(directory));
  for (const directory of unclaimed) say(`not traced to a failed test: ${directory}`);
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

async function testDirectories(evidenceRoot: string): Promise<TestDirectory[]> {
  const root = path.join(evidenceRoot, testEvidenceLayout.tests);
  const directories = [];
  for (const name of await entriesOf(root)) {
    const directory = path.join(root, name.name);
    try {
      directories.push({ directory, ...JSON.parse(await readFile(path.join(directory, testEvidenceLayout.identity), "utf8")) as Omit<TestDirectory, "directory"> });
    } catch {
      // Killed between making the directory and saying whose it is: its
      // archives, if any, are found with those no test claims.
    }
  }
  return directories;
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
