import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { StrippableCapability } from "./capability-stripping.js";
import { CapabilityStripUnsupportedError, LeanStartUnsupportedError } from "./errors.js";
import { list, object, parseObject } from "./opencode-json.js";
import { passedOverAccount, type PassedOverReading } from "./opencode-passed-over-configuration.js";
import { createOpenCodeLeanProfile } from "./opencode-lean-profile.js";
import type { JsonObject } from "./types.js";

const OPENCODE_STRIP_TOOLS = { skills: "skill", agents: "task" } as const;

/** What a stripped or lean worker is launched with, and how to clear it away afterwards. */
export interface OpenCodeLaunchConfig {
  env: NodeJS.ProcessEnv;
  close?: () => Promise<void>;
}

/** What opencode answered one command or request, or how that failed, worded for the operator and free of what a configuration holds. */
export type OpenCodeAnswer = { stdout: string; stderr?: string } | { failure: string };

export interface OpenCodeLaunchRequest {
  env: NodeJS.ProcessEnv;
  strip: readonly StrippableCapability[];
  lean: boolean;
  onLeanContext?: ((reason: string) => void) | undefined;
  providerModel: string;
  /** The directory the worker is placed in, which its configuration is resolved for. */
  cwd: string;
  /** Runs one opencode command there. Its output can hold credentials and instructions, so it stays inside the adapter. */
  run: (args: string[], env: NodeJS.ProcessEnv) => Promise<OpenCodeAnswer>;
  /** Asks a private opencode 1 server, started there for this one request, and resolves to the body it answers. The same care applies. */
  serve: (request: string, env: NodeJS.ProcessEnv) => Promise<OpenCodeAnswer>;
}

/** Refuse the launch before its prompt is sent, naming what cannot be arranged: a lean start first, then the strips. */
export function refuseOpenCodeLaunch({ lean, strip }: Pick<OpenCodeLaunchRequest, "lean" | "strip">, detail: string): never {
  if (lean) throw new LeanStartUnsupportedError("opencode", detail);
  throw new CapabilityStripUnsupportedError("opencode", strip, detail);
}

/** The isolated profile is usable, but managed settings add context back. */
export function reportOpenCodeContext(options: OpenCodeLaunchRequest): void {
  const detail = "opencode still loads instructions, skills or MCP servers in the isolated configuration";
  if (options.onLeanContext === undefined) refuseOpenCodeLaunch(options, detail);
  options.onLeanContext(detail);
}

/** The text of an answer. A command that failed refuses the launch with how it ended. */
export function openCodeAnswerText(request: OpenCodeLaunchRequest, answer: OpenCodeAnswer): string {
  return "failure" in answer ? refuseOpenCodeLaunch(request, answer.failure) : answer.stdout;
}

/**
 * Refuse a lean worker whose model is not in what `opencode models` lists
 * under its isolated configuration. `readPassedOver` asks which configuration
 * files opencode could not parse, on a release that carries on without them.
 */
export async function requireListedModel(
  request: OpenCodeLaunchRequest, listing: OpenCodeAnswer, readPassedOver: () => Promise<PassedOverReading> = async () => ({ files: [] })
): Promise<void> {
  const model = JSON.stringify(request.providerModel);
  if ("failure" in listing) {
    refuseOpenCodeLaunch(request, `whether the isolated configuration reaches the registered model ${model} is not known, ` +
      `because opencode's model listing failed: ${listing.failure}`);
  }
  if (listing.stdout.split(/\r?\n/).some((line) => line.trim() === request.providerModel)) return;
  const unreached = `the isolated configuration cannot reach the registered model ${model}: opencode does not list it there. `;
  const passedOver = await readPassedOver();
  const account = passedOverAccount(passedOver);
  if (account !== null && "files" in passedOver) refuseOpenCodeLaunch(request, unreached + account);
  refuseOpenCodeLaunch(request, unreached +
    "Either only the project's opencode configuration or an external plugin supplies its provider, definition or credential, which a lean worker is not given; " +
    "or no opencode worker can reach it, because the provider no longer offers it, has no credential, is turned off in opencode's configuration, " +
    "or is defined in a configuration file opencode could not read" + (account === null ? "" : `. ${account}`));
}

/** Whether a permission rule's pattern (`*` and `?` wildcards) covers a tool. */
export function permissionPatternCovers(pattern: string, tool: string): boolean {
  const wildcard = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".");
  return new RegExp(`^${wildcard}$`, process.platform === "win32" ? "i" : "").test(tool);
}

