import { randomBytes, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { open, rm, type FileHandle } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import path from "node:path";

import { unestablishedStopDiagnostics, type CommandContainment, type CommandStop } from "./contained-command.js";
import { compactionNotMade } from "./compaction.js";
import { providerDiagnostics } from "./provider-error.js";
import { launchEnvironmentReader } from "./engine-environment.js";
import { isOpenCodeVariantRefusal, LEAN_OPENCODE_ADVICE } from "./failure-classification.js";
import {
  EngineShutdownError,
  SubstrateRefusedError,
  TurnTimeoutError,
  WhitespaceStreamError,
  attachFailedTurnResult,
  attachPartialWorkerText,
  attachWorkerExitStatus,
  failedTurnResultOf,
  markUndispatched,
  partialWorkerTextOf,
  untilDispatched,
  workerExitStatusOf
} from "./errors.js";
import { openCodeCommandFailure, openCodeConfigurationFault } from "./opencode-command-failure.js";
import { OPENCODE_TRANSCRIPT, transcriptContent } from "./live-transcript.js";
import type { CompactionControl, CompactionReport, CompactionSettings } from "./compaction.js";
import type { ArrangedCompaction, OpenCodeAsk, OpenCodeCompaction, OpenCodeModelLimits } from "./opencode-compaction.js";
import type { OpenCodeAnswer, OpenCodeLaunchConfig } from "./opencode-launch-config.js";
import { sweepAbandonedOpenCodeProfiles } from "./opencode-lean-profile.js";
import { object } from "./opencode-json.js";
import { passedOverAccount, type PassedOverReading } from "./opencode-passed-over-configuration.js";
import { openCodeReleaseOf, type OpenCodeInquiry, type OpenCodeRelease } from "./opencode-release.js";
import type { SubagentSessions, SubagentUsageDiagnostic } from "./opencode-subagent-sessions.js";
import { isTokenCount, subtractUsage, tellsMoreUsage, unreadableMark } from "./usage-summary.js";
import { DEFAULT_RETRY_PROMISE_SILENCE_TIMEOUT_MS, type RetryPromiseSign } from "./retry-promises.js";
import { commandEnding, runStreamedCommand, type StreamedCommandResult } from "./streamed-command.js";
import { openingPrompt } from "./worker-instructions.js";
import { DEFAULT_STOP_BOUNDS } from "./worker-scopes.js";

import { replyCutShort } from "./reply-ending.js";
import type { WhitespaceStream } from "./whitespace-stream.js";

import type { StrippableCapability } from "./capability-stripping.js";
import type {
  EngineAttemptContext,
  PreviousAttemptFailure,
  EngineAttemptResult,
  EngineInvocation,
  EngineTurnOptions
} from "./engines.js";
import { joinMessageTexts, MessageTexts } from "./message-texts.js";
import type { ContextOccupancy, EngineTranscriptArtifact, JsonObject, RuntimeEvent, TokenUsageBreakdown, TokenUsageEvent, WorkerVariable } from "./types.js";

export interface OpenCodeRunner {
  run(options: OpenCodeRunOptions): Promise<OpenCodeRunResult>;
  /** Has opencode compact a session, under the configuration its worker's runs are given. Optional: without it, none can be asked for. */
  compactSession?(options: OpenCodeCompactOptions): Promise<OpenCodeCompactResult>;
  exportSession(sessionId: string, cwd: string, signal?: AbortSignal, onCommandStop?: (stop: CommandStop) => void): Promise<OpenCodeSessionExportResult>;
  /** Reads the sessions a worker's subagents ran in, and theirs. Aborting ends the reading with what it has. */
  subagentSessions(sessionId: string, cwd: string, signal?: AbortSignal, onCommandStop?: (stop: CommandStop) => void): Promise<SubagentSessions>;
  /** Deletes a session from opencode's own store. Resolves to what prevented it, or null once it is gone. */
  deleteSession(sessionId: string, cwd: string, onCommandStop?: (stop: CommandStop) => void, timeoutMs?: number): Promise<string | null>;
}

export type OpenCodeSessionExportResult =
  | { status: "ok"; stdout: string }
  | {
      status: "command-failed";
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stderr: string;
      /** Set where opencode could not be started at all. */
      refusal?: SubstrateRefusedError;
    };

/** What a worker's runs and a compaction of its session are launched with alike. */
interface OpenCodeWorkerOptions {
  cwd: string;
  providerModel: string;
  // Omitted → the subprocess is not killed on a deadline (unbounded).
  timeoutMs?: number;
  strip?: readonly StrippableCapability[];
  lean?: boolean;
  onLeanContext?: EngineAttemptContext["onLeanContext"];
  /** A held session's compaction settings. */
  compaction?: CompactionSettings;
  /** Aborting stops the command's containment (SIGTERM, escalating to SIGKILL). */
  signal?: AbortSignal;
  /** Every command stop, including one followed by a thrown runner failure. */
  onCommandStop?: (stop: CommandStop) => void;
}

export interface OpenCodeCompactOptions extends OpenCodeWorkerOptions {
  sessionId: string;
  /** What the summary should keep. */
  focus?: string;
}

export interface OpenCodeCompactResult extends CompactionOutcome {
  /** What prevented the compaction, as far as opencode's answer tells. */
  failure: string | null;
  durationMs: number;
  deadlineExpired: boolean;
  /** As on a run (`OpenCodeRunResult`). */
  turnLeftOpen?: boolean;
}

/** What became of the compaction settings a launch was given. */
interface CompactionOutcome {
  /** The settings that were not applied, each with the reason. */
  compactionUnapplied?: ArrangedCompaction["unapplied"];
  /** Whether a summary made in the launch was given the session's prompt and the focus asked for, where opencode can leave it out. */
  compactionInstructed?: boolean;
}

export interface OpenCodeRunOptions extends OpenCodeWorkerOptions {
  prompt: string;
  /** The session the run continues. Omitted, it opens one. */
  sessionId?: string;
  variant?: string;
  /** Called once, on the run's first stdout chunk — the earliest observable sign of worker output. */
  onFirstData?: () => void;
  /** Receives each stdout chunk so live accounting can advance before exit. */
  onData?: (chunk: string) => void;
}

/** What one opencode command left: its exit, its output, and whether a harness bound stopped it. */
export interface OpenCodeRunResult extends StreamedCommandResult, CompactionOutcome {
  /** The run ended without finishing or cancelling its turn, and this release will resume the turn (`OpenTurnHandling`). */
  turnLeftOpen?: boolean;
  /**
   * The run failed with nothing here stopping it, on a release that resumes
   * turns. It exits the same way when the turn failed, which closes the
   * turn, and when its private server died, which leaves the turn open.
   */
  turnMayBeOpen?: boolean;
  /** Which configuration files opencode carried on without, asked where the run failed for want of its model. */
  passedOver?: PassedOverReading;
}

/** What a held worker's runs have already booked of one subagent's session, whose own count only grows. */
export interface SubagentAccount {
  usage: TokenUsageBreakdown;
  cost: unknown;
}

/** How many usage events have been made, which numbers the next. */
export interface UsageEventCount {
  made: number;
}

/** How many tokens a session's context held at its last model call; null where that is not known. */
export interface SessionOccupancy {
  tokens: number | null;
  /** Summary ids already visible before a gap in the exports. */
  readonly seenSummaries: Set<unknown>;
  unreadCompaction?: boolean;
}

/** One turn of a held worker, as a run of it needs to know the worker's session and reports on it. */
export interface OpenCodeHeldTurn {
  /** The session to continue, or null where no run has opened one. */
  readonly sessionId: string | null;
  /** What is booked of each subagent's session, by its id. */
  readonly subagents: Map<string, SubagentAccount>;
  /** The worker's own, since its turns share their sessions and an event is told from the others there by its number. */
  readonly usageEvents: UsageEventCount;
  /** How full the session's context was at its last model call. */
  readonly occupancy: SessionOccupancy;
  /** A compaction setting turned out not to be applied. */
  compactionUnavailable(control: CompactionControl, reason: string): void;
  /** The run's whole prompt, given the ids of the prompts the session holds: none before there is one, null where it could not be read. */
  message(prompts: readonly string[] | null, previousFailure: PreviousAttemptFailure | undefined): string;
  /** opencode named the session the run is in. */
  opened(sessionId: string): void;
  /** The run was seen at work on its prompt. */
  atWork(): void;
  /** Whether work is left open in the session, which has then to be deleted once the worker is let go. */
  leftOpen(open: boolean): void;
  /** opencode no longer has the session. */
  lost(reason: string): void;
}

export type OpenCodeEngineInvocationOptions = {
  cwd: string;
  providerModel: string;
  modelKey: string;
  options: EngineTurnOptions;
  runner?: OpenCodeRunner;
  onEvent?: (event: RuntimeEvent) => void;
  /** Adapter deregistration: called exactly once, when close() completes. */
  onClose?: (invocation: OpenCodeEngineInvocation) => void;
} & (
  /** A one-shot worker, whose every attempt opens a session of its own. */
  | { prompt: string; turn?: undefined }
  /** One attempt of a held worker's turn. */
  | { turn: OpenCodeHeldTurn }
);

interface OpenCodeExport {
  info?: {
    id?: unknown;
    tokens?: unknown;
    cost?: unknown;
    model?: unknown;
  };
  messages?: unknown;
}

interface ParsedRunEvents {
  events: unknown[];
  sessionId: string | null;
}

const UNMEASURED_USAGE: TokenUsageBreakdown = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0, unreadable: 1 };

interface OpenCodeUsage {
  breakdown: TokenUsageBreakdown | null;
  cost: unknown;
}

interface OpenCodeTokenSnapshot {
  cachedInputTokens: number;
  cacheCreationInputTokens?: number;
  inputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  reportedTotal: number | null;
  hasCategorisedTokens: boolean;
}

type OpenCodeExportDiagnostic =
  | { status: "available" }
  | { status: "no-session-id" }
  | { status: "command-failed"; exit_code: number | null; signal: NodeJS.Signals | null; stderr: string }
  | { status: "parse-failed"; error: string }
  | { status: "unusable"; error: string };

/** What a worker's subagents spent: one usage event for each session that spent anything. */
interface SubagentSpend {
  events: TokenUsageEvent[];
  diagnostic?: SubagentUsageDiagnostic;
}

type ParsedExport = { ok: true; data: OpenCodeExport } | { ok: false; error: string };

export interface OpenCodeCliRunnerOptions {
  killGraceMs?: number;
  workerEnv?: Readonly<Record<string, WorkerVariable>>;
  commands?: CommandContainment;
  /** The release `bin` is known to be; omitted, the runner asks the command. */
  release?: OpenCodeRelease;
  /** Bounds a run's silence after opencode says it will retry. Defaults to 15 minutes. */
  retryPromiseSilenceTimeoutMs?: number;
}

/**
 * opencode 2 tries a step's request again at most 10 times and then fails the
 * run itself (measured on v2.6.7), so this stops only a run that would
 * otherwise go on promising.
 */
const MAX_CONSECUTIVE_OPENCODE_RETRY_PROMISES = 10;

/** Bounds each of opencode's short commands, and the server that answers one request. */
const OPENCODE_COMMAND_TIMEOUT_MS = 30_000;

/**
 * How long opencode may hold up a stop once the worker's own process has
 * ended. Reading what a stopped worker's subagents spent gets the first
 * part at most, and deleting a turn left open gets whatever the reading left.
 */
const STOP_HOLD_MS = 10_000;
const STOPPED_SUBAGENT_READ_MS = 5_000;

/** What a caller of one opencode command can stop it with, and hears about its stop. */
type CommandSupervision = Pick<OpenCodeRunOptions, "signal" | "onCommandStop">;

export class OpenCodeCliRunner implements OpenCodeRunner {
  #bin: string;
  #killGraceMs: number;
  #readEnvironment: () => NodeJS.ProcessEnv;
  #commands: CommandContainment | undefined;
  readonly #declaredRelease: OpenCodeRelease | undefined;
  #release: OpenCodeRelease | undefined;
  #releaseLookup: Promise<unknown> = Promise.resolve();
  #profileSweep: Promise<void> | undefined;
  /** The limits read so far, by the model and what else decides them. */
  readonly #modelLimits = new Map<string, OpenCodeModelLimits>();
  readonly #retryPromiseSilenceTimeoutMs: number;

