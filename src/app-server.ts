import { randomUUID } from "node:crypto";
import type { WorkerScopes } from "./worker-scopes.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { Socket } from "node:net";

import {
  AppServerBackpressureError,
  AppServerExitedError,
  AppServerFirstOutputTimeoutError,
  AppServerOverloadedError,
  AppServerRequestError,
  AppServerRetryPromiseBrokenError,
  AppServerSystemError,
  AppServerTurnEndedError,
  AppServerStartupTimeoutError,
  attachAppServerDiagnostic,
  attachPartialWorkerText,
  attachPartialTranscript,
  attachFirstDeltaMs,
  attachWorkerExitStatus,
  CodexSchemaSubsetUnsupportedError,
  TurnTimeoutError,
  WhitespaceStreamError
} from "./errors.js";
import type { AppServerDiagnostic, WorkerExitStatus } from "./errors.js";
import { CODEX_TRANSCRIPT, transcriptContent } from "./live-transcript.js";
import { DEFAULT_RETRY_PROMISE_SILENCE_TIMEOUT_MS } from "./retry-promises.js";

import type { CompactionReport } from "./compaction.js";
import type {
  CodexModelProvider,
  ContextOccupancy,
  JsonObject,
  RuntimeEvent,
  RuntimeTransport,
  CodexModelListing,
  CodexThreadAgentSettings,
  ThreadStartOptions,
  TokenUsageEvent,
  TurnResult,
  TurnStartOptions,
  WorkerVariable
} from "./types.js";
import { readBoundedLines } from "./bounded-line-reader.js";
import { tokenUsageEventFromParams } from "./budget.js";
import { isTokenCount } from "./usage-summary.js";
import { launchEnvironment } from "./engine-environment.js";
import { MessageTexts } from "./message-texts.js";
import { WhitespaceStream } from "./whitespace-stream.js";

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timeout: NodeJS.Timeout;
  onAnswer: ((answer: RpcMessage) => void) | undefined;
}

export interface RpcErrorPayload {
  code: number | string | undefined;
  message: string | undefined;
  data?: unknown;
  /** The provider's HTTP status a turn-error notification forwarded in its `codexErrorInfo`. */
  httpStatusCode?: number;
}

interface RpcMessage {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

/** Observed turn evidence; callbacks are best-effort and never control execution. */
export interface TurnProgressObserver {
  onOutput?: () => void;
  onIdentity?: (identity: { resolvedModel: string | null; resolvedEffort: string | null }) => void;
  onUsage?: (event: TokenUsageEvent) => void;
  /** How full the worker's context is, each time its engine tells; null where it is known to have changed and not by how much. */
  onContext?: (occupancy: ContextOccupancy | null) => void;
  /** The engine compacted the worker's conversation, by itself or as asked. */
  onCompacted?: (compaction: CompactionReport) => void;
}

/** One server notification about a thread's turn, with when it arrived. */
interface TurnFrame {
  method: string;
  params: JsonObject;
  receivedAt: number;
  /** A usage report that tells of no spend (`#tellsSpend`). */
  spendless?: boolean;
}

/** A compaction can outlive its caller. Keep its session observer until the turn ends. */
interface PendingCompaction {
  turnId: string | undefined;
  tokensBeforeCompaction: number | null;
  onCompacted: TurnProgressObserver["onCompacted"];
  resume?: () => void;
}

interface TurnState {
  whitespace: WhitespaceStream;
  progress: TurnProgressObserver;
  threadId: string;
  /** Learned from turn/start, the item recording the turn's own prompt, or the first turn-correlated inbound frame. */
  turnId: string | undefined;
  /** Waiting to submit, waiting for the start reply, or what the app-server answered. */
  start: "waiting" | "unanswered" | "accepted" | "refused";
  /** A compact request has no prompt or start reply naming its turn. */
  compaction?: PendingCompaction;
  /** Frames that may be this turn's or an unnamed earlier turn's, kept until this turn is named (`#ownerUndecided`). */
  undecided: TurnFrame[];
  startedAt: number;
  firstDeltaAt: number | null;
  /** Whether the supervisor-facing first-output callback has fired for this turn. */
  firstOutputSeen: boolean;
  onFirstOutput: (() => void) | undefined;
  onPromptRecorded: TurnStartOptions["onPromptRecorded"];
  /** The id this turn's prompt was sent under, which Codex repeats on the item recording it. Set where `onPromptRecorded` is. */
  promptId: string | undefined;
  onTranscriptEvent: TurnStartOptions["onTranscriptEvent"];
  completedAt: number | null;
  /** What each agent message streamed. */
  deltaTexts: MessageTexts;
  /** Every agent message of the turn: as completed, or what had streamed of it. */
  written: MessageTexts;
  itemText?: string;
  items: Map<string, number>;
  /** How full the context was as the compaction under way began. */
  tokensBeforeCompaction: number | null;
  tokenUsageEvents: TokenUsageEvent[];
  consecutiveRetryPromises: number;
  retryPromiseSilenceDeadline: NodeJS.Timeout | undefined;
  systemErrorDiagnosticGraceDeadline: NodeJS.Timeout | undefined;
  /** The honest terminal rendering if Codex never sends its separate error notification. */
  systemErrorDiagnosticFallback: Error | undefined;
  firstOutputDeadline: NodeJS.Timeout | undefined;
  promise: Promise<TurnResult>;
  resolve: (result: TurnResult) => void;
  reject: (reason: Error) => void;
  timeout: NodeJS.Timeout | undefined;
}

const MAX_CONSECUTIVE_APP_SERVER_RETRY_PROMISES = 5;
/** What is said of a thread's `systemError` status, which has no field for its cause. */
const SYSTEM_ERROR_WITHOUT_DIAGNOSTIC = "Codex app-server reported terminal systemError without a diagnostic";
/**
 * A started turn that remains completely silent costs a worker slot without
 * producing evidence. Healthy long turns disarm this on their first output-bearing frame.
 */
const DEFAULT_FIRST_OUTPUT_TIMEOUT_MS = 15 * 60 * 1_000;
/**
 * How long a closed stdout or a broken stdin waits for the process's own exit
 * event before it settles the transport. A dying app-server closes its pipes
 * before its exit status can be read, by tens of milliseconds on a busy
 * machine; a live one that closed a pipe still fails promptly.
 */
const PIPE_CLOSE_EXIT_GRACE_MS = 500;
/**
 * Codex can announce terminal systemError immediately before its separate
 * diagnostic-bearing error notification. Retain the turn just long enough to
 * preserve that diagnostic, while still rejecting an abandoned status promptly.
 */
const SYSTEM_ERROR_DIAGNOSTIC_GRACE_MS = 50;
/**
 * Upper bound for one newline-delimited app-server frame before parsing. The
 * payload-depth cap protects the parsed shape; this bound protects the
 * upstream assembly that would otherwise retain an arbitrarily large line.
 */
const MAX_APP_SERVER_STDOUT_LINE_BYTES = 1024 * 1024;
const DECODE_FAILURE_BUFFER_PREFIX_BYTES = 512;
const DECODE_FAILURE_LINE_PREFIX_CHARACTERS = 512;
const SKILL_DISCOVERY_STABILITY_INTERVAL_MS = 1_000;
const MAX_SKILL_DISCOVERY_ATTEMPTS = 10;
/**
 * Aggregate wall-clock bound on one discovery, checked between samples:
 * the attempt cap bounds the call count, each call is bounded by the
 * request timeout, and this deadline stops the loop from starting another
 * sample once the elapsed budget is spent — discovery is paid inside a
 * held admission slot. An in-flight sample is not raced against it, so
 * the true ceiling is this deadline plus one request timeout.
 */
const SKILL_DISCOVERY_DEADLINE_MS = 30_000;
/**
 * How many settled turn ids the transport remembers per process. A held
 * thread recycles across turns, and a straggler frame from a turn already
 * settled must never be learned as the identity of the turn now live on
 * that thread; remembering the settled ids is what makes that refusal
 * possible before the live turn has learned its own id. The bound keeps a
 * long run's memory flat — stragglers arrive within seconds of the turn
 * they belong to, so the oldest remembered ids are the ones that can no
 * longer matter.
 */
const MAX_REMEMBERED_SETTLED_TURN_IDS = 256;

interface ThreadTranscript {
  events: JsonObject[];
  resolvedModel: string | null;
  resolvedEffort: string | null;
}

export interface CodexAppServerTransportOptions {
  cwd: string;
  codexBin: string;
  /** Shared run-owned manager; placement completes before the protocol handshake. */
  scopes?: WorkerScopes;
  scopeGroup?: string;
  /** Machine-declared variables injected over the inherited environment. */
  workerEnv?: Readonly<Record<string, WorkerVariable>>;
  requestTimeoutMs: number;
  retryPromiseSilenceTimeoutMs?: number;
  firstOutputTimeoutMs?: number;
  startupHandshakeTimeoutMs?: number;
  clientName: string;
  clientVersion: string;
  onEvent?: (event: RuntimeEvent) => void;
  /** Test seam for discovery's deliberately time-spaced cold-start sampling. */
  skillDiscoveryStabilityIntervalMs?: number;
  /** Aggregate wall-clock bound on one discovery's whole sampling loop. */
  skillDiscoveryDeadlineMs?: number;
}

/**
 * Defers app-server startup to the first worker that names Codex, so a run
 * pays the startup cost — and the requirement that the `codex` CLI exists —
 * only for the engines its script actually uses. Startup is single-flight
 * and memoised, failures included: concurrent first users share one
 * handshake, and a failed spawn rejects every later use with the original
 * cause instead of respawning a binary that is not there.
 */
export class LazyCodexAppServerTransport implements RuntimeTransport {
  readonly cwd: string;

  #options: CodexAppServerTransportOptions;
  #transportPromise: Promise<CodexAppServerTransport> | undefined;
  #startupCancellation = new AbortController();
  #closed = false;
  #terminationListeners = new Set<(error: Error) => void>();
  #terminationError: Error | undefined;

  constructor(options: CodexAppServerTransportOptions) {
    this.cwd = options.cwd;
    this.#options = options;
  }

