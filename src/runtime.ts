import { CANONICAL_EFFORT_DOMAIN, resolveEffort, resolveEffortAhead, isCanonicalEffort, assertEffortSection, effortPolicyKeys } from "./effort-resolution.js";
import type { EffortPolicy, EffortResolution, EffortTarget } from "./effort-resolution.js";
import { randomUUID } from "node:crypto";

import { isConfiguredEngine, validateMachineFallback, validateNamedTargetBindings } from "./ambient-settings.js";
import { AgentPlacementManager, resolveAgentCwd } from "./agent-placement.js";
import { AdmissionController } from "./admission.js";
import { TokenBudget, tokenUsageEventFromParams } from "./budget.js";
import { assertValidStripOption, effectiveStrip, judgeStrip } from "./capability-stripping.js";
import { effectiveLean, resolveLeanStart } from "./lean-start.js";
import { capturedAgyTranscript } from "./agy-history.js";
import { LIVE_TRANSCRIPTS } from "./live-transcript.js";
import { unestablishedStopsOf } from "./contained-command.js";
import { isTimeoutFailureKind, runEndingFailureKind } from "./cost-rollup.js";
import { tallyAttempts } from "./attempt-tally.js";
import { classifyAttemptFailure, diagnoseAttemptFailure, failedToolOf, settlesWithoutRetry } from "./failure-classification.js";
import { remapFallbackFor } from "./dispatch-remap.js";
import type { DispatchRemap, RemapMatch } from "./dispatch-remap.js";
import { selectFallback } from "./fallback-source.js";
import { withOptionOverrides } from "./option-overrides.js";
import { declaredModelFor, isNamedTargetBound, namedTargetResolutionOf, resolveNamedTarget, settleChain, withTargetChain } from "./named-targets.js";
import { modelFamilyOf, singleFamilyOf } from "./model-family.js";
import type { FamilyJudgedTarget, ModelFamilyAssignments, SingleFamilyJudgement } from "./model-family.js";
import type { NamedTargetResolution, NamedTargets, SettledChainEntry } from "./named-targets.js";

import type { PreparedStrip } from "./capability-stripping.js";
import { COMPACTION_OPTIONS, ENGINE_SUPPORT } from "./engine-capabilities.js";
import type { UnhonouredOption } from "./engine-capabilities.js";
import type { FallbackEntryLeftOut, MachineFallback, SelectedFallback } from "./fallback-source.js";
import { compactionGap } from "./compaction.js";
import type { CompactionControl, CompactionSettings } from "./compaction.js";
import { harnessVersion } from "./harness-version.js";
import {
  assertDeclaredOpenCodeVariant,
  assertValidAgentOptions,
  assertValidCompactionFocus,
  assertValidSessionTurnOptions,
  assertValidWorkerSessionOptions,
  requireRegisteredOpenCodeModel,
  snapshotAgentCwd
} from "./engine-option-validation.js";
import {
  AgentPromptRejectedError,
  appServerDiagnosticOf,
  AppServerExitedError,
  attachAgentIdentity,
  BudgetExceededError,
  CapabilityStripUnsupportedError,
  describeError,
  EngineShutdownError,
  failedTurnResultOf,
  FallbackTargetRejectedError,
  firstDeltaMsOf,
  HoldRejectedError,
  InvalidAgentOptionValueError,
  isEffortRefusal,
  isRunEnding,
  LeanStartUnsupportedError,
  markRunEnding,
  markUndispatched,
  MissingEngineError,
  MultiTurnUnsupportedError,
  OpenCodeModelRequiredError,
  partialTranscriptOf,
  partialWorkerTextOf,
  PreSpawnAuthorError,
  SessionBusyError,
  SessionClosedError,
  attachFailedTurnResult,
  SubstrateRefusedError,
  TallyRejectedError,
  TurnTimeoutError,
  UnknownEngineError,
  wasUndispatched,
  workerExitStatusOf,
  WorktreeCreationError
} from "./errors.js";
import { HoldManager, defaultHoldsDirectory, resolveHoldScope } from "./holds.js";
import { agentRecordFile, boundedEvidence, boundedFailure, presentOperationalError } from "./operator-diagnosis.js";
import { RunProgress, workerDisposition } from "./progress.js";
import { withoutTranscriptContent } from "./run-record.js";
import { EngineResourceGate } from "./resource-preflight.js";

import type { HoldDecision } from "./holds.js";
import {
  ClaudeEngineAdapter,
  CodexEngineAdapter,
  EngineRegistry,
  OpenCodeEngineAdapter,
  createDefaultEngineRegistry,
  defaultCodexConcurrency
} from "./engines.js";
import { assertCompilableSchema, selectLastValidJsonFromText } from "./schema.js";

import type { OpenCodeModelRegistry } from "./opencode-model-registry.js";

import type {
  AgentOptions,
  AgentRequest,
  Budget,
  ContextOccupancy,
  DispatchLookup,
  DispatchTarget,
  EngineBudgetCeilings,
  EngineConcurrencyCaps,
  EngineName,
  EngineWorkerEnvironment,
  FallbackTarget,
  IdentifiedAgentResult,
  JsonObject,
  JsonSchema,
  RuntimeEvent,
  RuntimeOptions,
  RuntimeTransport,
  SessionTurnOptions,
  TurnResult,
  TokenUsageEvent,
  LiteralWorkerSessionOptions,
  WorkerSessionOptions
} from "./types.js";
import type {
  EngineAdapter,
  EngineAttemptFailure,
  EngineAttemptContext,
  PreviousAttemptFailure,
  EngineAttemptResult,
  EngineInvocation,
  EngineSessionLoss,
  EngineTurnOptions,
  EngineWorkerSession
} from "./engines.js";
import type { AgentPlacement } from "./agent-placement.js";
import type { StrippableCapability } from "./capability-stripping.js";
import type { AttemptFailureEvidence, FailureClassification } from "./failure-classification.js";
import type {
  ChainDecision,
  RunRecordWriter,
  RuntimeAgentAttemptRecord,
  RuntimeAgentRecord,
  SessionEventRecord,
  TerminalErrorRecord
} from "./run-record.js";
import { unknownWorktreeRecord } from "./worktree-isolation.js";
import { assertAgyPromptFits } from "./agy-engine.js";
import { assertZCodePromptFits } from "./zcode-engine.js";
import { declaredCredentials } from "./worker-variables.js";
import { parseZCodeModel } from "./zcode-model.js";
import type { IsolatedWorktreeRecord, RunWorktree, WorktreeAttempt, WorktreeAttribution, WorktreeIsolationManager } from "./worktree-isolation.js";

/**
 * Refuses before spawn a call the target's engine cannot be given: zcode
 * and agy bound one message, and send a task past the bound as a file, so
 * only a schema too long for the bound on its own is refused.
 */
function assertPromptFits(engine: EngineName, prompt: string, schema: JsonSchema | undefined): void {
  if (engine === "zcode") assertZCodePromptFits(prompt, schema);
  if (engine === "agy") assertAgyPromptFits(prompt, schema);
}

function assertValidAgentPrompt(prompt: unknown): asserts prompt is string {
  if (typeof prompt !== "string") {
    throw new AgentPromptRejectedError(`agent() prompt must be a string, got ${typeof prompt}`);
  }
  if (prompt.trim().length === 0) {
    throw new AgentPromptRejectedError("agent() prompt must be a non-empty string");
  }
}

export type RuntimeEventListener = (event: RuntimeEvent) => void;

/**
 * A worker that finished successfully, recorded in completion order. The CLI
 * emits these as a best-effort partial result when a stopped run exits before
 * the script returns — turning interruption from total loss into recovered work.
 */
export interface CompletedAgentOutput {
  id: number;
  engine: EngineName;
  label: string | null;
  phase: string | null;
  output: unknown;
}

interface AgentExecutionResult {
  status: "complete" | "failed";
  value: unknown;
  /**
   * The thrown error that spent the bound's last attempt, when the
   * exhausting failure was a throw rather than a bad answer: the
   * settlement reads its deadline kind and the notice renders its
   * diagnosis, exactly as for a single-attempt throw. Absent when the last
   * attempt answered badly.
   */
  cause?: unknown;
}

/**
 * What one target's bounded attempts settle to. Beside the two settled
 * outcomes, `refused` is the fallback chain's signal: the target failed for
 * availability while a chain entry remained, so the loop stopped without
 * consuming an attempt and the call moves to the next target.
 */
type AgentExecutionOutcome = AgentExecutionResult | { status: "refused" };

interface DispatchChainEntry extends SettledChainEntry {
  /** The entry's position in the chain as declared, which records and notices name it by. */
  index: number;
  remap?: RemapMatch;
}

/**
 * Where a call's dispatch stands on its fallback chain: `entry` is -1 for
 * the call's own target and the chain index thereafter. Every attempt
 * record names the target it was dispatched to, and the agent record names
 * the one that answered.
 */
interface ChainTarget {
  remap?: RemapMatch;
  effortResolution?: EffortResolution | null;
  entry: number;
  engine: EngineName;
  model: string | undefined;
  effort: string | undefined;
  /**
   * What this target's worker is still asked for of the call's strip and
   * lean start, and of a session's compaction settings. These and `effort`
   * lose what the target turns out not to honour (`#withdraw`), and every
   * dispatch reads them as they stand.
   */
  strip: readonly StrippableCapability[];
  lean: boolean;
  compaction: CompactionSettings | undefined;
  /** The named target this target was asked for through: the call's own name on entry -1, null on chain entries and literal calls. */
  namedTarget: string | null;
}

/**
 * The attempt bound shared across every target one call dispatches to:
 * `maxAttempts` counts *answered* attempts, so an availability refusal that
 * advances the chain consumes none, while `dispatched` numbers every
 * attempt record the call writes, refused ones included.
 */
interface AttemptLedger {
  readonly maxAttempts: number;
  dispatched: number;
  answered: number;
  readonly worker: WorkerEvidence;
}

/**
 * Whether a worker has existed for a call: for one `agent()` call, across
 * its attempts and chain; for a held session, across its turns. It decides
 * what a refusal met before an attempt's prompt becomes. With no worker yet
 * the refusal throws and fails the run. After one it is that attempt's
 * failure, because the call is then owed a value.
 */
interface WorkerEvidence {
  spawned: boolean;
}

/** The chain position a target's attempt loop writes its records against. */
interface TargetAttempts {
  target: ChainTarget;
  ledger: AttemptLedger;
  /** Whether a later chain entry exists — the condition under which an availability failure is a refusal rather than a settled failure. */
  chainRemains: boolean;
  /**
   * Has the target's next attempt dispatched to a fresh worker, on the
   * options the target then stands at. Absent where the worker holds a
   * conversation a fresh one would lose.
   */
  redispatch?: () => void;
}

/**
 * A cross-engine chain step crossing the admission boundary: the refused
 * target's admitted task ends (releasing its cap and ceiling slot) and the
 * leg is re-admitted afresh on `engine`. A class rather than a shape so a
 * worker's own output can never be mistaken for it.
 */
class ChainAdvance {
  constructor(readonly engine: EngineName) {}
}

/**
 * The call's own target followed by its settled chain. `namedTarget` is the
 * name the call's own target was reached through, or null for a literal one;
 * each chain entry carries its own.
 */
function chainTargets(
  engine: EngineName,
  options: { model?: string; effort?: string; strip?: readonly StrippableCapability[]; lean?: boolean; compaction?: CompactionSettings },
  chain: readonly DispatchChainEntry[],
  namedTarget: string | null,
  remap?: RemapMatch
): ChainTarget[] {
  const asked = { strip: options.strip ?? [], lean: options.lean === true, compaction: options.compaction };
  return [
    { ...asked, entry: -1, engine, model: options.model, effort: options.effort, namedTarget, ...(remap === undefined ? {} : { remap }) },
    ...chain.map((target) => ({
      ...asked,
      entry: target.index,
      engine: target.engine,
      model: target.model,
      effort: target.effort,
      namedTarget: target.namedTarget,
      ...(target.remap === undefined ? {} : { remap: target.remap })
    }))
  ];
}

/**
 * The call's options re-pointed at one of its targets: engine, model,
 * effort, strip, lean start and compaction settings are the target's, read
 * as it stands, since a target can turn out at dispatch not to honour one of
 * them; everything else rides unchanged.
 */
function optionsForTarget<T extends object>(options: T, target: ChainTarget): T {
  return withOptionOverrides(options, {
    get engine() { return target.engine; },
    get model() { return target.model; },
    get effort() { return target.effort; },
    get strip() { return target.strip; },
    get lean() { return target.lean; },
    get compaction() { return target.compaction; }
  });
}

/** A placement, with the target it was opened for and how many attempts its call had recorded by then. */
interface OpenedPlacement extends AgentPlacement {
  openedFor: { record: RuntimeAgentRecord; target: ChainTarget; attemptsBefore: number };
}

/**
 * The attempt that made a placement's worktree: the first its call recorded
 * after the placement opened. It is always the target's own, since a call
 * moves to another target only on a recorded refusal of this one.
 */
function worktreeMaker({ record, target, attemptsBefore }: OpenedPlacement["openedFor"]): WorktreeAttribution["madeBy"] {
  const first = record.attempts[attemptsBefore];
  return first === undefined
    ? { agentId: record.id, label: record.label, engine: target.engine, model: target.model ?? null, attempt: null }
    : worktreeAttempt(record, first);
}

function worktreeAttempt(record: RuntimeAgentRecord, { target, resolvedModel, attempt }: RuntimeAgentAttemptRecord): WorktreeAttempt {
  return { agentId: record.id, label: record.label, engine: target.engine, model: target.model ?? resolvedModel, attempt };
}

/** The attempt that answered a call whose last attempt is its answer, or null for a call with none. */
function lastWorktreeAttempt(record: RuntimeAgentRecord): WorktreeAttempt | null {
  const last = record.attempts.at(-1);
  return last === undefined ? null : worktreeAttempt(record, last);
}

interface UnsettledAgentRecord {
  record: RuntimeAgentRecord;
  stage: "dispatching" | "admitting";
}

/**
 * The promise `agent()` hands the script — the exact object, so marking it
 * handled reaches what the script holds. Null until the call is created:
 * `agent()` starts the leg's async settlement and only then has the
 * promise. Open from creation to settlement in `#openCalls`, which covers
 * the window before the leg registers (a per-call `cwd` check awaits before
 * registration) as well as after.
 */
interface AgentCall {
  outward: Promise<unknown> | null;
}

/**
 * The run's worker tally at shutdown, as a partition: every leg the run ever
 * dispatched lands in exactly one bucket, and each bucket names what the
 * leg's durable record says.
 */
export interface ShutdownTally {
  /** Settled on their own account, successfully. */
  done: number;
  /** Settled on their own account, with a failure. */
  failed: number;
  /**
   * Cut short by the run ending: teardown settled them with the run's own
   * shutdown status (`interrupted` after a clean body, `timed-out`,
   * `failed`) — whether their turn was on the wire at an engine or still
   * queued at admission when the run ended. A leg that outraces teardown
   * and settles on its own account while it runs lands in `done`/`failed`
   * instead: every bucket says what the leg's durable record says.
   */
  cutShort: number;
  /** The records close() abandons: dispatched, with no outcome ever observed. */
  unsettled: number;
}

/**
 * Why the run is closing. `run-ended`: the run itself ended — failed, timed
 * out, or interrupted — and its in-flight legs are torn down with it.
 * `body-returned`: the script body returned with legs still in flight, so
 * the run completed on its own account and the legs are torn down because
 * nothing awaited them. A leg keeps the `interrupted` status and
 * `run-interrupted` cause either way; the cause's message names which, so
 * the agent record read alone never says a run that the body ended was
 * interrupted. The message states the return, never the run's outcome —
 * the manifest says that, and a teardown failure after the return can
 * still seal it `failed`.
 */
export type RunCloseOccasion = "run-ended" | "body-returned";

/** How far a leg had got when the run's close settled it. */
type CloseStage = "in-flight" | "placing" | "queued" | "dispatching";

/** The cause message's account of the leg, by how far it got, when the run itself ended. */
const RUN_ENDED_LEG: Record<CloseStage, string> = {
  "in-flight": "while this worker's turn was in flight",
  placing: "while this worker's worktree was being made, so its turn never started",
  queued: "before this worker's queued turn was dispatched",
  dispatching: "before this worker's dispatch record landed, so no outcome was observed"
};

/** The same account when the body returned without awaiting the leg. */
const BODY_RETURNED_LEG: Record<CloseStage, string> = {
  "in-flight": "its turn was cut short in flight",
  placing: "its worktree was still being made, so its turn never started",
  queued: "its queued turn was never dispatched",
  dispatching: "its dispatch record was still landing, so no outcome was observed"
};
const BODY_RETURNED = "the script returned without awaiting this worker";

/** One leg the run's ending left unfinished, as `unfinishedLegs()` reports it. */
export interface UnfinishedLeg {
  id: number;
  label: string | null;
  disposition: "cut-short" | "abandoned";
}

type AgentExecutionCompletion =
  | { ok: true; execution: AgentExecutionOutcome }
  | { ok: false; error: unknown };

function identifiedResult(
  options: { label?: string },
  output: unknown,
  record: RuntimeAgentRecord,
  familyOf: (target: FamilyJudgedTarget) => string | null
): IdentifiedAgentResult {
  return {
    label: options.label ?? null,
    phase: record.phase,
    output,
    failure: record.status === "complete" ? null : settledFailureAccount(record),
    answeredBy: answeringTarget(record, familyOf)
  };
}

/**
 * The target that answered `record`, as an identified envelope names it:
 * the engine, the model it served (else the model the answering attempt
 * requested), and the family judged on the model requested and the model
 * served. Null when no target answered.
 */
function answeringTarget(record: RuntimeAgentRecord, familyOf: (target: FamilyJudgedTarget) => string | null): DispatchTarget | null {
  if (record.answeredBy === null) {
    return null;
  }
  const { engine, model: served } = record.answeredBy;
  const requested = record.attempts.findLast((attempt) => attempt.status === "complete")?.target.model ?? null;
  return { engine, model: served ?? requested, family: familyOf({ engine, requested, served }) };
}

function identifiedFailure(options: { identity?: boolean; label?: string; phase?: string }, error: unknown, phase = options.phase ?? null): unknown {
  if (options.identity !== true) return error;
  // Combinators read the carrier to retain the failed call's envelope.
  // Wrap non-Error rejections so they can carry the same identity.
  const carrier = error instanceof Error ? error : new Error(String(error), { cause: error });
  attachAgentIdentity(carrier, { label: options.label ?? null, phase });
  return carrier;
}

/** The options an engine may not support that hold for every target of a call; an effort is a target's own. */
type AskedOptions = Pick<ChainTarget, "strip" | "lean" | "compaction">;

/** What an agent record says became of the options its call's engine may not support. */
type HonouredOptions = Pick<RuntimeAgentRecord, "strip" | "lean" | "unhonouredOptions">;

/** A worker session's runtime-internal state, owned by EnsembleRuntime. */
interface WorkerSessionState {
  records: RuntimeAgentRecord[];
  worker: WorkerEvidence;
  effortResolution: EffortResolution | null;
  id: number;
  /** The options as the session was created with them. */
  created: LiteralWorkerSessionOptions;
  /** The same as they stand for the target now serving the session. */
  options: LiteralWorkerSessionOptions;
  engine: EngineAdapter;
  /** What the session was created with of the options an engine may not support, whatever its worker turned out to honour. */
  asked: AskedOptions;
  /** What the turns' records say of those, for the next one to open with. */
  honoured: HonouredOptions;
  /**
   * The served identity learned when this held session first reaches its
   * engine. Codex keeps one thread across turns, so later records inherit
   * this observed answer rather than pretending that a follow-up turn has
   * not resolved its already-created worker.
   */
  resolvedModel: string | null;
  resolvedEffort: string | null;
  /** The creating turn's chain as declared and its source. */
  fallback: SelectedFallback;
  /** The named target the session was created through, resolved once at creation; null for a literal engine. */
  namedTarget: NamedTargetResolution | null;
  /** The creating turn's chain, settled once at creation. */
  chain: DispatchChainEntry[];
  /** Entries of the chain the machine's effort bounds rule out for the session. */
  leftOut: FallbackEntryLeftOut[];
  remap: RemapMatch | undefined;
  /**
   * The target of the session's latest dispatch: the running turn's, or the
   * last one's between turns. Null before the first.
   */
  target: ChainTarget | null;
  /**
   * The name the target now serving the session was reached through: the
   * session's own target until a chain entry answers its creating turn,
   * then that entry's (null for a literal one). Later turns' attempts carry
   * it, as they run on that target.
   */
  servingTarget: string | null;
  /** Null where the session's engine and model have no threshold: it is never marked. */
  stalenessThresholdMs: number | null;
  markStaleness: boolean;
  engineSession: EngineWorkerSession | null;
  placement: OpenedPlacement | null;
  turnCount: number;
  lastTurnEndedAt: number | null;
  inFlight: boolean;
  /** The unsettled send or compaction, so close() can await it before finalising the placement. */
  pendingTurn: Promise<unknown> | null;
  closed: boolean;
  /** The engine's report that the held worker is gone (`EngineSessionObserver.onLost`); null while none has arrived. */
  lost: EngineSessionLoss | null;
  /** How full the held worker's context was when its engine last told; null while that is not known. */
  context: ContextOccupancy | null;
  /** The last context window the engine told of, which outlasts a compaction that leaves the size unknown. */
  contextWindow: number | null;
}

/** One dispatch on a held session: a message sent to its worker, or a compaction of what the worker holds. */
interface SessionDispatch {
  prompt: string;
  schema?: JsonSchema;
  /** Set where the dispatch is a compaction, with what its summary should keep. */
  compaction?: { focus: string | null };
  /** The bound, where it is not the session's own. */
  maxAttempts?: number;
  run: (
    record: RuntimeAgentRecord,
    target: ChainTarget,
    engine: EngineAdapter,
    ledger: AttemptLedger,
    chainRemains: boolean
  ) => Promise<AgentExecutionOutcome>;
}

/**
 * A held multi-turn worker, as the script surface sees it. Turns are
 * strictly sequential (`send()` while a turn is in flight throws), each turn
 * takes the one-shot call's validated-return and bounded-retry contract with
 * its own optional schema, and the advisory staleness mark is read
 * here — computed by the runtime, acted on only by the script: a send to a
 * stale-marked session still executes.
 */
export class WorkerSession<Identified extends boolean = false> {
  #state: WorkerSessionState;
  #now: () => number;
  #sendTurn: (prompt: string, turn: SessionTurnOptions) => Promise<unknown>;
  #compact: (focus: string | undefined) => Promise<boolean>;
  #close: () => Promise<void>;

  constructor(options: {
    state: WorkerSessionState;
    now: () => number;
    sendTurn: (prompt: string, turn: SessionTurnOptions) => Promise<unknown>;
    compact: (focus: string | undefined) => Promise<boolean>;
    close: () => Promise<void>;
  }) {
    this.#state = options.state;
    this.#now = options.now;
    this.#sendTurn = options.sendTurn;
    this.#compact = options.compact;
    this.#close = options.close;
  }

  /** Run-scoped session ordinal — the identity the archive's per-turn records carry. */
  get id(): number {
    return this.#state.id;
  }

  get engine(): EngineName {
    return this.#state.options.engine;
  }

  /** Completed turns so far (a settled send or compaction, whatever its outcome). */
  get turns(): number {
    return this.#state.turnCount;
  }