  constructor(bin = "opencode", options: OpenCodeCliRunnerOptions = {}) {
    this.#bin = bin;
    this.#killGraceMs = options.killGraceMs ?? DEFAULT_STOP_BOUNDS.stopGraceMs;
    this.#readEnvironment = launchEnvironmentReader("opencode", options.workerEnv);
    this.#commands = options.commands;
    this.#declaredRelease = options.release;
    this.#release = options.release;
    this.#retryPromiseSilenceTimeoutMs = options.retryPromiseSilenceTimeoutMs ?? DEFAULT_RETRY_PROMISE_SILENCE_TIMEOUT_MS;
  }

  /** What the next command is launched with; each use reads the declared values kept in files. */
  get #env(): NodeJS.ProcessEnv {
    return this.#readEnvironment();
  }

  run(options: OpenCodeRunOptions): Promise<OpenCodeRunResult> {
    return untilDispatched((dispatched) => this.#run(options, dispatched));
  }

  async #run(options: OpenCodeRunOptions, onStarted: () => void): Promise<OpenCodeRunResult> {
    const { cwd, providerModel, variant, signal } = options;
    if (signal?.aborted) return stoppedBeforeLaunch();
    try {
      this.#profileSweep ??= sweepAbandonedOpenCodeProfiles();
      await this.#profileSweep;
      const release = await this.#installedRelease(cwd, options);
      if (signal?.aborted) return stoppedBeforeLaunch();
      const env = this.#env;
      const launch = await this.#launch(release, env, options, options.compaction);
      try {
        const result = await runStreamedCommand({
          label: "opencode run", file: this.#bin, args: release.runArguments({ providerModel, variant, cwd, sessionId: options.sessionId }),
          // As an argument, a prompt can be too long for the system or read as a flag.
          stdin: options.prompt,
          cwd, env: launch.env,
          commands: this.#commands, timeoutMs: options.timeoutMs, killGraceMs: this.#killGraceMs,
          windUpMs: release.openTurns?.cancelMs,
          signal, onStarted, onFirstData: options.onFirstData, onData: options.onData,
          onCommandStop: options.onCommandStop, watchLine: watchOpenCodeLine,
          retryPromises: {
            silenceTimeoutMs: this.#retryPromiseSilenceTimeoutMs,
            maxConsecutive: MAX_CONSECUTIVE_OPENCODE_RETRY_PROMISES,
            readLine: openCodeRetrySign
          }
        });
        const stopped = signal?.aborted === true || wasStopped(result);
        if (result.exitCode !== 0 && !stopped) this.#forgetRelease();
        Object.assign(result, await compactionOutcome(launch));
        const { openTurns } = release;
        if (openTurns === undefined || result.exitCode === 0 || result.exitCode === openTurns.cancelledExitCode) return result;
        if (result.exitCode === null || stopped) return { ...result, turnLeftOpen: true };
        if (release.readPassedOver === undefined || !modelUnavailable(result.stdout)) return { ...result, turnMayBeOpen: true };
        const passedOver = await release.readPassedOver(cwd,
          (args) => this.#answer(args, cwd, options, launch.env, launch.env === env ? cwd : undefined));
        return { ...result, turnMayBeOpen: true, passedOver };
      } finally {
        // The run's result names a session that may need deleting, so it is
        // not lost to a profile that stays. A later launcher sweeps that up.
        await launch.close?.().catch(() => undefined);
      }
    } catch (error) {
      if (signal?.aborted) return stoppedBeforeLaunch();
      this.#forgetRelease();
      throw error;
    }
  }

  /** What a worker's command is launched with: its strip or lean start, and over that what is asked of compaction. The caller closes it. */
  async #launch(
    release: OpenCodeRelease, env: NodeJS.ProcessEnv, options: OpenCodeWorkerOptions, compaction: OpenCodeCompaction | undefined
  ): Promise<CompactingLaunch> {
    const { cwd, providerModel } = options;
    // Run by hand, only a command under the worker's own environment meets the same configuration.
    const answer = (command: string[], asked: NodeJS.ProcessEnv) => this.#answer(command, cwd, options, asked, asked === env ? cwd : undefined);
    let profile: OpenCodeLaunchConfig | undefined;
    try {
      const launch = await release.prepareLaunch({
        env,
        strip: options.strip ?? [],
        lean: options.lean === true,
        onLeanContext: options.onLeanContext,
        providerModel,
        cwd,
        run: answer,
        serve: (request, asked) => this.#withServer(release, cwd, options, asked, (ask) => ask(request))
      });
      if (compaction === undefined) return launch;
      profile = launch;
      const inquiry: OpenCodeInquiry = {
        providerModel, cwd, env: launch.env,
        run: (command) => answer(command, launch.env),
        converse: async (converse) => {
          const learnt = await this.#withServer(release, cwd, options, launch.env, async (ask) => ({ learnt: await converse(ask) }));
          return "failure" in learnt ? null : learnt.learnt;
        }
      };
      const arranged = await release.arrangeCompaction(launch.env, compaction, inquiry, async () => {
        const key = JSON.stringify([providerModel, cwd, options.lean === true]);
        const limits = this.#modelLimits.get(key) ?? await release.modelLimits(inquiry);
        if (limits !== null) this.#modelLimits.set(key, limits);
        return limits;
      });
      return {
        ...arranged,
        close: async () => {
          await arranged.close?.().catch(() => undefined);
          await launch.close?.();
        }
      };
    } catch (error) {
      await profile?.close?.().catch(() => undefined);
      // File creation, writes and links can fail even after the directory
      // was made. Neither a run nor a compaction has been sent yet.
      if (options.lean === true && error instanceof Error && "syscall" in error && "code" in error) {
        throw new SubstrateRefusedError(`opencode could not prepare its isolated configuration: ${error.message}`, { cause: error });
      }
      throw error;
    }
  }

  compactSession(options: OpenCodeCompactOptions): Promise<OpenCodeCompactResult> {
    return untilDispatched(async (dispatched) => {
      const { cwd, providerModel, sessionId, signal } = options;
      this.#profileSweep ??= sweepAbandonedOpenCodeProfiles();
      await this.#profileSweep;
      const release = await this.#installedRelease(cwd, options);
      const launch = await this.#launch(release, this.#env, options, { prompt: options.compaction?.prompt, focus: options.focus });
      const startedAt = Date.now();
      const expiry = options.timeoutMs === undefined ? undefined : startedAt + options.timeoutMs;
      try {
        const unfocused = launch.unapplied?.focus;
        if (unfocused !== undefined) {
          return { failure: `the focus could not be given: ${unfocused}`, deadlineExpired: false, durationMs: 0, compactionUnapplied: launch.unapplied };
        }
        dispatched();
        const answered = await this.#withServer(release, cwd, options, launch.env,
          (ask) => release.compactSession(sessionId, providerModel, ask), { timeoutMs: options.timeoutMs });
        const failure = "failure" in answered ? answered.failure : answered.prevented;
        const deadlineExpired = failure !== null && expiry !== undefined && Date.now() >= expiry;
        return {
          failure, deadlineExpired, durationMs: Date.now() - startedAt,
          // The session may still hold the request, or a summary cut short.
          ...(release.openTurns !== undefined && failure !== null && (deadlineExpired || signal?.aborted === true || "failure" in answered || answered.turnLeftOpen === true) ? { turnLeftOpen: true } : {}),
          ...await compactionOutcome(launch)
        };
      } finally {
        await launch.close?.().catch(() => undefined);
      }
    });
  }

  /**
   * An update to another major release during a long workflow fails its workers
   * on their arguments, or refuses their strip or lean start before that, so
   * the next worker asks for the version again.
   */
  #forgetRelease(): void {
    this.#release = this.#declaredRelease;
  }

  async exportSession(sessionId: string, cwd: string, signal?: AbortSignal, onCommandStop?: (stop: CommandStop) => void): Promise<OpenCodeSessionExportResult> {
    const supervision = { ...(signal === undefined ? {} : { signal }), ...(onCommandStop === undefined ? {} : { onCommandStop }) };
    let result: StreamedCommandResult;
    try {
      const release = await this.#installedRelease(cwd, supervision);
      result = await this.#commandThroughFile(release.exportArguments(sessionId), cwd, supervision, "opencode export");
    } catch (error) {
      // The worker may already have run, so an opencode that no longer starts
      // costs its export, and whether it refuses a turn is for the caller.
      if (error instanceof OutputFileError) return { status: "command-failed", exitCode: null, signal: null, stderr: error.message };
      if (!(error instanceof SubstrateRefusedError)) throw error;
      const ending = workerExitStatusOf(error.cause);
      return {
        status: "command-failed",
        exitCode: ending?.exitCode ?? null,
        signal: (ending?.signal ?? null) as NodeJS.Signals | null,
        stderr: error.message,
        ...(ending === null ? { refusal: error } : {})
      };
    }
    if (result.exitCode !== 0) {
      return {
        status: "command-failed",
        exitCode: result.exitCode,
        signal: result.signal,
        stderr: result.stderr
      };
    }
    return { status: "ok", stdout: result.stdout };
  }

  async subagentSessions(sessionId: string, cwd: string, signal?: AbortSignal, onCommandStop?: (stop: CommandStop) => void): Promise<SubagentSessions> {
    const supervision = { ...(signal === undefined ? {} : { signal }), ...(onCommandStop === undefined ? {} : { onCommandStop }) };
    // What was read so far, which a server that fails or is stopped leaves standing.
    let read: SubagentSessions = { sessions: [] };
    try {
      const release = await this.#installedRelease(cwd, supervision);
      const { apiArguments } = release;
      if (apiArguments !== undefined) {
        // Each request is a command of its own, and one that cannot even start fails that request alone.
        return await release.subagentSessions(sessionId, (request) =>
          this.#answer(apiArguments(request), cwd, supervision, this.#env, undefined).catch((error) => ({ failure: messageOf(error) })));
      }
      // The answer is in opencode's own store: neither the project's
      // configuration nor a plugin has a part in it.
      const env = { ...this.#env, OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_PURE: "1" };
      const answered = await this.#withServer(release, cwd, supervision, env, async (get) => {
        read = await release.subagentSessions(sessionId, get);
        return read;
      });
      return "sessions" in answered ? answered : { ...read, failure: answered.failure };
    } catch (error) {
      // The worker has already run, so this costs its subagents' usage alone.
      return { ...read, failure: messageOf(error) };
    }
  }

  async deleteSession(sessionId: string, cwd: string, onCommandStop?: (stop: CommandStop) => void, timeoutMs = STOP_HOLD_MS): Promise<string | null> {
    try {
      const supervision = onCommandStop === undefined ? {} : { onCommandStop };
      const { openTurns } = await this.#installedRelease(cwd, supervision);
      if (openTurns === undefined) return null;
      // It holds up a stop, so it is given less time than a worker's other commands.
      const result = await this.#command(openTurns.deleteArguments(sessionId), cwd, supervision, this.#env, "opencode session delete", timeoutMs);
      return result.exitCode === 0 ? null : result.stderr.trim() || "opencode session delete failed";
    } catch (error) {
      return messageOf(error);
    }
  }

  /**
   * The installed release. An opencode that cannot name its version is
   * refused as the worker's substrate, before the worker exists. Callers take
   * turns, so that one asks for the version and opens the data store, each
   * under its own signal, while the others wait for it.
   */
  #installedRelease(cwd: string, supervision: CommandSupervision): Promise<OpenCodeRelease> {
    const lookup = this.#releaseLookup.then(() => this.#release ?? this.#openRelease(cwd, supervision));
    this.#releaseLookup = lookup.catch(() => undefined);
    return lookup;
  }

  async #openRelease(cwd: string, supervision: CommandSupervision): Promise<OpenCodeRelease> {
    const result = await this.#command(["--version"], cwd, supervision, this.#env);
    if (result.exitCode !== 0) {
      const ending = `\`opencode --version\` ${commandEnding(result, OPENCODE_COMMAND_TIMEOUT_MS)}`;
      const stderr = result.stderr.trim();
      throw new SubstrateRefusedError(stderr.length === 0 ? ending : `${ending}: ${stderr}`, {
        // On the cause, since it is the command's end and no worker's.
        cause: attachWorkerExitStatus(new Error(ending), { exitCode: result.exitCode, signal: result.signal })
      });
    }
    const release = openCodeReleaseOf(result.stdout);
    if (release.openingArguments !== undefined) {
      const opening = await this.#command([...release.openingArguments], cwd, supervision, this.#env);
      // The worker's own command gives the account of an opencode that cannot
      // start. The next worker opens the store again.
      if (opening.exitCode !== 0) return release;
    }
    return this.#release = release;
  }

  /**
   * One short opencode command that can print more than a pipe carries whole:
   * opencode 1 exits with success before a reader has taken all it wrote,
   * and what was left is lost (1.19.6, from 128 KiB). A file takes every
   * write as it is made.
   */
  async #commandThroughFile(args: string[], cwd: string, supervision: CommandSupervision, label: string): Promise<StreamedCommandResult> {
    const file = await openUnnamedFile().catch((error: unknown) => {
      throw new OutputFileError(`\`${label}\` was not run, because no temporary file could be opened for its output: ${messageOf(error)}`);
    });
    try {
      const result = await this.#command(args, cwd, supervision, this.#env, label, OPENCODE_COMMAND_TIMEOUT_MS, file.fd);
      const stdout = await readFromStart(file).catch((error: unknown) => {
        throw new OutputFileError(`the output of \`${label}\` could not be read back from its temporary file: ${messageOf(error)}`);
      });
      return { ...result, stdout };
    } finally {
      await file.close();
    }
  }

  /** One short opencode command, whose output is read whole. */
  #command(
    args: string[], cwd: string, supervision: CommandSupervision, env: NodeJS.ProcessEnv,
    label = `opencode ${args.find((argument) => argument !== "--standalone")}`, timeoutMs = OPENCODE_COMMAND_TIMEOUT_MS, stdoutFile?: number
  ): Promise<StreamedCommandResult> {
    return runStreamedCommand({
      label, file: this.#bin, args, cwd, env, stdoutFile,
      commands: this.#commands, timeoutMs, killGraceMs: this.#killGraceMs,
      signal: supervision.signal, onCommandStop: supervision.onCommandStop
    });
  }

  /** A short command's output, or how it failed. */
  async #answer(
    args: string[], cwd: string, supervision: CommandSupervision, env: NodeJS.ProcessEnv, rerunIn: string | undefined
  ): Promise<OpenCodeAnswer> {
    const result = await this.#command(args, cwd, supervision, env);
    return result.exitCode === 0 && result.deadlineExpired !== true
      ? { stdout: result.stdout, stderr: result.stderr }
      : { failure: openCodeCommandFailure(args, result, OPENCODE_COMMAND_TIMEOUT_MS, rerunIn) };
  }

  /**
   * What `converse` learns from an opencode server, started for it and ended
   * after it, or how the server failed. The server listens on this machine
   * alone, behind a password made for it that only its environment and the
   * requests carry.
   */
  async #withServer<T>(
    release: OpenCodeRelease, cwd: string, supervision: CommandSupervision, env: NodeJS.ProcessEnv,
    converse: (ask: OpenCodeAsk) => Promise<T>, { timeoutMs }: { timeoutMs?: number | undefined } = { timeoutMs: OPENCODE_COMMAND_TIMEOUT_MS }
  ): Promise<T | { failure: string }> {
    // The name opencode 2 takes and no other.
    const username = "opencode";
    const password = randomBytes(32).toString("base64url");
    const headers = { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` };
    const finished = new AbortController();
    const ended = new AbortController();
    let printed = "";
    let learnt: Promise<T> | undefined;
    const args = [...release.serveArguments];
    const result = await runStreamedCommand({
      label: "opencode serve", file: this.#bin, args, cwd,
      env: { ...env, OPENCODE_SERVER_USERNAME: username, OPENCODE_SERVER_PASSWORD: password },
      commands: this.#commands, timeoutMs, killGraceMs: this.#killGraceMs,
      signal: supervision.signal, finished: finished.signal, onCommandStop: supervision.onCommandStop,
      onData: (chunk) => {
        printed += chunk;
        const url = /listening on (http:\/\/\S+)\s/.exec(printed)?.[1];
        if (url === undefined || learnt !== undefined) return;
        learnt = converse((request, send) => askServer(new URL(request, url), headers, ended.signal, send?.body)
          .then(({ status, body }): OpenCodeAnswer => status >= 200 && status < 300
            ? { stdout: body }
            : { failure: `\`opencode serve\` answered ${request} with HTTP ${status}` })
          .catch((): OpenCodeAnswer => ({ failure: `\`opencode serve\` started, but the request for ${request} got no answer` })))
          .finally(() => finished.abort());
      }
    }).finally(async () => {
      // A request still open on a server that is gone gets no answer.
      ended.abort();
      await learnt?.catch(() => undefined);
    });
    if (learnt === undefined || result.deadlineExpired === true) {
      return { failure: openCodeCommandFailure(args, result, timeoutMs ?? OPENCODE_COMMAND_TIMEOUT_MS) };
    }
    return learnt;
  }
}

