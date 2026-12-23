import { spawn, type ChildProcessByStdio } from "node:child_process";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

/**
 * The start gate a command passes to be placed before it runs through: a shell that waits on
 * descriptor 3 for one line, closes it, and execs the command in place, so
 * the command keeps the shell's pid and nothing of the gate survives into
 * it. A gate that closes without that line ends the shell (status 125)
 * before the command ever runs.
 */
export const START_GATE = 'IFS= read -r go <&3 || exit 125; exec 3<&-; exec "$@"';

/** The descriptor of the unused socket a gated launcher command is given: its inode, one for every holder, tells whose they are. */
export const INHERITED_MARK = 4;

export interface LauncherCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** How long the command may run. One that outlasts it is ended and the call fails (see `STOP_GRACE_MS`). */
  timeoutMs: number;
  /** The most bytes either stream may carry; a command that writes more is ended and the call fails. */
  maxOutputBytes?: number;
  /**
   * Leave the command in the terminal's foreground group, where Ctrl-C ends
   * it and it may prompt on the terminal. For work a person may want to cut
   * short, never for a command whose answer the run's shutdown relies on.
   */
  endsWithTerminalInterrupt?: boolean;
  /** Aborting ends the command as passing a bound does (see `STOP_GRACE_MS`), and the call fails. */
  signal?: AbortSignal;
  /**
   * Called with the command's pid while it waits at `START_GATE`, before its
   * first instruction, and waited for: the moment to put it, and so all it
   * will ever start, in a cgroup. Must not reject. The command also holds a
   * socket at `INHERITED_MARK`, which what it starts holds too unless it
   * closes it.
   */
  beforeStart?: (pid: number) => Promise<void>;
}

/** Why a launcher command gave no result: it could not start, exited non-zero, was ended by a signal, or passed a bound. */
export class LauncherCommandError extends Error {
  /** The spawn failure's code (`ENOENT`), where the command never started. */
  readonly code: string | undefined;
  readonly stderr: string;
  /**
   * The command passed its time or output bound, or its caller's signal
   * aborted, and it was ended for that. It never gave its answer, so what it
   * asked for may have been done.
   */
  readonly cutShort: boolean;
  /**
   * The failure in the command's own words where it ended by itself and said
   * something, and otherwise the program and how it ended, without the
   * arguments `message` carries. A command cut short is always reported as
   * that, with anything it had said after it.
   */
  readonly account: string;

  constructor(
    message: string,
    stderr: string,
    options: { cause?: NodeJS.ErrnoException; cutShort?: boolean; summary?: string } = {}
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.code = options.cause?.code;
    this.stderr = stderr;
    this.cutShort = options.cutShort ?? false;
    const summary = options.summary ?? message;
    const said = stderr.trim();
    this.account = said.length === 0 ? summary : this.cutShort ? `${summary}: ${said}` : said;
  }
}

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * How a command that passed a bound, or whose caller aborted, is ended: SIGTERM, then SIGKILL
 * `STOP_GRACE_MS` later, then `KILL_CONFIRM_MS` for its exit to be seen. The
 * call therefore settles within `timeoutMs + STOP_GRACE_MS + KILL_CONFIRM_MS`
 * of the command's start, and within the two graces of an abort, whether or not the command dies: one in an
 * uninterruptible wait outlives even SIGKILL.
 */
const STOP_GRACE_MS = 2_000;
const KILL_CONFIRM_MS = 1_000;

/**
 * Run a short command of the launcher's own to its end — a question put to
 * systemd, a git read — and resolve with what it printed.
 *
 * The command leads a session of its own unless told otherwise. Ctrl-C at a terminal signals every
 * process in the foreground process group, not the launcher alone, and the
 * launcher absorbs repeated ones while it shuts down. A command sharing its
 * group would be killed by them, and its failure read as an answer: a worker
 * whose stop could not be confirmed, a worktree whose state is unknown.
 * `execFile` has no such option (it drops `detached`), hence this function.
 *
 * Nothing a person can press ends a stalled command there, so every command
 * has a time limit and the wait for one that passes it is bounded too. Only
 * the command's own process is signalled, as in `runOwnedCommand`.
 *
 * Rejects with `LauncherCommandError` on anything but exit status 0.
 */
export function runLauncherCommand(
  file: string,
  args: readonly string[],
  options: LauncherCommandOptions
): Promise<{ stdout: string; stderr: string }> {
  const { cwd, env, timeoutMs, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES, endsWithTerminalInterrupt = false, signal, beforeStart } = options;
  return new Promise((resolve, reject) => {
    const spawnOptions = {
      ...(cwd !== undefined ? { cwd } : {}),
      ...(env !== undefined ? { env } : {}),
      detached: !endsWithTerminalInterrupt
    };
    const child = beforeStart === undefined
      ? spawn(file, [...args], { ...spawnOptions, stdio: ["ignore", "pipe", "pipe"] })
      : spawn("/bin/sh", ["-c", START_GATE, "ensemble-gate", file, ...args], {
        ...spawnOptions, stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"]
      }) as ChildProcessByStdio<null, Readable, Readable>;
    if (beforeStart !== undefined && child.pid !== undefined) {
      const gate = child.stdio[3] as Writable;
      // Only the command's end of the mark matters. This one, left open, would
      // hold back `close` until every process holding the other had ended.
      child.stdio[INHERITED_MARK]?.destroy();
      // A command ended at the gate closes its end; its exit is the account.
      gate.on("error", () => undefined);
      void beforeStart(child.pid).then(() => gate.end("go\n"));
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let cutShort: string | null = null;
    const errorText = (): string => Buffer.concat(stderr).toString("utf8");
    const command = [file, ...args].join(" ");

    // One timer at a time: the time limit, then each step of ending the command.
    let timer: NodeJS.Timeout;
    const onAbort = (): void => cut("was stopped before it finished");
    const settled = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (ending: string): void => {
      settled();
      reject(new LauncherCommandError(`${command} ${ending}`, errorText(), {
        cutShort: cutShort !== null,
        summary: `${path.basename(file)} ${ending}`
      }));
    };
    const cut = (reason: string): void => {
      if (cutShort !== null) return;
      cutShort = reason;
      clearTimeout(timer);
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        timer = setTimeout(() => {
          // A process nothing can end must not hold the launcher open either.
          child.unref();
          fail(`${reason}, and outlived SIGKILL by ${KILL_CONFIRM_MS}ms`);
        }, KILL_CONFIRM_MS);
      }, STOP_GRACE_MS);
      child.kill("SIGTERM");
      // A descendant holding the other ends cannot hold the result back.
      child.stdout.destroy();
      child.stderr.destroy();
    };
    timer = setTimeout(() => cut(`did not finish within ${timeoutMs}ms`), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const collect = (into: Buffer[]) => {
      let bytes = 0;
      return (chunk: Buffer): void => {
        bytes += chunk.length;
        if (bytes > maxOutputBytes) {
          cut(`wrote more than ${maxOutputBytes} bytes`);
        } else {
          into.push(chunk);
        }
      };
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", (error) => {
      // A signal that could not be sent is reported here too; the timers
      // above still settle that call.
      if (child.pid !== undefined) return;
      settled();
      reject(new LauncherCommandError(error.message, errorText(), { cause: error }));
    });
    child.once("close", (code, signal) => {
      if (cutShort === null && code === 0) {
        settled();
        resolve({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: errorText() });
        return;
      }
      fail(cutShort ?? (signal !== null ? `was ended by ${signal}` : `exited with status ${code}`));
    });
  });
}
