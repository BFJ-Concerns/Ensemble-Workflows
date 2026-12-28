import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { agyHome, readAgyModelCalls, type AgyModelCalls } from "./agy-conversation-record.js";
import { AgyTurnGate, gateHook, type AgyGatePass, type AgyModelCall, type AgyTurnJudge } from "./agy-turn-gate.js";
import { AgySubstrateRefusedError, CapabilityStripUnsupportedError, EngineShutdownError } from "./errors.js";

import type { DischargedEnforcement, PreparedStrip, StrippableCapability } from "./capability-stripping.js";
import type { EngineAttemptFailure } from "./engines.js";
import type { CapturedProviderRequest } from "./provider-capture.js";

/** The agy tools through which a worker starts, instructs or manages another agent. */
const AGENT_TOOLS = ["invoke_subagent", "define_subagent", "manage_subagents", "send_message", "run_workflow", "swarm", "browser_subagent"] as const;

/**
 * The rest of agy 1.6.2's built-in tools, which an agent definition must
 * name to keep: one that names none gets a small read-only set. agy adds
 * the tools of the operator's MCP servers to these itself, and fails the
 * turn on a name it does not know.
 */
const KEPT_TOOLS = ["read_file", "run_command", "manage_task", "update_steps", "schedule", "write_file", "edit_file", "search_web", "ask_question"] as const;

/** Decided: 60 seconds to confirm a strip, whose few sessions take under a second each. The hook that waits on it waits longer (`agy-turn-gate.ts`). */
const DEFAULT_TIMEOUT_MS = 60_000;

/** A private directory agy loads beside the operator's own configuration (`--add-dir`), holding what a strip needs. */
export interface AgyCustomisation {
  directory: string;
  /** What loading it strips. */
  strip: readonly StrippableCapability[];
  /** The agent definition the worker runs as (`--agent`); null leaves agy's default agent. */
  agent: string | null;
  /**
   * A command agy lists once it has loaded the strip, and only then. agy
   * says nothing when it cannot load an agent and runs its default one
   * instead, so a worker that does not list this is not stripped.
   */
  marker: string;
}

/** The `agy acp` arguments that load a customisation, and any further workspaces. */
export function customisationArgs(customisation: AgyCustomisation | undefined, workspaces: readonly string[] = []): string[] {
  if (customisation === undefined) return [];
  return [
    ...(customisation.agent === null ? [] : ["--agent", customisation.agent]),
    ...[customisation.directory, ...workspaces].flatMap((directory) => ["--add-dir", directory])
  ];
}

/** An agy strip as prepared: what the dispatch loads, beside the enforcement the record states. */
export interface PreparedAgyStrip extends PreparedStrip {
  readonly engine: "agy";
  readonly customisation: AgyCustomisation;
  /** The guard one worker process runs under; null where nothing the strip removes can come back during a run. */
  guard(): Promise<AgyStripGuard | null>;
}

export function isPreparedAgyStrip(prepared: PreparedStrip | undefined): prepared is PreparedAgyStrip {
  return prepared?.engine === "agy" && "customisation" in prepared;
}

/** What agy shows a model on a session's first turn. */
export interface AgyPromptSurface {
  tools: string[];
  /** The `SKILL.md` directories listed for the model to read. */
  skillDirectories: string[];
  /** Whether the prompt has a skills section at all, so a listing worded another way is not read as empty. */
  listsSkills: boolean;
}

/**
 * Reads the surface from the requests agy sent a stand-in provider, or null
 * where none of them carries tools: agy also asks for a title, without any.
 */
export function agyPromptSurface(requests: readonly CapturedProviderRequest[]): AgyPromptSurface | null {
  for (const { body } of requests) {
    const { tools, systemInstruction } = (body ?? {}) as {
      tools?: { functionDeclarations?: { name?: unknown }[] }[];
      systemInstruction?: { parts?: { text?: unknown }[] };
    };
    if (!Array.isArray(tools)) continue;
    const names = tools.flatMap((tool) => tool.functionDeclarations ?? []).map(({ name }) => name).filter((name) => typeof name === "string");
    if (names.length === 0) continue;
    const system = (systemInstruction?.parts ?? []).map(({ text }) => (typeof text === "string" ? text : "")).join("\n");
    const section = /^<skills>$([\s\S]*?)^<\/skills>$/m.exec(system);
    return {
      tools: names,
      skillDirectories: [...(section?.[1] ?? "").matchAll(/^- .*? \((.+)\/SKILL\.md\):/gm)].map((match) => match[1]!),
      listsSkills: /^<skills>$/m.test(system)
    };
  }
  return null;
}

