import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { StopUnconfirmedError } from "./errors.js";
import { LauncherCommandError, runLauncherCommand } from "./launcher-command.js";
import { boundedEvidence } from "./operator-diagnosis.js";

/**
 * How a run groups its workers into systemd scopes: one scope per worker, or
 * one scope shared by every worker of the run. Codex workers are threads of
 * one app-server process, so in `worker` mode they share that process's
 * scope.
 */
export type WorkerScopeGrouping = "worker" | "run";

/**
 * How many times a placement offers its still-live processes to the
 * manager. Each further attempt answers one process exiting mid-placement.
 */
const PLACEMENT_ATTEMPTS = 3;

/** The group name every worker of a run shares under `run` grouping. */
export const RUN_SCOPE_GROUP = "run";

/**
 * The verdict on one placement. `placed` names the scope the processes now
 * sit in. `unavailable` is the fallback: no systemd user manager is
 * reachable, so the workers run where they were started — exactly as a
 * machine without systemd runs them. `refused` is a manager that answered
 * and would not place: the processes exited first, the unit could not be
 * created, the manager is closed. Placement never throws: a worker whose
 * scope could not be arranged is still a worker, and the caller records the
 * refusal rather than failing the dispatch.
 */
export type ScopePlacement =
  | { kind: "placed"; unit: string; pids: readonly number[] }
  | { kind: "unavailable" }
  | { kind: "refused"; reason: string };

/** The spawn options a launched command carries through unchanged: its streams, environment and working directory. */
export type LaunchOptions = Pick<SpawnOptions, "cwd" | "env" | "stdio">;

/**
 * The result of a stop. `stopped` is an observation, never an intention:
 * nothing the stop could reach was left running when it returned.
 * `unconfirmed` means the bound ran out with processes still there, or the
 * observation itself could not be made; `reason` says which, naming the
 * processes where they could be listed.
 */
export type StopOutcome = { kind: "stopped" } | { kind: "unconfirmed"; reason: string };

/**
 * The time a stop may take: SIGTERM to everything it reaches, `stopGraceMs`
 * for that to end, then SIGKILL and `confirmMs` for the end to be observed.
 * A stop settles within `stopGraceMs + confirmMs` plus the manager's own
 * round trips, each of which is bounded too, whatever the processes do.
 */
export interface StopBounds {
  stopGraceMs: number;
  confirmMs: number;
}

export const DEFAULT_STOP_BOUNDS: StopBounds = { stopGraceMs: 2_000, confirmMs: 3_000 };

/**
 * Places worker processes into systemd user scopes inside the slice that
 * holds the launcher's own cgroup, so that whatever box the launcher runs
 * in — a terminal pane's scope, a run slice an admission tool made — also
 * contains its workers, and an out-of-memory kill or a memory reading there
 * covers the run or the worker rather than an unrelated pane.
 *
 * Two routes, for the two ways a worker process comes to exist:
 *
 * - `place()` adopts processes that already run — a Claude session the
 *   per-user supervisor forked, named by the roster's `pid`; a Codex
 *   app-server this process spawned — into the named group's scope,
 *   creating the scope on the group's first placement and attaching to it
 *   after. Linux never moves memory already charged when a process changes
 *   cgroup, so a caller places as soon as it knows the pid.
 * - `launch()` starts a command that may itself start a long-lived process
 *   nobody here owns — any `claude` invocation can start the per-user
 *   supervisor — in a transient scope of its own, under the user manager's
 *   default slice and outside the launcher's box. A supervisor started
 *   inside the box would die with it, taking every Claude session on the
 *   machine; one started here outlives the command in a scope of its own.
 *   The command's streams, environment, working directory and exit status
 *   pass through unchanged. It leads a session of its own, with or without
 *   a manager, so a Ctrl-C at the launcher's terminal does not reach it:
 *   the command that stops a worker survives one pressed during shutdown,
 *   and only its caller cancels it.
 *
 * The manager owns every scope it created and nothing else: `stop()` ends
 * one of them and `close()` ends them all, and a scope `launch()` ran a
 * command in is never one of them, so teardown cannot reach the supervisor.
 * Ending a scope ends every process in it — a worker's descendant in a
 * session of its own, or reparented away from the worker, included — which
 * is what owning the scope means, and the end is confirmed from the scope's
 * own cgroup rather than assumed from a signal sent or a job queued.
 *
 * A worker's own command — a process the launcher spawns per attempt — is
 * not placed here directly: `CommandContainment` (contained-command.ts)
 * starts it inside ownership of its own before it can start anything — a
 * scope of its own, or under `run` grouping a subgroup of the run's scope
 * (scope-subgroup.ts), which this manager's stop of that scope also ends.
 */
