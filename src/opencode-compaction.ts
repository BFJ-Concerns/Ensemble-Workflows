import { access, writeFile } from "node:fs/promises";
import path from "node:path";

import { parseConfigContent } from "./opencode-launch-config.js";
import { isObject, list, object, overlay, parseObject } from "./opencode-json.js";
import { createOpenCodePrivateDirectory, resolvedConfigText } from "./opencode-lean-profile.js";

import type { CompactionSettings } from "./compaction.js";
import type { OpenCodeAnswer } from "./opencode-launch-config.js";
import type { JsonObject } from "./types.js";

/**
 * How a held opencode worker's compaction settings reach opencode: laid over
 * the configuration its commands are launched with, in
 * `OPENCODE_CONFIG_CONTENT` (measured on opencode 1.19.6 and 2.6.6).
 */

/** What one launch does about the compactions made under it. */
export interface OpenCodeCompaction {
  atTokens?: number | undefined;
  /** What every summary of the session is written to. */
  prompt?: string | undefined;
  /** What the one summary asked for in this launch should keep. */
  focus?: string | undefined;
}

/** One request to an opencode server, and the body it answers. */
export type OpenCodeAsk = (request: string, send?: { body: JsonObject }) => Promise<OpenCodeAnswer>;

/** The environment a launch's compaction settings make. */
export interface ArrangedCompaction {
  env: NodeJS.ProcessEnv;
  /** The settings that could not be laid over the configuration, each with the reason. */
  unapplied?: Partial<Record<keyof CompactionSettings | "focus", string>>;
  /** Whether the prompt or focus has gone into a summary, where opencode can be told of them and not use them. */
  instructed?: () => Promise<boolean>;
  close?: () => Promise<void>;
}

/** The sizes opencode compacts a model's conversation by. A size of 0 is one it does not know. */
export interface OpenCodeModelLimits {
  context: number;
  output: number;
  input?: number;
}

export function modelLimits(model: unknown): OpenCodeModelLimits | null {
  const { limit } = object(model);
  if (!isObject(limit)) return null;
  const size = (value: unknown): number => typeof value === "number" && value > 0 ? value : 0;
  const input = size(limit.input);
  return { context: size(limit.context), output: size(limit.output), ...(input === 0 ? {} : { input }) };
}

/** `provider/model`, whose model can itself hold a slash. */
export function splitRoute(providerModel: string): { provider: string; model: string } {
  const at = providerModel.indexOf("/");
  return { provider: providerModel.slice(0, at), model: providerModel.slice(at + 1) };
}

function joined(...instructions: Array<string | undefined>): string {
  return instructions.filter((text) => text !== undefined).join("\n\n");
}

/** The model's own limits, from what `opencode models <provider> --verbose` prints: each model's name on a line, and its settings below it. */
export function openCode1ModelLimits(listing: string, providerModel: string): OpenCodeModelLimits | null {
  const lines = listing.split(/\r?\n/);
  const named = lines.findIndex((line) => line.trim() === providerModel);
  if (named === -1) return null;
  const end = lines.indexOf("}", named);
  return end === -1 ? null : modelLimits(parseObject(lines.slice(named + 1, end + 1).join("\n")));
}

/**
 * opencode 1 compacts where a model call leaves less than `reserved` of the
 * model's input limit, or its context less the longest reply where no input
 * limit is set. So the threshold is given as that limit, with nothing
 * reserved. One past the model's own limit is left out: opencode compacts
 * before then as it is.
 *
 * The prompt takes the place of opencode's own system prompt for its summary
 * agent. A focus follows it, or follows opencode's own where there is none.
 */
export async function arrangeOpenCode1Compaction(
  env: NodeJS.ProcessEnv, providerModel: string, { atTokens, prompt, focus }: OpenCodeCompaction,
  read: { limits: () => Promise<OpenCodeModelLimits | null>; ownPrompt: () => Promise<string | undefined> }
): Promise<ArrangedCompaction> {
  // opencode gives the account of a configuration it cannot read.
  const injected = parseConfigContent(env.OPENCODE_CONFIG_CONTENT || "{}");
  if (injected === null) return { env };
  let settings: JsonObject = {};
  let unapplied: ArrangedCompaction["unapplied"];
  if (atTokens !== undefined) {
    const limits = await read.limits();
    if (limits === null) unapplied = { atTokens: "opencode did not list the model's own limits, among which its threshold is set" };
    const { provider, model } = splitRoute(providerModel);
    const own = limits === null ? 0 : limits.input ?? limits.context - limits.output;
    settings = limits === null || (limits.context > 0 && atTokens >= own) ? { compaction: { auto: true } } : {
      compaction: { auto: true, reserved: 0 },
      provider: { [provider]: { models: { [model]: { limit: { context: limits.context || atTokens, output: limits.output, input: atTokens } } } } }
    };
  }
  if (prompt !== undefined || focus !== undefined) {
    const base = prompt ?? await read.ownPrompt();
    if (base === undefined) return { env, unapplied: { focus: "opencode did not show the prompt of its own that a focus has to follow" } };
    const text = joined(base, focus);
    settings = { ...settings, agent: { compaction: { prompt: text } } };
  }
  return {
    ...(unapplied === undefined ? {} : { unapplied }),
    env: {
      ...env,
      ...(atTokens === undefined ? {} : { OPENCODE_DISABLE_AUTOCOMPACT: undefined }),
      OPENCODE_CONFIG_CONTENT: withSettings(injected, settings)
    }
  };
}

