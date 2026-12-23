import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { agyHome } from "./agy-conversation-record.js";
import { AgyTurnGate, gateHook, type AgyGatePass, type AgyTurnJudge, type AgyTurnStart } from "./agy-turn-gate.js";
import { AgySubstrateRefusedError, CapabilityStripUnsupportedError, EngineShutdownError } from "./errors.js";

import type { DischargedEnforcement, PreparedStrip, StrippableCapability } from "./capability-stripping.js";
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

/** What a guard tells the turn it watches. */
export interface AgyStripWatcher {
  /** agy is about to start a turn in the worker's own conversation, and waits for the guard's answer. */
  onTurnStart(): void;
  /** The guard stopped that turn, for agy to start again or the next message to take up. */
  onTurnStopped(): void;
  /** The strip can no longer be delivered: agy lists a skill it cannot hide, or could not be read. */
  onRefused(error: Error): void;
}

/**
 * Keeps one worker's `skills` strip true for as long as it runs. agy
 * gathers its skills and exclusions as each turn starts, its own automatic
 * turns included, then asks whether the turn may call its model
 * (`AgyTurnGate`). The guard looks at what agy lists at that moment and
 * excludes anything new. The turn goes on only if nothing was excluded
 * since it gathered; a stopped one starts again without the new skill, by
 * itself or on the next message (`leftStopped`).
 */
export class AgyStripGuard {
  #excluded: ReadonlySet<string>;
  #confirm: (workspaces: readonly string[]) => Promise<void>;
  /** How many names were excluded when the worker started: the fewest any of its turns gathered under. */
  #excludedAtStart: number;
  /** The fewest names each conversation's next turn can have gathered under. */
  #gatheredUnder = new Map<string, number>();
  #pass: AgyGatePass | null = null;
  #watcher: AgyStripWatcher | null = null;
  /** The worker's own conversation, and how the last turn agy started in it since the last message fared. */
  #own: { conversation: string; lastTurn: "none" | "stopped" | "ran" } | null = null;

  constructor(excluded: ReadonlySet<string>, confirm: (workspaces: readonly string[]) => Promise<void>) {
    this.#excluded = excluded;
    this.#confirm = confirm;
    this.#excludedAtStart = excluded.size;
  }

  async open(gate: AgyTurnGate): Promise<this> {
    this.#pass = await gate.admit((start) => this.#judge(start));
    return this;
  }

  /** The variables the worker's agy is started with. */
  get env(): Record<string, string> {
    return this.#pass?.env ?? {};
  }

