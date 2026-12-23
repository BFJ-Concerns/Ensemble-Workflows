import { stripVTControlCharacters } from "node:util";

import { commandEnding, type StreamedCommandResult } from "./streamed-command.js";

/** What opencode 1 opens with where a configuration file stops it. */
const CONFIGURATION_FAULTS = [
  /^Config file at .+? is not valid JSON\(C\)/,
  /^Configuration is invalid at .+?(?=: |$)/
];

/**
 * Openings of what opencode writes on standard error that name what went
 * wrong and hold nothing a configuration says. Everything else is withheld:
 * opencode 1 prints a configuration file it cannot parse whole, keys
 * included, and quotes the values a setting refused (read on 1.19.6). Only
 * the first line is looked at, and only as far as the pattern reaches, so a
 * line quoted from a file is never taken for one of these.
 */
const SAFE_OPENINGS = [
  ...CONFIGURATION_FAULTS,
  // A system call that failed: `ENOTDIR: not a directory, mkdir '/home/a/.local/share/opencode'`.
  /^E[A-Z0-9]+: [a-z -]+, [a-z]+ '[^']+'/,
  // The same on opencode 2: `PlatformError: BadResource: FileSystem.makeDirectory (/home/a/.local/share/opencode/log)`.
  /^PlatformError: \w+: FileSystem\.\w+ \([^)]+\)/,
  /^Standalone server exited before reporting readiness/,
  /^HTTP \d{3}\b/
];

/** The part of opencode's standard error that is safe to show, or null. */
export function safeOpenCodeAccount(stderr: string): string | null {
  return openingOf(stderr, SAFE_OPENINGS);
}

/** opencode 1's word that a configuration file stopped it. It names the file and leaves out what opencode quotes from it. */
export function openCodeConfigurationFault(stderr: string): string | null {
  return openingOf(stderr, CONFIGURATION_FAULTS);
}

function openingOf(stderr: string, openings: readonly RegExp[]): string | null {
  const line = stripVTControlCharacters(stderr).trimStart().split(/\r?\n/, 1)[0]!.replace(/^Error: /, "");
  for (const opening of openings) {
    const account = opening.exec(line)?.[0];
    if (account !== undefined) return account;
  }
  return null;
}

/** An opencode command as the operator would type it. */
export function openCodeCommandLine(args: readonly string[]): string {
  return ["opencode", ...args].map((argument) => /^[\w@%+=:,./-]+$/.test(argument) ? argument : `'${argument}'`).join(" ");
}

/**
 * How one of opencode's own commands failed, for a refusal the operator
 * reads. `rerunIn` is the directory where the command, run by hand, would
 * meet the same configuration.
 */
export function openCodeCommandFailure(
  args: readonly string[], result: StreamedCommandResult, timeoutMs: number, rerunIn?: string
): string {
  const ending = `\`${openCodeCommandLine(args)}\` ${commandEnding(result, timeoutMs)}`;
  const account = safeOpenCodeAccount(result.stderr);
  if (account !== null) return `${ending}: ${account}`;
  if (result.stderr.trim().length === 0) return ending;
  return `${ending}. What it wrote on standard error is withheld, because it can quote the configuration, keys included` +
    (rerunIn === undefined ? "" : `; run the command in ${rerunIn} to read it`);
}