export interface WorkerScopes {
  /** The slice that holds the launcher's cgroup, as discovered; null where none was found (the manager's default applies). */
  readonly slice: string | null;
  place(group: string, pids: readonly number[]): Promise<ScopePlacement>;
  launch(file: string, args: readonly string[], options: LaunchOptions): Promise<ChildProcess>;
  /**
   * End every process in the group's scope and confirm the scope empty,
   * within `bounds`. A placement for the group already under way finishes
   * first. A group this manager holds no scope for has nothing of the
   * manager's to stop, and reports `stopped`. A confirmed stop releases the
   * group; an unconfirmed one keeps it, so `close()` names it again. Never
   * rejects.
   */
  stop(group: string, bounds?: StopBounds): Promise<StopOutcome>;
  /**
   * Stop every scope this manager created and confirm each empty. Placements
   * are refused once close has begun; one already under way finishes first
   * and is stopped with the rest. Every stop is attempted, and the call
   * rejects with `StopUnconfirmedError` naming each scope it could not
   * confirm. Later calls share the first call's outcome.
   */
  close(): Promise<void>;
}

export interface SystemdWorkerScopesOptions {
  /** The slice new worker scopes are created in. Omitted, the user manager's default slice. */
  slice?: string | null;
  /**
   * Distinguishes this launcher's units from another's on the same manager.
   * Defaults to this process's pid: a scope outlives its launcher only while
   * its processes do, so a recycled pid meeting a leftover scope joins it.
   */
  label?: string;
  busctlBin?: string;
  systemdRunBin?: string;
  systemctlBin?: string;
  /** The environment the systemd clients run under — it must carry the bus address or runtime directory. Defaults to this process's. */
  env?: NodeJS.ProcessEnv;
  /** The proc filesystem a placed process's cgroup is confirmed from. Defaults to `/proc`. */
  procDir?: string;
  /** How long the manager may take to answer each call of a placement, and then to move its processes, before the placement is reported refused. */
  moveTimeoutMs?: number;
  /** The cgroup v2 mount a scope's emptiness is confirmed from. Defaults to `/sys/fs/cgroup`. */
  cgroupRoot?: string;
  /** The bounds `close()` stops each scope within. */
  stopBounds?: StopBounds;
}

/** The scope manager over a reachable systemd user manager, driven through its D-Bus API by `busctl` and by `systemd-run`. */
export class SystemdWorkerScopes implements WorkerScopes {
  readonly slice: string | null;

  #label: string;
  #busctlBin: string;
  #systemdRunBin: string;
  #systemctlBin: string;
  #env: NodeJS.ProcessEnv;
  #procDir: string;
  #moveTimeoutMs: number;
  #cgroupRoot: string;
  #stopBounds: StopBounds;
  /** The unit each group's processes are placed in now, by group. */
  #units = new Map<string, string>();
  /**
   * Units of each group that no placement joins again: ones the manager
   * failed, and ones it was asked to create without answering in time. They
   * stay owned — stopped by `stop()` and `close()` with the group's current
   * unit — because a process may still be in one, or be moved into one by a
   * request the manager acts on late.
   */
  #abandonedUnits = new Map<string, Set<string>>();
  /** How many scopes each group has had created, so a replacement for a failed one takes a fresh name. */
  #generations = new Map<string, number>();
  /** One placement at a time per group, so concurrent first placements create one scope rather than race for the name. */
  #groupTurns = new Map<string, Promise<unknown>>();
  #closed = false;
  #closing: Promise<void> | null = null;