export interface AgySurfaceRequest {
  cwd: string;
  customisation: AgyCustomisation;
  /** Further directories the session works in. */
  workspaces: readonly string[];
  /** Variables agy is started with. */
  env: Record<string, string>;
  signal: AbortSignal;
}

/**
 * Opens a session whose model provider is a stand-in on this machine, sends
 * it one message, and returns what agy would have shown a model: null where
 * it asked none. No model is called. Rejects when `signal` aborts.
 */
export type AgySurfaceProbe = (request: AgySurfaceRequest) => Promise<AgyPromptSurface | null>;

/** One working directory's strip, shared by every dispatch there that asks for it. */
interface AgyStrip {
  requested: readonly StrippableCapability[];
  cwd: string;
  customisation: AgyCustomisation;
  /** Every skill directory name excluded so far, only ever added to; null where skills are not stripped. */
  excludedSkills: Set<string> | null;
}

/** What a guard tells the turn it watches. A check still running when that turn's watch ends tells it, and any later one, nothing. */
export interface AgyStripWatcher {
  /** agy is about to start a turn in the worker's own conversation, and waits for the guard's answer. */
  onTurnStart(): void;
  /** That turn stopped before its model was called, for agy to start again or the next message to take up. */
  onTurnStopped(): void;
  /** The turn was stopped: agy still offers what the strip removes, or could not be shown not to. */
  onRefused(failure: EngineAttemptFailure): void;
}

type StripEnforcement = Partial<Record<StrippableCapability, DischargedEnforcement>>;

/** How a turn agy replied to ended, for `AgyStripGuard.unproven`. */
export interface AgyRepliedTurn {
  /** Whether its reply would be taken as an answer. */
  answered: boolean;
  /** Whether agy reported usage for it, so a model was called. */
  metered: boolean;
}

/** How long agy's record may take to show a response agy has already replied with; agy 1.6.2 took milliseconds. */
const RECORD_MS = 1_000;

/**
 * Keeps one worker's `skills` strip true for as long as it runs. agy
 * gathers its skills and exclusions as each turn starts, its own automatic
 * turns included, then asks whether the turn may call its model
 * (`AgyTurnGate`). The guard looks at what agy lists at that moment and
 * excludes anything new. The turn goes on only if nothing was excluded
 * since it gathered; a stopped one starts again without the new skill, by
 * itself or on the next message (`leftStopped`).
 *
 * agy lets a turn go ahead when its hook does not run, and says nothing. So
 * an answer is taken only once agy's own record of the worker's conversation,
 * and of each agent it started, shows no model call but those the guard let
 * through (`unproven`).
 */
export class AgyStripGuard {
  #excluded: ReadonlySet<string>;
  #confirm: (workspaces: readonly string[]) => Promise<CapabilityStripUnsupportedError | null>;
  #enforcementOf: (excluded: Iterable<string>) => StripEnforcement;
  /** How many names were excluded when the worker started: the fewest any of its turns gathered under. */
  #excludedAtStart: number;
  /** The fewest names each conversation's next turn can have gathered under. */
  #gatheredUnder = new Map<string, number>();
  /** How many names were excluded for the last turn let through. */
  #ranUnder: number;
  /** For each conversation, how many steps it held as each model call let through began. */
  #passed = new Map<string, number[]>();
  /** Whether a call was found that the guard did not let through; it stays in the worker's conversation. */
  #broken = false;
  #pass: AgyGatePass | null = null;
  #watcher: AgyStripWatcher | null = null;
  /**
   * The worker's own conversation, how the last turn agy started in it since
   * the last message fared, and how many steps it held as the first turn let
   * through since then began: the message's answer is at that step or later.
   */
  #own: { conversation: string; lastTurn: "none" | "checking" | "stopped" | "ran"; from: number | null } | null = null;

