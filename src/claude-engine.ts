import { createHash, randomUUID } from "node:crypto";

import {
  CapabilityStripUnsupportedError,
  ClaudeBlockedError,
  InvalidAgentOptionValueError,
  ClaudeCollectionError,
  ClaudeCommandNotSkillError,
  ClaudeDeliveryError,
  ClaudeFirstLifeTimeoutError,
  ClaudeHeldWhitespaceStreamError,
  ClaudePollTimeoutError,
  ClaudePromptAlteredError,
  ClaudePromptEditorError,
  ClaudeRegistrationTimeoutError,
  ClaudeTranscriptError,
  ClaudeValveError,
  ClaudeWorkerDiagnosticError,
  ClaudeWorkerError,
  ClaudeWorkerLostError,
  EngineShutdownError,
  WhitespaceStreamError,
  attachFailedTurnResult,
  attachPartialWorkerText,
  failedTurnResultOf,
  partialWorkerTextOf
} from "./errors.js";
import {
  apiErrorSince,
  commandOutput,
  effortSince,
  endsInSyntheticReply,
  finalAssistantText,
  finishedReply,
  interruptedSince,
  parseTranscriptText,
  readTranscript,
  resolvedModelSince,
  submissionReceipt,
  streamOutputSince,
  openingCommand,
  unrunCommand,
  turnComplete,
  TranscriptDigest
} from "./claude-transcript.js";
import { ClaudeTranscriptFollower } from "./claude-transcript-follower.js";
import { claudePromptGap } from "./claude-compaction.js";
import { cleanedPromptAccount } from "./claude-prompt-cleaning.js";
import { isPreparedClaudeStrip } from "./claude-tool-surface.js";
import { compactionNotMade } from "./compaction.js";
import { CLAUDE_TRANSCRIPT } from "./live-transcript.js";
import { subtractUsage } from "./usage-summary.js";
import { WhitespaceStream } from "./whitespace-stream.js";
import {
  WORKER_STANDING_INSTRUCTIONS,
  inSessionCorrection,
  laterTurnPrompt,
  previousFailureNotice,
  schemaContract
} from "./worker-instructions.js";

import { CLAUDE_ROSTER_ABSENCE_BOUND, CLAUDE_ROSTER_LOSS_REASON } from "./claude-control-plane.js";

import type { ClaudeControlPlane, ClaudeDispatchOptions, ClaudeSessionHandle, ClaudeSessionStatus } from "./claude-control-plane.js";
import type { SubmissionReceipt, TranscriptApiError, TranscriptEntry } from "./claude-transcript.js";
import type { FollowedTranscript } from "./claude-transcript-follower.js";
import type {
  EngineAttemptContext,
  EngineAttemptFailure,
  PreviousAttemptFailure,
  EngineAttemptResult,
  EngineInvocation,
  EngineSessionTurn,
  EngineSessionObserver,
  EngineSessionLoss,
  EngineTurnOptions,
  EngineWorkerSession
} from "./engines.js";
import { MessageTexts } from "./message-texts.js";
import type {
  BackgroundTaskWaitSnapshot,
  BackgroundTaskWait, JsonSchema, RuntimeEvent, TokenUsageBreakdown, TokenUsageEvent, TurnResult } from "./types.js";

/**
 * The strip settings a dispatch applies: none unstripped, otherwise exactly
 * the prepared strip's deny rules and removal variables. A stripped dispatch
 * with no Claude preparation for this strip refuses before spawn rather than
 * guess at the tool surface.
 */
export function stripSettingsFor(
  options: Pick<EngineTurnOptions, "strip" | "preparedStrip">
): Pick<ClaudeDispatchOptions, "permissionDenyRules" | "settingsEnv"> {
  const strip = options.strip ?? [];
  if (strip.length === 0) return {};
  const prepared = options.preparedStrip;
  const covered = isPreparedClaudeStrip(prepared) && strip.every((capability) => prepared.requested.includes(capability));
  if (!covered) {
    throw new CapabilityStripUnsupportedError("claude", strip, "no live tool-surface preparation reached this dispatch");
  }
  return {
    permissionDenyRules: prepared.permissionDenyRules,
    ...(Object.keys(prepared.settingsEnv).length > 0 ? { settingsEnv: prepared.settingsEnv } : {})
  };
}

/**
 * Tunables for the Claude worker lifecycle. All have defaults; tests inject tiny
 * intervals (and a fake control plane) to stay deterministic and fast.
 */
export interface ClaudeEngineConfig {
  /** Gap between roster polls while waiting for a worker to finish. */
  pollIntervalMs?: number;
  /** How long a submitted message's receipt may stay missing from the transcript before the delivery fails. */
  receiptTimeoutMs?: number;
  /** How long a new session may exist without creating any transcript. */
  firstLifeTimeoutMs?: number;
  /** Max in-session nudges for a blocked worker before giving up — keeps recovery bounded, never a hang. */
  blockedRecoveryBound?: number;
  /** Prefix for the unique per-dispatch session name. */
  namePrefix?: string;
}

export interface ClaudeEngineInvocationOptions {
  prompt: string;
  cwd: string;
  options: EngineTurnOptions;
  controlPlane: ClaudeControlPlane;
  /**
   * Session mode: the invocation outlives its first turn, `beginTurn`
   * queues follow-up prompts through the valve into the *same* session, and
   * a correction that cannot ride the valve fails the turn rather than
   * degrade to a fresh dispatch — a redispatch would answer a follow-up
   * from a different session than the one created, a continuity failure.
   */
  multiTurn?: boolean;
  sessionObserver?: EngineSessionObserver;
  onEvent?: (event: RuntimeEvent) => void;
  /** Invalidate prepared surfaces when native evidence reports a different served CLI. */
  onVersion?: (version: string) => void;
  config?: ClaudeEngineConfig;
  /** Adapter deregistration: called exactly once, when close() completes. */
  onClose?: (invocation: ClaudeEngineInvocation) => void;
}

/** Native Claude Code 2.1.283 levels measured on 2026-09-27. */
export const CLAUDE_NATIVE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** The runtime resolves canonical effort; the adapter admits native names only. */
export function claudeNativeEffort(effort: string | undefined): string | undefined {
  if (effort !== undefined && !(CLAUDE_NATIVE_EFFORT_LEVELS as readonly string[]).includes(effort)) {
    throw new InvalidAgentOptionValueError("effort", effort, `a resolved Claude native level (${CLAUDE_NATIVE_EFFORT_LEVELS.join(" | ")})`);
  }
  return effort;
}

let dispatchCounter = 0;

// How many consecutive polls the daemon must report the session settled
// (idle/done) while the transcript still fails to prove the turn complete
// before collection fails loudly. A handful of polls, not one: a single idle
// reading can race the daemon's own bookkeeping between the last delta and
// the transcript flush, and an in-session correction passes through idle
// between the steer's receipt and generation. Once the window is spent, the
// session will never say more — waiting longer is the silent stall this
// bound exists to remove.
const SETTLED_CONFIRMATION_POLLS = 5;

/** How long an interrupted turn may take to show as interrupted before it is followed to its end instead. */
const INTERRUPTION_BOUND_MS = 10_000;

/** Consecutive roster reads that must find a session idle before an interrupted turn that left no row of its own is taken as over. */
const INTERRUPTED_REST_POLLS = 2;

/** Where a message still queued behind earlier work reached the model: past every entry so far, so none of them answers it. */
const NOT_YET_RECEIVED = Infinity;

/**
 * The line that follows a task ending in whitespace when nothing else
 * would, so Claude's trimming of the message's end leaves the task whole.
 */
export const CLAUDE_TASK_END_LINE =
  "(This line only marks where the task above ends; any whitespace before it belongs to the task.)";

/**
 * How far the current turn's prompt has got into the session.
 *
 * - `unsent` — no submission of it has been accepted. The next attempt
 *   sends the prompt itself; after a valve refusal that is still true.
 *   A retry adds the failure it follows, here and on a redelivery.
 * - `accepted` — a submission of it was accepted and no receipt has
 *   verified it. The session may hold an altered copy, or none. The next
 *   attempt sends the redelivery, which says it replaces an earlier copy;
 *   the bare prompt is never sent twice.
 * - `verified` — a receipt showed the session holding the prompt exactly as
 *   sent. A retry is a correction.
 */
type TurnDelivery = "unsent" | "accepted" | "verified";

/**
 * One message submitted to a session, with what the engine must know to
 * judge and account for it. Two things submit: the launch, which carries a
 * new session's opening prompt (`ClaudeControlPlane.dispatch`), and the
 * valve, which carries every later message (`steer`).
 */
interface Submission {
  message: string;
  /**
   * A turn's message without the note of the failure this attempt follows.
   * A resend starts from it, so it carries only the latest failure. Unset
   * on a message that carries no turn.
   */
  turnMessage?: string;
  /** The transcript's length before the submission: where its receipt is read from. 0 for an opening. */
  mark: number;
  /** What the message is, for the failure account: "the opening prompt", "the follow-up turn", "the correction". */
  what: string;
  /** Whether the message carries the turn's prompt, so that its receipt moves `TurnDelivery`. */
  carriesTurn: boolean;
  /** Set on a recovery nudge: it resumes work already being collected, so its receipt never moves `#answerMark`. */
  resumes?: true;
  /**
   * The text the valve submits instead when it closes a native input
   * request first (`SteerOptions`). Unset, the message goes behind an
   * account of the close (`closedPromptPreface`).
   */
  onInputClosed?: (closedInput: string) => string;
  /** The request a refused delivery of this submission had already closed, as the roster named it. */
  closedInput?: string;
}

/**
 * A submission the session accepted whose receipt has not verified. While
 * one is pending nothing else is sent into the session: it is accounted for
 * first (`#accountForPending`).
 */
interface PendingSubmission extends Submission {
  /**
   * Whether the reply to this submission would answer the turn in progress.
   * False once a later turn has begun: its reply then answers no `send()`.
   */
  answersTurn: boolean;
}

/**
 * One `agent({ engine: 'claude' })` call, as a stateful invocation across the
 * shared loop's bounded attempts.
 *
 * - **Attempt 1** dispatches a `claude --bg` worker, polls it to `done`, and
 *   reads its final message from the JSONL transcript.
 * - **Attempt > 1** is *in-session correction*: the worker is still alive, so the
 *   failure reason (carried by `previousFailure`) is steered back into the **same
 *   session** through the reply valve and the corrected final message is read —
 *   no redispatch, full context preserved. This is what makes Claude's schema
 *   enforcement as strong as Codex's despite the absent backend `outputSchema`.
 * - **Every message is a submission and a receipt**: the launch attests only
 *   that it submitted the opening prompt, the valve only that it submitted a
 *   later message (`#deliver`), and either is delivered when the transcript
 *   shows the session holding it exactly (`#requireReceipt`). A receipt that
 *   differs or is missing fails the attempt as `claude-delivery-error` under
 *   the ordinary retry rule, and never as a launch that failed: the session
 *   took something, so the call stays on its target instead of moving down
 *   its fallback chain. A one-shot call's failure stops its session before
 *   the retry launches another. In a held session the retry never sends on top
 *   of the failed submission: a turn the session took on altered text is
 *   followed to its end first, a missing receipt is read again before
 *   anything else is sent, and a turn prompt that was accepted without a
 *   verified receipt is sent again only as a redelivery that says it
 *   replaces the earlier copy. Where the text differs only because Claude
 *   Code cleaned it of characters that do not show, the attempt fails as
 *   `claude-prompt-altered` instead, which settles the call: every copy
 *   would be cleaned alike. A held session's turn on the cleaned text is
 *   interrupted, not followed, and the session takes its next message.
 * - **Without the valve** (no tmux), correction degrades to a fresh re-dispatch
 *   whose prompt carries the prior failure; the engine never depends on the valve.
 * - **Operational failures** (dispatch died, poll timed out, blocked past the
 *   bound, valve refused, transcript unreadable) become failed turns carrying
 *   their typed diagnostic and current-turn transcript text. The session is
 *   torn down and the shared loop applies its normal bounded retry contract.
 *
 * `close()` (called by the shared loop in `finally`) stops and removes the session.
 */
export class ClaudeEngineInvocation implements EngineInvocation, EngineWorkerSession {
  #cwd: string;
  #options: EngineTurnOptions;
  #controlPlane: ClaudeControlPlane;
  #onEvent: ((event: RuntimeEvent) => void) | undefined;
  #reportedUsage: TokenUsageBreakdown | null = null;
  /** Cumulative native usage already covered by settled attempts in each session. */
  #settledUsage = new Map<string, TokenUsageBreakdown>();
  #usageAtSettlement: { sessionId: string; total: TokenUsageBreakdown } | null = null;
  /** The background tasks this attempt's turn waited on, in the order observed; reset per attempt. */
  #waits: BackgroundTaskWait[] = [];
  /**
   * Blocked-worker nudges sent this attempt; reset per attempt. One count
   * for the attempt, however many turns it follows, so recovery stays
   * bounded when a nudge's own delivery fails and its turn is followed.
   */
  #nudges = 0;