  /** Notes that a message is about to be sent. */
  sending(conversation: string): void {
    this.#own = { conversation, lastTurn: "none" };
    this.#gatheredUnder.set(conversation, this.#excluded.size);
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

  /** Whether agy started no turn it put to the guard since the last message. */
  get unasked(): boolean {
    return this.#own?.lastTurn === "none";
  }

  watch(watcher: AgyStripWatcher | null): void {
    this.#watcher = watcher;
  }

  close(): void {
    this.#pass?.close();
  }

  async #judge({ conversation, workspaces }: AgyTurnStart): Promise<boolean> {
    const own = this.#own?.conversation === conversation ? this.#own : null;
    if (own !== null) this.#watcher?.onTurnStart();
    try {
      await this.#confirm(workspaces);
    } catch (error) {
      if (!(error instanceof EngineShutdownError)) this.#watcher?.onRefused(error as Error);
      throw error;
    }
    const excluded = this.#excluded.size;
    const clean = (this.#gatheredUnder.get(conversation) ?? this.#excludedAtStart) === excluded;
    this.#gatheredUnder.set(conversation, excluded);
    if (own !== null) own.lastTurn = clean ? "ran" : "stopped";
    if (own !== null && !clean) this.#watcher?.onTurnStopped();
    return clean;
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
 *   listed refuses the worker.
 *
 * Each strip is confirmed on what agy sends a model before any worker
 * starts. The dispatches of one working directory and strip set share its
 * directory, and each confirms a `skills` strip again. agy can only exclude
 * a skill that exists, so the directory also carries a hook that puts every
 * turn agy starts to the worker's `AgyStripGuard`; a preparation refuses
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
      if (strip.excludedSkills !== null) await this.#confirm(strip);
    }
    const { excludedSkills, customisation } = strip;
    return {
      engine: "agy", requested: requestedOnce, enforcement: enforcementOf(strip), customisation,
      guard: async () => excludedSkills === null ? null :
        new AgyStripGuard(excludedSkills, (workspaces) => this.#confirm(strip, workspaces)).open(this.#gate)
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
      customisation: await this.#write(requested.includes("agents"), requested.includes("skills")),
      excludedSkills: requested.includes("skills") ? new Set() : null
    };
    await Promise.all([this.#confirm(strip), ...(strip.excludedSkills === null ? [] : [this.#proveStop(strip)])]);
    return strip;
  }

  /**
   * Looks at what agy sends a model under the strip, excludes each skill it
   * finds and looks again, until nothing was excluded since agy gathered
   * its skills; then refuses the strip if anything it should have removed is
   * still there.
   */
  #confirm(strip: AgyStrip, workspaces: readonly string[] = []): Promise<void> {
    const further = [...new Set(workspaces)].filter((directory) => directory !== strip.cwd && directory !== strip.customisation.directory);
    return this.#bounded(async (signal) => {
      for (;;) {
        const before = strip.excludedSkills?.size;
        const surface = await this.#look(strip, further, signal, async () => true);
        if (surface === null) throw unsupported(strip.requested, "agy sent no model request whose tools could be read");
        if (strip.excludedSkills !== null) await this.#exclude(strip.excludedSkills, surface, strip);
        // Another worker's look may have excluded what this one still lists.
        if (strip.excludedSkills?.size === before) {
          refuseWhatIsLeft(strip.requested, surface);
          return;
        }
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
  async #bounded(looks: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const timeoutMs = this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(timeoutMs)]);
    try {
      await looks(signal);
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

  async #write(withoutAgents: boolean, withoutSkills: boolean): Promise<AgyCustomisation> {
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
    return { directory, agent: withoutAgents ? name : null, marker };
  }
}

function enforcementOf(strip: AgyStrip): Partial<Record<StrippableCapability, DischargedEnforcement>> {
  return {
    ...(strip.customisation.agent !== null ? {
      agents: {
        route: "config",
        detail: `agy custom agent whose built-in tools are ${KEPT_TOOLS.join(", ")}; no subagent tool among those agy sends a model`
      }
    } : {}),
    ...(strip.excludedSkills !== null ? {
      skills: {
        route: "config",
        detail: `agy skills.json excluding ${[...strip.excludedSkills].sort().join(", ")}; no skill listed in the prompt agy sends a model, checked again as each turn starts`
      }
    } : {})
  };
}

function refuseWhatIsLeft(strip: readonly StrippableCapability[], surface: AgyPromptSurface): void {
  const agentTools = surface.tools.filter((tool) => (AGENT_TOOLS as readonly string[]).includes(tool));
  if (strip.includes("agents") && agentTools.length > 0) {
    throw unsupported(["agents"], `agy still offers ${agentTools.join(", ")} under an agent that does not list them`);
  }
  if (strip.includes("skills") && surface.listsSkills) {
    const left = surface.skillDirectories.length > 0 ? surface.skillDirectories.join(", ") : "skills this version of Ensemble cannot read";
    throw unsupported(["skills"], `agy still lists ${left}: its exclusions do not reach skills in ~/.gemini/antigravity-cli/skills, ` +
      "~/.gemini/skills or a plugin, and do reach those in ~/.gemini/config/skills, ~/.agents/skills and the project");
  }
}

function unsupported(strip: readonly StrippableCapability[], detail: string): CapabilityStripUnsupportedError {
  return new CapabilityStripUnsupportedError("agy", strip.join(", "), detail);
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
