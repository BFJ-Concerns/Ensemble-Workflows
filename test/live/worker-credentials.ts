import process from "node:process";

import { resolveAmbientSettings } from "../../src/ambient-settings.js";
import { runNode } from "../integration/estate-process.js";
import type { EnsembleRuntime } from "../../src/runtime.js";
import type { ProcessResult } from "../integration/estate-process.js";

/**
 * How a launcher's stderr, or a failure the runtime reports, tells of a
 * worker with no credential to work with:
 *
 * - the failure kinds the runtime gives a provider's or agy's refusal;
 * - agy refusing to open a session, which throws before a worker exists;
 * - Codex refusing a turn without the variable its provider's key is under;
 * - a declared value's file that cannot be read;
 * - zcode not knowing the provider, as it says of one it has no working key for.
 */
const REFUSED_WORKER = new RegExp(
  "^.*(?:" + [
    String.raw`\bauthentication-failure\b`,
    String.raw`\bagy-sign-in-required\b`,
    "agy is not signed in: ",
    "Missing environment variable: ",
    String.raw`worker_environment\.\S+ takes its value from `,
    'zcode run failed: Unknown provider "'
  ].join("|") + ").*$",
  "m"
);

/**
 * The error a live test fails with when `account`, a launcher's stderr or a
 * worker's failure, shows a worker stopped for want of a credential; null
 * when it shows none.
 */
export function credentialRefusal(account: string): Error | null {
  const refusal = REFUSED_WORKER.exec(account);
  if (refusal === null) return null;
  const { configFile } = resolveAmbientSettings({ env: process.env, cwd: process.cwd() });
  const zcode = refusal[0].includes("Unknown provider ")
    ? "zcode lists no provider it has no working key for, so give it that key, or name another in ENSEMBLE_LIVE_ZCODE_MODEL. "
    : "";
  return new Error(
    "This live test was stopped for want of a credential one of its workers needed. " +
      `Sign the engine in, or declare its key under worker_environment in ${configFile}. ${zcode}The worker's failure: ${refusal[0].trim()}`
  );
}

/**
 * Fails, saying so, when a worker was stopped for want of a credential. Such
 * a worker proves nothing about the product, and the assertions a test goes
 * on to make would report its missing answer instead.
 */
export function assertWorkersHadCredentials(account: string): void {
  const refusal = credentialRefusal(account);
  if (refusal !== null) throw refusal;
}

/**
 * Watches every worker `runtime` runs, for a test that holds a runtime rather
 * than a launcher's stderr. The returned function takes the error the test is
 * failing with and gives the one to throw: the missing credential, with that
 * error as its cause, where any worker was stopped for want of one.
 */
export function explainMissingCredentials(runtime: Pick<EnsembleRuntime, "onEvent">): (error: unknown) => unknown {
  const failures: string[] = [];
  runtime.onEvent(({ method, params }) => {
    if (!method.endsWith("/agentFailed")) return;
    const { kind, message } = params.failure as { kind: string; message: string };
    failures.push(`${kind}: ${message}`);
  });
  return (error) => {
    const refusal = credentialRefusal([...failures, error instanceof Error ? error.message : String(error)].join("\n"));
    if (refusal === null) return error;
    refusal.cause = error;
    return refusal;
  };
}

/**
 * `runNode` for a launcher that starts live workers. The estate helper hides
 * the machine configuration, but live workers may take their credentials
 * from its `worker_environment`, so here the launcher reads the file the
 * operator's own runs do. Every other ambient setting stays stripped.
 * Rejects where the process outlasts `timeout`.
 */
export async function runNodeWithMachineConfiguration(
  args: string[],
  envOverrides: NodeJS.ProcessEnv,
  timeout: number
): Promise<ProcessResult> {
  const startedAt = Date.now();
  const result = await runNode(args, { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, ...envOverrides }, timeout);
  assertWorkersHadCredentials(result.stderr);
  if (result.code === null && Date.now() - startedAt >= timeout) {
    throw new Error(`the test stopped ${args[0]} after ${timeout}ms\n${result.stderr}`);
  }
  return result;
}
