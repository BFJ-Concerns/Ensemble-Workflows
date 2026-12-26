import { failureEvidenceMarker, keepsFailureEvidence, removeTestDirectory, suiteEvidenceVariable } from "../dist/test/failure-evidence.js";
import { declareUnreportedEvidence, onlyWholeFilesSettled, reportFailureEvidence } from "../dist/test/suite-evidence.js";

import { isRunScopedEnvironmentVariable } from "../dist/src/ambient-settings.js";
import { outliveLostReader } from "../dist/src/lost-reader.js";

import { glob, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";

// Suites nest legitimately exactly once: a gate-run suite contains estate
// tests that each spawn this runner over a single leaf test file, and no leaf
// spawns the runner again. A runner starting at depth 2 or beyond therefore
// means a suite is running inside a suite-spawned suite — the signature of a
// recursive spawn storm (a child that resolved to the whole suite glob rather
// than its intended leaf), which multiplies process trees exponentially and
// has taken down the host. Refuse before creating any state or process.
const inheritedSuiteDepth = Number(process.env.ENSEMBLE_SUITE_RUNNER_DEPTH ?? "0");
if (!Number.isInteger(inheritedSuiteDepth) || inheritedSuiteDepth < 0 || inheritedSuiteDepth >= 2) {
  process.stderr.write(
    `Suite runner refused to start: ENSEMBLE_SUITE_RUNNER_DEPTH=${process.env.ENSEMBLE_SUITE_RUNNER_DEPTH} — a suite is already running inside a suite-spawned suite, so another runner here is a recursive spawn storm, not a legitimate estate child\n`
  );
  process.exit(1);
}

const repositoryRoot = path.resolve(import.meta.dirname, "..");
// Every pattern given runs, resolved against the repository root as the test
// child's cwd is. A pattern that names no file is refused rather than passed
// over, so a mistyped path among several cannot pass as a green run.
const testPatterns = process.argv.length > 2 ? process.argv.slice(2) : ["dist/test/**/*.test.js"];
const unmatchedPatterns = [];
for (const pattern of testPatterns) {
  if (!(await patternMatchesAFile(pattern))) unmatchedPatterns.push(pattern);
}
if (unmatchedPatterns.length > 0) {
  process.stderr.write(
    `Suite runner refused to start: no test file matches ${unmatchedPatterns.map((pattern) => JSON.stringify(pattern)).join(", ")} (patterns resolve against ${repositoryRoot})\n`
  );
  process.exit(1);
}
const ansiSgrSequence = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
// A descendant can retain the test process's output pipe after that process
// exits. Keep accepting its final output, but do not let that inherited pipe
// hold the gate open indefinitely.
const childCloseGraceMilliseconds = 1_000;
// A suite should complete in minutes, not hours. Keep an unstamped hand-off
// root for two hours so a recovery never races its owner, while ensuring a
// wrapper killed between hand-off and stamping cannot leak the directory forever.
const unstampedHandoffRetentionMilliseconds = 2 * 60 * 60 * 1_000;
// A gate invocation owns a private hand-off namespace. Recovery scans the
// shared temporary root for abandoned namespaces, but its ownership checks
// retain every live or indeterminate hand-off so concurrent suites cannot
// reclaim one another's state.
const temporaryRoot = await mkdtemp(path.join(tmpdir(), "ensemble-test-suite-run-"));
await recoverFinishedSuites(tmpdir());
const pendingSuiteDirectory = await mkdtemp(path.join(temporaryRoot, pendingSuitePrefix(process.pid)));
await mkdir(path.join(pendingSuiteDirectory, "schema-cache"));
// The whole suite writes run records to a per-run temp store, so a test that
// forgets to isolate itself cannot pollute the durable archive by omission
// (22,127 fixture runs had accumulated there against ~4,200 real ones). Tests
// that set their own stores are unaffected.
await mkdir(path.join(pendingSuiteDirectory, "run-records"));
const suiteDirectory = path.join(temporaryRoot, handoffSuiteName(path.basename(pendingSuiteDirectory)));
// The move makes the pre-spawn hand-off explicit. A later recovery can reclaim
// a dead parent-owned pending root, but must retain this indeterminate state:
// spawn may have succeeded even when its child ownership stamp was not written.
await rename(pendingSuiteDirectory, suiteDirectory);
const schemaCacheDirectory = path.join(suiteDirectory, "schema-cache");
const recordStoreDirectory = path.join(suiteDirectory, "run-records");
const evidenceDirectory = path.join(suiteDirectory, "evidence");
await mkdir(evidenceDirectory);
// Test-only: estates that need to coordinate a real runner child can install
// a direct child without changing the runner they exercise. The explicit
// context marker prevents an ambient variable from replacing the gate child.
const suiteTestChildProgram =
  process.env.ENSEMBLE_SUITE_TEST_CONTEXT === "1" ? process.env.ENSEMBLE_SUITE_TEST_CHILD_PROGRAM : undefined;
// A live run shares fixtures no single test file can own. Node's test runner
// evaluates the suite setup module once, in the process that spawns the test
// files: before the first starts and after the last ends.
// A file can launch several engines concurrently. Limit the number of live
// files in flight independently of the host's CPU count and of each workflow's
// own worker limits.
const liveSuiteOptions =
  process.env.ENSEMBLE_LIVE === "1"
    ? ["--test-concurrency=6", `--test-global-setup=${path.resolve(import.meta.dirname, "../dist/test/live/suite-setup.js")}`]
    : [];
// The reporter names each result's file and start time; the module loaded into
// every test file gives each test a run-record store of its own. Between them
// a failure's evidence is known to be that test's.
const testSupport = path.resolve(import.meta.dirname, "../dist/test");
const child = spawn(
  process.execPath,
  suiteTestChildProgram === undefined
    ? [
        `--import=${pathToFileURL(path.join(testSupport, "test-evidence-setup.js")).href}`,
        "--test",
        `--test-reporter=${pathToFileURL(path.join(testSupport, "suite-reporter.js")).href}`,
        ...liveSuiteOptions,
        ...testPatterns
      ]
    : [suiteTestChildProgram],
  {
    cwd: repositoryRoot,
    env: {
      ...withoutLaunchingShellSettings(process.env),
      ENSEMBLE_RUN_RECORD_DIR: recordStoreDirectory,
      [suiteEvidenceVariable]: evidenceDirectory,
      TMPDIR: suiteDirectory,
      ENSEMBLE_CODEX_SCHEMA_CACHE_DIRECTORY: schemaCacheDirectory,
      ENSEMBLE_SUITE_RUNNER_DEPTH: String(inheritedSuiteDepth + 1)
    },
    stdio: ["inherit", "pipe", "pipe"],
    // A killed suite parent can leave its test process behind. Giving that
    // process group a durable identity lets a later suite distinguish a live
    // cache owner from abandoned state before it removes anything.
    detached: true
  }
);
// Ending with the reader of its output would leave behind what the suite
// started: its test processes, and a live suite's Claude daemon.
outliveLostReader(process.stdout);
outliveLostReader(process.stderr);
let childOutput = "";
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  childOutput += chunk;
  process.stdout.write(chunk);
});
child.stderr.on("data", (chunk) => {
  childOutput += chunk;
  process.stderr.write(chunk);
});
const childClosed = new Promise((resolve, reject) => {
  child.once("error", reject);
  child.once("close", (...result) => resolve(result));
});
const childExited = new Promise((resolve, reject) => {
  child.once("error", reject);
  child.once("exit", (...result) => resolve(result));
});
let completeSetup;
const setupComplete = new Promise((resolve) => {
  completeSetup = resolve;
});

