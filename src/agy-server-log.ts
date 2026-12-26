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

/** How Ensemble introduces an agy notice in an attempt failure's message. */
export const AGY_NOTICE_FAILURE_PREFIX = "agy reported a failure in place of an answer: ";

/** What an agy notice says, without its warning sign. */
export function agyNoticeWords(notice: string): string {
  return notice.trim().replace(/^⚠\s*/, "");
}

/** What an agy notice failure message says, without Ensemble's prefix or agy's warning sign; null for other messages. */
export function agyNoticeFailureWords(message: string): string | null {
  if (!message.startsWith(AGY_NOTICE_FAILURE_PREFIX)) return null;
  return agyNoticeWords(message.slice(AGY_NOTICE_FAILURE_PREFIX.length));
}

/**
 * How agy's words give a provider's error: `INTERNAL (code 500): …`,
 * `request failed (code 502): …` or `request failed with empty body (code 500)`.
 * The name is the provider's own text, in any case and with any spacing.
 * Words with a colon, parenthesis, quote or newline first are read as a
 * message that quotes or wraps an error.
 */
const REPORTED_ERROR = /^([^:()"'`\u201c\u201d\n]*?) \(code (\d{3})\)(?::(?:\s+|$)|$)/;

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
 * What agy 1.6.3 logs of renewing its stored sign-in: the sign-in it loaded,
 * and whether that has expired, then how each attempt to renew it failed. It
 * gives an attempt 15 seconds and moves on, and may log that attempt's own
 * failure only after it has answered the client, or never.
 */
const RENEWAL = /^[IWEF]\d{4} [^\]\n]*\] (?:keyringAuth: loaded token, .*\bexpired=(true|false)|(token refresh failed.*|keyringAuth: timed out after .*))$/gm;

/**
 * The failed renewals that leave the sign-in unjudged: a request that got no
 * answer (`due to network error`, or a bare `Post "…"` for a timeout, a proxy
 * that cannot get through or a certificate agy does not trust), one agy
 * stopped waiting for, and an answer that is not the token service's word on
 * the sign-in, such as a 5xx or a portal's page. The service refuses a
 * sign-in by an OAuth error code (`oauth2: "invalid_grant" …`).
 */
const UNJUDGED_RENEWAL =
  /^(?:keyringAuth: timed out |token refresh failed(?: due to network error: |: (?:Post "|oauth2: (?:cannot fetch token: (?!401\b)|cannot parse json: |"(?:temporarily_unavailable|server_error)"))))/;

/** What agy 1.6.4 logs where the machine's keyring gave it no answer in 5 seconds, and on every start in the hour after, when it reads its token file alone. */
const KEYRING_UNANSWERED = /^[IWEF]\d{4} [^\]\n]*\] (?:Keyring LoadStoredToken timed out after |Using file-based token storage because a keyring timeout was recorded )/m;

/**
 * The log agy's server keeps, read for the error behind a notice and for
 * why a sign-in was not renewed. The notice can leave out the provider's status and name: agy 1.6.3 gives only the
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
   * agy's words for its last failed renewal of its sign-in, where the
   * provider was out of reach or answered with an error; null where the
   * provider refused the sign-in or the log shows no renewal. Read from the
   * server's start where no turn has begun.
   */
  async renewalOutage(): Promise<string | null> {
    let expired = false;
    let failed: string | null = null;
    for (const [, loadedExpired, words] of (await this.#read()).matchAll(RENEWAL)) {
      if (loadedExpired !== undefined) expired = loadedExpired === "true";
      // agy gives up in the same words on a keyring that will not open, where it loaded no sign-in.
      else if (words !== undefined && (expired || words.startsWith("token refresh"))) failed = words;
    }
    return failed !== null && UNJUDGED_RENEWAL.test(failed) ? failed : null;
  }

  /** Whether agy could not read its sign-in from the machine's keyring for want of an answer, as from a locked one. */
  async keyringUnanswered(): Promise<boolean> {
    return KEYRING_UNANSWERED.test(await this.#read());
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