  #multiTurn: boolean;
  /** A worker can fail for first life only until its opening transcript appears. */
  #nativeLifeObserved = false;
  #sessionObserver: EngineSessionObserver | undefined;
  #lost: EngineSessionLoss | null = null;
  #lossController = new AbortController();
  /** The current turn's prompt: the constructor's for a one-shot call, `beginTurn`'s thereafter. */
  #turnPrompt: string;
  /** The current turn's schema — the one thing a session varies per turn. */
  #turnSchema: JsonSchema | undefined;
  /** How far the current turn's prompt has got into the session; it decides what a retry sends. */
  #turn: TurnDelivery = "unsent";
  /**
   * The turn's prompt as the session first accepted it: the opening prompt
   * its launch carried, preamble included, or the turn message the valve
   * carried, without any note of an earlier failure. A redelivery repeats
   * this copy. Read only while `#turn` is `accepted`.
   */
  #acceptedTurnCopy = "";
  /** The submission the session accepted whose receipt has not verified, if any. Outlives the turn that made it. */
  #pending: PendingSubmission | null = null;
  /** A submitted /compact can outlive the attempt that typed it. */
  #pendingCompaction: number | null = null;
  /** A message the valve refused before submission; the next attempt sends it again, a turn's with a note of the failure it follows where the worker can mend it. */
  #refused: Submission | null = null;
  /** A differing receipt survives nudges until a fresh answer is requested. */
  #deliveryFailure: ClaudeDeliveryError | ClaudePromptAlteredError | null = null;
  /** Start of the current answer's work; recovery-nudge receipts never move it. */
  #collectionMark = 0;
  /**
   * Where the message this attempt is collecting an answer to reached the
   * model, once its receipt is verified. A worker still on earlier work can
   * finish it between the submission and that point, and what it says there
   * answers the earlier work, never this message. `NOT_YET_RECEIVED` while
   * the message is queued, and 0 before its receipt has been read.
   */
  #answerMark = 0;
  /**
   * Where the current turn's prompt reached the session: its receipt, or the
   * submission's mark until that is read. It stays put across the turn's
   * retries, so a task an earlier attempt started is still this turn's.
   * `null` while no copy of the prompt has been accepted.
   */
  #turnFrom: number | null = null;
  /** The recovery nudges the session accepted, as typed: each resumes whatever was blocked, an earlier turn's work included. */
  #nudgeTexts = new Set<string>();
  /** Submissions Claude Code is keeping until the running turn can take them in, oldest first. No answer is collected while one waits. */
  #queued: Submission[] = [];

  #attemptDeadline = Infinity;
  #pollIntervalMs: number;
  #receiptTimeoutMs: number;
  #firstLifeTimeoutMs: number;
  #blockedRecoveryBound: number;
  #namePrefix: string;

  #handle: ClaudeSessionHandle | null = null;
  /** How many of the session's compactions have been reported. */
  #compactionsReported = 0;
  #contextReportedAt = -1;
  /** The compaction prompt the session was dispatched with, until a compaction shows whether it is used. */
  #unprovenCompactionPrompt = false;
  /** The reading of that, which the turn it is made in settles after, so that its record can hold the answer. */
  #promptJudgement: Promise<void> | null = null;
  /** Follows the transcript of the session `#handle` names. */
  #follower = new ClaudeTranscriptFollower();
  #resolvedModel: string | null = null;
  #resolvedEffort: string | null = null;
  #budgetEventCounter = 0;
  #abortController = new AbortController();
  #closed = false;
  #closePromise: Promise<void> | null = null;
  #settlement: Promise<EngineAttemptResult> | null = null;
  #onClose: ((invocation: ClaudeEngineInvocation) => void) | undefined;
  #onVersion: ((version: string) => void) | undefined;
  #reportedVersion: string | null = null;

  constructor(options: ClaudeEngineInvocationOptions) {
    this.#turnPrompt = options.prompt;
    this.#turnSchema = options.options.schema;
    this.#multiTurn = options.multiTurn ?? false;
    this.#sessionObserver = options.sessionObserver;
    this.#cwd = options.cwd;
    this.#options = options.options;
    this.#controlPlane = options.controlPlane;
    this.#onEvent = options.onEvent;
    this.#onClose = options.onClose;
    this.#onVersion = options.onVersion;

    const config = options.config ?? {};
    this.#pollIntervalMs = config.pollIntervalMs ?? 2_000;
    this.#receiptTimeoutMs = config.receiptTimeoutMs ?? 30_000;
    this.#firstLifeTimeoutMs = config.firstLifeTimeoutMs ?? 60_000;
    this.#blockedRecoveryBound = config.blockedRecoveryBound ?? 2;
    this.#namePrefix = config.namePrefix ?? "ensemble";
  }

  /**
   * Session mode's turn boundary: the next `runAttempt` delivers this
   * prompt to the *held* session — by dispatch for the first turn, through
   * the valve thereafter — with this turn's schema governing validation and
   * correction. The returned invocation deliberately carries no `close`:
   * a turn ending must never tear down the session it rode.
   */
  beginTurn(prompt: string, turn: EngineSessionTurn): EngineInvocation {
    this.#turnPrompt = prompt;
    this.#turnSchema = turn.schema;
    this.#turn = "unsent";
    this.#turnFrom = null;
    this.#deliveryFailure = null;
    this.#refused = null;
    if (this.#pending !== null) {
      // The turn that made it has settled without it: whatever reply it
      // still draws answers nothing the script is waiting on.
      this.#pending = { ...this.#pending, answersTurn: false };
    }
    return {
      runAttempt: (context) => this.runAttempt(context)
    };
  }

  /**
   * Types Claude Code's own `/compact` into the held session, bare or with
   * what the summary should keep. The transcript shows whether it compacted.
   */
  compact(focus: string | undefined): EngineInvocation {
    return {
      runAttempt: (context) => this.#tracked(this.#runCompaction(context, focus))
    };
  }

  runAttempt(context: EngineAttemptContext): Promise<EngineAttemptResult> {
    return this.#tracked(this.#runAttempt(context));
  }

  #tracked(attempt: Promise<EngineAttemptResult>): Promise<EngineAttemptResult> {
    // close() must be able to await a live attempt so cancellation is not
    // "torn down under a caller still running": track the settlement.
    const settlement = attempt.finally(() => this.#promptJudgement).then((result) => this.#withObservedIdentity(result));
    this.#settlement = settlement;
    return settlement.finally(() => {
      if (this.#usageAtSettlement !== null) {
        this.#settledUsage.set(this.#usageAtSettlement.sessionId, this.#usageAtSettlement.total);
        this.#usageAtSettlement = null;
      }
      if (this.#settlement === settlement) {
        this.#settlement = null;
      }
    });
  }

  #withObservedIdentity(result: EngineAttemptResult): EngineAttemptResult {
    return {
      ...result,
      ...(result.resolvedModel === undefined && this.#resolvedModel !== null ? { resolvedModel: this.#resolvedModel } : {}),
      ...(result.resolvedEffort === undefined && this.#resolvedEffort !== null ? { resolvedEffort: this.#resolvedEffort } : {})
    };
  }

  #checkDeadline(deadline = this.#attemptDeadline): void {
    if (Date.now() < deadline) return;
    const subject = this.#pendingCompaction === null ? "worker" : "the compaction";
    throw new ClaudePollTimeoutError(`${subject} did not complete within ${this.#options.timeoutMs}ms`);
  }

