import { constants } from "node:fs";
import { lstat, mkdtemp, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";

import { captureProcessOwner, judgeOwnerGone } from "./process-owner-evidence.js";
import type { JsonObject } from "./types.js";

const LEAN_DIRECTORY_PREFIX = "ensemble-opencode-lean-";
const OWNER_FILENAME = "owner.json";

/** Reclaim private profiles whose launcher is provably gone. */
export async function sweepAbandonedOpenCodeProfiles(): Promise<void> {
  const uid = process.geteuid?.();
  if (uid === undefined) return;
  const root = tmpdir();
  const parent = await stat(root).catch(() => null);
  // The root's owner can rename any entry. Other users can do so only
  // when the root is writable and lacks the sticky bit.
  if (parent === null || (parent.uid !== uid && parent.uid !== 0) ||
      ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0)) return;
  const host = hostname();
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(LEAN_DIRECTORY_PREFIX)) continue;
    const directory = path.join(root, entry.name);
    try {
      const profile = await lstat(directory);
      if (!profile.isDirectory() || profile.uid !== uid || (profile.mode & 0o022) !== 0) continue;
      const recordPath = path.join(directory, OWNER_FILENAME);
      if (!(await lstat(recordPath)).isFile()) continue;
      const record = await open(recordPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let owner: unknown;
      try {
        if (!(await record.stat()).isFile()) continue;
        owner = JSON.parse(await record.readFile("utf8"));
      } finally {
        await record.close();
      }
      if (await judgeOwnerGone(owner, "/proc", host) === "owner-process-gone") {
        await rm(directory, { recursive: true, force: true });
      }
    } catch {
      // An unreadable owner may belong to a launcher still writing its record.
    }
  }
}

/** A lean worker's private configuration directory. */
export interface OpenCodeLeanProfile {
  directory: string;
  /** The `opencode.json` that `write` fills, at the directory's root. */
  configFile: string;
  write(config: JsonObject): Promise<void>;
  close(): Promise<void>;
}

export async function createOpenCodeLeanProfile(): Promise<OpenCodeLeanProfile> {
  const owner = await captureProcessOwner("/proc", hostname());
  const directory = await mkdtemp(path.join(tmpdir(), LEAN_DIRECTORY_PREFIX));
  const configFile = path.join(directory, "opencode.json");
  const close = () => rm(directory, { recursive: true, force: true });
  try {
    // Record ownership before any file that can contain credentials.
    await writeFile(path.join(directory, OWNER_FILENAME), JSON.stringify(owner), { mode: 0o600 });
  } catch (error) {
    await close();
    throw error;
  }
  return {
    directory,
    configFile,
    write: (config) => writeFile(configFile, resolvedConfigText(config), { mode: 0o600 }),
    close
  };
}

/**
 * The text of a configuration opencode has already resolved, its variable
 * references included. JSON escapes keep opencode from expanding a value
 * that happens to read as a reference.
 */
export function resolvedConfigText(config: JsonObject): string {
  return JSON.stringify(config).replace(/\{(?=(?:env|file):)/g, "\\u007b");
}