/** The operator's own text keeps its variable references, which opencode has yet to expand; what is laid over it holds none. */
function withSettings(injected: JsonObject, settings: JsonObject): string {
  const agent = object(object(settings.agent).compaction);
  const prompt = typeof agent.prompt === "string" ? agent.prompt : undefined;
  if (prompt === undefined) return JSON.stringify(overlay(injected, settings));
  const text = JSON.stringify(overlay(injected, { ...settings, agent: { compaction: { prompt: PROMPT_PLACE } } }));
  return text.replace(JSON.stringify(PROMPT_PLACE), () => JSON.stringify(prompt).replace(/\{(?=(?:env|file):)/g, "\\u007b"));
}

const PROMPT_PLACE = "ensemble:compaction-prompt";

/** How long opencode 2 may take to list the model, whose providers it goes on loading after its server answers. */
const MODEL_LISTING_MS = 10_000;
const MODEL_LISTING_POLL_MS = 100;

/** The model's own limits, as an opencode 2 server working in `cwd` gives them. */
export async function openCode2ModelLimits(ask: OpenCodeAsk, providerModel: string, cwd: string): Promise<OpenCodeModelLimits | null> {
  const { provider, model } = splitRoute(providerModel);
  const request = `/api/model?${new URLSearchParams({ "location[directory]": cwd })}`;
  for (const deadline = Date.now() + MODEL_LISTING_MS; ;) {
    const answer = await ask(request);
    if ("failure" in answer) return null;
    const listed = list(parseObject(answer.stdout)?.data).map(object).find(({ id, providerID }) => id === model && providerID === provider);
    if (listed !== undefined) return modelLimits(listed);
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, MODEL_LISTING_POLL_MS));
  }
}

/**
 * opencode 2 compacts before a model call that would leave less than
 * `buffer` of the smaller of the model's input and context limits. So the
 * threshold is given as the input limit, with no buffer, unless the model's
 * own is as small.
 *
 * Its summaries are written to fixed instructions, and a `compaction` agent's
 * settings do not reach them. A plugin can add to the request for one, so the
 * prompt and the focus go to it in a plugin written for the launch.
 */
export async function arrangeOpenCode2Compaction(
  env: NodeJS.ProcessEnv, providerModel: string, { atTokens, prompt, focus }: OpenCodeCompaction,
  read: { limits: () => Promise<OpenCodeModelLimits | null>; injected: () => Promise<JsonObject | null> }
): Promise<ArrangedCompaction> {
  const injected = env.OPENCODE_CONFIG_CONTENT ? await read.injected() : {};
  if (injected === null) {
    // Laid over what could not be read, the settings would take its place.
    const reason = "opencode did not show the configuration in OPENCODE_CONFIG_CONTENT, which the setting has to join";
    return { env, unapplied: { ...(atTokens === undefined ? {} : { atTokens: reason }), ...(prompt === undefined ? {} : { prompt: reason }), ...(focus === undefined ? {} : { focus: reason }) } };
  }
  let settings: JsonObject = {};
  if (atTokens !== undefined) {
    const limits = await read.limits();
    const { provider, model } = splitRoute(providerModel);
    const own = Math.min(...[limits?.input, limits?.context].filter((limit) => limit !== undefined && limit > 0) as number[]);
    settings = atTokens >= own ? { compaction: { auto: true } } : {
      compaction: { auto: true, background: false, buffer: 0 },
      providers: { [provider]: { models: { [model]: { limit: { input: atTokens } } } } }
    };
  }
  const arranged = { ...env };
  if (prompt === undefined && focus === undefined) {
    arranged.OPENCODE_CONFIG_CONTENT = resolvedConfigText(overlay(injected, settings));
    return { env: arranged };
  }
  const { directory, close } = await createOpenCodePrivateDirectory();
  try {
    const instructed = path.join(directory, "instructed");
    // opencode takes a plugin of the configuration's from a directory alone.
    await writeFile(path.join(directory, "package.json"),
      JSON.stringify({ name: "ensemble-compaction", version: "1.0.0", type: "module", main: "index.js" }), { mode: 0o600 });
    await writeFile(path.join(directory, "index.js"), instructingPlugin(joined(prompt, focus), instructed), { mode: 0o600 });
    arranged.OPENCODE_CONFIG_CONTENT = resolvedConfigText(overlay(injected, { ...settings, plugins: [...list(injected.plugins), directory] }));
    return { env: arranged, instructed: () => access(instructed).then(() => true, () => false), close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** An opencode 2 plugin that adds `text` to the system prompt of every summary's request, and leaves the file `instructed` once it has. */
function instructingPlugin(text: string, instructed: string): string {
  return `import { writeFileSync } from "node:fs";

export default {
  id: "ensemble.compaction",
  setup: async (host) => {
    await host.session.hook("compaction", (request) => {
      request.system.push({ type: "text", text: ${JSON.stringify(text)} });
      writeFileSync(${JSON.stringify(instructed)}, "");
    });
  }
};
`;
}