  #beginAttempt(): void {
    this.#attemptDeadline = this.#multiTurn ? Date.now() + (this.#options.timeoutMs ?? Infinity) : Infinity;
    this.#reportedUsage = null;
    this.#usageAtSettlement = null;
    this.#waits = [];
    this.#nudges = 0;
    this.#queued = [];
  }

  async #runAttempt(context: EngineAttemptContext): Promise<EngineAttemptResult> {
    this.#assertOpen();
    if (this.#lost !== null) return this.#lostResult();
    this.#beginAttempt();
    // An existing held session has no evidence window for this attempt
    // until it starts collecting a pending turn or reads a new input mark.
    let fromIndex: number | null = this.#multiTurn && this.#handle !== null ? null : 0;
    try {
      if (this.#multiTurn && this.#nativeLifeObserved && this.#handle !== null && this.#pending === null) {
        if (await this.#foundGone(this.#handle)) return this.#lostResult();
        if (this.#pendingCompaction !== null) await this.#followCompaction(this.#handle, this.#pendingCompaction, context);
      }
      const previousFailure = context.previousFailure;

      if (this.#refused !== null && this.#handle !== null) {
        const handle = this.#handle;
        const pending = this.#pending;
        // A refusal can span native input cancellation. Judge the retry's
        // receipt after those rows while retaining the task's earlier work.
        const latest = await this.#readTranscript(handle, context);
        const mark = latest.digest.rows.length;
        const submission = this.#refused.turnMessage === undefined
          ? { ...this.#refused, mark }
          : { ...this.#refused, ...turnMessageAfter(this.#refused.turnMessage, previousFailure), mark };
        fromIndex = submission.carriesTurn ? submission.mark : this.#collectionMark;
        // A turn can settle while the valve is refusing its recovery nudge.
        // Collect that answer or diagnostic before attempting more input.
        const settled = !submission.carriesTurn && this.#answered(latest.digest, fromIndex);
        if (settled) this.#refused = null;
        else await this.#deliver(handle, submission, context);
        if (pending !== null) {
          // The nudge's receipt says nothing about the submission whose work
          // it resumed, particularly one belonging to an earlier held turn.
          this.#pending = pending;
          const answered = await this.#accountForPending(handle, pending, context);
          if (answered !== null) return answered;
        } else {
          const transcript = await this.#runToCompletion(handle, fromIndex, context);
          if (this.#deliveryFailure !== null) throw this.#deliveryFailure;
          if (this.#turn === "verified") return this.#buildResult(handle, transcript, fromIndex);
        }
      }

      const held = this.#multiTurn ? this.#handle : null;
      if (held !== null) {
        const pending = this.#pending;
        if (pending !== null) {
          // An earlier submission is still unaccounted for, and nothing is
          // sent on top of it. Keep the answer's collection window while
          // judging the receipt, including work started before a nudge.
          fromIndex = this.#collectionMark;
          const answered = await this.#accountForPending(held, pending, context);
          if (answered !== null) {
            return answered;
          }
        }
        if (this.#turn !== "verified") {
          // The session does not hold this turn's prompt, so the prompt
          // itself rides the valve: a correction would ask the worker to
          // fix an answer to a question it was never asked. The high-water
          // mark is read first so a failure past this point attaches only
          // *this* turn's text, never the previous turn's.
          // A session whose opening was a command that opened a panel has
          // never written a transcript: its mark is the transcript's start.
          const before = this.#nativeLifeObserved
            ? await this.#readTranscript(held, context)
            : await this.#tryReadTranscript(held, context);
          fromIndex = before?.digest.rows.length ?? 0;
          // Nothing from before this turn is pending any more, and a retry
          // reads on from where the turn's prompt first went in.
          this.#follower.letGo(this.#turnFrom ?? fromIndex);
          this.#requireValve(await this.#controlPlane.tmuxAvailable());
          return await this.#sendTurnInSession(held, previousFailure, fromIndex, context);
        }
      }

      const correcting = previousFailure !== undefined && this.#handle !== null;
      if (correcting && (await this.#controlPlane.tmuxAvailable())) {
        const handle = this.#handle as ClaudeSessionHandle;
        fromIndex = (await this.#readTranscript(handle, context)).digest.rows.length;
        return await this.#correctInSession(handle, previousFailure, fromIndex, context);
      }
      if (correcting && this.#multiTurn) {
        // No valve, no degraded redispatch: a fresh session answering a held
        // worker's turn is a continuity failure, so the turn fails loudly
        // instead.
        this.#requireValve(false);
      }

      // First attempt, or a correction we cannot do in-session: (re)dispatch.
      // A degraded correction folds the prior failure into the fresh prompt.
      if (this.#handle !== null) {
        await this.#teardown();
      }
      return await this.#dispatchAndCollect(previousFailure, context);
    } catch (error) {
      // One best-effort read of what the engine already holds, before any
      // teardown, serving every evidence the failed turn can still carry:
      // partial worker text, the served model, the spend the transcript has
      // already proved, and the transcript itself.
      if (error instanceof Error && !(error instanceof EngineShutdownError) && this.#handle?.launchFailure !== undefined) {
        attachFailedTurnResult(error, {
          text: "", deltaText: "", durationMs: null, firstDeltaMs: null, items: {}, tokenUsageEvents: [],
          diagnostics: this.#handle.launchFailure.diagnostics
        });
      }
      // Preflight has no collection window. Draining a pending turn does,
      // even if this turn's prompt is still unsent and the pending state
      // has been cleared before its delivery failure reaches this catch.
      const evidenceFrom = fromIndex ?? this.#pendingCompaction;
      const evidence = error instanceof Error && evidenceFrom !== null
        ? await this.#tryFailureEvidence(evidenceFrom, context, error) : null;
      if (error instanceof EngineShutdownError && evidence !== null && fromIndex !== null) {
        const completed = this.#collectAtShutdown(evidence, fromIndex);
        if (completed !== null) return completed;
      }
      if (error instanceof Error && evidence !== null && fromIndex !== null) {
        this.#attachWorkerText(error, evidence, fromIndex);
      }
      if (this.#lost !== null && !(error instanceof EngineShutdownError)) {
        return this.#lostResult(evidence, fromIndex ?? 0);
      }
      if (error instanceof EngineShutdownError) {
        // Interruption remains a rejection — it must neither settle as an
        // operational failure nor enter the retry loop — but its record must
        // retain the same fields an already-built failed result would carry.
        const result = failedTurnResult(error, evidence, this.#failureUsageEvent(evidence));
        attachFailedTurnResult(error, this.#withObservedIdentity({
          ...result,
          ...(this.#handle?.launchFailure === undefined ? {} : { diagnostics: {
            ...this.#handle.launchFailure.diagnostics, ...result.diagnostics
          } })
        }));
      }
      if (error instanceof WhitespaceStreamError) {
        if (error instanceof ClaudeHeldWhitespaceStreamError && this.#handle !== null) {
          this.#noteLost({ nativeSession: this.#handle.sessionId,
            reason: "the worker was stopped after streaming only whitespace", observedAt: Date.now() });
        }
        await this.#teardown();
        return failedTurnResult(error, evidence, this.#failureUsageEvent(evidence));
      }
      if (error instanceof ClaudeWorkerError) {
        // Preserve the operational cause and current-turn text on the failed
        // result while retaining the shared loop's bounded retry governance.
        // A served model or effort the transcript already named is evidence
        // too, and so is the usage it recorded: a result-less failure must
        // not un-learn spend the run has already paid for (failures carry
        // their evidence).
        // A refused message can retry unchanged while its session and valve
        // remain available.
        // Other one-shot operational failures end their session. Held-session
        // teardown belongs to close(): redispatch would lose continuity.
        if (this.#multiTurn && !this.#nativeLifeObserved && error instanceof ClaudeFirstLifeTimeoutError) {
          // Nothing ever established this worker. A creating-turn retry
          // must dispatch afresh rather than keep its dead pending opening.
          await this.#teardown();
        } else if (!this.#multiTurn) {
          const keepSession = error instanceof ClaudeValveError && this.#refused !== null && this.#handle !== null &&
            (await this.#controlPlane.poll(this.#handle)).present && await this.#controlPlane.tmuxAvailable();
          if (!keepSession) await this.#teardown();
        }
        return failedTurnResult(error, evidence, this.#failureUsageEvent(evidence));
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    this.#closePromise ??= (async () => {
      this.#closed = true;
      this.#abortController.abort();
      try {
        // Dispatch owns a worker before it returns its handle. Keep the
        // invocation registered, and its shared scopes open, until that
        // attempt has observed cancellation and reclaimed the worker.
        await this.#settlement?.catch(() => undefined);
        await this.#teardown();
      } finally {
        this.#onClose?.(this);
      }
    })();
    await this.#closePromise;
  }

  /**
   * Whether the held worker is gone. A send can beat the watch to a
   * disappearance, so the same three successful absences are confirmed
   * before the valve or the transcript is touched.
   */
  async #foundGone(handle: ClaudeSessionHandle): Promise<boolean> {
    for (let misses = 1; ; misses += 1) {
      this.#checkDeadline();
      const status = await this.#controlPlane.poll(handle);
      this.#assertOpen();
      if (this.#lost !== null) return true;
      if (status.present) return false;
      if (misses === CLAUDE_ROSTER_ABSENCE_BOUND) {
        this.#noteLost({ nativeSession: handle.sessionId, reason: CLAUDE_ROSTER_LOSS_REASON, observedAt: Date.now() });
        return true;
      }
      await this.#pollDelay();
    }
  }

  async #runCompaction(context: EngineAttemptContext, focus: string | undefined): Promise<EngineAttemptResult> {
    this.#assertOpen();
    if (this.#lost !== null) return this.#lostResult();
    this.#beginAttempt();
    const handle = this.#handle;
    if (handle === null || !this.#nativeLifeObserved) {
      return compactionNotMade("no message has reached the claude worker, so there is no conversation to compact");
    }
    let mark: number | null = null;
    try {
      if (this.#pending === null) {
        if (await this.#foundGone(handle)) return this.#lostResult();
        if (this.#pendingCompaction !== null) await this.#followCompaction(handle, this.#pendingCompaction, context);
      } else {
        // An earlier turn settled without this message's reply. That turn is
        // over, so all the message still owes is that the session finish with it.
        this.#pending = { ...this.#pending, answersTurn: false };
        await this.#accountForPending(handle, this.#pending, context).catch((error: unknown) => {
          if (!(error instanceof ClaudeDeliveryError) || this.#pending !== null) throw error;
        });
      }
      this.#refused = null;
      this.#requireValve(await this.#controlPlane.tmuxAvailable());
      const before = await this.#readTranscript(handle, context);
      this.#reportUsage(handle, before.digest, context);
      mark = before.digest.rows.length;
      this.#checkDeadline();
      this.#collectFrom(mark);
      const typed = await this.#controlPlane.steer(handle, focus === undefined ? COMPACT_COMMAND : `${COMPACT_COMMAND} ${focus.trim()}`);
      if (!typed.submitted) throw new ClaudeValveError(`reply valve failed to inject ${COMPACT_COMMAND}: ${typed.reason}`);
      this.#pendingCompaction = mark;
      const { transcript, notMade } = await this.#followCompaction(handle, mark, context);
      const result: EngineAttemptResult = { ...this.#collectedResult(handle, transcript, ""), text: "" };
      return notMade === null ? result : { ...result, attemptFailure: compactionNotMade(notMade).attemptFailure! };
    } catch (error) {
      const evidenceFrom = mark ?? this.#pendingCompaction ?? (this.#pending === null ? null : this.#collectionMark);
      const evidence = error instanceof Error && evidenceFrom !== null ? await this.#tryFailureEvidence(evidenceFrom, context, error) : null;
      if (error instanceof EngineShutdownError) {
        attachFailedTurnResult(error, this.#withObservedIdentity(failedTurnResult(error, evidence, this.#failureUsageEvent(evidence))));
        throw error;
      }
      if (this.#lost !== null) return this.#lostResult(evidence, mark ?? 0);
      if (error instanceof ClaudeWorkerError) return failedTurnResult(error, evidence, this.#failureUsageEvent(evidence));
      throw error;
    }
  }

  /**
   * Follows a `/compact` typed at `mark` until its command has printed how
   * it ended, which it does whether or not it compacted, or the session has
   * come to rest without a word of it. `notMade` says why nothing was.
   */
  async #followCompaction(
    handle: ClaudeSessionHandle, mark: number, observers: AttemptObservers
  ): Promise<{ transcript: FollowedTranscript; notMade: string | null }> {
    let absences = 0;
    let restingPolls = 0;
    for (;;) {
      this.#assertOpen();
      this.#checkDeadline();
      const status = await this.#controlPlane.poll(handle);
      this.#assertOpen();
      const transcript = await this.#readTranscript(handle, observers);
      this.#reportUsage(handle, transcript.digest, observers);
      const made = transcript.digest.compactions.some(({ row }) => row >= mark);
      const printed = commandOutput(transcript.digest.rows, mark);
      restingPolls = status.present && status.status === "idle" ? restingPolls + 1 : 0;
      if (printed !== null || restingPolls >= SETTLED_CONFIRMATION_POLLS) {
        this.#pendingCompaction = null;
        this.#checkDeadline();
        return { transcript, notMade: made ? null
          : printed === null ? "the claude session came to rest, and its transcript shows no compaction" : `Claude Code did not compact the session: ${printed}` };
      }
      absences = status.present ? 0 : absences + 1;
      if (absences >= CLAUDE_ROSTER_ABSENCE_BOUND) {
        this.#noteLost({ nativeSession: handle.sessionId, reason: CLAUDE_ROSTER_LOSS_REASON, observedAt: Date.now() });
        throw new ClaudeWorkerLostError("worker left the roster before completing");
      }
      await this.#pollDelay();
    }
  }

  #noteLost(loss: EngineSessionLoss): void {
    if (!this.#multiTurn || !this.#nativeLifeObserved || this.#closed || this.#lost !== null) return;
    this.#lost = loss;
    this.#lossController.abort();
    try { this.#sessionObserver?.onLost(loss); }
    catch { /* Observability cannot fail a turn or stop the roster watch. */ }
  }

  #lostResult(evidence: FailureEvidence | null = null, fromIndex = 0): EngineAttemptResult {
    const message = this.#lost?.reason ?? "the held Claude worker is gone";
    const error = new ClaudeWorkerLostError(message);
    if (evidence !== null) this.#attachWorkerText(error, evidence, fromIndex);
    return {
      ...failedTurnResult(error, evidence, this.#failureUsageEvent(evidence)),
      attemptFailure: { kind: "session-lost", message }
    };
  }

  async #dispatchAndCollect(
    previousFailure: PreviousAttemptFailure | undefined,
    observers: AttemptObservers
  ): Promise<TurnResult> {
    this.#resolvedModel = null;
    this.#resolvedEffort = null;
    try { observers.onIdentity?.({ resolvedModel: null, resolvedEffort: null }); }
    catch { /* Observability cannot fail dispatch. */ }
    const stripSettings = stripSettingsFor(this.#options);
    const prompt = this.#buildDispatchPrompt(previousFailure);
    // A rejection here is the launch's word that no session holds the
    // prompt, which is what lets the same prompt go to this target again or
    // to the next entry of the call's fallback chain.
    const handle = await this.#controlPlane.dispatch({
      prompt,
      task: this.#turnPrompt,
      appendSystemPrompt: WORKER_STANDING_INSTRUCTIONS,
      name: this.#nextName(),
      cwd: this.#cwd,
      ...(this.#options.model !== undefined ? { model: this.#options.model } : {}),
      ...(this.#options.effort !== undefined ? { effort: this.#options.effort } : {}),
      ...(this.#multiTurn ? { keepAlive: true, lossReady: () => this.#nativeLifeObserved,
        onLost: (loss: EngineSessionLoss) => this.#noteLost(loss) } : {}),
      ...stripSettings,
      ...this.#dispatchedCompaction(),
      ...(this.#options.lean === true ? { lean: true } : {})
    });
    this.#handle = handle;
    // The launch submitted the opening prompt, and like the valve it attests
    // no more than that. From here every failure is this session's own.
    const opening: Submission = {
      message: prompt, turnMessage: this.#buildDispatchPrompt(undefined), mark: 0, what: "the opening prompt", carriesTurn: true
    };
    this.#accept(opening);
    // close() awaits this attempt before tearing the handle down. Its
    // catch takes one evidence read, including when dispatch returns late.
    this.#assertOpen();

    const transcript = await this.#runToCompletion(handle, 0, observers, opening);
    return this.#buildResult(handle, transcript, 0);
  }

  /** The compaction settings the session is dispatched with. A prompt Claude Code would not use is said to be unavailable and left out. */
  #dispatchedCompaction(): Pick<ClaudeDispatchOptions, "compaction"> {
    const { compaction, lean } = this.#options;
    if (compaction === undefined) return {};
    const gap = compaction.prompt === undefined ? null : claudePromptGap(compaction.prompt, lean === true);
    this.#unprovenCompactionPrompt = compaction.prompt !== undefined && gap === null;
    if (gap === null) return { compaction };
    this.#noteCompactionPromptUnused(gap);
    return compaction.atTokens === undefined ? {} : { compaction: { atTokens: compaction.atTokens } };
  }

  #noteCompactionPromptUnused(reason: string): void {
    try { this.#sessionObserver?.onCompactionUnavailable?.("prompt", reason); }
    catch { /* Observability cannot fail a turn. */ }
  }

  /**
   * Put the turn's prompt into the held session and collect its reply. The
   * first submission is the prompt itself; once a submission of it has been
   * accepted without a verified receipt, what goes is the redelivery. A
   * notice of the failure a retry follows, where one is due, comes after either.
   */
  async #sendTurnInSession(
    handle: ClaudeSessionHandle,
    previousFailure: PreviousAttemptFailure | undefined,
    fromIndex: number,
    observers: AttemptObservers
  ): Promise<TurnResult> {
    const turnMessage = this.#turn === "accepted" ? this.#redeliveryMessage() : this.#buildTurnMessage();
    await this.#deliver(handle, {
      ...turnMessageAfter(turnMessage, previousFailure), mark: fromIndex, what: "the follow-up turn", carriesTurn: true
    }, observers);
    const transcript = await this.#runToCompletion(handle, fromIndex, observers);
    return this.#buildResult(handle, transcript, fromIndex);
  }

  /**
   * Session mode has no degraded path: the valve is what keeps a follow-up
   * (or a correction) inside the created session, so its absence fails the
   * turn loudly instead of silently substituting a fresh worker.
   */
  #requireValve(available: boolean): void {
    if (!available) {
      throw new ClaudeValveError(
        "multi-turn worker sessions require the tmux reply valve, which is unavailable"
      );
    }
  }

  async #correctInSession(
    handle: ClaudeSessionHandle,
    previousFailure: PreviousAttemptFailure,
    fromIndex: number,
    observers: AttemptObservers
  ): Promise<TurnResult> {
    this.#collectFrom(fromIndex);
    this.#deliveryFailure = null;
    const message = inSessionCorrection(previousFailure);
    await this.#deliver(handle, { message, mark: fromIndex, what: "the correction", carriesTurn: false }, observers);
    const transcript = await this.#runToCompletion(handle, fromIndex, observers);
    return this.#buildResult(handle, transcript, fromIndex);
  }

  /**
   * The one way a message enters a live session: submit it through the
   * valve, then require its receipt (`#requireReceipt`). The valve did not
   * submit → `ClaudeValveError`: nothing reached the session and nothing is
   * pending. Where that is because Claude Code cleaned the message and held
   * it for review → `ClaudePromptAlteredError`, since sending it again would
   * go the same way.
   */
  async #deliver(handle: ClaudeSessionHandle, submission: Submission, observers: AttemptObservers): Promise<void> {
    if (this.#lost !== null) throw new ClaudeWorkerLostError(this.#lost.reason);
    if (submission.carriesTurn) this.#collectFrom(submission.mark);
    // A message the valve reaches by closing a native prompt says so, since
    // Claude Code answers a tool call held there as though a person had
    // refused it. A leading command cannot take the account in front of it
    // and stay a command, so it goes as written.
    const onInputClosed = submission.onInputClosed ??
      (openingCommand(submission.message) === null ? (closed: string) => closedPromptPreface(closed, submission.message) : undefined);
    const textFor = (closed: string | undefined) =>
      closed !== undefined && onInputClosed !== undefined ? onInputClosed(closed) : submission.message;
    this.#checkDeadline();
    const outcome = await this.#controlPlane.steer(handle, textFor(submission.closedInput), onInputClosed !== undefined ? { onInputClosed } : {});
    // What the valve typed is what the receipt must show. Keep the account
    // after a refusal once Escape was sent, even if the roster still showed
    // the request. A resend that finds it still waiting closes it again.
    const closedInput = outcome.closedInput ?? submission.closedInput;
    if (!outcome.submitted) {
      const altered = outcome.keptText === undefined ? null
        : this.#alteredFailure({ ...submission, message: textFor(closedInput) }, outcome.keptText);
      if (altered !== null) {
        this.#refused = null;
        throw altered;
      }
      this.#refused = closedInput !== undefined ? { ...submission, closedInput } : submission;
      throw new ClaudeValveError(`reply valve failed to inject ${submission.what}: ${outcome.reason}`);
    }
    this.#refused = null;
    const sent = { ...submission, message: textFor(closedInput) };
    this.#accept(sent);
    await this.#requireReceipt(handle, sent, observers);
  }

  /**
   * Record that the session accepted a submission, the moment the launch or
   * the valve says so and before anything can fail: from here the session
   * may be running a turn on it, and nothing else is sent until its receipt
   * has been judged.
   */
  #accept(submission: Submission): void {
    this.#pending = { ...submission, answersTurn: true };
    if (submission.resumes === true) this.#nudgeTexts.add(submission.message);
    if (submission.carriesTurn) {
      // The copy a redelivery repeats is the turn's own text, without any
      // account of a prompt the valve closed on the way or of a failure.
      if (this.#turn === "unsent") {
        this.#acceptedTurnCopy = submission.turnMessage ?? submission.message;
      }
      this.#turn = "accepted";
      this.#turnFrom ??= submission.mark;
      this.#deliveryFailure = null;
      this.#collectFrom(submission.mark);
    }
  }

  /** Open the window an answer is collected from; the message it answers has yet to reach the model. */
  #collectFrom(mark: number): void {
    this.#collectionMark = mark;
    this.#answerMark = 0;
  }

  /** Note where a submission reached the model: what it asks for is written after that. */
  #receivedAt(submission: Submission, at: number): void {
    if (submission.resumes !== true) this.#answerMark = at;
    if (submission.carriesTurn && this.#turnFrom === submission.mark) this.#turnFrom = at;
  }

  /** The session never took this submission in, so where it carried the turn, the turn has yet to begin there. */
  #neverReceived(submission: Submission): void {
    if (submission.carriesTurn && this.#turnFrom === submission.mark) this.#turnFrom = null;
  }

  /** Where the answer itself can start in a window opened at `fromIndex`. */
  #answerFrom(fromIndex: number): number {
    return Math.max(fromIndex, this.#answerMark);
  }

  /** The transcript without what the worker wrote about background tasks an earlier turn started. */
  #ownReplies(digest: TranscriptDigest): TranscriptEntry[] {
    return digest.repliesTo(this.#turnFrom, this.#nudgeTexts);
  }

  /**
   * Whether the transcript holds a settled answer, with no message still
   * waiting to be taken in, no background task of the session outstanding,
   * and nothing still being written about one that ended.
   */
  #answered(digest: TranscriptDigest, fromIndex: number): boolean {
    const answerFrom = this.#answerFrom(fromIndex);
    const replies = this.#ownReplies(digest);
    return this.#queued.length === 0 && (endsInSyntheticReply(replies, answerFrom) ||
      (turnComplete(replies, answerFrom) && sessionAtRest(digest, answerFrom)));
  }

  /**
   * Require an accepted submission's receipt, whichever of the launch and
   * the valve submitted it. Returns when the transcript shows the session
   * holding the message exactly as sent, or shows Claude Code keeping it for
   * the running turn to take in. A queued message is not lost, and only the
   * turn's own limits bound the wait for it, so `#runToCompletion` watches
   * for the rest of its receipt (`#settleQueued`).
   *
   * - The receipt differs → `ClaudeDeliveryError`. The session took a turn
   *   on text nobody sent. In a held session that turn is followed to its
   *   end before the failure is raised: the session must be at a turn
   *   boundary before anything else is sent, and the turn's text and spend
   *   belong on the attempt that started it. A one-shot call is torn down
   *   by its failure, which ends the turn with it.
   * - The receipt differs only by characters Claude Code cleaned out →
   *   `ClaudePromptAlteredError`, once a held session's turn on the cleaned
   *   text has been interrupted, or its time to end has run out.
   * - The receipt is missing at the deadline → `ClaudeDeliveryError`, with
   *   the submission left pending: it may yet land, so the next attempt
   *   reads its receipt again before sending (`#accountForPending`).
   * - The message opened with a command that ran no skill →
   *   `ClaudeCommandNotSkillError`, as soon as the transcript shows it.
   *   Claude Code took the message as that command and nothing of it
   *   reached the model, so nothing is pending.
   */
  async #requireReceipt(handle: ClaudeSessionHandle, submission: Submission, observers: AttemptObservers): Promise<void> {
    const receipt = await this.#awaitReceipt(handle, submission, observers);
    if (receipt.state === "queued") {
      this.#queued.push(submission);
      if (submission.resumes !== true) this.#answerMark = NOT_YET_RECEIVED;
      return;
    }
    await this.#settleReceipt(handle, submission, receipt, observers);
  }

  /**
   * Read the receipts of the queued messages again, oldest first, as Claude
   * Code takes them in that order. One it took off the queue without giving
   * it to the model fails the attempt, and may be sent again.
   */
  async #settleQueued(handle: ClaudeSessionHandle, entries: TranscriptEntry[], observers: AttemptObservers): Promise<void> {
    for (let next = this.#queued[0]; next !== undefined; next = this.#queued[0]) {
      const receipt = this.#receiptOf(entries, next);
      if (receipt.state === "queued") return;
      this.#queued.shift();
      if (receipt.state === "missing") throw this.#untakenFailure(next, "Claude Code dropped it from its queue");
      await this.#settleReceipt(handle, next, receipt, observers);
    }
  }

  /** The failure of a queued message the model never saw. Nothing is left pending, so the next attempt sends it again. */
  #untakenFailure(submission: Submission, how: string): ClaudeDeliveryError {
    if (this.#isPending(submission)) this.#pending = null;
    this.#neverReceived(submission);
    return new ClaudeDeliveryError(
      `${submission.what} was submitted and queued behind the running turn, but ${how} before the worker received it: sent ${textIdentity(submission.message)}`);
  }

  /** Whether `submission` is the one `#pending` holds; a nudge can be queued behind it. */
  #isPending(submission: Submission): boolean {
    return this.#pending !== null && this.#pending.mark === submission.mark && this.#pending.message === submission.message;
  }

  /** The transcript's word on a submission: its receipt, or that the command its turn opens with ran no skill. */
  #receiptOf(entries: TranscriptEntry[], submission: Submission): SubmissionReceipt | CommandNotSkill {
    const ahead = this.#queued.filter(queued => queued !== submission).map(queued => queued.message);
    const receipt = submissionReceipt(entries, submission.mark, submission.message, ahead);
    const command = submission.carriesTurn ? openingCommand(submission.message) : null;
    const ran = receipt.state === "verified" || command === null ? null : unrunCommand(entries, submission.mark, command);
    return ran !== null && command !== null ? { state: "command-not-skill", command, ran } : receipt;
  }

  /** Act on a receipt that has said all it will: return where the message arrived as sent, and throw otherwise. */
  async #settleReceipt(
    handle: ClaudeSessionHandle,
    submission: Submission,
    receipt: Exclude<SubmissionReceipt, { state: "queued" }> | CommandNotSkill,
    observers: AttemptObservers
  ): Promise<void> {
    if (receipt.state === "command-not-skill") {
      this.#pending = null;
      throw new ClaudeCommandNotSkillError(commandNotSkillAccount(submission.what, receipt.command, receipt.ran));
    }
    if (receipt.state === "verified") {
      // A submission of an earlier turn stays pending until its own work has
      // been followed to its end (`#accountForPending`).
      const answersTurn = !this.#isPending(submission) || this.#pending?.answersTurn === true;
      if (this.#isPending(submission) && answersTurn) this.#pending = null;
      this.#receivedAt(submission, receipt.at);
      if (submission.carriesTurn && answersTurn) {
        this.#turn = "verified";
        this.#deliveryFailure = null;
      }
      return;
    }
    const failure = receipt.state === "differing" ? this.#differenceFailure(submission, receipt.received) : new ClaudeDeliveryError(
      `${submission.what} was submitted, but no receipt for it appeared in the transcript within ${this.#receiptTimeoutMs}ms: sent ${textIdentity(submission.message)}`
    );
    if (receipt.state === "differing" && this.#deliveryFailure === null) this.#deliveryFailure = failure;
    // The turn to follow is whatever the session made of the text it got.
    if (receipt.state === "differing" && this.#answerMark === NOT_YET_RECEIVED) this.#answerMark = 0;
    if (receipt.state === "differing" && this.#multiTurn) {
      await this.#endDifferingTurn(handle, submission, failure, observers);
    }
    throw failure;
  }

  /** The failure of a submission the session took as different text. */
  #differenceFailure(submission: Submission, received: string): ClaudeDeliveryError | ClaudePromptAlteredError {
    return this.#alteredFailure(submission, received) ?? new ClaudeDeliveryError(
      `${submission.what} was submitted, but the session received different text: ${differenceAccount(submission.message, received)}`
    );
  }

  /** The failure of a submission Claude Code cleaned, or null when cleaning does not account for the text it made. */
  #alteredFailure(submission: Submission, received: string): ClaudePromptAlteredError | null {
    const account = cleanedPromptAccount({ what: submission.what, sent: submission.message, received, prompt: this.#turnPrompt });
    return account === null ? null : new ClaudePromptAlteredError(account);
  }

  /**
   * Bring a held session to the end of a turn it took on text nobody sent.
   * The turn's work is wanted by no one. Where the call settles on the
   * failure, nothing is gained by waiting, so the turn is interrupted; where
   * a retry follows, or the interruption does not take, it is followed to
   * its end. The submission is accounted for once the session is at rest,
   * with or without a reply. A cleaned message's turn that cannot be brought
   * to rest leaves it pending for the session's next turn to account for,
   * and does not displace the failure that names the character.
   */
  async #endDifferingTurn(
    handle: ClaudeSessionHandle, submission: Submission, failure: ClaudeWorkerError, observers: AttemptObservers
  ): Promise<void> {
    const settles = failure instanceof ClaudePromptAlteredError;
    if (!settles || !await this.#interruptTurn(handle, submission, observers)) {
      try {
        await this.#runToCompletion(handle, this.#collectionMark, observers);
      } catch (error) {
        if (!(error instanceof ClaudeCollectionError)) {
          if (settles && error instanceof ClaudeWorkerError) return;
          throw error;
        }
      }
    }
    this.#pending = null;
  }

  /**
   * Interrupt the turn a held session is running on `submission`, and say
   * whether it ended. Claude Code records an interruption only once the
   * worker has written some of its reply. Before that it writes no row and
   * puts the message back in its prompt, where the next message replaces it
   * (2.1.357), so the roster's word that the session is idle counts too.
   */
  async #interruptTurn(handle: ClaudeSessionHandle, submission: Submission, observers: AttemptObservers): Promise<boolean> {
    if (this.#controlPlane.interrupt === undefined) return false;
    await this.#controlPlane.interrupt(handle);
    const deadline = Date.now() + Math.min(INTERRUPTION_BOUND_MS, this.#receiptTimeoutMs);
    let idlePolls = 0;
    do {
      this.#assertOpen();
      const transcript = await this.#tryReadTranscript(handle, observers);
      if (transcript !== null && (interruptedSince(transcript.digest.rows, submission.mark) ||
        this.#answered(transcript.digest, this.#collectionMark))) return true;
      const status = await this.#controlPlane.poll(handle);
      idlePolls = status.present && status.status === "idle" && status.waitingFor === undefined ? idlePolls + 1 : 0;
      if (idlePolls >= INTERRUPTED_REST_POLLS) return true;
      await this.#pollDelay();
    } while (Date.now() < deadline);
    return false;
  }

  /**
   * Read the submission's receipt until the transcript shows one, or shows
   * that the command the turn's message opens with ran no skill, or the
   * receipt deadline passes with it still missing. A built-in command may be
   * recorded as a user row, which would otherwise read as different text.
   */
  async #awaitReceipt(
    handle: ClaudeSessionHandle,
    submission: Submission,
    observers: AttemptObservers
  ): Promise<SubmissionReceipt | CommandNotSkill> {
    const deadline = Date.now() + this.#receiptTimeoutMs;
    const command = submission.carriesTurn ? openingCommand(submission.message) : null;
    const dialog = this.#commandDialogWatch();
    for (;;) {
      this.#assertOpen();
      this.#checkDeadline();
      const transcript = await this.#tryReadTranscript(handle, observers);
      const receipt: SubmissionReceipt | CommandNotSkill =
        transcript === null ? { state: "missing" } : this.#receiptOf(transcript.digest.rows, submission);
      let status: ClaudeSessionStatus | null = null;
      if (command !== null && receipt.state === "missing") {
        status = await this.#controlPlane.poll(handle);
        const replaced = await this.#commandInReplacingSession(handle, status, command);
        if (replaced !== null) return { state: "command-not-skill", command, ran: replaced };
      }
      // One reading of the clock, taken after the roster has answered,
      // decides this pass: once the receipt deadline has passed, a dialog
      // the roster has just reported open is the command's, whether or not
      // it has yet been seen for the whole grace period, and however long
      // the poll took.
      this.#checkDeadline();
      const expired = Date.now() >= deadline;
      if (command !== null && status !== null &&
        (dialog.held(status) || (expired && status.waitingFor === CLAUDE_COMMAND_DIALOG))) {
        return { state: "command-not-skill", command, ran: "interactive" };
      }
      if (receipt.state !== "missing" || expired) {
        return receipt;
      }
      await this.#pollDelay();
    }
  }

  /**
   * Claude Code's account of `command` in the session that replaced the
   * handle's, when the roster names one: a built-in command that replaces
   * the conversation (`/clear`, measured on Claude Code 2.1.325) records
   * itself in the new session's transcript and never in the handle's, so
   * the handle's transcript shows neither a receipt nor the command.
   */
  async #commandInReplacingSession(handle: ClaudeSessionHandle, status: ClaudeSessionStatus, command: string): Promise<UnrunCommand | null> {
    if (status.sessionId === undefined || status.sessionId === handle.sessionId) return null;
    const replacing = await this.#controlPlane.transcriptPath({ ...handle, sessionId: status.sessionId });
    if (replacing === null) return null;
    try {
      return unrunCommand(await readTranscript(replacing), 0, command);
    } catch {
      // Unreadable now; a later poll reads it again.
      return null;
    }
  }

  /**
   * A watch over roster polls for a command's interactive panel: `held`
   * answers true once polls have reported the session waiting on
   * `CLAUDE_COMMAND_DIALOG` (a fresh session's state reads `blocked`, a
   * held one's after a settled turn `done`) without a break for the grace period (bounded
   * by the receipt deadline). Callers ask only while the session holds no
   * record of the command-led message.
   */
  #commandDialogWatch(): { held: (status: ClaudeSessionStatus) => boolean } {
    const grace = Math.min(CLAUDE_COMMAND_DIALOG_GRACE_MS, this.#receiptTimeoutMs);
    let since: number | null = null;
    return {
      held: (status) => {
        if (status.waitingFor !== CLAUDE_COMMAND_DIALOG) {
          since = null;
          return false;
        }
        since ??= Date.now();
        return Date.now() - since >= grace;
      }
    };
  }

  /**
   * Account for a submission an earlier attempt left pending, before this
   * attempt sends anything: read its receipt again from its own mark.
   *
   * - Still missing → the session took no turn on it. It is dropped, and
   *   the attempt goes on to send (returns null).
   * - Verified, and it answers the turn in progress → it was delivered
   *   after all, only late. Its reply is this attempt's result, and nothing
   *   is sent.
   * - Queued → Claude Code still has it for the running turn to take in. It
   *   is waited for, and then judged as a verified one is.
   * - Anything else — it arrived as different text, or it belongs to a turn
   *   that has already settled — is a turn nobody is waiting on. It is
   *   followed to its end and the attempt fails with its text and spend, so
   *   that one attempt covers one stretch of the transcript.
   *
   * The submission stays pending if following its turn fails, so the next
   * attempt accounts for it again instead of sending on top of it. A session
   * that came to rest without answering it has nothing left to follow, so
   * it is dropped there.
   */
  async #accountForPending(
    handle: ClaudeSessionHandle,
    pending: PendingSubmission,
    observers: AttemptObservers
  ): Promise<TurnResult | null> {
    const seen = await this.#readTranscript(handle, observers);
    const receipt = submissionReceipt(seen.digest.rows, pending.mark, pending.message);
    if (receipt.state === "missing") {
      this.#pending = null;
      this.#neverReceived(pending);
      return null;
    }
    if (receipt.state === "queued") this.#queued.unshift(pending);
    if (receipt.state === "verified") {
      this.#receivedAt(pending, receipt.at);
    } else if (pending.resumes !== true) {
      this.#answerMark = receipt.state === "queued" ? NOT_YET_RECEIVED : 0;
    }
    if (pending.answersTurn) {
      if (pending.carriesTurn && receipt.state === "verified") {
        // Preserve this task receipt before following work that may itself
        // submit a recovery nudge whose receipt arrives only on a retry.
        this.#turn = "verified";
        this.#deliveryFailure = null;
      } else if (receipt.state === "differing" && this.#deliveryFailure === null) {
        this.#deliveryFailure = this.#differenceFailure(pending, receipt.received);
      }
      if (receipt.state === "differing" && this.#deliveryFailure instanceof ClaudePromptAlteredError) {
        await this.#endDifferingTurn(handle, pending, this.#deliveryFailure, observers);
        throw this.#deliveryFailure;
      }
    }
    let transcript: FollowedTranscript;
    try {
      transcript = await this.#runToCompletion(handle, this.#collectionMark, observers);
    } catch (error) {
      if (error instanceof ClaudeCollectionError) this.#pending = null;
      throw error;
    }
    this.#pending = null;
    if (receipt.state !== "differing" && pending.answersTurn && this.#turn === "verified" && this.#deliveryFailure === null) {
      return this.#buildResult(handle, transcript, this.#collectionMark);
    }
    if (pending.answersTurn && this.#deliveryFailure !== null) throw this.#deliveryFailure;
    throw new ClaudeDeliveryError(
      receipt.state === "differing"
        ? `${pending.what} submitted earlier reached the session late and as different text: ${differenceAccount(pending.message, receipt.received)}`
        : `${pending.what} submitted for an earlier turn reached the session after that turn had settled, so its reply answers no turn`
    );
  }

  /**
   * Poll until the worker's turn is complete, returning the transcript at that
   * point. The transcript is the authoritative completion signal and is
   * checked on **every** poll, before the roster state is interpreted: the
   * daemon's `state` is unreliable, and a live process the worker itself
   * spawned can hold the roster at `busy` long after the answer is on disk —
   * gating the transcript read on "not busy" left a finished, schema-valid
   * answer uncollected for 22+ minutes behind a worker-spawned child.
   *
   * Two ways out, and no silent third:
   * - the transcript proves the turn complete (`turnComplete`) → collect;
   * - the daemon stably reports the session settled while the transcript
   *   never satisfies `turnComplete` → after `SETTLED_CONFIRMATION_POLLS`,
   *   throw `ClaudeCollectionError` rather than spin for ever. Deliberately
   *   *not* a collect-on-best-evidence path: a settled daemon beside an
   *   unproven transcript is exactly what a killed worker's partial answer
   *   looks like, and promoting that to a success would hand downstream
   *   stages a truncated answer as if it were the real one. The partial text
   *   rides the failure (the shared catch attaches it), and the bounded
   *   retry re-asks.
   *
   * A turn that ends while a background task the session started is still
   * outstanding (`TranscriptDigest.outstandingTasks`) is an interim message, not
   * the answer: Claude Code backgrounds a long command or a Monitor, lets
   * the model end its turn, and re-invokes it when the task ends. The wait
   * continues for the reply that follows the wake, reported through
   * `onWaiting` and recorded on the result, and it is bounded by the call's
   * deadline — the daemon's idle roster is expected while the session waits
   * for its own notification, so the settled window does not count against
   * it; the session leaving the roster still ends the turn, as it ends any
   * turn. A task that never wakes the session times the attempt out under
   * the ordinary retry rule.
   *
   * The wait covers every task the session started, so a task left running
   * by an attempt or a turn that ran out of time holds the ones after it.
   * Where an earlier turn started the task, the worker's reply to this
   * turn's message is still the answer, and what it writes on that task's
   * wake is not (`TranscriptDigest.repliesTo`).
   *
   * `state: blocked` still drives bounded valve recovery, and a transient
   * roster-query failure reports `present: false` only after
   * `CLAUDE_ROSTER_ABSENCE_BOUND`, so a parking/respawning blip does not kill a
   * live worker.
   */
  async #runToCompletion(
    handle: ClaudeSessionHandle,
    fromIndex: number,
    observers: AttemptObservers,
    /** For a new session: the submission its launch made, whose receipt is required at the session's first life. */
    opening?: Submission
  ): Promise<FollowedTranscript> {
    // No timeoutMs → no poll deadline; wait indefinitely for the worker to settle.
    const startedAt = Date.now();
    const deadline = this.#multiTurn ? this.#attemptDeadline : startedAt + (this.#options.timeoutMs ?? Infinity);
    const firstLifeDeadline = startedAt + this.#firstLifeTimeoutMs;
    const whitespace = new WhitespaceStream(startedAt);
    let observedEntries = fromIndex;
    const observedText = new MessageTexts();
    // Corrections necessarily operate on an existing transcript. The guard is
    // only for a newly dispatched child that never starts writing one.
    let sawLife = fromIndex > 0;
    let absences = 0;
    let settledPolls = 0;
    let evidenceReported = false;
    let outputSeen: { digest: TranscriptDigest | null; row: number } = { digest: null, row: -1 };
    let waitingOn: string | null = null;
    // Read from the transcript, and held across a poll whose read failed: a
    // transiently unreadable transcript must not turn a waiting session
    // into a settled-but-unproven one for the collection error to catch.
    let awaitingTask = false;
    const openingCommandName = opening === undefined ? null : openingCommand(opening.message);
    const openingDialog = this.#commandDialogWatch();

    for (;;) {
      this.#assertOpen();
      this.#checkDeadline();
      const transcript = await this.#tryReadTranscript(handle, observers);
      if (transcript !== null) {
        // First life establishes the worker even while its opening turn
        // is unfinished or its receipt is still being checked.
        this.#nativeLifeObserved = true;
        if (!sawLife && opening !== undefined) {
          // A new session's first life, and the first moment its opening
          // prompt's receipt can be read: nothing the session writes is
          // collected as this turn's until the prompt is shown to have
          // arrived as sent. A session that never writes a transcript has
          // no receipt to fail — it never held the prompt, and that stays
          // the first-life guard's diagnosis below.
          await this.#requireReceipt(handle, opening, observers);
        }
        sawLife = true;
        const { digest } = transcript;
        const { version } = digest;
        if (version !== null && version !== this.#reportedVersion) {
          this.#reportedVersion = version;
          this.#onVersion?.(version);
        }
        this.#reportUsage(handle, digest, observers);
        const wrote = digest.lastAssistantRow >= fromIndex;
        try {
          this.#resolvedModel = digest.model ?? this.#resolvedModel;
          this.#resolvedEffort = digest.effort ?? this.#resolvedEffort;
          observers.onIdentity?.({ resolvedModel: this.#resolvedModel, resolvedEffort: this.#resolvedEffort });
          // Compare assistant rows only: polling an unchanged transcript or a
          // newly persisted user prompt is not continuing worker output.
          if (wrote && (outputSeen.digest !== digest || outputSeen.row !== digest.lastAssistantRow)) {
            outputSeen = { digest, row: digest.lastAssistantRow };
            observers.onOutput?.();
          }
        } catch { /* Observability cannot fail a turn. */ }
        // Evidence means output *the worker produced this turn*: only an
        // assistant entry beyond the high-water mark counts. The transcript's
        // first entry is routinely the persisted user prompt (and a steer
        // injects another), so counting any entry would certify output that
        // never happened. The callback is observability — a throw inside it
        // must never affect the turn.
        if (!evidenceReported && wrote) {
          evidenceReported = true;
          try {
            observers.onLiveEvidence?.();
          } catch {
            // Liveness reporting must never take the turn down with it.
          }
        }
        await this.#settleQueued(handle, digest.rows, observers);
        const answered = this.#answered(digest, fromIndex);
        const outstanding = digest.outstandingTasks;
        // Only a client rejection settles a turn with background work still
        // listed, and it waits on none of it. #buildResult collects the
        // diagnostic.
        if (answered && outstanding.length > 0) return transcript;
        const current = this.#noteWaits(outstanding);
        awaitingTask = current !== null;
        if ((current?.taskId ?? null) !== waitingOn) {
          waitingOn = current?.taskId ?? null;
          try {
            observers.onWaiting?.(current);
          } catch {
            // Same contract as liveness: reporting never affects the turn.
          }
        }
        if (answered) return transcript;
        for (const output of streamOutputSince(digest.rows, observedEntries)) {
          if (output === null) {
            whitespace.observeActivity();
          } else {
            whitespace.observeText(output.text);
            observedText.add(output.message, output.text);
          }
        }
        observedEntries = digest.rows.length;
      }
      if (!sawLife && Date.now() >= firstLifeDeadline) {
        throw this.#firstLifeFailure(handle,
          `Claude worker showed no sign of life within ${this.#firstLifeTimeoutMs}ms (no transcript appeared)`);

      }

      const status = await this.#controlPlane.poll(handle);
      this.#assertOpen();

      if (!status.present) {
        absences += 1;
        if (absences >= CLAUDE_ROSTER_ABSENCE_BOUND) {
          this.#noteLost({ nativeSession: handle.sessionId,
            reason: CLAUDE_ROSTER_LOSS_REASON, observedAt: Date.now() });
          if (!sawLife && opening !== undefined) {
            throw this.#firstLifeFailure(handle, "worker left the roster before writing an opening transcript");
          }
          throw new ClaudeWorkerLostError("worker left the roster before completing");
        }
        await this.#pollDelay();
        continue;
      }
      absences = 0;

      const whitespaceDeadline = whitespace.expiresAt();
      if (Date.now() >= whitespaceDeadline && whitespaceDeadline < deadline) {
        const error = this.#multiTurn ? new ClaudeHeldWhitespaceStreamError() : new WhitespaceStreamError();
        throw attachPartialWorkerText(error, observedText.all);
      }

      if (!sawLife && opening !== undefined && openingCommandName !== null) {
        const replaced = await this.#commandInReplacingSession(handle, status, openingCommandName);
        if (replaced !== null) {
          this.#pending = null;
          throw new ClaudeCommandNotSkillError(commandNotSkillAccount(opening.what, openingCommandName, replaced));
        }
      }

      if (status.state === "blocked") {
        // The native roster can report a question before the opening's
        // transcript is flushed. Its receipt must verify before a nudge
        // can take a later boundary; otherwise the opening acknowledges it.
        if (!sawLife && opening !== undefined) {
          if (openingCommandName !== null && openingDialog.held(status)) {
            this.#pending = null;
            throw new ClaudeCommandNotSkillError(commandNotSkillAccount(opening.what, openingCommandName, "interactive"));
          }
          await this.#pollDelay();
          this.#checkDeadline(deadline);
          continue;
        }
        // The request can settle while the roster poll is in flight. Read
        // again before recovery so a rejection never receives a nudge. A
        // readable transcript is also required to anchor this submission:
        // falling back to the turn's old mark would compare an earlier
        // user row with the nudge.
        const canNudge = this.#nudges < this.#blockedRecoveryBound && (await this.#controlPlane.tmuxAvailable());
        const latest = await this.#readTranscript(handle, observers);
        if (!sawLife && opening !== undefined) {
          await this.#requireReceipt(handle, opening, observers);
        }
        sawLife = true;
        if (this.#answered(latest.digest, fromIndex)) return latest;
        if (!canNudge) {
          throw new ClaudeBlockedError("worker blocked awaiting input beyond the recovery bound");
        }
        this.#nudges += 1;
        const mark = latest.digest.rows.length;
        // A message queued behind the blocked turn is still the one to
        // account for, whatever becomes of the nudge that unblocks it.
        const waiting = this.#queued.length > 0 ? this.#pending : null;
        try {
          await this.#deliver(handle, {
            message: BLOCKED_NUDGE, onInputClosed: closedPromptNudge, mark, what: "the blocked-worker nudge", carriesTurn: false, resumes: true
          }, observers);
        } finally {
          if (waiting !== null) this.#pending = waiting;
        }
        continue;
      }

      // Settled means the daemon itself says generation is over ("idle", or a
      // `state` of done); a failed roster query ("unknown") and an active
      // "busy" both reset the window rather than feed it. A worker with no
      // transcript at all is the first-life guard's diagnosis, not this
      // one's — collection presumes there is something to collect from.
      // A session at rest takes a queued message at once, so one still
      // waiting there is never taken, whatever else the session waits for.
      const queued = this.#queued[0];
      if (sawLife && (!awaitingTask || queued !== undefined) && (status.state === "done" || status.status === "idle")) {
        settledPolls += 1;
        if (settledPolls >= SETTLED_CONFIRMATION_POLLS) {
          if (queued !== undefined) {
            // The session can take the message, and settle on its answer,
            // while the roster is being asked.
            const latest = await this.#tryReadTranscript(handle, observers);
            if (latest !== null && this.#receiptOf(latest.digest.rows, queued).state !== "queued") continue;
            throw this.#untakenFailure(queued, "the session settled");
          }
          throw new ClaudeCollectionError(
            "session settled but its transcript never proved the turn complete"
          );
        }
      } else {
        settledPolls = 0;
      }

      this.#checkDeadline(deadline);
      await this.#pollDelay(whitespaceDeadline - Date.now());
    }
  }

  /**
   * Reconciles the attempt's wait ledger with the tasks currently
   * outstanding: a newly observed task opens a wait, a task no longer
   * outstanding closes its wait. Returns what the worker is waiting on now
   * (the earliest still-open wait), or null.
   */
  #noteWaits(outstanding: readonly { id: string; description: string }[]): BackgroundTaskWaitSnapshot | null {
    const now = new Date();
    const open = new Set(outstanding.map((task) => task.id));
    for (const wait of this.#waits) {
      if (wait.endedAt === null && !open.has(wait.taskId)) {
        wait.endedAt = now.toISOString();
      }
    }
    for (const task of outstanding) {
      if (!this.#waits.some((wait) => wait.taskId === task.id && wait.endedAt === null)) {
        this.#waits.push({ taskId: task.id, description: task.description, observedAt: now.toISOString(), endedAt: null });
      }
    }
    const current = this.#waits.find((wait) => wait.endedAt === null);
    return current === undefined
      ? null
      : { kind: "background-task", taskId: current.taskId, description: current.description, sinceMs: Date.parse(current.observedAt) };
  }

  /** A poll gap that ends early — by rejecting — the moment close() aborts. */
  #pollDelay(maxMs = Infinity): Promise<void> {
    this.#checkDeadline();
    return delay(Math.max(0, Math.min(this.#pollIntervalMs, maxMs, this.#attemptDeadline - Date.now())), AbortSignal.any([this.#abortController.signal, this.#lossController.signal]),
      () => this.#closed || this.#lost === null ? new EngineShutdownError("claude") : new ClaudeWorkerLostError(this.#lost.reason));
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new EngineShutdownError("claude");
    }
  }

  /** Collect only a proven answer to this turn from the pre-teardown read. */
  #collectAtShutdown(evidence: FailureEvidence, fromIndex: number): TurnResult | null {
    const handle = this.#handle;
    const { digest } = evidence.transcript;
    if (handle === null || this.#lost !== null || this.#deliveryFailure !== null) return null;
    const pending = this.#pending;
    if (pending !== null) {
      // Dispatch or valve delivery can return after close started. Text is
      // this turn's only if the native receipt proves the submission arrived
      // as sent, including a recovery nudge still pending at cancellation.
      const receipt = submissionReceipt(digest.rows, pending.mark, pending.message);
      if (!pending.answersTurn || receipt.state !== "verified") return null;
      if (pending.carriesTurn) this.#turn = "verified";
      this.#receivedAt(pending, receipt.at);
      this.#queued = [];
    }
    const answerFrom = this.#answerFrom(fromIndex);
    if (this.#turn !== "verified" || !this.#answered(digest, fromIndex) ||
        endsInSyntheticReply(this.#ownReplies(digest), answerFrom)) return null;
    this.#noteWaits(digest.outstandingTasks);
    this.#pending = null;
    return this.#buildResult(handle, evidence.transcript, fromIndex);
  }

  #firstLifeFailure(handle: ClaudeSessionHandle, message: string): ClaudeWorkerError {
    return handle.launchFailure === undefined
      ? new ClaudeFirstLifeTimeoutError(message)
      : new ClaudeDeliveryError(`${message}; launch cleanup remains unconfirmed: ${handle.launchFailure.message}`);
  }

  #buildResult(handle: ClaudeSessionHandle, transcript: FollowedTranscript, collectionMark: number): TurnResult {
    const { digest } = transcript;
    const fromIndex = this.#answerFrom(collectionMark);
    const replies = this.#ownReplies(digest);
    const text = finalAssistantText(replies, fromIndex) ?? "";
    if (endsInSyntheticReply(replies, fromIndex)) {
      // Claude Code answered in place of a model (an unknown model id, a
      // rejected request): the transcript satisfies `turnComplete`, but the
      // text is the client's diagnostic. Collecting it would archive the
      // error string as the worker's output under a placeholder model —
      // this is a failed turn, and the diagnostic is its cause.
      throw new ClaudeWorkerDiagnosticError(
        text.length > 0 ? text : "the session produced no model reply"
      );
    }
    const resolvedModel = resolvedModelSince(replies, fromIndex);
    // Served effort as the CLI's own transcript reports it, beside the
    // served model — evidence, never the dispatched flag, so a clamped or
    // silently defaulted dispatch is visible in the record as what ran.
    const resolvedEffort = effortSince(replies, fromIndex);
    return {
      ...this.#collectedResult(handle, transcript, text, transcriptPartial(digest, replies, fromIndex)),
      ...(resolvedModel !== null ? { resolvedModel } : {}),
      ...(resolvedEffort !== null ? { resolvedEffort } : {})
    };
  }

  /** What an attempt that ran to its end leaves: its text, its spend and the transcript. */
  #collectedResult(handle: ClaudeSessionHandle, { digest, content }: FollowedTranscript, text: string, partial = false): TurnResult {
    const usage = this.#unaccountedUsage(handle, digest);
    this.#reportUsage(handle, digest);
    const usageEvent = this.#usageEvent(handle, usage, usage);
    return {
      text,
      ...(this.#waits.length > 0 ? { backgroundWaits: this.#waits.map((wait) => ({ ...wait })) } : {}),
      deltaText: text,
      durationMs: null,
      firstDeltaMs: null,
      items: {},
      tokenUsageEvents: usageEvent === null ? [] : [usageEvent],
      diagnostics: { ...handle.launchFailure?.diagnostics, worktrees: digest.enteredWorktrees },
      transcripts: [
        {
          filename: CLAUDE_TRANSCRIPT.filename,
          format: "jsonl",
          source: CLAUDE_TRANSCRIPT.source,
          sessionId: handle.sessionId,
          content,
          ...(partial ? { partial: true } : {})
        }
      ]
    };
  }

  async #readTranscript(handle: ClaudeSessionHandle, observers?: AttemptObservers): Promise<FollowedTranscript> {
    const path = await this.#controlPlane.transcriptPath(handle);
    if (path === null) {
      throw new ClaudeTranscriptError(`no transcript found for session ${handle.sessionId}`);
    }
    const transcript = await this.#follower.look(path);
    try {
      observers?.onTranscriptPath?.(path);
    } catch {
      // Observability must never change the turn's outcome.
    }
    return transcript;
  }

  /** Like #readTranscript, but a not-yet-present transcript is `null` (still working), not an error. */
  async #tryReadTranscript(handle: ClaudeSessionHandle, observers?: AttemptObservers): Promise<FollowedTranscript | null> {
    try {
      return await this.#readTranscript(handle, observers);
    } catch (error) {
      if (error instanceof ClaudeTranscriptError) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Everything a dying turn can still learn from the transcript the engine
   * already has, in one read: the served model, the usage accumulated up to
   * the failure, and the transcript itself. Best-effort — an unreadable or
   * absent transcript is `null`, and nothing here polls or retries.
   */
  async #tryFailureEvidence(collectionMark: number, observers: AttemptObservers, error: Error): Promise<FailureEvidence | null> {
    let handle: Pick<ClaudeSessionHandle, "sessionId"> | null = this.#handle;
    let transcript: FollowedTranscript | null;
    if (this.#handle === null) {
      // A rejected opening can already have native output. The control plane
      // snapshots it before teardown, even though dispatch returned no handle.
      const retained = failedTurnResultOf(error)?.transcripts?.find(item => item.source === CLAUDE_TRANSCRIPT.source);
      if (retained?.sessionId === undefined || typeof retained.content !== "string") return null;
      handle = { sessionId: retained.sessionId };
      transcript = { content: retained.content, digest: new TranscriptDigest(parseTranscriptText(retained.content)) };
    } else {
      transcript = await this.#tryReadTranscript(this.#handle, observers);
      if (transcript !== null) this.#reportContext(this.#handle, transcript.digest, observers);
    }
    // Delivery itself can exhaust the deadline. The final read may be the
    // first receipt, and text before the worker took the message is earlier work.
    const pending = this.#queued[0] ?? this.#pending;
    if (error instanceof ClaudePollTimeoutError && pending !== null) {
      const receipt = transcript === null ? null : this.#receiptOf(transcript.digest.rows, pending);
      if (receipt?.state === "verified") this.#receivedAt(pending, receipt.at);
      else if (receipt?.state === "queued" || (receipt === null && this.#queued.length > 0)) {
        if (!pending.resumes) this.#answerMark = NOT_YET_RECEIVED;
        error.message += `, and ${pending.what} was still queued behind its running turn`;
      }
    }
    if (handle === null || transcript === null) return null;
    const fromIndex = this.#answerFrom(collectionMark);
    const replies = this.#ownReplies(transcript.digest);
    return {
      handle,
      transcript,
      partial: transcriptPartial(transcript.digest, replies, fromIndex),
      resolvedModel: resolvedModelSince(replies, fromIndex),
      resolvedEffort: effortSince(replies, fromIndex),
      usage: this.#unaccountedUsage(handle, transcript.digest),
      apiError: apiErrorSince(replies, fromIndex),
      backgroundWaits: this.#waits.map((wait) => ({ ...wait }))
    };
  }

  /** The failed turn's spend, as the same event shape the success path emits. */
  #failureUsageEvent(evidence: FailureEvidence | null): TokenUsageEvent | null {
    if (evidence === null) {
      return null;
    }
    return this.#usageEvent(evidence.handle, evidence.usage, evidence.usage);
  }

  #attachWorkerText(error: Error, evidence: FailureEvidence, collectionMark: number): void {
    const fromIndex = this.#answerFrom(collectionMark);
    const replies = this.#ownReplies(evidence.transcript.digest);
    if (endsInSyntheticReply(replies, fromIndex)) {
      // Claude Code composed the last reply itself, so the text on the
      // transcript is its diagnostic and not the worker's. It reaches the
      // record as the failure's message; carrying it here as well would put
      // an error string in the slot a consumer reads as model output.
      return;
    }
    const text = finalAssistantText(replies, fromIndex);
    if (text !== null) {
      attachPartialWorkerText(error, text);
    }
  }

  /**
   * A pending submission may be read again from an older entry mark after a
   * failed attempt. Count only growth beyond the session total that earlier
   * attempts already covered, while retaining new API calls in the same work.
   */
  #unaccountedUsage(handle: Pick<ClaudeSessionHandle, "sessionId">, digest: TranscriptDigest): TokenUsageBreakdown {
    const total = digest.usage;
    this.#usageAtSettlement = { sessionId: handle.sessionId, total };
    return subtractUsage(total, this.#settledUsage.get(handle.sessionId) ?? null);
  }

  /**
   * Feed transcript-derived usage through the same event shape Codex emits.
   * The adapter registration labels it as Claude before the runtime records
   * it, so budget accounting never has to infer engine from the payload.
   *
   * `TranscriptDigest.usage` counts each API call once and sums every figure across the
   * turn's calls, so the derived total only grows as the transcript grows;
   * the delta reported here is the plain difference from the last report,
   * and the archived event's `total` is the same figure the agent record's
   * usage summarises — budget and archive read one arithmetic.
   */
  #reportUsage(handle: ClaudeSessionHandle, digest: TranscriptDigest, observers?: AttemptObservers): void {
    if (observers !== undefined) this.#reportContext(handle, digest, observers);
    const total = this.#unaccountedUsage(handle, digest);
    const last = subtractUsage(total, this.#reportedUsage);
    if (last.totalTokens === 0 && last.unreadable === undefined) {
      return;
    }
    this.#reportedUsage = total;
    const event = this.#usageEvent(handle, last, total);
    if (event === null) {
      return;
    }
    try { observers?.onUsage?.(event); } catch { /* Observability cannot fail a turn. */ }
    this.#onEvent?.({
      method: "thread/tokenUsage/updated",
      params: event.raw,
      receivedAt: Date.now()
    });
  }

  /** A poll or the final failure read can reveal the same rows. Publish each observation once. */
  #reportContext(handle: ClaudeSessionHandle, digest: TranscriptDigest, observers: AttemptObservers): void {
    const { contextTokens, contextRow, compactions } = digest;
    for (const { trigger, tokensBefore } of compactions.slice(this.#compactionsReported)) {
      this.#judgeCompactionPrompt(handle);
      try { observers.onCompacted?.({ nativeSession: handle.sessionId, tokensBefore, tokensAfter: null, ...(trigger === undefined ? {} : { trigger }) }); }
      catch { /* Observability cannot fail a turn. */ }
    }
    this.#compactionsReported = compactions.length;
    if (contextTokens !== null && contextRow > this.#contextReportedAt) {
      this.#contextReportedAt = contextRow;
      try { observers.onContext?.({ tokens: contextTokens, window: null }); } catch { /* Observability cannot fail a turn. */ }
    }
  }

  /**
   * Finds out, at the session's first compaction, whether its prompt went
   * into it. Claude Code runs no hook where the operator's or the
   * organisation's settings turn hooks off, and says nothing of it.
   */
  #judgeCompactionPrompt(handle: ClaudeSessionHandle): void {
    if (!this.#unprovenCompactionPrompt) return;
    this.#unprovenCompactionPrompt = false;
    this.#promptJudgement = (this.#controlPlane.compactionPromptRead?.(handle) ?? Promise.resolve(false)).then((read) => {
      if (!read) this.#noteCompactionPromptUnused("Claude Code compacted the session without running the hook that hands it over, as it does where its settings turn hooks off");
    });
  }

  #usageEvent(
    handle: Pick<ClaudeSessionHandle, "sessionId">,
    last: TokenUsageBreakdown,
    total: TokenUsageBreakdown
  ): TokenUsageEvent | null {
    if (total.totalTokens === 0) {
      return null;
    }
    this.#budgetEventCounter += 1;
    const event = {
      threadId: handle.sessionId,
      turnId: `${handle.sessionId}:claude-${this.#budgetEventCounter}`,
      last,
      total,
      raw: {
        threadId: handle.sessionId,
        turnId: `${handle.sessionId}:claude-${this.#budgetEventCounter}`,
        tokenUsage: { last, total }
      }
    };
    return event;
  }

  async #teardown(): Promise<void> {
    const handle = this.#handle;
    this.#handle = null;
    this.#follower = new ClaudeTranscriptFollower();
    this.#compactionsReported = 0;
    this.#contextReportedAt = -1;
    this.#pendingCompaction = null;
    this.#nativeLifeObserved = false;
    // A stopped session runs nothing, so nothing submitted to it is pending,
    // and the turn's prompt is in no session: the next launch submits it anew.
    this.#pending = null;
    this.#refused = null;
    this.#turn = "unsent";
    this.#turnFrom = null;
    this.#nudgeTexts.clear();
    this.#deliveryFailure = null;
    this.#queued = [];
    this.#collectFrom(0);
    if (handle === null) {
      return;
    }
    try {
      await this.#controlPlane.stop(handle);
    } catch {
      // Teardown is best-effort; never let it mask the turn's real outcome.
    }
  }

  /**
   * A dispatch's opening message. It begins with the task, so a task whose
   * first word is `/<skill>` runs that skill exactly as an operator's typed
   * message would, unless the worker is stripped of skills; the standing instructions are appended to Claude Code's
   * default system prompt at launch (`WORKER_STANDING_INSTRUCTIONS`), and the turn's
   * schema contract and any notice of a previous attempt follow the task.
   */
  #buildDispatchPrompt(previousFailure: PreviousAttemptFailure | undefined): string {
    const after: string[] = [];
    if (this.#turnSchema !== undefined) after.push(schemaContract(this.#turnSchema, "opening"));
    const notice = previousFailureNotice(previousFailure);
    if (notice !== null) after.push(notice);
    // Native submission trims the message at both ends. A task ending in
    // whitespace keeps it by having a line follow it: the turn's contract
    // when there is one, otherwise a closing line saying where the task
    // ends, so the task still opens the message. The task goes framed when
    // it is empty or its own leading whitespace would be trimmed, and for a
    // worker stripped of skills, whose opening never expands a leading
    // `/<skill>` through native command handling.
    const task = this.#turnPrompt;
    const framed = task === "" || task.trimStart() !== task || this.#options.strip?.includes("skills") === true;
    if (!framed && after.length === 0 && task.trimEnd() !== task) after.push(CLAUDE_TASK_END_LINE);
    const opening = framed ? this.#framedTask() : task;
    return after.length === 0 ? opening : [opening, "", ...after].join("\n");
  }

  #framedTask(): string {
    // The closing tag keeps the caller's trailing whitespace inside the
    // message: native submission trims the message's end. Choose a tag name
    // absent from the task so even literal boundary examples remain intact.
    let tagIndex = 0;
    while (this.#turnPrompt.includes(`ensemble_task_${tagIndex}`)) tagIndex += 1;
    const taskTag = `ensemble_task_${tagIndex}`;
    return [
      `Carry out the task enclosed by <${taskTag}> and </${taskTag}>. The tags mark its boundaries.`,
      `<${taskTag}>${this.#turnPrompt}</${taskTag}>`
    ].join("\n");
  }

  /**
   * A follow-up turn's valve message: the session's system prompt already
   * holds the standing instructions, so the message carries only what this
   * turn adds — its schema contract, when it has one, and its task.
   */
  #buildTurnMessage(): string {
    // Keep native command handling for tasks with no boundary whitespace.
    // Otherwise use the opening's literal boundary so native trimming is inert.
    const task = this.#turnPrompt.trim() === this.#turnPrompt ? this.#turnPrompt : this.#framedTask();
    return laterTurnPrompt({ task, ...(this.#turnSchema !== undefined ? { schema: this.#turnSchema } : {}) });
  }

  /**
   * The turn's prompt again, for a session that accepted a submission of it
   * no receipt verified. It says what happened first, so a worker that
   * acted on an altered copy knows which copy stands, and one that received
   * nothing loses nothing. What it repeats is the copy the session first
   * accepted, so a session whose opening prompt never arrived still receives
   * everything its launch carried. The preface makes it a correction like
   * every other retry message: a leading `/command` in the prompt is not
   * expanded a second time.
   */
  #redeliveryMessage(): string {
    return [
      "An earlier copy of the message below was submitted to you but did not arrive as sent: it reached you altered, or not at all. " +
        "This copy replaces it. Treat the earlier copy as void, keep any work you have already done that this message also asks for, and answer this message.",
      "",
      this.#acceptedTurnCopy
    ].join("\n");
  }

  #nextName(): string {
    dispatchCounter += 1;
    return `${this.#namePrefix}-${dispatchCounter}-${randomUUID().slice(0, 8)}`;
  }
}

