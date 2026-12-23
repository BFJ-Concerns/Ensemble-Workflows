import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

/**
 * The status of the provider's reply, as agy writes it before the reply's
 * own words: `INTERNAL (code 500): …`, `request failed (code 502): …` or
 * `request failed with empty body (code 500)`.
 */
const REPORTED_STATUS = /^(?:[A-Z_]+|request failed(?: with empty body)?) \(code (\d{3})\)(?:: |$)/;

/** What agy's log says of a turn whose model request failed. */
const FAILED_TURN = "generating and executing: ";

/** The status at the head of agy's words, or null where they give none. */
export function agyReportedStatus(words: string): number | null {
  const status = REPORTED_STATUS.exec(words)?.[1];
  return status === undefined ? null : Number(status);
}

/**
 * The status behind a notice whose words leave it out, from the log agy's
 * server keeps, or null where the log does not show it. agy 1.6.3 gives the
 * bare message of a JSON error that reaches it through a model gateway
 * (`AGY_LLM_GATEWAY_URL`), so its notice of a 500 and of a 400 can be the
 * same, and logs the status beside the message:
 * `generating and executing: UNIMPLEMENTED (code 501): Internal server error`.
 * `home` is agy's own directory (`agyHome`) and `pid` the server's, whose
 * log is named `acp-server-<date>_<time>-<pid>.log`. The log is agy's own
 * and undocumented, so one that is absent or unreadable shows nothing.
 */
export async function agyLoggedStatus(home: string, pid: number, notice: string): Promise<number | null> {
  const directory = path.join(home, "log");
  let log: string;
  try {
    // A pid comes round again: the names sort by their time, and the last is this server's.
    const name = (await readdir(directory)).filter((entry) => entry.startsWith("acp-server-") && entry.endsWith(`-${pid}.log`)).sort().at(-1);
    if (name === undefined) return null;
    log = await readFile(path.join(directory, name), "utf8");
  } catch {
    return null;
  }
  const [message = ""] = notice.split("\n", 1);
  for (const line of log.split("\n").reverse()) {
    const at = line.indexOf(FAILED_TURN);
    if (at === -1) continue;
    const said = line.slice(at + FAILED_TURN.length).trimEnd();
    if (said.endsWith(`: ${message}`)) return agyReportedStatus(said);
  }
  return null;
}