  /** Milliseconds since the last settled turn, or null before the first. */
  get idleMs(): number | null {
    const last = this.#state.lastTurnEndedAt;
    return last === null ? null : Math.max(0, this.#now() - last);
  }

  /**
   * The idle gap at which this session reads stale: the resolved runtime
   * option, or the engine's default advisory threshold.
   */
  get staleAfterMs(): number | null {
    return this.#state.markStaleness ? this.#state.stalenessThresholdMs : null;
  }

  /** Whether this session reports staleness after its idle threshold. */
  get stalenessMark(): boolean {
    return this.#state.markStaleness;
  }

  /**
   * The advisory staleness mark: true once the idle gap since the
   * last settled turn has outlived the session's cache economics — the
   * subscription cache TTL on Claude, the measured idle threshold on Codex.
   * Always false while marking is disabled, before the first turn, and
   * mid-turn. Advisory only: the runtime never blocks or reroutes a send
   * on it — a fresh session cannot inherit the old transcript, so only the
   * script can decide to re-brief.
   */
  get stale(): boolean {
    const state = this.#state;
    if (!state.markStaleness || state.stalenessThresholdMs === null || state.lastTurnEndedAt === null || state.inFlight) {
      return false;
    }
    return this.#now() - state.lastTurnEndedAt >= state.stalenessThresholdMs;
  }

  /**
   * True once the session's engine has reported its held worker gone for
   * good. A send to a lost session still dispatches and resolves its
   * ordinary failed value on one `session-lost` attempt; the context the
   * worker held is gone with it, so the script's remedy is a fresh session.
   * False is not proof of a live worker: it says only that no loss has been
   * observed, and an engine observes what its own watch can see.
   */
  get lost(): boolean {
    return this.#state.lost !== null;
  }

  send(prompt: string, turn: SessionTurnOptions & { schema: JsonSchema }): Promise<Identified extends true ? IdentifiedAgentResult : unknown | null>;
  send(prompt: string, turn?: SessionTurnOptions & { schema?: undefined }): Promise<Identified extends true ? IdentifiedAgentResult : string | null>;
  send(prompt: string, turn?: SessionTurnOptions): Promise<Identified extends true ? IdentifiedAgentResult : unknown>;
  send(prompt: string, turn: SessionTurnOptions = {}): Promise<string | unknown | null> {
    return this.#sendTurn(prompt, turn);
  }

  /**
   * How many tokens the worker's context held at its last model call, as the
   * engine told it: what the next turn starts from. Never a sum over a turn's
   * calls. Null until the engine first tells, and after a compaction whose
   * result it does not size.
   */
  get contextTokens(): number | null {
    return this.#state.context?.tokens ?? null;
  }

  /** The size of the worker's context window in tokens, or null where its engine does not tell it. */
  get contextWindow(): number | null {
    return this.#state.contextWindow;
  }

  /**
   * Compacts the worker's conversation now, as a turn of the session: the
   * engine replaces what the worker holds with a summary, written to keep
   * what `focus` names. Resolves true once the engine shows it compacted, and
   * false where it did not, where its engine cannot be asked to (said on
   * stderr and in the run record), and before the session's first turn. The
   * session carries on either way.
   */
  compact(focus?: string): Promise<boolean> {
    return this.#compact(focus);
  }

  /** Idempotent: stops the held worker and finalises the session's placement. */
  close(): Promise<void> {
    return this.#close();
  }
}

export class EnsembleRuntime {
  readonly budget: TokenBudget;
  readonly worktrees: RunWorktree[] = [];
  /** Live, in-memory view of what the run is doing. Always maintained; persisting it is opt-in at the CLI. */
  readonly progress: RunProgress;

  #engines: EngineRegistry;
  /** Judges each engine's filesystem requirements before its first attempt. */
  #resourceGate: EngineResourceGate;
  #admission: AdmissionController;
  #placement: AgentPlacementManager;
  #defaultTurnTimeoutMs: number | undefined;
  #defaultMaxAttempts: number;
  /** Run-wide capability strip, united with each call's own list. */
  #strip: StrippableCapability[];
  /** The run-wide lean start: every worker begins without the operator's interactive context. */
  #lean: boolean;
  /** The machine's named targets, or null where the run was given none (every name is then unbound). */
  #namedTargets: NamedTargets | null;
  #machineFallback: MachineFallback | undefined;
  #dispatchRemap: DispatchRemap | undefined;
  #effortPolicy: EffortPolicy | null;
  readonly #announcedLeftOut = new Set<string>();
  /** The machine's model family assignments, outranking the harness's grouping of model names. */
  #modelFamilies: ModelFamilyAssignments;
  #workerEnvironment: EngineWorkerEnvironment;
  /** Every agent record the run has opened, in dispatch order, for the single-family judgement at its end. */
  #openedAgentRecords: RuntimeAgentRecord[] = [];
  #eventListeners = new Set<RuntimeEventListener>();
  #completed: CompletedAgentOutput[] = [];
  #runRecorder: RunRecordWriter | null = null;
  /** The agents whose record, as last written, reached the archive. */
  readonly #writtenAgentRecords = new Set<number>();
  #executingAgentRecords = new Map<EngineName, Set<RuntimeAgentRecord>>();
  // Every dispatched record remains here until its own agent() call settles.
  // close() uses this to terminalise work a run ended before
  // the normal per-agent settlement path could run.
  #unsettledAgentRecords = new Map<number, UnsettledAgentRecord>();
  /** close()'s settlement barrier: per-leg waiters resolved by #noteAgentSettled. */
  #settlementWaiters = new Map<number, Array<() => void>>();
  // Once close() has made the only honest terminal transition for a record,
  // late shutdown rejections must not overwrite it with an invented outcome.
  #abandonedAgentIds = new Set<number>();
  #shutdownAgentStatus: "failed" | "timed-out" | "interrupted" = "interrupted";
  #closeOccasion: RunCloseOccasion = "run-ended";
  // The worker tally close() publishes once teardown has settled every
  // classified leg — derived from the records' final dispositions behind
  // the settlement barrier, so it is determinate without racing whichever
  // straggler lands first, and it never disagrees with the archive.
  #shutdownTally: ShutdownTally | null = null;
  #unfinishedLegs: readonly UnfinishedLeg[] = [];
  /**
   * Every `agent()` call from creation to settlement. close() marks each
   * one's promise handled before any teardown: a leg the run's own ending
   * cuts short rejects with that ending, and a script that returned without
   * awaiting the call is not listening — the rejection is the launcher's
   * teardown reaching an abandoned call, never an exception for the
   * launcher to report. A caller still awaiting the leg sees the rejection
   * exactly as before. After close every rejection of an abandoned call is
   * silent by design — the leg's record and the tally carry its settlement,
   * the launcher's process does not. A session turn needs no entry:
   * `sendTurn`'s own bookkeeping already attaches a handler to each turn's
   * promise.
   */
  #openCalls = new Set<AgentCall>();
  /** The first close() call's run, latched so later calls join it. */
  #closeRun: Promise<void> | null = null;
  #closed = false;
  /** Aborts as the run closes, for work of the harness's own that no engine's teardown reaches. */
  readonly #runEnded = new AbortController();
  #workerSessions = new Set<WorkerSession>();
  #sessionCounter = 0;
  /** Injectable clock (tests): drives the staleness mark's idle reading. */
  #now: () => number;
  #holdManager: HoldManager | null = null;
  #openHolds = new Set<Promise<HoldDecision>>();
  #lastSettledAgentRecord: RuntimeAgentRecord | null = null;
  #holdsDir: string;
  #holdScope: string | null;
  #holdPollIntervalMs: number | undefined;
  #holdsCwd: string;
  #claudeSessionStaleAfterMs: number;
  #codexSessionStaleAfterMs: number;
  #agySessionStaleAfterMs: number;
  #zcodeSessionStaleAfterMs: Readonly<Record<string, number>>;