/**
 * A turn's message for an attempt that follows `failure`: the turn first, so
 * a task that opens with a command stays one, then the notice of the failure
 * where the worker is given one.
 */
function turnMessageAfter(turnMessage: string, failure: PreviousAttemptFailure | undefined): { message: string; turnMessage: string } {
  const notice = previousFailureNotice(failure);
  return { message: notice === null ? turnMessage : `${turnMessage}\n\n${notice}`, turnMessage };
}

/** Claude Code's own command that compacts a session. Text after it is what the summary should keep. */
const COMPACT_COMMAND = "/compact";

/**
 * The nudge to a blocked worker the valve reached without closing anything:
 * the worker is told only to carry on without asking.
 */
const BLOCKED_NUDGE =
  "You appear to be waiting for input. " +
  "Proceed autonomously without asking — make a reasonable decision, complete the task, and output your final answer.";

/**
 * What a worker is told of a native prompt the valve closed on its way in.
 * Claude Code answers a tool call held at a closed prompt as though a person
 * had refused it, so the account says who closed it and why, and that
 * nobody refused, and the worker does not report a refusal nobody made.
 */
function closedPromptAccount(closedInput: string): string {
  return `Ensemble closed a prompt you were waiting on (Claude Code reported it as waiting for: ${closedInput}), ` +
    "because nobody is present to answer prompts in this session. " +
    "Nobody refused the action: a tool result saying the user doesn't want to proceed came from that close, not from a person.";
}

