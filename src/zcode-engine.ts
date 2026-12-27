import { ZCODE_TRANSCRIPT, transcriptContent } from "./live-transcript.js";
import { randomUUID } from "node:crypto";

import { unestablishedStopDiagnostics, type CommandContainment, type CommandStop } from "./contained-command.js";
import { CANONICAL_EFFORT_DOMAIN, isCanonicalEffort } from "./effort-resolution.js";
import { launchEnvironmentReader } from "./engine-environment.js";
import {
  AgentPromptRejectedError,
  CapabilityStripUnsupportedError,
  EngineShutdownError,
  SubstrateRefusedError,
  TurnTimeoutError,
  WhitespaceStreamError,
  ZCodeSubstrateRefusedError,
  attachFailedTurnResult,
  attachPartialWorkerText,
  attachWorkerExitStatus,
  failedTurnResultOf,
  partialWorkerTextOf,
  untilDispatched
} from "./errors.js";
import { isZCodeUnlistedRefusal } from "./failure-classification.js";
import { Scheduler } from "./scheduler.js";
import { fitsOneArgument, MAX_ARGUMENT_BYTES, runStreamedCommand, type StreamedCommandResult } from "./streamed-command.js";
import { isTokenCount, subtractUsage, tellsMoreUsage, TokenCountReader, unreadableMark } from "./usage-summary.js";
import {
  deliverableMessage,
  taskFileDiagnostics,
  taskFilePathOfLength,
  TaskFiles,
  type DeliverableMessage,
  type TaskFile
} from "./task-files.js";
import {
  carriedFailure,
  inSessionCorrection,
  laterTurnPrompt,
  LONGEST_CARRIED_FAILURE,
  openingPrompt,
  previousFailureNotice,
  taskFilePointer
} from "./worker-instructions.js";
import { DEFAULT_STOP_BOUNDS } from "./worker-scopes.js";
import { parseZCodeModel, type ZCodeModelSelection } from "./zcode-model.js";
import { defaultZCodeConcurrency } from "./concurrency-defaults.js";

import { resolveStripEnforcement, type EngineCapabilityTable, type PreparedStrip, type StrippableCapability } from "./capability-stripping.js";
import { compactionNotMade } from "./compaction.js";
import type { CompactionGaps } from "./compaction.js";
import type { EngineEffortReport } from "./effort-resolution.js";
import type {
  EngineAdapter,
  EngineAttemptContext,
  EngineAttemptResult,
  EngineInvocation,
  EngineSessionLoss,
  EngineSessionObserver,
  EngineSessionTurn,
  EngineTurnOptions,
  EngineWorkerSession,
  PreviousAttemptFailure
} from "./engines.js";
import type { LeanStartSupport } from "./lean-start.js";
import { MessageTexts } from "./message-texts.js";
import { replyCutShort } from "./reply-ending.js";
import type { WhitespaceStream } from "./whitespace-stream.js";
import type { EngineName, JsonObject, JsonSchema, RuntimeEvent, TokenUsageBreakdown, TokenUsageEvent, WorkerVariable } from "./types.js";

/**
 * The `zcode` engine drives the owner's fork of ZCode one headless run per
 * turn: `zcode --prompt=<text> --output-format stream-json` with the run's
 * provider, model and reasoning level named by `--provider`, `--model` and
 * `--reasoning-level`. The run streams each session event as a JSON line
 * and closes with a `result` line saying whether it finished, failed or
 * was cancelled. A held worker's later turns resume the same persisted
 * ZCode session (`--resume <sessionId>`), so its context and prompt cache
 * carry across turns. Read from zcode 0.17.1 on 2026-11-22.
 */

/** One run of zcode as the adapter asks for it. */
export interface ZCodeRunOptions {
  prompt: string;
  cwd: string;
  provider: string;
  model: string;
  reasoningLevel: string;
  /** The persisted session a held worker's later turn continues. */
  resume?: string;
  /** Whole tools withheld from the model for this run (`--disallowed-tools`). */
  disallowedTools?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Called once zcode has started; whatever is thrown before it, no worker ran. */
  onStarted?: () => void;
  onFirstData?: () => void;
  onData?: (chunk: string) => void;
  onCommandStop?: (stop: CommandStop) => void;
}

/** Default bound on `zcode --help` and `zcode models` inspections. */
const INSPECT_TIMEOUT_MS = 60_000;

export interface ZCodeRunner {
  run(options: ZCodeRunOptions): Promise<StreamedCommandResult>;
  /** One short command (`--help`, `models`) the adapter reads the installed zcode's abilities from. */
  inspect(args: readonly string[], signal: AbortSignal, timeoutMs?: number): Promise<StreamedCommandResult>;
  /** How a refusal names the installed zcode. */
  readonly bin: string;
}

export class ZCodeCliRunner implements ZCodeRunner {
  readonly bin: string;
  #killGraceMs: number;
  #readEnvironment: () => NodeJS.ProcessEnv;
  #commands: CommandContainment | undefined;

  constructor(bin = "zcode", options: { killGraceMs?: number; workerEnv?: Readonly<Record<string, WorkerVariable>>; commands?: CommandContainment } = {}) {
    this.bin = bin;
    this.#killGraceMs = options.killGraceMs ?? DEFAULT_STOP_BOUNDS.stopGraceMs;
    this.#readEnvironment = launchEnvironmentReader("zcode", options.workerEnv);
    this.#commands = options.commands;
  }

  /** What the next command is launched with; each use reads the declared values kept in files. */
  get #env(): NodeJS.ProcessEnv {
    return this.#readEnvironment();
  }

  async run(options: ZCodeRunOptions): Promise<StreamedCommandResult> {
    return runStreamedCommand({
      label: "zcode run",
      file: this.bin,
      args: zcodeRunArguments(options),
      cwd: options.cwd,
      env: this.#env,
      commands: this.#commands,
      timeoutMs: options.timeoutMs,
      killGraceMs: this.#killGraceMs,
      signal: options.signal,
      onStarted: options.onStarted,
      onFirstData: options.onFirstData,
      onData: options.onData,
      onCommandStop: options.onCommandStop,
      watchLine: watchZCodeLine
    });
  }

  async inspect(args: readonly string[], signal: AbortSignal, timeoutMs = INSPECT_TIMEOUT_MS): Promise<StreamedCommandResult> {
    return runStreamedCommand({
      label: `zcode ${args[0] ?? ""}`.trim(),
      file: this.bin,
      args: [...args],
      cwd: process.cwd(),
      env: this.#env,
      commands: this.#commands,
      timeoutMs,
      killGraceMs: this.#killGraceMs,
      signal
    });
  }
}

/**
 * The command line of one run. The prompt rides `--prompt=` so a prompt
 * that opens with `-` is never read as a flag.
 */
export function zcodeRunArguments(options: ZCodeRunOptions): string[] {
  return [
    `--prompt=${options.prompt}`,
    "--output-format", "stream-json",
    "--provider", options.provider,
    "--model", options.model,
    "--reasoning-level", options.reasoningLevel,
    "--cwd", options.cwd,
    ...(options.resume !== undefined ? ["--resume", options.resume] : []),
    ...(options.disallowedTools !== undefined && options.disallowedTools.length > 0
      ? ["--disallowed-tools", ...options.disallowedTools]
      : [])
  ];
}

