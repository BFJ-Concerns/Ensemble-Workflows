import { readFileSync, readlinkSync } from "node:fs";
import path from "node:path";

let ignored: boolean | undefined;

/**
 * Whether the caller started this process with hangups ignored, as `nohup`
 * and a shell's `trap '' HUP` do. Such a caller has said the process is to
 * outlive its terminal.
 *
 * An ignored signal is inherited, but Node puts every signal's default back
 * before any script runs, so the process can no longer ask that of itself.
 * What the caller did still shows in three places, and any one is enough:
 *
 * - the shell's `_` variable, which bash and zsh set to the command they
 *   started, names `nohup`;
 * - the parent process, such as a script running under `nohup`, ignores
 *   hangups itself;
 * - stdin is a `/dev/null` open for writing alone, which `nohup` puts there in
 *   place of a terminal, whatever shell or command came in between.
 *
 * The launcher asks at startup, while its parent is still there to look at,
 * and that answer stands for the life of the process.
 */
export function callerIgnoresHangups(): boolean {
  return (ignored ??= path.basename(process.env._ ?? "") === "nohup" || parentIgnoresHangups() || stdinWasClosedByNohup());
}

function parentIgnoresHangups(): boolean {
  const status = readProcFile(`/proc/${process.ppid}/status`);
  const mask = /^SigIgn:\s*([0-9a-f]+)$/m.exec(status)?.[1];
  // Signal 1 is the mask's lowest bit.
  return mask !== undefined && (Number.parseInt(mask.slice(-1), 16) & 1) === 1;
}

function stdinWasClosedByNohup(): boolean {
  const flags = /^flags:\s*([0-7]+)$/m.exec(readProcFile("/proc/self/fdinfo/0"))?.[1];
  // The access mode is the flags' lowest two bits, and 1 is O_WRONLY.
  if (flags === undefined || (Number.parseInt(flags.slice(-1), 8) & 3) !== 1) return false;
  try {
    return readlinkSync("/proc/self/fd/0") === "/dev/null";
  } catch {
    return false;
  }
}

/** Empty where there is no such file: a system without `/proc`, or a process already gone. */
function readProcFile(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}