/** The nudge to a worker whose native prompt the valve closed on its way in. */
function closedPromptNudge(closedInput: string): string {
  return `${closedPromptAccount(closedInput)} ` +
    "Carry on without asking: reach what you need another way where you can, make a reasonable decision where you must, and output your final answer.";
}

/** Any other message the valve delivers by closing a native prompt: the account first, then the message as written. */
function closedPromptPreface(closedInput: string, message: string): string {
  return `${closedPromptAccount(closedInput)}\n\n${message}`;
}

/**
 * A failed turn carries the evidence the engine already held when it died:
 * the served model and effort, the spend the transcript proves, and the
 * transcript itself. All of it rides fields `TurnResult` already has — a
 * failure that published nothing would make the durable record contradict
 * the live run, which is the one place a budget or audit consumer reads.
 */
function failedTurnResult(
  error: ClaudeWorkerError | WhitespaceStreamError,
  evidence: FailureEvidence | null,
  usageEvent: TokenUsageEvent | null
): EngineAttemptResult {
  const text = partialWorkerTextOf(error) ?? "";
  const resolvedModel = evidence?.resolvedModel ?? null;
  const resolvedEffort = evidence?.resolvedEffort ?? null;
  const backgroundWaits = evidence?.backgroundWaits ?? [];
  return {
    ...failedTurnResultOf(error),
    text,
    ...(resolvedModel !== null ? { resolvedModel } : {}),
    ...(resolvedEffort !== null ? { resolvedEffort } : {}),
    ...(backgroundWaits.length > 0 ? { backgroundWaits } : {}),
    attemptFailure: claudeAttemptFailure(error),
    deltaText: text,
    durationMs: null,
    firstDeltaMs: null,
    items: {},
    tokenUsageEvents: usageEvent === null ? [] : [usageEvent],
    // The refusal's structured account rides the attempt as diagnostics,
    // where the failure classifier reads it: a 429's status and code are
    // the engine's own word, which the diagnostic prose is not.
    ...(evidence !== null ? { diagnostics: {
      ...failedTurnResultOf(error)?.diagnostics,
      ...(evidence.apiError !== null ? { apiError: evidence.apiError } : {}),
      worktrees: evidence.transcript.digest.enteredWorktrees
    } } : {}),
    ...(evidence === null
      ? {}
      : {
          transcripts: [
            {
              filename: CLAUDE_TRANSCRIPT.filename,
              format: "jsonl" as const,
              source: CLAUDE_TRANSCRIPT.source,
              sessionId: evidence.handle.sessionId,
              content: evidence.transcript.content,
              partial: evidence.partial
            }
          ]
        })
  };
}