  constructor(options: SystemdWorkerScopesOptions = {}) {
    this.slice = options.slice ?? null;
    this.#label = options.label ?? String(process.pid);
    this.#busctlBin = options.busctlBin ?? "busctl";
    this.#systemdRunBin = options.systemdRunBin ?? "systemd-run";
    this.#systemctlBin = options.systemctlBin ?? "systemctl";
    this.#env = options.env ?? process.env;
    this.#procDir = options.procDir ?? "/proc";
    this.#moveTimeoutMs = options.moveTimeoutMs ?? 5_000;
    this.#cgroupRoot = options.cgroupRoot ?? "/sys/fs/cgroup";
    this.#stopBounds = options.stopBounds ?? DEFAULT_STOP_BOUNDS;
  }

  /** The unit a group's processes are placed in: `ensemble-<label>-<group>.scope`, the group made unit-name safe. */
  unitFor(group: string): string {
    return `ensemble-${unitSafe(this.#label)}-${unitSafe(group)}.scope`;
  }

  async place(group: string, pids: readonly number[]): Promise<ScopePlacement> {
    if (this.#closed) {
      return { kind: "refused", reason: "the scope manager is closed" };
    }
    const turn = (this.#groupTurns.get(group) ?? Promise.resolve()).then(() => this.#placeInTurn(group, pids));
    this.#groupTurns.set(group, turn.catch(() => undefined));
    return turn;
  }

  async #placeInTurn(group: string, requested: readonly number[]): Promise<ScopePlacement> {
    if (this.#closed) {
      return { kind: "refused", reason: "the scope manager is closed" };
    }
    // A pid that exited between the caller's reading and this call makes
    // the manager refuse the whole list ("No such process"), so only live
    // processes are offered. One that exits after the check — refused by
    // the manager, or exiting while a new scope's job moves the list, which
    // fails the scope — is retried without, a bounded number of times.
    let unplaced = "the processes to place exited while being placed";
    for (let attempt = 0; attempt < PLACEMENT_ATTEMPTS; attempt += 1) {
      const pids = requested.filter(isLive);
      if (pids.length === 0) {
        return { kind: "refused", reason: "every process to place had already exited" };
      }
      const held = this.#units.get(group);
      const unit = held ?? this.#nextUnit(group);
      const outcome = held !== undefined ? await this.#attach(unit, pids, true) : await this.#start(unit, pids, true);
      if (outcome === null) {
        this.#units.set(group, unit);
        // Creating a scope is a job the manager runs after answering, so
        // the move is confirmed from the processes' own cgroup lines before
        // it is reported: a caller reading memory for the scope straight
        // after must find the processes already charged to it.
        if (!(await this.#moved(unit, pids))) {
          return { kind: "refused", reason: `the manager accepted ${unit} but its processes had not moved within ${this.#moveTimeoutMs}ms` };
        }
        // Processes that arrived do not make a scope: when a listed process
        // exits while the job moves the list, the manager fails the unit
        // with the processes that did arrive still inside it, and attaches
        // nothing to it after. A placement stands only on a unit the
        // manager reports active; a failed one is given up, and the next
        // attempt starts a scope of a new name around whatever still lives,
        // which moves those processes out of the failed one. The failed
        // unit stays owned until a stop confirms it empty. A state that
        // cannot be read leaves the placement unproven and the unit owned:
        // its processes did arrive, so close() still ends them.
        const state = await this.#activeState(unit);
        if (state.kind === "unreadable") {
          return { kind: "refused", reason: `the processes moved into ${unit} but its state could not be read: ${state.reason}` };
        }
        if (state.state === "active") {
          return { kind: "placed", unit, pids };
        }
        this.#units.delete(group);
        this.#abandon(group, unit);
        unplaced = `the manager left ${unit} ${state.state} after moving its processes`;
        continue;
      }
      if (held === undefined && outcome.unanswered) {
        this.#abandon(group, unit);
      }
      if (!outcome.unanswered && /No such process/.test(outcome.reason)) {
        unplaced = "the processes to place exited while being placed";
        continue;
      }
      return { kind: "refused", reason: outcome.reason };
    }
    return { kind: "refused", reason: unplaced };
  }

  /** Keep owning a unit that no later placement joins. */
  #abandon(group: string, unit: string): void {
    this.#abandonedUnits.set(group, (this.#abandonedUnits.get(group) ?? new Set<string>()).add(unit));
  }