let cleaning = false;
async function finish(code, signal) {
  if (cleaning) return;
  cleaning = true;
  // The tests alone decide the exit code, before any step that can fail.
  const failed = code !== 0 || signal !== null;
  process.exitCode = failed ? code || 1 : 0;
  await setupComplete;
  if (signal !== null && child.exitCode === null && child.signalCode === null) {
    try {
      // Node's test runner tears down what a live suite set up on SIGINT and
      // SIGTERM, and dies of a hangup where it stands.
      process.kill(-child.pid, signal === "SIGHUP" ? "SIGTERM" : signal);
    } catch (error) {
      if (error?.code !== "ESRCH") throw error;
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    await childClosed.catch(() => undefined);
  }
  if (failed) {
    try {
      await reportFailureEvidence(temporaryRoot, evidenceDirectory);
    } catch (error) {
      sayFault("could not finish reporting the failed tests' evidence", error);
      await declareUnreportedEvidence(temporaryRoot, evidenceDirectory)
        .catch((fault) => sayFault("could not find everything the failed tests kept", fault));
    }
  }
  try {
    await removeTestDirectory(temporaryRoot, failed);
  } catch (error) {
    sayFault(`could not finish clearing ${temporaryRoot}`, error);
    // The marker keeps a later suite from clearing what this one was to keep.
    if (failed && keepsFailureEvidence()) {
      await writeFile(path.join(temporaryRoot, failureEvidenceMarker), "Evidence retained after a test failure. Remove this directory after inspection.\n")
        .catch((fault) => sayFault(`could not mark ${temporaryRoot} as kept`, fault));
    }
  }
  if (signal !== null) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  }
}