  constructor(
    excluded: ReadonlySet<string>,
    confirm: (workspaces: readonly string[]) => Promise<CapabilityStripUnsupportedError | null>,
    enforcementOf: (excluded: Iterable<string>) => StripEnforcement
  ) {
    this.#excluded = excluded;
    this.#confirm = confirm;
    this.#enforcementOf = enforcementOf;
    this.#excludedAtStart = excluded.size;
    this.#ranUnder = excluded.size;
  }

  async open(gate: AgyTurnGate): Promise<this> {
    this.#pass = await gate.admit((call, gone) => this.#judge(call, gone));
    return this;
  }

  /** The variables the worker's agy is started with. */
  get env(): Record<string, string> {
    return this.#pass?.env ?? {};
  }

  /** How the strip has been enforced so far, naming every skill the worker's turns ran without; empty once one is known to have run unchecked. */
  get enforcement(): StripEnforcement {
    if (this.#broken) return {};
    // Names are only ever added, so the set's order is the order they were excluded in.
    return this.#enforcementOf([...this.#excluded].slice(0, this.#ranUnder));
  }

  /**
   * Whether a turn is known to have run unchecked. It stays in the worker's
   * conversation, so no later message of the worker can be answered.
   */
  get broken(): boolean {
    return this.#broken;
  }

  /** Notes that a message is about to be sent. */
  sending(conversation: string): void {
    this.#own = { conversation, lastTurn: "none", from: null };
    this.#gatheredUnder.set(conversation, this.#excluded.size);
  }

  /** Whether a turn agy is starting in the worker's own conversation still waits for the guard's answer. */
  get checking(): boolean {
    return this.#own?.lastTurn === "checking";
  }

  /**
   * Whether agy left the conversation at a turn the guard stopped. agy 1.6.2
   * starts a stopped automatic turn again by itself, except under a custom
   * agent, and never one that a message began. What the turn would have
   * answered is still in the conversation, for the next message to bring up.
   */
  get leftStopped(): boolean {
    return this.#own?.lastTurn === "stopped";
  }

  /** Whether the worker's model has been let see the last message. */
  get showedMessage(): boolean {
    return this.#own?.from != null;
  }

  watch(watcher: AgyStripWatcher | null): void {
    this.#watcher = watcher;
  }

  close(): void {
    this.#pass?.close();
  }

  /**
   * Why the worker's last message cannot be answered under the strip, or null
   * where every model call made for it was let through. `recordOf` gives the
   * path of a conversation's record. An unchecked call stays in the
   * conversation, so no later message of the worker is answered either.
   */
  async unproven(recordOf: (conversation: string) => string, { answered, metered }: AgyRepliedTurn): Promise<EngineAttemptFailure | null> {
    if (this.#own === null) return null;
    const { conversation, lastTurn } = this.#own;
    const unchecked = (): EngineAttemptFailure => {
      this.#broken = true;
      return uncheckedAnswer("agy called its model without running the hook that stops a turn listing a skill added during the run");
    };
    if (this.#broken || (lastTurn === "none" && (answered || metered))) return unchecked();
    let own: AgyModelCalls | null;
    try {
      own = await this.#ownCalls(recordOf(conversation), answered);
    } catch (error) {
      return unreadable(recordOf(conversation), error);
    }
    const ended = this.#answerEnd(own);
    // A `swarm` worker, which agy's reply does not wait for, can start a turn that is still running once agy has replied.
    const nextLetThrough = (after: number): boolean => this.#passed.get(conversation)?.some((steps) => steps > after) === true;
    if (answered && (ended === null || (own?.followedUp === true && !nextLetThrough(ended)))) {
      return uncheckedAnswer(`agy's record of the conversation (${recordOf(conversation)}) does not show the answer's model call, so nothing shows that the hook ran for it`);
    }
    const conversations = new Set([conversation, ...this.#passed.keys()]);
    // The set grows as it is read: an agent can start agents of its own.
    for (const each of conversations) {
      let calls = own;
      try {
        // An agent with no record beside the worker's own has called no model.
        if (each !== conversation) calls = await readAgyModelCalls(recordOf(each));
      } catch (error) {
        return unreadable(recordOf(each), error);
      }
      for (const response of calls?.responses ?? []) {
        if (this.#passed.get(each)?.some((steps) => response.after < steps && steps <= response.step) !== true) return unchecked();
      }
      for (const started of calls?.started ?? []) conversations.add(started);
    }
    return null;
  }

  /** The model calls of the worker's own conversation, waiting for an answer's to reach the record. */
  async #ownCalls(record: string, answered: boolean): Promise<AgyModelCalls | null> {
    const until = Date.now() + RECORD_MS;
    for (;;) {
      const calls = await readAgyModelCalls(record);
      if (!answered || (this.#answerEnd(calls) !== null && calls?.followedUp === false) || Date.now() >= until) return calls;
      await delay(20);
    }
  }

  /** The step of the response that ended the turn answering the last message, or null where a record of the worker's own conversation does not reach it. */
  #answerEnd(own: AgyModelCalls | null): number | null {
    const ended = own?.ended ?? null;
    const from = this.#own?.from ?? null;
    return ended !== null && from !== null && ended >= from ? ended : null;
  }

  async #judge({ conversation, invocation, steps, workspaces }: AgyModelCall, gone: AbortSignal): Promise<boolean> {
    // The turn was judged as it started, and its skills do not change within it.
    if (invocation > 0) return this.#letThrough(conversation, steps);
    const own = this.#own?.conversation === conversation ? this.#own : null;
    const watcher = this.#watcher;
    const tell = (news: (watcher: AgyStripWatcher) => void): void => {
      if (watcher !== null && watcher === this.#watcher) news(watcher);
    };
    const tellOwn = (lastTurn: "checking" | "stopped" | "ran", news?: (watcher: AgyStripWatcher) => void): void => {
      if (own === null) return;
      own.lastTurn = lastTurn;
      if (news !== undefined) tell(news);
    };
    tellOwn("checking", (turn) => turn.onTurnStart());
    const refuse = (failure: EngineAttemptFailure): false => {
      tell((turn) => turn.onRefused(failure));
      tellOwn("stopped", (turn) => turn.onTurnStopped());
      return false;
    };
    try {
      const refusal = await untilGone(this.#confirm(workspaces), gone);
      if (refusal !== null) return refuse(stillOffered(refusal));
    } catch (error) {
      if (!(error instanceof EngineShutdownError)) return refuse(uncompletedCheck(error));
      tellOwn("stopped", (turn) => turn.onTurnStopped());
      return false;
    }
    // agy may have started the conversation's next turn since it dropped this one.
    if (gone.aborted) {
      tellOwn("stopped", (turn) => turn.onTurnStopped());
      return false;
    }
    const excluded = this.#excluded.size;
    const clean = (this.#gatheredUnder.get(conversation) ?? this.#excludedAtStart) === excluded;
    this.#gatheredUnder.set(conversation, excluded);
    if (!clean) {
      tellOwn("stopped", (turn) => turn.onTurnStopped());
      return false;
    }
    this.#ranUnder = excluded;
    tellOwn("ran");
    if (own !== null) own.from ??= steps;
    return this.#letThrough(conversation, steps);
  }

  #letThrough(conversation: string, steps: number): true {
    this.#passed.set(conversation, [...this.#passed.get(conversation) ?? [], steps]);
    return true;
  }
}

/** Waits for `work`, or for the signal where that comes first, which gives null. */
async function untilGone<T>(work: Promise<T>, gone: AbortSignal): Promise<T | null> {
  const left = Promise.withResolvers<null>();
  const leave = (): void => left.resolve(null);
  if (gone.aborted) leave();
  gone.addEventListener("abort", leave, { once: true });
  try {
    return await Promise.race([work, left.promise]);
  } finally {
    gone.removeEventListener("abort", leave);
  }
}

export interface AgyStripPreparerOptions {
  probe: AgySurfaceProbe;
  /** The environment agy runs in, which says where its home is. */
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/**
 * Prepares what a stripped agy worker is dispatched with, through two
 * routes agy itself enforces.
 *
 * - `agents`: the worker runs as a custom agent whose tool list leaves out
 *   every tool in `AGENT_TOOLS`. The definition has no instructions of its
 *   own, and the operator's rules and MCP servers still load.
 * - `skills`: agy has no skill tool. It lists skills in the prompt for the
 *   model to read, so a `skills.json` excludes each one by its directory
 *   name. agy's exclusions take exact names only, and do not reach skills in
 *   its CLI's own directory or in plugins: a preparation that finds any still
 *   listed reports the strip as not holding.
 *
 * Each strip is confirmed on what agy sends a model before any worker
 * starts. The dispatches of one working directory and strip set share its
 * directory, and each confirms a `skills` strip again. agy can only exclude
 * a skill that exists, so the directory also carries a hook that puts every
 * turn agy starts to the worker's `AgyStripGuard`; a preparation fails
 * where agy does not stop a turn as the hook tells it to. Exclusions are
 * only ever added, so workers sharing them cannot undo each other's.
 *
 * A failed preparation is forgotten, so a later call prepares again.
 * `close()` removes the directories, so it runs once the workers using them
 * are gone.
 */
export class AgyStripPreparer {
  #options: AgyStripPreparerOptions;
  #strips = new Map<string, Promise<AgyStrip>>();
  #directories: string[] = [];
  #gate = new AgyTurnGate();
  /** Every look in flight, whose agy reads a strip's directory. */
  #looks = new Set<Promise<unknown>>();
  #abort = new AbortController();

  constructor(options: AgyStripPreparerOptions) {
    this.#options = options;
  }

  async prepare(requested: readonly StrippableCapability[], cwd: string): Promise<PreparedAgyStrip> {
    if (this.#abort.signal.aborted) throw new EngineShutdownError("agy");
    const requestedOnce = [...new Set(requested)].sort();
    const key = JSON.stringify([cwd, requestedOnce]);
    const made = this.#strips.get(key);
    let strip: AgyStrip;
    if (made === undefined) {
      const making = this.#make(requestedOnce, cwd);
      this.#strips.set(key, making);
      making.catch(() => this.#strips.delete(key));
      strip = await making;
    } else {
      strip = await made;
      // What a worker can call is fixed by its agent; only the skills agy lists change.
      if (strip.excludedSkills !== null) throwRefusal(await this.#confirm(strip));
    }
    const { excludedSkills, customisation } = strip;
    return {
      engine: "agy", requested: requestedOnce, enforcement: enforcementOf(customisation, excludedSkills), customisation,
      guard: async () => excludedSkills === null ? null :
        new AgyStripGuard(
          excludedSkills,
          (workspaces) => this.#confirm(strip, workspaces),
          (excluded) => enforcementOf(customisation, excluded)
        ).open(this.#gate)
    };
  }

  /** Ends every look in flight as the engine's shutdown, and refuses any later one. */
  abort(): void {
    this.#abort.abort();
  }

  async close(): Promise<void> {
    this.abort();
    await Promise.allSettled([...this.#strips.values(), ...this.#looks]);
    await this.#gate.close();
    await Promise.all(this.#directories.splice(0).map(removeSealed));
  }

  async #make(requested: readonly StrippableCapability[], cwd: string): Promise<AgyStrip> {
    const strip: AgyStrip = {
      requested, cwd,
      customisation: await this.#write(requested),
      excludedSkills: requested.includes("skills") ? new Set() : null
    };
    await Promise.all([this.#confirm(strip).then(throwRefusal), ...(strip.excludedSkills === null ? [] : [this.#proveStop(strip)])]);
    return strip;
  }

  /**
   * Looks at what agy sends a model under the strip, excludes each skill it
   * finds and looks again, until nothing was excluded since agy gathered
   * its skills; then gives the strip's refusal if anything it should have
   * removed is still there, or null. Rejects where that could not be told.
   */
  #confirm(strip: AgyStrip, workspaces: readonly string[] = []): Promise<CapabilityStripUnsupportedError | null> {
    const further = [...new Set(workspaces)].filter((directory) => directory !== strip.cwd && directory !== strip.customisation.directory);
    return this.#bounded(async (signal) => {
      for (;;) {
        const before = strip.excludedSkills?.size;
        const surface = await this.#look(strip, further, signal, async () => true);
        if (surface === null) throw unsupported(strip.requested, "agy sent no model request whose tools could be read");
        if (strip.excludedSkills !== null) await this.#exclude(strip.excludedSkills, surface, strip);
        // Another worker's look may have excluded what this one still lists.
        if (strip.excludedSkills?.size === before) return refusalOfWhatIsLeft(strip.requested, surface);
      }
    });
  }

  /** Shows that agy asks before a turn, and calls no model for one it is told to stop; refuses the strip otherwise. */
  #proveStop(strip: AgyStrip): Promise<void> {
    return this.#bounded(async (signal) => {
      let asked = false;
      const surface = await this.#look(strip, [], signal, async () => { asked = true; return false; });
      if (asked && surface === null) return;
      throw unsupported(["skills"], `agy did not ${asked ? "heed" : "run"} the hook that stops a turn listing a skill added during the run`);
    });
  }

  /** Runs looks within one bound, and says why where they fail. */
  async #bounded<T>(looks: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const timeoutMs = this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(timeoutMs)]);
    try {
      return await looks(signal);
    } catch (error) {
      if (this.#abort.signal.aborted) throw new EngineShutdownError("agy");
      if (error instanceof CapabilityStripUnsupportedError || error instanceof AgySubstrateRefusedError) throw error;
      const reason = signal.aborted ? `it did not answer within ${timeoutMs}ms` : error instanceof Error ? error.message : String(error);
      throw new AgySubstrateRefusedError(`agy's tools and skills could not be read for a stripped worker: ${reason}`, error instanceof Error ? error : undefined);
    }
  }

  async #look({ cwd, customisation }: AgyStrip, workspaces: readonly string[], signal: AbortSignal, judge: AgyTurnJudge): Promise<AgyPromptSurface | null> {
    const pass = await this.#gate.admit(judge);
    const look = this.#options.probe({ cwd, customisation, workspaces, env: pass.env, signal });
    this.#looks.add(look);
    try {
      return await look;
    } finally {
      this.#looks.delete(look);
      pass.close();
    }
  }

  /**
   * Excludes every skill the surface lists, by directory name, and all agy
   * ships with, since which of its own it offers can differ between the
   * probe's session and a signed-in one.
   */
  async #exclude(excluded: Set<string>, surface: AgyPromptSurface, { cwd, customisation }: AgyStrip): Promise<void> {
    const bundled = path.join(agyHome(this.#options.env, cwd), "builtin", "skills");
    const shipped = await readdir(bundled).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const found = [...surface.skillDirectories.map((directory) => path.basename(directory)), ...shipped].filter((name) => !excluded.has(name));
    if (found.length === 0) return;
    // Whole or not at all, and in one step with reading the set: a worker
    // may be reading the file, and another call may be adding to it.
    const manifest = path.join(customisation.directory, ".agents", "skills.json");
    writeFileSync(`${manifest}.next`, JSON.stringify({ exclude: [...excluded, ...found].sort() }));
    renameSync(`${manifest}.next`, manifest);
    for (const name of found) excluded.add(name);
  }

  async #write(strip: readonly StrippableCapability[]): Promise<AgyCustomisation> {
    const withoutAgents = strip.includes("agents");
    const withoutSkills = strip.includes("skills");
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-agy-strip-"));
    this.#directories.push(directory);
    const name = `ensemble-${randomUUID().slice(0, 8)}`;
    const marker = `${name}-loaded`;
    const root = path.join(directory, ".agents");
    // The agent definition names its marker, so the marker shows the agent
    // itself loaded; without an agent, it shows the directory did.
    const markerDirectory = withoutAgents ? path.join(directory, marker) : path.join(root, "skills", marker);
    await mkdir(path.join(root, "agents"), { recursive: true });
    await mkdir(markerDirectory, { recursive: true });
    await writeFile(path.join(markerDirectory, "SKILL.md"), frontmatter({
      name: marker, description: "Shows that this directory was loaded.", "disable-model-invocation": true
    }));
    if (withoutAgents) {
      await writeFile(path.join(root, "agents", `${name}.md`), frontmatter({
        name, description: "A worker without subagents.", tools: KEPT_TOOLS, subagent: false, skills: [markerDirectory]
      }));
    }
    if (withoutSkills) {
      const scriptPath = path.join(directory, "turn-gate.mjs");
      const { script, hooks } = gateHook(scriptPath);
      await writeFile(scriptPath, script);
      await writeFile(path.join(root, "hooks.json"), hooks);
    }
    await seal(directory);
    // Exclusions are written here as skills are found.
    if (withoutSkills) await chmod(root, 0o700);
    return { directory, strip, agent: withoutAgents ? name : null, marker };
  }
}

/** What a strip's record states; `excluded` is null where skills are not stripped. */
function enforcementOf(customisation: AgyCustomisation, excluded: Iterable<string> | null): StripEnforcement {
  return {
    ...(customisation.agent !== null ? {
      agents: {
        route: "config",
        detail: `agy custom agent whose built-in tools are ${KEPT_TOOLS.join(", ")}; no subagent tool among those agy sends a model`
      }
    } : {}),
    ...(excluded !== null ? {
      skills: {
        route: "config",
        detail: `agy skills.json excluding ${[...excluded].sort().join(", ")}; no skill listed in the prompt agy sends a model, checked again as each turn starts`
      }
    } : {})
  };
}

function throwRefusal(refusal: CapabilityStripUnsupportedError | null): void {
  if (refusal !== null) throw refusal;
}

function refusalOfWhatIsLeft(strip: readonly StrippableCapability[], surface: AgyPromptSurface): CapabilityStripUnsupportedError | null {
  const agentTools = surface.tools.filter((tool) => (AGENT_TOOLS as readonly string[]).includes(tool));
  if (strip.includes("agents") && agentTools.length > 0) {
    return unsupported(["agents"], `agy still offers ${agentTools.join(", ")} under an agent that does not list them`);
  }
  if (strip.includes("skills") && surface.listsSkills) {
    const left = surface.skillDirectories.length > 0 ? surface.skillDirectories.join(", ") : "skills this version of Ensemble cannot read";
    return unsupported(["skills"], `agy still lists ${left}: its exclusions do not reach skills in ~/.gemini/antigravity-cli/skills, ` +
      "~/.gemini/skills or a plugin, and do reach those in ~/.gemini/config/skills, ~/.agents/skills and the project");
  }
  return null;
}

function unsupported(strip: readonly StrippableCapability[], detail: string): CapabilityStripUnsupportedError {
  return new CapabilityStripUnsupportedError("agy", strip, detail);
}

/** What an attempt failed with where agy was seen, as one of its turns started, to offer what the strip removes. */
function stillOffered({ capabilities, detail }: CapabilityStripUnsupportedError): EngineAttemptFailure {
  return {
    kind: "agy-strip-refused",
    message: `the ${capabilities.map((capability) => JSON.stringify(capability)).join(" and ")} strip stopped holding while the agy worker ran, so its turn was stopped and no answer was taken from it: ${detail}`
  };
}

/** What an attempt failed with where that could not be told as one of agy's turns started. */
function uncompletedCheck(error: unknown): EngineAttemptFailure {
  const reason = error instanceof CapabilityStripUnsupportedError ? error.detail : error instanceof Error ? error.message : String(error);
  return {
    kind: "agy-strip-unread",
    message: "the strip could not be checked as a turn of the agy worker started, so the turn was stopped and no answer was taken from it: " + reason
  };
}

/** What an attempt failed with where its answer may rest on a turn the `skills` strip was not checked for. */
function uncheckedAnswer(detail: string): EngineAttemptFailure {
  return { kind: "agy-strip-unchecked", message: `the agy worker's answer was set aside, as its "skills" strip is not known to have held: ${detail}` };
}

function unreadable(record: string, error: unknown): EngineAttemptFailure {
  return uncheckedAnswer(`agy's record of a conversation (${record}) could not be read, so nothing shows that the hook ran for its model calls: ` +
    (error instanceof Error ? error.message : String(error)));
}

/** A definition with an empty body. JSON values are YAML, and quote any path. */
function frontmatter(fields: Record<string, unknown>): string {
  return `---\n${Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`).join("")}---\n`;
}

/**
 * Makes a directory's tree read-only. agy shows a worker an added directory
 * as one of its workspaces, and a file written there would be lost with it.
 */
async function seal(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await seal(path.join(directory, entry.name));
    else await chmod(path.join(directory, entry.name), 0o400);
  }
  await chmod(directory, 0o500);
}

async function removeSealed(directory: string): Promise<void> {
  const unseal = async (at: string): Promise<void> => {
    await chmod(at, 0o700);
    for (const entry of await readdir(at, { withFileTypes: true })) {
      if (entry.isDirectory()) await unseal(path.join(at, entry.name));
    }
  };
  await unseal(directory);
  await rm(directory, { recursive: true, force: true });
}