/** The model listing `zcode models` prints: each model's reasoning levels, in the order zcode lists them, and its context window. */
export class ZCodeListing {
  #levels = new Map<string, readonly string[]>();
  #windows = new Map<string, number>();
  #failures: Map<string, string>;

  /**
   * `failures` gives, by provider, zcode's reason for each listing it could
   * not read (`"status": "failed"`, as for a NanoGPT listing that timed
   * out). Such a provider has no models here beyond those configured by name.
   */
  constructor(
    models: readonly { provider: string; model: string; reasoningLevels: readonly string[]; contextWindow?: number }[],
    failures: ReadonlyMap<string, string>
  ) {
    for (const entry of models) {
      this.#levels.set(`${entry.provider}/${entry.model}`, entry.reasoningLevels);
      if (entry.contextWindow !== undefined) this.#windows.set(`${entry.provider}/${entry.model}`, entry.contextWindow);
    }
    this.#failures = new Map(failures);
  }

  /** Why zcode could not read the provider's listing (`HTTP 401`), or undefined where it gives no such reason. */
  failure(provider: string): string | undefined {
    return this.#failures.get(provider);
  }

  /**
   * Takes what a newer `zcode models` says of every provider's failures. The
   * reasoning levels stay as the run first read them, so calls that name no
   * effort are not sent different ones as the run goes on.
   */
  correctFailures(fresh: ZCodeListing): void {
    this.#failures = new Map(fresh.#failures);
  }

  /** The reasoning levels zcode lists for the model, or undefined where it lists no such model. */
  levels(selection: ZCodeModelSelection): readonly string[] | undefined {
    return this.#levels.get(`${selection.provider}/${selection.model}`);
  }

  /** The size of the model's context window in tokens, or null where zcode lists none. */
  contextWindow(selection: ZCodeModelSelection): number | null {
    return this.#windows.get(`${selection.provider}/${selection.model}`) ?? null;
  }

  /**
   * Records levels zcode named for a model the listing lacked, as its
   * refusal of an unsupported level does (`Supported levels: …`), so the
   * rest of the run knows them without asking again.
   */
  learn(selection: ZCodeModelSelection, levels: readonly string[]): void {
    const key = `${selection.provider}/${selection.model}`;
    if (!this.#levels.has(key)) this.#levels.set(key, levels);
  }
}

/**
 * Parses `zcode models` output: `{ models: [{ provider, model,
 * reasoningLevels, ... }], listings: [{ provider, status, ... }] }`. Null
 * where the output is not that shape. zcode prints it whether or not each
 * provider's listing was read, so a parsed listing is the ability whatever
 * the command's exit status.
 */
export function parseZCodeListing(stdout: string): ZCodeListing | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.models)) return null;
  const models = parsed.models.flatMap((entry) =>
    isRecord(entry) && typeof entry.provider === "string" && typeof entry.model === "string"
      ? [{
          provider: entry.provider,
          model: entry.model,
          reasoningLevels: Array.isArray(entry.reasoningLevels)
            ? entry.reasoningLevels.filter((level): level is string => typeof level === "string")
            : [],
          ...(isTokenCount(entry.contextWindow) && entry.contextWindow > 0 ? { contextWindow: entry.contextWindow } : {})
        }]
      : []
  );
  const failures = (Array.isArray(parsed.listings) ? parsed.listings : []).flatMap((listing): [string, string][] =>
    isRecord(listing) && listing.status === "failed" && typeof listing.provider === "string" && typeof listing.reason === "string"
      ? [[listing.provider, listing.reason]] : []);
  return new ZCodeListing(models, new Map(failures));
}

/**
 * The level a dispatch with no requested effort runs at: zcode's own
 * choice for a model picked without a level, its highest listed level,
 * kept within the canonical vocabulary (a gateway's `ultra` is not a
 * reasoning level Ensemble names). A model whose levels are all outside
 * the vocabulary (`disabled`, `enabled`) takes zcode's own highest.
 */
export function defaultZCodeReasoningLevel(levels: readonly string[] | undefined): string | undefined {
  if (levels === undefined || levels.length === 0) return undefined;
  const canonical = CANONICAL_EFFORT_DOMAIN.filter((level) => levels.includes(level));
  return canonical.at(-1) ?? levels.at(-1);
}

/**
 * The tools a strip withholds, by zcode's own tool names. Skill
 * invocation is the `Skill` tool; agent spawning is the `Agent` tool and
 * the dynamic-workflow tool that starts agent runs (`CreateWorkflow`).
 * Withheld tools are not offered to the model for the run; measured
 * 2026-11-22 on zcode 0.17.1, a run's offered tool count fell from 47 to
 * 45 with `Skill` and `Agent` withheld.
 */
const STRIPPED_TOOLS: Readonly<Record<StrippableCapability, readonly string[]>> = {
  skills: ["Skill"],
  agents: ["Agent", "CreateWorkflow"]
};

export function disallowedToolsFor(strip: readonly StrippableCapability[] | undefined): string[] {
  return [...new Set((strip ?? []).flatMap((capability) => STRIPPED_TOOLS[capability]))];
}

export interface ZCodeEngineAdapterOptions {
  /** Defaults to 12. */
  concurrency?: number;
  /** Base working directory workers are dispatched from. Defaults to `process.cwd()`. */
  cwd?: string;
  runner?: ZCodeRunner;
  /** Routes zcode token usage into the runtime budget recorder. */
  onEvent?: (event: RuntimeEvent) => void;
}

export class ZCodeEngineAdapter implements EngineAdapter {
  readonly name = "zcode" satisfies EngineName;
  readonly concurrency: number;
  readonly capabilities: EngineCapabilityTable = {
    skills: { route: "config", detail: "zcode --disallowed-tools Skill withholds the skill tool from the model for the run" },
    agents: {
      route: "config",
      detail: "zcode --disallowed-tools Agent CreateWorkflow withholds the subagent and dynamic-workflow tools from the model for the run"
    }
  };

  readonly leanStart: LeanStartSupport = {
    route: "unsupported",
    detail: "zcode has no per-run switch that withholds the operator's instructions, skill listing and MCP servers"
  };

  readonly compactionGaps: CompactionGaps = {
    atTokens: "zcode sets the point at which it compacts from the model's own limits, with no setting for it; watch contextTokens and call compact()",
    prompt: "zcode writes its summaries to instructions of its own, with no setting for them; give compact() a focus instead"
  };

  #scheduler: Scheduler;
  #cwd: string;
  #runner: ZCodeRunner;
  #onEvent: ((event: RuntimeEvent) => void) | undefined;
  #usage: Promise<string> | null = null;
  #listing: Promise<ZCodeListing> | null = null;
  #inspectionAbort = new AbortController();
  #active = new Set<{ close(): Promise<void> }>();
  #files = new TaskFiles();
  #closed = false;

  constructor(options: ZCodeEngineAdapterOptions = {}) {
    this.concurrency = options.concurrency ?? defaultZCodeConcurrency();
    this.#scheduler = new Scheduler(this.concurrency);
    this.#cwd = options.cwd ?? process.cwd();
    this.#runner = options.runner ?? new ZCodeCliRunner();
    this.#onEvent = options.onEvent;
  }

  schedule<T>(task: () => Promise<T>): Promise<T> {
    return this.#scheduler.schedule(task);
  }

