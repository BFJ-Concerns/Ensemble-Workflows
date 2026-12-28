import { CapabilityStripUnsupportedError } from "./errors.js";

import type { StrippableCapability } from "./capability-stripping.js";
import type { CodexThreadAgentSettings, RuntimeTransport } from "./types.js";

/**
 * The `thread/start` configuration overlay that strips the requested
 * capabilities from one Codex thread, or undefined where nothing is
 * stripped. The skills to deny are listed as this thread is about to start.
 */
export async function codexStripOverlay(
  strip: readonly StrippableCapability[] | undefined,
  transport: RuntimeTransport,
  cwd: string | undefined
): Promise<Record<string, unknown> | undefined> {
  const strippedAgents = strip?.includes("agents") === true;
  const strippedSkills = strip?.includes("skills") === true;
  if (!strippedAgents && !strippedSkills) {
    return undefined;
  }
  return {
    // Codex ignores agents.enabled=false while its multi_agent_v2 feature is
    // on, so the overlay also turns off a feature the operator may have set.
    ...(strippedAgents ? { agents: { enabled: false }, features: { multi_agent_v2: false } } : {}),
    ...(strippedSkills
      ? {
          skills: {
            bundled: { enabled: false },
            config: (await installedSkillNames(transport, cwd)).map((name) => ({ name, enabled: false }))
          }
        }
      : {})
  };
}

async function installedSkillNames(transport: RuntimeTransport, cwd: string | undefined): Promise<readonly string[]> {
  if (transport.listSkills === undefined) {
    throw new CapabilityStripUnsupportedError(
      "codex",
      ["skills"],
      "the transport cannot retrieve the app-server's stabilised skill discovery result"
    );
  }
  return transport.listSkills(cwd);
}

/**
 * Codex's configuration layers that yield to a thread's own overlay, by the
 * type `config/read` reports as a setting's origin. The two it reports for
 * `managed_config.toml` outrank the overlay and are left out, as any layer
 * this list does not know is: a strip does not count as held on what cannot
 * be judged.
 */
const LAYERS_BELOW_THREAD_OVERLAY: ReadonlySet<string> = new Set([
  "packagedDefaults",
  "mdm",
  "system",
  "enterpriseManaged",
  "user",
  "project",
  "sessionFlags"
]);

/**
 * Refuses a started thread that still has the agent tools an `agents` strip
 * should have taken. Codex offers them while the thread's `multi_agent_v2`
 * feature is on, or while its `agents.enabled` is true, and an
 * administrator's managed configuration can hold either on over the overlay.
 */
export async function requireAgentToolsWithheld(
  strip: readonly StrippableCapability[] | undefined,
  transport: RuntimeTransport,
  threadId: string,
  cwd: string | undefined
): Promise<void> {
  if (strip?.includes("agents") !== true) {
    return;
  }
  const retained =
    transport.readThreadAgentSettings === undefined
      ? "the transport cannot read back a started thread's agent settings"
      : agentToolsRetainedBy(await transport.readThreadAgentSettings(threadId, cwd));
  if (retained !== null) {
    throw new CapabilityStripUnsupportedError("codex", ["agents"], retained);
  }
}

/** Why a thread with these settings has agent tools, or cannot be shown to lack them; null where it lacks them. */
function agentToolsRetainedBy({ multiAgentV2, agentsEnabled }: CodexThreadAgentSettings): string | null {
  if (multiAgentV2 === null) {
    return "Codex does not report whether the started thread has its multi_agent_v2 feature";
  }
  if (multiAgentV2) {
    return (
      "Codex reports its multi_agent_v2 feature still on for the started thread, which keeps the agent tools; " +
      "a managed Codex configuration (requirements.toml or managed_config.toml) can hold it on"
    );
  }
  if (agentsEnabled?.value === true && !LAYERS_BELOW_THREAD_OVERLAY.has(agentsEnabled.layer ?? "")) {
    return (
      `Codex's configuration sets agents.enabled to true in a layer that outranks the thread's own settings ` +
      `(${agentsEnabled.layer ?? "one Codex does not name"}), which keeps the agent tools`
    );
  }
  return null;
}
