import process from "node:process";

import { resolveAmbientSettings } from "../../src/ambient-settings.js";
import { runNode } from "../integration/estate-process.js";
import type { ProcessResult } from "../integration/estate-process.js";

/**
 * What a worker turned away unsigned leaves in the launcher's stderr: the
 * failure kind the runtime gives every engine, or Codex's refusal to start a
 * turn without the variable its provider's key is declared under.
 */
const REFUSED_WORKER = /^.*(?:\bauthentication-failure\b|Missing environment variable: ).*$/m;

/**
 * The error a live test fails with when `account`, a launcher's stderr or a
 * worker's recorded failure, shows a worker stopped for want of a
 * credential; null when it shows none.
 */
export function credentialRefusal(account: string): Error | null {
  const refusal = REFUSED_WORKER.exec(account);
  if (refusal === null) return null;
  const { configFile } = resolveAmbientSettings({ env: process.env, cwd: process.cwd() });
  return new Error(
    "This live test was stopped for want of a credential: its worker's provider refused it. " +
      `Sign the engine in, or declare its key under worker_environment in ${configFile}. The worker's failure: ${refusal[0].trim()}`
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

/** {@link assertWorkersHadCredentials} for a test that holds its runtime's agent record rather than a launcher's stderr. */
export function assertAgentHadCredentials(
  record: { attempts: ReadonlyArray<{ failure: { kind: string; message: string } | null }> } | null | undefined
): void {
  assertWorkersHadCredentials(
    (record?.attempts ?? []).map(({ failure }) => (failure === null ? "" : `${failure.kind}: ${failure.message}`)).join("\n")
  );
}

/**
 * `runNode` for a launcher that starts live workers. The estate helper hides
 * the machine configuration, but live workers may take their credentials
 * from its `worker_environment`, so here the launcher reads the file the
 * operator's own runs do. Every other ambient setting stays stripped.
 */
export async function runNodeWithMachineConfiguration(
  args: string[],
  envOverrides: NodeJS.ProcessEnv,
  timeout: number
): Promise<ProcessResult> {
  const result = await runNode(args, { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, ...envOverrides }, timeout);
  assertWorkersHadCredentials(result.stderr);
  return result;
}