  // No `modelIdentity`, and a report naming no identity: a zcode model's
  // served levels are the ones zcode lists for it on that provider, so the
  // built-in table, whose rows describe the levels other routes serve (the
  // Codex route's `none` on gpt-6-luna, which the gateway refuses through
  // zcode), never stands in for the listing. The machine's own `levels`
  // map for a `zcode:provider/model` key still outranks it.

  async effortReport(model: string | undefined): Promise<EngineEffortReport | null> {
    if (model === undefined) return null;
    let selection: ZCodeModelSelection;
    let listing: ZCodeListing;
    try {
      selection = parseZCodeModel(model);
      listing = await this.#readListing();
    } catch {
      // The dispatch itself refuses a bad spelling or an unusable zcode,
      // naming why; a missing report only leaves the level to pass through.
      return null;
    }
    const listed = listing.levels(selection);
    if (listed === undefined) return null;
    const levels = Object.fromEntries(listed.filter(isCanonicalEffort).map((level) => [level, level]));
    return { identity: null, levels: Object.keys(levels).length === 0 ? null : levels };
  }

  async prepareStrip(strip: readonly StrippableCapability[]): Promise<PreparedStrip> {
    await this.#checkStrip(strip);
    return { engine: this.name, requested: strip, enforcement: resolveStripEnforcement(this.name, this.capabilities, strip) };
  }

  async #checkStrip(strip: readonly StrippableCapability[] | undefined): Promise<void> {
    const capability = strip?.[0];
    if (capability !== undefined && !/(?:^|[\s,])--disallowed-tools(?=[\s=,]|$)/.test(await this.#readUsage())) {
      throw new CapabilityStripUnsupportedError(this.name, capability, `zcode at ${this.#runner.bin} does not offer --disallowed-tools`);
    }
  }

  createInvocation(prompt: string, options: EngineTurnOptions): EngineInvocation {
    if (this.#closed) throw new EngineShutdownError(this.name);
    const turn = this.#turnSettings(options);
    const invocation = new ZCodeEngineInvocation(prompt, turn, (closed) => this.#active.delete(closed));
    this.#active.add(invocation);
    return invocation;
  }

  createSession(options: EngineTurnOptions, observer: EngineSessionObserver): EngineWorkerSession {
    if (this.#closed) throw new EngineShutdownError(this.name);
    const session = new ZCodeWorkerSession(this.#turnSettings(options), observer, (closed) => this.#active.delete(closed));
    this.#active.add(session);
    return session;
  }

  async close(): Promise<void> {
    this.#closed = true;
    const shutdown = new EngineShutdownError(this.name);
    this.#scheduler.close(shutdown);
    this.#inspectionAbort.abort(shutdown);
    const workers = [...this.#active].map(async (worker) => worker.close());
    await Promise.allSettled([this.#usage, this.#listing, ...workers]);
    await this.#files.close();
  }

  #turnSettings(options: EngineTurnOptions): ZCodeTurnSettings {
    const selection = parseZCodeModel(options.model);
    return {
      selection,
      options,
      cwd: options.cwd ?? this.#cwd,
      runner: this.#runner,
      files: this.#files,
      listing: async () => {
        // Direct adapter callers can dispatch without runtime preparation.
        await this.#checkStrip(options.strip);
        return this.#readListing();
      },
      onEvent: this.#onEvent
    };
  }

  #readUsage(): Promise<string> {
    return this.#usage ??= readZCodeUsage(this.#runner, this.#inspectionAbort.signal).catch((error: unknown) => {
      this.#usage = null;
      throw error;
    });
  }

  /** Keep even an incomplete listing so each dispatch does not wait on the same provider. */
  #readListing(): Promise<ZCodeListing> {
    return this.#listing ??= this.#readUsage()
      .then(() => readZCodeListing(this.#runner, this.#inspectionAbort.signal))
      .catch((error: unknown) => {
        this.#listing = null;
        throw error;
      });
  }
}

function zcodeRefusal(runner: ZCodeRunner, detail: string): ZCodeSubstrateRefusedError {
  return new ZCodeSubstrateRefusedError(`zcode at ${runner.bin} cannot serve the zcode engine: ${detail}`);
}

async function readZCodeUsage(runner: ZCodeRunner, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  let help: StreamedCommandResult;
  try {
    help = await runner.inspect(["--help"], signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof SubstrateRefusedError)) throw error;
    throw zcodeRefusal(runner, `it could not be run (${error.message})`);
  }
  signal.throwIfAborted();
  const usage = `${help.stdout}\n${help.stderr}`;
  const lacks = [
    ...(/--reasoning-level\b/.test(usage) && /--provider\b/.test(usage) && /--model\b/.test(usage)
      ? []
      : ["per-run model selection (--provider, --model and --reasoning-level)"]),
    ...(/^\s+models\s/m.test(usage) ? [] : ["a model listing (zcode models)"])
  ];
  if (lacks.length > 0) {
    throw zcodeRefusal(runner, `it lacks ${lacks.join(" and ")}; the engine needs a ZCode that has both`);
  }
  return usage;
}

async function readZCodeListing(runner: ZCodeRunner, signal: AbortSignal, timeoutMs?: number): Promise<ZCodeListing> {
  signal.throwIfAborted();
  let listed: StreamedCommandResult;
  try {
    listed = await runner.inspect(["models"], signal, timeoutMs);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof SubstrateRefusedError)) throw error;
    throw zcodeRefusal(runner, `its model listing could not be read (${error.message})`);
  }
  signal.throwIfAborted();
  const listing = parseZCodeListing(listed.stdout);
  if (listing === null) {
    const stderr = listed.stderr.trim();
    throw zcodeRefusal(runner, `its model listing (zcode models) did not print the expected JSON${stderr.length > 0 ? `: ${stderr}` : ""}`);
  }
  return listing;
}

/** What every turn of one dispatch shares. */
interface ZCodeTurnSettings {
  selection: ZCodeModelSelection;
  options: EngineTurnOptions;
  cwd: string;
  runner: ZCodeRunner;
  files: TaskFiles;
  listing: () => Promise<ZCodeListing>;
  onEvent: ((event: RuntimeEvent) => void) | undefined;
}

/** A one-shot zcode worker: each attempt is a fresh run, its correction riding the prompt. */
class ZCodeEngineInvocation implements EngineInvocation {
  #prompt: string;
  #settings: ZCodeTurnSettings;
  #abort = new AbortController();
  #settlement: Promise<unknown> | null = null;
  #closing: Promise<void> | null = null;
  #onClose: (invocation: ZCodeEngineInvocation) => void;

  constructor(prompt: string, settings: ZCodeTurnSettings, onClose: (invocation: ZCodeEngineInvocation) => void) {
    this.#prompt = prompt;
    this.#settings = settings;
    this.#onClose = onClose;
  }