function sayFault(what, error) {
  process.stderr.write(`Suite runner ${what}: ${error?.stack ?? error}\n`);
}

childExited.then(async ([code, signal]) => {
  const streamsClosed = await waitForChildStreamsOrGrace();
  const streamWaitResultPath =
    process.env.ENSEMBLE_SUITE_TEST_CONTEXT === "1" ? process.env.ENSEMBLE_SUITE_TEST_STREAM_WAIT_RESULT_PATH : undefined;
  if (streamWaitResultPath !== undefined) {
    await writeFile(streamWaitResultPath, streamsClosed ? "closed\n" : "grace\n");
  }
  if (!streamsClosed) {
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
  const tapOutput = childOutput.replace(ansiSgrSequence, "");
  // Node passes a file as one test of its own where nothing in it ran, as when
  // a --test-name-pattern in NODE_OPTIONS matches no test there.
  if (code === 0 && (/(?:^|\n)# tests 0(?:\n|$)/.test(tapOutput) || await onlyWholeFilesSettled(evidenceDirectory))) {
    process.stderr.write("Test suite matched no tests\n");
    return finish(1, signal);
  }
  return finish(code, signal);
}).catch(async (error) => {
  process.stderr.write(`${error.stack ?? error}\n`);
  await finish(1, null);
});

async function waitForChildStreamsOrGrace() {
  let graceTimer;
  try {
    return await Promise.race([
      childClosed.then(() => true),
      new Promise((resolve) => {
        graceTimer = setTimeout(() => resolve(false), childCloseGraceMilliseconds);
      })
    ]);
  } finally {
    if (graceTimer !== undefined) clearTimeout(graceTimer);
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    void finish(null, signal);
  });
}
// A closing terminal can send several, and none may cut the tidying up short.
process.on("SIGHUP", () => {
  void finish(null, "SIGHUP");
});

const testPausePath = process.env.ENSEMBLE_SUITE_TEST_PAUSE_AFTER_CHILD_SPAWN_PATH;
try {
  if (testPausePath !== undefined) {
    await writeFile(`${testPausePath}.child-pid`, `${child.pid}\n`);
    const testPauseDeadline = Date.now() + 20_000;
    let testPauseReleased = false;
    while (Date.now() < testPauseDeadline) {
      try {
        await readFile(testPausePath);
        testPauseReleased = true;
        break;
      } catch {
        await delay(10);
      }
    }
    if (!testPauseReleased) throw new Error("timed out waiting for the suite hand-off test pause");
  }
  await writeFile(path.join(suiteDirectory, "owner.json"), `${JSON.stringify({ childProcessGroup: child.pid })}\n`);
} finally {
  completeSetup();
}

async function patternMatchesAFile(pattern) {
  for await (const entry of glob(pattern, { cwd: repositoryRoot, withFileTypes: true })) {
    if (entry.isFile()) return true;
  }
  return false;
}

// The settings a run reads from its environment — hold scope, caller
// identity, record and status locations, ceilings — belong to the invoking
// shell's own runs. A gate started from inside a build run inherits that
// run's, and a test result must not depend on where the gate was started, so
// the test child never sees them; a test that wants one declares it. The same
// holds for git's own variables: a gate started from a git alias or hook has a
// GIT_DIR, which would send the commits of tests, and of the workers of a
// Claude daemon the live setup starts, into the caller's repository.
function withoutLaunchingShellSettings(environment) {
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !isRunScopedEnvironmentVariable(name) && !name.startsWith("GIT_")));
}