/** Prepare an opt-in opencode 1 worker before sending the prompt. */
export async function prepareOpenCode1Launch(options: OpenCodeLaunchRequest): Promise<OpenCodeLaunchConfig> {
  const { env, strip, lean, run } = options;
  if (!lean && strip.length === 0) return { env };
  const refuse = (detail: string): never => refuseOpenCodeLaunch(options, detail);
  const readConfig = async (environment: NodeJS.ProcessEnv): Promise<JsonObject> => {
    const text = openCodeAnswerText(options, await run(["debug", "config"], environment));
    return parseObject(text) ?? refuse("`opencode debug config` succeeded, but what it printed is not a JSON object");
  };
  const original = await readConfig(env);
  if (!lean) {
    // External plugins can change the loaded agent configuration at startup.
    if (list(original.plugin).length > 0 && !/^(1|true)$/i.test(env.OPENCODE_PURE ?? "")) {
      refuse("active external plugins can change agent permissions after configuration is loaded");
    }
    const injected = parseConfigContent(env.OPENCODE_CONFIG_CONTENT || "{}");
    if (injected === null) return refuse("OPENCODE_CONFIG_CONTENT must be a JSONC object for a stripped worker");
    const denied = withStrippedPermissions(original, strip);
    const stripped = {
      ...env,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        ...injected,
        ...denied,
        agent: overlayAgentPermissions(denied.agent, injected.agent),
        ...(denied.mode === undefined ? {} : { mode: overlayAgentPermissions(denied.mode, injected.mode) })
      }),
      OPENCODE_PERMISSION: JSON.stringify(denied.permission)
    };
    verifyStrips(await readConfig(stripped), strip);
    return { env: stripped };
  }

  // Keep provider routes, credentials in the original data home, and
  // permission restrictions. Load the profile from private config paths so
  // opencode's usual discovery cannot add interactive context to it.
  // The provider definitions come from the operator alone: a checkout's own
  // could send the operator's credential to its own address.
  const withoutProject = { OPENCODE_DISABLE_PROJECT_CONFIG: "1" };
  // `debug config` masks credentials, which the profile has to carry.
  const served = openCodeAnswerText(options, await options.serve("/config", { ...env, ...withoutProject }));
  const operator = parseObject(served) ?? refuse("`opencode serve` answered, but its configuration is not a JSON object");
  if (holdsMask(operator.provider)) {
    refuse("opencode masks a credential in the provider settings it reports, so the isolated configuration cannot carry it");
  }
  const { directory, configFile, write, close } = await createOpenCodeLeanProfile();
  try {
    await write({
      $schema: "https://opencode.ai/config.json",
      enabled_providers: original.enabled_providers,
      disabled_providers: original.disabled_providers,
      default_agent: original.default_agent,
      ...withStrippedPermissions(original, strip, true)
    }, {
      $schema: "https://opencode.ai/config.json",
      provider: operator.provider
    });
    await restoreCommandConfigHome(directory, env.XDG_CONFIG_HOME);
    const isolated = {
      ...env,
      XDG_CONFIG_HOME: directory,
      OPENCODE_CONFIG_DIR: directory,
      OPENCODE_CONFIG: configFile,
      OPENCODE_CONFIG_CONTENT: undefined,
      OPENCODE_PERMISSION: undefined,
      OPENCODE_TEST_HOME: directory,
      ...withoutProject,
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
      OPENCODE_PURE: "1"
    };
    const resolved = await readConfig(isolated);
    // Organisation or managed settings can still arrive after the profile.
    verifyStrips(resolved, strip);
    // Asked for one provider, opencode fails where it has none of that name, as it does for any other fault.
    await requireListedModel(options, await run(["models"], isolated));
    if (list(resolved.instructions).length > 0 ||
        Object.values(object(resolved.mcp)).some((value) => object(value).enabled !== false) ||
        Object.values(object(resolved.skills)).some((values) => list(values).length > 0) ||
        Object.values(object(resolved.agent)).some((agent) => typeof object(agent).prompt === "string")) {
      reportOpenCodeContext(options);
    }
    return { env: isolated, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * Gives the commands an opencode 1 worker runs the configuration home it was
 * launched with, where `git`, `gh` and others keep their settings. opencode 1
 * finds the operator's own configuration through `XDG_CONFIG_HOME` alone, reads
 * the variable once as it starts, and hands its commands its environment as it
 * then stands. It imports a configuration directory's `tools` modules before
 * the model can call a tool, `OPENCODE_PURE` or not, so a module there that
 * defines no tool can put the variable back.
 */
async function restoreCommandConfigHome(directory: string, configHome: string | undefined): Promise<void> {
  const tools = path.join(directory, "tools");
  await mkdir(tools, { mode: 0o700 });
  await writeFile(path.join(tools, "command-config-home.js"), configHome === undefined
    ? "delete process.env.XDG_CONFIG_HOME;\n"
    : `process.env.XDG_CONFIG_HOME = ${JSON.stringify(configHome)};\n`, { mode: 0o600 });
  // Before it imports them, opencode installs its plugin package from the npm
  // registry into each of its configuration directories (this one, and the one
  // it makes under XDG_CONFIG_HOME) whose lockfile does not already list it.
  // The module needs no package, and a worker must not wait on the registry.
  for (const configured of [directory, path.join(directory, "opencode")]) {
    await mkdir(path.join(configured, "node_modules"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(configured, "package-lock.json"),
      JSON.stringify({ packages: { "": { dependencies: { "@opencode-ai/plugin": "*" } } } }), { mode: 0o600 });
  }
}

/** What opencode prints in place of a credential it withholds. */
const CREDENTIAL_MASK = "***";

function holdsMask(value: unknown): boolean {
  return value === CREDENTIAL_MASK || (typeof value === "object" && value !== null && Object.values(value).some(holdsMask));
}

function withStrippedPermissions(config: JsonObject, strip: readonly StrippableCapability[], lean = false): {
  permission: JsonObject;
  agent: JsonObject;
  mode?: JsonObject;
} {
  const permission = (value: unknown): JsonObject => {
    const rules: JsonObject = typeof value === "string" ? { "*": value } : { ...object(value) };
    for (const capability of strip) {
      const tool = OPENCODE_STRIP_TOOLS[capability];
      delete rules[tool];
      rules[tool] = "deny";
    }
    return rules;
  };
  return {
    permission: permission(config.permission),
    agent: Object.fromEntries(Object.entries(object(config.agent)).map(([name, value]) => {
      const agent = object(value);
      return [name, lean
        ? { mode: agent.mode, disable: agent.disable, hidden: agent.hidden, permission: permission(agent.permission) }
        : { permission: permission(agent.permission) }];
    })),
    ...(!lean && Object.hasOwn(config, "mode") ? {
      mode: Object.fromEntries(Object.entries(object(config.mode)).map(([name, value]) => {
        const mode = object(value);
        return [name, { permission: permission(mode.permission) }];
      }))
    } : {})
  };
}

function overlayAgentPermissions(denies: JsonObject, injected: unknown): JsonObject {
  const base = object(injected);
  return {
    ...base,
    ...Object.fromEntries(Object.entries(denies).map(([name, value]) => [
      name, { ...object(base[name]), ...object(value) }
    ]))
  };
}

/** opencode evaluates the last matching permission rule, including an
 * agent-specific wildcard. A blanket deny removes the tool from the worker. */
function verifyStrips(config: JsonObject, strip: readonly StrippableCapability[]): void {
  const globalRules = Object.entries(object(config.permission));
  for (const capability of strip) {
    const tool = OPENCODE_STRIP_TOOLS[capability];
    const agentRules = Object.values(object(config.agent)).map((agent) => Object.entries(object(object(agent).permission)));
    for (const rules of [globalRules, ...agentRules.map((rules) => [...globalRules, ...rules])]) {
      const last = rules.findLast(([pattern]) => permissionPatternCovers(pattern, tool));
      const action = last?.[1];
      if (action === "deny") continue;
      const patterns = Object.entries(object(action));
      if (patterns.length === 1 && patterns[0]?.[0] === "*" && patterns[0]?.[1] === "deny") continue;
      throw new CapabilityStripUnsupportedError("opencode", [capability],
        `opencode's resolved configuration does not grant a blanket deny of ${tool}`);
    }
  }
}

/** Preserve JSONC strings while removing comments and trailing commas. */
export function parseConfigContent(text: string): JsonObject | null {
  const string = /"(?:[^"\\]|\\.)*"/g.source;
  const comments = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g.source;
  const uncommented = text.replace(new RegExp(`(${string})|${comments}`, "g"), (_match, quoted?: string) => quoted ?? "");
  return parseObject(uncommented.replace(new RegExp(`(${string})|,(?=\\s*[}\\]])`, "g"), (_match, quoted?: string) => quoted ?? ""));
}