  async runAttempt(context: EngineAttemptContext): Promise<EngineAttemptResult> {
    const settlement = untilDispatched(async (dispatched) => {
      const sent = await zcodeMessage(this.#prompt, (task) => openingRunPrompt(task, this.#settings.options.schema, context.previousFailure), this.#settings.files);
      return runZCodeAttempt(this.#settings, {
        prompt: sent.message,
        taskFile: sent.taskFile,
        resume: undefined,
        signal: this.#abort.signal,
        context,
        dispatched
      });
    });
    this.#settlement = settlement;
    try {
      return (await settlement).result;
    } finally {
      if (this.#settlement === settlement) this.#settlement = null;
    }
  }

  async close(): Promise<void> {
    this.#closing ??= (async () => {
      this.#abort.abort();
      try {
        await this.#settlement?.catch(() => undefined);
      } finally {
        this.#onClose(this);
      }
    })();
    await this.#closing;
  }
}

/**
 * One held zcode worker: a persisted ZCode session, created by its first
 * run and resumed by every later one, so the session's context and prompt
 * cache accumulate. A retry sends only the correction if ZCode is known to
 * have stored the turn's prompt. The session is lost when ZCode no longer finds it.
 */
class ZCodeWorkerSession implements EngineWorkerSession {
  #settings: ZCodeTurnSettings;
  #observer: EngineSessionObserver;
  #onClose: (session: ZCodeWorkerSession) => void;
  #sessionId: string | null = null;
  /** The level the session's first model request ran at, which every later run keeps: what is known of the model's levels can change meanwhile. */
  #level: string | undefined;
  #opened = false;
  /** How full the session's context was at its last model request, which the runs share. */
  readonly #occupancy: SessionOccupancy = { tokens: null };
  #lost: EngineSessionLoss | null = null;
  #abort = new AbortController();
  #settlement: Promise<unknown> | null = null;
  #closed = false;

  constructor(settings: ZCodeTurnSettings, observer: EngineSessionObserver, onClose: (session: ZCodeWorkerSession) => void) {
    this.#settings = settings;
    this.#observer = observer;
    this.#onClose = onClose;
  }