  constructor(options: {
    engines?: EngineRegistry;
    transport?: RuntimeTransport;
    cwd?: string;
    agentCeiling?: number | null;
    concurrencyCaps?: EngineConcurrencyCaps;
    budgetCeilings?: EngineBudgetCeilings;
    defaultTurnTimeoutMs?: number;
    defaultMaxAttempts: number;
    strip?: StrippableCapability[];
    lean?: boolean;
    namedTargets?: NamedTargets;
    machineFallback?: MachineFallback;
    dispatchRemap?: DispatchRemap;
    effortPolicy?: EffortPolicy;
    modelFamilies?: ModelFamilyAssignments;
    /** What the injected engines were built with, read here only to name a declared credential in a failure. */
    workerEnvironment?: EngineWorkerEnvironment;
    claudeSessionStaleAfterMs?: number;
    codexSessionStaleAfterMs?: number;
    agySessionStaleAfterMs?: number;
    zcodeSessionStaleAfterMs?: Readonly<Record<string, number>>;
    holdsDir?: string;
    holdScope?: string;
    holdPollIntervalMs?: number;
    worktreeManager?: WorktreeIsolationManager;
    runId?: string;
    now?: () => number;
  }) {
    if (options.strip !== undefined) {
      // A malformed run-wide strip fails at construction, before any call
      // pays for a worker — same boundary as a malformed per-call value.
      assertValidStripOption(options.strip);
    }
    this.#strip = options.strip ?? [];
    if (options.lean !== undefined && typeof options.lean !== "boolean") {
      throw new InvalidAgentOptionValueError("lean", options.lean, "a boolean");
    }
    this.#lean = options.lean === true;
    if (options.namedTargets !== undefined) {
      validateNamedTargetBindings(options.namedTargets.bindings, options.namedTargets.source);
    }
    if (options.machineFallback !== undefined) {
      validateMachineFallback(options.machineFallback.chains, options.namedTargets?.bindings, options.machineFallback.source);
    }
    this.#namedTargets = options.namedTargets ?? null;
    this.#machineFallback = options.machineFallback;
    this.#dispatchRemap = options.dispatchRemap;
    this.#effortPolicy = options.effortPolicy ?? null;
    this.#modelFamilies = options.modelFamilies ?? {};
    this.#workerEnvironment = options.workerEnvironment ?? {};
    if (this.#effortPolicy !== null) {
      assertEffortSection(this.#effortPolicy.section, (key, detail) => {
        throw new InvalidAgentOptionValueError(`effort.${key}`, null, detail);
      });
    }
    this.budget = new TokenBudget(options.budgetCeilings);
    this.#defaultTurnTimeoutMs = options.defaultTurnTimeoutMs;
    this.#defaultMaxAttempts = options.defaultMaxAttempts;
    // 1 hour on both by default: Claude's is the subscription cache TTL's
    // cliff, Codex's the measured 60-minute coin-flip point — numerically
    // equal, semantically distinct knobs.
    this.#claudeSessionStaleAfterMs = options.claudeSessionStaleAfterMs ?? 3_600_000;
    this.#codexSessionStaleAfterMs = options.codexSessionStaleAfterMs ?? 3_600_000;
    this.#agySessionStaleAfterMs = options.agySessionStaleAfterMs ?? 300_000;
    this.#zcodeSessionStaleAfterMs = options.zcodeSessionStaleAfterMs ?? {};
    this.#now = options.now ?? (() => Date.now());
    this.#holdsDir = options.holdsDir ?? defaultHoldsDirectory();
    rejectBlankHoldScope(options.holdScope);
    // Library option outranks the inherited environment variable; neither
    // lands the run's holds in the default shared scope.
    this.#holdScope = resolveHoldScope(options.holdScope, process.env);
    this.#holdPollIntervalMs = options.holdPollIntervalMs;
    this.#holdsCwd = options.cwd ?? process.cwd();
    this.#placement = new AgentPlacementManager({
      baseCwd: options.cwd ?? process.cwd(),
      ...(options.worktreeManager !== undefined ? { worktreeManager: options.worktreeManager } : {})
    });
    this.#engines =
      options.engines ??
      new EngineRegistry([
        new CodexEngineAdapter({
          transport: requireTransport(options.transport),
          concurrency: options.concurrencyCaps?.codex ?? defaultCodexConcurrency()
        }),
        new ClaudeEngineAdapter({
          ...(options.concurrencyCaps?.claude !== undefined ? { concurrency: options.concurrencyCaps.claude } : {})
        }),
        new OpenCodeEngineAdapter({
          ...(options.concurrencyCaps?.opencode !== undefined ? { concurrency: options.concurrencyCaps.opencode } : {})
        })
      ]);
    const engines = this.#engines;
    this.#resourceGate = new EngineResourceGate((engine, cwd) => engines.resourceRequirements(engine, cwd));
    this.#admission = new AdmissionController({
      ceiling: options.agentCeiling ?? null,
      caps: this.#engineCaps(),
      // The snapshot reads admission's account each time it is taken, so a
      // change in that account only has to ask for a fresh one.
      onChange: () => this.progress.markChanged(),
      ...(options.now !== undefined ? { now: options.now } : {})
    });
    this.progress = new RunProgress({
      runId: options.runId ?? randomUUID(),
      budget: this.budget,
      admission: this.#admission,
      ...(options.now !== undefined ? { now: options.now } : {})
    });
    this.#registerEngineCaps();
  }

  /**
   * The opencode registry dispatch will consult — the adapter's own, so
   * load-time validation and dispatch can never read different registries
   * (an injected registry previously made load time the stricter of the
   * two, rejecting models dispatch would run).
   */
  get openCodeModelRegistry(): OpenCodeModelRegistry | undefined {
    const adapter = this.#engines.get("opencode");
    return adapter instanceof OpenCodeEngineAdapter ? adapter.modelRegistry : undefined;
  }

  static async create(options: RuntimeOptions = {}): Promise<EnsembleRuntime> {
    if (options.namedTargets !== undefined) {
      validateNamedTargetBindings(options.namedTargets.bindings, options.namedTargets.source);
    }
    if (options.machineFallback !== undefined) {
      validateMachineFallback(options.machineFallback.chains, options.namedTargets?.bindings, options.machineFallback.source);
    }
    let runtime: EnsembleRuntime | null = null;
    const cwd = options.cwd ?? process.cwd();
    // Judged before any engine substrate is built, and resolved here for
    // the Claude control plane that delivers the scope to worker sessions
    // (the constructor resolves the same option for its own hold manager —
    // one function, `resolveHoldScope`, at the runtime boundary). Resolving
    // inside the control plane would read the environment alone and lose
    // the explicit option's precedence.
    rejectBlankHoldScope(options.holdScope);
    const holdScope = resolveHoldScope(options.holdScope, process.env);
    const engines = await createDefaultEngineRegistry({
      cwd,
      codexBin: options.codexBin ?? "codex",
      holdScope,
      ...(options.workerScope !== undefined ? { workerScope: options.workerScope } : {}),
      requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
      ...(options.retryPromiseSilenceTimeoutMs !== undefined
        ? { retryPromiseSilenceTimeoutMs: options.retryPromiseSilenceTimeoutMs }
        : {}),
      ...(options.firstOutputTimeoutMs !== undefined ? { firstOutputTimeoutMs: options.firstOutputTimeoutMs } : {}),
      ...(options.workerEnvironment !== undefined ? { workerEnvironment: options.workerEnvironment } : {}),
      ...(options.openCodeModels !== undefined ? { openCodeModels: options.openCodeModels } : {}),
      ...(options.openCodeModelSource !== undefined ? { openCodeModelSource: options.openCodeModelSource } : {}),
      startupHandshakeTimeoutMs: options.startupHandshakeTimeoutMs ?? 120_000,
      clientName: options.clientName ?? "ensemble-workflows",
      clientVersion: options.clientVersion ?? harnessVersion(),
      onEvent: (event) => {
        runtime?.handleEngineEvent("codex", event);
      },
      onClaudeEvent: (event) => {
        runtime?.handleEngineEvent("claude", event);
      },
      onOpenCodeEvent: (event) => {
        runtime?.handleEngineEvent("opencode", event);
      },
      onAgyEvent: (event) => {
        runtime?.handleEngineEvent("agy", event);
      },
      onZCodeEvent: (event) => {
        runtime?.handleEngineEvent("zcode", event);
      },
      ...(options.concurrencyCaps !== undefined ? { concurrencyCaps: options.concurrencyCaps } : {})
    });

    runtime = new EnsembleRuntime({
      engines,
      cwd,
      ...(options.budgetCeilings !== undefined ? { budgetCeilings: options.budgetCeilings } : {}),
      ...(options.defaultTurnTimeoutMs !== undefined ? { defaultTurnTimeoutMs: options.defaultTurnTimeoutMs } : {}),
      ...(options.agentCeiling !== undefined ? { agentCeiling: options.agentCeiling } : {}),
      defaultMaxAttempts: options.defaultMaxAttempts ?? 3,
      ...(options.holdsDir !== undefined ? { holdsDir: options.holdsDir } : {}),
      ...(options.holdScope !== undefined ? { holdScope: options.holdScope } : {}),
      ...(options.holdPollIntervalMs !== undefined ? { holdPollIntervalMs: options.holdPollIntervalMs } : {}),
      ...(options.strip !== undefined ? { strip: options.strip } : {}),
      ...(options.lean !== undefined ? { lean: options.lean } : {}),
      ...(options.namedTargets !== undefined ? { namedTargets: options.namedTargets } : {}),
      ...(options.machineFallback !== undefined ? { machineFallback: options.machineFallback } : {}),
      ...(options.dispatchRemap !== undefined ? { dispatchRemap: options.dispatchRemap } : {}),
      ...(options.effortPolicy !== undefined ? { effortPolicy: options.effortPolicy } : {}),
      ...(options.modelFamilies !== undefined ? { modelFamilies: options.modelFamilies } : {}),
      ...(options.workerEnvironment !== undefined ? { workerEnvironment: options.workerEnvironment } : {}),
      ...(options.claudeSessionStaleAfterMs !== undefined
        ? { claudeSessionStaleAfterMs: options.claudeSessionStaleAfterMs }
        : {}),
      ...(options.codexSessionStaleAfterMs !== undefined
        ? { codexSessionStaleAfterMs: options.codexSessionStaleAfterMs }
        : {}),
      ...(options.agySessionStaleAfterMs !== undefined
        ? { agySessionStaleAfterMs: options.agySessionStaleAfterMs }
        : {}),
      ...(options.zcodeSessionStaleAfterMs !== undefined
        ? { zcodeSessionStaleAfterMs: options.zcodeSessionStaleAfterMs }
        : {})
    });

    return runtime;
  }

  onEvent(listener: RuntimeEventListener): () => void {
    this.#eventListeners.add(listener);
    return () => {
      this.#eventListeners.delete(listener);
    };
  }

  setRunRecorder(recorder: RunRecordWriter | null): void {
    this.#runRecorder = recorder;
    this.progress.setArchiveDir(recorder?.archiveDir ?? null);
  }

  /**
   * Holds a promise the script receives from a combinator — `parallel()`,
   * `pipeline()` — open from creation to settlement, exactly as `agent()`
   * holds its own, so a run ending that rejects it (the combinators rethrow
   * the run's own ending) is marked handled at close when nothing awaits
   * it, never raised against a run that ended cleanly. Before close, an
   * unhandled rejection remains visible to the launcher.
   */
  trackCallPromise<T>(promise: Promise<T>): Promise<T> {
    const call: AgentCall = { outward: null };
    this.#openCalls.add(call);
    const outward = promise.finally(() => {
      this.#openCalls.delete(call);
    });
    call.outward = outward;
    if (this.#closed) {
      void outward.catch(() => undefined);
    }
    return outward;
  }

  /** Sets the run's current phase. Driven by the script's `phase()` hook. */
  notePhase(title: string): void {
    this.progress.setPhase(title);
  }

  /**
   * Record a named count from the script body into the run record.
   * The runtime validates the shape — a non-empty name, a finite number —
   * and stores the value verbatim beside the usage summary; a name
   * recorded again replaces its value. Meaning is the author's alone. A
   * recorder write failure is observability, never a script failure, on
   * the same contract as agent records.
   */
  async recordTally(name: string, value: number): Promise<void> {
    if (typeof name !== "string" || name.trim().length === 0) {
      throw new TallyRejectedError(`the tally name must be a non-empty string, got ${JSON.stringify(name)}`);
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TallyRejectedError(`the tally value for ${JSON.stringify(name)} must be a finite number, got ${typeof value === "string" ? JSON.stringify(value) : String(value)} (${typeof value})`);
    }
    try {
      await this.#runRecorder?.recordTally(name, value);
    } catch (error) {
      this.#emitEvent({
        method: "runRecord/writeFailed",
        params: { tally: name, message: error instanceof Error ? error.message : String(error) },
        receivedAt: Date.now()
      });
    }
  }

  handleEngineEvent(engine: EngineName, event: RuntimeEvent): void {
    if (event.method === "thread/tokenUsage/updated") {
      const usageEvent = tokenUsageEventFromParams(event.params);
      if (usageEvent !== null) {
        this.budget.record(engine, usageEvent);
        // Refresh the live view so its spend figures track each turn's usage.
        this.progress.noteEngineSpend(engine);
      }
    }

    if (event.method === "transport/decodeFailed") {
      // An undecodable frame has no parseable thread id to correlate. Keep its
      // already-bounded evidence on the Codex records that were executing when
      // the shared transport received it; settlement writes it through the
      // existing transition path rather than creating a progress write.
      const diagnostic = decodeFailureDiagnosticFromParams(event.params);
      if (diagnostic !== null) {
        for (const record of this.#executingAgentRecords.get(engine) ?? []) {
          record.decodeFailure = diagnostic;
        }
      }
    }

    this.#emitEvent(event);
  }

  handleTransportEvent(event: RuntimeEvent): void {
    this.handleEngineEvent("codex", event);
  }

  // The declared set is the canonical AgentCallSignature (src/types.ts):
  // every dispatch surface presents these same signatures, and the general
  // final one is public on purpose — dynamically-composed options resolve
  // to the honest union instead of needing a cast at the caller.
  async agent(prompt: string, options: AgentRequest & { identity: true }): Promise<IdentifiedAgentResult>;
  async agent(prompt: string, options: AgentRequest & { schema: JsonSchema }): Promise<unknown | null>;
  async agent(prompt: string, options: AgentRequest & { schema?: undefined }): Promise<string | null>;
  async agent(prompt: string, options: Partial<AgentOptions>): Promise<string | unknown | null>;
  agent(prompt: string, options: Partial<AgentOptions> = {}): Promise<string | unknown | null> {
    // The call's settlement runs as one async body, and the promise that
    // body returns is the one the script holds — recorded on the leg's
    // entry as the body creates it, so close() can mark it handled when the
    // run's ending cuts the leg short. Not an `async` method itself: an
    // async wrapper would hand the script a different promise from the one
    // the entry records.
    const call: AgentCall = { outward: null };
    this.#openCalls.add(call);
    call.outward = this.#agentCall(prompt, options).finally(() => {
      this.#openCalls.delete(call);
    });
    return call.outward;
  }

  async #agentCall(prompt: string, options: Partial<AgentOptions>): Promise<string | unknown | null> {
    if (this.#closed) {
      // A call made after the run began ending is the run's ending reaching
      // the body, not a worker failing: marked, so a combinator rethrows it.
      throw markRunEnding(new Error("EnsembleRuntime is closed"));
    }
    assertValidAgentPrompt(prompt);
    // Kept for its identity alone: the snapshot below is a new object, and
    // a fallback-source or named-target hand-off does not follow a copy.
    let passedOptions: object = options;
    // `cwd` is read here and nowhere else on this path: what follows works
    // from the snapshot this returns, so the value the placement check
    // judges is the value the dispatch record and the opened placement use.
    options = snapshotAgentCwd(options);
    assertValidAgentOptions(options);
    if (options.target !== undefined) {
      // A direct library call naming a target (the hooks resolve a script's
      // before merging its `defaults`): resolved here, then judged again
      // now that its engine is known.
      const resolved = this.resolveNamedTarget(options);
      options = withTargetChain(resolved, resolved);
      passedOptions = options;
      assertValidAgentOptions(options);
    }
    const namedTarget = namedTargetResolutionOf(passedOptions);
    if (options.schema !== undefined) {
      // A malformed schema would otherwise surface only after the first paid turn.
      assertCompilableSchema(options.schema);
    }

    // The run cwd was already established by the caller. Only an explicit
    // per-call override needs validation here; keeping the ordinary path
    // synchronous preserves the dispatch-order admission boundary.
    if (options.cwd !== undefined) {
      await this.#placement.assertUsableCwd(options);
    }

    const { effective, chain, leftOut, fallback, remap, phase: remapPhase } = this.#settleDispatch(passedOptions, options);
    options = effective;

    const engine = this.#engineFor(options.engine);
    // The effective strip is the run-wide list united with this call's.
    // What a target's engine does not support is settled as that target is
    // dispatched to (`#judgeOptions`): it never refuses the call.
    const strip = effectiveStrip(this.#strip, options.strip);
    const lean = effectiveLean(this.#lean, options.lean);
    for (const target of chain) this.#chainEngineFor(target);
    this.#warnSharedSubstrateFallback(engine.name, chain, options.label);
    this.#validateModelTarget(engine, options);
    for (const target of [engine.name, ...chain.map((entry) => entry.engine)]) {
      assertPromptFits(target, prompt, options.schema);
    }
    const dispatchOptions = strip.length === 0 && !lean ? options :
      withOptionOverrides(options, { ...(strip.length > 0 ? { strip } : {}), ...(lean ? { lean: true } : {}) });
    // The per-engine budget is an admission boundary, judged once per
    // agent() call, synchronously here — so the outcome depends only on
    // the script's dispatch order, never on how usage events interleave
    // with retries or queue starts. Both other placements were built and
    // rejected: re-checking per retry attempt let a concurrent sibling's
    // spend replace the failure that provoked a retry with
    // BudgetExceededError (blaming the budget for a transport death), and
    // checking at queue-start let a sibling's usage event race a
    // same-parallel thunk's start. The accepted cost is that the ceiling
    // bounds *new dispatches* only: everything already dispatched — queued
    // fan-out included, not just turns on the wire — runs its bounded
    // attempts to completion, so spend can overshoot by the whole dispatched
    // backlog. A blocked call is a pre-dispatch rejection, like a rejected
    // option: no engine invocation, no progress entry, no run record.
    const dispatchPhase = this.#dispatchRemap === undefined ? options.phase ?? this.progress.snapshot().currentPhase : remapPhase;
    const dispatchContext = [
      ...(options.label !== undefined ? [`label ${JSON.stringify(options.label)}`] : []),
      ...(dispatchPhase !== null ? [`phase ${JSON.stringify(dispatchPhase)}`] : [])
    ];
    this.budget.assertCanStart(engine.name,
      dispatchContext.length > 0 ? `dispatch (${dispatchContext.join(", ")})` : "dispatch");
    const queuedAt = Date.now();
    const agentId = this.progress.queueAgent({
      engine: engine.name,
      label: options.label ?? null,
      phase: dispatchPhase,
      requestedModel: options.model ?? null,
      requestedEffort: options.effort ?? null
    });
    const phase = this.progress.queuedAgentPhase(agentId);
    if (engine.name === "claude" && options.model === undefined) {
      // Unpinned Claude burns the ambient default model silently; make it visible.
      this.#emitEvent({
        method: "claude/unpinnedModel",
        params: { agentId, label: options.label ?? null },
        receivedAt: Date.now()
      });
    }
    const agentRecord = this.#newAgentRecord(
      agentId, engine.name, prompt, { ...dispatchOptions, ...(phase !== null ? { phase } : {}) }, fallback, namedTarget,
      declaredRoutes(engine, strip, strip, lean), remap, leftOut
    );
    const unsettled: UnsettledAgentRecord = { record: agentRecord, stage: "dispatching" };
    this.#unsettledAgentRecords.set(agentId, unsettled);
    // Dispatch-time record: persisted in-progress before the engine is
    // called, so a worker that dies uncleanly still leaves evidence it was
    // asked. Settlement overwrites this same record (last write wins).
    try {
      await this.#recordAgentSafely(agentRecord);
      unsettled.stage = "admitting";
      const output = await this.#runAdmitted(engine, prompt, dispatchOptions, chain, agentId, agentRecord, queuedAt, remap);
      if (options.identity === true) {
        // Identified resolution (opt-in): the envelope wraps every
        // resolution, a schema call's null collapse included, so a fan-in
        // that keeps the envelope still knows which worker failed — and
        // `failure` discriminates: null exactly when the settlement
        // completed, so a worker's genuine null answer and an exhausted
        // collapse never read alike. The durable record is unchanged — it
        // already carries label and phase as first-class fields.
        return identifiedResult(options, output, agentRecord, (target) => this.modelFamilyOf(target));
      }
      return output;
    } catch (error) {
      throw identifiedFailure(options, error, phase);
    } finally {
      this.#noteAgentSettled(agentId);
    }
  }

  /**
   * Raise a hold and await its decision: the hold's content and
   * accepted verdicts are published under the run's launcher-supplied scope
   * in the shared holds root, any process — the launcher or not, alive at
   * raise time or not — writes the decision file the record names, nonce
   * correlation rejects stale answers, and the resolved decision is always
   * one of the accepted verdicts. Open holds appear in the live status
   * snapshot and the `ensemble holds` listings (the run's own scope, or
   * machine-wide); raise, answer, rejection, timeout, and dead-raiser
   * retirement each emit an event and land in the archive's hold_events.
   */
  async raiseHold(options: { content: string; verdicts: string[]; timeoutMs?: number }): Promise<HoldDecision> {
    if (this.#closed) {
      throw new HoldRejectedError("the run is closing; no new holds can be raised");
    }
    this.#holdManager ??= new HoldManager({
      dir: this.#holdsDir,
      runId: this.progress.runId,
      cwd: this.#holdsCwd,
      scope: this.#holdScope,
      ...(this.#holdPollIntervalMs !== undefined ? { pollIntervalMs: this.#holdPollIntervalMs } : {}),
      onEvent: (event) => {
        this.#emitEvent(event);
        void this.#recordHoldEventSafely(event);
      },
      identity: () => {
        const snapshot = this.progress.snapshot();
        return {
          workflow: snapshot.workflow,
          phase: snapshot.currentPhase,
          archive_path: this.#runRecorder?.archiveDir ?? null,
          totals: { ...snapshot.totals }
        };
      },
      onOpen: (hold) => this.progress.noteHoldRaised(hold),
      onSettled: (id) => this.progress.noteHoldSettled(id)
    });
    const pending = this.#holdManager.raise(options);
    this.#openHolds.add(pending);
    try {
      return await pending;
    } finally {
      this.#openHolds.delete(pending);
    }
  }

  /** Same observability contract as agent-record writes: failures surface as events, never as hold failures. */
  async #recordHoldEventSafely(event: RuntimeEvent): Promise<void> {
    try {
      await this.#runRecorder?.recordHoldEvent(event);
    } catch (error) {
      this.#emitEvent({
        method: "runRecord/writeFailed",
        params: { holdEvent: event.method, message: error instanceof Error ? error.message : String(error) },
        receivedAt: Date.now()
      });
    }
  }

  /**
   * Resolve the named target `options` declares against this run's
   * bindings: a new options object with the binding's engine and its model
   * where it names one, or `options` unchanged where it names no target.
   * Refuses, before anything spawns, an unbound name and a target named
   * beside a literal engine or model. The binding's chain is applied
   * afterwards by `withTargetChain`, once the call and the script's
   * `defaults` for the resolved engine have had their say: the workflow
   * hooks call this before merging `defaults`, and `agent()` and
   * `createWorkerSession()` for a library caller's options.
   */
  resolveNamedTarget<T extends object>(options: T): T {
    return resolveNamedTarget(this.#namedTargets, options);
  }

  /**
   * The dispatch lookup: where a call with `options` would first dispatch,
   * with nothing dispatched — its engine, its model (null where the engine's
   * own default decides) and that model's family, for a call naming a
   * target as for one naming a literal engine. `applyDefaults` fills what
   * the resolved options leave unsaid, as a call's dispatch would: the
   * workflow hooks pass the script's `defaults` merge for the resolved
   * engine; a library caller's options stand as given.
   *
   * A target the run does not bind answers `bound: false`. Every other
   * option the call itself would refuse before spawning — a target beside a
   * literal engine or model, a missing or unknown engine, an opencode call
   * with no registered model, a fallback chain entry that cannot resolve, a
   * schema that cannot compile, or an unusable cwd — is refused here with
   * the same error.
   */
  lookupDispatch(
    options: Partial<AgentRequest> = {},
    applyDefaults: (resolved: Partial<AgentOptions>) => Partial<AgentOptions> = (resolved) => withTargetChain(resolved, resolved)
  ): DispatchLookup {
    options = snapshotAgentCwd(options);
    assertValidAgentOptions(options);
    const declared = options as { target?: string; engine?: unknown; model?: unknown };
    const name = declared.target ?? null;
    if (name !== null && declared.engine === undefined && declared.model === undefined && !isNamedTargetBound(this.#namedTargets, name)) {
      return { target: name, bound: false, engine: null, model: null, family: null };
    }
    const passed = applyDefaults(this.resolveNamedTarget(options) as Partial<AgentOptions>);
    const snapshot = snapshotAgentCwd(passed);
    assertValidAgentOptions(snapshot);
    const { effective: resolved, chain } = this.#settleDispatch(passed, snapshot);
    if (resolved.schema !== undefined) {
      assertCompilableSchema(resolved.schema);
    }
    if (resolved.cwd !== undefined) {
      this.#placement.assertUsableCwdSync(resolved);
    }
    const engine = this.#engineFor(resolved.engine);
    for (const entry of chain) this.#chainEngineFor(entry);
    this.#validateModelTarget(engine, resolved);
    const model = resolved.model ?? null;
    return { target: name, bound: true, engine: engine.name, model, family: this.modelFamilyOf({ engine: engine.name, requested: model, served: null }) };
  }

  /**
   * The model family `target` runs on, judged from its model under this
   * run's family assignments and opencode registry; see
   * {@link modelFamilyOf}. Null where the harness cannot tell.
   */
  modelFamilyOf(target: FamilyJudgedTarget): string | null {
    return modelFamilyOf(target, this.#modelFamilies, this.openCodeModelRegistry);
  }

  /**
   * Whether every worker this run dispatched resolved onto one model
   * family, judged at the run's end for its stderr notice and manifest.
   * A worker is a one-shot call or a multi-turn session, whose turns are
   * one worker; one that never reached an attempt ran on nothing and is
   * not counted. Each is judged on the target it resolved to at dispatch —
   * its first attempt's, whatever a fallback chain later moved it to — with
   * the model that target served, on any of a session's turns, standing in
   * where the call named none.
   * The family and the worker count when every worker shares one family,
   * null where they span families, where none ran, or where any worker's
   * family is unknown.
   */
  singleFamily(): SingleFamilyJudgement | null {
    // Each worker's attempts in dispatch order: a session's turns are one
    // worker, so a later turn can report the model its first dispatch served.
    const workers = new Map<string, RuntimeAgentAttemptRecord[]>();
    for (const record of this.#openedAgentRecords) {
      const key = record.session === null ? `agent:${record.id}` : `session:${record.session.id}`;
      workers.set(key, [...(workers.get(key) ?? []), ...record.attempts]);
    }
    const families: (string | null)[] = [];
    for (const attempts of workers.values()) {
      const first = attempts[0];
      if (first === undefined) {
        continue;
      }
      const { engine, model } = first.target;
      const served = attempts.find((attempt) =>
        attempt.target.engine === engine && attempt.target.model === model && attempt.resolvedModel !== null)?.resolvedModel ?? null;
      families.push(this.modelFamilyOf({ engine, requested: model, served }));
    }
    return singleFamilyOf(families);
  }

  /**
   * Judge a declared chain's named entries against this run's bindings
   * before anything spawns, as a dispatch settling it would: an unbound
   * name or a target beside a literal engine or model throws. The script
   * runner uses it on `defaults` chains before the body runs.
   */
  settleFallbackChain(chain: readonly FallbackTarget[]): void {
    const targets = settleChain(this.#namedTargets, chain, chain);
    // A remap can depend on the call's label and phase. Judge the registry
    // at dispatch in that case, after the remap has settled each target.
    if (this.#dispatchRemap !== undefined) return;
    for (const target of targets) {
      this.#validateModelTarget(this.#engines.get(target.engine), { model: target.model });
    }
  }

  /**
   * Open a multi-turn worker session: one worker, held across turns,
   * with engine, model, and effort fixed for its life. Creation spawns
   * nothing — validation runs here, pre-spawn, and the worker itself starts
   * at the first `send()`. An engine that does not
   * hold sessions throws before any worker exists.
   */
  createWorkerSession(options: WorkerSessionOptions & { identity: true }): WorkerSession<true>;
  createWorkerSession(options: WorkerSessionOptions & { identity?: false }): WorkerSession<false>;
  createWorkerSession(options: WorkerSessionOptions): WorkerSession<boolean>;
  createWorkerSession(declared: WorkerSessionOptions): WorkerSession<boolean> {
    // Literal from here once a named target resolves; the declared union
    // only forbids a script naming both.
    let options = declared as LiteralWorkerSessionOptions;
    if (this.#closed) {
      throw new SessionClosedError();
    }
    assertValidWorkerSessionOptions(options);
    if (options.target !== undefined) {
      // As for a direct `agent()` call: resolved, then judged again with
      // its engine known.
      const resolved = this.resolveNamedTarget(options);
      options = withTargetChain(resolved, resolved);
      assertValidWorkerSessionOptions(options);
    }
    const namedTarget = namedTargetResolutionOf(options);
    const { effective, chain, leftOut, fallback, remap } = this.#settleDispatch(options, options);
    options = effective;
    const engine = this.#engineFor(options.engine);
    if (engine.createSession === undefined) {
      throw new MultiTurnUnsupportedError(engine.name);
    }
    const strip = effectiveStrip(this.#strip, options.strip);
    const lean = effectiveLean(this.#lean, options.lean);
    // The creating turn's chain targets are dispatches of their own: each
    // must hold sessions, judged now.
    for (const target of chain) {
      const targetEngine = this.#chainEngineFor(target);
      if (targetEngine.createSession === undefined) {
        throw new MultiTurnUnsupportedError(targetEngine.name);
      }
    }
    this.#warnSharedSubstrateFallback(engine.name, chain, options.label);
    this.#validateModelTarget(engine, options);
    const sessionOptions =
      strip.length === 0 && !lean
        ? options
        : withOptionOverrides(options, { ...(strip.length > 0 ? { strip } : {}), ...(lean ? { lean: true } : {}) });

    this.#sessionCounter += 1;
    const state: WorkerSessionState = {
      id: this.#sessionCounter,
      created: sessionOptions,
      options: sessionOptions,
      engine,
      resolvedModel: null,
      resolvedEffort: null,
      asked: { strip, lean, compaction: sessionOptions.compaction === undefined ? undefined : { ...sessionOptions.compaction } },
      honoured: declaredRoutes(engine, strip, strip, lean),
      fallback,
      namedTarget,
      chain,
      leftOut,
      remap,
      target: null,
      servingTarget: namedTarget?.name ?? null,
      stalenessThresholdMs: this.#sessionStaleAfterMs(engine.name, sessionOptions.model),
      markStaleness: sessionOptions.stalenessMark ?? true,
      engineSession: null,
      placement: null,
      turnCount: 0,
      lastTurnEndedAt: null,
      inFlight: false,
      records: [],
      worker: { spawned: false },
      effortResolution: null,
      pendingTurn: null,
      closed: false,
      lost: null,
      context: null,
      contextWindow: null
    };
    const settling = <Value>(start: () => Promise<Value>): Promise<Value> => {
      try {
        this.#assertSessionFree(state);
      } catch (error) {
        return Promise.reject(error);
      }
      const pending = start();
      state.pendingTurn = pending;
      void pending.catch(() => undefined).finally(() => {
        if (state.pendingTurn === pending) {
          state.pendingTurn = null;
        }
      });
      return pending;
    };
    let closing: Promise<void> | undefined;
    const session = new WorkerSession<boolean>({
      state,
      now: this.#now,
      sendTurn: (prompt, turn) => settling(() => this.#runSessionTurn(state, prompt, turn)),
      compact: (focus) => settling(() => this.#compactSession(state, focus)),
      close: () => closing ??= this.#closeWorkerSession(state)
    });
    this.#workerSessions.add(session);
    return session;
  }

  /** Refuses a call on a session that has ended, or has one of its turns running. */
  #assertSessionFree(state: WorkerSessionState): void {
    if (this.#closed) {
      // The run's ending, not the session's own close: marked for the combinators.
      throw markRunEnding(new SessionClosedError());
    }
    if (state.closed) {
      throw new SessionClosedError();
    }
    if (state.inFlight) {
      throw new SessionBusyError();
    }
  }

  async #runSessionTurn(state: WorkerSessionState, prompt: string, turn: SessionTurnOptions): Promise<unknown> {
    assertValidAgentPrompt(prompt);
    assertValidSessionTurnOptions(turn);
    if (turn.schema !== undefined) {
      assertCompilableSchema(turn.schema);
    }
    // The creating turn may reach any of its chain's targets; a later turn
    // runs on the engine that answered it.
    for (const target of [state.engine.name, ...(state.turnCount === 0 ? state.chain.map((entry) => entry.engine) : [])]) {
      assertPromptFits(target, prompt, turn.schema);
    }
    const { output, record } = await this.#dispatchOnSession(state, {
      prompt,
      ...(turn.schema !== undefined ? { schema: turn.schema } : {}),
      run: (agentRecord, target, targetEngine, ledger, chainRemains) =>
        this.#runSessionBody(state, prompt, turn, agentRecord.id, agentRecord, target, targetEngine, ledger, chainRemains)
    });
    return state.options.identity === true
      ? identifiedResult(state.options, output, record, (target) => this.modelFamilyOf(target))
      : output;
  }

  /**
   * A compaction the script asked for: a turn of the session in every way
   * but its message, so it is admitted, budgeted, recorded and ended by the
   * run as one. It is attempted once. A second try would summarise whatever
   * the first left, and the script can ask again.
   */
  async #compactSession(state: WorkerSessionState, focus: string | undefined): Promise<boolean> {
    assertValidCompactionFocus(focus);
    if (state.engineSession === null) return false;
    const { engine } = state;
    const gap = (control: CompactionControl): string | null => compactionGap(engine.name, engine.compactionGaps, control);
    const refusal = gap("request");
    if (refusal !== null) {
      await this.#noteCompactionUnavailable(state, "request", refusal);
      return false;
    }
    let confirmed = false;
    const unfocused = focus === undefined ? null : gap("focus");
    const { record } = await this.#dispatchOnSession(state, {
      prompt: focus ?? "",
      compaction: { focus: focus ?? null },
      maxAttempts: 1,
      run: async (agentRecord, target, targetEngine, ledger) => {
        if (unfocused !== null) await this.#noteCompactionUnavailable(state, "focus", unfocused);
        return this.#runCompaction(state, unfocused === null ? focus : undefined, agentRecord, target, targetEngine, ledger, () => {
          confirmed = true;
        });
      }
    });
    return confirmed || record.status === "complete";
  }

  async #dispatchOnSession(state: WorkerSessionState, dispatch: SessionDispatch): Promise<{ output: unknown; record: RuntimeAgentRecord }> {
    const options = state.options;
    const engine = state.engine;
    // What was asked for, where the worker serving the session runs without it.
    const effort = options.effort ??
      state.honoured.unhonouredOptions?.find(({ option }) => option === "effort")?.requested as string | undefined;
    const maxAttempts = dispatch.maxAttempts ?? options.maxAttempts;
    let phase = options.phase ?? this.progress.snapshot().currentPhase;
    state.inFlight = true;
    try {
      // Each turn is its own dispatch: budget admission is judged here, at
      // this send, exactly as for a one-shot call — a held session
      // buys no exemption from the ceiling.
      const dispatchContext = [
        ...(options.label !== undefined ? [`label ${JSON.stringify(options.label)}`] : []),
        ...(phase !== null ? [`phase ${JSON.stringify(phase)}`] : [])
      ];
      this.budget.assertCanStart(engine.name, `session turn ${state.turnCount + 1}` +
        (dispatchContext.length > 0 ? ` (${dispatchContext.join(", ")})` : ""));
      const queuedAt = Date.now();
      const agentId = this.progress.queueAgent({
        engine: engine.name,
        label: options.label ?? null,
        phase: options.phase ?? null,
        requestedModel: options.model ?? null,
        requestedEffort: effort ?? null
      });
      phase = this.progress.queuedAgentPhase(agentId);
      if (engine.name === "claude" && options.model === undefined && state.turnCount === 0) {
        this.#emitEvent({
          method: "claude/unpinnedModel",
          params: { agentId, label: options.label ?? null },
          receivedAt: Date.now()
        });
      }
      const turnNumber = state.turnCount + 1;
      const recordOptions: Partial<AgentOptions> = {
        engine: engine.name,
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.isolation !== undefined ? { isolation: options.isolation } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(maxAttempts !== undefined ? { maxAttempts } : {}),
        ...(options.label !== undefined ? { label: options.label } : {}),
        ...(phase !== null ? { phase } : {}),
        ...(dispatch.schema !== undefined ? { schema: dispatch.schema } : {})
      };
      // The creating turn records the session's chain and its source; a
      // later turn records none, and says why, so it never reads as a call
      // that declared nothing or switched its chain off.
      const fallback: SelectedFallback = state.turnCount === 0 ? state.fallback : { chain: undefined, source: { kind: "later-turn" } };
      const remap = state.turnCount === 0 ? state.remap : undefined;
      const agentRecord = this.#newAgentRecord(
        agentId, engine.name, dispatch.prompt, recordOptions, fallback, state.namedTarget, state.honoured, remap,
        state.turnCount === 0 ? state.leftOut : []
      );
      // The engine exposes the served model and effort when its held worker
      // first starts. Every later turn is still on that worker, so carry the
      // observed session identity into its dispatch-time record rather than
      // making archive consumers infer it from turn one.
      agentRecord.effortResolution = state.effortResolution;
      agentRecord.resolvedModel = state.resolvedModel;
      agentRecord.resolvedEffort = state.resolvedEffort;
      agentRecord.session = {
        id: state.id,
        turn: turnNumber,
        ...(dispatch.compaction !== undefined ? { compaction: dispatch.compaction } : {})
      };
      agentRecord.compaction = state.asked.compaction ?? null;
      state.records.push(agentRecord);
      const unsettled: UnsettledAgentRecord = { record: agentRecord, stage: "dispatching" };
      this.#unsettledAgentRecords.set(agentId, unsettled);
      try {
        await this.#recordAgentSafely(agentRecord);
        unsettled.stage = "admitting";
        try {
          // The engine-cap/ceiling slot spans this turn alone — from here to
          // its settlement — never the session's idle life: an idle held
          // worker costs the machine nothing, and charging it a slot would
          // let loitering fleets starve fresh dispatches. The
          // fallback chain applies to the creating turn alone: once a
          // target answers, the session's engine and model are fixed for
          // its life, so a later turn runs its own target only and an
          // availability failure there fails the turn.
          const targets = chainTargets(engine.name, options, state.turnCount === 0 ? state.chain : [], state.servingTarget, remap);
          const output = await this.#runChained(
            engine,
            targets,
            { label: options.label ?? null, phase },
            maxAttempts,
            state.worker,
            agentId,
            agentRecord,
            queuedAt,
            async (target, targetEngine, ledger, chainRemains) => {
              state.target = target;
              // Whichever kind of turn finds an option not to hold, no later one asks for it.
              state.options = optionsForTarget(state.created, target);
              try {
                return await dispatch.run(agentRecord, target, targetEngine, ledger, chainRemains);
              } finally {
                // However it ended, and whether or not a worker was reached:
                // the session's options have lost what the target was found
                // not to honour, and the next record must still say so.
                state.honoured = carriedOptions(agentRecord, target);
                if (target.effort === undefined) state.effortResolution = null;
              }
            }
          );
          // Record only what the engine actually reported. A requested pin
          // is not a served-model claim, and a missing response stays null.
          state.resolvedModel ??= agentRecord.resolvedModel;
          state.resolvedEffort ??= agentRecord.resolvedEffort;
          return { output, record: agentRecord };
        } catch (error) {
          // A failed first turn can still have reached a live session and
          // reported its served identity. Preserve that evidence for the
          // next turn just as on the successful path.
          state.resolvedModel ??= agentRecord.resolvedModel;
          state.resolvedEffort ??= agentRecord.resolvedEffort;
          throw error;
        }
      } finally {
        this.#noteAgentSettled(agentId);
        state.turnCount = turnNumber;
        state.lastTurnEndedAt = this.#now();
      }
    } catch (error) {
      // Admission can refuse a turn before it has a record or a worker.
      // Its rejection still carries the session's opted-in identity.
      throw identifiedFailure(options, error, phase);
    } finally {
      state.inFlight = false;
    }
  }

  async #runSessionBody(
    state: WorkerSessionState,
    prompt: string,
    turn: SessionTurnOptions,
    agentId: number,
    agentRecord: RuntimeAgentRecord,
    target: ChainTarget,
    targetEngine: EngineAdapter,
    ledger: AttemptLedger,
    chainRemains: boolean
  ): Promise<AgentExecutionOutcome> {
    // The session takes the target's identity before its worker is
    // created, so the engine session, this turn's records, and every later
    // turn read one answer: a refused target's engine session is closed
    // below and the next target re-points the state afresh.
    state.engine = targetEngine;
    state.servingTarget = target.namedTarget;
    state.stalenessThresholdMs = this.#sessionStaleAfterMs(targetEngine.name, state.options.model);
    const options = state.options;
    if (state.engineSession === null) await this.#judgeOptions(agentRecord, targetEngine, target, state.asked);
    // Placement is the session's, opened once at its first turn and closed
    // with the session — a worktree session works one tree for its life.
    state.placement ??= await this.#openPlacement(options, agentRecord, target);
    if (state.closed || this.#closed) {
      // close() ran while placement was opening: it saw nothing to
      // finalise, so the placement just created is this path's to close,
      // and to report if anything of it is kept —
      // and no engine session may be created for a session already closed
      // (an explicit close must never spawn the worker it promised to
      // stop).
      await this.#closeSessionPlacement(state);
      throw this.#closed ? markRunEnding(new SessionClosedError()) : new SessionClosedError();
    }
    agentRecord.resolvedCwd = state.placement.cwd;
    this.progress.noteAgentWorktree(agentId, state.placement.worktree?.path ?? null);
    agentRecord.isolation = options.isolation ?? null;
    const { cwd } = state.placement;
    /** No worker holds the session yet, so one that cannot be opened as asked can be opened with less. */
    const opening = state.engineSession === null;
    /** Lets the engine session go, for the next attempt to open another. */
    const retire = async (): Promise<void> => {
      const retired = state.engineSession;
      state.engineSession = null;
      state.context = null;
      state.contextWindow = null;
      await retired?.close().catch(() => undefined);
    };
    let stale = false;
    const attempts: TargetAttempts = { target, ledger, chainRemains, ...(opening ? { redispatch: () => { stale = true; } } : {}) };
    const open = async (): Promise<EngineWorkerSession> => {
      if (stale) await retire();
      stale = false;
      if (state.engineSession !== null) {
        target.effortResolution = state.effortResolution;
        return state.engineSession;
      }
      return this.#dispatchHonoured(agentRecord, targetEngine, target, async () => {
        state.effortResolution = await this.#resolveEffortFor(agentRecord, targetEngine, target);
        const preparedStrip = await this.#prepareStripFor(agentRecord, targetEngine, options, cwd);
        if (state.closed || this.#closed) {
          throw this.#closed ? markRunEnding(new SessionClosedError()) : new SessionClosedError();
        }
        return this.#openEngineSession(state, targetEngine, options, cwd, preparedStrip);
      });
    };
    const preparation = await this.#prepareTarget(agentRecord, agentId, attempts, open);
    if ("outcome" in preparation) return preparation.outcome;
    if (state.closed || this.#closed) {
      throw this.#closed ? markRunEnding(new SessionClosedError()) : new SessionClosedError();
    }
    let served: { session: EngineWorkerSession; turn: EngineInvocation } | null = null;
    const invocation: EngineInvocation = {
      runAttempt: async (context) => {
        const result = await this.#dispatchHonoured(agentRecord, targetEngine, target, async () => {
          const session = await open();
          if (served?.session !== session) {
            served = { session, turn: session.beginTurn(prompt, turn.schema !== undefined ? { schema: turn.schema } : {}) };
          }
          return served.turn.runAttempt(this.#observingSession(state, context));
        }, opening ? retire : relaxing(state.engineSession, target));
        // A held worker keeps its observed identity across turns. Some
        // transports report the model only when the worker first starts;
        // a later answer from that same worker still has that served model.
        if (
          result.resolvedModel === undefined &&
          agentRecord.resolvedModel !== null &&
          (agentRecord.attempts.at(-1)?.target.engine === target.engine ||
            (result.attemptFailure === undefined && result.text.trim().length > 0))
        ) {
          return { ...result, resolvedModel: agentRecord.resolvedModel };
        }
        return result;
      }
    };
    const sharedOptions: Partial<AgentOptions> = {
      ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
      ...(options.model !== undefined ? { model: options.model } : {})
    };
    const running = turn.schema !== undefined
      ? this.#runSchemaAgent(targetEngine.name, invocation, { ...sharedOptions, schema: turn.schema }, agentId, agentRecord, attempts)
      : this.#runTextAgent(targetEngine.name, invocation, sharedOptions, agentId, agentRecord, attempts);
    // A turn can end before the attempt that would have replaced its worker,
    // and a later turn must not reach the one that has the dropped option.
    const outcome = await running.finally(async () => { if (stale) await retire(); });
    if (outcome.status === "refused") {
      // The refused target's held worker is not this session's: close it
      // so the next target creates its own, fresh — no session state
      // carries across a chain step.
      await retire();
    } else if (outcome.status === "complete") {
      agentRecord.answeredBy = {
        entry: target.entry,
        engine: target.engine,
        model: agentRecord.attempts.at(-1)?.resolvedModel ?? null
      };
    }
    return outcome;
  }

  #openEngineSession(
    state: WorkerSessionState,
    engine: EngineAdapter,
    options: LiteralWorkerSessionOptions,
    cwd: string,
    preparedStrip: PreparedStrip | undefined
  ): EngineWorkerSession {
    if (engine.createSession === undefined) throw new MultiTurnUnsupportedError(engine.name);
    // The observer is this engine session's own: a chain step or a fresh
    // dispatch replaces the session, and a report from the one it replaced is
    // nobody's loss.
    const opened: { session: EngineWorkerSession | null } = { session: null };
    opened.session = engine.createSession(
      {
        ...this.#engineTurnOptions(options, cwd),
        ...(state.effortResolution === null ? {} : { effort: state.effortResolution.dispatched, effortResolution: state.effortResolution }),
        ...(preparedStrip !== undefined ? { preparedStrip } : {})
      },
      {
        onLost: (loss) => {
          if (opened.session !== null && state.engineSession === opened.session) {
            this.#noteSessionLost(state, loss);
          }
        },
        onCompactionUnavailable: (control, reason) => {
          if (opened.session !== null && state.engineSession === opened.session) {
            void this.#noteCompactionUnavailable(state, control, reason);
          }
        }
      }
    );
    state.engineSession = opened.session;
    return opened.session;
  }

  /** Runs a session's compaction as one recorded attempt on the engine session its turns run on. */
  async #runCompaction(
    state: WorkerSessionState,
    focus: string | undefined,
    agentRecord: RuntimeAgentRecord,
    target: ChainTarget,
    engine: EngineAdapter,
    ledger: AttemptLedger,
    confirm: () => void
  ): Promise<AgentExecutionOutcome> {
    const { engineSession, placement, options } = state;
    if (state.closed || this.#closed) {
      throw this.#closed ? markRunEnding(new SessionClosedError()) : new SessionClosedError();
    }
    if (engineSession?.compact === undefined || placement === null) {
      throw new Error(`the ${target.engine} engine declares that it compacts a held session on request, and its session has no way to`);
    }
    const agentId = agentRecord.id;
    agentRecord.resolvedCwd = placement.cwd;
    agentRecord.isolation = options.isolation ?? null;
    this.progress.noteAgentWorktree(agentId, placement.worktree?.path ?? null);
    target.effortResolution = state.effortResolution;
    const attempts: TargetAttempts = { target, ledger, chainRemains: false };
    const invocation = engineSession.compact(focus);
    const attempt = ++ledger.dispatched;
    this.progress.noteAttempt(agentId, attempt);
    const startedAt = Date.now();
    try {
      const result = await this.#runRecordedAttempt(target.engine, target, {
        runAttempt: (context) => this.#dispatchHonoured(agentRecord, engine, target,
          () => invocation.runAttempt(this.#observingSession(state, context, confirm)), relaxing(engineSession, target))
      }, {
        attempt,
        onLiveEvidence: () => this.progress.noteAgentEvidence(agentId),
        onWaiting: (wait) => this.progress.noteAgentWaiting(agentId, wait)
      }, agentId, startedAt, agentRecord.resolvedCwd);
      ledger.worker.spawned = true;
      recordTurnMetadata(agentRecord, result);
      if (this.#recordOperationalFailure(agentRecord, attempt, startedAt, result, attempts) !== undefined) {
        return { status: "failed", value: null };
      }
      ledger.answered += 1;
      agentRecord.attempts.push(
        attemptRecord(attempt, target, "complete", null, result.text === "" ? null : result.text, null, startedAt, result)
      );
      agentRecord.answeredBy = { entry: target.entry, engine: target.engine, model: result.resolvedModel ?? agentRecord.resolvedModel };
      return { status: "complete", value: null };
    } catch (error) {
      if (this.#recordThrownFailure(agentRecord, attempt, error, startedAt, attempts).leaves) throw error;
      return { status: "failed", value: null, cause: error };
    }
  }

  /** An attempt's observers, through which the session also learns how full its worker's context is and when it was compacted. */
  #observingSession(state: WorkerSessionState, context: EngineAttemptContext, confirm?: () => void): EngineAttemptContext {
    const session = state.engineSession;
    const occupy = (occupancy: ContextOccupancy | null): void => {
      state.context = occupancy;
      state.contextWindow = occupancy?.window ?? state.contextWindow;
      context.onContext?.(occupancy);
    };
    return {
      ...context,
      onContext: (occupancy) => {
        if (state.engineSession === session) occupy(occupancy);
      },
      onCompacted: ({ nativeSession, tokensBefore, tokensAfter, trigger = confirm === undefined ? "automatic" : "requested", confirmsRequest }) => {
        if (state.engineSession !== session) return;
        if (confirmsRequest === true) confirm?.();
        occupy(tokensAfter === null ? null : { tokens: tokensAfter, window: state.contextWindow });
        void this.#recordSessionEventSafely({
          ...this.#sessionEventOf(state),
          event: "compacted",
          nativeSession,
          reason: trigger === "requested" ? "the script asked for it" : "the engine compacted the conversation by itself",
          trigger,
          tokensBefore,
          tokensAfter
        });
      }
    };
  }

  /**
   * A held worker does not do something the script asked of compaction,
   * found once the worker was open. Noted once for the session, on the record
   * of its latest turn, which later turns' records repeat; a focus is one
   * compaction's own, noted on that turn alone.
   */
  async #noteCompactionUnavailable(state: WorkerSessionState, control: CompactionControl, reason: string): Promise<void> {
    const { target } = state;
    const record = state.records.at(-1);
    if (target === null || record === undefined) return;
    const option = COMPACTION_OPTIONS[control];
    const requested = control === "request" ? true
      : control === "focus" ? record.session?.compaction?.focus
      : state.asked.compaction?.[control];
    if (requested === undefined || requested === null) return;
    if (record.unhonouredOptions?.some((noted) => noted.entry === target.entry && noted.option === option)) return;
    this.#noteUnhonoured(record, target, option, requested, reason);
    state.honoured = carriedOptions(record, target);
    await this.#recordUnhonoured(record);
  }

  /** Where the session stood as something happened to it. */
  #sessionEventOf(state: WorkerSessionState): Pick<SessionEventRecord, "sessionId" | "engine" | "turnsSettled" | "turnInFlight" | "observedAt"> {
    return {
      sessionId: state.id,
      engine: state.engine.name,
      turnsSettled: state.turnCount,
      turnInFlight: state.inFlight ? state.turnCount + 1 : null,
      observedAt: Date.now()
    };
  }

  /**
   * A held worker's engine reported it lost. From here the session's handle
   * reads `lost`, and the event is archived and announced now, whether or
   * not one of its turns is executing. Nothing here blocks a send: the
   * engine fails the session's later turns itself (`session-lost`), each
   * on its own agent record. A report for a session already closed, or one
   * arriving as the run ends, is that ending seen late and is dropped.
   */
  #noteSessionLost(state: WorkerSessionState, loss: EngineSessionLoss): void {
    if (state.lost !== null || state.closed || this.#closed) {
      return;
    }
    state.lost = loss;
    const event: SessionEventRecord = {
      ...this.#sessionEventOf(state),
      event: "lost",
      nativeSession: loss.nativeSession,
      reason: loss.reason,
      observedAt: loss.observedAt
    };
    void this.#recordSessionEventSafely(event);
    this.#emitEvent({
      method: "session/lost",
      params: { ...event, label: state.options.label ?? null },
      receivedAt: loss.observedAt
    });
  }

  /** Same observability contract as agent-record writes: failures surface as events, never as a session's failure. */
  async #recordSessionEventSafely(event: SessionEventRecord): Promise<void> {
    try {
      await this.#runRecorder?.recordSessionEvent(event);
    } catch (error) {
      this.#emitEvent({
        method: "runRecord/writeFailed",
        params: { sessionEvent: event.event, message: error instanceof Error ? error.message : String(error) },
        receivedAt: Date.now()
      });
    }
  }

  async #closeWorkerSession(state: WorkerSessionState): Promise<void> {
    if (state.closed) {
      return;
    }
    state.closed = true;
    try {
      // First, so an in-flight Claude turn is aborted rather than awaited
      // to natural completion; a server-held Codex turn ends only with its
      // transport, which the runtime's own close tears down concurrently.
      await state.engineSession?.close();
    } catch {
      // Session teardown is best-effort: a stop failure must not mask the
      // work the session already returned.
    }
    // The in-flight turn settles before the placement is finalised:
    // change-detecting a worktree a worker is still writing to would
    // misreport it.
    await state.pendingTurn?.catch(() => undefined);
    await this.#closeSessionPlacement(state);
  }

  /** Finalise the worktree a session holds, if any, and publish what became of it on every turn's record. */
  async #closeSessionPlacement(state: WorkerSessionState): Promise<void> {
    const placement = state.placement;
    state.placement = null;
    if (placement !== null) {
      try {
        const worktree = await this.#placement.close(placement);
        if (worktree !== null) {
          this.#emitWorktreeFinished(await this.#publishSessionWorktree(state, placement, worktree));
        }
      } catch (error) {
        if (placement.worktree !== undefined) {
          // Finalisation did not prove the branch unchanged or removed:
          // retain the recoverable identity conservatively, as agent
          // placement does.
          const worktree = await this.#publishSessionWorktree(state, placement, unknownWorktreeRecord(placement.worktree));
          this.#emitFinalisationFailed({ sessionId: state.id }, worktree, error);
        }
      }
    }
  }

  async #runAdmitted(
    engine: EngineAdapter,
    prompt: string,
    options: Partial<AgentOptions>,
    chain: readonly DispatchChainEntry[],
    agentId: number,
    agentRecord: RuntimeAgentRecord,
    queuedAt: number,
    remap: RemapMatch | undefined
  ): Promise<unknown> {
    return this.#runChained(
      engine,
      chainTargets(engine.name, options, chain, agentRecord.namedTarget?.name ?? null, remap),
      { label: options.label ?? null, phase: agentRecord.phase },
      options.maxAttempts,
      { spawned: false },
      agentId,
      agentRecord,
      queuedAt,
      (target, targetEngine, ledger, chainRemains) =>
        this.#runAgent(targetEngine, prompt, optionsForTarget(options, target), agentId, agentRecord, target, ledger, chainRemains)
    );
  }

  /**
   * The chain loop: the call's own target, then each declared fallback
   * entry, each admitted on its own engine. A same-engine step keeps the
   * slot it holds — the target loop runs inside one admitted task — while a
   * cross-engine step ends that task, releasing the refused engine's cap
   * and ceiling slot, and re-admits the leg afresh on the next engine
   * against its own cap, the ceiling, and its budget. One agent record
   * spans the whole chain: every attempt names its target, and the record
   * names the entry that answered. The last target is never refused — with
   * no entry remaining an availability failure is the call's own failure,
   * exactly as with no chain — so the loop always ends in a settlement or a
   * throw. `runTarget` is one target's whole dispatch — placement,
   * invocation, bounded attempts — resolving `refused` to hand the chain
   * on.
   */
  async #runChained(
    engine: EngineAdapter,
    targets: ChainTarget[],
    identity: { label: string | null; phase: string | null },
    maxAttempts: number | undefined,
    worker: WorkerEvidence,
    agentId: number,
    agentRecord: RuntimeAgentRecord,
    initialQueuedAt: number,
    runTarget: (
      target: ChainTarget,
      engine: EngineAdapter,
      ledger: AttemptLedger,
      chainRemains: boolean
    ) => Promise<AgentExecutionOutcome>
  ): Promise<unknown> {
    let queuedAt = initialQueuedAt;
    const ledger: AttemptLedger = {
      maxAttempts: maxAttempts ?? this.#defaultMaxAttempts,
      dispatched: 0,
      answered: 0,
      worker
    };
    const position = { next: 0 };
    let admittedEngine = engine;
    let readmitting = false;
    for (;;) {
      const outcome = await this.#admitChainStep(admittedEngine, readmitting, agentId, agentRecord, queuedAt, () =>
        this.#executeAgent(admittedEngine.name, identity, agentId, agentRecord, queuedAt, worker, async () => {
          // Same-engine steps stay inside this admitted task; the loop
          // hands back a ChainAdvance the moment the next target's engine
          // differs, so the slot is released first.
          for (; position.next < targets.length; position.next += 1) {
            const target = targets[position.next]!;
            if (target.engine !== admittedEngine.name) {
              return new ChainAdvance(target.engine);
            }
            // The admitted leg runs under this engine's cap. Keep the
            // record's group with the last target that actually entered it.
            agentRecord.concurrencyGroup = admittedEngine.name;
            if (position.next > 0) {
              // Same-engine fallbacks keep the scheduler slot but start a new
              // target's evidence just as cross-engine re-admission does.
              this.progress.requeueAgent(agentId, admittedEngine.name);
              this.progress.startAgent(agentId);
              agentRecord.resolvedModel = null;
              agentRecord.resolvedEffort = null;
              this.progress.noteAgentIdentity(agentId, { resolvedModel: null, resolvedEffort: null });
              this.progress.noteAgentWorktree(agentId, null);
            }
            if (target.remap !== undefined) {
              this.#dispatchRemap?.noteDispatch(target.remap);
              this.#emitEvent({
                method: "dispatch/remapped",
                params: {
                  agentId,
                  label: identity.label,
                  entry: target.entry,
                  ...target.remap.evidence,
                  dispatched: { engine: target.engine, model: target.model ?? null }
                },
                receivedAt: Date.now()
              });
            }
            const worktreesBefore = agentRecord.worktrees.length;
            const settled = await runTarget(target, admittedEngine, ledger, position.next + 1 < targets.length);
            if (settled.status !== "refused") {
              return settled;
            }
            // The next target is a fresh worker: the refused one's served
            // identity stays on its own attempts and is never the record's.
            agentRecord.resolvedModel = null;
            agentRecord.resolvedEffort = null;
            agentRecord.context = null;
            // The refused target's attempts are archived already, but the
            // worktree it left was finished after them. It is archived before
            // the next target can wait or run, so that a run which dies there
            // still names it.
            if (agentRecord.worktrees.length > worktreesBefore) await this.#recordSettlementSafely(agentId, agentRecord);
          }
          throw new Error("fallback chain ended without a settlement");
        })
      );
      if (!(outcome instanceof ChainAdvance)) {
        return outcome;
      }
      // Re-admission on the next engine: the progress entry re-queued so
      // the live view shows the leg waiting on its new engine's cap, and
      // the budget judged afresh at that dispatch, as for any call.
      admittedEngine = this.#engineFor(outcome.engine);
      readmitting = true;
      const lastAttempt = agentRecord.attempts.at(-1)?.attempt;
      if (lastAttempt !== undefined) {
        await this.#recordArchiveWriteSafely(agentId, async () => {
          await this.#runRecorder?.recordAttemptEnd(agentId, lastAttempt);
        });
      }
      this.progress.requeueAgent(agentId, admittedEngine.name);
      // The next step's queue time starts now; the execution time already
      // spent on the refused engine stays accumulated on the record.
      queuedAt = Date.now();
    }
  }

  /**
   * One admitted step of a chain: the engine's cap and the ceiling judged
   * by admission, the budget too on a re-admission. A rejection before the
   * task starts (budget, admission, or scheduler shutdown) bypasses
   * #executeAgent's own settlement, so the progress entry is settled and
   * the record persisted here — a cancelled queued worker must not be
   * left counted as queued for ever.
   */
  async #admitChainStep(
    engine: EngineAdapter,
    readmitting: boolean,
    agentId: number,
    agentRecord: RuntimeAgentRecord,
    queuedAt: number,
    task: () => Promise<unknown>
  ): Promise<unknown> {
    let started = false;
    try {
      if (readmitting) {
        this.budget.assertCanStart(engine.name, `fallback dispatch for agent ${agentId}`);
      }
      return await this.#admission.admit(engine.name, agentId, () =>
        engine.schedule(async () => {
          started = true;
          return task();
        })
      );
    } catch (error) {
      if (readmitting && error instanceof BudgetExceededError) {
        // Re-admission has no attempt of its own. Carry the recorded
        // refusals into the budget error so both a library caller and the
        // CLI's terminal streams can explain why this engine was tried.
        const refusals = advancesOf(agentRecord).map((attempt) => {
          const { engine, model } = attempt.target;
          const target = boundedEvidence(`${engine}/${model ?? "default"}`);
          const rule = boundedEvidence(attempt.classification?.rule ?? "unmatched");
          const kind = boundedEvidence(attempt.failure?.kind ?? "unknown");
          const message = boundedFailure((attempt.failure?.message ?? "").replace(/Recent stderr:/g, "Engine stderr context:"), this.agentRecordFile(agentId));
          return `${target} (${rule}): ${kind}: ${message}`;
        });
        if (refusals.length > 0) {
          error.message += `; earlier refusals: ${refusals.join("; ")}`;
        }
      }
      if (!started) {
        // The task never started, so this leg was still queued — its
        // termination record must not claim an in-flight turn. Times
        // accumulate: a chained leg refused on one engine and rejected at
        // re-admission on the next keeps the execution it already spent.
        this.#settleTerminalStatus(agentRecord, error, "queued");
        agentRecord.queuedMs += Math.max(0, Date.now() - queuedAt);
        await this.#recordSettlementSafely(agentId, agentRecord);
        // A queued leg the shutdown cancelled leaves as the run's ending
        // too — this path never reaches #executeAgent's marking site.
        if (error instanceof Error && this.#runSettlementCause(error, "queued") !== null) {
          markRunEnding(error);
        }
      }
      throw error;
    }
  }

  async #executeAgent(
    engineName: EngineName,
    identity: { label: string | null; phase: string | null },
    agentId: number,
    agentRecord: RuntimeAgentRecord,
    queuedAt: number,
    worker: WorkerEvidence,
    run: () => Promise<AgentExecutionResult | ChainAdvance>
  ): Promise<unknown> {
    const executionStartedAt = Date.now();
    this.progress.startAgent(agentId);
    const executingRecords = this.#executingAgentRecords.get(engineName) ?? new Set<RuntimeAgentRecord>();
    this.#executingAgentRecords.set(engineName, executingRecords);
    executingRecords.add(agentRecord);
    try {
      const execution = await run();
      if (execution instanceof ChainAdvance) {
        // Not a settlement: the leg is leaving this engine for the next
        // target's. The record stays in progress, and both times spent so
        // far — this step's wait and its execution — accumulate.
        agentRecord.queuedMs += Math.max(0, executionStartedAt - queuedAt);
        agentRecord.executionMs += Math.max(0, Date.now() - executionStartedAt);
        return execution;
      }
      const outcome = execution.status === "complete" ? "done" : "failed";
      const executionEndedAt = Date.now();
      agentRecord.queuedMs += Math.max(0, executionStartedAt - queuedAt);
      agentRecord.executionMs += Math.max(0, executionEndedAt - executionStartedAt);
      if (outcome === "done") {
        agentRecord.status = "complete";
      } else {
        // A returned failure was settled by the attempt loop before
        // invocation and placement cleanup. Shutdown during that cleanup
        // cannot turn the worker's own failure into the run's ending.
        this.#settleWorkerFailure(agentRecord, execution.cause ?? null);
      }
      agentRecord.rawOutput = lastRawOutput(agentRecord);
      agentRecord.validatedOutput = execution.value;
      // Retain successful outputs so a timeout can surface completed work.
      // This includes schema-valid JSON null; failure is carried separately
      // by the execution status rather than inferred from the returned value.
      // A compaction is upkeep with no output of its own.
      if (outcome === "done" && agentRecord.session?.compaction === undefined) {
        this.#completed.push({
          id: agentId,
          engine: engineName,
          label: identity.label,
          phase: identity.phase,
          output: execution.value
        });
      }
      await this.#recordSettlementSafely(agentId, agentRecord);
      if (outcome === "failed") {
        return this.#failedValue(engineName, identity, agentId, agentRecord, execution.cause);
      }
      this.#announceChainAnswer(engineName, identity, agentId, agentRecord);
      return execution.value;
    } catch (error) {
      const executionEndedAt = Date.now();
      agentRecord.queuedMs += Math.max(0, executionStartedAt - queuedAt);
      agentRecord.executionMs += Math.max(0, executionEndedAt - executionStartedAt);
      this.#settleTerminalStatus(agentRecord, error);
      agentRecord.rawOutput = lastRawOutput(agentRecord);
      agentRecord.validatedOutput = null;
      await this.#recordSettlementSafely(agentId, agentRecord);
      // The spawn boundary. Three throws cross it unchanged: a member
      // of the pre-spawn author family met before the call had a worker
      // (an unenforceable strip discovered as the thread is configured),
      // required to fail loudly wherever it surfaces; a throw that
      // reached here with no attempt on the record and no earlier worker
      // (an engine refusing the dispatch itself, a placement that never
      // opened); and the run's own ending, which is
      // not the worker's failure — a leg the shutdown tore down rethrows
      // so the combinators' collapse and a bare await both see the run
      // stop, and the cut-short accounting keeps its evidence. Everything
      // else is a call whose worker was dispatched and failed on its own
      // account, which the record now states in full — so the call
      // resolves it as a value.
      if (this.#crossesSpawnBoundary(error, worker) || (agentRecord.attempts.length === 0 && !worker.spawned)) {
        // A chain whose last target refused before any worker existed, or
        // could not be given one, leaves as that refusal, thrown and whole;
        // the notice still tells the operator how the targets before it
        // were lost. A budget refusal carries that account itself.
        const decision = agentRecord.attempts.at(-1)?.chainDecision;
        if (decision === "exhausted" || (decision === "advanced" && this.#runSettlementCause(error) === null &&
          !(error instanceof BudgetExceededError) && !(error instanceof SessionClosedError))) {
          this.#announceFailure(engineName, identity, agentId, agentRecord, error, true);
        }
        // The run's own ending leaves marked, so the combinators rethrow
        // it rather than collapse it to a value or an identity envelope.
        if (error instanceof Error && this.#runSettlementCause(error) !== null) {
          markRunEnding(error);
        }
        throw error;
      }
      return this.#failedValue(engineName, identity, agentId, agentRecord, error);
    } finally {
      // The most recent settled record, kept for operator diagnosis: an
      // exhausted direct agent's per-attempt evidence is here whether or
      // not a recorder was attached.
      this.#lastSettledAgentRecord = agentRecord;
      executingRecords.delete(agentRecord);
      if (executingRecords.size === 0) {
        this.#executingAgentRecords.delete(engineName);
      }
    }
  }

  /**
   * The throws the attempt loops never retry and `#executeAgent` never
   * resolves as a value: the run's own settlement (the run ending is not
   * the worker failing); a member of the pre-spawn author family met before
   * the call had a worker (a rejected option, a strip found unenforceable
   * as the thread is configured, a substrate that refused the dispatch);
   * and a session its own script closed under a turn that had yet to start,
   * which is the script's call ordering whenever it is met. Every other
   * thrown failure, a refusal met once a worker has existed included,
   * consumes an attempt and retries within the bound like an empty answer
   * does — one rule on every engine. One more boundary throw, a rejection
   * that reached `#executeAgent` with no attempt on the record, is judged
   * there.
   */
  #crossesSpawnBoundary(error: unknown, worker: WorkerEvidence): boolean {
    return this.#runSettlementCause(error) !== null || error instanceof SessionClosedError ||
      (error instanceof PreSpawnAuthorError && !worker.spawned);
  }

  /** The last settled agent record, or null before any settlement. */
  lastAgentRecord(): RuntimeAgentRecord | null {
    return this.#lastSettledAgentRecord;
  }

  /**
   * A dispatched worker's failure as the call's value: `null`, on the
   * text shape as on the schema shape, once its settlement is on the
   * record. The account the script no longer receives as a throw is
   * announced instead, on the engine-tagged notice channel the CLI
   * renders, so an operator watching stderr still sees each worker that
   * failed and why — the archive and the identity envelope carry the same
   * account for a reader arriving later. Where the failure was a thrown
   * error the operator-diagnosis seam already knows how to present (a
   * turn deadline and its lever, a dead app-server and how it died), the
   * notice carries that diagnosis rather than the class name.
   */
  #failedValue(
    engine: EngineName,
    identity: { label: string | null; phase: string | null },
    agentId: number,
    agentRecord: RuntimeAgentRecord,
    thrown?: unknown
  ): null {
    this.#announceFailure(engine, identity, agentId, agentRecord, thrown);
    return null;
  }

  /**
   * The failure notice. Under a declared chain it also carries how many
   * targets the call reached — the call's own target and one more per
   * advance, read from the attempts' own decisions — and, once the chain
   * advanced, how the call's own target was lost, so an exhausted chain
   * reads as its first and last targets' failures beside the count, never
   * as a new failure of its own. Both are null where no chain was declared.
   * `leaves` says the call throws `thrown` rather than resolving a value:
   * its last target may then have failed before any attempt was numbered,
   * and `thrown` alone says how.
   */
  #announceFailure(
    engine: EngineName,
    identity: { label: string | null; phase: string | null },
    agentId: number,
    agentRecord: RuntimeAgentRecord,
    thrown?: unknown,
    leaves = false
  ): void {
    const unattempted = leaves && agentRecord.attempts.at(-1)?.chainDecision === "advanced";
    const failure = unattempted ? failureFromError(thrown) : settledFailureAccount(agentRecord);
    const diagnosis = thrown === undefined ? null : presentOperationalError(thrown, this.agentRecordFile(agentId));
    const [declared] = advancesOf(agentRecord);
    this.#emitEvent({
      method: `${engine}/agentFailed`,
      params: {
        agentId,
        label: identity.label,
        phase: identity.phase,
        status: agentRecord.status,
        attempts: agentRecord.attempts.length,
        attemptEndings: tallyAttempts(agentRecord.attempts),
        targetsTried: agentRecord.fallback === null ? null : targetsTriedOf(agentRecord) + (unattempted ? 1 : 0),
        leaves,
        firstTarget: declared === undefined ? null : { target: declared.target, failure: declared.failure },
        failure: { kind: failure.kind, message: failure.message },
        diagnosis
      },
      receivedAt: Date.now()
    });
  }

  /**
   * An attempt that failed and is being tried again on the same target,
   * announced as the next attempt starts. The answer that may follow hides
   * what the failed attempt spent and any change it made. Its account is on
   * the record by now, and persisted. A run that is ending tries nothing
   * again.
   */
  #announceRetry(engine: EngineName, record: RuntimeAgentRecord): void {
    const failed = record.attempts.at(-1);
    if (this.#closed || failed?.failure == null) return;
    this.#emitEvent({
      method: `${engine}/attemptRetried`,
      params: { agentId: record.id, label: record.label, phase: record.phase, attempt: failed.attempt, failure: failed.failure },
      receivedAt: Date.now()
    });
  }

  /**
   * A successful failover, announced: an answer from a chain entry
   * names the declared target that was refused, its refusal, and the entry
   * that answered — each read from the record, which holds them all.
   */
  #announceChainAnswer(
    engine: EngineName,
    identity: { label: string | null; phase: string | null },
    agentId: number,
    agentRecord: RuntimeAgentRecord
  ): void {
    const answeredBy = agentRecord.answeredBy;
    const [declared] = advancesOf(agentRecord);
    if (answeredBy === null || answeredBy.entry === -1 || declared === undefined) {
      return;
    }
    this.#emitEvent({
      method: `${engine}/chainAdvanced`,
      params: {
        agentId,
        label: identity.label,
        phase: identity.phase,
        refused: declared.target,
        refusal: declared.failure,
        targetsRefused: advancesOf(agentRecord).length,
        refusals: advancesOf(agentRecord).map(attempt => ({
          target: attempt.target, failure: attempt.failure, classification: attempt.classification
        })),
        answeredBy
      },
      receivedAt: Date.now()
    });
  }

  /**
   * A failed attempt joins the record; the first one whose failure left a
   * declared chain unconsulted is announced, so a declaration that
   * did nothing for this failure says so rather than sitting inert. Later
   * attempts under the same decision are on the record, not repeated.
   */
  #pushFailedAttempt(record: RuntimeAgentRecord, attempt: RuntimeAgentAttemptRecord): void {
    const alreadyAnnounced = record.attempts.some((earlier) => earlier.chainDecision === "chain-not-consulted");
    record.attempts.push(attempt);
    if (attempt.chainDecision !== "chain-not-consulted" || alreadyAnnounced) {
      return;
    }
    this.#emitEvent({
      method: `${attempt.target.engine}/chainNotConsulted`,
      params: {
        agentId: record.id,
        label: record.label,
        phase: record.phase,
        attempt: attempt.attempt,
        target: attempt.target,
        failure: attempt.failure,
        classification: attempt.classification,
        chainEntries: (record.fallback?.length ?? 0) - (record.fallbackLeftOut?.length ?? 0)
      },
      receivedAt: Date.now()
    });
  }

  /**
   * The archive is observability: a bookkeeping failure must not reject (or,
   * on the success path, falsify) the agent whose work it records. Failures
   * surface as an event the CLI logs to stderr.
   */
  async #recordAgentSafely(record: RuntimeAgentRecord): Promise<void> {
    this.progress.noteAgentIdentity(record.id, {
      requestedModel: record.model, requestedEffort: record.effort,
      resolvedModel: record.resolvedModel, resolvedEffort: record.resolvedEffort
    });
    const disposition = workerDisposition(record, this.#closed ? this.#shutdownAgentStatus : null);
    if (disposition !== null) {
      this.progress.settleAgent(record.id, disposition,
        record.terminationCause ?? attemptedFailureAccount(record));
    }
    this.#writtenAgentRecords.delete(record.id);
    const attempts = [...record.attempts];
    await this.#recordArchiveWriteSafely(record.id, async () => {
      await this.#runRecorder?.recordAgent(record);
      this.#writtenAgentRecords.add(record.id);
      // Every record stays in memory until the run ends, for the judgements
      // made then and for a later write of it. A transcript is as long as its
      // session, so it is let go here: the archive holds it now, and a run
      // that keeps no archive has no use for it. One that could not be
      // archived is kept for the record's next write.
      for (const attempt of attempts) {
        const transcripts = attempt.transcripts;
        attempt.transcripts = withoutTranscriptContent(attempt).transcripts;
        if (attempt.target.engine === "agy") {
          for (const transcript of transcripts) await capturedAgyTranscript(transcript);
        }
      }
    });
  }

  /** The file that holds a worker's record; null where the run is not recorded or the latest write of it failed. */
  agentRecordFile(agentId: number): string | null {
    const archiveDir = this.#runRecorder?.archiveDir;
    return archiveDir === undefined || !this.#writtenAgentRecords.has(agentId) ? null : agentRecordFile(archiveDir, agentId);
  }

  /** Archive writes share one best-effort error-reporting contract. */
  async #recordArchiveWriteSafely(agentId: number, write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (error) {
      this.#emitEvent({
        method: "runRecord/writeFailed",
        params: { agentId, message: error instanceof Error ? error.message : String(error) },
        receivedAt: Date.now()
      });
    }
  }

  /** Bind transcript callbacks to one attempt and drain them before its outcome is recorded. */
  async #runRecordedAttempt(
    engine: EngineName,
    target: ChainTarget,
    invocation: EngineInvocation,
    context: EngineAttemptContext,
    agentId: number,
    startedAt: number,
    cwd: string
  ): Promise<EngineAttemptResult> {
    const recorder = this.#runRecorder;
    const record = this.#unsettledAgentRecords.get(agentId)?.record;
    const previousSpend = record?.attempts.flatMap((attempt) => attempt.tokenUsageEvents)
      .reduce((sum, event) => sum + event.last.totalTokens, 0) ?? 0;
    let attemptSpend = 0;
    const observedUsage: TokenUsageEvent[] = [];
    let observedModel: string | null = null;
    let observedEffort: string | null = null;
    let result: EngineAttemptResult | undefined;
    let active = true;
    const liveTranscript = LIVE_TRANSCRIPTS[engine];
    let transcriptPath: string | undefined;
    const pending = new Set<Promise<void>>();
    const enqueue = (write: () => Promise<void>): void => {
      if (!active) return;
      const operation = this.#recordArchiveWriteSafely(agentId, write);
      pending.add(operation);
      void operation.then(() => pending.delete(operation));
    };
    if (recorder !== null) {
      await this.#recordArchiveWriteSafely(agentId, () =>
        recorder.recordAttemptStart(agentId, {
          attempt: context.attempt,
          startedAt: new Date(startedAt).toISOString(),
          target: { engine: target.engine, model: target.model ?? null },
          namedTarget: target.namedTarget,
          ...(target.remap === undefined ? {} : { remap: target.remap.evidence }),
          ...(target.effortResolution == null ? {} : { effortResolution: target.effortResolution }),
          identity: record === undefined || record.session === null
            ? { resolvedModel: null, resolvedEffort: null }
            : { resolvedModel: record.resolvedModel, resolvedEffort: record.resolvedEffort }
        }));
    }
    this.progress.noteAgentTranscript(agentId, null);
    if (record?.session === null) record.context = null;
    if (record?.session === null && engine !== "claude") {
      this.progress.noteAgentIdentity(agentId, { resolvedModel: null, resolvedEffort: null });
    }
    try {
      // Each attempt passes the resource gate too. Capability discovery,
      // when needed, has already passed it before starting the substrate.
      // A denial is recorded and chained like any other substrate refusal.
      await this.#resourceGate.require(engine, cwd);
      result = await invocation.runAttempt({
        ...context,
        onLeanContext: (reason) => {
          if (!active || record === undefined || !target.lean || record.lean?.route === "unsupported") return;
          // The profile still protects the provider on every subsequent launch.
          record.lean = { requested: true, route: "unsupported", detail: reason };
          this.#noteUnhonoured(record, target, "lean", true, reason);
          enqueue(() => this.#recordUnhonoured(record));
        },
        onLiveEvidence: () => { if (active) context.onLiveEvidence?.(); },
        onWaiting: (wait) => { if (active) context.onWaiting?.(wait); },
        onOutput: () => { if (active) this.progress.noteAgentEvidence(agentId); },
        onIdentity: (identity) => {
          if (!active) return;
          observedModel = identity.resolvedModel;
          observedEffort = identity.resolvedEffort;
          this.progress.noteAgentIdentity(agentId, identity);
          if (recorder !== null) enqueue(() => recorder.recordAttemptIdentity(agentId, context.attempt, identity));
        },
        onUsage: (event) => {
          if (!active) return;
          observedUsage.push(event);
          attemptSpend += event.last.totalTokens;
          this.progress.noteAgentSpend(agentId, previousSpend + attemptSpend);
        },
        onContext: (occupancy) => {
          if (active && record !== undefined) record.context = occupancy;
          context.onContext?.(occupancy);
        },
        // The engine's row in LIVE_TRANSCRIPTS says which observer it is
        // handed; an engine with no row has no live transcript.
        ...(liveTranscript?.held === "archive" && recorder !== null ? {
          onTranscriptEvent: (event: unknown) => enqueue(async () => {
            const path = await recorder.appendLiveTranscript(agentId, context.attempt, event);
            if (path != null) this.progress.noteAgentTranscript(agentId, path);
          })
        } : liveTranscript?.held === "engine" ? {
          onTranscriptPath: (path: string) => {
            if (path === transcriptPath || !active) return;
            transcriptPath = path;
            if (recorder === null) {
              this.progress.noteAgentTranscript(agentId, path);
              return;
            }
            enqueue(async () => {
              try {
                await recorder.referenceEngineTranscript(agentId, context.attempt, path);
                this.progress.noteAgentTranscript(agentId, path);
              } catch (error) {
                transcriptPath = undefined;
                throw error;
              }
            });
          }
        } : {})
      });
      return result;
    } catch (error) {
      result = failedTurnResultOf(error) ?? undefined;
      if (result === undefined && error instanceof Error &&
        (observedUsage.length > 0 || observedModel !== null || observedEffort !== null)) {
        const transcript = partialTranscriptOf(error);
        const text = partialWorkerTextOf(error) ?? "";
        result = {
          text, deltaText: text, durationMs: null, firstDeltaMs: firstDeltaMsOf(error),
          items: {}, tokenUsageEvents: observedUsage,
          ...(observedModel === null ? {} : { resolvedModel: observedModel }),
          ...(observedEffort === null ? {} : { resolvedEffort: observedEffort }),
          ...(transcript === null ? {} : { transcripts: [transcript] })
        };
        attachFailedTurnResult(error, result);
      }
      throw error;
    } finally {
      active = false;
      await Promise.all(pending);
      try {
        if (result !== undefined) {
          // A final transcript read can fail after earlier polls reported usage.
          // Keep that observed account on the result the archive will consume.
          if (result.tokenUsageEvents.length === 0 && observedUsage.length > 0) {
            result.tokenUsageEvents = [...observedUsage];
          }
          if (record !== undefined) {
            this.progress.noteAgentIdentity(agentId, {
              resolvedModel: result.resolvedModel ?? (record.session === null ? null : record.resolvedModel),
              resolvedEffort: result.resolvedEffort ?? (record.session === null ? null : record.resolvedEffort)
            });
          }
          // The final result is the archive's canonical per-attempt accounting.
          // Replace the streamed subtotal instead of counting it twice.
          if (result.tokenUsageEvents.length > 0) {
            this.progress.noteAgentSpend(agentId, previousSpend + result.tokenUsageEvents
              .reduce((sum, event) => sum + event.last.totalTokens, 0));
          }
          // An attempt that stopped a command of its own and could not
          // establish its end says so on its result, whether it returned or
          // threw. The attempt record keeps that with the rest of the
          // result's diagnostics; this is the same account for whoever
          // watches the run, and it changes nothing about how the attempt
          // or the run ends.
          const stops = unestablishedStopsOf(result.diagnostics);
          if (stops.length > 0) {
            this.#emitEvent({
              method: `${engine}/attemptStopUnestablished`,
              params: { agentId, label: record?.label ?? null, attempt: context.attempt, stops },
              receivedAt: Date.now()
            });
          }
        }
      } catch { /* Observability cannot replace the attempt outcome. */ }
    }
  }

  /** Persist an ended attempt before a retry or fallback can replace its live evidence. */
  async #recordAttemptBeforeRetry(record: RuntimeAgentRecord, attempt: number, ledger: AttemptLedger): Promise<void> {
    const settled = record.attempts.at(-1);
    if (!this.#closed && boundRemains(ledger) && record.status === "in-progress" &&
      settled?.attempt === attempt && settled.status === "failed") {
      await this.#recordSettlementSafely(record.id, record);
    }
  }

  async #recordSettlementSafely(agentId: number, record: RuntimeAgentRecord): Promise<void> {
    if (this.#abandonedAgentIds.has(agentId)) {
      return;
    }
    await this.#recordAgentSafely(record);
  }

  /**
   * Outputs of every worker that finished successfully, in completion order.
   * The CLI reads this to assemble a partial result if the whole-workflow
   * timeout fires before the script returns.
   */
  completedOutputs(): readonly CompletedAgentOutput[] {
    return this.#completed;
  }

  /**
   * The worker tally for the run's end, or null before close() completes
   * it. Legs close() abandons (no outcome ever observed) count `unsettled`
   * by its own decision; every other leg is counted from what its durable
   * record settled to during teardown — cut short where the run's ending
   * is the recorded cause, done/failed where the leg settled on its own
   * account — so the sentinel's figures and the archive's records state
   * the same thing, including for a leg that outraced teardown.
   */
  shutdownTally(): ShutdownTally | null {
    return this.#shutdownTally;
  }

  /**
   * The legs the run's ending left unfinished, by identity and disposition:
   * `cut-short` legs are the tally's `cutShort` bucket (torn down with a
   * `run-<status>` cause on the record); `abandoned` legs are its
   * `unsettled` bucket (the run ended before their dispatch record landed).
   * Empty before close(). The launcher names each on stderr after a body
   * that returned with it in flight.
   */
  unfinishedLegs(): readonly UnfinishedLeg[] {
    return this.#unfinishedLegs;
  }

  close(status: "failed" | "timed-out" | "interrupted" = "interrupted", occasion: RunCloseOccasion = "run-ended"): Promise<void> {
    // First close wins, whole: a second call must not re-run teardown or
    // rebuild the tally from post-teardown progress totals (which count
    // run-caused settlements as failures — exactly the
    // indistinguishability the record-derived tally exists to avoid).
    this.#closeRun ??= this.#closeOnce(status, occasion);
    return this.#closeRun;
  }

  async #closeOnce(status: "failed" | "timed-out" | "interrupted", occasion: RunCloseOccasion): Promise<void> {
    this.#shutdownAgentStatus = status;
    this.#closeOccasion = occasion;
    this.#closed = true;
    this.#runEnded.abort();
    // Said before anything below cancels a worker, so every stop the
    // teardown causes is known as the run's and none is taken for an
    // attempt's own (`StopOccasion`).
    this.#engines.runEnding();
    // Teardown rejects every open call's promise with the run's own
    // settlement. A script that returned without awaiting a call is not
    // listening, and Node would raise the unhandled rejection as an
    // uncaught exception — ending, as a failure, a run that has ended
    // cleanly. Marked handled here, before any teardown, so the rejection
    // stays the launcher's own; a caller still awaiting the leg is
    // unaffected. Every settlement teardown produces is then read from the
    // records below, not from what escaped.
    for (const call of this.#openCalls) {
      void call.outward?.catch(() => undefined);
    }
    // The in-flight legs are classified here, before the first await, and
    // the classification decides what teardown *does*: a leg whose
    // dispatch-time record write is still in flight — a call started in the
    // same tick as the body's return, say — has no outcome to observe and
    // is abandoned (a writer that never completes is exactly this shape, so
    // the write is never awaited here), while a leg past dispatch — queued
    // at admission or on the wire — is settled by teardown. The tally is not
    // taken from this classification: it is derived after teardown from
    // what each leg's record actually says, so a leg that settles on its
    // own account while teardown runs is counted as its record reads
    // (done, or failed) rather than as cut short.
    const inFlight = [...this.#unsettledAgentRecords.entries()].filter(
      ([, { record }]) => record.status === "in-progress"
    );
    const abandoning = inFlight.filter(([, { stage }]) => stage === "dispatching").map(([, { record }]) => record);
    const closing = inFlight.filter(([, { stage }]) => stage === "admitting");
    // Armed before any teardown so no settlement can slip between the
    // classification and the wait.
    const settlementBarrier = Promise.all(closing.map(([agentId]) => this.#settledSignal(agentId)));
    const totalsAtClose = this.progress.snapshot().totals;
    // Held workers start closing now, but the wait for them overlaps the
    // engines' teardown below: a session with a server-held turn in flight
    // settles only when its transport dies, so awaiting sessions strictly
    // first would deadlock the interrupt path. Every run end still leaves
    // no held session live — the wait completes before close returns.
    const sessionCloses = Promise.allSettled([...this.#workerSessions].map((session) => session.close()));
    // Open holds are abandoned with the run: the waits reject, and each
    // wait's own cleanup removes its published hold file.
    this.#holdManager?.close();
    const holdCloses = Promise.allSettled([...this.#openHolds]);
    this.#admission.close();
    const abandonedEvidence = abandoning.map((record) => {
      // The harness knows only that this leg outlived the run. Keep the
      // dispatch evidence and name that absence of an observed outcome —
      // and why the run closed, since the record has no attempt to say.
      this.#abandonedAgentIds.add(record.id);
      record.status = "abandoned";
      record.terminationCause = this.#closeCause("dispatching");
      // A late dispatch continuation can mutate the in-memory record, but
      // cannot publish another settlement. Count the evidence being
      // archived here, matching progress's final first settlement.
      return { id: record.id, label: record.label, status: record.status, terminationCause: record.terminationCause };
    });
    await Promise.all(abandoning.map((record) => this.#recordAgentSafely(record)));
    // Teardown failures are collected, never thrown mid-cleanup: cleanup
    // runs to completion first, then close() rejects carrying every cause —
    // a silently discarded engine or session teardown failure would leave
    // a cancelled run's failure unattributable.
    const teardownFailures: unknown[] = [];
    try {
      await this.#engines.close();
    } catch (error) {
      teardownFailures.push(error);
    }
    for (const result of await sessionCloses) {
      if (result.status === "rejected") {
        teardownFailures.push(result.reason);
      }
    }
    this.#workerSessions.clear();
    await holdCloses;
    // Teardown has now reached every classified leg (engine close cancels
    // active invocations; admission and scheduler close reject queued
    // ones), so this wait is bounded by the cancellation contract — and
    // once it resolves, each leg's record holds its final disposition.
    await settlementBarrier;
    let done = totalsAtClose.done;
    let failed = totalsAtClose.failed;
    let cutShort = totalsAtClose.cutShort;
    let unsettled = totalsAtClose.unsettled;
    const unfinished: UnfinishedLeg[] = [];
    for (const record of [...abandonedEvidence, ...closing.map(([, { record }]) => record)]) {
      switch (workerDisposition(record, status)) {
        case "done":
          done += 1;
          break;
        case "failed":
          failed += 1;
          break;
        case "cut-short":
          cutShort += 1;
          unfinished.push({ id: record.id, label: record.label, disposition: "cut-short" });
          break;
        case "unsettled":
          unsettled += 1;
          unfinished.push({ id: record.id, label: record.label, disposition: "abandoned" });
          break;
        case null:
          throw new Error(`agent ${record.id} remained in progress after run teardown`);
      }
    }
    this.#shutdownTally = { done, failed, cutShort, unsettled };
    this.#unfinishedLegs = unfinished;
    if (teardownFailures.length === 1) {
      throw teardownFailures[0];
    }
    if (teardownFailures.length > 1) {
      throw new AggregateError(teardownFailures, "run teardown failed to end cleanly");
    }
  }

  /**
   * Resolves when the identified leg's settlement bookkeeping has finished —
   * its record status, cause, and settlement write are all final. Already
   * settled resolves immediately.
   */
  #settledSignal(agentId: number): Promise<void> {
    if (!this.#unsettledAgentRecords.has(agentId)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const waiters = this.#settlementWaiters.get(agentId) ?? [];
      waiters.push(resolve);
      this.#settlementWaiters.set(agentId, waiters);
    });
  }

  /** The one place a leg leaves the unsettled set; wakes any close() waiting on it. */
  #noteAgentSettled(agentId: number): void {
    this.#unsettledAgentRecords.delete(agentId);
    const waiters = this.#settlementWaiters.get(agentId);
    if (waiters !== undefined) {
      this.#settlementWaiters.delete(agentId);
      for (const waiter of waiters) {
        waiter();
      }
    }
  }

  /**
   * The run's own settlement, seen from inside a worker's turn, or null when
   * the engine failed on its own account. A run interrupt or whole-run
   * timeout reaches an in-flight turn as whatever its transport noticed
   * first — a closed app-server, an aborted poll — so that symptom names the
   * run's exit rather than the turn's cause. Agent and attempt both read
   * their cause from here, so a record cannot disagree with its own attempts.
   */
  #runSettlementCause(error: unknown, dispatch: "in-flight" | "queued" = "in-flight"): TerminalErrorRecord | null {
    // A substrate refusal wraps the transport's own error; a closed run's
    // latch is read through it, so a leg torn down mid-open settles as the
    // run's ending and not as the substrate refusing.
    const substrate = error instanceof SubstrateRefusedError ? error.cause : error;
    if (
      this.#closed &&
      (isRunEnding(error) || error instanceof EngineShutdownError ||
        error instanceof TurnTimeoutError || substrate instanceof AppServerExitedError)
    ) {
      return this.#closeCause(dispatch);
    }
    // Ctrl-C reaches git in the terminal's foreground group as well as the
    // launcher, so a checkout it stopped fails like any other. What git says
    // of that is the interrupt's symptom.
    if (this.#closed && error instanceof WorktreeCreationError) {
      return this.#closeCause("placing");
    }
    return null;
  }

  /**
   * The cause the run's close writes on a leg it settles: the kind carries
   * the run's status, the message says how far the leg got — a queued leg's
   * turn never reached an engine, so claiming it was in flight would claim
   * a dispatch that never happened — and why the run is closing. After a
   * body that returned, the message names the return, never "the run
   * ended", so a record read cold beside a `complete` manifest does not
   * contradict it; it does not claim the run completed, because the seal
   * comes after this and a failed teardown can still end the run `failed`.
   */
  #closeCause(stage: CloseStage): TerminalErrorRecord {
    return {
      kind: runEndingFailureKind(this.#shutdownAgentStatus),
      message:
        this.#closeOccasion === "body-returned"
          ? `${BODY_RETURNED}; ${BODY_RETURNED_LEG[stage]}`
          : `the run ended (${this.#shutdownAgentStatus}) ${RUN_ENDED_LEG[stage]}`
    };
  }

  /**
   * Settles a record's terminal status *and* the cause that produced it, so
   * the two can never disagree.
   */
  #settleTerminalStatus(record: RuntimeAgentRecord, error: unknown, dispatch: "in-flight" | "queued" = "in-flight"): void {
    const settlement = this.#runSettlementCause(error, dispatch);
    if (settlement !== null) {
      record.status = this.#shutdownAgentStatus;
      record.terminationCause = settlement;
      return;
    }
    this.#settleWorkerFailure(record, error);
  }

  /** Settle the worker's own failure without consulting a later run ending. */
  #settleWorkerFailure(record: RuntimeAgentRecord, error: unknown): void {
    if (error instanceof TurnTimeoutError) {
      record.status = "timed-out";
      record.terminationCause = {
        kind: error.deadline.kind === "request" ? "request-timeout" : "turn-timeout",
        message: error.message
      };
      return;
    }
    const lastFailure = record.attempts.at(-1)?.failure ?? null;
    if (lastFailure !== null && isTimeoutFailureKind(lastFailure.kind)) {
      record.status = "timed-out";
      record.terminationCause = { kind: lastFailure.kind, message: lastFailure.message };
      return;
    }
    record.status = "failed";
    // A final failed attempt carries the engine's account. A completed
    // attempt followed by a close failure needs a separate terminal cause;
    // an earlier attempt's failure does not explain why this call ended.
    // An agent refused before any attempt was observed — an unknown model
    // rejected at dispatch, a placement that never opened — has no such
    // entry, and leaving this null there publishes a bare `failed` while
    // the engine's rejection is legible in the run's own output. The cause
    // is then taken from the account the runtime is holding, never
    // synthesised from the status.
    // So does a chain step refused before its first attempt: the last
    // attempt is then the earlier target's, which the call moved on from.
    record.terminationCause = lastAttemptLeavesCauseUnsaid(record) || attemptedFailureAccount(record) === null
      ? failedWithoutAttemptCause(error, record.attempts.length > 0)
      : null;
  }

  /**
   * One target's placement, invocation, and bounded attempts. Resolves to
   * the target's settled outcome, or `refused` when the target failed for
   * availability with a chain entry still to try (the chain loop then
   * moves on, the refused target's placement already closed here).
   */
  async #runAgent(
    engine: EngineAdapter,
    prompt: string,
    options: Partial<AgentOptions>,
    agentId: number,
    agentRecord: RuntimeAgentRecord,
    target: ChainTarget,
    ledger: AttemptLedger,
    chainRemains: boolean
  ): Promise<AgentExecutionOutcome> {
    let stale = false;
    const attempts: TargetAttempts = { target, ledger, chainRemains, redispatch: () => { stale = true; } };
    const placed = await this.#prepareTarget(agentRecord, agentId, attempts, () => this.#openPlacement(options, agentRecord, target));
    if ("outcome" in placed) return placed.outcome;
    const placement = placed.prepared;
    agentRecord.resolvedCwd = placement.cwd;
    this.progress.noteAgentWorktree(agentId, placement.worktree?.path ?? null);
    agentRecord.isolation = options.isolation ?? null;
    /** The worker the attempts are run on; null where the next one needs a fresh one. */
    let worker: EngineInvocation | null = null;
    const retire = async (): Promise<void> => {
      const retired = worker;
      worker = null;
      await retired?.close?.();
    };
    const dispatch = async (): Promise<EngineInvocation> => {
      if (stale) await retire();
      stale = false;
      worker ??= await this.#dispatchHonoured(agentRecord, engine, target, async () => {
        const effortResolution = await this.#resolveEffortFor(agentRecord, engine, target);
        const preparedStrip = await this.#prepareStripFor(agentRecord, engine, options, placement.cwd);
        if (this.#closed) throw new EngineShutdownError(engine.name);
        return engine.createInvocation(prompt, {
          ...this.#engineTurnOptions(options, placement.cwd),
          ...(effortResolution === null ? {} : { effort: effortResolution.dispatched, effortResolution }),
          ...(preparedStrip !== undefined ? { preparedStrip } : {})
        });
      });
      return worker;
    };
    const invocation: EngineInvocation = {
      runAttempt: (context) => this.#dispatchHonoured(agentRecord, engine, target,
        async () => (await dispatch()).runAttempt(context), retire)
    };
    let completion: AgentExecutionCompletion | undefined;
    try {
      await this.#judgeOptions(agentRecord, engine, target, {
        strip: agentRecord.strip?.requested ?? [], lean: agentRecord.lean !== null, compaction: undefined
      });
      const preparation = await this.#prepareTarget(agentRecord, agentId, attempts, dispatch);
      if ("outcome" in preparation) {
        completion = { ok: true, execution: preparation.outcome };
      } else if (options.schema !== undefined) {
        completion = {
          ok: true,
          execution: await this.#runSchemaAgent(
            engine.name,
            invocation,
            { ...options, schema: options.schema },
            agentId,
            agentRecord,
            attempts
          )
        };
      } else {
        completion = {
          ok: true,
          execution: await this.#runTextAgent(engine.name, invocation, options, agentId, agentRecord, attempts)
        };
      }
    } catch (error) {
      completion = { ok: false, error };
    } finally {
      try {
        try {
          await retire();
        } catch (error) {
          // Preserve the established rule that invocation shutdown replaces
          // the worker completion; finalisation must not replace either one.
          completion = { ok: false, error };
        }
      } finally {
        try {
          const worktree = await this.#placement.close(placement);
          if (worktree !== null) {
            const answered = completion?.ok === true && completion.execution.status === "complete";
            this.#emitWorktreeFinished(this.#publishWorktree(agentRecord, {
              ...worktree,
              madeBy: worktreeMaker(placement.openedFor),
              answeredBy: answered ? lastWorktreeAttempt(agentRecord) : null
            }));
          }
        } catch (error) {
          if (placement.worktree !== undefined) {
            // Finalisation did not prove that the branch was unchanged or
            // removed. Retain the recoverable identity conservatively. The
            // call fails on this, so it has no answer for the worktree to hold.
            const worktree = this.#publishWorktree(agentRecord, {
              ...unknownWorktreeRecord(placement.worktree), madeBy: worktreeMaker(placement.openedFor), answeredBy: null
            });
            this.#emitFinalisationFailed({ agentId }, worktree, error);
          }
          if (completion?.ok !== false) {
            completion = { ok: false, error };
          }
        }
      }
    }

    if (completion === undefined) {
      throw new Error("agent execution ended without a result");
    }
    if (!completion.ok) {
      throw completion.error;
    }
    if (completion.execution.status === "complete") {
      agentRecord.answeredBy = {
        entry: target.entry,
        engine: target.engine,
        model: agentRecord.attempts.at(-1)?.resolvedModel ?? null
      };
    }
    return completion.execution;
  }

  /**
   * Open a call's or session's placement. A worktree that could not be made
   * and could not all be taken away again, or may be written back, is
   * published as one left behind.
   */
  async #openPlacement(options: Partial<AgentOptions>, agentRecord: RuntimeAgentRecord, target: ChainTarget): Promise<OpenedPlacement> {
    const openedFor = { record: agentRecord, target, attemptsBefore: agentRecord.attempts.length };
    try {
      const placement = await this.#placement.open({
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.isolation !== undefined ? { isolation: options.isolation } : {})
      }, this.#runEnded.signal);
      return { ...placement, openedFor };
    } catch (error) {
      if (error instanceof WorktreeCreationError && error.left !== null) {
        agentRecord.resolvedCwd = error.left.path;
        const { path, branch, madeBy, answeredBy } = this.#publishWorktree(agentRecord, {
          ...unknownWorktreeRecord(error.left), madeBy: worktreeMaker(openedFor), answeredBy: null
        });
        this.#emitEvent({
          method: "worktree/leftBehind",
          params: { agentId: agentRecord.id, path, branch, remains: error.remains, unseen: error.unseen, madeBy, answeredBy },
          receivedAt: Date.now()
        });
      }
      throw error;
    }
  }

  /** Each turn's record says whether the worktree holds that turn's answer, and the run's list names the latest turn that answered. */
  async #publishSessionWorktree(state: WorkerSessionState, { openedFor }: OpenedPlacement, finished: IsolatedWorktreeRecord): Promise<RunWorktree> {
    const madeBy = worktreeMaker(openedFor);
    const answered = (record: RuntimeAgentRecord): boolean => record.session?.compaction === undefined && record.answeredBy !== null;
    const latest = state.records.findLast(answered);
    const worktree = { ...finished, madeBy, answeredBy: latest === undefined ? null : lastWorktreeAttempt(latest) };
    this.worktrees.push(worktree);
    for (const record of state.records) {
      this.#setWorktreeRecord(record, { ...worktree, answeredBy: answered(record) ? lastWorktreeAttempt(record) : null });
      await this.#recordAgentSafely(record);
    }
    return worktree;
  }

  #publishWorktree(agentRecord: RuntimeAgentRecord, worktree: RunWorktree): RunWorktree {
    this.worktrees.push(worktree);
    this.#setWorktreeRecord(agentRecord, worktree);
    return worktree;
  }

  #setWorktreeRecord(agentRecord: RuntimeAgentRecord, worktree: RunWorktree): void {
    if (worktree.changed) agentRecord.worktrees.push(worktree);
    agentRecord.worktree = {
      branch: worktree.branch,
      baseCommit: worktree.baseCommit,
      state: worktree.state,
      tipCommit: worktree.tipCommit,
      changed: worktree.changed,
      removed: worktree.removed
    };
  }

  /**
   * The one `worktree/finished` shape, for an agent call's worktree and a
   * held session's alike. A failed finalisation raises
   * `worktree/finalisationFailed` instead, so `state` here is never
   * `unknown`.
   */
  #emitWorktreeFinished(worktree: RunWorktree): void {
    this.#emitEvent({
      method: "worktree/finished",
      params: {
        path: worktree.path,
        branch: worktree.branch,
        tipCommit: worktree.tipCommit,
        state: worktree.state,
        changed: worktree.changed,
        removed: worktree.removed,
        madeBy: worktree.madeBy,
        answeredBy: worktree.answeredBy
      },
      receivedAt: Date.now()
    });
  }

  #emitFinalisationFailed(owner: { agentId: number } | { sessionId: number }, worktree: RunWorktree, error: unknown): void {
    this.#emitEvent({
      method: "worktree/finalisationFailed",
      params: {
        ...owner,
        path: worktree.path,
        branch: worktree.branch,
        message: failureFromError(error).message,
        madeBy: worktree.madeBy,
        answeredBy: worktree.answeredBy
      },
      receivedAt: Date.now()
    });
  }

  /**
   * The bounded-attempt loop for a text call on one target: the trimmed
   * answer, the exhausted collapse, or `refused` for the chain — the same
   * three settlements as the schema loop, so the two call shapes cannot
   * drift apart on how a worker's failure reaches the script. A
   * thrown transport error leaves the loop as a throw so the settlement
   * reads its evidence (a turn deadline settles `timed-out`, a run ending
   * settles as the run's own cause); whether it then resolves as a value
   * is `#executeAgent`'s one judgement, never the loop's.
   */
  async #runTextAgent(
    engine: EngineName,
    invocation: EngineInvocation,
    options: Partial<AgentOptions>,
    agentId: number,
    agentRecord: RuntimeAgentRecord,
    attempts: TargetAttempts
  ): Promise<AgentExecutionOutcome> {
    let previousFailure: PreviousAttemptFailure | undefined;
    let lastThrown: unknown;

    while (boundRemains(attempts.ledger)) {
      if (previousFailure !== undefined || lastThrown !== undefined) this.#announceRetry(engine, agentRecord);
      const attempt = ++attempts.ledger.dispatched;
      lastThrown = undefined;
      this.progress.noteAttempt(agentId, attempt);
      const startedAt = Date.now();
      try {
        const result = await this.#runRecordedAttempt(engine, attempts.target, invocation, {
          attempt,
          onLiveEvidence: () => this.progress.noteAgentEvidence(agentId),
          onWaiting: (wait) => this.progress.noteAgentWaiting(agentId, wait),
          ...(previousFailure !== undefined ? { previousFailure } : {})
        }, agentId, startedAt, agentRecord.resolvedCwd);
        attempts.ledger.worker.spawned = true;
        this.#recordResolvedUnpinnedModel(engine, options, agentId, agentRecord, result);
        recordTurnMetadata(agentRecord, result);
        const operationalFailure = this.#recordOperationalFailure(agentRecord, attempt, startedAt, result, attempts);
        if (operationalFailure !== undefined) {
          if (operationalFailure.refused) {
            return { status: "refused" };
          }
          if (operationalFailure.settles) {
            // A failure no retry can change: the call settles on it, the
            // attempt just recorded carrying its account.
            return { status: "failed", value: null };
          }
          previousFailure = operationalFailure.failure;
          continue;
        }
        const text = result.text.trim();
        if (text.length > 0) {
          attempts.ledger.answered += 1;
          agentRecord.attempts.push(
            attemptRecord(attempt, attempts.target, "complete", null, result.text, result.text, startedAt, result)
          );
          return { status: "complete", value: text };
        }
        const failure: EngineAttemptFailure = {
          kind: "empty-output",
          message: `agent returned empty text on attempt ${attempt}`
        };
        previousFailure = failure;
        this.#recordAnsweredFailure(agentRecord, attempt, failure, result.text, startedAt, result, attempts);
      } catch (error) {
        const thrown = this.#recordThrownFailure(agentRecord, attempt, error, startedAt, attempts);
        if (thrown.refused) {
          return { status: "refused" };
        }
        if (thrown.leaves) {
          throw error;
        }
        if (thrown.settles) {
          // A failure no retry can change: the call settles on it, with
          // this throw as its cause.
          return { status: "failed", value: null, cause: error };
        }
        // A dispatched worker's thrown failure — a deadline, a transport
        // error, a thread the app-server declared failed — is one more
        // spent attempt under the one retry rule: the next attempt carries
        // it as the worker's previous failure, and the last one carries it
        // out as the exhausted outcome's cause. A refusal reached no worker,
        // so it is nothing one could correct: the next attempt still carries
        // the last failure a worker made.
        if (!(error instanceof PreSpawnAuthorError)) previousFailure = thrown.failure;
        lastThrown = error;
      } finally {
        await this.#recordAttemptBeforeRetry(agentRecord, attempt, attempts.ledger);
      }
    }

    return {
      status: "failed",
      value: null,
      ...(lastThrown !== undefined ? { cause: lastThrown } : {})
    };
  }

  /**
   * The bounded-attempt loop for a schema call on one target: the
   * validated value, the exhausted collapse, or `refused` for the chain.
   */
  async #runSchemaAgent(
    engine: EngineName,
    invocation: EngineInvocation,
    options: Partial<AgentOptions> & { schema: JsonSchema },
    agentId: number,
    agentRecord: RuntimeAgentRecord,
    attempts: TargetAttempts
  ): Promise<AgentExecutionOutcome> {
    let previousFailure: PreviousAttemptFailure | undefined;
    let lastThrown: unknown;

    while (boundRemains(attempts.ledger)) {
      if (previousFailure !== undefined || lastThrown !== undefined) this.#announceRetry(engine, agentRecord);
      const attempt = ++attempts.ledger.dispatched;
      lastThrown = undefined;
      this.progress.noteAttempt(agentId, attempt);
      const startedAt = Date.now();
      try {
        const result = await this.#runRecordedAttempt(engine, attempts.target, invocation, {
          attempt,
          onLiveEvidence: () => this.progress.noteAgentEvidence(agentId),
          onWaiting: (wait) => this.progress.noteAgentWaiting(agentId, wait),
          ...(previousFailure !== undefined ? { previousFailure } : {})
        }, agentId, startedAt, agentRecord.resolvedCwd);
        attempts.ledger.worker.spawned = true;
        this.#recordResolvedUnpinnedModel(engine, options, agentId, agentRecord, result);
        recordTurnMetadata(agentRecord, result);
        const operationalFailure = this.#recordOperationalFailure(agentRecord, attempt, startedAt, result, attempts);
        if (operationalFailure !== undefined) {
          if (operationalFailure.refused) {
            return { status: "refused" };
          }
          if (operationalFailure.settles) {
            // A failure no retry can change: the call settles on it, the
            // attempt just recorded carrying its account.
            return { status: "failed", value: null };
          }
          previousFailure = operationalFailure.failure;
          continue;
        }
        // A silent worker (timeout, hang) is not a JSON problem: label it
        // empty-output so records and retry nudges point at the real failure.
        if (result.text.trim().length === 0) {
          const failure: EngineAttemptFailure = {
            kind: "empty-output",
            message: `agent returned empty text on attempt ${attempt}`
          };
          previousFailure = failure;
          this.#recordAnsweredFailure(agentRecord, attempt, failure, result.text, startedAt, result, attempts);
          continue;
        }
        const selection = selectLastValidJsonFromText(result.text, options.schema);
        if (selection.kind === "invalid-json") {
          const failure: EngineAttemptFailure = {
            kind: "invalid-json",
            message: "agent output did not contain parseable JSON"
          };
          previousFailure = failure;
          this.#recordAnsweredFailure(agentRecord, attempt, failure, result.text, startedAt, result, attempts);
          continue;
        }
        if (selection.kind === "valid") {
          attempts.ledger.answered += 1;
          agentRecord.parseRoute = selection.parsed.source;
          agentRecord.attempts.push(
            attemptRecord(attempt, attempts.target, "complete", null, result.text, selection.parsed.value, startedAt, result)
          );
          return {
            status: "complete",
            value: selection.parsed.value
          };
        }
        const failure: EngineAttemptFailure = {
          kind: "schema-validation",
          message: JSON.stringify(selection.validation.errors ?? [])
        };
        previousFailure = failure;
        this.#recordAnsweredFailure(agentRecord, attempt, failure, result.text, startedAt, result, attempts);
      } catch (error) {
        const thrown = this.#recordThrownFailure(agentRecord, attempt, error, startedAt, attempts);
        if (thrown.refused) {
          return { status: "refused" };
        }
        if (thrown.leaves) {
          throw error;
        }
        if (thrown.settles) {
          // A failure no retry can change: the call settles on it, with
          // this throw as its cause.
          return { status: "failed", value: null, cause: error };
        }
        // A dispatched worker's thrown failure — a deadline, a transport
        // error, a thread the app-server declared failed — is one more
        // spent attempt under the one retry rule: the next attempt carries
        // it as the worker's previous failure, and the last one carries it
        // out as the exhausted outcome's cause. A refusal reached no worker,
        // so it is nothing one could correct: the next attempt still carries
        // the last failure a worker made.
        if (!(error instanceof PreSpawnAuthorError)) previousFailure = thrown.failure;
        lastThrown = error;
      } finally {
        await this.#recordAttemptBeforeRetry(agentRecord, attempt, attempts.ledger);
      }
    }

    return {
      status: "failed",
      value: null,
      ...(lastThrown !== undefined ? { cause: lastThrown } : {})
    };
  }

  /**
   * An attempt the worker answered badly (empty, unparseable, off-schema):
   * an output failure, so it consumes an attempt and never advances the
   * chain.
   */
  #recordAnsweredFailure(
    record: RuntimeAgentRecord,
    attempt: number,
    failure: EngineAttemptFailure,
    rawOutput: string,
    startedAt: number,
    result: TurnResult,
    attempts: TargetAttempts
  ): void {
    attempts.ledger.answered += 1;
    const classification = this.#classify(attempts.target.engine, failure, null, result.diagnostics);
    this.#pushFailedAttempt(
      record,
      attemptRecord(
        attempt,
        attempts.target,
        "failed",
        failure,
        rawOutput,
        null,
        startedAt,
        result,
        null,
        null,
        null,
        classification,
        chainDecisionAfter(attempts, classification, boundRemains(attempts.ledger))
      )
    );
  }

  /**
   * An engine-classified operational failure riding a returned result (the
   * Claude and opencode adapters' shape). Recorded with its class; an
   * availability class with a chain entry remaining reports `refused` and
   * consumes no attempt — the worker never answered. A failure that stays on
   * its target and that no retry can change reports `settles`
   * (`settlesWithoutRetry`): its attempt is spent, and the loop runs no
   * other. One over an option the target can be asked without spends none,
   * and the next attempt runs without it (`#withdrawFailed`).
   */
  #recordOperationalFailure(
    record: RuntimeAgentRecord,
    attempt: number,
    startedAt: number,
    result: EngineAttemptResult,
    attempts: TargetAttempts
  ): { failure: PreviousAttemptFailure; refused: boolean; settles: boolean } | undefined {
    if (result.attemptFailure === undefined) {
      return undefined;
    }
    const failure = diagnoseAttemptFailure({
      engine: attempts.target.engine,
      failure: result.attemptFailure,
      appServerDiagnostic: null,
      diagnostics: result.diagnostics,
      lean: attempts.target.lean,
      credentials: declaredCredentials(attempts.target.engine, this.#workerEnvironment[attempts.target.engine])
    });
    if (failure.kind === "effort-rejected") {
      delete result.resolvedEffort;
      record.resolvedEffort = null;
    }
    const classification = this.#classify(attempts.target.engine, failure, null, result.diagnostics);
    const refused = classification.class === "availability" && attempts.chainRemains;
    /** The target as this attempt was dispatched to it: a withdrawal is for the next. */
    const dispatchedTo = { ...attempts.target };
    const relaxed = !refused && this.#withdrawFailed(record, attempts, failure);
    if (!refused && !relaxed) {
      attempts.ledger.answered += 1;
    }
    const settles = !refused && !relaxed && settlesWithoutRetry(failure);
    this.#pushFailedAttempt(
      record,
      attemptRecord(
        attempt,
        dispatchedTo,
        "failed",
        failure,
        // Returned operational failures use empty text when the worker
        // produced nothing; an answered empty string takes the output path.
        result.text === "" ? null : result.text,
        null,
        startedAt,
        result,
        result.workerExit ?? null,
        null,
        null,
        classification,
        chainDecisionAfter(attempts, classification, !refused && !settles && boundRemains(attempts.ledger))
      )
    );
    const timeLimit = failure.kind === "claude-poll-timeout" ? record.options.timeoutMs : null;
    return { failure: carriedToRetry(attempts.target.engine, failure, timeLimit), refused, settles };
  }

  /**
   * A thrown failure (the Codex transport's shape, and any engine's
   * unexpected rejection): recorded with the terminalisation invariant's
   * evidence and its class. A run-settlement cause is never a refusal —
   * the run is ending, not the target. `leaves` says the loop rethrows it
   * (`#crossesSpawnBoundary`).
   */
  #recordThrownFailure(
    record: RuntimeAgentRecord,
    attempt: number,
    error: unknown,
    startedAt: number,
    attempts: TargetAttempts
  ): { refused: boolean; leaves: boolean; failure: PreviousAttemptFailure; settles: boolean } {
    const observed = diagnoseAttemptFailure({
      engine: attempts.target.engine,
      failure: failureFromError(error),
      appServerDiagnostic: appServerDiagnosticOf(error),
      diagnostics: failedTurnResultOf(error)?.diagnostics,
      lean: attempts.target.lean,
      credentials: declaredCredentials(attempts.target.engine, this.#workerEnvironment[attempts.target.engine])
    });
    const failedResult = failedTurnResultOf(error);
    if (error instanceof CapabilityStripUnsupportedError && record.strip !== null) {
      // The route was recorded before the engine found it did not hold.
      record.strip = { ...record.strip, enforcement: {} };
    }
    if (observed.kind === "effort-rejected") {
      if (failedResult !== null) delete failedResult.resolvedEffort;
      record.resolvedEffort = null;
    }
    if (failedResult !== null) {
      recordTurnMetadata(record, failedResult);
    }
    // Terminalisation invariant: a failed turn's attempt record carries
    // whatever the worker had said before it died, not a bare null —
    // and how the process died, when the engine observed it.
    //
    // A run that ends under an in-flight turn tears the transport down
    // itself, so the symptom the turn observed ("app-server closed")
    // describes the run's exit and not the attempt's cause. The cause
    // the runtime knows is named as the failure, and the observation is
    // kept beside it rather than published as the reason.
    const settlement = this.#runSettlementCause(error);
    const failure = settlement ?? observed;
    const appServerDiagnostic = appServerDiagnosticOf(error);
    const classification = this.#classify(attempts.target.engine, failure, appServerDiagnostic, failedResult?.diagnostics);
    const refused = settlement === null &&
      ((classification.class === "availability" && attempts.chainRemains) || this.#passesOver(error, attempts));
    if (!(error instanceof PreSpawnAuthorError)) attempts.ledger.worker.spawned = true;
    const leaves = !refused && this.#crossesSpawnBoundary(error, attempts.ledger.worker);
    // A substrate that refused a call with no worker yet produced no
    // answer whether or not a chain entry remains: the dispatch is
    // numbered and recorded with its class, but the bound is not spent on
    // it — the call advances the chain or throws, never retries. Once a
    // worker has existed, the refusal spends an attempt like any failure.
    /** The target as this attempt was dispatched to it: a withdrawal is for the next. */
    const dispatchedTo = { ...attempts.target };
    const relaxed = !refused && !leaves && this.#withdrawFailed(record, attempts, observed);
    if (!refused && !relaxed && !(leaves && error instanceof SubstrateRefusedError)) {
      attempts.ledger.answered += 1;
    }
    const partialTranscript = partialTranscriptOf(error);
    const firstDeltaMs = firstDeltaMsOf(error);
    const observedResult =
      failedResult ??
      (partialTranscript !== null || firstDeltaMs !== null
        ? {
            ...(partialTranscript !== null ? { transcripts: [partialTranscript] } : {}),
            ...(firstDeltaMs !== null ? { firstDeltaMs } : {})
          }
        : null);
    // The loop's own next step, read from the same facts it acts on: a
    // boundary throw leaves, a failure no retry can change settles, anything
    // else retries while the bound lasts. A run ending decides nothing. An
    // author error other than a substrate's refusal is about what the call
    // asked for, which a retry would only ask again.
    const settles = (!relaxed && settlesWithoutRetry(failure)) ||
      (error instanceof PreSpawnAuthorError && !(error instanceof SubstrateRefusedError));
    const retries = !refused && !leaves && !settles && boundRemains(attempts.ledger);
    this.#pushFailedAttempt(
      record,
      { ...attemptRecord(
        attempt,
        dispatchedTo,
        "failed",
        failure,
        partialWorkerTextOf(error),
        null,
        startedAt,
        observedResult,
        workerExitStatusOf(error),
        appServerDiagnostic,
        settlement === null ? null : observed,
        classification,
        settlement === null ? (refused ? "advanced" : chainDecisionAfter(attempts, classification, retries)) : null
      ), ...(wasUndispatched(error) ? { dispatched: false as const } : {}) }
    );
    const timeLimit = error instanceof TurnTimeoutError && error.deadline.kind === "turn" ? error.deadline.timeoutMs : null;
    return { refused, leaves, failure: carriedToRetry(attempts.target.engine, observed, timeLimit), settles };
  }

  /**
   * Whether the chain steps past an entry that the machine's effort bounds
   * rule out, as only its engine could say. No worker was asked, so nothing
   * about the call's prompt or answer is in question, and an entry nobody
   * could have run must not keep the call from the ones after it. The call's
   * own target is never passed over: that conflict is for a person to settle.
   */
  #passesOver(error: unknown, attempts: TargetAttempts): boolean {
    return attempts.target.entry >= 0 && attempts.chainRemains && isEffortRefusal(error);
  }

  /**
   * What a target needs before its attempts can run: a placement, a resolved
   * effort, a prepared strip. A refusal here is an attempt of its own on two
   * accounts. A substrate's is recorded with its class, so the chain can
   * take the call. And once the call has had a worker, any refusal is
   * recorded and settled or retried as a failed attempt is, since the call
   * is then owed a value. An effort refusal met on a chain entry with another
   * behind it is recorded too, and the call moves on. Everything else is
   * thrown whole.
   */
  async #prepareTarget<T>(
    record: RuntimeAgentRecord,
    agentId: number,
    attempts: TargetAttempts,
    prepare: () => Promise<T>
  ): Promise<{ prepared: T } | { outcome: AgentExecutionOutcome }> {
    const { ledger } = attempts;
    for (;;) {
      const startedAt = Date.now();
      try {
        return { prepared: await prepare() };
      } catch (error) {
        if (this.#runSettlementCause(error) !== null || !(error instanceof PreSpawnAuthorError) || error instanceof SessionClosedError ||
          !(ledger.worker.spawned || error instanceof SubstrateRefusedError || this.#passesOver(error, attempts))) throw error;
        const attempt = ++ledger.dispatched;
        this.progress.noteAttempt(agentId, attempt);
        const thrown = this.#recordThrownFailure(record, attempt, error, startedAt, attempts);
        if (thrown.refused) return { outcome: { status: "refused" } };
        if (thrown.leaves) throw error;
        if (thrown.settles || !boundRemains(ledger)) return { outcome: { status: "failed", value: null, cause: error } };
        await this.#recordAttemptBeforeRetry(record, attempt, ledger);
        this.#announceRetry(attempts.target.engine, record);
      }
    }
  }

  /**
   * The idle gap at which a held worker on this engine and model reads
   * stale, or null where none applies. Claude's is the cliff at its
   * subscription cache TTL, Codex's the measured coin-flip idle point,
   * agy's the five-minute cache lifetime its operator reports — each
   * overridable as a library-level runtime option; opencode's is the
   * threshold the model's registry entry declares and zcode's the one
   * declared for the model's provider, and where none is declared the
   * worker is unmarked.
   */
  #sessionStaleAfterMs(engine: EngineName, model: string | undefined): number | null {
    switch (engine) {
      case "claude":
        return this.#claudeSessionStaleAfterMs;
      case "agy":
        return this.#agySessionStaleAfterMs;
      case "codex":
        return this.#codexSessionStaleAfterMs;
      case "opencode":
        return (model === undefined ? undefined : this.openCodeModelRegistry?.get(model)?.staleAfterMs) ?? null;
      case "zcode": {
        const provider = model?.slice(0, Math.max(0, model.indexOf("/")));
        return provider !== undefined && provider.length > 0 && Object.hasOwn(this.#zcodeSessionStaleAfterMs, provider)
          ? this.#zcodeSessionStaleAfterMs[provider] ?? null
          : null;
      }
    }
  }

  /** What an effort is resolved against on one engine and model, before the level itself. */
  #effortSubject(engine: EngineAdapter, model: string | undefined): Omit<EffortTarget, "requested" | "inherited"> {
    return {
      engine: engine.name,
      // Model policy uses the registry key even when the call names its route.
      // Keep the caller's spelling for dispatch, identity discovery and records.
      model: engine.name === "opencode" && model !== undefined ? this.openCodeModelRegistry?.get(model)?.key ?? model : model,
      identity: model === undefined ? undefined : engine.modelIdentity?.(model) ?? model,
      policy: this.#effortPolicy
    };
  }

  /** The `effort` section key that bounds `model`, or undefined where nothing does. */
  #effortBoundKey(engine: EngineName, model: string | undefined): string | undefined {
    const section = this.#effortPolicy?.section ?? {};
    return effortPolicyKeys(engine, model).find((key) => section[key]?.ceiling !== undefined || section[key]?.floor !== undefined);
  }

  /** Refuses an omitted or raw effort where the machine bounds `model`: neither can be compared with a bound. */
  #assertUnboundedEffort(engine: EngineName, model: string | undefined, effort: string | undefined): void {
    const key = this.#effortBoundKey(engine, model);
    if (key !== undefined) throw new InvalidAgentOptionValueError("effort", effort,
      `an explicit canonical level for ${engine}:${model ?? "default"} under effort key ${JSON.stringify(key)} in ${this.#effortPolicy?.source}; an unspecified or raw effort cannot be compared with machine bounds`);
  }

  /** Why `effort` is no name `model` takes, or null where it is one: a canonical level, which the model's served levels judge, or a variant it declares. */
  #undeclaredVariant(engine: EngineAdapter, model: string | undefined, effort: string): string | null {
    if (isCanonicalEffort(effort)) return null;
    if (!ENGINE_SUPPORT[engine.name].effortVariants) return `${engine.name} takes only ${CANONICAL_EFFORT_DOMAIN.join(" | ")}`;
    if (!(engine instanceof OpenCodeEngineAdapter)) return null;
    const variants = (model === undefined ? undefined : engine.modelRegistry.get(model))?.variants ?? [];
    if (variants.includes(effort)) return null;
    return variants.length === 0 ? "the model declares no effort variants" : `the model declares only ${variants.join(" | ")}`;
  }

  /**
   * Refuses a chain entry that the machine's effort bounds rule out, as far
   * as that can be told with no engine started. Any other effort its model
   * does not serve is found as the chain reaches the entry, which then runs
   * without it. An entry whose engine or model the run does not have is left
   * for `#chainEngineFor` to refuse by name.
   */
  #assertEntryWithinEffortBounds(entry: SettledChainEntry, effort: string | undefined): void {
    const engine = this.#engines.get(entry.engine);
    const registered = engine instanceof OpenCodeEngineAdapter && entry.model !== undefined ? engine.modelRegistry.get(entry.model) : undefined;
    if (engine === undefined || (engine.name === "opencode" && registered === undefined)) return;
    const subject = this.#effortSubject(engine, entry.model);
    if (this.#effortBoundKey(engine.name, subject.model) === undefined) return;
    if (!isCanonicalEffort(effort)) {
      this.#assertUnboundedEffort(engine.name, subject.model, effort);
      return;
    }
    const resolution = resolveEffortAhead({ ...subject, requested: effort },
      entry.model === undefined ? null : engine.effortReportAhead?.(entry.model) ?? null);
    if (registered !== undefined && resolution?.served === null) assertDeclaredOpenCodeVariant(registered, resolution.dispatched);
  }

  /**
   * One target's effort as its engine is dispatched with it, on the record
   * and the target alike. An effort its model has no level for is withdrawn,
   * and the worker runs at its model's default.
   */
  async #resolveEffortFor(record: RuntimeAgentRecord, engine: EngineAdapter, target: ChainTarget): Promise<EffortResolution | null> {
    record.effortResolution = null;
    target.effortResolution = null;
    const subject = this.#effortSubject(engine, target.model);
    const reportEffort = async () => {
      if (engine.effortReport === undefined) return null;
      // Capability discovery can start a lazy substrate. Check its resources
      // before entering the adapter, as well as at the attempt boundary.
      await this.#resourceGate.require(engine.name, record.resolvedCwd);
      return engine.effortReport(target.model);
    };
    let resolution: EffortResolution | null = null;
    if (isCanonicalEffort(target.effort)) {
      resolution = await resolveEffort({ ...subject, requested: target.effort, engineReport: reportEffort });
      if (resolution === null) this.#withdraw(record, target, "effort", "its engine names no effort level for the model");
    } else {
      let model = subject.model;
      if (model === undefined && Object.values(this.#effortPolicy?.section ?? {}).some((entry) => entry.floor !== undefined || entry.ceiling !== undefined)) {
        model = (await reportEffort())?.identity ?? undefined;
      }
      this.#assertUnboundedEffort(engine.name, model, target.effort);
      const undeclared = target.effort === undefined ? null : this.#undeclaredVariant(engine, target.model, target.effort);
      if (undeclared !== null) this.#withdraw(record, target, "effort", undeclared);
    }
    record.effortResolution = resolution;
    target.effortResolution = resolution;
    return resolution;
  }

  /**
   * Settles what a target's engine declares it cannot do, as the target is
   * dispatched to: the record takes the engine's own routes, so a Claude
   * worker is never archived under Codex's, and what has no route is
   * withdrawn from the target.
   */
  async #judgeOptions(
    record: RuntimeAgentRecord,
    engine: EngineAdapter,
    target: ChainTarget,
    asked: AskedOptions
  ): Promise<void> {
    const declared = declaredRoutes(engine, asked.strip, target.strip, asked.lean);
    record.strip = declared.strip;
    // A session's earlier turn may have found that lean does not hold here, whatever the engine declares.
    if (target.lean === asked.lean) record.lean = declared.lean;
    for (const { capability, detail } of judgeStrip(engine.capabilities, target.strip).unsupported) {
      this.#withdraw(record, target, "strip", detail, [capability]);
    }
    const lean = resolveLeanStart(engine.leanStart);
    if (target.lean && engine.name !== "opencode" && lean.route === "unsupported") this.#withdraw(record, target, "lean", lean.detail);
    for (const control of ["atTokens", "prompt"] as const) {
      const gap = target.compaction?.[control] === undefined ? null : compactionGap(engine.name, engine.compactionGaps, control);
      if (gap !== null) this.#withdraw(record, target, COMPACTION_OPTIONS[control], gap);
    }
    await this.#recordUnhonoured(record);
  }

  /**
   * Runs `dispatch`, and runs it again without whatever the engine refused:
   * a strip or lean start it could not arrange, or an effort its model does
   * not take. An engine refuses those before the worker is given its prompt,
   * so nothing was asked twice and no attempt is spent. `renew` readies the
   * worker for the next try, or is null where it cannot be asked for less;
   * the refusal then stands. So does every other failure.
   */
  async #dispatchHonoured<T>(
    record: RuntimeAgentRecord,
    engine: EngineAdapter,
    target: ChainTarget,
    dispatch: () => Promise<T>,
    renew: (() => Promise<void>) | null = async () => {}
  ): Promise<T> {
    for (;;) {
      try {
        if (target.lean && engine.name === "opencode") {
          const lean = resolveLeanStart(engine.leanStart);
          if (lean.route === "unsupported") throw new LeanStartUnsupportedError(engine.name, lean.detail);
        }
        return await dispatch();
      } catch (error) {
        // An ordinary opencode launch would let the checkout choose where
        // the operator's credentials go. Only another target can take over.
        if (target.lean && engine.name === "opencode" && error instanceof LeanStartUnsupportedError) {
          const refusal = new SubstrateRefusedError(error.message, { cause: error });
          markUndispatched(refusal);
          throw refusal;
        }
        if (this.#closed || renew === null || !this.#withdrawRefused(record, engine, target, error)) throw error;
        await this.#recordUnhonoured(record);
        await renew();
      }
    }
  }

  /** Withdraws the option `error` refuses, and says whether there was one to withdraw. */
  #withdrawRefused(record: RuntimeAgentRecord, engine: EngineAdapter, target: ChainTarget, error: unknown): boolean {
    if (error instanceof CapabilityStripUnsupportedError && target.strip.length > 0) {
      const named = target.strip.filter((capability) => error.capabilities.includes(capability));
      this.#withdraw(record, target, "strip", error.detail, named.length > 0 ? named : target.strip);
      return true;
    }
    if (error instanceof LeanStartUnsupportedError && target.lean) {
      this.#withdraw(record, target, "lean", error.detail);
      return true;
    }
    if (error instanceof InvalidAgentOptionValueError && error.option === "effort" && this.#effortCanGo(engine, target)) {
      this.#withdraw(record, target, "effort", `expected ${error.expected}`);
      return true;
    }
    return false;
  }

  /**
   * As `#withdrawRefused`, for an attempt that failed over an option once a
   * worker had been asked. The attempt stays on the record, and the next one
   * goes to a fresh worker without the option.
   */
  #withdrawFailed(record: RuntimeAgentRecord, { target, redispatch }: TargetAttempts, failure: { kind: string; message: string }): boolean {
    if (redispatch === undefined || this.#closed) return false;
    const engine = this.#engineFor(target.engine);
    if (failure.kind === "effort-rejected" && this.#effortCanGo(engine, target)) {
      this.#withdraw(record, target, "effort", failure.message);
    } else if (failure.kind === "agy-strip-refused" && target.strip.includes("skills")) {
      this.#withdraw(record, target, "strip", failure.message, ["skills"]);
    } else {
      return false;
    }
    redispatch();
    return true;
  }

  /** Whether the target can run at its model's default instead: the machine's bounds admit only a level they can be compared with. */
  #effortCanGo(engine: EngineAdapter, target: ChainTarget): boolean {
    return target.effort !== undefined &&
      this.#effortBoundKey(engine.name, this.#effortSubject(engine, target.model).model) === undefined;
  }

  /** Takes an option out of what a target is asked for, with a warning and its place on the record. */
  #withdraw(
    record: RuntimeAgentRecord,
    target: ChainTarget,
    option: Exclude<UnhonouredOption["option"], "compact" | "focus">,
    reason: string,
    capabilities: readonly StrippableCapability[] = []
  ): void {
    let requested: UnhonouredOption["requested"];
    switch (option) {
      case "strip":
        requested = [...capabilities];
        target.strip = target.strip.filter((capability) => !capabilities.includes(capability));
        if (record.strip !== null) {
          const kept = Object.entries(record.strip.enforcement).filter(([capability]) => target.strip.includes(capability as StrippableCapability));
          record.strip = { ...record.strip, enforcement: Object.fromEntries(kept) };
        }
        break;
      case "lean":
        requested = true;
        target.lean = false;
        record.lean = { requested: true, route: "unsupported", detail: reason };
        break;
      case "effort":
        requested = target.effort!;
        target.effort = undefined;
        target.effortResolution = null;
        record.effortResolution = null;
        break;
      default: {
        const setting = option === "compaction.atTokens" ? "atTokens" : "prompt";
        const { [setting]: dropped, ...kept } = target.compaction!;
        requested = dropped!;
        target.compaction = kept;
      }
    }
    this.#noteUnhonoured(record, target, option, requested, reason);
  }

  /** Puts an option a target runs without on the record, and says so on the run's notices. */
  #noteUnhonoured(
    record: RuntimeAgentRecord,
    target: ChainTarget,
    option: UnhonouredOption["option"],
    requested: UnhonouredOption["requested"],
    reason: string
  ): void {
    const unhonoured: UnhonouredOption = {
      option, requested, entry: target.entry, engine: target.engine, model: target.model ?? null, reason
    };
    record.unhonouredOptions = [...(record.unhonouredOptions ?? []), unhonoured];
    this.#emitEvent({
      method: "dispatch/optionUnhonoured",
      params: { agentId: record.id, label: record.label, ...unhonoured },
      receivedAt: Date.now()
    });
  }

  /** Archives a record that has just gained an unhonoured option, so a reader of the live run sees it as stderr does. */
  async #recordUnhonoured(record: RuntimeAgentRecord): Promise<void> {
    if (record.unhonouredOptions !== undefined) await this.#recordSettlementSafely(record.id, record);
  }

  async #prepareStripFor(
    record: RuntimeAgentRecord,
    engine: EngineAdapter,
    options: Partial<AgentOptions>,
    cwd: string
  ): Promise<PreparedStrip | undefined> {
    if (options.strip === undefined || options.strip.length === 0 || engine.prepareStrip === undefined) return undefined;
    const prepared = await engine.prepareStrip(options.strip, {
      cwd,
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.lean === true ? { lean: true } : {})
    });
    record.strip = { requested: record.strip?.requested ?? [...options.strip], enforcement: prepared.enforcement };
    return prepared;
  }

  /** One classification call for every failed attempt, so the archive's class always came from the same table. */
  #classify(
    engine: EngineName,
    failure: { kind: string; message: string },
    appServerDiagnostic: AttemptFailureEvidence["appServerDiagnostic"],
    diagnostics: JsonObject | undefined
  ): FailureClassification {
    return classifyAttemptFailure({ engine, failure, appServerDiagnostic, diagnostics });
  }


  /** A repeated Codex target shares the app-server, even across an intervening engine. */
  #warnSharedSubstrateFallback(engine: EngineName, chain: readonly DispatchChainEntry[], label: string | undefined): void {
    let seenCodex = engine === "codex";
    for (const target of chain) {
      if (target.engine !== "codex") continue;
      if (seenCodex) {
        this.#emitEvent({
          method: "codex/sharedSubstrateFallback",
          params: { entry: target.index, label: label ?? null },
          receivedAt: Date.now()
        });
      }
      seenCodex = true;
    }
  }

  /** Each entry and reason is said once a run and not for every call it touches, save a call's own chain, which is that call's alone. */
  #announceLeftOut(record: RuntimeAgentRecord, leftOut: readonly FallbackEntryLeftOut[]): void {
    const source = record.fallbackSource;
    const owner = source.kind === "call" ? { agentId: record.id, label: record.label } : {};
    for (const entry of leftOut) {
      const key = JSON.stringify([source, owner, entry]);
      if (this.#announcedLeftOut.has(key)) continue;
      this.#announcedLeftOut.add(key);
      this.#emitEvent({ method: "fallback/entryLeftOut", params: { source, ...owner, ...entry }, receivedAt: Date.now() });
    }
  }

  #emitEvent(event: RuntimeEvent): void {
    for (const listener of this.#eventListeners) {
      listener(event);
    }
  }

  /**
   * An unpinned call's first resolved served model becomes a named notice —
   * on every engine that reports one, so the Claude notice names its model
   * exactly as the Codex line does (an unpinned worker's real identity is
   * operator-facing information, not a Codex privilege).
   */
  #recordResolvedUnpinnedModel(
    engine: EngineName,
    options: Partial<AgentOptions>,
    agentId: number,
    record: RuntimeAgentRecord,
    result: TurnResult
  ): void {
    if (options.model !== undefined || record.resolvedModel !== null || result.resolvedModel === undefined) {
      return;
    }
    this.#emitEvent({
      method: `${engine}/unpinnedModelResolved`,
      params: {
        agentId,
        label: options.label ?? null,
        model: result.resolvedModel,
        effort: result.resolvedEffort ?? null
      },
      receivedAt: Date.now()
    });
  }

  #registerEngineCaps(): void {
    for (const name of this.#engines.names()) {
      const adapter = this.#engines.get(name);
      if (adapter !== undefined) {
        this.progress.registerEngine(name, adapter.concurrency);
      }
    }
  }

  #engineCaps(): ReadonlyMap<EngineName, number> {
    const caps = new Map<EngineName, number>();
    for (const name of this.#engines.names()) {
      const adapter = this.#engines.get(name);
      if (adapter !== undefined) {
        caps.set(name, adapter.concurrency);
      }
    }
    return caps;
  }

  #settleDispatch<T extends Partial<AgentOptions> | LiteralWorkerSessionOptions>(passed: object, options: T) {
    const { engine, model } = options;
    const phase = options.phase ?? (this.#dispatchRemap === undefined ? null : this.progress.snapshot().currentPhase);
    const resolve = (target: { engine: EngineName; model?: string | undefined }) =>
      this.#dispatchRemap?.resolve(target, options.label ?? null, phase, (destination) => declaredModelFor(passed, destination));

    // A role key only applies to a call that already names a valid engine.
    const remap = isConfiguredEngine(engine) ? resolve({ engine, model }) : undefined;
    const effective = remap === undefined ? options : withOptionOverrides(options, {
      engine: remap.target.engine,
      model: remap.target.model
    });
    const switchedFallback = remap === undefined ? undefined : remapFallbackFor(passed, remap.target.engine);
    const fallback = switchedFallback !== undefined && switchedFallback.source.kind !== "none"
      ? switchedFallback
      : selectFallback(passed, switchedFallback === undefined ? effective : {
        engine: effective.engine,
        model: effective.model
      }, this.#machineFallback?.chains);
    // An entry the machine's own limits rule out can never run, so the call
    // goes on without it, as if its chain did not hold it.
    const chain: DispatchChainEntry[] = [];
    const leftOut: FallbackEntryLeftOut[] = [];
    for (const [index, declared] of settleChain(this.#namedTargets, fallback.chain, passed).entries()) {
      const move = resolve(declared);
      const entry = move === undefined ? declared : { ...declared, engine: move.target.engine, model: move.target.model, remap: move };
      try {
        const effort = entry.effort ?? effective.effort;
        this.#assertEntryWithinEffortBounds(entry, effort);
        chain.push({ ...entry, index, effort });
      } catch (error) {
        if (!isEffortRefusal(error)) throw error;
        leftOut.push({ entry: index, engine: entry.engine, model: entry.model ?? null, reason: (error as Error).message });
      }
    }
    return { effective, fallback, chain, leftOut, remap, phase };
  }

  #engineFor(engine: unknown): EngineAdapter {
    if (engine === undefined) {
      throw new MissingEngineError();
    }
    if (typeof engine !== "string") {
      throw new UnknownEngineError(engine);
    }
    const adapter = this.#engines.get(engine as EngineName);
    if (adapter === undefined) {
      throw new UnknownEngineError(engine);
    }
    return adapter;
  }

  /** Validate an effective chain target before any worker spawns. */
  #chainEngineFor(target: SettledChainEntry): EngineAdapter {
    const adapter = this.#engines.get(target.engine);
    if (adapter === undefined) {
      throw new FallbackTargetRejectedError(`the ${target.engine} engine is not available to this run`);
    }
    this.#validateModelTarget(adapter, { model: target.model });
    return adapter;
  }

  /**
   * Refuses a target whose engine cannot run without a model it lacks: an
   * opencode call with no registered model, and a zcode call with no
   * model or one that names no provider.
   */
  #validateModelTarget(
    engine: EngineAdapter | undefined,
    options: { model?: string | undefined }
  ): void {
    if (engine?.name === "zcode") {
      parseZCodeModel(options.model);
      return;
    }
    if (!(engine instanceof OpenCodeEngineAdapter)) return;
    if (options.model === undefined) throw new OpenCodeModelRequiredError(engine.modelRegistry);
    requireRegisteredOpenCodeModel(options.model, engine.modelRegistry);
  }

  #engineTurnOptions(options: Partial<AgentOptions> & Pick<LiteralWorkerSessionOptions, "compaction">, cwd: string): EngineTurnOptions {
    const resolvedTimeoutMs = options.timeoutMs ?? this.#defaultTurnTimeoutMs;
    return {
      ...(resolvedTimeoutMs !== undefined ? { timeoutMs: resolvedTimeoutMs } : {}),
      ...(options.schema !== undefined ? { schema: options.schema } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.effort !== undefined ? { effort: options.effort } : {}),
      ...(options.strip !== undefined && options.strip.length > 0 ? { strip: options.strip } : {}),
      ...(options.lean === true ? { lean: true } : {}),
      ...(options.compaction !== undefined ? { compaction: options.compaction } : {}),
      cwd
    };
  }

  #newAgentRecord(
    id: number,
    engine: EngineName,
    prompt: string,
    options: Partial<AgentOptions>,
    fallback: SelectedFallback,
    namedTarget: NamedTargetResolution | null,
    honoured: HonouredOptions,
    remap?: RemapMatch,
    leftOut: readonly FallbackEntryLeftOut[] = []
  ): RuntimeAgentRecord {
    const record: RuntimeAgentRecord = {
      id,
      engine,
      headerIdentity: "original_request",
      prompt,
      options: {
        timeoutMs: options.timeoutMs ?? this.#defaultTurnTimeoutMs ?? null,
        maxAttempts: options.maxAttempts ?? this.#defaultMaxAttempts
      },
      model: typeof options.model === "string" ? options.model : null,
      effort: typeof options.effort === "string" ? options.effort : null,
      fallback: fallback.chain?.map((target) => ({ ...target })) ?? null,
      fallbackSource: fallback.source,
      ...(leftOut.length === 0 ? {} : { fallbackLeftOut: leftOut.map((entry) => ({ ...entry })) }),
      namedTarget,
      ...(remap === undefined ? {} : { remap: remap.evidence }),
      answeredBy: null,
      resolvedModel: null,
      resolvedEffort: null,
      resolvedCwd: resolveAgentCwd(this.#placement.baseCwd, options.cwd),
      isolation: options.isolation ?? null,
      worktree: null,
      worktrees: [],
      effortResolution: null,
      label: options.label ?? null,
      phase: options.phase ?? null,
      status: "in-progress",
      terminationCause: null,
      creationOrder: id,
      concurrencyGroup: engine,
      schema: options.schema ?? null,
      ...honoured,
      session: null,
      compaction: null,
      context: null,
      transcriptCapture: null,
      parseRoute: null,
      decodeFailure: null,
      rawOutput: null,
      validatedOutput: null,
      queuedMs: 0,
      executionMs: 0,
      attempts: []
    };
    this.#openedAgentRecords.push(record);
    this.#announceLeftOut(record, leftOut);
    return record;
  }
}