type CompactingLaunch = OpenCodeLaunchConfig & Omit<ArrangedCompaction, "env" | "close">;

async function compactionOutcome({ unapplied, instructed }: CompactingLaunch): Promise<CompactionOutcome> {
  return {
    ...(unapplied === undefined ? {} : { compactionUnapplied: unapplied }),
    ...(instructed === undefined ? {} : { compactionInstructed: await instructed() })
  };
}

/** One request, which waits for its answer as long as the server takes: `fetch` gives up on one that needs a model's whole reply. */
function askServer(url: URL, headers: Record<string, string>, signal: AbortSignal, body?: JsonObject): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const asked = httpRequest(url, {
      signal, method: body === undefined ? "GET" : "POST",
      headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text }));
      response.on("error", reject);
    });
    asked.on("error", reject);
    asked.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** The file a command's output goes through could not be opened or read, which is no fault of the command's. */
class OutputFileError extends Error {}

/** A file in no directory, so that a session's text never outlives this process, however that ends. */
async function openUnnamedFile(): Promise<FileHandle> {
  const name = path.join(tmpdir(), `ensemble-opencode-output-${randomUUID()}`);
  const file = await open(name, "wx+", 0o600);
  try {
    await rm(name);
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

/** The file's whole text. The command that wrote it shares the file's position and left it at the end. */
async function readFromStart(file: FileHandle): Promise<string> {
  let text = "";
  for await (const chunk of file.createReadStream({ start: 0, encoding: "utf8", autoClose: false })) text += chunk as string;
  return text;
}

export class OpenCodeEngineInvocation implements EngineInvocation {
  /** Assembles the run's prompt from the ids of the prompts its session holds and the failure before it. */
  #message: OpenCodeHeldTurn["message"];
  /** Set for a held worker's turn alone. */
  #turn: OpenCodeHeldTurn | undefined;
  #cwd: string;
  #providerModel: string;
  #modelKey: string;
  #options: EngineTurnOptions;
  #runner: OpenCodeRunner;
  #onEvent: ((event: RuntimeEvent) => void) | undefined;
  #reportedUsage: TokenUsageBreakdown | null = null;
  readonly #usageEvents: UsageEventCount;
  readonly #recoveredUsage: TokenUsageEvent[] = [];
  #abortController = new AbortController();
  /** How much of `STOP_HOLD_MS` reading a stopped worker's subagents has used. */
  #stopHeldMs = 0;
  #closePromise: Promise<void> | null = null;
  #settlement: Promise<EngineAttemptResult> | null = null;
  #onClose: ((invocation: OpenCodeEngineInvocation) => void) | undefined;

  constructor(options: OpenCodeEngineInvocationOptions) {
    this.#turn = options.turn;
    this.#usageEvents = options.turn?.usageEvents ?? { made: 0 };
    this.#message = options.turn === undefined
      ? (_prompts, previousFailure) => this.#openingPrompt(options.prompt, previousFailure)
      : options.turn.message.bind(options.turn);
    this.#cwd = options.cwd;
    this.#providerModel = options.providerModel;
    this.#modelKey = options.modelKey;
    this.#options = options.options;
    this.#runner = options.runner ?? new OpenCodeCliRunner();
    this.#onEvent = options.onEvent;
    this.#onClose = options.onClose;
  }

  runAttempt(context: EngineAttemptContext): Promise<EngineAttemptResult> {
    return this.#tracked((onCommandStop) => this.#runAttempt(context, onCommandStop));
  }

  #tracked(attempt: (onCommandStop: (stop: CommandStop) => void) => Promise<EngineAttemptResult>): Promise<EngineAttemptResult> {
    // close() must be able to await a live attempt so cancellation is not
    // "torn down under a caller still running": track the settlement.
    const stops: CommandStop[] = [];
    const startedAt = Date.now();
    const settlement = attempt((stop) => stops.push(stop)).then(
      (result) => ({ ...result, diagnostics: { ...result.diagnostics, ...unestablishedStopDiagnostics(stops) } }),
      (error: unknown) => {
        if (error instanceof Error && stops.some((stop) => stop.attemptAccount !== null)) {
          // Preserve a timeout's complete evidence. A runner/export failure
          // without a result still carries the stops observed before it threw.
          const text = partialWorkerTextOf(error) ?? "";
          const result = failedTurnResultOf(error) ?? {
            text, deltaText: text, durationMs: Date.now() - startedAt,
            firstDeltaMs: null, items: {}, tokenUsageEvents: []
          };
          result.diagnostics = { ...result.diagnostics, ...unestablishedStopDiagnostics(stops) };
          attachFailedTurnResult(error, result);
        }
        throw error;
      }
    );
    this.#settlement = settlement;
    return settlement.finally(() => {
      if (this.#settlement === settlement) {
        this.#settlement = null;
      }
    });
  }

  /** Runs one compaction of the held worker's session as an attempt. */
  compactSession(context: EngineAttemptContext, focus: string | undefined): Promise<EngineAttemptResult> {
    return this.#tracked((onCommandStop) => this.#compactSession(context, focus, onCommandStop));
  }

  /**
   * Has opencode compact the session. What the session gained by it, the
   * summary's own spend included, is told from its exports before and after.
   */
  async #compactSession(
    context: EngineAttemptContext, focus: string | undefined, onCommandStop: (stop: CommandStop) => void
  ): Promise<EngineAttemptResult> {
    const sessionId = this.#turn?.sessionId ?? null;
    if (sessionId === null || this.#runner.compactSession === undefined) {
      return compactionNotMade("no message has reached the opencode worker, so there is no conversation to compact");
    }
    this.#reportedUsage = null;
    const before = await this.#sessionBefore(sessionId, context, onCommandStop);
    if ("unsent" in before) return before.unsent;
    if (before.session === null) return compactionNotMade(`opencode's export of the session ${sessionId} could not be read, so a compaction of it would not be seen`);
    context.onIdentity?.({ resolvedModel: this.#providerModel, resolvedEffort: null });
    const { compaction, strip, lean, timeoutMs } = this.#options;
    const asked = await this.#runner.compactSession({
      sessionId, cwd: this.#cwd, providerModel: this.#providerModel, signal: this.#abortController.signal, onCommandStop,
      ...(focus === undefined ? {} : { focus }),
      ...(compaction === undefined ? {} : { compaction }),
      ...(strip === undefined ? {} : { strip }),
      ...(lean === true ? { lean, onLeanContext: context.onLeanContext } : {}),
      ...(timeoutMs === undefined ? {} : { timeoutMs })
    });
    this.#noteUnappliedSettings(asked);
    if (asked.turnLeftOpen === true) this.#turn?.leftOpen(true);
    if (this.#abortController.signal.aborted) throw new EngineShutdownError("opencode");
    const { session, diagnostic } = await this.#readSession(sessionId, context, onCommandStop);
    if (this.#abortController.signal.aborted) throw new EngineShutdownError("opencode");
    const added = session === null ? null : exportSince(session, before.session);
    const usage = added === null ? { breakdown: null, cost: null } : usageFromExport(added, { breakdown: null, cost: null });
    if (usage.breakdown !== null) {
      const event = this.#reportUsage(sessionId, usage.breakdown, usage.cost);
      if (event !== null) context.onUsage?.(event);
    }
    const exportEvent = added === null ? null : { type: "session/export", data: added };
    if (exportEvent !== null) context.onTranscriptEvent?.(exportEvent);
    const { made, failure, unfinished } = this.#noteCompactions(added, context, asked, this.#turn?.occupancy.tokens ?? null, focus !== undefined);
    const result: EngineAttemptResult = {
      text: "", resolvedModel: this.#providerModel, deltaText: "", durationMs: asked.durationMs, firstDeltaMs: null, items: {},
      ...this.#attemptEvidence({ events: [], sessionId }, exportEvent, sessionId, usage, { events: [] }, made),
      diagnostics: { opencode: { session_export: diagnostic } }
    };
    // A summary that appears during a refusal cannot confirm the refused request.
    if (made && (asked.failure === null || asked.turnLeftOpen)) return result;
    const unknown = asked.compactionUnapplied?.focus === undefined &&
      (added === null || ((asked.turnLeftOpen || unfinished) && failure === null));
    if (unknown && this.#turn !== undefined) {
      this.#turn.leftOpen(true);
      this.#turn.occupancy.unreadCompaction = added === null;
      this.#turn.occupancy.tokens = null;
      context.onContext?.(null);
    }
    const uncertainty = "opencode's compaction outcome is unknown" +
      (added === null ? " because its session export could not be read" : "");
    if (asked.deadlineExpired) {
      const message = unknown ? `${uncertainty} after ${timeoutMs}ms` : `opencode did not compact the session within ${timeoutMs}ms`;
      throw attachFailedTurnResult(new TurnTimeoutError(message, {
        kind: "turn", timeoutMs: timeoutMs ?? 0, threadId: sessionId, ...(unknown ? { advice: uncertainty } : {})
      }), result);
    }
    if (unknown) {
      const message = asked.failure === null ? uncertainty : `${uncertainty}: ${asked.failure}`;
      return { ...result, attemptFailure: compactionNotMade(message).attemptFailure! };
    }
    const reason = failure ?? asked.failure ?? "opencode answered that it had, and its export of the session shows no compaction";
    return { ...result, attemptFailure: compactionNotMade(`opencode did not compact the session: ${reason}`).attemptFailure! };
  }

  /** A launch can tell us which settings it dropped even when it ends without an export. */
  #noteUnappliedSettings({ compactionUnapplied }: CompactionOutcome): void {
    for (const [control, reason] of Object.entries(compactionUnapplied ?? {})) {
      this.#turn?.compactionUnavailable(control as CompactionControl, reason);
    }
  }

  /**
   * Reports the compactions among the messages a session `added`, which only
   * its export shows, with how full its context was at the call before each.
   * The call after the last, where there was one, measures it since.
   * `focused` tells that the one asked for was given a focus.
   */
  #noteCompactions(
    added: OpenCodeExport | null, context: EngineAttemptContext, outcome: CompactionOutcome, occupied: number | null, focused = false
  ): { made: boolean; failure: string | null; unfinished: boolean } {
    const turn = this.#turn;
    if (turn === undefined) return { made: false, failure: null, unfinished: false };
    let made = false;
    let unfinished = false;
    let failure: string | null = null;
    let tokens = occupied;
    for (const message of messagesOf(added)) {
      const fields = messageFields(message);
      const summary = compactionOf(fields);
      if (summary === null) {
        if ((fields.role ?? fields.type) === "assistant") tokens = occupancyOf(fields.tokens)?.tokens ?? tokens;
      } else if (summary.error !== null) {
        failure = summary.error;
      } else if (summary.made) {
        made = true;
        context.onCompacted?.({ nativeSession: turn.sessionId, tokensBefore: tokens, tokensAfter: null, ...summary.trigger });
        tokens = null;
      } else {
        unfinished = true;
      }
    }
    if (made) {
      turn.occupancy.tokens = tokens;
      if (tokens !== null) context.onContext?.({ tokens, window: null });
      if (outcome.compactionInstructed === false) {
        const reason = "opencode compacted the session without the plugin that adds it to the request, as it does where its configuration refuses plugins";
        if (this.#options.compaction?.prompt !== undefined) turn.compactionUnavailable("prompt", reason);
        if (focused) turn.compactionUnavailable("focus", reason);
      }
    }
    return { made, failure, unfinished };
  }

  async #runAttempt(context: EngineAttemptContext, onCommandStop: (stop: CommandStop) => void): Promise<EngineAttemptResult> {
    this.#reportedUsage = null;
    this.#stopHeldMs = 0;
    let streamBuffer = "";
    const streamEvents: unknown[] = [];
    let streamSessionId: string | null = null;
    const syntheticSessionId = this.#syntheticSessionId();
    let identityPublished = false;
    const publishEvent = (event: unknown): void => {
      const named = sessionIdFromEvent(event);
      if (named !== null) this.#turn?.opened(named);
      if (isProgressEvent(event)) this.#turn?.atWork();
      if (!identityPublished && named !== null) {
        identityPublished = true;
        context.onIdentity?.({ resolvedModel: this.#providerModel, resolvedEffort: null });
      }
      context.onOutput?.();
      context.onTranscriptEvent?.(event);
    };
    const reportUsage = (sessionId: string, usage: OpenCodeUsage): void => {
      if (usage.breakdown === null) return;
      const event = this.#reportUsage(sessionId, usage.breakdown, usage.cost);
      if (event !== null) context.onUsage?.(event);
    };
    const onData = (chunk: string): void => {
      streamBuffer += chunk;
      const lines = streamBuffer.split(/\r?\n/);
      streamBuffer = lines.pop() ?? "";
      const previousCount = streamEvents.length;
      for (const line of lines) {
        const event = parseRunEvent(line);
        if (event === undefined) continue;
        streamEvents.push(event);
        streamSessionId = sessionIdFromEvent(event) ?? streamSessionId;
        publishEvent(event);
      }
      if (streamEvents.length > previousCount) {
        reportUsage(streamSessionId ?? syntheticSessionId, usageFromStream(streamEvents));
        const occupancy = contextFromSteps(streamEvents.slice(previousCount));
        if (occupancy !== null) {
          if (this.#turn !== undefined) this.#turn.occupancy.tokens = occupancy.tokens;
          context.onContext?.(occupancy);
        }
      }
    };
    const continued = this.#turn?.sessionId ?? null;
    const occupied = this.#turn?.occupancy.tokens ?? null;
    const before = continued === null ? null : await this.#sessionBefore(continued, context, onCommandStop);
    if (before !== null && "unsent" in before) return before.unsent;
    const run = await this.#runner.run({
      prompt: this.#message(before === null ? [] : before.session === null ? null : promptIds(before.session), context.previousFailure),
      cwd: this.#cwd,
      providerModel: this.#providerModel,
      ...(continued === null ? {} : { sessionId: continued }),
      ...(this.#options.strip === undefined ? {} : { strip: this.#options.strip }),
      ...(this.#options.lean === true ? { lean: true, onLeanContext: context.onLeanContext } : {}),
      ...(this.#options.compaction === undefined ? {} : { compaction: this.#options.compaction }),
      ...(this.#options.timeoutMs !== undefined ? { timeoutMs: this.#options.timeoutMs } : {}),
      ...(this.#options.effort !== undefined ? { variant: this.#options.effort } : {}),
      ...(context.onLiveEvidence !== undefined ? { onFirstData: context.onLiveEvidence } : {}),
      onData,
      onCommandStop,
      signal: this.#abortController.signal
    });
    this.#noteUnappliedSettings(run);
    const printed = parseRunEvents(run.stdout);
    const parsedRun = { ...printed, sessionId: printed.sessionId ?? continued };
    const sessionId = parsedRun.sessionId ?? syntheticSessionId;
    // A runner can return the last line without a newline, or provide only
    // its completed stdout. Publish any events not delivered in its chunks.
    for (const event of parsedRun.events.slice(streamEvents.length)) publishEvent(event);
    const streamUsage = usageFromStream(parsedRun.events);
    reportUsage(sessionId, streamUsage);
    const streamedText = streamedMessageText(parsedRun.events);
    const stopped = this.#abortController.signal.aborted || wasStopped(run);
    // A stopped worker's stream may not show a subagent that was still at
    // work, and deleting its session deletes its subagents' too.
    let subagents: SubagentSpend = stopped ? await this.#subagentSpend(parsedRun, context, onCommandStop, true) : { events: [] };
    // Cancellation can also land once the run has failed by itself. Nothing
    // is exported then to show that its turn ended.
    if (stopped) await this.#deleteOpenTurn(run, parsedRun.sessionId, onCommandStop);
    if (this.#abortController.signal.aborted) {
      // A cancelled worker is a shutdown, not an opencode failure — and a
      // cancelled invocation must not fork a fresh export subprocess just
      // to learn what its killed run had said.
      throw this.#cancellation(run, parsedRun, sessionId, streamUsage, subagents);
    }
    const timeoutMs = run.deadlineExpired ? this.#options.timeoutMs : undefined;
    if (run.whitespaceLimitReached || timeoutMs !== undefined) {
      // A stopped run has no export. Keep the spend and transcript already
      // observed in the stream on the attempt's failure.
      const workerExit = { exitCode: run.exitCode, signal: run.signal };
      // opencode retries some refusals of a missing credential until the deadline.
      const advice = this.#options.lean === true ? LEAN_OPENCODE_ADVICE : undefined;
      const error = timeoutMs === undefined ? new WhitespaceStreamError() : new TurnTimeoutError(
        `opencode turn timed out after ${timeoutMs}ms: ${openCodeFailureMessage(run, parsedRun.events, streamedMessages(parsedRun.events))}` +
          (advice === undefined ? "" : ` (${advice})`), {
          kind: "turn",
          timeoutMs,
          threadId: sessionId,
          ...(advice === undefined ? {} : { advice })
        });
      const evidence = this.#attemptEvidence(parsedRun, null, sessionId, streamUsage, subagents, streamShowsCompletion(parsedRun.events));
      attachFailedTurnResult(error, {
        text: streamedText,
        resolvedModel: this.#providerModel,
        workerExit,
        deltaText: streamedText,
        durationMs: run.durationMs,
        firstDeltaMs: null,
        items: {},
        ...evidence,
        ...(subagents.diagnostic === undefined ? {} : { diagnostics: { opencode: { subagent_sessions: subagents.diagnostic } } })
      });
      throw attachWorkerExitStatus(attachPartialWorkerText(error, streamedText), workerExit);
    }
    if (run.brokenRetryPromise !== undefined) {
      // Stopped like the runs above, but returned: the condition opencode was
      // retrying on belongs in the attempt's diagnostics. The last promise is
      // the broken one, whatever opencode wrote while it was being stopped.
      const retried = lastRetriedError(parsedRun.events);
      return {
        text: streamedText,
        resolvedModel: this.#providerModel,
        attemptFailure: {
          kind: "opencode-retry-promise-broken",
          message: `opencode ${run.brokenRetryPromise}: ${retried?.message ?? "no diagnostic reported"}`
        },
        workerExit: { exitCode: run.exitCode, signal: run.signal },
        deltaText: streamedText,
        durationMs: run.durationMs,
        firstDeltaMs: null,
        items: {},
        ...this.#attemptEvidence(parsedRun, null, sessionId, streamUsage, subagents, streamShowsCompletion(parsedRun.events)),
        ...(retried === null && subagents.diagnostic === undefined ? {} : {
          diagnostics: {
            opencode: {
              ...(subagents.diagnostic === undefined ? {} : { subagent_sessions: subagents.diagnostic }),
              ...(retried === null ? {} : conditionDiagnostics(retried))
            }
          }
        })
      };
    }
    let exportData: OpenCodeExport | null = null;
    let exportDiagnostic: OpenCodeExportDiagnostic;
    if (parsedRun.sessionId === null) {
      exportDiagnostic = { status: "no-session-id" };
      subagents = await this.#subagentSpend(parsedRun, context, onCommandStop);
      if (!stopped) await this.#deleteOpenTurn(run, null, onCommandStop);
    } else {
      try {
        ({ session: exportData, diagnostic: exportDiagnostic } = await this.#readSession(parsedRun.sessionId, context, onCommandStop));
        if (exportData !== null && before !== null) {
          if (before.session === null) {
            exportData = null;
            exportDiagnostic = {
              status: "unusable", error: "the session could not be read before this turn, so its export does not show which part is the turn's"
            };
          } else {
            exportData = exportSince(exportData, before.session);
          }
        }
        // Without a usable export to show every tool call, the worker may have started
        // a subagent unseen. Deleting the worker's session deletes its subagents' too.
        if (exportData === null || writtenText(exportData).length === 0 || startedSubagent(parsedRun.events, exportData)) {
          subagents = await this.#subagentSpend(parsedRun, context, onCommandStop);
        }
      } catch (error) {
        if (error instanceof Error) {
          attachPartialWorkerText(error, streamedText);
        }
        throw error;
      } finally {
        // A worker or a server killed from outside: what it left is read before it goes.
        if (!stopped && (run.turnLeftOpen === true || !turnFailureRecorded(parsedRun.events, exportData))) {
          await this.#deleteOpenTurn(run, parsedRun.sessionId, onCommandStop);
        }
      }
    }
    this.#noteCompactions(exportData, context, run, occupied);
    if (this.#abortController.signal.aborted) {
      // Cancellation can also land while the export subprocess runs; a
      // cancelled attempt must terminalise as a shutdown here too, never be
      // classified as a run failure the loop would redispatch or dressed up
      // as a success from the text it had streamed.
      throw this.#cancellation(run, parsedRun, sessionId, streamUsage, subagents);
    }
    const exported = assistantMessages(exportData);
    const exportedText = writtenText(exportData);
    const streamed = streamedMessages(parsedRun.events);
    const session = run.exitCode === 0 ? exported : withStreamed(exported, streamed);
    // All the worker wrote, which the attempt keeps where it ends without an answer.
    let written: string;
    let answer: string;
    let messages: AnswerCandidate[];
    if (exportedText.length > 0) {
      messages = turnMessages(session);
      answer = answerText(messages);
      const sessionText = joinMessageTexts(session.map(({ text }) => text));
      written = streamedText.startsWith(sessionText) ? streamedText : sessionText;
    } else {
      messages = streamed;
      answer = streamedAnswer(parsedRun.events);
      written = streamedText || answer;
      if (exportData !== null) {
        exportDiagnostic = { status: "unusable", error: "export did not contain assistant text" };
      }
    }
    const exportEvent = exportData === null ? null : { type: "session/export", data: exportData };
    if (exportEvent !== null) context.onTranscriptEvent?.(exportEvent);
    const usage = exportData === null ? streamUsage : usageFromExport(exportData, streamUsage);
    const subagentDiagnostic = subagents.diagnostic === undefined ? {} : { subagent_sessions: subagents.diagnostic };
    reportUsage(sessionId, usage);

    const reportedFailure = reportedRunFailure(run, parsedRun.events, session, answer);
    // The loss of the server is reported as the run's failure, and says nothing of a turn that was over by then.
    const serverLoss = privateServerLoss(parsedRun.events, exportData);
    const cutOff = serverLoss !== null || (reportedFailure === null && run.exitCode !== 0);
    // The session's own record of the turn does not reach a message that only the stream shows.
    const record = session.length > exported.length ? null : exportData;
    const turnOver = cutOff ? workerTurnOver(parsedRun.events, messages, record) : reportedFailure === null && modelEndedTurn(messages) !== false;
    const { tokenUsageEvents, transcripts } =
      this.#attemptEvidence(parsedRun, exportEvent, sessionId, usage, subagents, turnOver && !replyCutShort(messages.at(-1)?.finish));
    if (run.exitCode !== 0 || reportedFailure !== null) {
      const passedOver = run.passedOver === undefined ? null : passedOverAccount(run.passedOver);
      const configurationFault = reportedFailure === null
        ? openCodeConfigurationFault(run.stderr) !== null
        : passedOver !== null && run.passedOver !== undefined && "files" in run.passedOver && !isOpenCodeVariantRefusal(reportedFailure.message);
      const loss = serverLoss ?? (turnOver || reportedFailure !== null ? null : workerProcessLoss(run, parsedRun.events, messages));
      // An operational failure consumes a bounded retry attempt, the
      // contract the usage brief documents for every engine — so it returns
      // as a failed result the shared loop governs (imitating the Claude
      // engine's failedTurnResult), not a thrown error that would propagate
      // on the attempt it occurs. For a subprocess engine a retry means a
      // fresh dispatch, its prompt telling of the failure only where the
      // worker can mend it.
      // Evidence rides the result: the worker's partial text, its usage and
      // transcript, and *how* the process died — exit status or terminating
      // signal — so a killed leg is distinguishable from one that returned
      // nothing.
      return {
        text: written,
        resolvedModel: this.#providerModel,
        attemptFailure: {
          kind: loss !== null ? "opencode-worker-lost" : configurationFault ? "opencode-configuration-error" : "opencode-run-error",
          message: loss ?? (reportedFailure === null
            ? openCodeFailureMessage(run, parsedRun.events, messages)
            : `opencode run failed: ${reportedFailure.message}` + (passedOver === null ? "" : `. ${passedOver}`))
        },
        workerExit: { exitCode: run.exitCode, signal: run.signal },
        deltaText: written,
        durationMs: run.durationMs,
        firstDeltaMs: null,
        items: {},
        tokenUsageEvents,
        transcripts,
        diagnostics: {
          opencode: {
            session_export: exportDiagnostic,
            ...subagentDiagnostic,
            ...(reportedFailure === null ? {} : conditionDiagnostics(reportedFailure))
          }
        }
      };
    }

    const onlyNarrated = answer.trim().length === 0 && written.trim().length > 0;
    return {
      text: onlyNarrated ? written : answer,
      resolvedModel: this.#providerModel,
      ...(onlyNarrated
        ? { attemptFailure: { kind: "empty-output" as const, message: "opencode's final message had no text, so the worker gave no answer" } }
        : {}),
      deltaText: written,
      durationMs: run.durationMs,
      firstDeltaMs: null,
      items: {},
      tokenUsageEvents,
      transcripts,
      diagnostics: {
        opencode: {
          session_export: exportDiagnostic,
          ...subagentDiagnostic
        }
      }
    };
  }

  async #readSession(
    sessionId: string, context: EngineAttemptContext, onCommandStop: (stop: CommandStop) => void
  ): Promise<{ session: OpenCodeExport | null; diagnostic: OpenCodeExportDiagnostic; refusal?: SubstrateRefusedError }> {
    const read = await this.#runner.exportSession(sessionId, this.#cwd, this.#abortController.signal, onCommandStop);
    if (read.status === "command-failed") {
      return {
        session: null,
        diagnostic: { status: "command-failed", exit_code: read.exitCode, signal: read.signal, stderr: read.stderr },
        ...(read.refusal === undefined ? {} : { refusal: read.refusal })
      };
    }
    const parsed = parseExport(read.stdout);
    if (!parsed.ok) return { session: null, diagnostic: { status: "parse-failed", error: parsed.error } };
    if (this.#turn !== undefined) {
      if (!identifiesMessages(parsed.data.messages)) {
        return { session: null, diagnostic: { status: "unusable", error: "the session export did not identify its messages" } };
      }
      this.#observeSummaries(sessionId, parsed.data, context, this.#turn.occupancy);
    }
    return { session: parsed.data, diagnostic: { status: "available" } };
  }

  /** The first readable export after a gap starts afresh. Only the summary itself can tell us its spend. */
  #observeSummaries(sessionId: string, session: OpenCodeExport, context: EngineAttemptContext, occupancy: SessionOccupancy): void {
    const recovering = occupancy.unreadCompaction;
    occupancy.unreadCompaction = false;
    for (const message of messagesOf(session)) {
      const fields = messageFields(message);
      const summary = compactionOf(fields);
      if (summary === null || occupancy.seenSummaries.has(fields.id)) continue;
      occupancy.seenSummaries.add(fields.id);
      if (!recovering || !summary.made || summary.error !== null) continue;
      context.onCompacted?.({ nativeSession: sessionId, trigger: "requested", ...summary.trigger, tokensBefore: null, tokensAfter: null });
      // A send can already have measured its answer when its closing export is the first readable one.
      if (occupancy.tokens !== null) context.onContext?.({ tokens: occupancy.tokens, window: null });
      const usage = aggregateOpenCodeUsage([fields.tokens]) ?? UNMEASURED_USAGE;
      const event = this.#makeUsageEvent(sessionId, usage, usage, numberValue(fields.cost));
      this.#recoveredUsage.push(event);
      this.#announceUsage(event);
      context.onUsage?.(event);
    }
  }

  /**
   * The held worker's session as it stands before a run continues it: what the
   * run adds is told from it, and that it is there at all. opencode 2 opens a
   * new, empty session under an id it does not find, and that worker would
   * answer with none of its context. So no turn is sent unless opencode showed
   * that it has the session. `session` is null where it did, and what it
   * printed of it cannot be read.
   */
  async #sessionBefore(
    sessionId: string, context: EngineAttemptContext, onCommandStop: (stop: CommandStop) => void
  ): Promise<{ session: OpenCodeExport | null } | { unsent: EngineAttemptResult }> {
    const { session, diagnostic, refusal } = await this.#readSession(sessionId, context, onCommandStop);
    if (this.#abortController.signal.aborted) {
      const cancelled = new EngineShutdownError("opencode");
      markUndispatched(cancelled);
      throw cancelled;
    }
    if (refusal !== undefined) {
      // As it would have refused the run. Asked again, it might start, and the session not be there.
      markUndispatched(refusal);
      throw refusal;
    }
    if (diagnostic.status !== "command-failed") return { session };
    const unsent = (kind: "session-lost" | "opencode-run-error", message: string): { unsent: EngineAttemptResult } => ({
      unsent: {
        text: "", resolvedModel: this.#providerModel, deltaText: "", durationMs: null, firstDeltaMs: null, items: {}, tokenUsageEvents: [],
        attemptFailure: { kind, message }, diagnostics: { opencode: { session_export: diagnostic } }
      }
    });
    if (diagnostic.stderr.includes(`Session not found: ${sessionId}`)) {
      const reason = `opencode no longer has the worker's session ${sessionId}`;
      this.#turn?.lost(reason);
      return unsent("session-lost", reason);
    }
    const account = diagnostic.stderr.trim();
    return unsent("opencode-run-error", `the turn was not sent, because opencode could not read the worker's session ${sessionId} first` +
      (account.length === 0 ? "" : `: ${account}`));
  }

  /**
   * A cancelled worker's shutdown, with what it had written and, where its
   * subagents were asked after, what they spent. Without them the runtime's
   * own account of the attempt's streamed usage is whole.
   */
  #cancellation(
    run: OpenCodeRunResult, parsedRun: ParsedRunEvents, sessionId: string, usage: OpenCodeUsage, subagents: SubagentSpend
  ): EngineShutdownError {
    const text = streamedMessageText(parsedRun.events);
    const error = new EngineShutdownError("opencode");
    if (subagents.diagnostic !== undefined) {
      const { tokenUsageEvents } = this.#attemptEvidence(parsedRun, null, sessionId, usage, subagents, false);
      attachFailedTurnResult(error, {
        text,
        resolvedModel: this.#providerModel,
        deltaText: text,
        durationMs: run.durationMs,
        firstDeltaMs: null,
        items: {},
        tokenUsageEvents,
        diagnostics: { opencode: { subagent_sessions: subagents.diagnostic } }
      });
    }
    return attachWorkerExitStatus(attachPartialWorkerText(error, text), { exitCode: run.exitCode, signal: run.signal });
  }

  /**
   * What `read` learns from opencode. Where the worker was `stopped`, by
   * cancellation or by a bound of its own, the reading has
   * `STOPPED_SUBAGENT_READ_MS`; a cancellation that lands while it runs gives
   * it that long from then. `cutShort` says it used them up.
   */
  async #readWithinStop<T>(stopped: boolean, read: (signal: AbortSignal) => Promise<T>): Promise<{ value: T; cutShort: boolean }> {
    const cancelled = this.#abortController.signal;
    const limit = new AbortController();
    let heldFrom: number | undefined;
    let timer: NodeJS.Timeout | undefined;
    const hold = (): void => {
      heldFrom = Date.now();
      timer = setTimeout(() => limit.abort(), STOPPED_SUBAGENT_READ_MS);
    };
    if (stopped || cancelled.aborted) hold();
    else cancelled.addEventListener("abort", hold, { once: true });
    try {
      return { value: await read(limit.signal), cutShort: limit.signal.aborted };
    } finally {
      cancelled.removeEventListener("abort", hold);
      clearTimeout(timer);
      if (heldFrom !== undefined) this.#stopHeldMs = Math.min(Date.now() - heldFrom, STOPPED_SUBAGENT_READ_MS);
    }
  }

  /**
   * What the worker's subagents spent, announced as it is learnt. opencode
   * runs each subagent in a session of its own, whose calls the worker's
   * stream and export leave out and which can be on another model.
   */
  async #subagentSpend(
    { events, sessionId }: ParsedRunEvents, context: EngineAttemptContext, onCommandStop: (stop: CommandStop) => void, stopped = false
  ): Promise<SubagentSpend> {
    if (this.#options.strip?.includes("agents") === true) return { events: [] };
    if (sessionId === null) {
      // A run that failed before its worker did anything had no subagent to miss.
      if (!events.some(isProgressEvent)) return { events: [] };
      return { events: [], diagnostic: {
        status: "unavailable", error: "opencode did not name the worker's session, so its subagents could not be looked for"
      } };
    }
    const { value: read, cutShort } = await this.#readWithinStop(stopped, (signal) =>
      this.#runner.subagentSessions(sessionId, this.#cwd, signal, onCommandStop));
    const failure = read.failure !== undefined && cutShort
      ? `the worker was being stopped, and opencode had not told of all its subagents within ${STOPPED_SUBAGENT_READ_MS / 1_000} seconds`
      : read.failure;
    const subagents = read.sessions.map((session) => {
      const session_id = typeof session.id === "string" ? session.id : null;
      return { session_id, model: sessionModel(session), tokens: session.tokens, ...this.#subagentAccount(session_id, session) };
    // One a held worker's earlier turn used, and this one did not, is no part of this one's account.
    }).filter(({ tokens, usage, booked }) => !booked || usage === null || usage.totalTokens > 0 || !isWholeTokenAccount(tokens));
    if (subagents.length === 0) {
      return { events: [], ...(failure === undefined ? {} : { diagnostic: { status: "unavailable", error: failure } }) };
    }
    const spent = subagents.flatMap(({ session_id, model, usage, cost }) => {
      const event = usage === null ? null
        : this.#usageEvent(session_id ?? this.#syntheticSessionId(), usage, usage, cost, { model });
      return event === null ? [] : [event];
    });
    for (const event of spent) {
      this.#announceUsage(event);
      context.onUsage?.(event);
    }
    const unread = subagents
      .filter(({ session_id, tokens }) => session_id === null || !isWholeTokenAccount(tokens))
      .map(({ session_id, model }) => ({ session_id, model }));
    return {
      events: spent,
      diagnostic: unread.length === 0 && failure === undefined
        ? { status: "counted", sessions: subagents.length }
        : { status: "incomplete", sessions: subagents.length, unread, ...(failure === undefined ? {} : { error: failure }) }
    };
  }

  /**
   * What a subagent's session has spent that no turn of this worker has booked,
   * which this books. A held worker can put a subagent to work again, in the
   * same session, on a later turn.
   */
  #subagentAccount(sessionId: string | null, { tokens, cost }: { tokens?: unknown; cost?: unknown }): {
    usage: TokenUsageBreakdown | null; cost: unknown; booked: boolean;
  } {
    const usage = aggregateOpenCodeUsage([tokens]);
    const books = this.#turn?.subagents;
    if (sessionId === null || usage === null || books === undefined) return { usage, cost: cost ?? null, booked: false };
    const booked = books.get(sessionId);
    books.set(sessionId, { usage, cost });
    return booked === undefined
      ? { usage, cost: cost ?? null, booked: false }
      : { usage: subtractUsage(usage, booked.usage), cost: costSince(cost, booked.cost), booked: true };
  }

  /**
   * Deletes the session of a turn opencode would otherwise resume later,
   * outside any run. One that stays is disclosed with the attempt's stops,
   * with the command that clears it. So is one whose worker never named its
   * session, unless SIGTERM ended the worker's process: opencode handles that
   * signal from before it opens a session. A held worker that is not being
   * let go keeps its session, which its next turn needs.
   */
  async #deleteOpenTurn(run: OpenCodeRunResult, sessionId: string | null, onCommandStop: (stop: CommandStop) => void): Promise<void> {
    // A run that failed by itself names its session in its error, unless it had none to prompt.
    if (run.turnLeftOpen !== true && (run.turnMayBeOpen !== true || sessionId === null)) return;
    if (sessionId !== null && this.#turn !== undefined) {
      const kept = !this.#abortController.signal.aborted;
      this.#turn.leftOpen(kept);
      if (kept) return;
    }
    let owner: string;
    let reason: string;
    if (sessionId === null) {
      if (run.signal === "SIGTERM") return;
      owner = "opencode session of unknown id";
      reason = "its turn was cut off before opencode named the session. If it is there, opencode's background service will resume it " +
        `when it next starts: look in ${this.#cwd} with \`opencode --standalone session list\` for one titled ensemble-worker, ` +
        "and clear it with `opencode --standalone session delete <id>`";
    } else {
      const prevented = await this.#runner.deleteSession(sessionId, this.#cwd, onCommandStop, STOP_HOLD_MS - this.#stopHeldMs);
      if (prevented === null) return;
      ({ owner, reason } = openTurnAccount(sessionId, run.turnLeftOpen === true, prevented));
    }
    onCommandStop({ outcome: { kind: "unconfirmed", reason }, attemptAccount: { owner, reason } });
  }

  #attemptEvidence(
    parsedRun: ParsedRunEvents,
    exportEvent: { type: string; data: OpenCodeExport } | null,
    sessionId: string,
    usage: OpenCodeUsage,
    subagents: SubagentSpend,
    turnCompleted: boolean
  ): { tokenUsageEvents: TokenUsageEvent[]; transcripts: EngineTranscriptArtifact[] } {
    let usageEvent = usage.breakdown === null
      ? null
      : this.#usageEvent(sessionId, usage.breakdown, usage.breakdown, usage.cost);
    // Recovering an earlier summary must not hide a gap in this attempt's own usage.
    if (usageEvent === null && exportEvent === null && this.#recoveredUsage.length > 0) {
      usageEvent = this.#makeUsageEvent(sessionId, UNMEASURED_USAGE, UNMEASURED_USAGE, null);
    }
    const events = exportEvent === null ? parsedRun.events : [...parsedRun.events, exportEvent];
    return {
      tokenUsageEvents: [...this.#recoveredUsage, ...(usageEvent === null ? [] : [usageEvent]), ...subagents.events],
      transcripts: events.length === 0 ? [] : [{
        filename: OPENCODE_TRANSCRIPT.filename,
        format: "jsonl",
        source: OPENCODE_TRANSCRIPT.source,
        content: transcriptContent(events),
        ...(turnCompleted ? {} : { partial: true }),
        ...(parsedRun.sessionId !== null ? { sessionId: parsedRun.sessionId } : {})
      }]
    };
  }

  async close(): Promise<void> {
    this.#closePromise ??= (async () => {
      this.#abortController.abort();
      try {
        await this.#settlement?.catch(() => undefined);
      } finally {
        this.#onClose?.(this);
      }
    })();
    await this.#closePromise;
  }

  /**
   * Attribution identity for a token-bearing stream that named no session:
   * unique per invocation, and visibly synthetic so a consumer never
   * mistakes it for a real opencode session id.
   */
  #syntheticSessionId(): string {
    return `opencode-no-session-${randomUUID()}`;
  }

  #reportUsage(sessionId: string, total: TokenUsageBreakdown, cost: unknown): TokenUsageEvent | null {
    const last = subtractUsage(total, this.#reportedUsage);
    if (last.totalTokens === 0 && last.unreadable === undefined) {
      return null;
    }
    this.#reportedUsage = total;
    const event = this.#usageEvent(sessionId, last, total, cost);
    if (event !== null) this.#announceUsage(event);
    return event;
  }

  #announceUsage(event: TokenUsageEvent): void {
    this.#onEvent?.({
      method: "thread/tokenUsage/updated",
      params: event.raw,
      receivedAt: Date.now()
    });
  }

  #usageEvent(
    sessionId: string,
    last: TokenUsageBreakdown,
    total: TokenUsageBreakdown,
    cost: unknown,
    subagent?: { model: string | null }
  ): TokenUsageEvent | null {
    return total.totalTokens === 0 ? null : this.#makeUsageEvent(sessionId, last, total, cost, subagent);
  }

  #makeUsageEvent(
    sessionId: string, last: TokenUsageBreakdown, total: TokenUsageBreakdown, cost: unknown, subagent?: { model: string | null }
  ): TokenUsageEvent {
    this.#usageEvents.made += 1;
    const turnId = `${sessionId}:opencode-${this.#usageEvents.made}`;
    const event = {
      threadId: sessionId,
      turnId,
      last,
      total,
      raw: {
        threadId: sessionId,
        turnId,
        // A subagent's model is opencode's choice, which no registry key names.
        model: subagent === undefined ? this.#modelKey : null,
        providerModel: subagent === undefined ? this.#providerModel : subagent.model,
        tokenUsage: { last, total },
        cost
      },
      ...(subagent === undefined ? {} : { subagent })
    };
    return event;
  }

  #openingPrompt(task: string, previousFailure: PreviousAttemptFailure | undefined): string {
    return openingPrompt({
      task,
      ...(this.#options.schema !== undefined ? { schema: this.#options.schema } : {}),
      ...(previousFailure !== undefined ? { previousFailure } : {})
    });
  }
}

