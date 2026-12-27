import { STRIPPABLE_CAPABILITIES } from "./capability-stripping.js";

import type { EngineCapabilityTable, StrippableCapability } from "./capability-stripping.js";
import type { LeanStartSupport } from "./lean-start.js";
import type { EngineName } from "./types.js";

/** What one shipped engine can do with the options that not every engine can honour. */
export interface EngineSupport {
  strip: EngineCapabilityTable;
  lean: LeanStartSupport;
  /**
   * Whether the engine takes a model's own effort names beside the canonical
   * levels. On an engine that does not, such a name is an invalid value where
   * the call gives it that engine, and an effort the engine cannot honour
   * where a remap or a fallback step brought it there.
   */
  effortVariants: boolean;
}

const CLAUDE_STRIP_ROUTE =
  "permissions.deny in the per-dispatch settings file, derived from the served Claude Code's live tool surface";

/**
 * Which optional capabilities each shipped engine supports: the one
 * statement that the adapters declare, the runtime warns from, `--help`
 * prints, and the tables in `docs/` and the skill are tested against.
 *
 * Asking an engine for something it lacks never stops a call. The runtime
 * warns, records the option as unhonoured and runs the worker without it, as
 * it does where an engine that has a route finds at dispatch that the route
 * does not hold there. Only a value that is wrong on every engine, or an
 * engine that is missing or unknown, is refused.
 */
export const ENGINE_SUPPORT: Readonly<Record<EngineName, EngineSupport>> = {
  codex: {
    strip: {
      skills: {
        route: "config",
        detail:
          "provider-wire boundary tested on codex-cli 0.177.1 and 0.179.0: thread/start disables bundled skills and denies every discovered name, removing the skill listing and invoked body; discovery grows then repeats or stays unchanged across every sample, including plugin scope (up to 10 samples at 1000 ms spacing; re-verify per codex-cli upgrade); skills are listed again as each stripped thread starts; Codex reports no thread's own skills, so the overlay is not read back"
      },
      agents: {
        route: "config",
        detail:
          "provider-wire boundary tested on codex-cli 0.177.1 and 0.179.0: thread/start config overlay agents.enabled=false with features.multi_agent_v2=false removes the tool group holding spawn_agent (multi_agent_v1 or collaboration) and list_agent_models; before its first turn multi_agent_v2 is read back from the started thread, and agents.enabled from its directory's configuration, which shows the strip does not hold where a layer that outranks the thread's own settings turns it on"
      }
    },
    lean: { route: "unsupported", detail: "no supported per-thread route withholds Codex user instructions, skills and MCP servers" },
    effortVariants: false
  },
  claude: {
    // The route only: `prepareStrip` settles which tools each dispatch denies.
    strip: {
      skills: { route: "config", detail: CLAUDE_STRIP_ROUTE },
      agents: { route: "config", detail: CLAUDE_STRIP_ROUTE }
    },
    lean: {
      route: "config",
      detail: "claude --bg --safe-mode disables custom instructions (including project instructions), installed skills, plugins, hooks and configured MCP servers; native tools and skills, authentication, permissions and per-dispatch settings remain enabled"
    },
    effortVariants: false
  },
  opencode: {
    strip: {
      skills: { route: "config", detail: "opencode's skill permission is denied" },
      agents: { route: "config", detail: "opencode's permissions for its agent tools are denied" }
    },
    lean: { route: "config", detail: "isolated opencode configuration with provider settings and permissions" },
    effortVariants: true
  },
  agy: {
    // Both routes are prepared and confirmed per working directory (`prepareStrip`).
    strip: {
      skills: { route: "config", detail: "agy skills.json excluding every skill agy lists" },
      agents: { route: "config", detail: "agy custom agent without agy's subagent tools" }
    },
    lean: { route: "unsupported", detail: "no established route withholds agy's user instructions, skills and MCP servers from one session" },
    effortVariants: false
  },
  zcode: {
    strip: {
      skills: { route: "config", detail: "zcode --disallowed-tools Skill withholds the skill tool from the model for the run" },
      agents: {
        route: "config",
        detail: "zcode --disallowed-tools Agent CreateWorkflow withholds the subagent and dynamic-workflow tools from the model for the run"
      }
    },
    lean: { route: "unsupported", detail: "zcode has no per-run switch that withholds the operator's instructions, skill listing and MCP servers" },
    effortVariants: false
  }
};

/** Whether `engine` is given a model's own effort names; false for a name that is no shipped engine's. */
export function takesEffortVariants(engine: unknown): boolean {
  return typeof engine === "string" && Object.hasOwn(ENGINE_SUPPORT, engine) && ENGINE_SUPPORT[engine as EngineName].effortVariants;
}

/**
 * One option a call asked for that a target it was dispatched to ran
 * without. Every key is a single word, so the archived shape is this one.
 */
export interface UnhonouredOption {
  option: "strip" | "lean" | "effort";
  /** What went unhonoured: the capabilities the worker kept, `true` for a lean start, or the effort asked for. */
  requested: readonly StrippableCapability[] | true | string;
  /** The target's place in the call's chain: -1 for the call's own, and the entry's declared position otherwise. */
  entry: number;
  engine: EngineName;
  model: string | null;
  reason: string;
}

/** One option of {@link ENGINE_SUPPORT} as a row to print: what a caller asks for, and whether each engine has it. */
export interface EngineSupportRow {
  option: string;
  supported: Readonly<Record<EngineName, boolean>>;
}

/** The table as rows, for the help text and for checking written tables against. */
export function engineSupportRows(): EngineSupportRow[] {
  const row = (option: string, has: (support: EngineSupport) => boolean): EngineSupportRow => ({
    option,
    supported: Object.fromEntries(Object.entries(ENGINE_SUPPORT).map(([engine, support]) => [engine, has(support)])) as Record<EngineName, boolean>
  });
  return [
    ...STRIPPABLE_CAPABILITIES.map((capability) => row(`strip ${capability}`, ({ strip }) => strip[capability].route !== "unsupported")),
    row("lean", ({ lean }) => lean.route !== "unsupported"),
    row("effort variants", ({ effortVariants }) => effortVariants)
  ];
}
