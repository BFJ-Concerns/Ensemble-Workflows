import assert from "node:assert/strict";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { assertNotInsideSuiteSpawningTest, hermeticEstateEnvironment, runNode, SUITE_SPAWNING_TEST_MARKER } from "./estate-process.js";

const spawningTestMarker = { [SUITE_SPAWNING_TEST_MARKER]: "run-test-suite-robustness.test" };

const runnerPath = path.resolve("scripts/run-test-suite.mjs");
const colouredEmptySuiteChildPath = path.resolve("test/fixtures/suite-runner/coloured-empty-suite-child.mjs");
const failedHoldTestPath = path.resolve("test/fixtures/suite-runner/failed-hold-test.mjs");
const pipeHolderParentPath = path.resolve("test/fixtures/suite-runner/pipe-holder-parent.mjs");
const completionGuardMilliseconds = 5_000;

test("suite runner ignores an ambient direct-child override outside its test context", async () => {
  assertNotInsideSuiteSpawningTest();
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-suite-runner-ambient-child-"));
  try {
    const childProgram = path.join(directory, "empty-child.mjs");
    await writeFile(childProgram, "");
    // The override would exit 0 silently; only the real Node test consumer
    // runs this failing test and fails the suite.
    const failingTest = path.join(directory, "real-consumer.test.js");
    await writeFile(failingTest, 'import test from "node:test";\ntest("only the real consumer runs this", () => { throw new Error("ran"); });\n');
    const result = await runNode([runnerPath, failingTest], {
      ENSEMBLE_SUITE_TEST_CHILD_PROGRAM: childProgram,
      NODE_TEST_CONTEXT: undefined,
      ...spawningTestMarker
    });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^not ok \d+ - only the real consumer runs this \(/m);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("suite runner rejects an SGR-coloured empty-suite summary from its guarded direct child", async () => {
  assertNotInsideSuiteSpawningTest();
  const result = await runNode([runnerPath, colouredEmptySuiteChildPath], {
    ENSEMBLE_SUITE_TEST_CHILD_PROGRAM: colouredEmptySuiteChildPath,
    ENSEMBLE_SUITE_TEST_CONTEXT: "1",
    NODE_TEST_CONTEXT: undefined,
    ...spawningTestMarker
  });
  assert.equal(result.code, 1, result.stderr);
  const payload = "\u001B[32m# tests 0\u001B[39m\n";
  assert.equal(result.stdout, payload, "expected the runner to preserve the coloured empty-suite payload byte-for-byte");
  assert.match(result.stderr, /Test suite matched no tests/);
});

test("suite runner does not mistake a non-SGR CSI sequence for an empty-suite summary", async () => {
  assertNotInsideSuiteSpawningTest();
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-suite-runner-non-sgr-"));
  try {
    const childProgram = path.join(directory, "non-sgr-empty-suite-child.mjs");
    const payload = "\u001B[?m# tests 0\n";
    await writeFile(childProgram, `import process from "node:process"; process.stdout.write(${JSON.stringify(payload)});`);
    const result = await runNode([runnerPath, childProgram], {
      ENSEMBLE_SUITE_TEST_CHILD_PROGRAM: childProgram,
      ENSEMBLE_SUITE_TEST_CONTEXT: "1",
      NODE_TEST_CONTEXT: undefined,
      ...spawningTestMarker
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, payload);
    assert.doesNotMatch(result.stderr, /Test suite matched no tests/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("suite runner reports a seeded hold assertion failure instead of hanging on its poll", async () => {
  assertNotInsideSuiteSpawningTest();
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-seeded-hold-estate-"));
  const cleanupMarker = path.join(directory, "published-and-rejected");
  const run = startSuiteProgram(failedHoldTestPath, { ENSEMBLE_FAILED_HOLD_CLEANUP_MARKER: cleanupMarker });
  try {
    const result = await awaitCompletion(run.completed, "runner hung after the seeded hold assertion failure");
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /seeded assertion failure/);
    await access(cleanupMarker);
  } finally {
    await stopSuite(run);
    await rm(directory, { recursive: true, force: true });
  }
});

test("suite runner delivers a descendant's trailing marker after its test child exits", async () => {
  assertNotInsideSuiteSpawningTest();
  await withPipeHolder(async (pipeHolder) => {
    const streamWaitResultPath = path.join(pipeHolder.directory, "stream-wait-result");
    const run = startSuite(pipeHolder, { ENSEMBLE_SUITE_TEST_STREAM_WAIT_RESULT_PATH: streamWaitResultPath });
    try {
      await waitForFile(pipeHolder.readyPath);
      await writeFile(pipeHolder.releasePath, "release\n");
      const result = await awaitCompletion(run.completed, "runner did not finish after its pipe holder was released");
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /SUITE_RUNNER_TRAILING_MARKER/);
      assert.equal(await readFile(streamWaitResultPath, "utf8"), "closed\n");
    } finally {
      await releasePipeHolder(pipeHolder);
      await stopSuite(run);
    }
  });
});

test("suite runner bounds its close wait when a detached descendant retains its pipe", async () => {
  assertNotInsideSuiteSpawningTest();
  await withPipeHolder(async (pipeHolder) => {
    const streamWaitResultPath = path.join(pipeHolder.directory, "stream-wait-result");
    const run = startSuite(pipeHolder, { ENSEMBLE_SUITE_TEST_STREAM_WAIT_RESULT_PATH: streamWaitResultPath });
    try {
      await waitForFile(pipeHolder.readyPath);
      const result = await awaitCompletion(run.completed, "runner remained blocked on a descendant-held pipe");
      assert.equal(result.code, 0, result.output);
      assert.doesNotMatch(result.output, /SUITE_RUNNER_TRAILING_MARKER/);
      assert.equal(await readFile(streamWaitResultPath, "utf8"), "grace\n");
    } finally {
      await releasePipeHolder(pipeHolder);
      await stopSuite(run);
    }
  });
});

test("pipe-holder cleanup reaps its detached descendant after an assertion fails", async () => {
  assertNotInsideSuiteSpawningTest();
  let descendantPid: number | undefined;
  await assert.rejects(
    withPipeHolder(async (pipeHolder) => {
      const run = startSuite(pipeHolder);
      try {
        descendantPid = await pipeHolderPid(pipeHolder);
        throw new Error("seeded pipe-holder assertion failure");
      } finally {
        await releasePipeHolder(pipeHolder);
        await stopSuite(run);
      }
    }),
    /seeded pipe-holder assertion failure/
  );
  assert.ok(descendantPid !== undefined);
  assert.equal(await processIsRunning(descendantPid), false, "the failing journey left its descendant running");
});

test("concurrent suite runners keep their hand-off state in separate namespaces", async () => {
  assertNotInsideSuiteSpawningTest();
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-suite-runner-concurrent-"));
  const childProgram = path.join(directory, "successful-child.mjs");
  const firstPause = path.join(directory, "first-pause");
  const secondPause = path.join(directory, "second-pause");
  await writeFile(childProgram, "");
  const first = startPausedSuite(directory, firstPause, childProgram);
  try {
    await waitForFile(`${firstPause}.child-pid`);
    const [firstNamespace] = await suiteNamespaces(directory);
    assert.ok(firstNamespace, "the first suite needs a private namespace before the second recovery scan starts");
    const firstHandoff = await onlyHandoffDirectory(path.join(directory, firstNamespace));

    // Starting the second runner exercises its real shared-root recovery pass
    // while the first wrapper is paused after spawning its child but before it
    // can write owner.json. That pre-stamp hand-off must remain untouched.
    const second = startPausedSuite(directory, secondPause, childProgram);
    try {
      await waitForFile(`${secondPause}.child-pid`);
      await access(firstHandoff);
      const namespaces = await suiteNamespaces(directory);
      assert.equal(namespaces.length, 2);
      assert.ok(namespaces.includes(firstNamespace));
      assert.ok(namespaces.every((name) => name.startsWith("ensemble-test-suite-run-")));

      await Promise.all([writeFile(firstPause, "release\n"), writeFile(secondPause, "release\n")]);
      const [firstResult, secondResult] = await Promise.all([
        awaitCompletion(first.completed, "first concurrent suite did not finish"),
        awaitCompletion(second.completed, "second concurrent suite did not finish")
      ]);
      assert.equal(firstResult.code, 0, firstResult.output);
      assert.equal(secondResult.code, 0, secondResult.output);
      assert.deepEqual(await suiteNamespaces(directory), [], "each completed runner must remove only its own namespace");
    } finally {
      await writeFile(secondPause, "release\n");
      await stopSuite(second);
    }
  } finally {
    await writeFile(firstPause, "release\n");
    await stopSuite(first);
    await rm(directory, { recursive: true, force: true });
  }
});

test("suite runner refuses to nest beyond one suite-spawned suite, before creating any state", async () => {
  assertNotInsideSuiteSpawningTest();
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-suite-runner-depth-cap-"));
  try {
    const childProgram = path.join(directory, "empty-child.mjs");
    await writeFile(childProgram, "");
    const result = await runNode([runnerPath, childProgram], {
      TMPDIR: directory,
      ENSEMBLE_SUITE_RUNNER_DEPTH: "2",
      ENSEMBLE_SUITE_TEST_CHILD_PROGRAM: childProgram,
      ENSEMBLE_SUITE_TEST_CONTEXT: "1",
      NODE_TEST_CONTEXT: undefined,
      ...spawningTestMarker
    });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /Suite runner refused to start: ENSEMBLE_SUITE_RUNNER_DEPTH=2/);
    assert.equal(result.stdout, "", "a refused runner must not have started its test child");
    const created = (await readdir(directory)).filter((entry) => entry.startsWith("ensemble-test-suite-"));
    assert.deepEqual(created, [], "a refused runner must not have created suite state");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("suite runner stamps its child one nesting level deeper than its own", async () => {
  assertNotInsideSuiteSpawningTest();
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-suite-runner-depth-stamp-"));
  try {
    const childProgram = path.join(directory, "depth-reporting-child.mjs");
    await writeFile(
      childProgram,
      'import process from "node:process"; process.stdout.write(`child-depth=${process.env.ENSEMBLE_SUITE_RUNNER_DEPTH}\\n`);'
    );
    const result = await runNode([runnerPath, childProgram], {
      TMPDIR: directory,
      ENSEMBLE_SUITE_RUNNER_DEPTH: "1",
      ENSEMBLE_SUITE_TEST_CHILD_PROGRAM: childProgram,
      ENSEMBLE_SUITE_TEST_CONTEXT: "1",
      NODE_TEST_CONTEXT: undefined,
      ...spawningTestMarker
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /(?:^|\n)child-depth=2(?:\n|$)/, result.stdout);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function suiteNamespaces(directory: string): Promise<string[]> {
  return (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("ensemble-test-suite-run-"))
    .map((entry) => entry.name);
}

async function onlyHandoffDirectory(namespace: string): Promise<string> {
  const handoffs = (await readdir(namespace, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("ensemble-test-suite-handoff-"));
  assert.equal(handoffs.length, 1, "the paused suite must expose exactly one pre-stamp hand-off directory");
  return path.join(namespace, handoffs[0]!.name);
}

async function withPipeHolder(run: (pipeHolder: PipeHolder) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-suite-runner-robustness-"));
  const pipeHolder = {
    directory,
    readyPath: path.join(directory, "ready"),
    releasePath: path.join(directory, "release")
  };
  try {
    await run(pipeHolder);
  } finally {
    await releasePipeHolder(pipeHolder);
    const pid = await pipeHolderPid(pipeHolder);
    await waitForProcessExit(pid);
    await rm(directory, { recursive: true, force: true });
  }
}

interface PipeHolder {
  directory: string;
  readyPath: string;
  releasePath: string;
}

function startSuite(pipeHolder: PipeHolder, overrides: NodeJS.ProcessEnv = {}) {
  return startSuiteProgram(pipeHolderParentPath, {
    ENSEMBLE_SUITE_PIPE_HOLDER_READY_PATH: pipeHolder.readyPath,
    ENSEMBLE_SUITE_PIPE_HOLDER_RELEASE_PATH: pipeHolder.releasePath,
    ...overrides
  });
}

function startSuiteProgram(program: string, overrides: NodeJS.ProcessEnv = {}, cwd = process.cwd()) {
  const child = spawn(process.execPath, [runnerPath, program], {
    cwd,
    env: hermeticEstateEnvironment({
      ENSEMBLE_SUITE_TEST_CHILD_PROGRAM: program,
      ENSEMBLE_SUITE_TEST_CONTEXT: "1",
      NODE_TEST_CONTEXT: undefined,
      ...spawningTestMarker,
      ...overrides
    }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (output += chunk));
  child.stderr.on("data", (chunk: string) => (output += chunk));
  return {
    child,
    completed: new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, output }));
    })
  };
}

function startPausedSuite(temporaryDirectory: string, pausePath: string, childProgram: string) {
  const child = spawn(process.execPath, [runnerPath, childProgram], {
    env: hermeticEstateEnvironment({
      TMPDIR: temporaryDirectory,
      ENSEMBLE_SUITE_TEST_CHILD_PROGRAM: childProgram,
      ENSEMBLE_SUITE_TEST_CONTEXT: "1",
      ENSEMBLE_SUITE_TEST_PAUSE_AFTER_CHILD_SPAWN_PATH: pausePath,
      NODE_TEST_CONTEXT: undefined,
      ...spawningTestMarker
    }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (output += chunk));
  child.stderr.on("data", (chunk: string) => (output += chunk));
  return {
    child,
    completed: new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, output }));
    })
  };
}

async function stopSuite(run: ReturnType<typeof startSuite>): Promise<void> {
  if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGTERM");
  await run.completed.catch(() => undefined);
}

async function releasePipeHolder(pipeHolder: PipeHolder): Promise<void> {
  await writeFile(pipeHolder.releasePath, "release\n");
}

async function pipeHolderPid(pipeHolder: PipeHolder): Promise<number> {
  await waitForFile(pipeHolder.readyPath);
  const pid = Number((await readFile(pipeHolder.readyPath, "utf8")).trim());
  assert.ok(Number.isInteger(pid) && pid > 0, "pipe-holder ready marker must identify its descendant");
  return pid;
}

async function processIsRunning(pid: number): Promise<boolean> {
  try {
    const status = await readFile(`/proc/${pid}/stat`, "utf8");
    return !/\) [ZX] /.test(status);
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

async function waitForProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + completionGuardMilliseconds;
  while (await processIsRunning(pid)) {
    assert.ok(Date.now() < deadline, `pipe-holder descendant ${pid} remained alive after release`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForFile(file: string): Promise<void> {
  const deadline = Date.now() + completionGuardMilliseconds;
  while (Date.now() < deadline) {
    try {
      await access(file);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  assert.fail(`timed out waiting for ${file}`);
}

async function awaitCompletion<T>(completion: Promise<T>, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      completion,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), completionGuardMilliseconds);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}


test("suite runner uses its checkout when invoked from another directory", async () => {
  assertNotInsideSuiteSpawningTest();
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-suite-runner-wrong-cwd-"));
  try {
    const childProgram = path.join(directory, "probe.mjs");
    await writeFile(childProgram, `
      import assert from "node:assert/strict";
      import { accessSync } from "node:fs";
      assert.equal(process.cwd(), ${JSON.stringify(path.dirname(path.dirname(runnerPath)))});
      accessSync("plugin/skills/ensemble-workflow/scripts/ensemble.mjs");
      console.log("# tests 1");
    `);
    const run = startSuiteProgram(childProgram, {}, directory);
    try {
      const result = await awaitCompletion(run.completed, "wrong-cwd runner did not settle");
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /# tests 1/);
    } finally {
      await stopSuite(run);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
