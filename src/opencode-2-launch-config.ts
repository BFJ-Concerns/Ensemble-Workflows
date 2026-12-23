import type { StrippableCapability } from "./capability-stripping.js";
import { CapabilityStripUnsupportedError } from "./errors.js";
import { isObject, list, object, parseList } from "./opencode-json.js";
import {
  openCodeAnswerText, permissionPatternCovers, refuseOpenCodeLaunch, requireListedModel,
  type OpenCodeLaunchConfig, type OpenCodeLaunchRequest
} from "./opencode-launch-config.js";
import { createOpenCodeLeanProfile, resolvedConfigText } from "./opencode-lean-profile.js";
import { configurationLogArguments, configurationRequest, passedOverConfigurations } from "./opencode-passed-over-configuration.js";
import type { JsonObject } from "./types.js";

/**
 * The tools each capability covers, by the names opencode 2's permission
 * rules give them. A worker reaches other agents through more than
 * `subagent`: Code Mode offers it tools that open, prompt and stop other
 * sessions, and tools that schedule a prompt for a session to run.
 */
const OPENCODE_2_STRIP_TOOLS: Record<StrippableCapability, readonly string[]> = {
  skills: ["skill"],
  agents: [
    "subagent",
    "opencode_session_create", "opencode_session_prompt", "opencode_session_interrupt",
    "automation_create", "automation_update", "automation_resume"
  ]
};

/** An agent as opencode resolved it: every rule that applies to it, in order. */
interface ResolvedAgent {
  id: string;
  mode: unknown;
  hidden: unknown;
  permissions: unknown[];
}

/**
 * Prepare an opt-in opencode 2 worker before sending the prompt. Each
 * command runs on a private server (`--standalone`), as the worker will, so
 * it answers for the environment it is given and starts no shared service.
 */