export async function createRuntime(options: RuntimeOptions = {}): Promise<EnsembleRuntime> {
  return EnsembleRuntime.create(options);
}

export function defaultConcurrency(): number {
  return defaultCodexConcurrency();
}

export type { Budget, TokenUsageEvent };

function requireTransport(transport: RuntimeTransport | undefined): RuntimeTransport {
  if (transport === undefined) {
    throw new Error("EnsembleRuntime requires either engines or a Codex transport");
  }
  return transport;
}

/** A failure as the next attempt is given it, with the time limit that ended the attempt, or the tool its turn ended on, where one did. */
function carriedToRetry(engine: EngineName, failure: { kind: string; message: string }, turnLimitMs: number | null): PreviousAttemptFailure {
  const failedTool = failedToolOf(engine, failure);
  return {
    kind: failure.kind, message: failure.message,
    ...(turnLimitMs === null ? {} : { turnLimitMs }), ...(failedTool === null ? {} : { failedTool })
  };
}

/** Whether the shared bound leaves the loop another attempt (one bound across the whole chain). */
function boundRemains(ledger: AttemptLedger): boolean {
  return ledger.answered < ledger.maxAttempts;
}

/**
 * What a session's next record opens with, from the turn `record` holds:
 * what the worker `target` stands for is known to run without. By then that
 * target is the session's own.
 */
