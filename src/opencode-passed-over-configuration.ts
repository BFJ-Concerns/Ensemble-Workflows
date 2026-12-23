import { openCodeCommandLine } from "./opencode-command-failure.js";
import type { OpenCodeAnswer } from "./opencode-launch-config.js";

/**
 * opencode 2 carries on without a configuration file it cannot parse. No
 * command's output or exit code shows it: what the file defines is only
 * missing, and a worker then fails on its model. opencode names the file in
 * its server's log alone (read on 2.6.7).
 */

/** The command that has opencode 2 read the configuration a worker in `cwd` gets, with its server's log on standard error. */
export function configurationLogArguments(cwd: string): string[] {
  return ["--standalone", "--print-logs", "api", "get", configurationRequest(cwd)];
}

/** opencode 2's API path for the configuration a worker in `cwd` gets. */
export function configurationRequest(cwd: string): string {
  return `/api/config?${new URLSearchParams({ "location[directory]": cwd })}`;
}

/** opencode's warning on a whole document (`path=$`), where one setting it skips has a longer path. */
const REJECTED_DOCUMENT = /\bsource=("(?:[^"\\]|\\.)*"|\S+) path=\$ kind=\S+ action="rejected /;

/** The files a log says opencode rejected whole, each once. `OPENCODE_CONFIG_CONTENT` stands for the variable of that name. */
export function passedOverConfigurations(log: string): string[] {
  const sources = log.split(/\r?\n/).flatMap((line) => {
    const source = REJECTED_DOCUMENT.exec(line)?.[1];
    return source === undefined ? [] : [unquoted(source)];
  });
  return [...new Set(sources)];
}

function unquoted(value: string): string {
  if (!value.startsWith('"')) return value;
  try {
    return String(JSON.parse(value));
  } catch {
    return value;
  }
}

/** The files opencode passed over, or how the command that shows them failed, which leaves that unknown. */
export type PassedOverReading = { files: string[] } | { failure: string };

/** What `configurationLogArguments(cwd)` answered through `run`. */
export async function readPassedOver(
  cwd: string, run: (args: string[]) => Promise<OpenCodeAnswer>
): Promise<PassedOverReading> {
  const args = configurationLogArguments(cwd);
  try {
    const answer = await run(args);
    return "failure" in answer ? answer : { files: passedOverConfigurations(answer.stderr ?? "") };
  } catch (error) {
    // The worker has failed for want of its model already, and that failure stands.
    return { failure: `\`${openCodeCommandLine(args)}\` could not be run: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** What a reading adds to the failure of a worker that lacks its model, or null where opencode passed nothing over. */
export function passedOverAccount(reading: PassedOverReading): string | null {
  if ("failure" in reading) {
    return "Whether opencode passed over a configuration file it could not parse is not known, " +
      `because the command that shows it failed: ${reading.failure}`;
  }
  const { files } = reading;
  if (files.length === 0) return null;
  return `opencode could not parse ${files.join(" or ")} and carried on without what is defined there, ` +
    "which can include the model's provider; correct that configuration first";
}
