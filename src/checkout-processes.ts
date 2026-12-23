import { readdir, readFile, readlink } from "node:fs/promises";
import path from "node:path";

import { readProcessStartTicks } from "./process-owner-evidence.js";
import { createWorkerScopes, processTree, type WorkerScopes } from "./worker-scopes.js";

/** Set, to the worktree's generated name, on the git that makes a worktree, and so on every filter and hook it runs. */
const CHECKOUT_MARKER_VARIABLE = "ENSEMBLE_WORKTREE_CHECKOUT";

/** How long the processes have to end after SIGTERM, and then after SIGKILL. */
const STOP_GRACE_MS = 2_000;
const KILL_CONFIRM_MS = 1_000;
const RESCAN_MS = 25;

/** How often the tree of a git that has no scope is read while it runs. */
const FOLLOW_MS = 50;

/**
 * The scope manager checkouts share. It is apart from the run's own, which
 * ends every scope it holds when the run closes: what a hook started for a
 * checkout that succeeded is not the run's to end. This one is never closed,
 * and stops only the scope of a checkout that was given up.
 */
export function createCheckoutScopes(): Promise<WorkerScopes> {
  return createWorkerScopes({ label: `${process.pid}-checkout` });
}

/**
 * The processes one `git worktree add` started, for ending them once the
 * worktree is given up. A filter's or hook's own children outlive git and
 * the hook — an install it started, say — and one of them can write the
 * directory back after it was removed, from wherever it works.
 *
 * Where a systemd user manager answers, git is put in a scope of its own
 * before it starts, so everything it ever starts is in that scope, whatever
 * it does to its directory, environment, session or parent, and the scope's
 * end is confirmed from its cgroup. The rest is for a machine without one,
 * and for what a hook had some other service start.
 *
 * There, a process belongs to the checkout when its environment carries the marker,
 * which it keeps through a change of directory and the loss of its parent;
 * when it works in the worktree, whose name was generated for this checkout
 * and given to nobody else; or when its parent belongs. Once known, it stays
 * known by its pid and start time together, so a pid used again is not
 * mistaken for it, so git's tree is read again and again while git runs. One
 * that cleared its environment, left the directory and lost its parent
 * between two readings is not found.
 *
 * Nothing is found where there is no `/proc` to read.
 */
export class CheckoutProcesses {
  readonly #marker: string;
  readonly #directory: string;
  readonly #known = new Set<string>();
  readonly #name: string;
  readonly #scopes: WorkerScopes;
  #following: NodeJS.Timeout | undefined;
  #gitEnded = false;

  /** `directory` is the worktree's physical path, as the kernel names a working directory. */
  constructor(name: string, directory: string, scopes: WorkerScopes) {
    this.#name = name;
    this.#scopes = scopes;
    this.#marker = `${CHECKOUT_MARKER_VARIABLE}=${name}`;
    this.#directory = directory;
  }

  /** The environment that marks a command, and all it starts, as this checkout's. */
  static environment(name: string): NodeJS.ProcessEnv {
    return { ...process.env, [CHECKOUT_MARKER_VARIABLE]: name };
  }

  /** Take charge of a git that has not started yet: `runLauncherCommand`'s `beforeStart`. */
  async own(pid: number): Promise<void> {
    if ((await this.#scopes.place(this.#name, [pid])).kind === "placed" || this.#gitEnded) return;
    const read = async (): Promise<void> => {
      for (const member of await processTree(pid)) {
        const ticks = await readProcessStartTicks("/proc", member);
        if (ticks !== null) this.#known.add(`${member} ${ticks}`);
      }
      this.#following?.refresh();
    };
    this.#following = setTimeout(() => void read(), FOLLOW_MS);
  }

  /** Stop reading git's tree: git has ended. */
  unfollow(): void {
    this.#gitEnded = true;
    clearTimeout(this.#following);
    this.#following = undefined;
  }

  /** The checkout's processes still running, as far as they can be told outside its scope. Each one found is known from here on, whatever it does next. */
  async running(): Promise<number[]> {
    const names = await readdir("/proc").catch(() => []);
    const processes = (await Promise.all(names.filter((name) => /^\d+$/.test(name)).map((name) => this.#read(name))))
      .filter((found) => found !== null);
    const children = new Map<number, typeof processes>();
    for (const found of processes) children.set(found.parent, [...(children.get(found.parent) ?? []), found]);

    const belonging = new Set(processes.filter((found) => found.belongs || this.#known.has(found.identity)));
    // A set visits what is added while it is walked, so this reaches every descendant.
    for (const found of belonging) {
      this.#known.add(found.identity);
      for (const child of children.get(found.pid) ?? []) belonging.add(child);
    }
    return [...belonging].map((found) => found.pid);
  }

  /** End them all: SIGTERM, then SIGKILL. Resolves within bounds, with an account of any still running, or null. */
  async end(): Promise<string | null> {
    // The scope first: once it is empty, only what left it is there to find.
    const scope = await this.#scopes.stop(this.#name, { stopGraceMs: STOP_GRACE_MS, confirmMs: KILL_CONFIRM_MS });
    const outside = await this.#endFound();
    const accounts = [
      ...(scope.kind === "unconfirmed" ? [scope.reason] : []),
      ...(outside.length > 0 ? [`pids ${outside.join(", ")}`] : [])
    ];
    return accounts.length === 0 ? null : accounts.join("; ");
  }

  async #endFound(): Promise<number[]> {
    const startedAt = Date.now();
    const signalled = new Set<string>();
    for (;;) {
      const pids = await this.running();
      const waited = Date.now() - startedAt;
      if (pids.length === 0 || waited > STOP_GRACE_MS + KILL_CONFIRM_MS) return pids;
      const signal = waited < STOP_GRACE_MS ? "SIGTERM" : "SIGKILL";
      for (const pid of pids) {
        if (signalled.has(`${signal} ${pid}`)) continue;
        signalled.add(`${signal} ${pid}`);
        try {
          process.kill(pid, signal);
        } catch {
          // It has ended, or is not ours to signal and stays in the next scan.
        }
      }
      await new Promise((resolve) => setTimeout(resolve, RESCAN_MS));
    }
  }

  async #read(name: string): Promise<{ pid: number; parent: number; identity: string; belongs: boolean } | null> {
    const pid = Number(name);
    const stat = await readFile(`/proc/${name}/stat`, "utf8").catch(() => null);
    if (pid === process.pid || stat === null) return null;
    // After the parenthesised command: state, parent, and at index 19 the start time.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // A zombie runs nothing; it is only waiting to be reaped.
    if (fields[0] === "Z" || fields[0] === "X") return null;
    // Neither can be read of another user's process, nor of one that has just ended.
    const [environment, cwd] = await Promise.all([
      readFile(`/proc/${name}/environ`, "utf8").catch(() => ""),
      readlink(`/proc/${name}/cwd`).catch(() => "")
    ]);
    return {
      pid,
      parent: Number(fields[1]),
      identity: `${name} ${fields[19]}`,
      belongs: environment.split("\0").includes(this.#marker) ||
        cwd === this.#directory || cwd.startsWith(`${this.#directory}${path.sep}`)
    };
  }
}
