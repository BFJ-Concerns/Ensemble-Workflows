import { compactionNotMade } from "./compaction.js";
import { EngineShutdownError } from "./errors.js";
import {
  OpenCodeEngineInvocation, openTurnAccount,
  type OpenCodeEngineInvocationOptions, type OpenCodeHeldTurn, type OpenCodeRunner, type SessionOccupancy, type SubagentAccount, type UsageEventCount
} from "./opencode-engine.js";
import { inSessionCorrection, laterTurnPrompt, openingPrompt, previousFailureNotice } from "./worker-instructions.js";

import type {
  EngineAttemptResult, EngineInvocation, EngineSessionLoss, EngineSessionObserver,
  EngineSessionTurn, EngineTurnOptions, EngineWorkerSession, PreviousAttemptFailure
} from "./engines.js";
import type { CompactionControl } from "./compaction.js";
import type { JsonSchema, RuntimeEvent } from "./types.js";

export interface OpenCodeWorkerSessionOptions {
  cwd: string;
  providerModel: string;
  modelKey: string;
  options: EngineTurnOptions;
  runner: OpenCodeRunner;
  observer: EngineSessionObserver;
  onEvent?: (event: RuntimeEvent) => void;
  /** Adapter deregistration: called exactly once, when close() completes. */
  onClose: (session: OpenCodeWorkerSession) => void;
}

/** What a held worker's turns share. */
interface HeldState {
  /** The opencode session the creating turn opened. */
  sessionId: string | null;
  /** A run on the session has been seen at work, so the session holds the opening instructions. */
  opened: boolean;
  /** A run ended with work open in the session that opencode's background service would resume. */
  leftOpen: boolean;
  lost: EngineSessionLoss | null;
  readonly subagents: Map<string, SubagentAccount>;
  readonly usageEvents: UsageEventCount;
  readonly occupancy: SessionOccupancy;
}

/**
 * One held opencode worker: the opencode session its first run opened, which
 * every later run continues, so its context and its provider's prompt cache
 * accumulate. A retry continues it too, and sends only the correction where
 * the session holds the turn's prompt. Nothing runs between turns.
 *
 * A one-shot worker's session is deleted where its turn was left open. A held
 * one is kept, since the next run on it closes that turn, and is deleted as
 * it closes: a subagent's turn may still be open.
 */
export class OpenCodeWorkerSession implements EngineWorkerSession {
  #settings: OpenCodeWorkerSessionOptions;
  readonly #state: HeldState = {
    sessionId: null, opened: false, leftOpen: false, lost: null, subagents: new Map(), usageEvents: { made: 0 },
    occupancy: { tokens: null }
  };
  /** Options still in force for subsequent launches on this session. */
  #options: EngineTurnOptions;
  #current: OpenCodeEngineInvocation | null = null;
  #closing: Promise<void> | null = null;

  constructor(settings: OpenCodeWorkerSessionOptions) {
    this.#settings = settings;
    this.#options = settings.options;
  }

  beginTurn(prompt: string, { schema }: EngineSessionTurn): EngineInvocation {
    const turn = this.#turn(prompt, schema);
    return { runAttempt: (context) => this.#runAttempt(turn, (invocation) => invocation.runAttempt(context)) };
  }

  relax({ strip, lean }: Pick<EngineTurnOptions, "strip" | "lean">): void {
    this.#settings = { ...this.#settings, options: { ...this.#settings.options, strip: strip ?? [], lean: lean ?? false } };
  }

  /** opencode compacts a session at a request to its server, and by no command of its own. */
  compact(focus: string | undefined): EngineInvocation {
    const turn = this.#turn("", undefined);
    return {
      runAttempt: async (context) => this.#state.lost === null && !this.#state.opened
        ? compactionNotMade("no message has reached the opencode worker, so there is no conversation to compact")
        : this.#runAttempt(turn, (invocation) => invocation.compactSession(context, focus))
    };
  }

  #turn(prompt: string, schema: JsonSchema | undefined): HeldTurn {
    return new HeldTurn(this.#state, prompt, schema, {
      lost: (loss) => this.#noteLost(loss),
      compactionUnavailable: (control, reason) => {
        // Limits may become readable later, but the run has recorded this
        // threshold as unavailable for the session. Keep any prompt intact.
        if (control === "atTokens") {
          const { compaction, ...options } = this.#options;
          this.#options = compaction?.prompt === undefined ? options : { ...options, compaction: { prompt: compaction.prompt } };
        }
        try { this.#settings.observer.onCompactionUnavailable?.(control, reason); }
        catch { /* Observability cannot fail a turn. */ }
      }
    });
  }

  async #runAttempt(turn: HeldTurn, attempt: (invocation: OpenCodeEngineInvocation) => Promise<EngineAttemptResult>): Promise<EngineAttemptResult> {
    if (this.#state.lost !== null) {
      return {
        text: "", deltaText: "", durationMs: null, firstDeltaMs: null, items: {}, tokenUsageEvents: [],
        attemptFailure: { kind: "session-lost", message: this.#state.lost.reason }
      };
    }
    if (this.#closing !== null) throw new EngineShutdownError("opencode");
    const { cwd, providerModel, modelKey, runner, onEvent } = this.#settings;
    const invocation = new OpenCodeEngineInvocation({
      turn, cwd, providerModel, modelKey, options: this.#options, runner, ...(onEvent === undefined ? {} : { onEvent })
    } satisfies OpenCodeEngineInvocationOptions);
    this.#current = invocation;
    try {
      return await attempt(invocation);
    } finally {
      this.#current = null;
    }
  }

  #noteLost(loss: EngineSessionLoss): void {
    if (this.#closing !== null || this.#state.lost !== null) return;
    this.#state.lost = loss;
    try { this.#settings.observer.onLost(loss); }
    catch { /* Observability cannot fail a turn. */ }
  }

  close(): Promise<void> {
    this.#closing ??= (async () => {
      try {
        await this.#current?.close();
        await this.#deleteOpenWork();
      } finally {
        this.#settings.onClose(this);
      }
    })();
    return this.#closing;
  }

  /** No attempt is left to disclose a session that stays, so it is announced to the run. */
  async #deleteOpenWork(): Promise<void> {
    const { sessionId, leftOpen, lost } = this.#state;
    if (!leftOpen || sessionId === null || lost !== null) return;
    const prevented = await this.#settings.runner.deleteSession(sessionId, this.#settings.cwd);
    if (prevented === null) return;
    this.#settings.onEvent?.({
      method: "opencode/sessionNotDeleted",
      params: openTurnAccount(sessionId, false, prevented),
      receivedAt: Date.now()
    });
  }
}

