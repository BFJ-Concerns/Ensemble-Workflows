import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { standInClaude } from "../stand-in-claude-daemon.js";
import { waitForCondition } from "../wait-for-condition.js";
import { assertNotInsideSuiteSpawningTest, hermeticEstateEnvironment, SUITE_SPAWNING_TEST_MARKER } from "./estate-process.js";

const runner = path.resolve("scripts/run-test-suite.mjs");

interface LiveSuite {
  child: ReturnType<typeof spawn>;
  ended: Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>;
  /** Lets the suite's one test pass. */
  letGo(): Promise<void>;
}

/**
 * Runs a live suite of one test against a stand-in Claude, and hands it over
 * once that test runs, with the suite's daemon up. Afterwards the daemon has
 * to be gone, and so does everything the suite kept in the temporary directory.
 */
async function withLiveSuite(run: (suite: LiveSuite) => Promise<void>): Promise<void> {
  assertNotInsideSuiteSpawningTest();
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-live-suite-ending-"));
  const home = path.join(directory, "claude-home");
  const bin = path.join(directory, "bin");
  const temporary = path.join(directory, "tmp");
  const running = path.join(directory, "running");
  const go = path.join(directory, "go");
  let daemon: number | null = null;
  let child: ReturnType<typeof spawn> | undefined;
  const daemonIsRunning = (): boolean => {
    try {
      process.kill(daemon!, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    for (const made of [home, bin, temporary]) await mkdir(made);
    await writeFile(path.join(bin, "claude"), standInClaude, { mode: 0o755 });
    await writeFile(path.join(bin, "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const waiting = path.join(directory, "waiting.test.js");
    await writeFile(waiting, `import { access, writeFile } from "node:fs/promises";
import test from "node:test";
test("waits to be let go", async () => {
  await writeFile(${JSON.stringify(running)}, "");
  const there = (file) => access(file).then(() => true, () => false);
  // A runner that wrongly dies leaves this test behind, to end with its directory.
  while (await there(${JSON.stringify(running)}) && !(await there(${JSON.stringify(go)}))) await new Promise((resolve) => setTimeout(resolve, 20));
});
`);
    child = spawn(process.execPath, [runner, waiting], {
      env: hermeticEstateEnvironment({
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        HOME: directory,
        CLAUDE_CONFIG_DIR: home,
        TMPDIR: temporary,
        ENSEMBLE_LIVE: "1",
        NODE_TEST_CONTEXT: undefined,
        [SUITE_SPAWNING_TEST_MARKER]: "live-suite-ending.test"
      }),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    for (const stream of [child.stdout!, child.stderr!]) stream.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    const ended = new Promise<Awaited<LiveSuite["ended"]>>((resolve, reject) => {
      child!.once("error", reject);
      child!.once("close", (code, signal) => resolve({ code, signal, output }));
    });
    await waitForCondition(() => access(running).then(() => true, () => false), "the live suite's test to run", 60_000);
    daemon = Number(await readFile(path.join(home, "daemon.pid"), "utf8"));
    assert.equal(daemonIsRunning(), true, output);

    await run({ child, ended, letGo: () => writeFile(go, "") });

    assert.equal(daemonIsRunning(), false, "the suite left its Claude daemon running");
    assert.deepEqual(await readdir(temporary), []);
  } finally {
    await writeFile(go, "");
    child?.kill("SIGKILL");
    if (daemon !== null && daemonIsRunning()) process.kill(daemon, "SIGKILL");
    await rm(directory, { recursive: true, force: true });
  }
}

for (const signal of ["SIGHUP", "SIGTERM"] as const) {
  test(`a live suite ended by ${signal} stops the Claude daemon it started`, { timeout: 90_000 }, async () => {
    await withLiveSuite(async ({ child, ended }) => {
      child.kill(signal);
      // The shell and the closing terminal each send a hangup.
      if (signal === "SIGHUP") {
        await new Promise((resolve) => setTimeout(resolve, 20));
        child.kill(signal);
      }
      const result = await ended;
      assert.deepEqual([result.code, result.signal], [null, signal], result.output);
    });
  });
}

test("a live suite nobody reads any more runs to its end and stops the Claude daemon it started", { timeout: 90_000 }, async () => {
  await withLiveSuite(async ({ child, ended, letGo }) => {
    child.stdout!.destroy();
    child.stderr!.destroy();
    await letGo();
    const { code, signal } = await ended;
    assert.deepEqual([code, signal], [0, null]);
  });
});