async function recoverFinishedSuites(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }

  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("ensemble-test-suite-"))
      .map(async (entry) => {
        const suiteDirectory = path.join(directory, entry.name);
        try {
          await readFile(path.join(suiteDirectory, failureEvidenceMarker));
          return;
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
        if (entry.name.startsWith("ensemble-test-suite-run-")) {
          await recoverSuiteNamespace(suiteDirectory);
          return;
        }
        const pendingParentProcess = pendingParentProcessId(entry.name);
        if (pendingParentProcess !== null) {
          if (await processIsDead(pendingParentProcess)) {
            await rm(suiteDirectory, { recursive: true, force: true });
          }
          return;
        }
        const ownerPath = path.join(suiteDirectory, "owner.json");
        let owner;
        try {
          owner = JSON.parse(await readFile(ownerPath, "utf8"));
        } catch {
          if (isHandoffSuite(entry.name)) {
            // The detached child may exist without its durable process-group
            // stamp. An aged hand-off is reclaimable only after the wrapper
            // named in its hand-off identity is dead: age bounds a leak, but
            // cannot distinguish a slow live wrapper from an abandoned one.
            const handoffParentProcess = handoffParentProcessId(entry.name);
            await waitForTestHandoffAgePause(suiteDirectory);
            const age = await directoryAgeMilliseconds(suiteDirectory);
            if (
              age !== null &&
              age > unstampedHandoffRetentionMilliseconds &&
              (handoffParentProcess === null || await processIsDead(handoffParentProcess))
            ) {
              await rm(suiteDirectory, { recursive: true, force: true });
            }
            return;
          }
          // A root without our complete ownership record might be a suite in
          // the small creation window. Leave it for its owner or a later pass.
          return;
        }
        if (!Number.isInteger(owner.childProcessGroup) || owner.childProcessGroup <= 0) return;
        try {
          process.kill(-owner.childProcessGroup, 0);
          return;
        } catch (error) {
          if (error?.code !== "ESRCH") return;
        }
        await rm(suiteDirectory, { recursive: true, force: true });
      })
  );
}

async function recoverSuiteNamespace(namespace) {
  let entries;
  try {
    entries = await readdir(namespace, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  // An empty namespace can belong to a wrapper that has just created its
  // private root. Only remove it after this pass actually saw hand-off state;
  // that makes cleanup safe across the root-creation window.
  const sawSuiteState = entries.some((entry) => entry.isDirectory() && entry.name.startsWith("ensemble-test-suite-"));
  await recoverFinishedSuites(namespace);
  if (!sawSuiteState) return;
  try {
    if ((await readdir(namespace)).length === 0) await rm(namespace, { recursive: true, force: true });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function directoryAgeMilliseconds(directory) {
  try {
    const { mtimeMs } = await stat(directory);
    return Date.now() - mtimeMs;
  } catch (error) {
    // The scan selected this hand-off from readdir(), but a concurrent
    // recovery can remove it before its age is read. Absence is then already
    // the desired terminal state; other stat failures remain operational.
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function waitForTestHandoffAgePause(directory) {
  const pausePath = process.env.ENSEMBLE_SUITE_TEST_PAUSE_BEFORE_HANDOFF_AGE_PATH;
  if (pausePath === undefined) return;
  await writeFile(`${pausePath}.ready`, `${directory}\n`);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      await readFile(pausePath);
      return;
    } catch {
      await delay(10);
    }
  }
  throw new Error("timed out waiting for the suite hand-off age test pause");
}

function pendingSuitePrefix(parentProcess) {
  return `ensemble-test-suite-pending-parent-${parentProcess}-`;
}

function handoffSuiteName(pendingName) {
  return `ensemble-test-suite-handoff-${pendingName.slice("ensemble-test-suite-".length)}`;
}

function pendingParentProcessId(name) {
  const match = /^ensemble-test-suite-pending-parent-([1-9]\d*)-/.exec(name);
  return match === null ? null : Number(match[1]);
}

function isHandoffSuite(name) {
  return name.startsWith("ensemble-test-suite-handoff-");
}

function handoffParentProcessId(name) {
  const match = /^ensemble-test-suite-handoff-pending-parent-([1-9]\d*)-/.exec(name);
  return match === null ? null : Number(match[1]);
}

async function processIsDead(processId) {
  try {
    process.kill(processId, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}
