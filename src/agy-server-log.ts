import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

/** The provider's error behind a failed model request, as agy reports it. */
export interface AgyReportedError {
  status: number;
  /** The name the provider gives it, such as `INVALID_ARGUMENT`, or agy's own `request failed` where the provider gives none. */
  name: string;
  /** What agy gives of the provider's response: its message, or the whole of one agy found no message in. */
  message: string;
}

/**
 * How agy's words give a provider's error: `INTERNAL (code 500): …`,
 * `request failed (code 502): …` or `request failed with empty body (code 500)`.
 * The name is the provider's own text, in any case and with any spacing.
 * Words with a colon first are read as a message that quotes an error.
 */
const REPORTED_ERROR = /^([^:]*?) \(code (\d{3})\)(?::(?:\s+|$)|$)/;

/**
 * The same in agy's log, where whatever stands before the status is the
 * name, a colon in it or not. A request that got no response is logged as
 * `request failed: …`.
 */
const LOGGED_ERROR = /^(?!request failed: )([\s\S]*?) \(code (\d{3})\)(?::(?:\s+|$)|$)/;

/**
 * What agy's log puts before that on its own connection to Google, the
 * message and all: `transport error (DeadlineExceeded, HTTP 504): <message>: `.
 */
const TRANSPORT_ERROR = /^transport error \([^()]*, HTTP (\d{3})\): [\s\S]*?(?=(?<=: )[^:]*? \(code \1\)(?::\s|$))/;

/** The error agy's words open with, or null where they open with none. */
export function agyReportedError(words: string): AgyReportedError | null {
  return readError(REPORTED_ERROR, words);
}

function readError(form: RegExp, words: string): AgyReportedError | null {
  const reported = form.exec(words);
  if (reported === null) return null;
  const [head, name = "", status] = reported;
  return { status: Number(status), name: name.trim(), message: words.slice(head.length) };
}

/** An entry for a turn whose model request failed, up to the next entry; agy cuts a line at 15,000 characters. */
const FAILED_TURN = /^E\d{4} [^\]\n]*\] generating and executing: ([\s\S]*?)(?=\n[IWEF]\d{4} \d\d:|(?![\s\S]))/gm;

/**
 * An attempt to renew an expired sign-in that failed, as agy 1.6.3 logs it.
 * One it calls a network error was never answered, and the sign-in may still
 * be good. Any other was refused, as in `token refresh failed: oauth2:
 * "invalid_grant" …`. agy answers both with `Authentication required`.
 */
const FAILED_RENEWAL = /^[IWEF]\d{4} [^\]\n]*\] (token refresh failed( due to network error)?: .*)$/gm;

/**
 * The log agy's server keeps, read for the error behind a notice and for
 * why a sign-in was not renewed. The notice
 * can leave out the provider's status and name: agy 1.6.3 gives only the
 * message of a JSON error that reaches it through a model gateway
 * (`AGY_LLM_GATEWAY_URL`), so a 500 and a 400 can read the same, and puts
 * words of its own in place of any 504. It logs both for every failed turn.
 * The entry is known by its place, as the turn's last, since its words can
 * differ from the notice's. The log is agy's own and undocumented, so one
 * that is absent or unreadable shows nothing.
 */
export class AgyServerLog {
  #directory: string;
  #pid: number | null;
  /** Where the turn's part of the log begins, in bytes. */
  #turnStart = 0;

  /** `home` is agy's own directory (`agyHome`), and `pid` its server's. */
  constructor(home: string, pid: number | null) {
    this.#directory = path.join(home, "log");
    this.#pid = pid;
  }

  /** Leaves what the log holds so far to the turns before this one. */
  async startTurn(): Promise<void> {
    try {
      const file = await this.#file();
      this.#turnStart = file === null ? 0 : (await stat(file)).size;
    } catch {
      this.#turnStart = 0;
    }
  }

  /** The provider's error that last failed the turn, or null where the log shows none. */
  async turnError(): Promise<AgyReportedError | null> {
    const words = [...(await this.#read()).matchAll(FAILED_TURN)].at(-1)?.[1];
    return words === undefined ? null : readError(LOGGED_ERROR, words.replace(TRANSPORT_ERROR, "").trim());
  }

  /**
   * agy's words for the network error that kept it from renewing its
   * sign-in, or null where its last failed renewal was refused or the log
   * shows none. Read from the server's start where no turn has begun.
   */
  async renewalNetworkError(): Promise<string | null> {
    const [, words, network] = [...(await this.#read()).matchAll(FAILED_RENEWAL)].at(-1) ?? [];
    return words === undefined || network === undefined ? null : words;
  }

  /** What the log holds since the turn began; empty where it cannot be read. */
  async #read(): Promise<string> {
    try {
      const file = await this.#file();
      return file === null ? "" : (await readFile(file)).subarray(this.#turnStart).toString("utf8");
    } catch {
      return "";
    }
  }

  /** The server's log, named `acp-server-<date>_<time>-<pid>.log`, or null where it has none. */
  async #file(): Promise<string | null> {
    if (this.#pid === null) return null;
    // A pid comes round again: the names sort by their time, and the last is this server's.
    const name = (await readdir(this.#directory))
      .filter((entry) => entry.startsWith("acp-server-") && entry.endsWith(`-${this.#pid}.log`)).sort().at(-1);
    return name === undefined ? null : path.join(this.#directory, name);
  }
}