function carriedOptions(record: RuntimeAgentRecord, target: ChainTarget): HonouredOptions {
  const unhonoured = record.unhonouredOptions
    ?.filter(({ entry, option }) => entry === target.entry && option !== "focus")
    .map((option) => ({ ...option, entry: -1 }));
  return {
    strip: record.strip, lean: record.lean,
    ...(unhonoured === undefined || unhonoured.length === 0 ? {} : { unhonouredOptions: unhonoured })
  };
}

/** Readies a held worker to be asked again for what its target still stands at, or null where its engine settles that only as it opens. */
function relaxing(session: EngineWorkerSession | null, target: ChainTarget): (() => Promise<void>) | null {
  return session?.relax === undefined ? null : async () => session.relax!({ strip: [...target.strip], lean: target.lean });
}

/**
 * What an agent record opens with for a strip and lean start: what was
 * asked, and the routes `engine` declares for the part of the strip still in
 * force. A strip the engine prepares live is not enforced until then.
 */
function declaredRoutes(
  engine: EngineAdapter,
  asked: readonly StrippableCapability[],
  inForce: readonly StrippableCapability[],
  lean: boolean
): Pick<RuntimeAgentRecord, "strip" | "lean"> {
  return {
    strip: asked.length === 0 ? null : {
      requested: [...asked],
      enforcement: engine.prepareStrip === undefined ? judgeStrip(engine.capabilities, inForce).enforcement : {}
    },
    lean: lean ? { requested: true, ...resolveLeanStart(engine.leanStart) } : null
  };
}

