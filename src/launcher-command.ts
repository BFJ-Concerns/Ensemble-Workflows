import { spawn } from "node:child_process";

export interface LauncherCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Ends the command with SIGTERM once passed, and fails the call. Omitted or 0, the command runs unbounded. */
  timeoutMs?: number;
  /** The most bytes either stream may carry; a command that writes more is ended and the call fails. */
  maxOutputBytes?: number;
  /**
   * Leave the command in the terminal's foreground group, where Ctrl-C ends
   * it and it may prompt on the terminal. For work a person may want to cut
   * short, never for a command whose answer the run's shutdown relies on.
   */
  endsWithTerminalInterrupt?: boolean;
}

/** Why a launcher command gave no result: it could not start, exited non-zero, was ended by a signal, or passed a bound. */
export class LauncherCommandError extends Error {
  /** The spawn failure's code (`ENOENT`), where the command never started. */
  readonly code: string | undefined;
  readonly stderr: string;

  constructor(message: string, stderr: string, cause?: NodeJS.ErrnoException) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = new.target.name;
    this.code = cause?.code;
    this.stderr = stderr;
  }
}

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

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
 * Rejects with `LauncherCommandError` on anything but exit status 0.
 */
export function runLauncherCommand(
  file: string,
  args: readonly string[],
  options: LauncherCommandOptions = {}
): Promise<{ stdout: string; stderr: string }> {
  const { cwd, env, timeoutMs = 0, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES, endsWithTerminalInterrupt = false } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], {
      ...(cwd !== undefined ? { cwd } : {}),
      ...(env !== undefined ? { env } : {}),
      stdio: ["ignore", "pipe", "pipe"],
      detached: !endsWithTerminalInterrupt
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let cutShort: string | null = null;
    const errorText = (): string => Buffer.concat(stderr).toString("utf8");
    const command = [file, ...args].join(" ");

    const cut = (reason: string): void => {
      if (cutShort !== null) return;
      cutShort = reason;
      child.kill("SIGTERM");
      // A descendant holding the other ends cannot hold the result back.
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const timer = timeoutMs > 0 ? setTimeout(() => cut(`did not finish within ${timeoutMs}ms`), timeoutMs) : undefined;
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
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new LauncherCommandError(error.message, errorText(), error));
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (cutShort === null && code === 0) {
        resolve({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: errorText() });
        return;
      }
      const ending = cutShort ?? (signal !== null ? `was ended by ${signal}` : `exited with status ${code}`);
      reject(new LauncherCommandError(`${command} ${ending}`, errorText()));
    });
  });
}
