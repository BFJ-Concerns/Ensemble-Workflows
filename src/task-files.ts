import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { temporaryDirectory } from "./engine-resources.js";
import { taskFilePointer } from "./worker-instructions.js";

import type { JsonObject } from "./types.js";

/**
 * A task too long for its engine to send whole, written to a file the
 * worker reads in its place. An engine whose messages are bounded (agy
 * shows a worker at most 192,000 bytes of one, zcode takes its prompt as
 * one command-line argument) sends the worker a message that names the
 * file where the task would stand; the message keeps everything else the
 * worker is given — its instructions, the turn's schema contract, a
 * retry's notice of the failure — so only the caller's own text moves.
 */
export interface TaskFile {
  path: string;
  /** The task's length in UTF-8 bytes. */
  bytes: number;
}

/** A message ready to send, and the file its task went to where it did not fit. */
export interface DeliverableMessage {
  message: string;
  taskFile: TaskFile | null;
}

const DIRECTORY_PREFIX = "ensemble-tasks-";
/** The characters `mkdtemp` appends to the directory's prefix. */
const DIRECTORY_SUFFIX_CHARACTERS = 6;
/** The hex digits of the task's SHA-256 a file's name keeps. */
const NAME_DIGEST_CHARACTERS = 16;

/** Where task files go by default: the launcher's temporary directory. */
function defaultTaskFileRoot(): string {
  return temporaryDirectory(process.env, process.cwd()).path;
}

function taskFileName(digest: string): string {
  return `task-${digest.slice(0, NAME_DIGEST_CHARACTERS)}.md`;
}

/**
 * A path as long as any task file this run's adapters write, for judging
 * before any worker spawns whether a message naming one fits an engine's
 * bound: the file does not exist yet, but its path's length follows from
 * the launcher's temporary directory and the fixed shape of the names
 * below it. The bound is judged again on each message as it is sent.
 */
export function taskFilePathOfLength(root: string = defaultTaskFileRoot()): string {
  return path.join(root, `${DIRECTORY_PREFIX}${"X".repeat(DIRECTORY_SUFFIX_CHARACTERS)}`, taskFileName("0".repeat(NAME_DIGEST_CHARACTERS)));
}

/**
 * One engine adapter's task files. The directory is made on the first
 * write, under the launcher's temporary directory (`TMPDIR`, then `TMP`,
 * `TEMP`, else `/tmp`), private to the user running Ensemble; each file is
 * named for its content, so a retry or a later turn with the same task
 * points at the file already written. Every worker runs as that user with
 * nothing restricting what it reads, so it can read the file wherever the
 * directory is. `close` removes the directory: the adapter closes at the
 * run's end, once its workers have stopped.
 */
export class TaskFiles {
  #root: () => string;
  #directory: Promise<string> | null = null;
  #written = new Map<string, Promise<TaskFile>>();
  #closed = false;

  constructor(root: () => string = defaultTaskFileRoot) {
    this.#root = root;
  }

  /** Writes the task to its file, once, and names the file. */
  write(task: string): Promise<TaskFile> {
    if (this.#closed) return Promise.reject(new Error("the run's task files were removed as the run ended"));
    const digest = createHash("sha256").update(task, "utf8").digest("hex");
    let written = this.#written.get(digest);
    if (written === undefined) {
      written = this.#writeFile(digest, task);
      this.#written.set(digest, written);
      // A failed write is tried again by whoever next needs the file.
      written.catch(() => this.#written.delete(digest));
    }
    return written;
  }

  async #writeFile(digest: string, task: string): Promise<TaskFile> {
    const directory = await this.#ensureDirectory();
    const file = path.join(directory, taskFileName(digest));
    try {
      await writeFile(file, task, { encoding: "utf8", mode: 0o600 });
    } catch (error) {
      throw new Error(`the task could not be written to ${file} for the worker to read: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    return { path: file, bytes: Buffer.byteLength(task, "utf8") };
  }

  #ensureDirectory(): Promise<string> {
    this.#directory ??= (async () => {
      const root = this.#root();
      try {
        // mkdtemp makes the directory 0700 under a name nobody else can predict.
        return await mkdtemp(path.join(root, DIRECTORY_PREFIX));
      } catch (error) {
        throw new Error(`no directory for task files could be made in ${root}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    })();
    // A failed make is tried again on the next write.
    this.#directory.catch(() => { this.#directory = null; });
    return this.#directory;
  }

  /** Removes every task file and the directory; a later write is refused. */
  async close(): Promise<void> {
    this.#closed = true;
    const directory = await this.#directory?.catch(() => null);
    if (directory !== null && directory !== undefined) await rm(directory, { recursive: true, force: true });
  }
}

/**
 * The message for one send: `assemble` given the task where the whole of
 * it fits the engine's bound, and given a pointer to the task's file where
 * it does not.
 */
export async function deliverableMessage(
  task: string,
  assemble: (task: string) => string,
  fits: (message: string) => boolean,
  files: TaskFiles
): Promise<DeliverableMessage> {
  const whole = assemble(task);
  if (fits(whole)) return { message: whole, taskFile: null };
  const taskFile = await files.write(task);
  return { message: assemble(taskFilePointer(taskFile.path)), taskFile };
}

/** How an attempt's diagnostics record a task that went to the worker as a file. */
export function taskFileDiagnostics(taskFile: TaskFile | null): JsonObject {
  return taskFile === null ? {} : { task_file: { path: taskFile.path, bytes: taskFile.bytes } };
}