/** What is said of a session with a turn left open in it, or that may have one, which opencode would not delete. */
export function openTurnAccount(sessionId: string, cutOff: boolean, prevented: string): { owner: string; reason: string } {
  const [state, resumption] = cutOff
    ? ["its turn was cut off", "will resume it"]
    : ["opencode did not record that its turn ended", "may resume it"];
  return {
    owner: `opencode session ${sessionId}`,
    reason: `${state} and it could not be deleted: ${prevented}. opencode's background service ${resumption} ` +
      `when it next starts, unless \`opencode --standalone session delete ${sessionId}\` is run first`
  };
}

/** Whether one of the run's own bounds stopped the command. */
function wasStopped(run: StreamedCommandResult): boolean {
  return run.deadlineExpired === true || run.whitespaceLimitReached === true || run.brokenRetryPromise !== undefined;
}

function stoppedBeforeLaunch(): OpenCodeRunResult {
  return { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", durationMs: 0 };
}

function parseRunEvents(stdout: string): ParsedRunEvents {
  const events: unknown[] = [];
  let sessionId: string | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const event = parseRunEvent(line);
    if (event === undefined) continue;
    events.push(event);
    const candidate = sessionIdFromEvent(event);
    if (candidate !== null) sessionId = candidate;
  }
  return { events, sessionId };
}