/** Whether the session has nothing more to write: its last reply at or after `from` is over, and no background task is still to wake it. */
function sessionAtRest(digest: TranscriptDigest, from: number): boolean {
  return (turnComplete(digest.rows, from) || endsInSyntheticReply(digest.rows, from)) && digest.outstandingTasks.length === 0;
}

/**
 * Whether a turn's transcript stops short of the turn's end: nothing shows
 * the turn over, a background task was still to wake the session, Claude
 * Code wrote the turn's last reply in the model's place, or the model's own
 * was cut short. `replies` is the transcript as `TranscriptDigest.repliesTo` gives it.
 */
function transcriptPartial(digest: TranscriptDigest, replies: TranscriptEntry[], from: number): boolean {
  return !turnComplete(replies, from) || !finishedReply(replies, from) || endsInSyntheticReply(replies, from) || !sessionAtRest(digest, from);
}

/** What one best-effort pre-teardown transcript read yields a dying turn. */
interface FailureEvidence {
  handle: Pick<ClaudeSessionHandle, "sessionId">;
  transcript: FollowedTranscript;
  /** Whether the turn ended before the model finished it (`transcriptPartial`). */
  partial: boolean;
  resolvedModel: string | null;
  resolvedEffort: string | null;
  usage: TokenUsageBreakdown;
  /** The API refusal the synthetic reply annotated, when it did; evidence for classifying the failure. */
  apiError: TranscriptApiError | null;
  /** The background tasks the dying attempt waited on — an open wait names the task that never woke it. */
  backgroundWaits: BackgroundTaskWait[];
}

