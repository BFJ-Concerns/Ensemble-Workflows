import { constants } from "node:fs";
import { lstat, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile, type FileHandle } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";

import { captureProcessOwner, judgeOwnerGone } from "./process-owner-evidence.js";
import { LeanStartUnsupportedError } from "./errors.js";
import { isObject } from "./opencode-json.js";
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
  /** The `opencode.json` that `write` fills with the settings, at the directory's root. */
  configFile: string;
  /**
   * Writes the configuration in the two files opencode reads from the
   * directory and merges: the settings, and whatever can hold a credential.
   * The settings, permissions among them, outlive this process if it is
   * killed; the credentials do not (`writeUnnamed`). Where they cannot be
   * kept that way, the lean start is refused.
   */
  write(settings: JsonObject, credentials: JsonObject): Promise<void>;
  close(): Promise<void>;
}

/** A private directory for one launch, which a later launcher reclaims if this one is killed (`sweepAbandonedOpenCodeProfiles`). */
export async function createOpenCodePrivateDirectory(): Promise<{ directory: string; close(): Promise<void> }> {
  const owner = await captureProcessOwner("/proc", hostname());
  const directory = await mkdtemp(path.join(tmpdir(), LEAN_DIRECTORY_PREFIX));
  const close = (): Promise<void> => rm(directory, { recursive: true, force: true });
  try {
    await writeFile(path.join(directory, OWNER_FILENAME), JSON.stringify(owner), { mode: 0o600 });
  } catch (error) {
    await close();
    throw error;
  }
  return { directory, close };
}

export async function createOpenCodeLeanProfile(procRoot = "/proc"): Promise<OpenCodeLeanProfile> {
  const { directory, close: remove } = await createOpenCodePrivateDirectory();
  const configFile = path.join(directory, "opencode.json");
  let unnamed: FileHandle | undefined;
  const close = async (): Promise<void> => {
    await unnamed?.close();
    unnamed = undefined;
    await remove();
  };
  return {
    directory,
    configFile,
    write: async (settings, credentials) => {
      await writeFile(configFile, resolvedConfigText(settings), { mode: 0o600 });
      if (!Object.values(credentials).some((value) => isObject(value) && Object.keys(value).length > 0)) return;
      unnamed = await writeUnnamed(path.join(directory, "opencode.jsonc"), resolvedConfigText(credentials), procRoot);
    },
    close
  };
}

/**
 * Leaves at `file` a link to text that is in no directory: a file whose name
 * is removed before anything is written to it, held open by this process.
 * Same-user processes can read it through the link while the handle is open.
 * The text goes with the process, however that ends. A system that cannot
 * link to it is refused: a named file would outlive a killed launcher.
 */
async function writeUnnamed(file: string, text: string, procRoot: string): Promise<FileHandle> {
  const handle = await open(file, "wx+", 0o600);
  try {
    await rm(file);
    await handle.writeFile(text);
    await symlink(`${procRoot}/${process.pid}/fd/${handle.fd}`, file);
    if (await readFile(file, "utf8").catch(() => null) !== text) {
      throw new LeanStartUnsupportedError("opencode", "opencode's provider settings can hold a key, and this system has no " +
        "Linux `/proc` through which Ensemble could pass them without leaving the key on disk if it is killed");
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * The text of a configuration opencode has already resolved, its variable
 * references included. JSON escapes keep opencode from expanding a value
 * that happens to read as a reference.
 */
export function resolvedConfigText(config: JsonObject): string {
  return JSON.stringify(config).replace(/\{(?=(?:env|file):)/g, "\\u007b");
}
