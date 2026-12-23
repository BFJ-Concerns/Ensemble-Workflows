import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readlink, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";

import { WorktreeCreationError, WorktreeGitUnavailableError, WorktreePlacementRejectedError } from "./errors.js";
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
  /**
   * Make a worktree. `signal` aborts when the run ends: a creation still
   * under way then stops, takes away what it had made, and rejects. A
   * manager that ignores it is waited for, and `finish` is called on what it
   * resolves with.
   */
  create(baseCwd: string, options?: { signal?: AbortSignal }): Promise<IsolatedWorktree>;
  finish(worktree: IsolatedWorktree): Promise<IsolatedWorktreeRecord>;
}

interface RepositoryRoots {
  checkout: string;
  container: string;
}

/**
 * How long git may take over one step. A step that outlasts its limit fails
 * like any other git failure: a worktree not yet handed to a worker is
 * removed, and a finished one is kept in an unknown state.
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

  async create(baseCwd: string, options: { signal?: AbortSignal } = {}): Promise<IsolatedWorktree> {
    const { signal } = options;
    const repoRoots = await this.#gitRepoRoots(baseCwd);
    const name = this.#uniqueName();
    const branch = `ensemble-workflows/${name}`;
    const worktreePath = path.join(repoRoots.container, name);

    const startCommit = (await this.#git(repoRoots.checkout, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    if (signal?.aborted) {
      throw new WorktreeCreationError(`the worktree for ${baseCwd} was not made: the run ended first`, null);
    }

    await mkdir(repoRoots.container, { recursive: true });
    try {
      // A checkout can be long, and can prompt through a filter or hook of
      // the user's, so it stays within a terminal Ctrl-C's reach.
      await git(repoRoots.checkout, ["worktree", "add", "-b", branch, worktreePath, startCommit], {
        timeoutMs: this.#limits.checkoutMs,
        endsWithTerminalInterrupt: true,
        ...(signal === undefined ? {} : { signal })
      });
      if (signal?.aborted) throw new Error(`the run ended as git finished making the worktree ${worktreePath}`);
      // Read in the worktree: a hook may have committed there, and those
      // commits are the worker's starting point, not its work.
      const baseCommit = (await this.#git(worktreePath, ["rev-parse", "HEAD"])).trim();
      this.#worktreeRoots.set(worktreePath, repoRoots.checkout);
      return { path: worktreePath, branch, baseCommit };
    } catch (error) {
      if (error instanceof WorktreeGitUnavailableError) {
        await removeEmptyContainer(repoRoots.container);
        throw error;
      }
      const worktree = { path: worktreePath, branch, baseCommit: startCommit };
      const remains = await this.#discard(repoRoots, worktree);
      throw new WorktreeCreationError(
        error instanceof Error ? error.message : String(error),
        remains === null ? null : { worktree, remains },
        { cause: error }
      );
    }
  }

  /**
   * Take away a worktree no worker was given: its directory whatever it
   * holds, its registration, and its branch unless something moved that.
   * git keeps all three when it is stopped, or its `post-checkout` hook
   * fails, after the files are written out. Resolves null once none is
   * there, and otherwise with what remains and why.
   */
  async #discard({ checkout, container }: RepositoryRoots, { path: directory, branch, baseCommit }: IsolatedWorktree): Promise<string | null> {
    const ref = `refs/heads/${branch}`;
    const failures: string[] = [];
    const attempt = async (step: Promise<unknown>): Promise<void> => {
      await step.catch((error: unknown) => failures.push(error instanceof Error ? error.message : String(error)));
    };
    await endProcessesWorkingIn(directory);
    await attempt(rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    // Both fail where git had not got that far. What is there afterwards is
    // what counts, so a failure is only told beside something that remains.
    // Given twice, --force also covers the lock git holds while it is making one.
    await attempt(this.#git(checkout, ["worktree", "remove", "--force", "--force", directory]));
    await attempt(this.#git(checkout, ["update-ref", "--no-deref", "-d", ref, baseCommit]));

    // A read that fails has not shown the thing gone.
    const directoryThere = await lstat(directory).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT");
    const registered = await this.#git(checkout, ["worktree", "list", "--porcelain"]).then((list) =>
      list.split("\n").some((line) => line.startsWith("worktree ") && path.basename(line) === path.basename(directory)), () => true);
    const branchThere = await this.#git(checkout, ["for-each-ref", "--format=%(refname)", ref])
      .then((refs) => refs.trim().length > 0, () => true);
    await removeEmptyContainer(container);
    const remains = [
      ...(directoryThere ? [`the directory ${directory}`] : []),
      ...(registered ? [`git's registration of the worktree ${directory}`] : []),
      ...(branchThere ? [`the branch ${branch}`] : [])
    ];
    if (remains.length === 0) return null;
    return remains.join(", ") + (failures.length === 0 ? "" : ` (${failures.join("; ")})`);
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
    await removeEmptyContainer(path.dirname(worktree.path));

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

/**
 * When a removed worktree was the container's last, the empty directory goes
 * with it rather than persisting beside the user's repository. rmdir is
 * non-recursive by contract, so a container still holding siblings —
 * including one being created concurrently — fails ENOTEMPTY and is
 * kept; that atomicity is the concurrency safety, not a check-then-act.
 */
async function removeEmptyContainer(container: string): Promise<void> {
  try {
    await rmdir(container);
  } catch {
    // ENOTEMPTY (siblings remain) and ENOENT (already gone) are both fine
    // outcomes; container cleanup never fails a worker.
  }
}

/** How long a process left working in a worktree being discarded has to end after SIGTERM, and then after SIGKILL. */
const LEFTOVER_STOP_GRACE_MS = 2_000;
const LEFTOVER_KILL_CONFIRM_MS = 1_000;

/**
 * End what a stopped checkout left running in its worktree. A hook's own
 * children outlive git and the hook — an install it started, say — and would
 * write into the directory as it is removed. They are found by working
 * directory, since their parent is gone. The directory's name was generated
 * for this checkout and given to nobody else, so whatever works in it came
 * from the checkout. Bounded, and best-effort: what a survivor writes shows
 * in the check that follows the removal.
 */
async function endProcessesWorkingIn(directory: string): Promise<void> {
  const startedAt = Date.now();
  const signalled = new Set<string>();
  for (;;) {
    const pids = await processesWorkingIn(directory);
    const waited = Date.now() - startedAt;
    if (pids.length === 0 || waited > LEFTOVER_STOP_GRACE_MS + LEFTOVER_KILL_CONFIRM_MS) return;
    const signal = waited < LEFTOVER_STOP_GRACE_MS ? "SIGTERM" : "SIGKILL";
    for (const pid of pids) {
      if (signalled.has(`${signal} ${pid}`)) continue;
      signalled.add(`${signal} ${pid}`);
      try {
        process.kill(pid, signal);
      } catch {
        // It ended between the read and the signal: the state wanted.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The processes whose working directory is in `directory`; none where there is no `/proc` to read. */
async function processesWorkingIn(directory: string): Promise<number[]> {
  const names = await readdir("/proc").catch(() => []);
  const found = await Promise.all(names.filter((name) => /^\d+$/.test(name)).map(async (name) => {
    // Another user's process, or one that has just ended, cannot be read.
    const cwd = await readlink(`/proc/${name}/cwd`).catch(() => null);
    return cwd !== null && (cwd === directory || cwd.startsWith(`${directory}${path.sep}`)) ? [Number(name)] : [];
  }));
  return found.flat();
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
  options: Pick<LauncherCommandOptions, "timeoutMs" | "endsWithTerminalInterrupt" | "signal">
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