/** The per-attempt observers the runtime hands an attempt (`EngineAttemptContext`'s callbacks). */
type AttemptObservers = Pick<EngineAttemptContext, "onLiveEvidence" | "onWaiting" | "onTranscriptPath" | "onOutput" | "onIdentity" | "onUsage" | "onContext" | "onCompacted">;


function claudeAttemptFailure(error: ClaudeWorkerError | WhitespaceStreamError): EngineAttemptFailure {
  if (error instanceof WhitespaceStreamError) {
    return { kind: error instanceof ClaudeHeldWhitespaceStreamError
      ? "ClaudeHeldWhitespaceStreamError" : "WhitespaceStreamError", message: error.message };
  }
  if (error instanceof ClaudeWorkerLostError) {
    return { kind: "claude-worker-lost", message: error.message };
  }
  if (error instanceof ClaudeFirstLifeTimeoutError) {
    return { kind: "claude-first-life-timeout", message: error.message };
  }
  if (error instanceof ClaudeRegistrationTimeoutError) {
    return { kind: "claude-registration-timeout", message: error.message };
  }
  if (error instanceof ClaudePromptEditorError) {
    return { kind: "claude-prompt-editor", message: error.message };
  }
  if (error instanceof ClaudeBlockedError) {
    return { kind: "claude-blocked", message: error.message };
  }
  if (error instanceof ClaudeValveError) {
    return { kind: "claude-valve-error", message: error.message };
  }
  if (error instanceof ClaudeDeliveryError) {
    return { kind: "claude-delivery-error", message: error.message };
  }
  if (error instanceof ClaudeCommandNotSkillError) {
    return { kind: "claude-command-not-skill", message: error.message };
  }
  if (error instanceof ClaudePromptAlteredError) {
    return { kind: "claude-prompt-altered", message: error.message };
  }
  if (error instanceof ClaudePollTimeoutError) {
    return { kind: "claude-poll-timeout", message: error.message };
  }
  if (error instanceof ClaudeTranscriptError) {
    return { kind: "claude-transcript-error", message: error.message };
  }
  if (error instanceof ClaudeCollectionError) {
    return { kind: "claude-collection-error", message: error.message };
  }
  if (error instanceof ClaudeWorkerDiagnosticError) {
    return { kind: "claude-worker-diagnostic", message: error.message };
  }
  // No concrete member reaches here today — a refused dispatch is
  // `ClaudeDispatchError`, on the pre-spawn side, rethrown rather than
  // degraded. The arm keeps the mapping total for a member added without
  // its own kind, and its `rule: null` classification says so in the archive.
  return { kind: "claude-worker-error", message: error.message };
}

