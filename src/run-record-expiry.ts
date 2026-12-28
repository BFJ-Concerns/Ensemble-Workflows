import { mkdir, readdir, readFile, rename, rm, rmdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SENTINEL_FILENAME } from "./completion-sentinel.js";
import { abandonDeadRun } from "./run-record.js";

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
  /** The sweeping run, recorded in the manifest of each dead run it marks abandoned. */
  observer: { pid: number; runUuid: string };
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
 * than any period. Its files must also say it ended. A run found dead with
 * nothing yet saying so may have died a moment ago, so this sweep only marks
 * it abandoned, and that write starts its period. A run whose ending cannot
 * be established is kept.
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
  const unwrittenSinceCutoff = async (runDir: string): Promise<boolean> => {
    const lastWritten = await attempt(runDir, async () => (await stat(runDir)).mtimeMs);
    return lastWritten !== null && lastWritten < cutoff;
  };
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
      if (!(await unwrittenSinceCutoff(runDir))) continue;
      const state = await recordedState(runDir);
      if (state === "in-progress") {
        await attempt(runDir, () => abandonDeadRun(runDir, {
          procDir: options.procDir ?? "/proc",
          host: options.host ?? os.hostname(),
          observer: options.observer
        }));
      }
      // Asked again once the ending has been read: the run may have ended, or
      // another sweep marked it abandoned, since the first answer.
      if (state !== "ended" || !(await unwrittenSinceCutoff(runDir))) continue;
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
 * What a run's own files say of it: `ended` where its launcher wrote the
 * sentinel or its manifest carries a terminal status, `in-progress` where
 * the manifest says that, and `unknown` for anything else, such as a
 * directory with neither file (a live run with recording off has only that).
 */
async function recordedState(runDir: string): Promise<"ended" | "in-progress" | "unknown"> {
  try {
    if ((await stat(path.join(runDir, SENTINEL_FILENAME))).isFile()) return "ended";
  } catch {
    // No sentinel: the manifest decides.
  }
  try {
    const { status } = JSON.parse(await readFile(path.join(runDir, "manifest.json"), "utf8")) as { status?: unknown };
    if (typeof status !== "string") return "unknown";
    return status === "in-progress" ? "in-progress" : "ended";
  } catch {
    return "unknown";
  }
}
