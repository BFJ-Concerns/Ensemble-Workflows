import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

import { AgentCwdRejectedError, PreSpawnAuthorError, WorktreeCreationError } from "./errors.js";
import { GitWorktreeIsolationManager } from "./worktree-isolation.js";

import type { AgentOptions } from "./types.js";
import type {
  IsolatedWorktree,
  IsolatedWorktreeRecord,
  WorktreeIsolationManager
} from "./worktree-isolation.js";

export interface AgentPlacement {
  cwd: string;
  worktree?: IsolatedWorktree;
}

export class AgentPlacementManager {
  readonly baseCwd: string;

  #worktreeManager: WorktreeIsolationManager;

  constructor(options: { baseCwd: string; worktreeManager?: WorktreeIsolationManager }) {
    this.baseCwd = path.resolve(options.baseCwd);
    this.#worktreeManager = options.worktreeManager ?? new GitWorktreeIsolationManager();
  }

  async assertUsableCwd(options: Pick<Partial<AgentOptions>, "cwd">): Promise<void> {
    const requestedCwd = resolveAgentCwd(this.baseCwd, options.cwd);
    await assertDirectory(requestedCwd, () => stat(requestedCwd));
  }

  assertUsableCwdSync(options: Pick<Partial<AgentOptions>, "cwd">): void {
    const requestedCwd = resolveAgentCwd(this.baseCwd, options.cwd);
    assertDirectory(requestedCwd, () => statSync(requestedCwd));
  }

  /**
   * Whatever stops a worktree being made leaves as a rejection raised before
   * a worker exists: git failing at a step before the checkout, and a
   * supplied manager's own error, are a `WorktreeCreationError` with nothing
   * known to be left behind.
   */
  async open(options: Pick<Partial<AgentOptions>, "cwd" | "isolation">, signal?: AbortSignal): Promise<AgentPlacement> {
    const requestedCwd = resolveAgentCwd(this.baseCwd, options.cwd);
    if (options.isolation !== "worktree") {
      return { cwd: requestedCwd };
    }

    let worktree: IsolatedWorktree;
    try {
      worktree = await this.#worktreeManager.create(requestedCwd, signal === undefined ? {} : { signal });
    } catch (error) {
      if (error instanceof PreSpawnAuthorError) throw error;
      throw new WorktreeCreationError(error instanceof Error ? error.message : String(error), null, { cause: error });
    }
    return { cwd: worktree.path, worktree };
  }

  async close(placement: AgentPlacement): Promise<IsolatedWorktreeRecord | null> {
    if (placement.worktree === undefined) {
      return null;
    }
    return this.#worktreeManager.finish(placement.worktree);
  }
}

export function resolveAgentCwd(baseCwd: string, requestedCwd: string | undefined): string {
  return path.resolve(baseCwd, requestedCwd ?? ".");
}

function assertDirectory(requestedCwd: string, read: () => { isDirectory(): boolean }): void;
function assertDirectory(requestedCwd: string, read: () => Promise<{ isDirectory(): boolean }>): Promise<void>;
function assertDirectory(
  requestedCwd: string,
  read: () => { isDirectory(): boolean } | Promise<{ isDirectory(): boolean }>
): void | Promise<void> {
  const reject = (cause?: unknown): never => {
    throw new AgentCwdRejectedError(`agent() cwd must be an existing directory: ${requestedCwd}`, { cause });
  };
  const check = (stats: { isDirectory(): boolean }): void => {
    if (!stats.isDirectory()) reject();
  };
  let result;
  try {
    result = read();
  } catch (error) {
    return reject(error);
  }
  if (result instanceof Promise) {
    return result.then(check, reject);
  }
  check(result);
}
