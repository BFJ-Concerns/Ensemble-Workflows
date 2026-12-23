import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { agyHome } from "./agy-conversation-record.js";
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

/** Decided: 60 seconds to confirm a strip, whose one or two sessions take under a second each. */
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

/** The `agy acp` arguments that load a customisation. */
export function customisationArgs(customisation: AgyCustomisation | undefined): string[] {
  if (customisation === undefined) return [];
  return [...(customisation.agent === null ? [] : ["--agent", customisation.agent]), "--add-dir", customisation.directory];
}

/** An agy strip as prepared: what the dispatch loads, beside the enforcement the record states. */
export interface PreparedAgyStrip extends PreparedStrip {
  readonly engine: "agy";
  readonly customisation: AgyCustomisation;
  /**
   * Brings the strip up to date just before a message is sent. agy reads
   * its skills and exclusions afresh at every turn, so a skill added since
   * the last look would be listed. Rejects as a preparation does.
   */
  renew(): Promise<void>;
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

/**
 * Opens a session in `cwd` whose model provider is a stand-in on this
 * machine, prompts it once, and returns what agy would have shown a model.
 * No model is called. Rejects when `signal` aborts.
 */
export type AgySurfaceProbe = (cwd: string, customisation: AgyCustomisation | undefined, signal: AbortSignal) => Promise<AgyPromptSurface | null>;

/** One working directory's strip, shared by every dispatch there that asks for it. */
interface AgyStrip {
  requested: readonly StrippableCapability[];
  cwd: string;
  customisation: AgyCustomisation;
  /** Every skill directory name excluded so far; null where skills are not stripped. */
  excludedSkills: Set<string> | null;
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
 * directory, and each confirms a `skills` strip again, for its record and
 * before every message (`PreparedAgyStrip.renew`). Exclusions are only ever
 * added, so workers sharing them cannot undo each other's. agy offers no way
 * to exclude a skill that does not exist yet: one added while a turn runs is
 * listed if agy follows up on a background command in that turn.
 *
 * A failed preparation is forgotten, so a later call prepares again.
 * `close()` removes the directories, so it runs once the workers using them
 * are gone.
 */
export class AgyStripPreparer {
  #options: AgyStripPreparerOptions;
  #strips = new Map<string, Promise<AgyStrip>>();
  #directories: string[] = [];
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
      await this.#renew(strip);
    }
    return {
      engine: "agy", requested: requestedOnce, enforcement: enforcementOf(strip), customisation: strip.customisation,
      renew: () => this.#renew(strip)
    };
  }

  /** Ends every look in flight as the engine's shutdown, and refuses any later one. */
  abort(): void {
    this.#abort.abort();
  }

  async close(): Promise<void> {
    this.abort();
    await Promise.allSettled(this.#strips.values());
    await Promise.all(this.#directories.splice(0).map(removeSealed));
  }

  async #make(requested: readonly StrippableCapability[], cwd: string): Promise<AgyStrip> {
    const strip: AgyStrip = {
      requested, cwd,
      customisation: await this.#write(requested.includes("agents"), requested.includes("skills")),
      excludedSkills: requested.includes("skills") ? new Set() : null
    };
    await this.#confirm(strip);
    return strip;
  }

  /** What a worker can call is fixed by its agent; only the skills agy lists change under it. */
  async #renew(strip: AgyStrip): Promise<void> {
    if (strip.excludedSkills !== null) await this.#confirm(strip);
  }

  /**
   * Looks at what agy sends a model under the strip, excludes each skill it
   * finds and looks again, until agy lists nothing left to exclude; then
   * refuses the strip if anything it should have removed is still there.
   */
  async #confirm(strip: AgyStrip): Promise<void> {
    const timeoutMs = this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(timeoutMs)]);
    try {
      for (;;) {
        const surface = await this.#options.probe(strip.cwd, strip.customisation, signal);
        if (surface === null) throw unsupported(strip.requested, "agy sent no model request whose tools could be read");
        if (strip.excludedSkills === null || !await this.#exclude(strip.excludedSkills, surface, strip)) {
          refuseWhatIsLeft(strip.requested, surface);
          return;
        }
      }
    } catch (error) {
      if (this.#abort.signal.aborted) throw new EngineShutdownError("agy");
      if (error instanceof CapabilityStripUnsupportedError || error instanceof AgySubstrateRefusedError) throw error;
      const reason = signal.aborted ? `it did not answer within ${timeoutMs}ms` : error instanceof Error ? error.message : String(error);
      throw new AgySubstrateRefusedError(`agy's tools and skills could not be read for a stripped worker: ${reason}`, error instanceof Error ? error : undefined);
    }
  }

  /**
   * Excludes every skill the surface lists, by directory name, and all agy
   * ships with, since which of its own it offers can differ between the
   * probe's session and a signed-in one. Returns whether any was new.
   */
  async #exclude(excluded: Set<string>, surface: AgyPromptSurface, { cwd, customisation }: AgyStrip): Promise<boolean> {
    const bundled = path.join(agyHome(this.#options.env, cwd), "builtin", "skills");
    const shipped = await readdir(bundled).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const before = excluded.size;
    for (const name of [...surface.skillDirectories.map((directory) => path.basename(directory)), ...shipped]) excluded.add(name);
    if (excluded.size === before) return false;
    // Whole or not at all, and in one step with reading the set: a worker
    // may be reading the file, and another call may be adding to it.
    const manifest = path.join(customisation.directory, ".agents", "skills.json");
    writeFileSync(`${manifest}.next`, JSON.stringify({ exclude: [...excluded].sort() }));
    renameSync(`${manifest}.next`, manifest);
    return true;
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
        detail: `agy skills.json excluding ${[...strip.excludedSkills].sort().join(", ")}; no skill listed in the prompt agy sends a model, checked again before every message`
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
