import { prepareOpenCode2Launch } from "./opencode-2-launch-config.js";
import { prepareOpenCode1Launch, type OpenCodeLaunchConfig, type OpenCodeLaunchRequest } from "./opencode-launch-config.js";

/** What one `opencode run` is asked for on its command line. */
export interface OpenCodeRunSelection {
  /** The `provider/model` route. */
  providerModel: string;
  variant?: string | undefined;
  cwd: string;
}

/** How one major release of the opencode CLI is driven. */
export interface OpenCodeRelease {
  /**
   * A short command to finish before any other starts, for a release whose
   * commands fail when two of them create or update its data store together.
   */
  readonly openingArguments?: readonly string[];
  /** The worker's command. Its prompt goes on stdin, and it is started in `cwd`. */
  runArguments(selection: OpenCodeRunSelection): string[];
  /** The command that prints a finished session as JSON. */
  exportArguments(sessionId: string): string[];
  /** Arranges the worker's stripped or lean configuration. */
  prepareLaunch(request: OpenCodeLaunchRequest): Promise<OpenCodeLaunchConfig>;
}

export const OPENCODE_1: OpenCodeRelease = {
  runArguments: ({ providerModel, variant, cwd }) => [
    "run", "--auto", "--format", "json", "--model", providerModel, "--dir", cwd, "--title", "ensemble-worker",
    ...(variant === undefined ? [] : ["--variant", variant])
  ],
  exportArguments: (sessionId) => ["export", sessionId],
  prepareLaunch: prepareOpenCode1Launch
};

/**
 * opencode 2 works in the directory it is started in, and takes a variant as
 * the model's suffix. `--standalone` gives a command a private server: without
 * it a command joins the background service the operator may have running,
 * whose environment is not the worker's, or leaves one running behind it.
 */
export const OPENCODE_2: OpenCodeRelease = {
  // Every command starts a server. Of two that find no data store yet, one
  // exits with "Standalone server exited before reporting readiness".
  openingArguments: ["--standalone", "session", "list"],
  runArguments: ({ providerModel, variant }) => [
    "run", "--standalone", "--auto", "--format", "json",
    "--model", variant === undefined ? providerModel : `${providerModel}#${variant}`, "--title", "ensemble-worker"
  ],
  exportArguments: (sessionId) => ["--standalone", "session", "export", sessionId],
  prepareLaunch: prepareOpenCode2Launch
};

/**
 * The release behind an `opencode --version` line: `1.19.6`, or
 * `opencode v2.6.7`. A build whose line names no number is driven as the
 * current release.
 */
export function openCodeReleaseOf(versionOutput: string): OpenCodeRelease {
  const major = /(?:^|[\sv])(\d+)\.\d+/.exec(versionOutput)?.[1];
  return major === "1" ? OPENCODE_1 : OPENCODE_2;
}
