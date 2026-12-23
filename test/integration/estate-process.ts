import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * The suite runner's own isolation redirections (scripts/run-test-suite.mjs
 * exports them around every suite): the one enumerated exception to the
 * ambient strip below, because stripping them would send estate children's
 * archives and schema caches to the machine's real store — the exact
 * pollution the runner's per-run temp store exists to prevent. A test that
 * needs to escape them overrides explicitly (undefined removes the key).
 * The runner's nesting depth is likewise exempt: stripping it would reset
 * the runner's recursion cap at every estate spawn, disarming the guard
 * exactly where a recursive spawn storm would pass through it.
 */
const SUITE_ISOLATION_KEYS = [
  "ENSEMBLE_RUN_RECORD_DIR",
  "ENSEMBLE_CODEX_SCHEMA_CACHE_DIRECTORY",
  "ENSEMBLE_SUITE_RUNNER_DEPTH"
];

/**
 * Set by every test that spawns scripts/run-test-suite.mjs, in the
 * environment of that spawn, naming the spawning test file. The runner
 * hands its whole environment to its test child, so if a spawned suite
 * ever resolves to more than its intended leaf test — the recursive
 * failure mode, e.g. a runner version that ignores its test-path argument
 * and runs the full glob — the nested copy of the spawning test finds the
 * marker in its own environment and refuses before spawning anything.
 * That cuts the recursion at generation two regardless of which runner
 * version sits in between, where the runner's own depth cap cannot reach.
 */
export const SUITE_SPAWNING_TEST_MARKER = "ENSEMBLE_SUITE_SPAWNING_TEST";

/**
 * Called at the top of every runner-spawning test body, before any spawn.
 * Fails the nested test instance loudly instead of letting it multiply
 * process trees; unbounded, that multiplication has hard-wedged the host.
 */
export function assertNotInsideSuiteSpawningTest(): void {
  const spawner = process.env[SUITE_SPAWNING_TEST_MARKER];
  assert.equal(
    spawner,
    undefined,
    `refusing to run a suite-spawning test inside a suite already spawned by ${spawner}: the child suite resolved to more than its intended leaf test, which is the head of a recursive spawn storm`
  );
}

/**
 * The child environment every gate-run estate spawn runs under: the
 * inherited environment with every harness-owned ambient key stripped —
 * the whole `ENSEMBLE_` prefix (bar the suite-isolation keys above), plus
 * the colour variables, and with the machine's own configuration file out
 * of reach, since a setting or a credential in it would change a run and
 * its stderr — and the caller's declared overrides spread on top, so declared wins and everything undeclared still inherits. An
 * override explicitly set to `undefined` removes the key from the child
 * entirely. A machine exporting `ENSEMBLE_*` cannot steer a spawned CLI
 * or consumer, and a test that needs a harness setting declares it.
 *
 * What holds the boundary, stated honestly: the overrides-only signature
 * is the default path (a full environment is never needed to get a
 * working child), the identity guard below catches `process.env` handed
 * through directly, and the hostile-ambient journey in
 * cli-process-estate.test.ts arms the `ENSEMBLE_` half of the strip — its
 * exported values are malformed, so a leak fails the pinned stream
 * loudly. A deliberate `{...process.env}` spread into overrides remains
 * expressible (`ProcessEnv` cannot forbid it); the journey is what makes
 * that mistake visible for the keys that matter. The colour clauses keep
 * ordinary estate streams stable; a journey that needs to exercise colour
 * handling declares `FORCE_COLOR` explicitly.
 */
export function hermeticEstateEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  if (overrides === process.env) {
    throw new Error(
      "hermeticEstateEnvironment takes declared overrides only; passing process.env wholesale would reintroduce every ambient key the base strips"
    );
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const ambient =
      (key.startsWith("ENSEMBLE_") && !SUITE_ISOLATION_KEYS.includes(key)) ||
      key === "FORCE_COLOR" ||
      key === "NO_COLOR";
    if (!ambient) {
      env[key] = value;
    }
  }
  const composed: NodeJS.ProcessEnv = { ...env, XDG_CONFIG_HOME: "/definitely/absent", ...overrides };
  for (const key of Object.keys(composed)) {
    if (composed[key] === undefined) {
      delete composed[key];
    }
  }
  return composed;
}

export function runNode(
  args: string[],
  envOverrides: NodeJS.ProcessEnv = {},
  timeout?: number
): Promise<ProcessResult> {
  return runProcess(process.execPath, args, envOverrides, timeout);
}

export async function executablePath(name: string): Promise<string> {
  const result = await runProcess("which", [name]);
  assert.equal(result.code, 0, `required executable ${name} is unavailable: ${result.stderr}`);
  const executable = result.stdout.trim();
  assert.ok(executable.length > 0, `required executable ${name} resolved to an empty path`);
  return executable;
}

export async function findOnlyFile(root: string, basename: string): Promise<string> {
  const entries = await readdir(root, { recursive: true });
  const matches = entries.filter((entry) => path.basename(entry) === basename);
  assert.equal(matches.length, 1, `expected one ${basename}, found ${matches.length}`);
  return path.join(root, matches[0] ?? "");
}

/**
 * Every estate child spawns through here (or composes its environment with
 * `hermeticEstateEnvironment` where it needs its own spawn mechanics), so
 * `envOverrides` is declared variables only — never a full environment:
 * spreading `process.env` into it would reintroduce the ambient keys the
 * base just stripped.
 */
export function runProcess(
  command: string,
  args: string[],
  envOverrides: NodeJS.ProcessEnv = {},
  timeout?: number
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: process.cwd(),
      env: hermeticEstateEnvironment(envOverrides),
      stdio: ["ignore", "pipe", "pipe"],
      timeout
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * The salvage envelope a stopped or failed run prints on stdout, checked
 * as a consumer reads it: `partial`, the `reason`, the finished workers,
 * and the `error` that ended the run — present with a kind and a message
 * on every envelope, so stdout alone answers why. Returns the parsed
 * envelope so a caller can pin the error's kind where it matters.
 */
export function assertSalvageEnvelope(
  stdout: string,
  reason: "failed" | "timed-out" | "interrupted",
  completed: unknown[] = []
): { partial: true; reason: string; error: { kind: string; message: string }; completed: unknown[] } {
  const envelope = JSON.parse(stdout) as {
    partial: true;
    reason: string;
    error: { kind: string; message: string };
    completed: unknown[];
  };
  assert.deepEqual(Object.keys(envelope), ["partial", "reason", "error", "completed"], stdout);
  assert.equal(envelope.partial, true, stdout);
  assert.equal(envelope.reason, reason, stdout);
  assert.deepEqual(envelope.completed, completed, stdout);
  assert.equal(typeof envelope.error.kind, "string", stdout);
  assert.ok(envelope.error.kind.length > 0, stdout);
  assert.equal(typeof envelope.error.message, "string", stdout);
  return envelope;
}