  /**
   * The unit a group's next scope is created as: `unitFor(group)` the first
   * time, then that name with `:<generation>` before `.scope`. A scope the
   * manager failed keeps its name while processes remain in it, so its
   * replacement cannot take the same one; the colon is never part of a
   * group the launcher names, so a generation never meets another group.
   */
  #nextUnit(group: string): string {
    const generation = this.#generations.get(group) ?? 0;
    this.#generations.set(group, generation + 1);
    const unit = this.unitFor(group);
    return generation === 0 ? unit : `${unit.slice(0, -".scope".length)}:${generation}.scope`;
  }

  /** The unit's `ActiveState` as the manager reports it on the bus, or why it could not be read. */
  async #activeState(unit: string): Promise<{ kind: "read"; state: string } | { kind: "unreadable"; reason: string }> {
    try {
      const { stdout, stderr } = await runLauncherCommand(
        this.#busctlBin,
        ["--user", "--", "get-property", "org.freedesktop.systemd1", unitObjectPath(unit), "org.freedesktop.systemd1.Unit", "ActiveState"],
        { env: this.#env, timeoutMs: this.#moveTimeoutMs }
      );
      const state = /^s "([^"]*)"$/.exec(stdout.trim())?.[1];
      return state !== undefined
        ? { kind: "read", state }
        : { kind: "unreadable", reason: boundedEvidence(stderr.trim() || `unexpected answer: ${stdout.trim()}`) };
    } catch (error) {
      return { kind: "unreadable", reason: commandRefusal(error) };
    }
  }

  /**
   * Create the group's scope around these processes. A unit of that name
   * already loaded — a leftover of an earlier launcher with this label, or
   * a concurrent creation — is joined instead. Null on success; otherwise
   * the manager's refusal. Each route falls back to the other once: the
   * unit's state can change between the two calls, and a second flip is
   * reported rather than chased.
   */
  async #start(unit: string, pids: readonly number[], joinExisting: boolean): Promise<ManagerRefusal | null> {
    // Delegate=yes is what lets later processes join: the manager refuses
    // to migrate processes into a non-delegated unit, and a group gains
    // members after its first — a run's later workers, a Codex app-server
    // joining a run scope, a replacement session the supervisor restarted.
    const properties = [
      ["PIDs", "au", String(pids.length), ...pids.map(String)],
      ["Delegate", "b", "true"],
      ["CollectMode", "s", "inactive-or-failed"],
      ...(this.slice !== null ? [["Slice", "s", this.slice]] : [])
    ];
    const started = await this.#manager("StartTransientUnit", "ssa(sv)a(sa(sv))", [
      unit,
      "fail",
      String(properties.length),
      ...properties.flat(),
      "0"
    ], this.#moveTimeoutMs);
    if (started === null || !joinExisting || !/already loaded/.test(started.reason)) {
      return started;
    }
    return this.#attach(unit, pids, false);
  }

  /** Add processes to the group's existing scope; a scope that ended with its last process is created again. */
  async #attach(unit: string, pids: readonly number[], recreateGone: boolean): Promise<ManagerRefusal | null> {
    const attached = await this.#manager("AttachProcessesToUnit", "ssau", [unit, "/", String(pids.length), ...pids.map(String)], this.#moveTimeoutMs);
    if (attached === null || !recreateGone || !/not loaded/.test(attached.reason)) {
      return attached;
    }
    return this.#start(unit, pids, false);
  }

  /** Whether every listed process that is still alive sits in the unit, waited for up to the move timeout. */
  async #moved(unit: string, pids: readonly number[]): Promise<boolean> {
    const deadline = Date.now() + this.#moveTimeoutMs;
    for (;;) {
      const lines = await Promise.all(
        pids.map((pid) => readFile(path.join(this.#procDir, String(pid), "cgroup"), "utf8").catch(() => null))
      );
      if (lines.every((line) => line === null || line.trimEnd().endsWith(`/${unit}`))) {
        return true;
      }
      if (Date.now() >= deadline) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /**
   * The slice a launched command's scope goes in: the parent of the
   * launcher's own slice, so the command — and a supervisor it starts —
   * sits outside the box the launcher's slice draws, whether that box is
   * the slice itself or a scope inside it. A launcher in `agents-run1.slice`
   * launches into `agents.slice`; one in `agents.slice` or `app.slice`
   * launches into the user manager's root slice. A root-slice launcher also
   * launches into the root slice, in a scope separate from its own. Null
   * where the launcher's slice is unknown: the manager's default applies.
   */
  get launchSlice(): string | null {
    return this.slice === null ? null : parentSlice(this.slice);
  }

  async launch(file: string, args: readonly string[], options: LaunchOptions): Promise<ChildProcess> {
    // `--scope` runs the command as systemd-run's own child with the
    // caller's streams, environment and working directory, and exits with
    // the command's status; the command and everything it starts sit in a
    // fresh scope in `launchSlice`, outside the launcher's own slice.
    // `--collect` lets a scope that failed be garbage collected like one
    // that ended cleanly. The caller's options go through untouched —
    // systemd-run finds the bus from the same environment the command
    // runs under, and an environment the caller narrowed (a run's own
    // settings withheld from a child that can start the supervisor) must
    // stay narrowed.
    const slice = this.launchSlice;
    return spawn(
      this.#systemdRunBin,
      [
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        ...(slice !== null ? [`--slice=${slice}`] : []),
        `--description=ensemble: ${file} ${args[0] ?? ""}`.trimEnd(),
        "--",
        file,
        ...args
      ],
      { ...options, detached: true }
    );
  }

  stop(group: string, bounds: StopBounds = DEFAULT_STOP_BOUNDS): Promise<StopOutcome> {
    // A stop takes the group's turn like a placement, so it never reads a
    // scope a placement is still filling, and a placement queued behind it
    // creates the scope afresh rather than joining one being emptied.
    const turn = (this.#groupTurns.get(group) ?? Promise.resolve()).then(() => this.#stopInTurn(group, bounds));
    this.#groupTurns.set(group, turn);
    void turn.then(() => {
      // A group stopped for good leaves nothing behind: per-command groups
      // come and go through a run, and only a live group needs a turn kept.
      if (this.#groupTurns.get(group) === turn && this.#ownedUnits(group).length === 0) {
        this.#groupTurns.delete(group);
      }
    });
    return turn;
  }

  async #stopInTurn(group: string, bounds: StopBounds): Promise<StopOutcome> {
    const stops = await Promise.all(this.#ownedUnits(group).map(async (unit) => ({ unit, outcome: await this.#stopUnit(unit, bounds) })));
    const reasons: string[] = [];
    for (const { unit, outcome } of stops) {
      if (outcome.kind === "stopped") {
        this.#release(group, unit);
      } else {
        reasons.push(outcome.reason);
      }
    }
    return reasons.length === 0 ? { kind: "stopped" } : { kind: "unconfirmed", reason: reasons.join("; ") };
  }

  /** Every unit the manager owns for a group: the current one and any abandoned since. */
  #ownedUnits(group: string): string[] {
    const current = this.#units.get(group);
    return [...(current !== undefined ? [current] : []), ...(this.#abandonedUnits.get(group) ?? [])];
  }

  /** Give up ownership of a unit confirmed empty. */
  #release(group: string, unit: string): void {
    if (this.#units.get(group) === unit) {
      this.#units.delete(group);
    }
    const abandoned = this.#abandonedUnits.get(group);
    abandoned?.delete(unit);
    if (abandoned?.size === 0) {
      this.#abandonedUnits.delete(group);
    }
  }

  /**
   * Signal every process in a unit and wait, within the bounds, until its
   * cgroup reports nothing left. Emptiness is read from the cgroup itself —
   * `populated 0`, or the cgroup gone because the manager collected the
   * unit — never inferred from a signal having been sent or a job having
   * been queued. A unit the manager no longer has loaded holds no process;
   * a manager that cannot be asked leaves the stop unconfirmed. Never
   * rejects.
   */
  async #stopUnit(unit: string, bounds: StopBounds): Promise<StopOutcome> {
    const cgroup = await this.#controlGroup(unit, bounds.confirmMs);
    if (cgroup.kind === "unreadable") {
      return { kind: "unconfirmed", reason: `the manager did not report the processes of ${unit}: ${cgroup.reason}` };
    }
    if (cgroup.kind === "unloaded") {
      return { kind: "stopped" };
    }
    const directory = path.join(this.#cgroupRoot, cgroup.path);
    if (await cgroupEmpty(directory)) {
      return { kind: "stopped" };
    }
    // What the manager answers to a kill is not consulted: whether the unit
    // emptied is observed below, whatever the manager said.
    await this.#manager("KillUnit", "ssi", [unit, "all", "15"], bounds.stopGraceMs);
    if (await waitUntil(() => cgroupEmpty(directory), bounds.stopGraceMs)) {
      return { kind: "stopped" };
    }
    await this.#manager("KillUnit", "ssi", [unit, "all", "9"], bounds.confirmMs);
    if (await waitUntil(() => cgroupEmpty(directory), bounds.confirmMs)) {
      return { kind: "stopped" };
    }
    const procs = await readFile(path.join(directory, "cgroup.procs"), "utf8").catch(() => "");
    const left = procs.split(/\s+/).filter((entry) => entry.length > 0);
    return {
      kind: "unconfirmed",
      reason: `${left.length > 0 ? `pids ${left.join(", ")}` : "processes"} outlived SIGTERM by ${bounds.stopGraceMs}ms and SIGKILL by ${bounds.confirmMs}ms`
    };
  }

  /** The unit's cgroup path below the cgroup mount, as the manager reports it. */
  async #controlGroup(
    unit: string,
    timeoutMs: number
  ): Promise<{ kind: "loaded"; path: string } | { kind: "unloaded" } | { kind: "unreadable"; reason: string }> {
    try {
      const { stdout } = await runLauncherCommand(
        this.#systemctlBin,
        ["--user", "show", "--property=ControlGroup", "--value", unit],
        { env: this.#env, timeoutMs }
      );
      // A unit the manager does not have loaded answers with an empty
      // control group, as does one whose scope already ended.
      const reported = stdout.trim();
      return reported.length > 0 ? { kind: "loaded", path: reported } : { kind: "unloaded" };
    } catch (error) {
      return { kind: "unreadable", reason: commandRefusal(error) };
    }
  }

  close(): Promise<void> {
    this.#closing ??= this.#closeOnce();
    return this.#closing;
  }

  async #closeOnce(): Promise<void> {
    this.#closed = true;
    // A placement or stop already queued runs to its end before the units
    // are read: a placement accepted after the snapshot would otherwise
    // leave a scope nobody stops. Placements queued from here on are
    // refused above.
    await Promise.all([...this.#groupTurns.values()]);
    this.#groupTurns.clear();
    const owned = [...new Set([...this.#units.keys(), ...this.#abandonedUnits.keys()])].flatMap((group) =>
      this.#ownedUnits(group).map((unit) => ({ group, unit }))
    );
    const stops = await Promise.all(owned.map(async ({ group, unit }) => ({ group, unit, outcome: await this.#stopUnit(unit, this.#stopBounds) })));
    const unconfirmed: { owner: string; reason: string }[] = [];
    for (const { group, unit, outcome } of stops) {
      if (outcome.kind === "stopped") {
        this.#release(group, unit);
      } else {
        unconfirmed.push({ owner: unit, reason: outcome.reason });
      }
    }
    if (unconfirmed.length > 0) {
      throw new StopUnconfirmedError(unconfirmed);
    }
  }

  /**
   * One call on the manager object. Null when it succeeded; otherwise the
   * bounded text of its refusal. A call that outlives `timeoutMs` is
   * reported as refused and unanswered.
   */
  async #manager(method: string, signature: string, args: readonly string[], timeoutMs: number): Promise<ManagerRefusal | null> {
    try {
      await runLauncherCommand(
        this.#busctlBin,
        [
          "--user",
          "--",
          "call",
          "org.freedesktop.systemd1",
          "/org/freedesktop/systemd1",
          "org.freedesktop.systemd1.Manager",
          method,
          signature,
          ...args
        ],
        { env: this.#env, timeoutMs }
      );
      return null;
    } catch (error) {
      return { reason: commandRefusal(error), unanswered: error instanceof LauncherCommandError && error.cutShort };
    }
  }
}

/** Why a call on the manager did not succeed. */
interface ManagerRefusal {
  reason: string;
  /** The manager gave no answer in time, so it may yet do what it was asked. */
  unanswered: boolean;
}

/** The manager for a machine without a reachable systemd user manager: workers dispatch as they always have. */
export class NoWorkerScopes implements WorkerScopes {
  readonly slice = null;

  async place(): Promise<ScopePlacement> {
    return { kind: "unavailable" };
  }

  async launch(file: string, args: readonly string[], options: LaunchOptions): Promise<ChildProcess> {
    return spawn(file, [...args], { ...options, detached: true });
  }

  async stop(): Promise<StopOutcome> {
    return { kind: "stopped" };
  }

  async close(): Promise<void> {}
}

export interface CreateWorkerScopesOptions extends Omit<SystemdWorkerScopesOptions, "slice"> {
  /** The proc filesystem the launcher's own cgroup is read from. Defaults to `/proc`. */
  procDir?: string;
}

/**
 * The manager for this machine: the systemd one where the user manager
 * answers on the bus, in the slice that holds this process's cgroup; the
 * no-op one otherwise. Probing is one bus round trip and one file read, done
 * once here so every later placement is a plain call.
 */
export async function createWorkerScopes(options: CreateWorkerScopesOptions = {}): Promise<WorkerScopes> {
  const { procDir = "/proc", ...systemd } = options;
  const env = systemd.env ?? process.env;
  if (!(await userManagerAnswers(systemd.busctlBin ?? "busctl", env))) {
    return new NoWorkerScopes();
  }
  const cgroup = await readFile(path.join(procDir, "self", "cgroup"), "utf8").catch(() => "");
  return new SystemdWorkerScopes({ ...systemd, slice: containingSlice(cgroup) });
}

/**
 * The slice unit that holds a process, read from its `/proc/<pid>/cgroup`
 * line (cgroup v2: `0::/user.slice/user-1000.slice/user@1000.service/agents.slice/pane.scope`).
 * Only the part below the user manager's own service counts — the slices
 * above it belong to the system manager — and a process sitting directly
 * in the user manager belongs to its root slice, `-.slice`. Outside any
 * user manager the slice is unknown. A slice directory's name is its unit
 * name: `agents-run1.slice` lives under `agents.slice`. The nearest `.slice`
 * segment is the answer.
 */
export function containingSlice(cgroupFile: string): string | null {
  const line = cgroupFile.split("\n").find((entry) => entry.startsWith("0::"));
  if (line === undefined) {
    return null;
  }
  const segments = line.slice("0::".length).split("/").filter((segment) => segment.length > 0);
  const userManager = segments.findIndex((segment) => /^user@\d+\.service$/.test(segment));
  if (userManager === -1) {
    return null;
  }
  for (let index = segments.length - 1; index > userManager; index -= 1) {
    const segment = segments[index]!;
    if (segment.endsWith(".slice")) {
      return segment;
    }
  }
  return "-.slice";
}

/**
 * The slice a slice lives in, from systemd's naming: `agents-run1.slice`
 * lives in `agents.slice`, and a name with no dash lives in the root
 * slice, `-.slice`. The root slice remains its own launch destination.
 */
export function parentSlice(slice: string): string {
  if (slice === "-.slice") return slice;
  const name = slice.slice(0, -".slice".length);
  const dash = name.lastIndexOf("-");
  return dash === -1 ? "-.slice" : `${name.slice(0, dash)}.slice`;
}

/**
 * A process and every live descendant, read from the children lists the
 * proc filesystem keeps per thread — never from command lines. A caller
 * adopting a process the supervisor forked places the tree: helpers it
 * started before the placement (MCP servers, shells) are otherwise left in
 * the old cgroup, since a cgroup move takes one process at a time.
 */
export async function processTree(pid: number, procDir = "/proc"): Promise<number[]> {
  const seen = new Set<number>([pid]);
  const queue = [pid];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    const taskDir = path.join(procDir, String(parent), "task");
    const tasks = await readdir(taskDir).catch(() => []);
    for (const task of tasks) {
      const children = await readFile(path.join(taskDir, task, "children"), "utf8").catch(() => "");
      for (const child of children.split(/\s+/).filter((entry) => /^\d+$/.test(entry)).map(Number)) {
        if (!seen.has(child)) {
          seen.add(child);
          queue.push(child);
        }
      }
    }
  }
  return [...seen];
}

/** Whether the user manager answers on the bus: the one probe that decides between the systemd manager and the fallback. */
function userManagerAnswers(busctlBin: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  return runLauncherCommand(
    busctlBin,
    ["--user", "call", "org.freedesktop.systemd1", "/org/freedesktop/systemd1", "org.freedesktop.DBus.Peer", "Ping"],
    { env, timeoutMs: 5_000 }
  ).then(() => true, () => false);
}

/** Why a systemd client gave no answer: what it said on stderr, or how it ended. */
function commandRefusal(error: unknown): string {
  if (error instanceof LauncherCommandError) return boundedEvidence(error.account);
  return boundedEvidence(error instanceof Error ? error.message : String(error));
}

/**
 * Whether a cgroup holds no process, anywhere in its tree: `populated 0` in
 * its events file, or the cgroup gone. The kernel says it is gone with
 * `ENOENT` as the file is opened, and with `ENODEV` where the cgroup was
 * removed between the open and the read.
 */
export async function cgroupEmpty(directory: string): Promise<boolean> {
  try {
    return /^populated 0$/m.test(await readFile(path.join(directory, "cgroup.events"), "utf8"));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENODEV";
  }
}

/** Poll a condition until it holds or the bound passes; whether it held. */
export async function waitUntil(condition: () => boolean | Promise<boolean>, boundMs: number): Promise<boolean> {
  const deadline = Date.now() + boundMs;
  for (;;) {
    if (await condition()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Whether the current user can signal an existing process. */
export function isLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The manager's object path for a unit, as systemd escapes a bus label:
 * `/org/freedesktop/systemd1/unit/` and the name with every byte outside
 * `[A-Za-z0-9]`, and a leading digit, written `_xx`.
 */
export function unitObjectPath(unit: string): string {
  const escaped = [...Buffer.from(unit, "utf8")]
    .map((byte, index) => {
      const char = String.fromCharCode(byte);
      return /[A-Za-z]/.test(char) || (index > 0 && /[0-9]/.test(char)) ? char : `_${byte.toString(16).padStart(2, "0")}`;
    })
    .join("");
  return `/org/freedesktop/systemd1/unit/${escaped}`;
}

/** A unit-name-safe rendering of a label: systemd allows letters, digits and `:-_.\`; everything else becomes `_`, and the length is bounded. */
function unitSafe(text: string): string {
  return text.replace(/[^A-Za-z0-9:_.-]/g, "_").slice(0, 64);
}