export async function prepareOpenCode2Launch(options: OpenCodeLaunchRequest): Promise<OpenCodeLaunchConfig> {
  const { env, strip, lean, cwd } = options;
  if (!lean && strip.length === 0) return { env };
  const refuse = (detail: string): never => refuseOpenCodeLaunch(options, detail);
  const read = async (args: string[], environment: NodeJS.ProcessEnv, what: string): Promise<unknown[]> => {
    const text = openCodeAnswerText(options, await options.run(["--standalone", ...args], environment));
    return parseList(text) ?? refuse(`opencode was asked for its ${what} and succeeded, but what it printed is not a JSON list`);
  };
  // `debug config` masks credentials, which a lean profile has to carry.
  const configPath = configurationRequest(cwd);
  const readDocuments = async (environment: NodeJS.ProcessEnv): Promise<JsonObject[]> =>
    (await read(["api", "get", configPath], environment, "configuration"))
      .filter(isObject).filter((entry) => entry.type === "document");
  const readAgents = async (environment: NodeJS.ProcessEnv): Promise<ResolvedAgent[]> => {
    const agents = (await read(["debug", "agents"], environment, "agents")).filter(isObject)
      .flatMap(({ id, mode, hidden, permissions }) => typeof id === "string" ? [{ id, mode, hidden, permissions: list(permissions) }] : []);
    return agents.length > 0 ? agents : refuse("opencode was asked for its agents and named none");
  };
  const denials = strip.flatMap((capability) => OPENCODE_2_STRIP_TOOLS[capability])
    .map((action) => ({ action, resource: "*", effect: "deny" }));

  if (!lean) {
    const [agents, injected] = await Promise.all([
      readAgents(env),
      env.OPENCODE_CONFIG_CONTENT ? readDocuments(env).then(injectedConfig) : Promise.resolve<JsonObject>({})
    ]);
    // opencode applies an agent's own rules after the global ones, so the
    // denials go on every agent as well as on any configured later.
    const configured = object(injected.agents);
    const stripped = {
      ...env,
      OPENCODE_CONFIG_CONTENT: resolvedConfigText({
        ...injected,
        permissions: [...list(injected.permissions), ...denials],
        agents: {
          ...configured,
          ...Object.fromEntries(agents.map(({ id }) => {
            const agent = object(configured[id]);
            return [id, { ...agent, permissions: [...list(agent.permissions), ...denials] }];
          }))
        }
      })
    };
    verifyStrips(await readAgents(stripped), strip);
    return { env: stripped };
  }

  // The project's permissions still bind a lean worker. Its provider definitions
  // do not: a checkout could send the operator's credential to its own address.
  const withoutProject = { OPENCODE_CONFIG_PROJECT_DISABLE: "1" };
  const [documents, operatorDocuments, agents] = await Promise.all([
    readDocuments(env), readDocuments({ ...env, ...withoutProject }), readAgents(env)
  ]);
  const configs = ownConfigs(documents);
  const operatorConfigs = ownConfigs(operatorDocuments);
  const { directory, write, close } = await createOpenCodeLeanProfile();
  try {
    await write({
      default_agent: configs.findLast((config) => config.default_agent !== undefined)?.default_agent,
      // Within a document the last matching policy decides, and between
      // documents the earliest one does.
      policies: [
        ...configs.toReversed().flatMap((config) => list(config.policies)),
        { action: "skill.use", resource: "*", effect: "deny" }
      ],
      agents: {
        ...disabledAgents(configs, agents),
        ...Object.fromEntries(agents.map(({ id, mode, hidden, permissions }) =>
          [id, { mode, hidden, permissions: [...permissions, ...denials] }]))
      }
    }, {
      providers: mergeProviders(operatorConfigs.map((config) => object(config.providers))),
      identities: Object.assign({}, ...operatorConfigs.map((config) => object(config.identities))) as JsonObject
    });
    // The worker's home, and the credentials in it, stay the operator's.
    const isolated = {
      ...env,
      OPENCODE_CONFIG_DIR: directory,
      OPENCODE_CONFIG: undefined,
      OPENCODE_CONFIG_CONTENT: undefined,
      ...withoutProject,
      OPENCODE_DISABLE_CLAUDE_CODE: "1"
    };
    const [resolved, isolatedAgents, models] = await Promise.all([
      readDocuments(isolated),
      readAgents(isolated),
      options.run(["--standalone", "models"], isolated)
    ]);
    // Organisation or managed settings can still arrive beside the profile.
    if (resolved.some((entry) => carriesContext(object(entry.info))) ||
        resolved.some((entry) => ruling(list(object(entry.info).policies), "skill.use") === "granted")) {
      refuse("opencode still loads instructions, skills or MCP servers in the isolated configuration");
    }
    verifyStrips(isolatedAgents, strip);
    await requireListedModel(options, models, async () => {
      const read = await options.run(configurationLogArguments(cwd), env);
      return "failure" in read ? [] : passedOverConfigurations(read.stderr ?? "");
    });
    return { env: isolated, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * The documents a lean profile is built from. An organisation's, which carry
 * an integration's id, reach the isolated configuration by themselves.
 */
function ownConfigs(documents: JsonObject[]): JsonObject[] {
  return documents.filter((entry) => entry.integrationID === undefined).map((entry) => object(entry.info));
}

/** The configuration given in OPENCODE_CONFIG_CONTENT, the one document opencode reads from no file. */
function injectedConfig(documents: JsonObject[]): JsonObject {
  return object(documents.find((entry) => entry.path === undefined && entry.integrationID === undefined)?.info);
}

/** Agents the configuration turns off, which opencode leaves out of its resolved list. */
function disabledAgents(configs: JsonObject[], resolved: ResolvedAgent[]): JsonObject {
  const ids = configs.flatMap((config) => Object.entries(object(config.agents)))
    .filter(([id, agent]) => object(agent).disabled === true && !resolved.some((entry) => entry.id === id))
    .map(([id]) => id);
  return Object.fromEntries(ids.map((id) => [id, { disabled: true }]));
}

/** Lay each document's providers over the earlier ones', as opencode does. */
function mergeProviders(documents: JsonObject[]): JsonObject {
  return documents.reduce((merged, providers) => overlay(merged, providers), {});
}

function overlay(base: JsonObject, over: JsonObject): JsonObject {
  const merged = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const existing = merged[key];
    merged[key] = isObject(existing) && isObject(value) ? overlay(existing, value)
      // A provider or a model can bear the name too.
      : key === "variants" && Array.isArray(value) ? overlayVariants(list(existing), list(value)) : value;
  }
  return merged;
}

/** A model's variants are a list whose entries opencode matches by id. */
function overlayVariants(base: unknown[], over: unknown[]): unknown[] {
  const merged = [...base];
  for (const variant of over.filter(isObject)) {
    const index = merged.findIndex((entry) => object(entry).id === variant.id);
    if (index < 0) merged.push(variant);
    else merged[index] = overlay(object(merged[index]), variant);
  }
  return merged;
}

function carriesContext(config: JsonObject): boolean {
  return list(config.instructions).length > 0 || list(config.skills).length > 0 ||
    Object.values(object(object(config.mcp).servers)).some((server) => object(server).disabled !== true) ||
    Object.values(object(config.agents)).some((agent) => typeof object(agent).system === "string");
}

/**
 * What an ordered list of rules leaves of an action, the last matching rule
 * deciding each resource: every resource denied, some resource granted, or
 * neither.
 */
function ruling(rules: unknown[], action: string): "denied" | "granted" | null {
  let result: "denied" | "granted" | null = null;
  for (const rule of rules.map(object)) {
    if (typeof rule.action !== "string" || !permissionPatternCovers(rule.action, action)) continue;
    if (rule.effect !== "deny") result = "granted";
    else if (rule.resource === "*") result = "denied";
  }
  return result;
}

/** opencode hides a tool from an agent whose rules deny every use of it. */
function verifyStrips(agents: ResolvedAgent[], strip: readonly StrippableCapability[]): void {
  for (const capability of strip) {
    for (const tool of OPENCODE_2_STRIP_TOOLS[capability]) {
      const agent = agents.find(({ permissions }) => ruling(permissions, tool) !== "denied");
      if (agent === undefined) continue;
      throw new CapabilityStripUnsupportedError("opencode", capability,
        `opencode's resolved agent ${JSON.stringify(agent.id)} is not denied every use of ${tool}`);
    }
  }
}