/** What a turn tells of the session it is on. */
interface SessionReports {
  lost(loss: EngineSessionLoss): void;
  compactionUnavailable(control: CompactionControl, reason: string): void;
}

/** One turn of a held worker, across its attempts. */
class HeldTurn implements OpenCodeHeldTurn {
  readonly #state: HeldState;
  readonly #prompt: string;
  readonly #schema: JsonSchema | undefined;
  readonly #report: SessionReports;
  /** The prompts the session held as the turn began; null where they could not be read, undefined before the first attempt. */
  #heldBefore: ReadonlySet<string> | null | undefined;
  /** A run of this turn has been seen at work. */
  #seenAtWork = false;

  constructor(state: HeldState, prompt: string, schema: JsonSchema | undefined, report: SessionReports) {
    this.#state = state;
    this.#prompt = prompt;
    this.#schema = schema;
    this.#report = report;
  }

  get sessionId(): string | null {
    return this.#state.sessionId;
  }

  get subagents(): Map<string, SubagentAccount> {
    return this.#state.subagents;
  }

  get usageEvents(): UsageEventCount {
    return this.#state.usageEvents;
  }

  get occupancy(): SessionOccupancy {
    return this.#state.occupancy;
  }

  compactionUnavailable(control: CompactionControl, reason: string): void {
    this.#report.compactionUnavailable(control, reason);
  }

  /**
   * What the session itself holds decides what it still has to be told: a run
   * can fail once opencode has opened the session and before the prompt is in
   * it. Where the session cannot be read, the runs' own streams decide.
   */
  message(prompts: readonly string[] | null, previousFailure: PreviousAttemptFailure | undefined): string {
    if (this.#heldBefore === undefined) this.#heldBefore = prompts === null ? null : new Set(prompts);
    const before = this.#heldBefore;
    const parts = { task: this.#prompt, ...(this.#schema === undefined ? {} : { schema: this.#schema }) };
    const opened = prompts === null ? this.#state.opened : prompts.length > 0;
    if (!opened) return openingPrompt({ ...parts, ...(previousFailure === undefined ? {} : { previousFailure }) });
    const holdsPrompt = prompts === null || before === null ? this.#seenAtWork : prompts.some((id) => !before.has(id));
    if (holdsPrompt && previousFailure !== undefined) return inSessionCorrection(previousFailure);
    const notice = previousFailureNotice(previousFailure);
    const later = laterTurnPrompt(parts);
    return notice === null ? later : `${notice}\n\n${later}`;
  }

  opened(sessionId: string): void {
    this.#state.sessionId = sessionId;
  }

  atWork(): void {
    this.#seenAtWork = true;
    this.#state.opened = true;
  }

  leftOpen(open: boolean): void {
    this.#state.leftOpen = open;
  }

  lost(reason: string): void {
    this.#report.lost({ nativeSession: this.#state.sessionId, reason, observedAt: Date.now() });
  }
}