/**
 * The harness's decision after a failed attempt, stated from the
 * facts the attempt loop acts on: the attempt's class, whether a later
 * chain entry remains, and whether the loop runs another attempt on this
 * target. Null for a call that declared no chain — its own target with
 * nothing after it — which has no chain decision to state.
 */
function chainDecisionAfter(
  attempts: TargetAttempts,
  classification: FailureClassification,
  retries: boolean
): ChainDecision | null {
  if (attempts.target.entry === -1 && !attempts.chainRemains) {
    return null;
  }
  if (attempts.chainRemains && classification.class === "availability") {
    return "advanced";
  }
  if (attempts.chainRemains && (classification.class === "unclassified" || !retries)) {
    return "chain-not-consulted";
  }
  return retries ? "retried-in-place" : "exhausted";
}

function attemptRecord(
  attempt: number,
  target: ChainTarget,
  status: "complete" | "failed",
  failure: { kind: string; message: string } | null,
  rawOutput: string | null,
  validatedOutput: unknown,
  startedAtMs: number,
  result: Partial<Pick<
    TurnResult,
    | "durationMs"
    | "firstDeltaMs"
    | "tokenUsageEvents"
    | "transcripts"
    | "diagnostics"
    | "resolvedModel"
    | "resolvedEffort"
    | "backgroundWaits"
  >> | null,
  workerExit: { exitCode: number | null; signal: string | null } | null = null,
  appServerDiagnostic: RuntimeAgentAttemptRecord["appServerDiagnostic"] = null,
  observedFailure: { kind: string; message: string } | null = null,
  classification: FailureClassification | null = null,
  chainDecision: ChainDecision | null = null
): RuntimeAgentAttemptRecord {
  const endedAt = new Date();
  return {
    attempt,
    status,
    target: { engine: target.engine, model: target.model ?? null },
    namedTarget: target.namedTarget,
    ...(target.remap === undefined ? {} : { remap: target.remap.evidence }),
    effortResolution: target.effortResolution ?? null,
    failure,
    classification,
    chainDecision,
    observedFailure,
    workerExit,
    appServerDiagnostic,
    rawOutput,
    validatedOutput,
    startedAt: new Date(startedAtMs).toISOString(),
    endedAt: endedAt.toISOString(),
    // Per-attempt served-model identity: retries can open fresh threads that
    // resolve differently, so each attempt keeps its own answer rather than
    // inheriting the agent-level last-write-wins field.
    resolvedModel: result?.resolvedModel ?? null,
    resolvedEffort: result?.resolvedEffort ?? null,
    // Engines that time their own turn say so; for the rest the attempt
    // already holds both endpoints, and a null beside them would be the
    // record discarding a figure it holds.
    durationMs: result?.durationMs ?? Math.max(0, endedAt.getTime() - startedAtMs),
    firstDeltaMs: result?.firstDeltaMs ?? null,
    tokenUsageEvents: result?.tokenUsageEvents ?? [],
    transcripts: result?.transcripts ?? [],
    diagnostics: result?.diagnostics ?? {},
    backgroundWaits: result?.backgroundWaits ?? []
  };
}