  beginTurn(prompt: string, turn: EngineSessionTurn): EngineInvocation {
    let turnDelivered = false;
    return {
      runAttempt: (context) => {
        // A fresh session has received neither the opening instructions nor this turn.
        if (this.#sessionId === null) {
          this.#opened = false;
          turnDelivered = false;
        }
        return this.#runTurnAttempt(prompt, turn.schema, context, turnDelivered, (level) => {
          this.#level ??= level;
          turnDelivered = true;
          this.#opened = true;
        });
      }
    };
  }

  /**
   * Runs zcode's own `/compact` on the session, bare or with what the
   * summary should keep. zcode ends the run as a success whether or not it
   * compacted, so its account of the summary it kept decides (zcode 0.17.1).
   */
  compact(focus: string | undefined): EngineInvocation {
    return {
      runAttempt: async (context) => {
        if (this.#lost !== null) return this.#lostResult();
        if (this.#closed) throw new EngineShutdownError("zcode");
        const resume = this.#sessionId;
        if (resume === null || !this.#opened) return compactionNotMade("no message has reached the zcode worker, so there is no conversation to compact");
        const message = focus === undefined ? "/compact" : `/compact ${focus.trim()}`;
        if (!zcodeMessageFits(message)) {
          return compactionNotMade(`the focus is too long: zcode takes it only in one command-line argument, which Linux bounds at ${MAX_ARGUMENT_BYTES} bytes`);
        }
        let compacted = false;
        const result = await this.#settle(resume, untilDispatched((dispatched) => runZCodeAttempt(this.#settings, {
          prompt: message,
          taskFile: null,
          resume,
          level: this.#level,
          signal: this.#abort.signal,
          context: {
            ...context,
            onCompacted: (compaction) => {
              compacted = true;
              context.onCompacted?.(compaction);
            }
          },
          occupancy: this.#occupancy,
          dispatched
        })));
        const { attemptFailure } = result;
        // zcode's own words stand where a model's would.
        const silent = { ...result, text: "", deltaText: "" };
        if (compacted || (attemptFailure !== undefined && attemptFailure.kind !== "zcode-no-model-request")) return silent;
        const account = attemptFailure?.message ?? `zcode ended the run without compacting the session${result.text === "" ? "" : `: ${result.text}`}`;
        return { ...silent, attemptFailure: compactionNotMade(account).attemptFailure! };
      }
    };
  }

  async #runTurnAttempt(
    prompt: string, schema: JsonSchema | undefined, context: EngineAttemptContext,
    turnDelivered: boolean, onPromptDelivered: (level: string) => void
  ): Promise<EngineAttemptResult> {
    if (this.#lost !== null) return this.#lostResult();
    if (this.#closed) throw new EngineShutdownError("zcode");
    const resume = this.#sessionId ?? undefined;
    const failure = context.previousFailure === undefined ? undefined : carriedFailure(context.previousFailure);
    const opening = !this.#opened || resume === undefined;
    return this.#settle(resume, untilDispatched(async (dispatched) => {
      const sent: DeliverableMessage = !opening && turnDelivered && failure !== undefined
        ? { message: inSessionCorrection(failure), taskFile: null }
        : await zcodeMessage(prompt, (task) => {
          if (opening) return openingRunPrompt(task, schema, context.previousFailure);
          const later = laterTurnPrompt({ task, ...(schema !== undefined ? { schema } : {}) });
          const notice = previousFailureNotice(failure);
          return notice === null ? later : `${notice}\n\n${later}`;
        }, this.#settings.files);
      return runZCodeAttempt(this.#settings, {
        prompt: sent.message,
        taskFile: sent.taskFile,
        resume,
        level: this.#level,
        signal: this.#abort.signal,
        context,
        occupancy: this.#occupancy,
        dispatched,
        onPromptDelivered
      });
    }));
  }

  /** Follows one run on the session to its end, and learns from it which session that is and whether zcode still has it. */
  async #settle(resume: string | undefined, settlement: Promise<ZCodeAttemptOutcome>): Promise<EngineAttemptResult> {
    this.#settlement = settlement;
    try {
      const { result, sessionId, sessionMissing } = await settlement;
      if (sessionMissing && resume !== undefined) {
        this.#noteLost(resume, result.attemptFailure?.message ?? `zcode no longer finds session ${resume}`);
        return { ...result, attemptFailure: { kind: "session-lost", message: this.#lost!.reason } };
      }
      this.#sessionId ??= sessionId;
      return result;
    } catch (error) {
      // A run stopped mid-turn still created its session: keep it for the retry.
      this.#sessionId ??= sessionIdOfFailure(error);
      throw error;
    } finally {
      if (this.#settlement === settlement) this.#settlement = null;
    }
  }

  #noteLost(sessionId: string, reason: string): void {
    if (this.#closed || this.#lost !== null) return;
    this.#lost = { nativeSession: sessionId, reason, observedAt: Date.now() };
    try { this.#observer.onLost(this.#lost); }
    catch { /* Observability cannot fail a turn. */ }
  }

  #lostResult(): EngineAttemptResult {
    return {
      text: "", deltaText: "", durationMs: null, firstDeltaMs: null, items: {}, tokenUsageEvents: [],
      attemptFailure: { kind: "session-lost", message: this.#lost!.reason }
    };
  }

  async close(): Promise<void> {
    // The session persists in zcode's own store between runs; nothing
    // runs between turns, so closing stops any turn still in flight.
    if (this.#closed) return;
    this.#closed = true;
    this.#abort.abort();
    try {
      await this.#settlement?.catch(() => undefined);
    } finally {
      this.#onClose(this);
    }
  }
}

const sessionIdsOfFailures = new WeakMap<Error, string>();

function sessionIdOfFailure(error: unknown): string | null {
  return error instanceof Error ? sessionIdsOfFailures.get(error) ?? null : null;
}

/**
 * A run that starts a worker's session: the shared opening prompt, with
 * the failure of an earlier attempt the session never saw.
 */
function openingRunPrompt(task: string, schema: JsonSchema | undefined, previousFailure: PreviousAttemptFailure | undefined): string {
  return openingPrompt({
    task,
    ...(schema !== undefined ? { schema } : {}),
    ...(previousFailure !== undefined ? { previousFailure: carriedFailure(previousFailure) } : {})
  });
}

/** Whether a run can be given this message: zcode takes it only as one command-line argument (`--prompt=`). */
function zcodeMessageFits(message: string): boolean {
  return fitsOneArgument(`--prompt=${message}`);
}

/** A message for zcode: the whole task where it fits one argument, else a pointer to the task's file. */
function zcodeMessage(task: string, assemble: (task: string) => string, files: TaskFiles): Promise<DeliverableMessage> {
  return deliverableMessage(task, assemble, zcodeMessageFits, files);
}

/**
 * Refuses, before any worker spawns, a call zcode could not be given even
 * with its task in a file: one whose schema alone, with the worker's
 * instructions, passes the one command-line argument a run takes its
 * prompt as, which Linux bounds at 128 KiB. A task of any length fits,
 * since one too long for the argument goes to the worker as a file. The
 * bound is judged on the longest text a run is sent, the opening prompt
 * with room for the longest failure a retry carries and a pointer naming
 * a path as long as the task file would have. A later turn's prompt and an
 * in-session correction are shorter.
 */
export function assertZCodePromptFits(prompt: string, schema: JsonSchema | undefined): void {
  const longest = (task: string): string => openingRunPrompt(task, schema, LONGEST_CARRIED_FAILURE);
  if (zcodeMessageFits(longest(prompt)) || zcodeMessageFits(longest(taskFilePointer(taskFilePathOfLength())))) return;
  throw new AgentPromptRejectedError(
    `the zcode engine cannot be given this call: zcode takes a prompt only as one command-line argument, ` +
    `which Linux bounds at ${MAX_ARGUMENT_BYTES} bytes (128 KiB); a task too long for that goes to the worker as a file, ` +
    `but this call's schema is ${Buffer.byteLength(JSON.stringify(schema ?? null), "utf8")} bytes, too long to send even then ` +
    "once the worker's instructions and room for a retry's correction are counted; shorten the schema, " +
    "or dispatch it on an engine that takes longer prompts"
  );
}

/** How many tokens a session's context held at its last model request; null where that is not known. */
interface SessionOccupancy {
  tokens: number | null;
}

interface ZCodeAttemptRequest {
  prompt: string;
  /** The file the turn's task went to, where it was too long for the argument. */
  taskFile: TaskFile | null;
  resume: string | undefined;
  /** The level a held session is already running at. */
  level?: string | undefined;
  signal: AbortSignal;
  context: EngineAttemptContext;
  /** What a held session's runs share of how full its context is. */
  occupancy?: SessionOccupancy;
  /** Told as the attempt's first run starts. */
  dispatched: () => void;
  /** Told the run's reasoning level as a model first gets the prompt. */
  onPromptDelivered?: (level: string) => void;
}

interface ZCodeAttemptOutcome {
  result: EngineAttemptResult;
  sessionId: string | null;
  /** zcode reported the resumed session missing (`Session not found`). */
  sessionMissing: boolean;
}

/** The level a dispatch asked for: the resolved effort's native name, else the requested effort; undefined where it asked for none. */
function requestedReasoningLevel(options: EngineTurnOptions): string | undefined {
  return options.effortResolution?.dispatched ?? options.effort;
}

/**
 * The level sent when a dispatch asked for none and the listing does not
 * have the model, as when the model's provider did not answer the listing.
 * zcode names no model without a level, so one is sent; a model that does
 * not serve it is refused before any request, naming the levels it does,
 * and the run is made again at zcode's own choice among those.
 */
const UNLISTED_MODEL_LEVEL = "medium";

/** The levels zcode's refusal of an unsupported level names (`… Supported levels: low, high.`), or null. */
export function supportedLevelsOfRefusal(message: string): string[] | null {
  const match = /\bUnsupported reasoning level "[^"]*".*\bSupported levels: ([^\n]*?)\.?\s*$/m.exec(message);
  if (match === null) return null;
  const levels = match[1]!.split(",").map((level) => level.trim()).filter((level) => level.length > 0);
  return levels.length === 0 ? null : levels;
}

/**
 * Why the provider of a run zcode refused as unlisted has no listing, or
 * null where zcode gives no reason. Read again rather than relying only on
 * the run's kept listing, since a key or provider can go bad or be put right
 * while the run goes on. Bounded by the attempt's remaining deadline when
 * `remainingMs` is set, so a stalling provider cannot hold the slot past
 * `timeoutMs`; if the fresh listing cannot finish in time or fails to run,
 * any failure already recorded on the run's kept listing stands.
 * The refusal stands whether or not this can be read.
 */
async function listingFailureBehind(
  refusal: { message: string } | null,
  settings: ZCodeTurnSettings,
  listing: ZCodeListing,
  signal: AbortSignal,
  remainingMs: number | undefined
): Promise<string | null> {
  if (refusal === null || !isZCodeUnlistedRefusal(refusal.message) || signal.aborted) return null;
  if (remainingMs !== undefined && remainingMs <= 0) return listing.failure(settings.selection.provider) ?? null;
  const timeoutMs = remainingMs === undefined ? INSPECT_TIMEOUT_MS : Math.min(INSPECT_TIMEOUT_MS, remainingMs);
  const bound = new AbortController();
  const onAbort = (): void => bound.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = remainingMs === undefined ? undefined : setTimeout(() => bound.abort(), timeoutMs);
  try {
    const fresh = await readZCodeListing(settings.runner, bound.signal, timeoutMs);
    listing.correctFailures(fresh);
    return fresh.failure(settings.selection.provider) ?? null;
  } catch {
    return signal.aborted ? null : (listing.failure(settings.selection.provider) ?? null);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

async function runZCodeAttempt(settings: ZCodeTurnSettings, request: ZCodeAttemptRequest): Promise<ZCodeAttemptOutcome> {
  const stops: CommandStop[] = [];
  const startedAt = Date.now();
  try {
    const outcome = await runZCodeTurn(settings, request, (stop) => stops.push(stop));
    outcome.result.diagnostics = { ...outcome.result.diagnostics, ...unestablishedStopDiagnostics(stops) };
    return outcome;
  } catch (error) {
    if (error instanceof Error && stops.some((stop) => stop.attemptAccount !== null)) {
      const text = partialWorkerTextOf(error) ?? "";
      const result = failedTurnResultOf(error) ?? {
        text, deltaText: text, durationMs: Date.now() - startedAt, firstDeltaMs: null, items: {}, tokenUsageEvents: []
      };
      result.diagnostics = { ...result.diagnostics, ...unestablishedStopDiagnostics(stops) };
      attachFailedTurnResult(error, result);
    }
    throw error;
  }
}

async function runZCodeTurn(
  settings: ZCodeTurnSettings,
  request: ZCodeAttemptRequest,
  onCommandStop: (stop: CommandStop) => void
): Promise<ZCodeAttemptOutcome> {
  const { selection, options } = settings;
  const { context } = request;
  // Refused before any worker exists: a zcode that cannot be driven.
  const listing = await settings.listing();
  if (request.signal.aborted) throw new EngineShutdownError("zcode");
  const requested = requestedReasoningLevel(options) ?? request.level;
  const launch = async (reasoningLevel: string, earlier?: { stream: ZCodeStream; durationMs: number }) => {
    const stream = new ZCodeStream(settings, context, request.occupancy ?? { tokens: null }, listing.contextWindow(selection), () => request.onPromptDelivered?.(reasoningLevel), earlier?.stream);
    const run = await settings.runner.run({
      prompt: request.prompt,
      cwd: settings.cwd,
      provider: selection.provider,
      model: selection.model,
      reasoningLevel,
      ...(request.resume !== undefined ? { resume: request.resume } : {}),
      disallowedTools: disallowedToolsFor(options.strip),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      signal: request.signal,
      onStarted: request.dispatched,
      ...(context.onLiveEvidence !== undefined ? { onFirstData: context.onLiveEvidence } : {}),
      onData: (chunk) => stream.push(chunk),
      onCommandStop
    });
    stream.end(run.stdout);
    return { stream, run, durationMs: (earlier?.durationMs ?? 0) + run.durationMs };
  };
  let { stream, run, durationMs } = await launch(requested ?? defaultZCodeReasoningLevel(listing.levels(selection)) ?? UNLISTED_MODEL_LEVEL);
  if (requested === undefined && listing.levels(selection) === undefined && !request.signal.aborted) {
    // The level was a guess for a model the listing lacked: zcode's refusal
    // names the model's levels, and the run is made again at its own choice.
    // The attempt is both runs: its transcript holds the refused run's
    // events before the second's, and its duration is the two runs'.
    const refusal = stream.evidence().failure(run);
    const levels = refusal === null ? null : supportedLevelsOfRefusal(refusal.message);
    const level = defaultZCodeReasoningLevel(levels ?? undefined);
    if (levels !== null && level !== undefined) {
      listing.learn(selection, levels);
      ({ stream, run, durationMs } = await launch(level, { stream, durationMs }));
    }
  }
  const evidence = stream.evidence();
  const workerExit = { exitCode: run.exitCode, signal: run.signal };
  const failure = evidence.failure(run);
  const remainingMs = options.timeoutMs === undefined ? undefined : options.timeoutMs - (Date.now() - stream.startedAt);
  const listingFailure = run.deadlineExpired === true || run.whitespaceLimitReached === true
    ? null
    : await listingFailureBehind(failure, settings, listing, request.signal, remainingMs);
  // An attempt that gives no answer keeps all the worker wrote.
  const text = evidence.streamedText || evidence.modelResponse;
  const base = {
    text,
    deltaText: evidence.streamedText,
    durationMs,
    firstDeltaMs: evidence.firstTextAt === null ? null : evidence.firstTextAt - stream.startedAt,
    items: {},
    tokenUsageEvents: evidence.usageEvents,
    transcripts: evidence.transcripts,
    ...(evidence.resolvedModel !== null ? { resolvedModel: evidence.resolvedModel } : {}),
    ...(evidence.resolvedEffort !== null ? { resolvedEffort: evidence.resolvedEffort } : {}),
    diagnostics: { zcode: {
      ...evidence.diagnostics(run),
      ...(listingFailure !== null ? { listing_failure: { provider: selection.provider, reason: listingFailure } } : {}),
      ...taskFileDiagnostics(request.taskFile)
    } } as JsonObject
  } satisfies EngineAttemptResult;

  if (request.signal.aborted) {
    // A cancelled worker is the run's teardown, not a zcode failure.
    throw attachWorkerExitStatus(attachPartialWorkerText(new EngineShutdownError("zcode"), text), workerExit);
  }
  if (run.whitespaceLimitReached === true || run.deadlineExpired === true) {
    const error = run.whitespaceLimitReached === true
      ? new WhitespaceStreamError()
      : new TurnTimeoutError(`zcode turn timed out after ${options.timeoutMs}ms`, {
          kind: "turn",
          timeoutMs: options.timeoutMs ?? 0,
          threadId: evidence.sessionId ?? `zcode-no-session-${randomUUID()}`
        });
    attachFailedTurnResult(error, { ...base, workerExit });
    if (evidence.sessionId !== null) sessionIdsOfFailures.set(error, evidence.sessionId);
    throw attachWorkerExitStatus(attachPartialWorkerText(error, text), workerExit);
  }
  if (failure !== null && listingFailure !== null) {
    failure.message += ` (\`zcode models\` could not list provider ${JSON.stringify(selection.provider)}: ${listingFailure})`;
  }
  return {
    result: failure === null ? { ...base, text: evidence.answer } : { ...base, attemptFailure: failure, workerExit },
    sessionId: evidence.sessionId,
    sessionMissing: failure?.kind === "zcode-run-error" && /^zcode run failed: Session not found\b/.test(failure.message)
  };
}

/** The whitespace-stream bound on zcode's event stream: streamed text, and tool or reasoning activity. */
export function watchZCodeLine(line: string, whitespace: WhitespaceStream): void {
  const event = parseLine(line);
  if (!isRecord(event)) return;
  const payload = isRecord(event.payload) ? event.payload : {};
  if (event.type === "model.streaming") {
    if (payload.kind === "text_delta" && typeof payload.delta === "string") {
      whitespace.observeText(payload.delta);
    } else if (typeof payload.kind === "string" && /^(?:reasoning|tool)_/.test(payload.kind)) {
      whitespace.observeActivity();
    }
  } else if (event.type === "tool.updated") {
    whitespace.observeActivity();
  }
}

/**
 * One run's event stream, read as it arrives: each JSON line reaches the
 * live transcript and the live status, each completed model request's
 * usage reaches the budget, and the closing `result` line says how the
 * run ended.
 */
class ZCodeStream {
  /** When the attempt's first run started. */
  readonly startedAt: number;
  #settings: ZCodeTurnSettings;
  #context: EngineAttemptContext;
  readonly #occupancy: SessionOccupancy;
  /** The size of the dispatched model's context window, or null where zcode lists none. */
  #contextWindow: number | null;
  #onPromptDelivered: (() => void) | undefined;
  /** Events of the attempt's earlier runs, which its transcript keeps before this run's. */
  #earlierEvents: readonly unknown[];
  #buffer = "";
  #events: unknown[] = [];
  #result: Record<string, unknown> | null = null;
  #sessionId: string | null = null;
  #messages = new MessageTexts();
  /** Whether the run asked a model for anything. */
  #modelAsked = false;
  /** What a `UserPromptSubmit` hook that blocked the prompt gave as its reason. */
  #blockReason: string | null = null;
  #firstTextAt: number | null = null;
  /** The compactions already told of, by zcode's ids for them. */
  readonly #boundaries = new Set<string>();
  /** Each completed request's usage, by its id. */
  #requests = new Map<string, TokenUsageBreakdown>();
  /** The run's own usage, from its closing result. */
  #resultUsage: TokenUsageBreakdown | null = null;
  #reported: TokenUsageBreakdown | null = null;
  #liveUsage: TokenUsageEvent[] = [];
  #resolvedModel: string | null = null;
  #resolvedEffort: string | null = null;
  #turnError: Record<string, unknown> | null = null;
  /** Why the worker's own last model reply ended (`stop`, `tool-calls`, `length`, `content-filter`). */
  #lastReplyFinish: unknown = null;
  /** The session the run's turns are in, by the first turn it started. */
  #turnSession: unknown = null;
  /** Whether the last turn begun there has ended as a success. zcode then waits for background work before its `result`. */
  #turnSucceeded = false;

  /** `earlier` is the stream of a run the same attempt made before this one. */
  constructor(
    settings: ZCodeTurnSettings, context: EngineAttemptContext, occupancy: SessionOccupancy, contextWindow: number | null,
    onPromptDelivered: (() => void) | undefined, earlier?: ZCodeStream
  ) {
    this.#settings = settings;
    this.#context = context;
    this.#occupancy = occupancy;
    this.#contextWindow = contextWindow;
    this.#onPromptDelivered = onPromptDelivered;
    this.startedAt = earlier?.startedAt ?? Date.now();
    this.#earlierEvents = earlier === undefined ? [] : earlier.#allEvents();
  }

  #allEvents(): unknown[] {
    return [...this.#earlierEvents, ...this.#events];
  }

  push(chunk: string): void {
    this.#buffer += chunk;
    const lines = this.#buffer.split(/\r?\n/);
    this.#buffer = lines.pop() ?? "";
    for (const line of lines) this.#line(line);
  }

  /** Reads whatever the chunks did not deliver: a final unterminated line. */
  end(stdout: string): void {
    if (this.#events.length === 0 && this.#buffer.length === 0 && stdout.length > 0) {
      // A runner that delivered no chunks (a test double) hands over the whole output here.
      this.push(stdout);
    }
    if (this.#buffer.trim().length > 0) this.#line(this.#buffer);
    this.#buffer = "";
  }

  #line(line: string): void {
    const event = parseLine(line);
    if (event === undefined) return;
    this.#events.push(event);
    observe(() => this.#context.onTranscriptEvent?.(event));
    observe(() => this.#context.onOutput?.());
    if (!isRecord(event)) return;
    if (typeof event.sessionId === "string") this.#sessionId = event.sessionId;
    if (event.type === "result") {
      this.#result = event;
      if (event.usage !== undefined && event.usage !== null) this.#resultUsage = usageBreakdown(event.usage);
      this.#report();
      return;
    }
    const payload = isRecord(event.payload) ? event.payload : null;
    if (payload === null) return;
    if (event.type === "turn.started") this.#turnSession ??= event.sessionId;
    if ((event.type === "turn.started" || event.type === "turn.completed") && event.sessionId === this.#turnSession) {
      this.#turnSucceeded = event.type === "turn.completed" && payload.resultType === "success";
    }
    if (event.type === "model.streaming" && payload.kind === "text_delta" && typeof payload.delta === "string") {
      this.#messages.add(payload.assistantMessageId, payload.delta);
      this.#modelAsked = true;
      this.#firstTextAt ??= Date.now();
    } else if (event.type === "turn.failed" && isRecord(payload.error)) {
      this.#turnError = payload.error;
    } else if (event.type === "session.updated" && payload.querySource === "main_turn" && typeof payload.stopReason === "string") {
      this.#lastReplyFinish = payload.stopReason;
    } else if (event.type === "session.updated" && typeof payload.requestId === "string" && typeof payload.providerId === "string") {
      this.#request(payload, event.sessionId);
    } else if (event.type === "session.updated" && typeof payload.boundaryId === "string" && event.sessionId === this.#turnSession) {
      this.#compacted(payload.boundaryId);
    } else if (event.type === "session.updated" && payload.hookEventName === "UserPromptSubmit" && payload.outcome === "blocked") {
      this.#blockReason = stringOrNull(payload.blockReason) ?? "no reason given";
    }
  }

  /**
   * The session kept a summary in place of what came before, which more than
   * one event tells of. zcode's own counts of the two are estimates that
   * leave out the system prompt, so the last request measures the old
   * context, and the next one the new.
   */
  #compacted(boundaryId: string): void {
    if (this.#boundaries.has(boundaryId)) return;
    this.#boundaries.add(boundaryId);
    const tokensBefore = this.#occupancy.tokens;
    this.#occupancy.tokens = null;
    observe(() => this.#context.onCompacted?.({ nativeSession: this.#sessionId, tokensBefore, tokensAfter: null }));
  }

  /**
   * A model request's start names the served model; its completion carries its
   * usage. A request is also the first sign that the session holds the run's
   * prompt. `turn.started` comes before zcode runs its prompt hooks and stores
   * the prompt: a run killed there leaves a session that never saw it, and one
   * a hook blocks still ends `finished` (zcode 0.17.1).
   */
  #request(payload: Record<string, unknown>, sessionId: unknown): void {
    this.#onPromptDelivered?.();
    this.#modelAsked = true;
    const model = typeof payload.modelId === "string" ? `${payload.providerId as string}/${payload.modelId}` : null;
    const reasoning = isRecord(payload.modelCall) && isRecord(payload.modelCall.reasoning) ? payload.modelCall.reasoning : null;
    const reported = typeof reasoning?.effectiveLevel === "string" && reasoning.effectiveLevel !== "unknown"
      ? reasoning.effectiveLevel : null;
    // A request's completion carries usage and no reasoning, and a later
    // request may report its level as unknown: the level a request of the
    // same model reported stands until one reports another.
    const effective = reported ?? (model === this.#resolvedModel ? this.#resolvedEffort : null);
    if (model !== null && (model !== this.#resolvedModel || effective !== this.#resolvedEffort)) {
      this.#resolvedModel = model;
      this.#resolvedEffort = effective;
      observe(() => this.#context.onIdentity?.({ resolvedModel: model, resolvedEffort: effective }));
    }
    if (payload.durationMs === undefined) return;
    const requestId = payload.requestId as string;
    const usage = usageBreakdown(payload.usage);
    if (!tellsMoreUsage(usage, this.#requests.get(requestId) ?? null)) return;
    this.#requests.set(requestId, usage);
    // Only the worker's own turn measures its context: a subagent's request, a title's or a compaction's holds something else.
    if (sessionId === this.#turnSession && (payload.querySource ?? "main_turn") === "main_turn" && usage.unreadable === undefined && usage.totalTokens > 0) {
      this.#occupancy.tokens = usage.totalTokens;
      observe(() => this.#context.onContext?.({ tokens: usage.totalTokens, window: this.#contextWindow }));
    }
    this.#report();
  }

  /** Reports the run's spend so far, as the delta from what was reported before. */
  #report(): void {
    const requests = [...this.#requests.values()].reduce<TokenUsageBreakdown | null>((sum, usage) => sum === null ? usage : addUsage(sum, usage), null);
    const total = tellsMoreUsage(requests, this.#resultUsage) ? requests : this.#resultUsage;
    // Spend of which nothing could be read is no report of any.
    if (total === null || total.totalTokens === 0) return;
    const last = subtractUsage(total, this.#reported);
    this.#reported = total;
    if (last.totalTokens === 0 && last.unreadable === undefined) return;
    const event = this.#usageEvent(last, total);
    this.#liveUsage.push(event);
    observe(() => this.#context.onUsage?.(event));
    this.#settings.onEvent?.({ method: "thread/tokenUsage/updated", params: event.raw, receivedAt: Date.now() });
  }

  #usageEvent(last: TokenUsageBreakdown, total: TokenUsageBreakdown): TokenUsageEvent {
    const threadId = this.#sessionId ?? "zcode-no-session";
    const turnId = `${threadId}:zcode-${this.#context.attempt}-${this.#liveUsage.length + 1}`;
    return {
      threadId, turnId, last, total,
      raw: { threadId, turnId, model: `${this.#settings.selection.provider}/${this.#settings.selection.model}`, tokenUsage: { last, total } } as unknown as JsonObject
    };
  }

  /**
   * Whether the worker finished its turn: by the closing result, or by the
   * turn's own end where the process died waiting for background work. zcode
   * reports success even where a filter stopped the last reply.
   */
  #turnFinished(): boolean {
    const succeeded = this.#result === null ? this.#turnSucceeded : this.#result.outcome === "finished";
    return succeeded && !replyCutShort(this.#lastReplyFinish);
  }

  evidence() {
    const result = this.#result;
    const response = typeof result?.response === "string" ? result.response : null;
    const turnError = this.#turnError;
    const content = transcriptContent(this.#allEvents());
    return {
      /** The last message's text, as zcode's closing result gives it. */
      answer: response ?? this.#messages.latest,
      /** zcode's closing response where a model can have written it, else empty. */
      modelResponse: this.#modelAsked ? response ?? "" : "",
      streamedText: this.#messages.all,
      firstTextAt: this.#firstTextAt,
      sessionId: this.#sessionId,
      resolvedModel: this.#resolvedModel,
      resolvedEffort: this.#resolvedEffort,
      usageEvents: this.#reported === null ? [] : [this.#usageEvent(this.#reported, this.#reported)],
      transcripts: content.length === 0 ? [] : [{
        filename: ZCODE_TRANSCRIPT.filename,
        format: "jsonl" as const,
        source: ZCODE_TRANSCRIPT.source,
        content,
        ...(this.#turnFinished() ? {} : { partial: true }),
        ...(this.#sessionId !== null ? { sessionId: this.#sessionId } : {})
      }],
      diagnostics: (run: StreamedCommandResult): JsonObject => ({
        outcome: typeof result?.outcome === "string" ? result.outcome : null,
        ...(typeof result?.error === "string" ? { error: result.error } : {}),
        turn_error: turnError === null ? null : {
          code: stringOrNull(turnError.code),
          type: stringOrNull(turnError.type),
          message: stringOrNull(turnError.message),
          reason: isRecord(turnError.attribution) ? stringOrNull(turnError.attribution.reason) : null,
          source: isRecord(turnError.attribution) ? stringOrNull(turnError.attribution.source) : null
        },
        session_id: this.#sessionId,
        exit_code: run.exitCode,
        signal: run.signal,
        ...(run.stderr.trim().length > 0 ? { stderr: run.stderr.trim().slice(-4_000) } : {})
      }),
      /**
       * Why the run failed; null for a run that finished. zcode closes every
       * run it handles, a refused or failed one included, with its `result`
       * line, so a process that ended without one died under the worker:
       * killed, or crashed past zcode's own handling. A run that finished
       * without asking a model for anything answered nothing: its response is
       * a prompt hook's reason for blocking the prompt, or zcode's own words.
       */
      failure: (run: StreamedCommandResult): { kind: "zcode-run-error" | "zcode-no-model-request" | "zcode-worker-lost"; message: string } | null => {
        const stderr = run.stderr.trim().replace(/^Error: /, "").split("\n")[0] ?? "";
        if (result === null) {
          const ending = run.signal !== null ? `was killed by ${run.signal}` : `exited with code ${run.exitCode ?? "unknown"}`;
          return {
            kind: "zcode-worker-lost",
            message: `zcode ${ending} before its closing result${stderr.length > 0 ? `: ${stderr}` : ""}`
          };
        }
        const outcome = result.outcome;
        if (outcome === "finished" && run.exitCode === 0) {
          if (this.#modelAsked) return null;
          return {
            kind: "zcode-no-model-request",
            message: this.#blockReason !== null
              ? `zcode's UserPromptSubmit hook blocked the prompt, so no model saw the task: ${this.#blockReason}`
              : `zcode finished without asking a model for anything, as it does where a hook blocks the prompt; it said: ${response || "nothing"}`
          };
        }
        const runError = (message: string) => ({ kind: "zcode-run-error" as const, message: `zcode run failed: ${message}` });
        if (outcome === "cancelled") return runError("the run was cancelled");
        if (typeof result.error === "string") return runError(result.error);
        if (stderr.length > 0) return runError(stderr);
        return runError(`exit code ${run.exitCode ?? "unknown"}${run.signal !== null ? `, signal ${run.signal}` : ""}`);
      }
    };
  }
}

/** zcode's usage fields as a breakdown: input includes its cached share, output its reasoning. */
function usageBreakdown(reported: unknown): TokenUsageBreakdown {
  const usage = isRecord(reported) ? reported : {};
  const counts = new TokenCountReader();
  const reportedTotal = counts.optional(usage.totalTokens);
  // The total covers a share zcode leaves out.
  const share = (value: unknown): number => (reportedTotal === undefined ? counts.required(value) : counts.optional(value)) ?? 0;
  const input = share(usage.inputTokens);
  const output = share(usage.outputTokens);
  const cacheRead = counts.optional(usage.cacheReadTokens) ?? 0;
  const cacheWrite = counts.optional(usage.cacheWriteTokens);
  const reasoning = counts.optional(usage.reasoningTokens);
  return {
    cachedInputTokens: cacheRead + (cacheWrite ?? 0),
    ...(cacheWrite !== undefined ? { cacheCreationInputTokens: cacheWrite } : {}),
    inputTokens: input,
    outputTokens: output,
    ...(reasoning !== undefined ? { reasoningOutputTokens: reasoning } : {}),
    totalTokens: reportedTotal ?? input + output,
    ...counts.mark
  };
}

/** Sums two requests' usage. A class either left out is no part of the sum. */
function addUsage(left: TokenUsageBreakdown, right: TokenUsageBreakdown): TokenUsageBreakdown {
  const creation = left.cacheCreationInputTokens === undefined || right.cacheCreationInputTokens === undefined
    ? undefined : left.cacheCreationInputTokens + right.cacheCreationInputTokens;
  const reasoning = left.reasoningOutputTokens === undefined || right.reasoningOutputTokens === undefined
    ? undefined : left.reasoningOutputTokens + right.reasoningOutputTokens;
  return {
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    ...(creation !== undefined ? { cacheCreationInputTokens: creation } : {}),
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    ...(reasoning !== undefined ? { reasoningOutputTokens: reasoning } : {}),
    totalTokens: left.totalTokens + right.totalTokens,
    ...unreadableMark((left.unreadable ?? 0) + (right.unreadable ?? 0))
  };
}

function observe(callback: () => void): void {
  try { callback(); } catch { /* Observability cannot fail a worker. */ }
}

function parseLine(line: string): unknown {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return { type: "raw", text: line };
  }
}


function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
