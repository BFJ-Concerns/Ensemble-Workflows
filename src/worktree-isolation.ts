import { randomUUID } from "node:crypto";
import { mkdir, rmdir, stat } from "node:fs/promises";
import path from "node:path";

import { WorktreeGitUnavailableError, WorktreePlacementRejectedError } from "./errors.js";
import { LauncherCommandError, runLauncherCommand, type LauncherCommandOptions } from "./launcher-command.js";

export interface IsolatedWorktree {
  path: string;
  branch: string;
  /** The commit the worktree branched from — the reference point for "did the worker commit anything?". */
  baseCommit: string;
}

/**
 * Where a finished worktree's work is, as finalisation found it:
 *
 * - `unchanged`: no commit and no uncommitted file; the worktree and its
 *   branch were removed.
 * - `uncommitted`: the work is only in the worktree's files — staged,
 *   unstaged or untracked — and the branch still points at the base commit.
 * - `committed`: the tip moved off the base commit and the files are clean,
 *   so tipCommit identifies all of the work.
 * - `committed-and-uncommitted`: the tip moved and files are left
 *   uncommitted, so tipCommit identifies only part of the work.
 * - `unknown`: finalisation failed, so none of the above was established.
 */
export type WorktreeState =
  | "unchanged"
  | "uncommitted"
  | "committed"
  | "committed-and-uncommitted"
  | "unknown";

/**
 * A finished worktree. `state` is the one field to branch on; `tipCommit`,
 * `changed` and `removed` follow from it, and the union admits no other
 * combination. `changed` is the retention signal: every state but
 * `unchanged` keeps the worktree and its branch, `unknown` included, since a
 * failed finalisation did not prove there was nothing to keep.
 */
export type IsolatedWorktreeRecord = Omit<IsolatedWorktree, "branch"> & { branch: string | null } & (
  | { state: "unchanged"; tipCommit: string; changed: false; removed: true }
  | {
      state: "uncommitted" | "committed" | "committed-and-uncommitted";
      tipCommit: string;
      changed: true;
      removed: false;
    }
  | { state: "unknown"; tipCommit: null; changed: true; removed: false }
);

/** The record of a worktree whose finalisation failed: kept, with nothing claimed about its contents. */
export function unknownWorktreeRecord(worktree: IsolatedWorktree): IsolatedWorktreeRecord {
  return { ...worktree, state: "unknown", tipCommit: null, changed: true, removed: false };
}

export interface WorktreeIsolationManager {
  create(baseCwd: string): Promise<IsolatedWorktree>;
  finish(worktree: IsolatedWorktree): Promise<IsolatedWorktreeRecord>;
}

interface RepositoryRoots {
  checkout: string;
  container: string;
}

/**
 * How long git may take over one step. A step that outlasts its limit fails
 * like any other git failure: a worktree not yet handed to a worker is not
 * opened, and a finished one is kept in an unknown state.
 */
export interface WorktreeGitLimits {
  /** `git worktree add`, which writes out the whole checkout and may run filters and hooks of the user's. */
  checkoutMs: number;
  /** Every other command: reads of the repository, and the removal of an unchanged worktree and its branch. */
  commandMs: number;
}

const DEFAULT_WORKTREE_GIT_LIMITS: WorktreeGitLimits = { checkoutMs: 60 * 60_000, commandMs: 2 * 60_000 };

export class GitWorktreeIsolationManager implements WorktreeIsolationManager {
  #limits: WorktreeGitLimits;
  #counter = 0;
  #repoRoots = new Map<string, Promise<RepositoryRoots>>();
  #worktreeRoots = new Map<string, string>();

  constructor(limits: Partial<WorktreeGitLimits> = {}) {
    this.#limits = { ...DEFAULT_WORKTREE_GIT_LIMITS, ...limits };
  }