/** An explicit hold scope must name a scope: blank is neither a scope nor a request for the shared one. */
function rejectBlankHoldScope(holdScope: string | undefined): void {
  if (holdScope !== undefined && holdScope.trim().length === 0) {
    throw new HoldRejectedError("holdScope must be a non-empty string when given");
  }
}

function recordTurnMetadata(record: RuntimeAgentRecord, result: TurnResult): void {
  // Engines that reuse a worker carry its observed identity on the result.
  // A fresh worker's missing identity must not inherit an earlier worker's.
  if (result.resolvedModel !== undefined || record.session === null) {
    record.resolvedModel = result.resolvedModel ?? null;
  }
  if (result.resolvedEffort !== undefined || record.session === null) {
    record.resolvedEffort = result.resolvedEffort ?? null;
  }
  if (result.transcriptCapture !== undefined) {
    record.transcriptCapture = result.transcriptCapture;
  }
  if (result.stripEnforcement !== undefined && record.strip !== null) {
    record.strip = { ...record.strip, enforcement: result.stripEnforcement };
  }
}

function failureFromError(error: unknown): { kind: string; message: string } {
  return describeError(error);
}

/**
 * The engine's own account of why this agent failed, as the attempts array
 * recorded it: the last attempt that named a failure, or null when no
 * attempt did — either because none ran, or because none observed a fault.
 * A separate `terminationCause` can explain a later close failure or the
 * run's ending rather than any failure an attempt observed.
 */
