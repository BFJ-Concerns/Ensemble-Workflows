import { lstat } from "node:fs/promises";
import path from "node:path";

import { agyHome, agyUserHome } from "./agy-conversation-record.js";
import { commandEnding, runStreamedCommand } from "./streamed-command.js";
import { DEFAULT_STOP_BOUNDS, type StopOutcome } from "./worker-scopes.js";

import type { EngineTranscriptArtifact } from "./types.js";

// Only the actual transcript returned by a worker can acknowledge a turn.
// No session id read back from an archive, update or tool participates.
const outstanding = new WeakMap<EngineTranscriptArtifact, () => Promise<void>>();

/** Called at the point the runtime can let go of the transcript's content. */
export function capturedAgyTranscript(transcript: EngineTranscriptArtifact): Promise<void> | undefined {
  const acknowledge = outstanding.get(transcript);
  if (acknowledge === undefined) return;
  outstanding.delete(transcript);
  return acknowledge();
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const AGY_STOP_UNCONFIRMED = "Ensemble could not confirm that the worker stopped";
const CLEAN_TIMEOUT_MS = 5_000;

/**
 * agy 1.6.4 saves even an unprompted session. A one-shot process stops
 * before its transcript is archived, a held one usually afterwards. The
 * last of those two events releases the conversation, including on a close
 * that raced a turn. A failed archive write leaves its turn outstanding.
 */
export class AgyConversation {
  #pending = 0;
  #stopped = false;
  #remove: () => Promise<void>;
  #warnUnconfirmed: () => void;

  private constructor(warnUnconfirmed: () => void, remove: () => Promise<void>) {
    this.#warnUnconfirmed = warnUnconfirmed;
    this.#remove = remove;
  }

  /** Only for the reply to this process's session/new. Check the file again before removing it. */
  static async opened(
    id: string, startedAt: number, file: string, cwd: string, env: NodeJS.ProcessEnv, warn: (reason: string, sessionId?: string) => void
  ): Promise<AgyConversation> {
    const unconfirmed = (sessionId?: string): void => warn(AGY_STOP_UNCONFIRMED, sessionId);
    const keep = (): AgyConversation => new AgyConversation(() => unconfirmed(),
      async () => warn("Ensemble could not confirm which conversation the worker created"));
    if (!SESSION_ID.test(id)) return keep();
    const database = path.join(agyHome(env, cwd), "conversations", id + ".db");
    const created = await lstat(database).catch(() => null);
    if (!created?.isFile() || Math.floor(created.birthtimeMs) <= startedAt) return keep();

    // A temporary worktree may be gone by settlement. Keep the worker's
    // home, even where HOME was relative to that worktree.
    const userHome = agyUserHome(env, cwd);
    const search = (env.PATH ?? "").split(path.delimiter).map(dir => path.resolve(cwd, dir)).join(path.delimiter);
    return new AgyConversation(() => unconfirmed(id), async () => {
      try {
        const current = await lstat(database);
        if (!current.isFile() || current.dev !== created.dev || current.ino !== created.ino || current.birthtimeMs !== created.birthtimeMs) {
          warn("The conversation file was replaced", id);
          return;
        }
        // The run's worker containment may already have closed. Give the
        // bounded cleanup command its own. Its output can contain titles.
        const result = await runStreamedCommand({
          file: file.includes("/") ? path.resolve(cwd, file) : file, args: ["conversations", "clean", "--yes", id],
          label: "agy conversations clean", cwd: userHome, env: { ...env, HOME: userHome, PATH: search },
          commands: undefined, signal: undefined, timeoutMs: CLEAN_TIMEOUT_MS, killGraceMs: DEFAULT_STOP_BOUNDS.stopGraceMs
        });
        if (result.exitCode !== 0) {
          warn(`agy conversations clean ${commandEnding(result, CLEAN_TIMEOUT_MS)}`, id);
        } else if (await lstat(database).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        }) !== null) {
          warn("agy left the conversation in its store", id);
        }
      } catch {
        warn("Ensemble could not confirm removal", id);
      }
    });
  }

  /** Reserve the transcript before the first await, so a racing close cannot remove the session. */
  startTurn(transcript: EngineTranscriptArtifact): void {
    this.#pending++;
    outstanding.set(transcript, async () => {
      this.#pending--;
      if (this.#stopped && this.#pending === 0) await this.#remove();
    });
  }

  async close(outcome: StopOutcome): Promise<void> {
    if (outcome.kind === "unconfirmed") {
      this.#warnUnconfirmed();
      return;
    }
    this.#stopped = true;
    if (this.#pending === 0) await this.#remove();
  }
}