  #git(cwd: string, args: string[]): Promise<string> {
    return git(cwd, args, { timeoutMs: this.#limits.commandMs });
  }

  async create(baseCwd: string): Promise<IsolatedWorktree> {
    const repoRoots = await this.#gitRepoRoots(baseCwd);
    const name = this.#uniqueName();
    const branch = `ensemble-workflows/${name}`;
    const worktreePath = path.join(repoRoots.container, name);

    await mkdir(path.dirname(worktreePath), { recursive: true });
    // A checkout can be long, and can prompt through a filter or hook of the
    // user's, so Ctrl-C still ends it; git removes what it had made.
    await git(repoRoots.checkout, ["worktree", "add", "-b", branch, worktreePath, "HEAD"], {
      timeoutMs: this.#limits.checkoutMs,
      endsWithTerminalInterrupt: true
    });
    const baseCommit = (await this.#git(worktreePath, ["rev-parse", "HEAD"])).trim();
    this.#worktreeRoots.set(worktreePath, repoRoots.checkout);

    return {
      path: worktreePath,
      branch,
      baseCommit
    };
  }

  async finish(worktree: IsolatedWorktree): Promise<IsolatedWorktreeRecord> {
    const status = await this.#git(worktree.path, ["status", "--porcelain=v1", "--untracked-files=all"]);
    // A worker that commits its work leaves a clean status but moves the branch
    // tip; either observation keeps the worktree, or `branch -D` below would
    // orphan the commits.
    const tip = (await this.#git(worktree.path, ["rev-parse", "HEAD"])).trim();
    const branch = (await this.#git(worktree.path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    const finalBranch = branch === "HEAD" ? null : branch;
    const state = inspectedState({
      committed: tip !== worktree.baseCommit,
      uncommitted: status.trim().length > 0
    });

    if (state !== "unchanged") {
      this.#worktreeRoots.delete(worktree.path);
      return {
        ...worktree,
        branch: finalBranch,
        state,
        tipCommit: tip,
        changed: true,
        removed: false
      };
    }

    const repoRoot = this.#worktreeRoots.get(worktree.path);
    if (repoRoot === undefined) {
      throw new Error(`worktree was not created by this manager: ${worktree.path}`);
    }
    // HEAD may have been detached or switched back to the base after commits
    // were made on the created branch. Keep that ref unless its entire history
    // is already reachable from the base, independently of the current HEAD.
    const createdRef = `refs/heads/${worktree.branch}`;
    const createdTip = (await this.#git(repoRoot, ["rev-parse", "--verify", createdRef])).trim();
    const extraCommits = (await this.#git(repoRoot, ["rev-list", "--count", `${worktree.baseCommit}..${createdTip}`])).trim();
    if (extraCommits !== "0") {
      throw new Error(`retaining worktree ${worktree.path}: branch ${worktree.branch} at ${createdTip} holds commits absent from base ${worktree.baseCommit}`);
    }
    await this.#git(repoRoot, ["worktree", "remove", worktree.path]);
    // Compare-and-delete also protects a ref moved after the inspection.
    await this.#git(repoRoot, ["update-ref", "--no-deref", "-d", createdRef, createdTip]);
    this.#worktreeRoots.delete(worktree.path);
    // When this was the container's last worktree, the empty directory goes
    // with it rather than persisting beside the user's repository. rmdir is
    // non-recursive by contract, so a container still holding siblings —
    // including one being created concurrently — fails ENOTEMPTY and is
    // kept; that atomicity is the concurrency safety, not a check-then-act.
    try {
      await rmdir(path.dirname(worktree.path));
    } catch {
      // ENOTEMPTY (siblings remain) and ENOENT (already gone) are both
      // fine outcomes; container cleanup never fails a finished worker.
    }

    return {
      ...worktree,
      state,
      tipCommit: tip,
      changed: false,
      removed: true
    };
  }

  async #gitRepoRoots(baseCwd: string): Promise<RepositoryRoots> {
    const resolvedCwd = path.resolve(baseCwd);
    let repoRoots = this.#repoRoots.get(resolvedCwd);
    if (repoRoots === undefined) {
      repoRoots = this.#resolveRepoRoots(resolvedCwd).catch((error: unknown) => {
        if (error instanceof WorktreeGitUnavailableError) throw error;
        // A git that gave no answer has not said this is no repository.
        if (error instanceof Error && error.cause instanceof LauncherCommandError && error.cause.cutShort) throw error;
        throw new WorktreePlacementRejectedError(resolvedCwd, {
          cause: error
        });
      });
      this.#repoRoots.set(resolvedCwd, repoRoots);
    }
    try {
      return await repoRoots;
    } catch (error) {
      this.#repoRoots.delete(resolvedCwd);
      throw error;
    }
  }

  async #resolveRepoRoots(cwd: string): Promise<RepositoryRoots> {
    const checkout = (await this.#git(cwd, ["rev-parse", "--show-toplevel"])).trim();
    const common = (await this.#git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
    // Address the main Git directory so config.worktree is read from there,
    // rather than from the linked checkout that happens to dispatch this call.
    const worktree = (await this.#git(cwd, ["--git-dir", common, "config", "--get", "--default", "", "core.worktree"])).trim();
    // Placement depends only on shared metadata, including when no main
    // checkout is recorded (bare repositories and separate git directories).
    // A .git directory places the container beside its parent;
    // other common directories place it beside the repository metadata.
    const root = worktree.length > 0 ? path.resolve(common, worktree)
      : path.basename(common) === ".git" ? path.dirname(common)
      : common;
    const container = path.join(path.dirname(root), `${path.basename(root)}.ensemble-workflows-worktrees`);
    return { checkout, container };
  }

  #uniqueName(): string {
    this.#counter += 1;
    return `${process.pid}-${Date.now()}-${this.#counter}-${randomUUID().slice(0, 8)}`;
  }
}

/** The state two successful reads establish: whether the tip moved, and whether files are left uncommitted. */
function inspectedState(observed: { committed: boolean; uncommitted: boolean }): Exclude<WorktreeState, "unknown"> {
  if (observed.committed) {
    return observed.uncommitted ? "committed-and-uncommitted" : "committed";
  }
  return observed.uncommitted ? "uncommitted" : "unchanged";
}

async function git(
  cwd: string,
  args: string[],
  options: Pick<LauncherCommandOptions, "timeoutMs" | "endsWithTerminalInterrupt">
): Promise<string> {
  try {
    const { stdout } = await runLauncherCommand("git", args, { cwd, maxOutputBytes: 10 * 1024 * 1024, ...options });
    return stdout;
  } catch (error) {
    // ENOENT can also mean the working directory vanished. Only name the
    // executable when the directory still exists.
    if (error instanceof Error && "code" in error && error.code === "ENOENT" &&
        await stat(cwd).then((info) => info.isDirectory(), () => false)) {
      throw new WorktreeGitUnavailableError({ cause: error });
    }
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${formatExecError(error)}`, {
      cause: error
    });
  }
}

function formatExecError(error: unknown): string {
  if (error instanceof LauncherCommandError) return error.account;
  return error instanceof Error ? error.message : String(error);
}