  onTermination(listener: (error: Error) => void): () => void {
    if (this.#closed) return () => {};
    if (this.#terminationError !== undefined) {
      try { listener(this.#terminationError); } catch { /* Observers cannot fail a transport. */ }
      return () => {};
    }
    this.#terminationListeners.add(listener);
    return () => { this.#terminationListeners.delete(listener); };
  }

  async openThread(options: ThreadStartOptions): Promise<string> {
    const transport = await this.#transport();
    return transport.openThread(options);
  }

  async listModels(): Promise<readonly CodexModelListing[]> {
    const transport = await this.#transport();
    return transport.listModels();
  }

  async listSkills(cwd?: string): Promise<readonly string[]> {
    const transport = await this.#transport();
    return transport.listSkills(cwd);
  }

  async readThreadAgentSettings(threadId: string, cwd?: string): Promise<CodexThreadAgentSettings> {
    const transport = await this.#transport();
    return transport.readThreadAgentSettings(threadId, cwd);
  }

  async runTurn(threadId: string, prompt: string, options: TurnStartOptions & TurnProgressObserver): Promise<TurnResult> {
    const transport = await this.#transport();
    return transport.runTurn(threadId, prompt, options);
  }

  async readModelProvider(id: string, cwd?: string): Promise<CodexModelProvider> {
    const transport = await this.#transport();
    return transport.readModelProvider(id, cwd);
  }

  async compactThread(threadId: string, options: TurnStartOptions & TurnProgressObserver): Promise<TurnResult> {
    const transport = await this.#transport();
    return transport.compactThread(threadId, options);
  }

  async close(): Promise<void> {
    // Latch: teardown is terminal. A straggler reaching the substrate after
    // close must fail, not spawn a fresh app-server nothing will ever stop.
    this.#closed = true;
    this.#terminationListeners.clear();
    // Startup owns a live child before its promise resolves. Cancel its
    // handshake now so closing never waits for the startup deadline first.
    this.#startupCancellation.abort(new AppServerExitedError("codex app-server transport is closed"));
    if (this.#transportPromise === undefined) {
      return;
    }

    let transport: CodexAppServerTransport;
    try {
      transport = await this.#transportPromise;
    } catch {
      // The startup failure already rejected the worker that triggered it;
      // closing a substrate that never came up has nothing left to do.
      return;
    }
    await transport.close();
  }

  #transport(): Promise<CodexAppServerTransport> {
    if (this.#closed) {
      return Promise.reject(new AppServerExitedError("codex app-server transport is closed"));
    }
    this.#transportPromise ??= CodexAppServerTransport.start(this.#options, this.#startupCancellation.signal).then((transport) => {
      transport.onTermination((error) => this.#noteTermination(error));
      return transport;
    }).catch((error: unknown) => {
      this.#noteTermination(error instanceof Error ? error : new Error(String(error)));
      throw error;
    });
    return this.#transportPromise;
  }

  #noteTermination(error: Error): void {
    if (this.#closed || this.#terminationError !== undefined) return;
    this.#terminationError = error;
    for (const listener of this.#terminationListeners) {
      try { listener(error); } catch { /* One observer cannot stop the others. */ }
    }
    this.#terminationListeners.clear();
  }
}

export class CodexAppServerTransport implements RuntimeTransport {
  readonly cwd: string;

  #process: ChildProcessWithoutNullStreams;
  #requestTimeoutMs: number;
  #retryPromiseSilenceTimeoutMs: number;
  #firstOutputTimeoutMs: number;
  #startupHandshakeTimeoutMs: number;
  #skillDiscoveryStabilityIntervalMs: number;
  #skillDiscoveryDeadlineMs: number;
  #nextId = 0;
  #pending = new Map<number, PendingRequest>();
  #turns = new Map<string, TurnState>();
  #transcripts = new Map<string, ThreadTranscript>();
  /** Each worker directory's skill names as last settled, or the first discovery still settling them. */
  readonly #settledSkills = new Map<string, Promise<readonly string[]>>();
  /**
   * Each open thread's served identity as its `thread/start` answer reported
   * it — the model and reasoning effort the thread runs at for its whole
   * life. `#completeTurn` prunes a turn's transcript buffer, so a held
   * session's later turns re-register from here rather than from nothing:
   * the engine confirmed the identity once, and every turn on the thread is
   * served under it.
   */
  readonly #threadIdentity = new Map<string, Pick<ThreadTranscript, "resolvedModel" | "resolvedEffort">>();
  /** Each thread's cumulative spend and the size of its context, as Codex last told them. */
  readonly #threadUsage = new Map<string, { total: number; context: ContextOccupancy | null }>();
  /** Ids of turns this transport has settled, insertion-ordered so the bound evicts the oldest. */
  #settledTurnIds = new Set<string>();
  /** Timed-out compactions still occupying their threads. */
  #pendingCompactions = new Map<string, PendingCompaction>();
  /**
   * Each thread's turns given up while their `turn/start` was unanswered.
   * Codex may be running one, under an id nothing has said yet, so until a
   * later turn on the thread is named, a frame there could be either's.
   */
  #unnamedTurns = new Map<string, Set<TurnState>>();
  /** What to do with the answer to a request that outlived its own deadline, by request id. */
  #lateAnswers = new Map<number, (answer: RpcMessage) => void>();
  #stderrTail: string[] = [];
  #exitStatus: WorkerExitStatus | null = null;
  #hasExited = false;
  #stdinFailureGrace: NodeJS.Timeout | undefined;
  #terminalError: AppServerExitedError | undefined;
  #writeFailureWaiters = new Set<(error: AppServerExitedError) => void>();
  #onEvent: ((event: RuntimeEvent) => void) | undefined;
  #closing = false;
  #terminationListeners = new Set<(error: Error) => void>();

  private constructor(options: CodexAppServerTransportOptions) {
    this.cwd = options.cwd;
    this.#requestTimeoutMs = options.requestTimeoutMs;
    this.#retryPromiseSilenceTimeoutMs =
      options.retryPromiseSilenceTimeoutMs ?? DEFAULT_RETRY_PROMISE_SILENCE_TIMEOUT_MS;
    this.#firstOutputTimeoutMs = options.firstOutputTimeoutMs ?? DEFAULT_FIRST_OUTPUT_TIMEOUT_MS;
    this.#startupHandshakeTimeoutMs = options.startupHandshakeTimeoutMs ?? 120_000;
    this.#skillDiscoveryStabilityIntervalMs =
      options.skillDiscoveryStabilityIntervalMs ?? SKILL_DISCOVERY_STABILITY_INTERVAL_MS;
    this.#skillDiscoveryDeadlineMs = options.skillDiscoveryDeadlineMs ?? SKILL_DISCOVERY_DEADLINE_MS;
    this.#onEvent = options.onEvent;
    this.#process = spawn(options.codexBin, ["app-server"], {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: launchEnvironment("codex", options.workerEnv),
      // Out of the terminal's reach, as every other engine's workers are: a
      // hangup the run is to ignore would otherwise end the server, and a
      // Ctrl-C would end it before the launcher had stopped its turns.
      detached: true
    });

    this.#wireReader();
    this.#wireStderr();
    this.#process.stdin.on("error", () => {
      // Writable.write reports a closed pipe both here and through its
      // callback. Observe the event, but let process exit carry the reason
      // if this is a dying substrate rather than a live server closing stdin.
      this.#scheduleStdinFailure();
    });
    this.#process.once("exit", (code, signal) => {
      // The observed exit is evidence: retained so every turn this death
      // terminalises carries how the process died, not only that it did.
      this.#exitStatus = { exitCode: code, signal };
      this.#failAll(new AppServerExitedError(`codex app-server exited with code ${code ?? "null"} signal ${signal ?? "null"}`));
    });
    // Without a listener, a spawn failure (codex missing, bad codexBin) surfaces
    // as an uncaught 'error' event and kills the whole process instead of
    // rejecting the startup handshake.
    this.#process.once("error", (error) => {
      this.#failAll(new AppServerExitedError(`codex app-server process error: ${error.message}`));
    });
  }

  static async start(options: CodexAppServerTransportOptions, signal?: AbortSignal): Promise<CodexAppServerTransport> {
    signal?.throwIfAborted();
    const transport = new CodexAppServerTransport(options);
    const cancelStartup = (): void => {
      transport.#failAll(new AppServerExitedError("codex app-server startup cancelled"));
    };
    signal?.addEventListener("abort", cancelStartup, { once: true });
    try {
      if (transport.#process.pid !== undefined && options.scopes !== undefined) {
        const pid = transport.#process.pid;
        const outcome = await options.scopes.place(options.scopeGroup ?? "codex", [pid]);
        if (outcome.kind !== "placed") {
          options.onEvent?.({
            method: "codex/workerScopePlacement",
            params: { pid, kind: outcome.kind, ...(outcome.kind === "refused" ? { reason: outcome.reason } : {}) },
            receivedAt: Date.now()
          });
        }
      }
      // Cancellation can arrive during placement, before any request exists
      // to reject. Do not start the handshake after that cancellation.
      signal?.throwIfAborted();
      await transport.#handshake(options.clientName, options.clientVersion);
    } catch (error) {
      await transport.close();
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancelStartup);
    }
    return transport;
  }

  /** Idle server state cannot settle a script; only a request or turn can. */
  #updateLiveness(): void {
    const referenced = !this.#hasExited && (this.#pending.size > 0 || this.#turns.size > 0);
    if (this.#exitStatus === null) {
      if (referenced) this.#process.ref();
      else this.#process.unref();
    }
    // Node creates sockets for spawned stdio pipes. The child process and
    // each pipe hold independent event-loop references. A descendant can
    // retain a live pipe after the server exits, so release it independently.
    for (const pipe of [this.#process.stdin, this.#process.stdout, this.#process.stderr]) {
      if (pipe.destroyed) continue;
      if (referenced) (pipe as Socket).ref();
      else (pipe as Socket).unref();
    }
  }

  async openThread(options: ThreadStartOptions): Promise<string> {
    const cwd = options.cwd ?? this.cwd;
    const config = threadStartConfig(options);
    const start = async (developerInstructions?: string) => {
      const requestParams = {
        cwd,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        ephemeral: true,
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(developerInstructions !== undefined ? { developerInstructions } : {}),
        ...(config !== undefined ? { config } : {})
      };
      return { requestParams, result: await this.#request("thread/start", requestParams) };
    };
    const { requestParams, result } = options.standingInstructions === undefined
      ? await start()
      : await this.#startInstructed(options.standingInstructions, cwd, start);

    const resultObject = asJsonObject(result);
    const directThreadId = resultObject?.threadId;
    const nestedThread = asJsonObject(resultObject?.thread);
    const nestedThreadId = nestedThread?.id;

    const threadId = typeof directThreadId === "string" ? directThreadId : typeof nestedThreadId === "string" ? nestedThreadId : null;
    if (threadId !== null) {
      const resolvedModel = resultObject?.model;
      // The v2 ThreadStartResponse reports the effective model and nullable
      // reasoning effort — the server's own account of what the thread runs
      // at, pinned or not. Retained until the turn finishes so the result
      // reports what was served; nothing later overwrites either from the
      // request (a pin the server did not confirm is not served evidence).
      const resolvedEffort = resultObject?.reasoningEffort;
      const identity = {
        resolvedModel: typeof resolvedModel === "string" && resolvedModel.length > 0 ? resolvedModel : null,
        resolvedEffort: typeof resolvedEffort === "string" && resolvedEffort.length > 0 ? resolvedEffort : null
      };
      this.#threadIdentity.set(threadId, identity);
      const provider = resultObject?.modelProvider;
      if (typeof provider === "string") options.onModelProvider?.(provider);
      this.#transcripts.set(threadId, {
        ...identity,
        events: [
          {
            direction: "client",
            method: "thread/start",
            params: requestParams,
            recordedAt: new Date().toISOString()
          },
          {
            direction: "server",
            method: "thread/start/result",
            result,
            recordedAt: new Date().toISOString()
          }
        ]
      });
      return threadId;
    }
    throw new AppServerRequestError("thread/start", {
      code: undefined,
      message: "response did not contain result.thread.id or result.threadId",
      data: result
    });
  }

  /**
   * Starts a thread whose developer instructions are the ones Codex's
   * configuration gives it for `cwd`, then `standing`. `thread/start`'s field
   * replaces the configured ones, so they are read first and sent with it.
   *
   * Codex marks a project it has not met as trusted when a thread starts
   * there, and only then takes the project's own configuration. That can
   * change what is configured, so where the first reading left a project's
   * file out it is read again, and a thread started with other instructions
   * is left unused for one that has them. No turn has been sent by then.
   */
  async #startInstructed<Started>(standing: string, cwd: string, start: (instructions: string) => Promise<Started>): Promise<Started> {
    const before = await this.#configuredInstructions(cwd);
    const withStanding = (configured: string | null) => configured === null ? standing : `${configured}\n\n${standing}`;
    const started = await start(withStanding(before.instructions));
    if (!before.projectLeftOut) return started;
    const after = await this.#configuredInstructions(cwd);
    return after.instructions === before.instructions ? started : start(withStanding(after.instructions));
  }

  /** The `developer_instructions` Codex's configuration files set for `cwd`, and whether Codex left a project's file out. */
  async #configuredInstructions(cwd: string): Promise<{ instructions: string | null; projectLeftOut: boolean }> {
    const { config, layers } = await this.#readConfiguration({ cwd, includeLayers: true });
    const instructions = config.developer_instructions;
    return {
      instructions: typeof instructions === "string" && instructions.trim().length > 0 ? instructions : null,
      projectLeftOut: Array.isArray(layers) && layers.map(asJsonObject).some((layer) =>
        asJsonObject(layer?.name)?.type === "project" && typeof layer?.disabledReason === "string")
    };
  }

  async readModelProvider(id: string, cwd = this.cwd): Promise<CodexModelProvider> {
    const { config } = await this.#readConfiguration({ cwd });
    const provider = asJsonObject(asJsonObject(config.model_providers)?.[id]);
    const told = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);
    return {
      id,
      name: told(provider?.name),
      baseUrl: told(provider?.base_url),
      remoteCompaction: told(asJsonObject(provider?.capabilities)?.remote_compaction)
    };
  }

  async #readConfiguration(params: { cwd: string; includeLayers?: boolean }): Promise<{ config: JsonObject; origins: JsonObject | null; layers: unknown }> {
    const result = asJsonObject(await this.#request("config/read", params));
    const config = asJsonObject(result?.config);
    if (config === null) {
      throw new AppServerRequestError("config/read", {
        code: "invalid_response",
        message: "response omitted the configuration"
      });
    }
    return { config, origins: asJsonObject(result?.origins), layers: result?.layers };
  }

  onTermination(listener: (error: Error) => void): () => void {
    if (this.#closing) return () => {};
    if (this.#terminalError !== undefined) {
      try { listener(this.#terminalError); } catch { /* Observers cannot fail a transport. */ }
      return () => {};
    }
    this.#terminationListeners.add(listener);
    return () => { this.#terminationListeners.delete(listener); };
  }

  async listModels(): Promise<readonly CodexModelListing[]> {
    return (await this.#requestEveryPage("model/list", { includeHidden: true })).map((entry) => {
      const model = asJsonObject(entry);
      const name = model?.model;
      const efforts = model?.supportedReasoningEfforts;
      if (typeof name !== "string" || name.length === 0 || !Array.isArray(efforts)) {
        throw new AppServerRequestError("model/list", {
          code: "invalid_response",
          message: "a model entry omitted its name or its supported reasoning efforts"
        });
      }
      return {
        model: name,
        isDefault: model?.isDefault === true,
        supportedReasoningEfforts: efforts
          .map((effort) => asJsonObject(effort)?.reasoningEffort)
          .filter((effort): effort is string => typeof effort === "string" && effort.length > 0)
      };
    });
  }

  /** Every entry of a listing the app-server serves in cursor-linked pages. */
  async #requestEveryPage(method: string, params: JsonObject): Promise<unknown[]> {
    const listed: unknown[] = [];
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const result = asJsonObject(await this.#request(method, { ...params, ...(cursor !== null ? { cursor } : {}) }));
      const entries = result?.data;
      if (!Array.isArray(entries)) {
        throw new AppServerRequestError(method, {
          code: "invalid_response",
          message: "response omitted the listed entries"
        });
      }
      listed.push(...(entries as unknown[]));
      const next = result?.nextCursor;
      cursor = typeof next === "string" && next.length > 0 ? next : null;
      // A server that hands back a cursor it already answered would page
      // forever; the per-request timeout bounds each page, not the loop.
      if (cursor !== null && cursors.has(cursor)) {
        throw new AppServerRequestError(method, {
          code: "invalid_response",
          message: `pagination repeated the cursor ${JSON.stringify(cursor)}`
        });
      }
      if (cursor !== null) {
        cursors.add(cursor);
      }
    } while (cursor !== null);
    return listed;
  }

  async readThreadAgentSettings(threadId: string, cwd = this.cwd): Promise<CodexThreadAgentSettings> {
    const [features, { config, origins }] = await Promise.all([
      this.#requestEveryPage("experimentalFeature/list", { threadId }),
      this.#readConfiguration({ cwd })
    ]);
    const multiAgentV2 = features.map(asJsonObject).find((feature) => feature?.name === "multi_agent_v2")?.enabled;
    const agentsEnabled = asJsonObject(config.agents)?.enabled;
    const layer = asJsonObject(asJsonObject(origins?.["agents.enabled"])?.name)?.type;
    return {
      multiAgentV2: typeof multiAgentV2 === "boolean" ? multiAgentV2 : null,
      agentsEnabled:
        typeof agentsEnabled === "boolean" ? { value: agentsEnabled, layer: typeof layer === "string" ? layer : null } : null
    };
  }

  /**
   * The first call for a directory waits for Codex's own discovery to
   * settle. A later one lists the skills once more, so one added during the
   * run is in its answer, and waits only where that listing holds a new name.
   */
  async listSkills(cwd = this.cwd): Promise<readonly string[]> {
    const settling = this.#settledSkills.get(cwd);
    if (settling === undefined) {
      const first = this.#settleSkills(cwd);
      this.#settledSkills.set(cwd, first);
      first.catch(() => this.#settledSkills.delete(cwd));
      return first;
    }
    const names = await this.#settleSkills(cwd, await settling);
    this.#settledSkills.set(cwd, Promise.resolve(names));
    return names;
  }

  /**
   * Samples the skill listing until it settles. `known` is a set that has
   * already settled: its names stay in the answer whatever a sample omits,
   * and a sample adding none settles at once.
   */
  async #settleSkills(cwd: string, known?: readonly string[]): Promise<readonly string[]> {
    const startedAt = Date.now();
    let previousNames = known;
    let observedExpansion = known !== undefined;
    let unchangedSinceFirstSample = true;
    for (let attempt = 1; attempt <= MAX_SKILL_DISCOVERY_ATTEMPTS; attempt += 1) {
      const listed = await this.#listSkillsOnce(cwd);
      const names = known === undefined ? listed : [...new Set([...known, ...listed])].sort();
      if (observedExpansion && previousNames !== undefined && sameStrings(previousNames, names)) {
        return names;
      }
      if (previousNames !== undefined) {
        if (!sameStrings(previousNames, names)) {
          unchangedSinceFirstSample = false;
        }
        if (strictlyContainsAll(names, previousNames)) {
          observedExpansion = true;
        } else if (!sameStrings(previousNames, names)) {
          // A shrink or churn after growth would let the smaller set repeat
          // and qualify, leaving the vanished skill out of the deny overlay;
          // only a set still standing since its expansion may qualify.
          observedExpansion = false;
        }
      }
      if (unchangedSinceFirstSample && attempt === MAX_SKILL_DISCOVERY_ATTEMPTS) {
        // Discovery already complete at the first call never grows. The
        // measured cold race resolves within one sampling interval, so a set
        // standing unchanged across every sample is complete, not cold; a
        // cold set that repeats and then grows changes inside the window and
        // never reaches here.
        return names;
      }
      previousNames = names;
      if (Date.now() - startedAt >= this.#skillDiscoveryDeadlineMs) {
        // Checked between samples (an in-flight call keeps its own request
        // timeout): once the elapsed budget is spent, no further sample
        // starts. Failing loud keeps the strip contract:
        // a deadline can never dispatch a partial deny overlay.
        throw new AppServerRequestError("skills/list", {
          code: "discovery_deadline",
          message: `skill discovery exceeded its ${this.#skillDiscoveryDeadlineMs}ms aggregate bound before stabilising`
        });
      }
      if (attempt < MAX_SKILL_DISCOVERY_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, this.#skillDiscoveryStabilityIntervalMs));
      }
    }
    throw new AppServerRequestError("skills/list", {
      code: "unstable_discovery",
      message:
        `skill discovery observed neither a growing set followed by stability nor one set unchanged across all ${MAX_SKILL_DISCOVERY_ATTEMPTS} calls`
    });
  }

  async #listSkillsOnce(cwd: string): Promise<readonly string[]> {
    const result = asJsonObject(await this.#request("skills/list", { cwds: [cwd], forceReload: true }));
    const entries = result?.data;
    if (!Array.isArray(entries)) {
      throw new AppServerRequestError("skills/list", {
        code: "invalid_response",
        message: "response omitted the discovered skill entries"
      });
    }

    const names = new Set<string>();
    for (const entry of entries) {
      const entryObject = asJsonObject(entry);
      const errors = entryObject?.errors;
      const skills = entryObject?.skills;
      if (!Array.isArray(errors) || errors.length > 0 || !Array.isArray(skills)) {
        throw new AppServerRequestError("skills/list", {
          code: "incomplete_discovery",
          message: "could not establish the complete discovered skill set"
        });
      }
      for (const skill of skills) {
        const name = asJsonObject(skill)?.name;
        if (typeof name !== "string" || name.length === 0) {
          throw new AppServerRequestError("skills/list", {
            code: "invalid_response",
            message: "response included a skill without a name"
          });
        }
        names.add(name);
      }
    }
    return [...names].sort();
  }

  runTurn(threadId: string, prompt: string, options: TurnStartOptions & TurnProgressObserver): Promise<TurnResult> {
    return this.#runThreadTurn(threadId, options, "turn/start", (promptId) => ({
      threadId,
      input: [{ type: "text", text: prompt }],
      sandboxPolicy: { type: "dangerFullAccess" },
      ...(options.schema !== undefined ? { outputSchema: options.schema } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(promptId !== undefined ? { clientUserMessageId: promptId } : {})
    }));
  }

  /**
   * Codex answers this request with nothing and then runs the compaction as
   * a turn: `turn/started` names it, a `contextCompaction` item is the work,
   * and it ends, fails and is interrupted as any turn does (codex-cli
   * 0.177.1).
   */
  compactThread(threadId: string, options: TurnStartOptions & TurnProgressObserver): Promise<TurnResult> {
    return this.#runThreadTurn(threadId, options, "thread/compact/start", () => ({ threadId }));
  }

  /** Runs one turn on a thread, begun by the request `method` with the parameters `begin` gives. */
  async #runThreadTurn(
    threadId: string,
    options: TurnStartOptions & TurnProgressObserver,
    method: "turn/start" | "thread/compact/start",
    begin: (promptId: string | undefined) => JsonObject
  ): Promise<TurnResult> {
    // A held Codex session reuses its thread, but each runtime turn writes a
    // separate agent record. #completeTurn prunes the previous turn's buffer,
    // so register a fresh capture before a follow-up turn begins rather than
    // dropping its frames against an absent thread entry — carrying the
    // thread's start-reported identity, which every turn on it is served under.
    if (!this.#transcripts.has(threadId)) {
      this.#transcripts.set(threadId, {
        ...(this.#threadIdentity.get(threadId) ?? { resolvedModel: null, resolvedEffort: null }),
        events: []
      });
    }
    const state = this.#createTurnState(threadId, options.timeoutMs, options.onFirstOutput);
    state.onPromptRecorded = options.onPromptRecorded;
    state.promptId = options.onPromptRecorded === undefined ? undefined : randomUUID();
    state.onTranscriptEvent = options.onTranscriptEvent;
    state.progress = options;
    this.#reportTurnIdentity(threadId, state);
    this.#turns.set(threadId, state);
    this.#updateLiveness();
    for (const event of this.#transcripts.get(threadId)!.events) {
      this.#observeTranscriptEvent(state, event);
    }
    // The turn can terminalise while turn/start is still awaiting its
    // response (timeout, close, process death, an early error frame). This
    // pre-attached handler keeps that rejection from going unhandled while
    // nothing awaits the promise yet; later awaits still observe it.
    state.promise.catch(() => undefined);

    try {
      const pending = this.#pendingCompactions.get(threadId);
      if (pending !== undefined) {
        // This turn's own deadlines and shutdown still bound the wait.
        state.start = "waiting";
        try {
          await Promise.race([state.promise, new Promise<void>((resolve) => { pending.resume = resolve; })]);
        } finally {
          delete pending.resume;
        }
        if (this.#turns.get(threadId) !== state) return await state.promise;
        state.start = "unanswered";
      }
      if (method === "thread/compact/start") {
        state.compaction = { turnId: undefined, tokensBeforeCompaction: null, onCompacted: options.onCompacted };
      }
      const params = begin(state.promptId);
      this.#appendTranscript(threadId, {
        direction: "client",
        method,
        params,
        recordedAt: new Date().toISOString()
      });
      await this.#request(method, params, this.#requestTimeoutMs, (answer) =>
        this.#turnStartAnswered(threadId, state, answer));
      return await state.promise;
    } catch (error) {
      // A turn/start request failure is a terminal path like any other.
      if (this.#turns.get(threadId) === state) {
        this.#rejectTurn(threadId, state, error instanceof Error ? error : new Error(String(error)));
        throw error;
      }
      // The turn already terminalised through #rejectTurn (or completed)
      // while the request was in flight: the state settlement is the one
      // carrying the turn's real cause and partial text, so surface it in
      // preference to the bare request error.
      return await state.promise;
    } finally {
      this.#updateLiveness();
    }
  }

  /** Number of thread transcripts currently held in memory. Observability for tests. */
  openTranscripts(): number {
    return this.#transcripts.size;
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#terminationListeners.clear();
    if (!this.#hasExited) {
      this.#failAll(new AppServerExitedError("codex app-server closed"));
    }
    this.#threadIdentity.clear();
    this.#threadUsage.clear();
    this.#transcripts.clear();

    // A failed pipe can terminalise the transport while its child is still
    // alive. Closing the transport must still reap that child.
    if (this.#exitStatus !== null || this.#process.pid === undefined) {
      return;
    }
    this.#process.stdin.end();
    this.#process.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        this.#process.kill("SIGKILL");
        resolve();
      }, 5_000);
      this.#process.once("exit", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }

  async #handshake(clientName: string, clientVersion: string): Promise<void> {
    try {
      await this.#request(
        "initialize",
        {
          clientInfo: {
            name: clientName,
            version: clientVersion
          }
        },
        this.#startupHandshakeTimeoutMs
      );
    } catch (error) {
      if (error instanceof TurnTimeoutError) {
        throw new AppServerStartupTimeoutError(this.#startupHandshakeTimeoutMs);
      }
      throw error;
    }
    this.#sendNotification("initialized", {});
  }

  /**
   * `onAnswer` is handed the app-server's answer as it is read, before any
   * frame behind it, and also where the answer comes after the deadline
   * has already rejected the request.
   */
  #request(
    method: string,
    params: JsonObject,
    timeoutMs = this.#requestTimeoutMs,
    onAnswer?: (answer: RpcMessage) => void
  ): Promise<unknown> {
    const id = this.#nextId + 1;
    this.#nextId = id;

    const payload = JSON.stringify({ id, method, params });

    return new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pending.delete(id);
        if (onAnswer !== undefined) this.#lateAnswers.set(id, onAnswer);
        reject(
          new TurnTimeoutError(`${method} request ${id} timed out after ${timeoutMs}ms`, {
            kind: "request",
            timeoutMs,
            method
          })
        );
      }, timeoutMs);

      this.#pending.set(id, { method, resolve, reject, timeout, onAnswer });
      this.#updateLiveness();
      this.#writeLine(payload).catch((error: unknown) => {
        this.#pending.delete(id);
        clearTimeout(timeout);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    }).finally(() => this.#updateLiveness());
  }

  #sendNotification(method: string, params: JsonObject): void {
    void this.#writeLine(JSON.stringify({ method, params })).catch(() => {
      // #writeLine has already failed every pending request and turn. This
      // notification has no response to await or caller to reject.
    });
  }

  /** Sends a request through stdin without retaining or awaiting its response. */
  async #sendUnacknowledgedRequest(method: string, params: JsonObject): Promise<void> {
    const id = this.#nextId + 1;
    this.#nextId = id;
    await this.#writeLine(JSON.stringify({ id, method, params }));
  }

  async #writeLine(line: string): Promise<void> {
    if (this.#hasExited) {
      const failure = new AppServerExitedError(this.#terminalError?.message ?? "codex app-server is not running");
      if (this.#exitStatus !== null) {
        attachWorkerExitStatus(failure, this.#exitStatus);
      }
      throw failure;
    }
    const framedLine = line.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    await new Promise<void>((resolve, reject) => {
      this.#process.stdin.write(`${framedLine}\n`, (error) => {
        if (error !== null && error !== undefined) {
          // Keep this write pending until exit (or the bounded grace) has
          // chosen the terminal cause. The stream's error event is separate.
          this.#scheduleStdinFailure();
          if (this.#terminalError !== undefined) {
            reject(this.#terminalError);
          } else {
            this.#writeFailureWaiters.add(reject);
          }
          return;
        }
        resolve();
      });
    });
  }

  #wireReader(): void {
    readBoundedLines(this.#process.stdout, {
      maxLineBytes: MAX_APP_SERVER_STDOUT_LINE_BYTES,
      oversizedPrefixBytes: DECODE_FAILURE_BUFFER_PREFIX_BYTES,
      onLine: (line) => this.#handleLine(line),
      onOversizedLine: (byteLength, prefix) => this.#reportDecodeFailure(byteLength, prefix)
    });
    // Attached after the reader's own listener, so a final unterminated
    // line is handled before the end of the stream is.
    this.#process.stdout.once("end", () => {
      if (this.#hasExited) {
        return;
      }
      // stdout EOF usually means the process died, and the death's `exit`
      // event carries the evidence (#exitStatus) the terminal errors must
      // ride. EOF can be observed before the exit status is reaped, so give
      // the exit event a short grace to win that race; a server that closed
      // its pipe while still alive fails through the timer as before.
      const grace = afterExitGrace(() => {
        this.#failAll(new AppServerExitedError("codex app-server stdout closed"));
      });
      this.#process.once("exit", () => {
        clearTimeout(grace);
      });
    });
  }

  #wireStderr(): void {
    const reader = createInterface({ input: this.#process.stderr });
    reader.on("line", (line) => {
      this.#stderrTail.push(line);
      if (this.#stderrTail.length > 50) {
        this.#stderrTail.shift();
      }
    });
  }

  #handleLine(line: string): void {
    if (line.trim().length === 0) {
      return;
    }

    const parsed = parseRpcMessage(line);
    if (parsed === null) {
      // Failures carry their evidence: an inbound frame the harness cannot
      // decode must be visible as a decode failure, not resurface later as
      // an unattributable turn timeout. The line is retained bounded — the
      // point is attribution, not archiving an arbitrarily large payload.
      this.#reportDecodeFailure(Buffer.byteLength(line, "utf8"), line.slice(0, DECODE_FAILURE_LINE_PREFIX_CHARACTERS));
      return;
    }

    const id = typeof parsed.id === "number" ? parsed.id : null;
    const method = typeof parsed.method === "string" ? parsed.method : null;

    if (id !== null && method !== null) {
      this.#onEvent?.({
        method: "server/request/denied",
        params: { requestId: id, requestMethod: method },
        receivedAt: Date.now()
      });
      // A turn-scoped server request is the server speaking as surely as a
      // notification: it must disarm the silence clock
      // even though it is answered here and never reaches
      // #handleNotification, where disarming otherwise lives.
      const requestParams = asJsonObject(parsed.params);
      if (requestParams !== null) {
        const turn = this.#turnCorrelatedBy(requestParams);
        if (turn !== undefined) {
          this.#disarmRetryPromiseSilenceDeadline(turn);
          turn.whitespace.observeActivity();
          this.#disarmFirstOutputDeadline(turn);
          this.#noteTurnFirstOutput(turn);
          try { turn.progress.onOutput?.(); } catch { /* Observability cannot fail a turn. */ }
        }
      }
      this.#sendApprovalDenial(id);
      return;
    }

    if (id !== null && ("result" in parsed || "error" in parsed)) {
      this.#handleResponse(id, parsed);
      return;
    }

    if (method !== null) {
      this.#handleNotification(method, asJsonObject(parsed.params) ?? {});
    }
  }

  #reportDecodeFailure(byteLength: number, linePrefix: string): void {
    this.#onEvent?.({
      method: "transport/decodeFailed",
      params: { byteLength, linePrefix },
      receivedAt: Date.now()
    });
  }

  #handleResponse(id: number, message: RpcMessage): void {
    const pending = this.#pending.get(id);
    if (pending === undefined) {
      const late = this.#lateAnswers.get(id);
      this.#lateAnswers.delete(id);
      late?.(message);
      return;
    }

    this.#pending.delete(id);
    clearTimeout(pending.timeout);
    pending.onAnswer?.(message);

    if (message.error !== undefined) {
      pending.reject(appServerErrorFromPayload(pending.method, asRpcError(message.error)));
      return;
    }

    pending.resolve(message.result);
  }

  #handleNotification(method: string, params: JsonObject): void {
    const usage = method === "thread/tokenUsage/updated" ? tokenUsageEventFromParams(params) : null;
    const spendless = usage !== null && !this.#noteThreadUsage(usage);
    // Told apart by name, so nothing that sums the usage events counts it.
    this.#onEvent?.({ method: spendless ? "thread/contextUsage/updated" : method, params, receivedAt: Date.now() });

    const threadId = params.threadId;
    if (typeof threadId !== "string") {
      return;
    }

    const pending = this.#pendingCompactions.get(threadId);
    if (pending !== undefined) {
      const ended = method === "turn/completed" || isSystemErrorStatus(method, params) ||
        (method === "error" && params.willRetry !== true);
      const id = turnIdFromParams(params);
      if (id !== undefined) {
        if (pending.turnId === undefined && !this.#settledTurnIds.has(id)) {
          pending.turnId = id;
          this.#rememberSettledTurn(id);
          if (!ended) this.#interruptTurn(threadId, id);
        }
        if (pending.turnId !== id) return;
      }
      if (ended) this.#releaseCompaction(threadId, pending);
      else if (itemTypeFromItem(asJsonObject(params.item)) === "contextCompaction") {
        if (method === "item/started") pending.tokensBeforeCompaction = this.#threadUsage.get(threadId)?.context?.tokens ?? null;
        if (method === "item/completed") this.#reportCompaction(threadId, pending.tokensBeforeCompaction, pending.onCompacted);
      }
      return;
    }

    this.#appendTranscript(threadId, {
      direction: "server",
      method,
      params,
      recordedAt: new Date().toISOString()
    });

    const turn = this.#turns.get(threadId);
    if (turn === undefined) {
      // No turn is live here, so an id this frame names is a given-up one's.
      const turnId = turnIdFromParams(params);
      if (turnId !== undefined && this.#unnamedTurns.has(threadId)) this.#stopGivenUpTurn(threadId, turnId);
      return;
    }
    this.#applyToTurn(threadId, turn, { method, params, receivedAt: Date.now(), spendless });
  }

  /**
   * Keeps what a usage report says of its thread, and returns whether it tells
   * of spend. Around a compaction Codex repeats the last request's usage, and
   * then gives its own estimate of what the compacted context holds, in reports
   * that leave the thread's cumulative total where it was (codex-cli 0.177.1).
   * Those say how full the context is and nothing of what was spent.
   */
  #noteThreadUsage({ threadId, last, total, raw }: TokenUsageEvent): boolean {
    const before = this.#threadUsage.get(threadId);
    const window = asJsonObject(raw.tokenUsage)?.modelContextWindow;
    this.#threadUsage.set(threadId, {
      total: total.unreadable === undefined ? total.totalTokens : before?.total ?? 0,
      context: last.unreadable === undefined
        ? { tokens: last.totalTokens, window: isTokenCount(window) ? window : null }
        : before?.context ?? null
    });
    return total.unreadable !== undefined || total.totalTokens !== (before?.total ?? 0);
  }

  #applyToTurn(threadId: string, turn: TurnState, frame: TurnFrame): void {
    // Codex runs no turn for a request it refused, so what it says of one is
    // an earlier turn's, however soon after the refusal it is read.
    if (turn.start === "waiting" || turn.start === "refused") return;
    const { method, params, receivedAt: now } = frame;
    const turnId = turnIdFromParams(params);
    if (turn.turnId === undefined && turnId !== undefined && recordsPromptOf(turn, params)) {
      this.#nameTurn(threadId, turn, turnId);
      if (this.#turns.get(threadId) !== turn) return;
    }
    if (this.#ownerUndecided(threadId, turn)) {
      // A frame naming no turn is about the thread, and Codex answers
      // `turn/start` before it says anything of the turn it starts, so
      // until then the thread's news is the earlier turn's.
      if (turnId !== undefined && !this.#settledTurnIds.has(turnId)) turn.undecided.push(frame);
      return;
    }
    if (this.#namesAnotherTurn(threadId, turn, turnId)) {
      return;
    }

    // A frame known to be another turn's has gone. One whose id merely
    // differs from the live turn's still counts for streamed deltas, usage
    // and item accounting, which would otherwise be lost silently on any
    // identity mismatch; the silence clock, the turn's settlement, its
    // served-model stamp and the text its attempt answers with or keeps ask
    // for an exact match through `speaksForTurn`.
    const speaksForTurn = this.#correlatesWithTurn(turn, params);
    if (speaksForTurn) {
      this.#disarmRetryPromiseSilenceDeadline(turn);
      // `turn/started` only acknowledges acceptance. Every later correlated
      // server notification is output from the live turn — streamed text,
      // tool work, usage, routing, status, or a terminal item — and proves
      // it is no longer silently stuck before producing anything.
      if (isOutputBearingTurnFrame(method)) {
        this.#disarmFirstOutputDeadline(turn);
        this.#noteTurnFirstOutput(turn);
        try { turn.progress.onOutput?.(); } catch { /* Observability cannot fail a turn. */ }
      }
    }

    if (speaksForTurn && isToolOrReasoningActivity(method, params)) {
      turn.whitespace.observeActivity();
    }
    if (isTurnProgressNotification(method)) {
      turn.consecutiveRetryPromises = 0;
    }

    if (method === "turn/started") {
      return;
    }

    if (method === "model/rerouted") {
      // Served identity is the turn's, not the thread's: a reroute announced
      // for an abandoned turn on a recycled thread must not stamp the live
      // turn's record with a model it never ran on.
      if (!speaksForTurn) {
        return;
      }
      const toModel = params.toModel;
      const transcript = this.#transcripts.get(threadId);
      if (transcript !== undefined && typeof toModel === "string" && toModel.length > 0) {
        transcript.resolvedModel = toModel;
        this.#reportTurnIdentity(threadId, turn);
      }
      return;
    }

    if (method === "item/started") {
      const item = asJsonObject(params.item);
      const itemType = itemTypeFromItem(item);
      turn.items.set(itemType, (turn.items.get(itemType) ?? 0) + 1);
      if (itemType === "contextCompaction") {
        turn.tokensBeforeCompaction = this.#threadUsage.get(threadId)?.context?.tokens ?? null;
      }
      return;
    }

    if (method === "item/agentMessage/delta") {
      if (turn.firstDeltaAt === null) {
        turn.firstDeltaAt = now;
      }
      if (typeof params.delta === "string") {
        turn.deltaTexts.add(params.itemId, params.delta);
        if (speaksForTurn) {
          turn.written.add(params.itemId, params.delta);
          turn.whitespace.observeText(params.delta);
        }
      }
      return;
    }

    if (method === "item/completed") {
      const item = asJsonObject(params.item);
      const itemType = itemTypeFromItem(item);
      if (itemType === "agentMessage" && typeof item?.text === "string") {
        turn.itemText = item.text;
        if (speaksForTurn) {
          turn.written.complete(item.id, item.text);
          turn.whitespace.observeText(item.text);
        }
      }
      if (itemType === "contextCompaction") {
        this.#reportCompaction(threadId, turn.tokensBeforeCompaction, turn.progress.onCompacted);
      }
      // Codex emits the prompt as a userMessage item once it has written it
      // to the thread's history, whatever then becomes of the turn.
      if (recordsPromptOf(turn, params)) {
        try { turn.onPromptRecorded?.(); } catch { /* An observer cannot fail a turn. */ }
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      const event = tokenUsageEventFromParams(params);
      const context = this.#threadUsage.get(threadId)?.context ?? null;
      if (context !== null) {
        try { turn.progress.onContext?.(context); } catch { /* Observability cannot fail a turn. */ }
      }
      if (event !== null && frame.spendless !== true) {
        turn.tokenUsageEvents.push(event);
        try { turn.progress.onUsage?.(event); } catch { /* Observability cannot fail a turn. */ }
      }
      return;
    }

    if (isSystemErrorStatus(method, params)) {
      if (speaksForTurn) this.#armSystemErrorDiagnosticGrace(threadId, turn, method, params);
      return;
    }

    if (method === "turn/completed") {
      // Settlement is gated on identity: a completion straggling in from a
      // turn already settled on this thread (interrupted after its deadline,
      // say) settles nothing — the live turn keeps waiting for its own.
      if (!speaksForTurn) {
        return;
      }
      turn.completedAt = now;
      // A systemError has already made this turn terminal. Codex normally
      // follows it with an error notification carrying the useful diagnostic,
      // but a completion frame cannot turn that failed turn into success. It
      // can carry the diagnostic itself.
      const failure = failureFromCompletion(params, turn.systemErrorDiagnosticFallback);
      if (failure === null) {
        this.#completeTurn(threadId, turn);
      } else {
        this.#rejectTurn(threadId, turn, failure, { over: true });
      }
      return;
    }

    if (method === "error") {
      // Same identity gate as completion: an error frame from a settled
      // turn neither terminalises the live turn nor counts toward its
      // retry-promise bound.
      if (!speaksForTurn) {
        return;
      }
      // systemError is terminal, but Codex 0.151.0 puts its useful diagnostic
      // in this following notification. It is not a retry promise in this
      // state: the terminal status has already settled the turn's direction.
      if (turn.systemErrorDiagnosticGraceDeadline !== undefined) {
        void this.#rejectTurn(threadId, turn, appServerErrorFromNotification(params));
        return;
      }
      if (params.willRetry === true) {
        turn.consecutiveRetryPromises += 1;
        if (turn.consecutiveRetryPromises > MAX_CONSECUTIVE_APP_SERVER_RETRY_PROMISES) {
          const diagnostic = errorPayloadFromNotification(params);
          void this.#rejectTurn(
            threadId,
            turn,
            attachAppServerDiagnostic(
              new AppServerRetryPromiseBrokenError("turn notification", diagnostic),
              appServerDiagnosticFromPayload(diagnostic)
            )
          );
          return;
        }
        // The promise is now the most recent frame on the turn — the only
        // state in which the silence clock runs. The disarm above cleared any
        // earlier deadline, so this cannot stack timers.
        this.#armRetryPromiseSilenceDeadline(threadId, turn, params);
        return;
      }
      void this.#rejectTurn(threadId, turn, appServerErrorFromNotification(params), { over: turn.compaction !== undefined });
    }
  }

  /**
   * Whether an inbound frame speaks for the live turn on its thread. Thread
   * identity has already matched; a frame naming a different turn (a
   * straggler from an abandoned turn on a recycled thread) must neither
   * disarm the live turn's deadline, settle it, nor stamp its served model.
   * Frames carrying no turn identity are thread-scoped and count: ephemeral
   * threads run one turn, so the thread speaking is the turn's server
   * speaking.
   *
   * A turn learns its id from the first correlated frame when the
   * `turn/start` response has not yet named it — except that an id this
   * transport has already settled is never learned, and nor is any id while
   * an unnamed earlier turn could own it (`#ownerUndecided`): a straggler
   * arriving in that window would otherwise teach the live turn the
   * abandoned turn's identity, and every later straggler would correlate.
   */
  #correlatesWithTurn(turn: TurnState, params: JsonObject): boolean {
    if (this.#ownerUndecided(turn.threadId, turn)) {
      return false;
    }
    const turnId = turnIdFromParams(params);
    if (turnId === undefined) {
      return true;
    }
    if (turn.turnId === undefined) {
      if (this.#settledTurnIds.has(turnId)) {
        return false;
      }
      turn.turnId = turnId;
      return true;
    }
    return turn.turnId === turnId;
  }

  /** Remember a settled turn's id so its stragglers can never be learned as a later turn's identity. */
  #rememberSettledTurn(turnId: string | undefined): void {
    if (turnId === undefined) {
      return;
    }
    this.#settledTurnIds.add(turnId);
    if (this.#settledTurnIds.size > MAX_REMEMBERED_SETTLED_TURN_IDS) {
      const oldest = this.#settledTurnIds.values().next().value;
      if (oldest !== undefined) {
        this.#settledTurnIds.delete(oldest);
      }
    }
  }

  /**
   * Whether a frame on this thread could be the live turn's or an earlier
   * turn's that was given up unnamed. Only the live turn's own name settles
   * it: its `turn/start` answer, or the item recording its prompt.
   */
  #ownerUndecided(threadId: string, turn: TurnState): boolean {
    return turn.turnId === undefined && turn.start === "unanswered" && this.#unnamedTurns.has(threadId);
  }

  /** Whether an id names a turn other than the live one: one already settled, or, on a thread with an unnamed earlier turn, any other. */
  #namesAnotherTurn(threadId: string, turn: TurnState, turnId: string | undefined): boolean {
    if (turnId === undefined || turnId === turn.turnId) return false;
    if (this.#settledTurnIds.has(turnId)) return true;
    if (turn.turnId === undefined || !this.#unnamedTurns.has(threadId)) return false;
    this.#stopGivenUpTurn(threadId, turnId);
    return true;
  }

  /** Give the live turn its id, where one is known, and judge the frames that were waiting for it. */
  #nameTurn(threadId: string, turn: TurnState, turnId: string | undefined): void {
    if (turnId !== undefined) turn.turnId = turnId;
    for (const frame of turn.undecided.splice(0)) {
      if (this.#turns.get(threadId) !== turn) return;
      this.#applyToTurn(threadId, turn, frame);
    }
  }

  /**
   * The answer to a turn's `turn/start`, in time or late. It names the live
   * turn. For one already given up it is the first word that the turn runs,
   * so the turn is stopped by name.
   */
  #turnStartAnswered(threadId: string, turn: TurnState, answer: RpcMessage): void {
    turn.start = answer.error === undefined ? "accepted" : "refused";
    const id = asJsonObject(asJsonObject(answer.result)?.turn)?.id;
    const turnId = typeof id === "string" ? id : undefined;
    if (this.#turns.get(threadId) === turn) {
      if (turn.start === "accepted") this.#nameTurn(threadId, turn, turnId);
      return;
    }
    if (turn.compaction !== undefined && this.#pendingCompactions.get(threadId) === turn.compaction) {
      if (turn.start === "refused") this.#releaseCompaction(threadId, turn.compaction);
      else if (turnId !== undefined && turn.compaction.turnId === undefined) {
        turn.compaction.turnId = turnId;
        this.#stopGivenUpTurn(threadId, turnId);
      }
      return;
    }
    const unnamed = this.#unnamedTurns.get(threadId);
    if (unnamed?.delete(turn) !== true) return;
    if (unnamed.size === 0) this.#unnamedTurns.delete(threadId);
    if (turnId !== undefined) this.#stopGivenUpTurn(threadId, turnId);
    // With no unnamed turn left, the frames held for the live turn can be judged.
    const live = this.#turns.get(threadId);
    if (live !== undefined && !this.#ownerUndecided(threadId, live)) this.#nameTurn(threadId, live, undefined);
  }

  #reportCompaction(threadId: string, tokensBefore: number | null, report: TurnProgressObserver["onCompacted"]): void {
    const tokensAfter = this.#threadUsage.get(threadId)?.context?.tokens ?? null;
    try { report?.({ nativeSession: threadId, tokensBefore, tokensAfter }); } catch { /* Observability cannot fail a turn. */ }
  }

  /** A refusal, terminal failure or completion frees the thread. */
  #releaseCompaction(threadId: string, pending: PendingCompaction): void {
    this.#pendingCompactions.delete(threadId);
    pending.resume?.();
  }

  /** Stop a given-up turn whose id is now known, and never take the id for a later turn's. */
  #stopGivenUpTurn(threadId: string, turnId: string): void {
    // Codex adds a prompt sent during a turn to that turn. Where the given-up
    // turn took in the live turn's prompt, the two are one turn, and the live
    // one is waiting for it.
    if (this.#settledTurnIds.has(turnId) || this.#turns.get(threadId)?.turnId === turnId) return;
    this.#rememberSettledTurn(turnId);
    this.#interruptTurn(threadId, turnId);
  }

  /**
   * Ask Codex to stop a turn, best-effort: neither write completion nor the
   * app-server's answer may delay the turn's failure and its replacement.
   * `#writeLine` enters stdin.write synchronously, so the request goes ahead
   * of any later `turn/start`. An empty id stops whichever turn the thread
   * is running (observed on codex-cli 0.177.1, which refuses a wrong id).
   */
  #interruptTurn(threadId: string, turnId: string): void {
    void this.#sendUnacknowledgedRequest("turn/interrupt", { threadId, turnId }).catch(() => {
      // The original turn failure remains the terminal cause.
    });
  }

  /** Resolves an inbound frame's params to the live turn they speak for, if any. */
  #turnCorrelatedBy(params: JsonObject): TurnState | undefined {
    const threadId = params.threadId;
    if (typeof threadId !== "string") {
      return undefined;
    }
    const turn = this.#turns.get(threadId);
    if (turn === undefined || turn.start === "waiting" || !this.#correlatesWithTurn(turn, params)) {
      return undefined;
    }
    return turn;
  }

  #disarmRetryPromiseSilenceDeadline(turn: TurnState): void {
    if (turn.retryPromiseSilenceDeadline !== undefined) {
      clearTimeout(turn.retryPromiseSilenceDeadline);
      turn.retryPromiseSilenceDeadline = undefined;
    }
  }

  #disarmSystemErrorDiagnosticGrace(turn: TurnState): void {
    if (turn.systemErrorDiagnosticGraceDeadline !== undefined) {
      clearTimeout(turn.systemErrorDiagnosticGraceDeadline);
      turn.systemErrorDiagnosticGraceDeadline = undefined;
    }
  }

  #armSystemErrorDiagnosticGrace(threadId: string, turn: TurnState, method: string, statusParams: JsonObject): void {
    if (turn.systemErrorDiagnosticGraceDeadline !== undefined) {
      return;
    }
    // The status envelope has no diagnostic fields in the installed protocol.
    // Keep its fallback ready for either grace expiry or a misleading
    // completion notification during the grace.
    const diagnostic = {
      code: undefined,
      message: SYSTEM_ERROR_WITHOUT_DIAGNOSTIC,
      data: statusParams
    };
    turn.systemErrorDiagnosticFallback = attachAppServerDiagnostic(
      new AppServerSystemError(method, diagnostic),
      appServerDiagnosticFromPayload(diagnostic)
    );
    turn.systemErrorDiagnosticGraceDeadline = setTimeout(() => {
      void this.#rejectTurn(threadId, turn, turn.systemErrorDiagnosticFallback!);
    }, SYSTEM_ERROR_DIAGNOSTIC_GRACE_MS);
  }

  #armRetryPromiseSilenceDeadline(threadId: string, turn: TurnState, promiseParams: JsonObject): void {
    // Capture the promise diagnostic now: expiry must report the retry the
    // server announced and then abandoned, not a generic timeout.
    const diagnostic = errorPayloadFromNotification(promiseParams);
    turn.retryPromiseSilenceDeadline = setTimeout(() => {
      void this.#rejectTurn(
        threadId,
        turn,
        attachAppServerDiagnostic(
          new AppServerRetryPromiseBrokenError(
            `turn notification (silent for ${this.#retryPromiseSilenceTimeoutMs}ms after a promised retry)`,
            diagnostic
          ),
          appServerDiagnosticFromPayload(diagnostic)
        )
      );
    }, this.#retryPromiseSilenceTimeoutMs);
  }

  #disarmFirstOutputDeadline(turn: TurnState): void {
    if (turn.firstOutputDeadline !== undefined) {
      clearTimeout(turn.firstOutputDeadline);
      turn.firstOutputDeadline = undefined;
    }
  }

  #reportTurnIdentity(threadId: string, turn: TurnState): void {
    const identity = this.#transcripts.get(threadId);
    if (identity === undefined) return;
    try {
      turn.progress.onIdentity?.({ resolvedModel: identity.resolvedModel, resolvedEffort: identity.resolvedEffort });
    } catch { /* Observability cannot fail a turn. */ }
  }

  /**
   * Fire the supervisor-facing first-output callback, once per turn. Called
   * only from the frame-driven sites (an output-bearing notification, a
   * turn-scoped server request) — never from the completion/rejection
   * teardown, which also disarms the deadline but proves nothing about
   * output. The callback is observability: a throw inside it must never
   * affect the turn.
   */
  #noteTurnFirstOutput(turn: TurnState): void {
    if (turn.firstOutputSeen) {
      return;
    }
    turn.firstOutputSeen = true;
    try {
      turn.onFirstOutput?.();
    } catch {
      // Liveness reporting must never take the turn down with it.
    }
  }

  #armFirstOutputDeadline(threadId: string, turn: TurnState): void {
    turn.firstOutputDeadline = setTimeout(() => {
      void this.#rejectTurn(threadId, turn, new AppServerFirstOutputTimeoutError(this.#firstOutputTimeoutMs));
    }, this.#firstOutputTimeoutMs);
  }

  /**
   * The single terminal path for a failing turn. Every way a turn can end
   * short of completion — error notification, retry-promise bound,
   * systemError, per-turn timeout, transport close, process death — comes
   * through here, so the terminalisation invariant is enforced once: the
   * worker's accumulated text rides the rejection instead of being deleted
   * with the turn state. Codex is asked to stop the turn unless it has
   * itself said the turn is `over`.
   */
  #rejectTurn(threadId: string, turn: TurnState, error: Error, { over = false } = {}): void {
    this.#turns.delete(threadId);
    // thread/start confirms configuration before the provider accepts the
    // model. An explicit rejection invalidates that tentative served identity,
    // including the live record already notified of it.
    if (error instanceof AppServerRequestError && error.code === "modelNotFound") {
      const identity = this.#transcripts.get(threadId);
      if (identity !== undefined) {
        identity.resolvedModel = null;
        identity.resolvedEffort = null;
        this.#threadIdentity.set(threadId, { resolvedModel: null, resolvedEffort: null });
        this.#reportTurnIdentity(threadId, turn);
      }
    }
    if (turn.firstDeltaAt !== null) {
      attachFirstDeltaMs(error, turn.firstDeltaAt - turn.startedAt);
    }
    const transcript = this.#transcripts.get(threadId);
    // The outbound prompt is captured before the server replies. Keep that
    // partial account even when the worker dies before its first notification,
    // so settlement links the same evidence the live archive already holds.
    if (transcript !== undefined && transcript.events.length > 0) {
      attachPartialTranscript(error, {
        filename: CODEX_TRANSCRIPT.filename,
        format: "jsonl",
        source: CODEX_TRANSCRIPT.source,
        threadId,
        content: this.#transcriptText(threadId),
        partial: true
      });
    }
    this.#transcripts.delete(threadId);
    this.#rememberSettledTurn(turn.turnId);
    clearTimeout(turn.timeout);
    turn.whitespace.clear();
    this.#disarmRetryPromiseSilenceDeadline(turn);
    this.#disarmSystemErrorDiagnosticGrace(turn);
    this.#disarmFirstOutputDeadline(turn);
    turn.undecided = [];
    // A systemError ends the turn immediately, even if the caller's deadline
    // expires while we wait for Codex to supply the diagnostic.
    if (over || (turn.compaction !== undefined && turn.systemErrorDiagnosticFallback !== undefined)) {
      // Nothing is left running to stop.
    } else if (turn.start !== "refused" && turn.compaction !== undefined) {
      turn.compaction.turnId = turn.turnId;
      turn.compaction.tokensBeforeCompaction = turn.tokensBeforeCompaction;
      this.#pendingCompactions.set(threadId, turn.compaction);
      this.#interruptTurn(threadId, turn.turnId ?? "");
    } else if (turn.turnId !== undefined) {
      this.#interruptTurn(threadId, turn.turnId);
    } else if (turn.start !== "refused" && turn.start !== "waiting") {
      // Codex may be running this turn under an id it has not told us.
      if (turn.start === "unanswered") {
        this.#unnamedTurns.set(threadId, (this.#unnamedTurns.get(threadId) ?? new Set<TurnState>()).add(turn));
      }
      this.#interruptTurn(threadId, "");
    }
    turn.reject(attachPartialWorkerText(error, turn.written.all));
  }

  #completeTurn(threadId: string, turn: TurnState): void {
    this.#turns.delete(threadId);
    this.#rememberSettledTurn(turn.turnId);
    clearTimeout(turn.timeout);
    turn.whitespace.clear();
    this.#disarmRetryPromiseSilenceDeadline(turn);
    this.#disarmSystemErrorDiagnosticGrace(turn);
    this.#disarmFirstOutputDeadline(turn);
    const text = turn.written.latest;
    const transcript = this.#transcripts.get(threadId);
    const result: TurnResult = {
      text,
      ...(transcript?.resolvedModel !== null && transcript?.resolvedModel !== undefined
        ? { resolvedModel: transcript.resolvedModel }
        : {}),
      ...(transcript?.resolvedEffort !== null && transcript?.resolvedEffort !== undefined
        ? { resolvedEffort: transcript.resolvedEffort }
        : {}),
      deltaText: turn.deltaTexts.all,
      durationMs: turn.completedAt === null ? null : turn.completedAt - turn.startedAt,
      firstDeltaMs: turn.firstDeltaAt === null ? null : turn.firstDeltaAt - turn.startedAt,
      items: Object.fromEntries(turn.items),
      tokenUsageEvents: turn.tokenUsageEvents,
      transcriptCapture: transcript === undefined ? "lost" : "retained",
      transcripts: [
        {
          filename: CODEX_TRANSCRIPT.filename,
          format: "jsonl",
          source: CODEX_TRANSCRIPT.source,
          threadId,
          content: this.#transcriptText(threadId)
        }
      ]
    };
    if (turn.itemText !== undefined) {
      result.itemText = turn.itemText;
    }
    // The transcript is snapshotted into the result above; keeping the map entry
    // would retain every attempt's full event log for the life of the run.
    this.#transcripts.delete(threadId);
    turn.resolve(result);
  }

  #appendTranscript(threadId: string, event: JsonObject): void {
    const transcript = this.#transcripts.get(threadId);
    if (transcript === undefined) {
      return;
    }
    transcript.events.push(event);
    const turn = this.#turns.get(threadId);
    // The current capture retains every frame on its thread, including
    // abandoned-turn stragglers. Its observer receives the same evidence;
    // turn correlation governs settlement and identity elsewhere.
    if (turn !== undefined) {
      this.#observeTranscriptEvent(turn, event);
    }
  }

  #observeTranscriptEvent(turn: TurnState, event: JsonObject): void {
    try {
      turn.onTranscriptEvent?.(event);
    } catch {
      // Observability must never change the turn's outcome.
    }
  }

  #transcriptText(threadId: string): string {
    const transcript = this.#transcripts.get(threadId);
    if (transcript === undefined) {
      return "";
    }
    return transcriptContent(transcript.events);
  }

  #createTurnState(
    threadId: string,
    timeoutMs: number | undefined,
    onFirstOutput: (() => void) | undefined
  ): TurnState {
    let resolveTurn: (result: TurnResult) => void = () => undefined;
    let rejectTurn: (reason: Error) => void = () => undefined;
    const promise = new Promise<TurnResult>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });

    const startedAt = Date.now();
    const state: TurnState = {
      whitespace: new WhitespaceStream(startedAt, () => this.#rejectTurn(threadId, state, new WhitespaceStreamError())),
      threadId,
      turnId: undefined,
      start: "unanswered",
      undecided: [],
      startedAt,
      firstDeltaAt: null,
      firstOutputSeen: false,
      progress: {},
      onFirstOutput,
      onPromptRecorded: undefined,
      promptId: undefined,
      onTranscriptEvent: undefined,
      completedAt: null,
      deltaTexts: new MessageTexts(),
      written: new MessageTexts(),
      items: new Map<string, number>(),
      tokensBeforeCompaction: null,
      tokenUsageEvents: [],
      consecutiveRetryPromises: 0,
      retryPromiseSilenceDeadline: undefined,
      systemErrorDiagnosticGraceDeadline: undefined,
      systemErrorDiagnosticFallback: undefined,
      firstOutputDeadline: undefined,
      promise,
      resolve: resolveTurn,
      reject: rejectTurn,
      // No timeoutMs → no per-turn deadline; the turn runs until it completes or
      // the run is stopped. A backstop is the orchestrator's responsibility.
      timeout:
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              void this.#rejectTurn(
                threadId,
                state,
                new TurnTimeoutError(`turn on ${threadId} timed out after ${timeoutMs}ms`, {
                  kind: "turn",
                  timeoutMs,
                  threadId
                })
              );
            }, timeoutMs)
    };
    this.#armFirstOutputDeadline(threadId, state);
    return state;
  }

  #sendApprovalDenial(id: number): void {
    void this.#writeLine(
      JSON.stringify({
        id,
        result: {
          decision: "denied",
          reason: "Ensemble workers run with approvalPolicy never"
        }
      })
    ).catch(() => {
      // Best-effort response to a server request; transport failure already
      // settles the affected worker through #failAll.
    });
  }

  #scheduleStdinFailure(): void {
    if (this.#hasExited || this.#stdinFailureGrace !== undefined) {
      return;
    }
    this.#stdinFailureGrace = afterExitGrace(() => {
      this.#failAll(new AppServerExitedError("codex app-server stdin closed unexpectedly"));
    });
  }

  #failAll(error: Error): void {
    if (this.#hasExited) {
      return;
    }
    this.#hasExited = true;
    if (this.#stdinFailureGrace !== undefined) {
      clearTimeout(this.#stdinFailureGrace);
      this.#stdinFailureGrace = undefined;
    }

    const stderr = this.#stderrTail.length > 0 ? `\nRecent stderr:\n${this.#stderrTail.join("\n")}` : "";
    const wrapped = new AppServerExitedError(`${error.message}${stderr}`);
    this.#terminalError = wrapped;
    if (this.#exitStatus !== null) {
      attachWorkerExitStatus(wrapped, this.#exitStatus);
    }
    if (!this.#closing) {
      for (const listener of this.#terminationListeners) {
        try { listener(wrapped); } catch { /* One observer cannot stop the others. */ }
      }
    }
    this.#terminationListeners.clear();
    for (const reject of this.#writeFailureWaiters) {
      reject(wrapped);
    }
    this.#writeFailureWaiters.clear();

    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(wrapped);
    }
    this.#pending.clear();

    // One error instance per turn: the partial-text carrier is per-worker
    // state, so the shared `wrapped` would smear one turn's text across all.
    for (const [threadId, turn] of [...this.#turns]) {
      const perTurn = new AppServerExitedError(wrapped.message);
      if (this.#exitStatus !== null) {
        attachWorkerExitStatus(perTurn, this.#exitStatus);
      }
      void this.#rejectTurn(threadId, turn, perTurn);
    }
    this.#turns.clear();
    this.#transcripts.clear();
    this.#unnamedTurns.clear();
    this.#pendingCompactions.clear();
    this.#lateAnswers.clear();
  }
}

export function appServerErrorFromPayload(method: string, errorPayload: RpcErrorPayload): Error {
  // Exact code matches outrank the substring scan: a payload that merely
  // *mentions* invalid_json_schema (say, inside a backpressure diagnostic)
  // must not be reclassified as a terminal schema rejection.
  const diagnostic = appServerDiagnosticFromPayload(errorPayload);
  const error =
    errorPayload.code === -32001
      ? new AppServerBackpressureError(method, errorPayload)
      : payloadContainsInvalidJsonSchema(errorPayload)
        ? new CodexSchemaSubsetUnsupportedError(errorPayload, diagnostic)
        : new AppServerRequestError(method, errorPayload);
  return attachAppServerDiagnostic(error, diagnostic);
}

/** Runs `fail` once the exit grace is over, unless the timer is cleared first. */
function afterExitGrace(fail: () => void): NodeJS.Timeout {
  // A launcher held up past the grace finds the timer due before it has read
  // an exit that is already waiting, so that exit gets its turn first.
  return setTimeout(() => setImmediate(fail), PIPE_CLOSE_EXIT_GRACE_MS).unref();
}

function appServerErrorFromNotification(params: JsonObject): Error {
  return appServerTurnError("turn notification", errorPayloadFromNotification(params));
}

function appServerTurnError(method: string, errorPayload: RpcErrorPayload): Error {
  if (errorPayload.code === "serverOverloaded") {
    return attachAppServerDiagnostic(
      new AppServerOverloadedError(method, errorPayload),
      appServerDiagnosticFromPayload(errorPayload)
    );
  }
  return appServerErrorFromPayload(method, errorPayload);
}

/**
 * The failure a `turn/completed` notice reports, or `null` where the turn
 * completed. Codex sends the one notice for every ending and names which in
 * `turn.status`: `completed`, `failed` or `interrupted`. On codex-cli
 * 0.177.1 a failed turn's notice repeats, in `turn.error`, the error an
 * `error` notification has already given; an interrupted turn has no error
 * and no notification, so the notice is all that tells it from an answer.
 *
 * `systemError` is the failure of a turn whose thread has already reported
 * that status. It stands where the notice adds neither an ending short of
 * `completed` nor an error.
 */
function failureFromCompletion(params: JsonObject, systemError: Error | undefined): Error | null {
  const turn = asJsonObject(params.turn);
  const error = asJsonObject(turn?.error);
  const status = turn?.status;
  const endedShort = status !== undefined && status !== "completed";
  if (!endedShort && (error === null || systemError === undefined)) return systemError ?? null;
  const ending = `Codex ended the turn as ${typeof status === "string" ? status : renderPayloadSafely(status)}`;
  // The shape of an `error` notification, so that both are read alike. The
  // turn's items are left out: they can hold everything the worker wrote.
  const notice = { threadId: params.threadId, turnId: turn?.id, status, error: turn?.error ?? null };
  if (error === null) {
    const reported = systemError === undefined ? "" : `${SYSTEM_ERROR_WITHOUT_DIAGNOSTIC}. `;
    const payload = { code: undefined, message: `${reported}${ending} and gave no error`, data: notice };
    const TurnError = systemError === undefined ? AppServerTurnEndedError : AppServerSystemError;
    return attachAppServerDiagnostic(new TurnError("turn/completed", payload), appServerDiagnosticFromPayload(payload));
  }
  const payload = errorPayloadFromNotification(notice);
  return appServerTurnError("turn/completed", endedShort ? { ...payload, message: `${ending}: ${payload.message}` } : payload);
}

function appServerDiagnosticFromPayload(payload: RpcErrorPayload): AppServerDiagnostic {
  return {
    code: payload.code ?? null,
    httpStatusCode: payload.httpStatusCode ?? null,
    message: payload.message ?? "unknown app-server error",
    payload: renderPayloadSafely(payload.data)
  };
}

/**
 * Codex names a turn's terminal condition in `codexErrorInfo`: a bare string
 * for most conditions, or a one-key object whose key is the condition and
 * whose value may forward the provider's HTTP status
 * (`{"responseTooManyFailedAttempts": {"httpStatusCode": 429}}`).
 */
function codexErrorInfoOf(value: unknown): { code: string; httpStatusCode: number | undefined } | null {
  if (typeof value === "string") {
    return { code: value, httpStatusCode: undefined };
  }
  const variants = Object.entries(asJsonObject(value) ?? {});
  const variant = variants.length === 1 ? variants[0] : undefined;
  if (variant === undefined) {
    return null;
  }
  const [code, detail] = variant;
  const status = asJsonObject(detail)?.httpStatusCode;
  return { code, httpStatusCode: Number.isInteger(status) ? (status as number) : undefined };
}

function errorPayloadFromNotification(params: JsonObject): RpcErrorPayload {
  const turnError = asJsonObject(params.error);
  const codexErrorInfo = turnError?.codexErrorInfo;
  const errorInfoParts = codexErrorInfoOf(codexErrorInfo);
  const errorInfo =
    typeof codexErrorInfo === "string"
      ? codexErrorInfo
      : asJsonObject(codexErrorInfo) === null
        ? undefined
        : renderPayloadSafely(codexErrorInfo);
  const message = typeof turnError?.message === "string" ? turnError.message : undefined;
  const additionalDetails =
    typeof turnError?.additionalDetails === "string" ? turnError.additionalDetails : undefined;
  const renderedDiagnostic = [errorInfo, message, additionalDetails]
    .filter((value): value is string => value !== undefined)
    .filter((value, index, values) => values.indexOf(value) === index)
    .join(": ");

  return {
    code: errorInfoParts?.code,
    message: renderedDiagnostic.length > 0 ? renderedDiagnostic : renderPayloadSafely(params),
    data: params,
    ...(errorInfoParts?.httpStatusCode === undefined ? {} : { httpStatusCode: errorInfoParts.httpStatusCode })
  };
}

/**
 * Renders a payload for a diagnostic message without letting the payload's
 * own shape break the diagnostic: JSON.stringify throws on cycles and
 * overflows the stack on pathological nesting — inside error handling,
 * where a second failure would replace the first with a crash.
 */
function renderPayloadSafely(payload: unknown): string {
  try {
    return JSON.stringify(payload) ?? "undefined";
  } catch (error) {
    return `[unrenderable payload: ${error instanceof Error ? error.message : String(error)}]`;
  }
}

const TOOL_OR_REASONING_ITEMS = new Set([
  "reasoning", "plan", "commandExecution", "fileChange", "functionCallOutput", "mcpToolCall",
  "dynamicToolCall", "collabAgentToolCall", "subAgentActivity", "webSearch", "imageView", "imageGeneration", "sleep"
]);

function isToolOrReasoningActivity(method: string, params: JsonObject): boolean {
  if (method === "item/started" || method === "item/completed") {
    return TOOL_OR_REASONING_ITEMS.has(itemTypeFromItem(asJsonObject(params.item)));
  }
  return method === "turn/plan/updated" || method === "turn/diff/updated" ||
    (method.startsWith("item/") && !method.startsWith("item/agentMessage/"));
}

function isTurnProgressNotification(method: string): boolean {
  return (
    method === "turn/started" ||
    method === "turn/diff/updated" ||
    method === "turn/plan/updated" ||
    // MCP progress is a tool saying it is alive, not the response stream
    // resuming — the reset set's rationale. Counting it would let a
    // promise/heartbeat alternation defeat the consecutive-promise bound.
    (method.startsWith("item/") && method !== "item/mcpToolCall/progress")
  );
}

function isSystemErrorStatus(method: string, params: JsonObject): boolean {
  return method === "thread/status/changed" && asJsonObject(params.status)?.type === "systemError";
}

/** Whether a frame is the item by which Codex records this turn's prompt, known by the id the prompt was sent under. */
function recordsPromptOf(turn: TurnState, params: JsonObject): boolean {
  const item = asJsonObject(params.item);
  return turn.promptId !== undefined && itemTypeFromItem(item) === "userMessage" && item?.clientId === turn.promptId;
}

/**
 * `turn/started` establishes a turn but does not show it doing useful work;
 * retaining the first-output deadline through that acknowledgement catches a
 * turn that accepts and then stalls. Any subsequent correlated server frame
 * is observable output and therefore disarms that deadline.
 */
function isOutputBearingTurnFrame(method: string): boolean {
  return method !== "turn/started";
}

/**
 * Turn identity from an inbound frame's params. Most turn-scoped frames carry
 * a flat `turnId`; `turn/started` and `turn/completed` instead nest the id as
 * `turn.id` (v2 schema, 0.146.0).
 */
function turnIdFromParams(params: JsonObject): string | undefined {
  if (typeof params.turnId === "string") {
    return params.turnId;
  }
  const turn = asJsonObject(params.turn);
  return typeof turn?.id === "string" ? turn.id : undefined;
}

/**
 * Depth cap for walks over inbound payload structure. Real protocol frames
 * nest a handful of levels; the cap exists so a hostile or broken provider
 * payload becomes an ordinary miss instead of a stack overflow that kills
 * the process with no salvage envelope.
 */
const MAX_INBOUND_PAYLOAD_DEPTH = 64;

function payloadContainsInvalidJsonSchema(value: unknown, depth = 0): boolean {
  if (depth >= MAX_INBOUND_PAYLOAD_DEPTH) {
    return false;
  }
  if (typeof value === "string") {
    return value.includes("invalid_json_schema");
  }
  if (Array.isArray(value)) {
    return value.some((item) => payloadContainsInvalidJsonSchema(item, depth + 1));
  }
  const object = asJsonObject(value);
  if (object === null) {
    return false;
  }
  return Object.values(object).some((item) => payloadContainsInvalidJsonSchema(item, depth + 1));
}

function parseRpcMessage(line: string): RpcMessage | null {
  try {
    const parsed = JSON.parse(line) as unknown;
    return asJsonObject(parsed);
  } catch {
    return null;
  }
}

/**
 * The `thread/start` config overlay: the dispatch's capability-stripping
 * overlay plus the requested effort as `model_reasoning_effort`. Built only
 * when a dispatch asks for either, so a plain worker's thread keeps the
 * machine's own configuration.
 */
function threadStartConfig(options: ThreadStartOptions): Record<string, unknown> | undefined {
  if (options.threadConfig === undefined && options.effort === undefined) {
    return undefined;
  }
  return {
    ...options.threadConfig,
    ...(options.effort !== undefined ? { model_reasoning_effort: options.effort } : {})
  };
}

function asJsonObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** A repeated cold set is not evidence that asynchronous skill loading finished. */
function strictlyContainsAll(candidate: readonly string[], baseline: readonly string[]): boolean {
  return candidate.length > baseline.length && baseline.every((name) => candidate.includes(name));
}

function asRpcError(value: unknown): RpcErrorPayload {
  const object = asJsonObject(value);
  if (object === null) {
    return { code: undefined, message: String(value) };
  }
  return {
    code: typeof object.code === "number" ? object.code : undefined,
    message: typeof object.message === "string" ? object.message : undefined,
    data: object.data
  };
}

function itemTypeFromItem(item: JsonObject | null): string {
  if (item === null) {
    return "?";
  }
  const itemType = item.itemType ?? item.type;
  return typeof itemType === "string" ? itemType : "?";
}