function attemptedFailureAccount(record: RuntimeAgentRecord): { kind: string; message: string } | null {
  for (let index = record.attempts.length - 1; index >= 0; index -= 1) {
    const failure = record.attempts[index]?.failure;
    if (failure !== undefined && failure !== null) {
      return failure;
    }
  }
  return null;
}

/**
 * The cause a failed agent records when its attempts have no terminal
 * failure account of their own.
 * The runtime publishes what it is actually holding — the rejection that
 * ended the call, in the engine's own words — and where it holds nothing it
 * says so with the reason, because a record that reads `failed` and nothing
 * else is indistinguishable from one whose diagnostic was lost.
 * Nothing here is inferred from the status.
 */
function failedWithoutAttemptCause(error: unknown, hasAttempt: boolean): TerminalErrorRecord {
  if (error === null || error === undefined) {
    return unavailableCause("no error was reported to the runtime", hasAttempt);
  }
  const described = describedRejection(error);
  if (described === null) {
    return unavailableCause(`the rejection the runtime holds (${rejectionShape(error)}) could not be described`, hasAttempt);
  }
  if (described.message.trim() === "") {
    // A `failed` status beside an empty message is the bare status this
    // function exists to avoid: it reads as an engine that said nothing and
    // as a diagnostic lost in transit alike. Naming the silence, and the
    // shape that was silent, keeps the record honest without wording the
    // engine never produced.
    return unavailableCause(`the rejection the runtime holds (${rejectionShape(error)}) carried no message`, hasAttempt);
  }
  return described;
}

/**
 * The record's account when the runtime genuinely holds none. The reason
 * travels with it so a consumer can tell an engine that said nothing from a
 * diagnostic that was lost — the honesty rule in its other direction, where
 * a generic "failed" would be the fabrication.
 */
function unavailableCause(reason: string, hasAttempt: boolean): TerminalErrorRecord {
  return {
    kind: "unavailable",
    message: `the agent failed ${hasAttempt ? "after an attempt without its own failure account" : "with no attempt recorded"} and ${reason}`
  };
}

/**
 * `describeError` for a value that reached the runtime as a rejection,
 * returning null rather than propagating when the value cannot be described
 * at all. A thrown object whose `toString` throws would otherwise take the
 * settlement path down with it, losing the whole record to report a failure.
 */
function describedRejection(error: unknown): { kind: string; message: string } | null {
  try {
    const described = failureFromError(error);
    // A non-Error's description is `String(value)`, which for a plain object
    // is the useless "[object Object]" — an account in form only. It is
    // reported as unavailable, with the shape, rather than published as if
    // the engine had spoken.
    return described.message === "[object Object]" ? null : described;
  } catch {
    return null;
  }
}

/** What was thrown, said without calling anything the thrower controls. */
function rejectionShape(error: unknown): string {
  try {
    if (error instanceof Error) {
      return String(error.name);
    }
  } catch {
    return "an undescribable value";
  }
  return `a value of type ${typeof error}`;
}

/**
 * The account a failed settlement left on the record, read from evidence
 * already there: the last attempt's own failure, else the runtime's
 * termination cause, else the bare fact — never synthesised from status.
 */
/** The attempts on which the chain advanced, in order — the first is always the declared target's refusal. */
function advancesOf(record: RuntimeAgentRecord): RuntimeAgentAttemptRecord[] {
  return record.attempts.filter((attempt) => attempt.chainDecision === "advanced");
}

/** Count only targets with a numbered dispatch, even if placement of the next entry failed. */
function targetsTriedOf(record: RuntimeAgentRecord): number {
  if (record.attempts.length === 0) {
    return 0;
  }
  // An advance names the target that refused. The next target counts only
  // once it has an attempt of its own; placement can fail before that.
  return advancesOf(record).length + (record.attempts.at(-1)?.chainDecision === "advanced" ? 0 : 1);
}

/**
 * Whether a failed call ended on something its last attempt does not tell: a
 * completed attempt followed by a close failure, or a chain step whose next
 * target was refused before it had an attempt. The record's own terminal
 * cause then outranks any attempt's failure.
 */
function lastAttemptLeavesCauseUnsaid(record: RuntimeAgentRecord): boolean {
  const last = record.attempts.at(-1);
  return last?.status === "complete" || last?.chainDecision === "advanced";
}

function settledFailureAccount(record: RuntimeAgentRecord): { kind: string; message: string } {
  if (lastAttemptLeavesCauseUnsaid(record) && record.terminationCause !== null) {
    return record.terminationCause;
  }
  return attemptedFailureAccount(record) ?? record.terminationCause ?? {
    kind: "unavailable", message: "the agent failed without a recorded cause"
  };
}

function lastRawOutput(record: RuntimeAgentRecord): string | null {
  for (let index = record.attempts.length - 1; index >= 0; index -= 1) {
    const rawOutput = record.attempts[index]?.rawOutput;
    if (rawOutput !== undefined && rawOutput !== null) {
      return rawOutput;
    }
  }
  return null;
}

function decodeFailureDiagnosticFromParams(params: JsonObject): { byteLength: number; linePrefix: string } | null {
  return typeof params.byteLength === "number" && typeof params.linePrefix === "string"
    ? { byteLength: params.byteLength, linePrefix: params.linePrefix }
    : null;
}
