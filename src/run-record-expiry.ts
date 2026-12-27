import { mkdir, readdir, readFile, rename, rm, rmdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SENTINEL_FILENAME } from "./completion-sentinel.js";
import { judgeOwnerGone } from "./process-owner-evidence.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NAMESPACE_DIRECTORY = /^[0-9a-f]{24}$/;
/**
 * Where an expired record is moved, whole, before it is deleted: beside
 * the records and never among them, so no reader meets a half-deleted one,
 * and what an interrupted removal leaves is recognised by its place.
 */
const EXPIRED_DIRECTORY = ".expired";

export interface ExpireRunRecordsOptions {
  /** The record store's data home, as `resolveRunDirectory` takes it. */
  storeDir: string;
  retentionDays: number;
  /** Stops the sweep between records; the next sweep takes up what is left. */
  signal?: AbortSignal;
  procDir?: string;
  /** Judged-same-host boundary; defaults to this machine's hostname. */
  host?: string;
}

export interface RunRecordExpiry {
  /** Run directories removed from the store. */
  removed: number;
  /** The first thing that could not be removed or read, if any. */
  failure: { path: string; error: unknown } | null;
}

/**
 * Removes the run directories of the whole store whose run has finished and
 * which nothing has written to for the retention period. The last write to
 * a finished run's directory is its own ending (the seal, then the
 * sentinel) or, for a run that was killed, the later run that marked it
 * abandoned.
 *
 * Age alone never condemns a record: a run can wait on a hold for longer
 * than any period. It must also have ended on evidence (`runHasEnded`), and
 * one whose ending cannot be established is kept.
 *
 * Never rejects: housekeeping must not fail the run that performs it.
 */
export async function expireRunRecords(options: ExpireRunRecordsOptions): Promise<RunRecordExpiry> {
  const result: RunRecordExpiry = { removed: 0, failure: null };
  const cutoff = Date.now() - options.retentionDays * DAY_MS;
  const runsDir = path.join(options.storeDir, "runs");
  const recordsDir = path.join(runsDir, "cwd");
  const expiredDir = path.join(runsDir, EXPIRED_DIRECTORY);
  const stopped = (): boolean => options.signal?.aborted === true;
  // Another run may be sweeping the same store, so finding something
  // already gone is an ordinary outcome and not a failure.
  const attempt = async <T>(target: string, action: () => Promise<T>): Promise<T | null> => {
    try {
      return await action();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        result.failure ??= { path: target, error };
      }
      return null;
    }
  };
  const directoriesIn = async (directory: string): Promise<string[]> =>
    ((await attempt(directory, () => readdir(directory, { withFileTypes: true }))) ?? [])
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  const remove = async (directory: string): Promise<boolean> =>
    (await attempt(directory, async () => {
      await rm(directory, { recursive: true, force: true });
      return true;
    })) ?? false;

  for (const leftover of await directoriesIn(expiredDir)) {
    if (stopped()) return result;
    await remove(path.join(expiredDir, leftover));
  }

  for (const namespace of await directoriesIn(recordsDir)) {
    if (!NAMESPACE_DIRECTORY.test(namespace)) continue;
    const namespaceDir = path.join(recordsDir, namespace);
    let removedHere = 0;
    for (const run of await directoriesIn(namespaceDir)) {
      if (stopped()) return result;
      const runDir = path.join(namespaceDir, run);
      const lastWritten = await attempt(runDir, async () => (await stat(runDir)).mtimeMs);
      if (lastWritten === null || lastWritten >= cutoff || !(await runHasEnded(runDir, options))) continue;
      const condemned = path.join(expiredDir, `${namespace}-${run}`);
      const moved = await attempt(runDir, async () => {
        await mkdir(expiredDir, { recursive: true });
        await rename(runDir, condemned);
        return true;
      });
      if (moved === null) continue;
      removedHere += 1;
      if (await remove(condemned)) result.removed += 1;
    }
    if (removedHere > 0) {
      // Succeeds only for an emptied namespace; one still in use refuses.
      await rmdir(namespaceDir).catch(() => undefined);
    }
  }
  return result;
}

/**
 * Whether the run is over, on evidence: its launcher wrote the sentinel,
 * its manifest carries a terminal status, or the process that owned it is
 * provably gone. Anything else, including a directory with neither file
 * (a live run with recording off has only that) and a run on another host,
 * may still be open.
 */
async function runHasEnded(runDir: string, options: ExpireRunRecordsOptions): Promise<boolean> {
  try {
    if ((await stat(path.join(runDir, SENTINEL_FILENAME))).isFile()) return true;
  } catch {
    // No sentinel: the manifest decides.
  }
  try {
    const manifest = JSON.parse(await readFile(path.join(runDir, "manifest.json"), "utf8")) as {
      status?: unknown;
      owner?: unknown;
    };
    if (typeof manifest.status !== "string") return false;
    return manifest.status !== "in-progress" ||
      (await judgeOwnerGone(manifest.owner, options.procDir ?? "/proc", options.host ?? os.hostname())) !== null;
  } catch {
    return false;
  }
}