/** A turn's opening command that Claude Code ran no skill for (`unrunCommand`). */
interface CommandNotSkill {
  state: "command-not-skill";
  command: string;
  ran: UnrunCommand;
}

/**
 * How an opening command ran no skill: `unknown` and `built-in` as the
 * transcript shows them (`unrunCommand`), and `interactive` for a built-in
 * command that opened a panel, which writes nothing to the transcript and
 * leaves the session blocked on `CLAUDE_COMMAND_DIALOG`.
 */
type UnrunCommand = "unknown" | "built-in" | "interactive";

/**
 * What the roster reports a session waiting for while a command's
 * interactive panel is open (Claude Code 2.1.325: `/help`, `/login`,
 * `/status`). No model turn can raise a dialog before the session records
 * the message it is answering, so a session blocked on one with no record
 * of a command-led message is blocked on that command's panel.
 */
const CLAUDE_COMMAND_DIALOG = "dialog open";

/**
 * How long a session must stay blocked on a dialog, with no record of its
 * command-led message, before the dialog is taken as the command's panel:
 * the roster can report a block before the transcript is flushed.
 */
const CLAUDE_COMMAND_DIALOG_GRACE_MS = 5_000;

/**
 * The failure account for a message whose opening command ran no skill. It
 * names the command and says no skill by that name ran; the likeliest cause
 * of an unknown name is a skill missing where the worker runs.
 */
function commandNotSkillAccount(what: string, command: string, ran: UnrunCommand): string {
  const cause = ran === "unknown"
    ? `Claude Code knows no skill or command named ${command} where the worker runs, so the message never reached the model. ` +
      "A skill named this way must be installed for the worker's Claude Code; a lean worker loads none of the operator's installed skills"
    : ran === "built-in"
      ? `${command} is one of Claude Code's built-in commands, which it ran in place of a model turn, so the message never reached the model`
      : `${command} is one of Claude Code's built-in commands, which opened an interactive panel in place of a model turn, so the message never reached the model`;
  return `${what} opens with ${command}, which Claude Code took as a command, and no skill named ${command} ran: ${cause}. ` +
    "To send text that begins with a slash, put something before it";
}

/**
 * A text named by size and digest, for a failure account: enough to tell
 * two texts apart and to match one against a transcript, without copying a
 * prompt of any length into an error message.
 */
function textIdentity(text: string): string {
  return `${Buffer.byteLength(text, "utf8")} UTF-8 bytes, sha256 ${createHash("sha256").update(text).digest("hex")}`;
}

function differenceAccount(sent: string, received: string): string {
  return `sent ${textIdentity(sent)}; received ${textIdentity(received)}`;
}

function delay(ms: number, signal: AbortSignal, abortError: () => Error): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timeout);
      reject(abortError());
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
