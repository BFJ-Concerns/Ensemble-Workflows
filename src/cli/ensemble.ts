#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { programNameFor, runEnsembleCli } from "../cli.js";
import { callerIgnoresHangups } from "../ignored-hangup.js";
import { outliveLostReader, readerIsGone } from "../lost-reader.js";
import { nodeVersionError } from "../node-version.js";

const isMain =
  process.argv[1] !== undefined &&
  realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url);

/**
 * Resolves once everything written to the stream so far has reached its
 * descriptor, or never can. A zero-length write's callback fires in order
 * behind the queued chunks. A pipe takes only what its reader leaves room for,
 * so a large result waits here for as long as the reader takes over it; a
 * reader that goes away ends the wait. False where the output was lost to
 * anything else.
 */
function flushed(stream: NodeJS.WriteStream): Promise<boolean> {
  return new Promise((resolve) => {
    stream.write("", (error?: NodeJS.ErrnoException | null) => {
      // A stream an earlier error destroyed was judged when that error came.
      resolve(error == null || error.code === "ERR_STREAM_DESTROYED" || readerIsGone(stream, error));
    });
  });
}

// Taken before a run puts its own in place of `process.exit`.
const exit = process.exit.bind(process);

/**
 * Ends the process with `exitCode` once its own output has reached the
 * descriptors. Nothing the script body left pending, such as a timer it
 * forgot or a handle it never closed, may hold the orchestrator's shell, or
 * let the opt-in `--timeout` announce a deadline it then fails to enforce.
 */
async function endProcess(exitCode: number): Promise<void> {
  process.exitCode = exitCode;
  const written = await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
  exit(written.every(Boolean) ? exitCode : 1);
}

if (isMain) {
  // Whoever reads the result or the log may stop, or be cut off, before the
  // run ends. Keep going and settle the records: its outcome is its own.
  outliveLostReader(process.stdout);
  outliveLostReader(process.stderr);
  // Node undid what the caller asked for, and ends the process on a hangup
  // until something listens for one.
  if (callerIgnoresHangups()) process.on("SIGHUP", () => undefined);

  const versionError = nodeVersionError();
  if (versionError !== null) {
    process.stderr.write(`${versionError}\n`);
    process.exitCode = 1;
  } else {
    const cwd = process.cwd();
    const exitCode = await runEnsembleCli(process.argv.slice(2), {
      cwd,
      programName: programNameFor(process.argv[1]),
      endProcess
    });
    // An invocation that started no run, such as a listing, ends here.
    await endProcess(exitCode);
  }
}