function parseRunEvent(line: string): unknown {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return { type: "raw", text: line };
  }
}

function sessionIdFromEvent(event: unknown): string | null {
  if (!isRecord(event)) {
    return null;
  }
  const direct = event.sessionID ?? event.sessionId;
  // opencode 2 leaves the id empty in an error raised before a session exists.
  if (typeof direct === "string" && direct.length > 0) {
    return direct;
  }
  const nested = event.session;
  if (isRecord(nested) && typeof nested.id === "string") {
    return nested.id;
  }
  return null;
}

function parseExport(output: string): ParsedExport {
  const start = output.indexOf("{");
  if (start < 0) {
    return { ok: false, error: "export output did not contain a JSON object" };
  }
  try {
    const value = JSON.parse(output.slice(start)) as unknown;
    return isRecord(value)
      ? { ok: true, data: value as OpenCodeExport }
      : { ok: false, error: "export JSON root was not an object" };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}

/** What decides whether an assistant message is the worker's answer. */
interface AnswerCandidate {
  id: unknown;
  text: string;
  /** Why the model stopped (`stop`, `tool-calls`, `length`); absent on a message that never finished. */
  finish: unknown;
}

/** An assistant message of an exported session. */
interface ExportedAssistantMessage extends AnswerCandidate {
  /** The message's own fields: its tokens, and the error that ended it. */
  fields: Record<string, unknown>;
  parts: Record<string, unknown>[];
}

/**
 * A message's own fields. opencode 1 exports a message as `{ info: { role },
 * parts }`; opencode 2 as `{ type, content }`, with the fields beside them.
 */
function messageFields(message: Record<string, unknown>): Record<string, unknown> {
  return isRecord(message.info) ? message.info : message;
}

function messagesOf(exportData: OpenCodeExport | null): Record<string, unknown>[] {
  return Array.isArray(exportData?.messages) ? exportData.messages.filter(isRecord) : [];
}

/** An opened worker already has history. A missing or ambiguous list cannot delimit another turn. */
function identifiesMessages(messages: unknown): boolean {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const seen = new Set<string>();
  for (const message of messages) {
    if (!isRecord(message)) return false;
    const { id } = messageFields(message);
    if (typeof id !== "string" || id.trim() === "" || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

/** The ids of the prompts a session holds. */
function promptIds(session: OpenCodeExport): string[] {
  return messagesOf(session).map(messageFields)
    .flatMap(({ role, type, id }) => (role ?? type) === "user" && typeof id === "string" ? [id] : []);
}

/** What a session's export holds that the one read `before` did not: the messages added since, and what was spent since. */
function exportSince(session: OpenCodeExport, before: OpenCodeExport): OpenCodeExport {
  const held = new Set(messagesOf(before).map((message) => messageFields(message).id));
  held.delete(undefined);
  return {
    ...session,
    info: { ...session.info, tokens: tokensSince(session.info?.tokens, before.info?.tokens), cost: costSince(session.info?.cost, before.info?.cost) },
    messages: messagesOf(session).filter((message) => !held.has(messageFields(message).id))
  };
}

/** A session's `tokens` less what they were before; undefined where either cannot be read whole. */
function tokensSince(tokens: unknown, before: unknown): unknown {
  if (!isWholeTokenAccount(tokens) || !isWholeTokenAccount(before)) return undefined;
  const [total, spent] = [object(tokens), object(before)];
  const since = (key: string, from = total, less = spent) => Number(from[key]) - Number(less[key]);
  const [cache, spentCache] = [object(total.cache), object(spent.cache)];
  return {
    input: since("input"), output: since("output"), reasoning: since("reasoning"),
    cache: { read: since("read", cache, spentCache), write: since("write", cache, spentCache) }
  };
}

function costSince(cost: unknown, before: unknown): number | null {
  const total = numberValue(cost);
  return total === null ? null : total - (numberValue(before) ?? 0);
}

/**
 * What a message tells of a compaction, or null where it is none's: opencode
 * 1 keeps the summary as an assistant message marked `summary`, opencode 2 as
 * a message of its own type, which says too what set it off.
 */
function compactionOf(fields: Record<string, unknown>): { made: boolean; error: string | null; trigger: Pick<CompactionReport, "trigger"> } | null {
  const own = fields.type === "compaction";
  if (!own && !(fields.role === "assistant" && fields.summary === true)) return null;
  const error = object(fields.error);
  const message = [error.message, object(error.data).message, error.name].find((text) => typeof text === "string") as string | undefined;
  return {
    made: own ? fields.status === "completed" : fields.finish !== undefined,
    error: fields.error === undefined ? null : message ?? "it gave no reason",
    trigger: fields.reason === "manual" ? { trigger: "requested" } : fields.reason === "auto" ? { trigger: "automatic" } : {}
  };
}

function assistantMessages(exportData: OpenCodeExport | null): ExportedAssistantMessage[] {
  return messagesOf(exportData).flatMap((message) => {
    const fields = messageFields(message);
    if ((fields.role ?? fields.type) !== "assistant") return [];
    const content = message.parts ?? message.content;
    const parts = Array.isArray(content) ? content.filter(isRecord) : [];
    const text = parts.map((part) => part.type === "text" && typeof part.text === "string" ? part.text : "").join("");
    return [{ id: fields.id, fields, parts, text, finish: fields.finish }];
  });
}

/**
 * A session's assistant messages with what only the run's stream shows. A
 * session whose server died is stored up to some earlier point, so the stream
 * can hold a later message, more of one, or how one ended. Messages are
 * matched by id, or in order where either source gives none.
 */
function withStreamed(exported: ExportedAssistantMessage[], streamed: AnswerCandidate[]): ExportedAssistantMessage[] {
  const session = exported.map((message) => ({ ...message }));
  // The stream does not show the summary of a compaction.
  const turn = session.filter(({ fields }) => fields.summary !== true);
  const identified = [...session, ...streamed].every(({ id }) => typeof id === "string");
  for (const [index, shown] of streamed.entries()) {
    const stored = identified ? session.find(({ id }) => id === shown.id) : turn[index];
    if (stored === undefined) {
      session.push({ ...shown, fields: {}, parts: [] });
      continue;
    }
    if (shown.text.startsWith(stored.text)) stored.text = shown.text;
    // opencode 2 marks a message it had not stored the end of as `aborted`.
    if (stored.finish === undefined || errorFromEvent(stored.fields)?.type === "aborted") stored.finish = shown.finish ?? stored.finish;
  }
  return session;
}

/**
 * The messages the turn's answer is among. The summary opencode 1 writes when
 * it compacts a session is its own message, and is none of them. Where it
 * compacts once the worker has given a finished answer, it goes on to ask
 * whether anything is left to do, and the reply to that is none either: with
 * no compaction, the turn would have ended on the answer.
 */
function turnMessages(session: ExportedAssistantMessage[]): ExportedAssistantMessage[] {
  const over = session.findIndex(({ fields }, at) => {
    const last = fields.summary === true ? session[at - 1] : undefined;
    return last !== undefined && last.fields.summary !== true && last.finish === "stop" && last.text.trim().length > 0;
  });
  return (over === -1 ? session : session.slice(0, over)).filter(({ fields }) => fields.summary !== true);
}

/**
 * The answer among a session's assistant messages: the text of the one that
 * ended the turn. Text beside tool calls is narration, and where the turn
 * went no further the worker gave no answer. A message that stops without a
 * word after a finished answer leaves that answer standing: opencode 1 can
 * compact a session once the worker has answered and ask it whether anything
 * is left to do.
 */
function answerText(messages: AnswerCandidate[]): string {
  const last = messages.findLast(({ text, finish }) => finish !== "stop" || text.trim().length > 0);
  if (last === undefined || last.finish === "tool-calls") return "";
  return last === messages.at(-1) || last.finish === "stop" ? last.text : "";
}

function runTextPart(event: unknown): string | null {
  if (!isRecord(event) || event.type !== "text" || !isRecord(event.part)) return null;
  return event.part.type === "text" && typeof event.part.text === "string" ? event.part.text : null;
}

/** All the text a run's stream shows: each step is a message, and so is text outside any. */
function streamedMessageText(events: unknown[]): string {
  const messages = new MessageTexts();
  for (const event of events) {
    const text = runTextPart(event);
    if (text !== null) messages.add(undefined, text);
    else if (isRecord(event) && (event.type === "step_start" || event.type === "step_finish")) messages.end();
  }
  return messages.all;
}

/** The assistant messages a run's stream shows, each from its step's start to its finish. */
function streamedMessages(events: unknown[]): AnswerCandidate[] {
  const messages: AnswerCandidate[] = [];
  let open: AnswerCandidate | null = null;
  const begin = (id: unknown): AnswerCandidate => {
    const message = { id, text: "", finish: undefined };
    messages.push(message);
    return message;
  };
  for (const event of events) {
    if (!isRecord(event) || !isRecord(event.part)) continue;
    const text = runTextPart(event);
    if (event.type === "step_start" && event.part.type === "step-start") {
      open = begin(event.part.messageID);
    } else if (text !== null) {
      // Text outside any step is no part of an answer already given.
      if (open === null && answerText(messages).length > 0) continue;
      open ??= begin(event.part.messageID);
      open.text += text;
    } else if (event.type === "step_finish" && event.part.type === "step-finish") {
      if (open !== null) open.finish = event.part.reason;
      open = null;
    }
  }
  return messages;
}

function streamedAnswer(events: unknown[]): string {
  const messages = streamedMessages(events);
  if (messages.length > 0) return answerText(messages);
  // A stream with no step or text part in it is of an older shape.
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!isRecord(event)) {
      continue;
    }
    if (typeof event.text === "string") {
      return event.text;
    }
    if (typeof event.message === "string") {
      return event.message;
    }
  }
  return "";
}

/**
 * The worker's usage as whichever account tells most of it. opencode's own
 * total for the session covers calls that leave no assistant message, such as
 * a compaction's on opencode 2, so it stands unless the messages or the
 * worker's stream show more. Where those two show the same, one that holds an
 * unreadable call says the other may be missing it.
 */
function usageFromExport(exportData: OpenCodeExport, streamed: OpenCodeUsage): OpenCodeUsage {
  const cost = exportData.info?.cost ?? null;
  const session = aggregateOpenCodeUsage([exportData.info?.tokens]);
  const messages = aggregateOpenCodeUsage(assistantMessages(exportData).map(({ fields }) => fields.tokens));
  const stream = streamed.breakdown;
  const streamTellsMost = messages === null || (stream !== null && (stream.totalTokens > messages.totalTokens ||
    (stream.totalTokens === messages.totalTokens && stream.unreadable !== undefined)));
  const calls = streamTellsMost ? stream : messages;
  if (session !== null && !tellsMoreUsage(calls, session)) return { breakdown: session, cost };
  return { breakdown: calls, cost: streamTellsMost ? streamed.cost ?? cost : cost };
}

function usageFromStream(events: unknown[]): OpenCodeUsage {
  const stepTokens: unknown[] = [];
  let cost: number | null = null;
  for (const event of events) {
    if (!isRecord(event) || event.type !== "step_finish") {
      continue;
    }
    const part = object(event.part);
    stepTokens.push(part.tokens);
    const stepCost = numberValue(part.cost);
    if (stepCost !== null) {
      cost = (cost ?? 0) + stepCost;
    }
  }
  return { breakdown: aggregateOpenCodeUsage(stepTokens), cost };
}

/** How full the worker's context was at the last model call these events tell of whole, or null where they tell of none. */
function contextFromSteps(events: unknown[]): ContextOccupancy | null {
  const step = events.findLast((event) => isRecord(event) && event.type === "step_finish" && isWholeTokenAccount(object(event.part).tokens));
  return step === undefined ? null : occupancyOf(object(object(step).part).tokens);
}

/** How full a context was at the model call these tokens account for, or null where they do not tell it whole. */
function occupancyOf(tokens: unknown): ContextOccupancy | null {
  const usage = isWholeTokenAccount(tokens) ? aggregateOpenCodeUsage([tokens]) : null;
  return usage === null || usage.totalTokens === 0 ? null : { tokens: usage.totalTokens, window: null };
}

/** All the worker wrote, as its export shows it; empty where it shows only blank text, which leaves the export unusable. */
function writtenText(exportData: OpenCodeExport | null): string {
  const text = joinMessageTexts(assistantMessages(exportData).map((message) => message.text));
  return text.trim().length === 0 ? "" : text;
}

/** The `provider/model` a session ran on, as opencode names it; null where either name is missing or blank. */
function sessionModel({ model }: Record<string, unknown>): string | null {
  const names = (name: unknown): name is string => typeof name === "string" && name.trim().length > 0;
  return isRecord(model) && names(model.id) && names(model.providerID)
    ? `${model.providerID}/${model.id}`
    : null;
}

/** Whether a session's, message's or step's `tokens` can be read whole: both releases give each all five counts. */
function isWholeTokenAccount(tokens: unknown): boolean {
  if (!isRecord(tokens) || !isRecord(tokens.cache)) return false;
  return [tokens.input, tokens.output, tokens.reasoning, tokens.cache.read, tokens.cache.write]
    .every(isTokenCount);
}

/** Whether `tokens` gives its spend as one total and no classes. */
function isTotalAlone(tokens: unknown): boolean {
  return isRecord(tokens) && isTokenCount(tokens.total) &&
    [tokens.input, tokens.output, tokens.reasoning, tokens.cache].every((count) => count === undefined);
}

/**
 * The tools a worker reaches its subagents through: opencode 1's `task`,
 * opencode 2's `subagent`, and `execute`, whose code can call other tools.
 */
const SUBAGENT_TOOLS: ReadonlySet<unknown> = new Set(["task", "subagent", "execute"]);

/** Whether a tool call in a run's stream or its export could have started a subagent. */
function startedSubagent(events: unknown[], exportData: OpenCodeExport): boolean {
  return [
    ...events.map((event) => object(object(event).part)),
    ...assistantMessages(exportData).flatMap(({ parts }) => parts)
  ].some((part) => part.type === "tool" && SUBAGENT_TOOLS.has(part.tool ?? part.name));
}

function openCodeTokenSnapshot(tokens: unknown): OpenCodeTokenSnapshot | null {
  if (!isRecord(tokens)) {
    return null;
  }
  const count = (source: Record<string, unknown>, key: string): number | null => isTokenCount(source[key]) ? source[key] : null;
  const inputTokens = count(tokens, "input");
  const outputTokens = count(tokens, "output");
  const reasoningOutputTokens = count(tokens, "reasoning");
  const cache = tokens.cache;
  const cacheReadTokens = isRecord(cache) ? count(cache, "read") : null;
  const cacheCreationInputTokens = isRecord(cache) ? count(cache, "write") : null;
  const cachedInputTokens =
    cacheReadTokens === null && cacheCreationInputTokens === null
      ? null
      : (cacheReadTokens ?? 0) + (cacheCreationInputTokens ?? 0);
  const reportedTotal = count(tokens, "total");
  if (
    inputTokens === null &&
    outputTokens === null &&
    reasoningOutputTokens === null &&
    cachedInputTokens === null &&
    reportedTotal === null
  ) {
    return null;
  }
  return {
    cachedInputTokens: cachedInputTokens ?? 0,
    ...(cacheCreationInputTokens === null ? {} : { cacheCreationInputTokens }),
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    reasoningOutputTokens: reasoningOutputTokens ?? 0,
    reportedTotal,
    hasCategorisedTokens:
      cachedInputTokens !== null ||
      inputTokens !== null ||
      outputTokens !== null ||
      reasoningOutputTokens !== null
  };
}

/** Every step is a call to the provider, charged for its own input as well as for what it generated. */
function aggregateOpenCodeUsage(tokenSnapshots: unknown[]): TokenUsageBreakdown | null {
  let unreadable = 0;
  let sawUsage = false;
  let cachedInputTokens = 0;
  let cacheCreationInputTokens: number | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningOutputTokens = 0;
  let uncategorisedTokens = 0;
  for (const tokens of tokenSnapshots) {
    if (!isWholeTokenAccount(tokens) && !isTotalAlone(tokens)) unreadable += 1;
    const snapshot = openCodeTokenSnapshot(tokens);
    if (snapshot === null) {
      continue;
    }
    sawUsage = true;
    cachedInputTokens += snapshot.cachedInputTokens;
    if (snapshot.cacheCreationInputTokens !== undefined) {
      cacheCreationInputTokens = (cacheCreationInputTokens ?? 0) + snapshot.cacheCreationInputTokens;
    }
    inputTokens += snapshot.inputTokens;
    outputTokens += snapshot.outputTokens;
    reasoningOutputTokens += snapshot.reasoningOutputTokens;
    if (!snapshot.hasCategorisedTokens && snapshot.reportedTotal !== null) {
      uncategorisedTokens += snapshot.reportedTotal;
    }
  }
  if (!sawUsage) {
    return null;
  }
  const totalTokens =
    cachedInputTokens + inputTokens + outputTokens + reasoningOutputTokens + uncategorisedTokens;
  return {
    cachedInputTokens,
    ...(cacheCreationInputTokens === undefined ? {} : { cacheCreationInputTokens }),
    inputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
    ...unreadableMark(unreadable)
  };
}

/**
 * Whether the model ended the last of a worker's messages itself, with no tool
 * call to answer; null where that message does not say how it ended.
 */
function modelEndedTurn(messages: AnswerCandidate[]): boolean | null {
  const finish = messages.at(-1)?.finish;
  return typeof finish === "string" ? finish !== "tool-calls" && finish !== "error" : null;
}

/** Whether the stream of a run Ensemble stopped shows that the worker had finished its turn. */
function streamShowsCompletion(events: unknown[]): boolean {
  const messages = streamedMessages(events);
  return workerTurnOver(events, messages, null) && !replyCutShort(messages.at(-1)?.finish);
}

/**
 * Whether a worker whose run was then cut off had finished its turn. opencode
 * 2 closes a turn in its session with an `idle` message that gives the turn's
 * outcome, and background work can open another turn after it. Without that
 * record, the model's own last message decides. A call still being retried is
 * work the turn, or one after it, had left to do.
 */
function workerTurnOver(events: unknown[], messages: AnswerCandidate[], exportData: OpenCodeExport | null): boolean {
  if (outstandingRetryError(events, messages) !== null) return false;
  const last = Array.isArray(exportData?.messages) ? exportData.messages.filter(isRecord).at(-1) : undefined;
  if (last?.type === "idle") return last.outcome === "succeeded";
  if (last !== undefined && (isRecord(last.info) ? last.info.role : last.type) !== "assistant") return false;
  return modelEndedTurn(messages) === true;
}

/**
 * The signal that ended the worker's process. opencode answers one it handles,
 * such as SIGTERM, by exiting with the code a shell gives for it.
 */
function endingSignal({ exitCode, signal }: OpenCodeRunResult): string | null {
  if (signal !== null || exitCode === null) return signal;
  return Object.entries(constants.signals).find(([, number]) => exitCode === 128 + number)?.[0] ?? null;
}

/**
 * How `opencode run` prints the loss of the private server it started: the
 * failed request of its own client. A provider's transport error reaches it as
 * the turn's failure, with a type of its own (`provider.transport`) and
 * without this opening (read on 2.6.7).
 */
const SERVER_LOST = /^Transport: /;
const SERVER_NEVER_READY = /^Standalone server exited before reporting readiness/;

/** The death of the private server a worker ran on, as its run printed it, or null where it printed none. */
function privateServerLoss(events: unknown[], exportData: OpenCodeExport | null): string | null {
  const printed = lastPrintedError(events);
  if (printed?.type !== "unknown" || turnFailureRecorded(events, exportData)) return null;
  const account = printed.message.replace(SERVER_LOST, "");
  if (SERVER_LOST.test(printed.message)) {
    return `the worker was lost: the private opencode server it ran on died before the run ended (${account})`;
  }
  if (SERVER_NEVER_READY.test(printed.message)) {
    return `the worker was lost: the private opencode server it was to run on ended as it started (${account})`;
  }
  return null;
}

/** The signal that ended a worker's process before its turn was over, or null where none did. */
function workerProcessLoss(run: OpenCodeRunResult, events: unknown[], messages: AnswerCandidate[]): string | null {
  const signal = endingSignal(run);
  if (signal === null) return null;
  const retried = outstandingRetryError(events, messages);
  const stderr = standardErrorAccount(run);
  return `the worker was lost: its opencode process was ended by signal ${signal} before its turn completed` +
    (retried === null ? "" : `, while opencode was trying again after: ${retried.message}`) +
    (stderr.length === 0 ? "" : `. It wrote on standard error: ${stderr}`);
}

/** What a run wrote on standard error, less a configuration file's text: opencode 1 prints one it cannot parse whole, keys included. */
function standardErrorAccount({ stderr }: OpenCodeRunResult): string {
  return openCodeConfigurationFault(stderr) ?? stderr.trim();
}

function openCodeFailureMessage(run: OpenCodeRunResult, events: unknown[], messages: AnswerCandidate[]): string {
  // A run cut off between tries reported no failure of its own: the error
  // it was retrying on is what held it up.
  const reported = streamedFailure(events) ?? outstandingRetryError(events, messages);
  if (reported !== null) {
    return `opencode run failed: ${reported.message}`;
  }
  const stderr = standardErrorAccount(run);
  if (stderr.length > 0) {
    return `opencode run failed: ${stderr}`;
  }
  return `opencode run ${commandEnding(run)}`;
}

interface OpenCodeReportedFailure {
  message: string;
  /** opencode 2's name for the condition, such as `provider.quota`. */
  type?: string;
  provider?: ReturnType<typeof providerDiagnostics>;
}

function conditionDiagnostics({ provider, type }: OpenCodeReportedFailure) {
  return { ...provider, ...(type === undefined ? {} : { error_type: type }) };
}

/** A `retry` event carries the error opencode is about to try again after, which the run may recover from. */
function isRetryEvent(event: unknown): boolean {
  return isRecord(event) && event.type === "retry";
}

function streamedFailure(events: unknown[]): OpenCodeReportedFailure | null {
  return events.filter((event) => !isRetryEvent(event)).map(errorFromEvent).find((failure) => failure !== null) ?? null;
}

function lastRetriedError(events: unknown[]): OpenCodeReportedFailure | null {
  return errorFromEvent(events.findLast(isRetryEvent));
}

function lastPrintedError(events: unknown[]): OpenCodeReportedFailure | null {
  return errorFromEvent(events.findLast((event) => isRecord(event) && event.type === "error"));
}

/** Whether a run failed because opencode 2 knows no such model, as where the file that defines it was passed over. */
function modelUnavailable(stdout: string): boolean {
  return streamedFailure(parseRunEvents(stdout).events)?.type === "provider.no-route";
}

/**
 * Whether opencode 2 ended a failed run itself. It then waits for the
 * session's background work, and the last error it prints is the failure
 * that the session records on an `idle` message. A run that lost its server
 * prints the loss, which no session records, even where the worker's own
 * turn was over and only a subagent's was still open.
 */
function turnFailureRecorded(events: unknown[], exportData: OpenCodeExport | null): boolean {
  const printed = lastPrintedError(events);
  if (printed === null || !Array.isArray(exportData?.messages)) return false;
  return exportData.messages.some((message) => {
    if (!isRecord(message) || message.type !== "idle") return false;
    const recorded = errorFromEvent(message);
    return recorded !== null && recorded.type === printed.type && recorded.message === printed.message;
  });
}

/** The error behind the last promised retry, unless the run has moved on since or the message it was for is finished. */
function outstandingRetryError(events: unknown[], messages: AnswerCandidate[]): OpenCodeReportedFailure | null {
  const last = events.findLastIndex(isRetryEvent);
  if (events.slice(last + 1).some(isProgressEvent)) return null;
  const retry = events[last];
  const retried = isRecord(retry) && typeof retry.messageID === "string"
    ? messages.find(({ id }) => id === retry.messageID) : undefined;
  return typeof retried?.finish === "string" && retried.finish !== "error" ? null : lastRetriedError(events);
}

function reportedRunFailure(
  run: OpenCodeRunResult, events: unknown[], messages: ExportedAssistantMessage[], text: string
): OpenCodeReportedFailure | null {
  const eventError = streamedFailure(events);
  if (eventError !== null) {
    return eventError;
  }
  // opencode 2 marks what a dead run left unfinished `aborted`. How the
  // process ended says more, so it stands as the failure.
  const isTraceOfDeath = (failure: OpenCodeReportedFailure | null) => failure?.type === "aborted" && run.exitCode !== 0;
  const assistantError = errorFromEvent(messages.at(-1)?.fields);
  if (assistantError !== null && !isTraceOfDeath(assistantError)) {
    return assistantError;
  }
  // Tool errors can be recovered within a turn. Only attribute an empty
  // answer to a failed tool when it is the last tool the worker reported,
  // and never where the process was killed: the worker might have recovered.
  if (text.trim().length > 0 || endingSignal(run) !== null) {
    return null;
  }
  const exportedTools = messages.flatMap(({ parts }) => parts).filter((part) => part.type === "tool");
  const streamedTools = events
    .flatMap((event) => isRecord(event) && isRecord(event.part) && event.part.type === "tool" ? [event.part] : []);
  const lastTool = exportedTools.at(-1) ?? streamedTools.at(-1);
  if (lastTool === undefined || !isRecord(lastTool.state) || lastTool.state.status !== "error") {
    return null;
  }
  const error = errorFromEvent(lastTool.state);
  if (isTraceOfDeath(error)) {
    return null;
  }
  const tool = lastTool.tool ?? lastTool.name;
  return { message: `tool ${typeof tool === "string" ? tool : "unknown"} failed: ${error?.message ?? "no diagnostic reported"}` };
}

/** Bun's advice at the end of a lost connection's account, on an option of its own `fetch()` that no reader here can set. */
const FETCH_ADVICE = / For more information, pass `verbose: true` in the second argument to fetch\(\)\.?/;

/** The error an event, a message or a tool's state carries, less `FETCH_ADVICE`. */
function errorFromEvent(event: unknown): OpenCodeReportedFailure | null {
  const failure = carriedError(event);
  return failure === null ? null : { ...failure, message: failure.message.replace(FETCH_ADVICE, "") };
}

/** The error as opencode gives it: opencode 1 nests its account under `data`. */
function carriedError(event: unknown): OpenCodeReportedFailure | null {
  if (!isRecord(event)) {
    return null;
  }
  const error = event.error;
  if (typeof error === "string") {
    return { message: error };
  }
  if (isRecord(error)) {
    const data = isRecord(error.data) ? error.data : undefined;
    const type = typeof error.type === "string" ? error.type : data?.type;
    const provider = providerDiagnostics(error, [type], data);
    const message = [data?.message, error.message, error.name, type].find((text) => typeof text === "string");
    if (message === undefined && Object.keys(provider).length === 0) return null;
    return {
      message: message ?? "no diagnostic reported",
      provider,
      ...(typeof type === "string" ? { type } : {})
    };
  }
  return null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The whitespace-stream bound on `opencode run`'s JSON stream: text parts, and tool or reasoning events. */
function watchOpenCodeLine(line: string, whitespace: WhitespaceStream): void {
  const event = parseRunEvent(line);
  const text = runTextPart(event);
  if (text !== null) {
    whitespace.observeText(text);
  } else if (isRecord(event) && (event.type === "tool_use" || event.type === "reasoning")) {
    whitespace.observeActivity();
  }
}

/** A step's opening is no progress: opencode emits it before the first request goes out. */
const OPENCODE_PROGRESS_EVENTS = new Set<unknown>(["text", "reasoning", "tool_use", "step_finish"]);

function isProgressEvent(event: unknown): boolean {
  return isRecord(event) && OPENCODE_PROGRESS_EVENTS.has(event.type);
}

function openCodeRetrySign(line: string): RetryPromiseSign {
  const event = parseRunEvent(line);
  if (isRetryEvent(event)) return "promise";
  return isProgressEvent(event) ? "progress" : null;
}
