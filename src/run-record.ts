import type { EffortPolicy, EffortResolution } from "./effort-resolution.js";
import { createHash, randomUUID, type Hash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import type { CompactionSettings, CompactionTrigger } from "./compaction.js";
import type {
  BackgroundTaskWait,
  ContextOccupancy,
  EngineName,
  EngineTranscriptArtifact,
  FallbackTarget,
  JsonObject,
  JsonSchema,
  TokenUsageEvent,
  TranscriptExtent
} from "./types.js";
import { DIGEST_RECIPE, canonicalJson, compareCodeUnits, sha256 } from "./canonical-document.js";
import { RunRecordStartError } from "./errors.js";
import { harnessVersion } from "./harness-version.js";
import { runLauncherCommand } from "./launcher-command.js";
import { LIVE_TRANSCRIPTS, transcriptLine } from "./live-transcript.js";
import { captureProcessOwner, judgeOwnerGone } from "./process-owner-evidence.js";
import { unreadSubagentModels } from "./opencode-subagent-sessions.js";
import { addUsageSummary, summariseUsage } from "./usage-summary.js";
import {
  buildCostRollup,
  isRefusedBeforeDispatch,
  isWorkerLossFailureKind,
  isWhitespaceStreamFailureKind,
  type UnobservedSpendReason,
  type CostRollup,
  type RollupAgentView,
  type RollupAttemptView
} from "./cost-rollup.js";

import { withoutRunScopedVariables, type Resolved } from "./ambient-settings.js";
import type { WorkerScopeGrouping } from "./worker-scopes.js";
import type { OwnerGoneReason, ProcessOwnerRecord } from "./process-owner-evidence.js";
import type { DischargedEnforcement, StrippableCapability } from "./capability-stripping.js";
import type { UnhonouredOption } from "./engine-capabilities.js";
import type { LeanStartSupport } from "./lean-start.js";
import type { AppServerDiagnostic } from "./errors.js";
import type { FailureClassification } from "./failure-classification.js";
import type { DispatchRemapEvidence } from "./dispatch-remap.js";
import type { FallbackEntryLeftOut, FallbackSource, MachineFallback } from "./fallback-source.js";
import type { SingleFamilyJudgement } from "./model-family.js";
import type { NamedTargetResolution, NamedTargets } from "./named-targets.js";
import type { UsageSummary } from "./usage-summary.js";
import type { RunWorktree, WorktreeAttempt, WorktreeState } from "./worktree-isolation.js";

/** A Claude transcript now holds the bytes added since the previous capture. */
const SCHEMA_VERSION = 8;

/** Version 7 has the same live evidence and accounting, but copies the whole file. */
function canReconcile(version: unknown): boolean {
  return version === 7 || version === SCHEMA_VERSION;
}

const MANIFEST_PATH = "manifest.json";

/**
 * `incomplete` is writer-written only: the run itself reached a terminal
 * status, but at seal the archive could not account for every file its own
 * manifest declares (see `ManifestIntegrity.files_lost`) — so the manifest
 * refuses the completeness claim while `result.json` keeps the run's own
 * outcome. `abandoned` is reaper-written only (see `reapAbandonedRuns`): the terminal
 * status for a durable in-progress run whose owning process is provably
 * gone. A launcher that can still write chooses one of the other terminal
 * statuses itself.
 */
type RunStatus =
  | "in-progress"
  | "complete"
  | "failed"
  | "incomplete"
  | "timed-out"
  | "interrupted"
  | "abandoned";
type AgentStatus = "in-progress" | "complete" | "failed" | "timed-out" | "interrupted" | "abandoned";
type ParseRoute = "direct" | "object-fallback" | "array-fallback" | "scalar-line";

export interface CliFlagsRecord {
  workerScope?: WorkerScopeGrouping;
  budget?: Record<string, number | null>;
  agentCeiling?: number | null;
  concurrency?: Record<string, number>;
  timeoutMs?: number;
  strip?: string[];
  lean?: boolean;
  remap?: string[];
  jsonArgs: boolean;
}

export interface RunRecordStartOptions {
  storeDir: string;
  cwd: string;
  runUuid: string;
  workflowPath: string;
  workflowSource: string;
  args: unknown;
  cliFlags: CliFlagsRecord;
  concurrency?: EffectiveConcurrencyRecord;
  workerScope?: Resolved<WorkerScopeGrouping>;
  effectiveSettings?: EffectiveRunSettingsRecord;
  /** The named targets in force, for the manifest's `named_targets`; omitted, the run had none. */
  namedTargets?: NamedTargets;
  machineFallback?: MachineFallback;
  effortPolicy?: EffortPolicy;
  /** Whether the machine's single-family notice is on for this run, for the manifest's `single_family_notice`; omitted, it is on. */
  singleFamilyNotice?: boolean;
  /** Opaque identity supplied by the process that invoked this run, if any. */
  callerIdentity?: string;
  startedAt?: string;
  /** Proc filesystem root for owner liveness evidence; injectable for tests. */
  procDir?: string;
}

export interface EffectiveConcurrencyRecord {
  agentCeiling: Resolved<number | null>;
  engines: Partial<Record<EngineName, Resolved<number>>>;
}

/**
 * Effective per-engine token ceilings and the whole-run timeout, each with
 * the layer that won — the same auditable shape the agent ceiling and
 * concurrency caps already record, so a consumer reconstructs which layer
 * decided every run-shaping number without product knowledge. These two
 * settings take no env or config-file layer today, so their honest layers
 * are `flag` and `default`; the shape does not change if they ever gain
 * more.
 */
export interface EffectiveRunSettingsRecord {
  budgetCeilings: Partial<Record<EngineName, Resolved<number | null>>>;
  runTimeoutMs: Resolved<number | null>;
  dispatchRemap?: Resolved<string[]>;
}

/** The manifest's view of the named targets in force. */
export interface NamedTargetsRecord {
  source: string | null;
  bindings: Record<string, { engine: EngineName; model: string | null; fallback: FallbackTarget[] | null }>;
}

function namedTargetsRecord(targets: NamedTargets | undefined): NamedTargetsRecord {
  if (targets === undefined) {
    return { source: null, bindings: {} };
  }
  return {
    source: targets.source,
    bindings: Object.fromEntries(
      Object.entries(targets.bindings).map(([name, binding]) => [
        name,
        {
          engine: binding.engine,
          model: binding.model ?? null,
          fallback: binding.fallback === undefined ? null : binding.fallback.map((entry) => ({ ...entry }))
        }
      ])
    )
  };
}

/**
 * The harness's decision after a failed attempt under a declared chain:
 *
 * - `advanced` — while a later entry remained, an availability failure, or
 *   an entry that could not run at the effort it carries; the call moved to
 *   the later entry and the attempt spent none of the bound.
 * - `retried-in-place` — the call stays on this target for another attempt.
 * - `exhausted` — nothing remains to try: the call settles on this failure.
 * - `chain-not-consulted` — an unclassified failure, or an output failure
 *   with no retry remaining, left a later entry untried. The chain advances
 *   on availability alone; any further attempt stays in place.
 */
export type ChainDecision = "advanced" | "retried-in-place" | "exhausted" | "chain-not-consulted";

export interface RuntimeAgentAttemptRecord {
  attempt: number;
  status: "complete" | "failed";
  /**
   * The target this attempt was dispatched to: the call's own engine and
   * model until the chain advances, then the entry it advanced to. The
   * model is the *requested* pin (null when the call left it unpinned);
   * `resolvedModel` beside it is what the engine served.
   */
  target: { engine: EngineName; model: string | null };
  /** The named target this attempt's target was asked for through, or null where it was named literally (a chain entry, or a call naming its engine). */
  namedTarget: string | null;
  remap?: DispatchRemapEvidence;
  effortResolution?: EffortResolution | null;
  failure: { kind: string; message: string } | null;
  /**
   * How the harness classified this failed attempt: the class and the
   * classifier rule that matched, or `rule: null` for a diagnostic no rule
   * recognised. Null on a complete attempt. An `availability` class is what
   * advanced the chain, where one remained; the raw diagnostic stays in
   * `failure`, `appServerDiagnostic`, and `diagnostics` beside it.
   */
  classification: FailureClassification | null;
  /**
   * What the harness decided after this failed attempt, under a declared
   * fallback chain — stated, so a reader never re-derives it from the
   * classification and the chain rules. Null on a complete attempt, on
   * every attempt of a call that declared no chain, and on an attempt the
   * run's own ending cut short (the run ended; nothing was decided).
   */
  chainDecision: ChainDecision | null;
  /**
   * The transport symptom this attempt observed, when what `failure` names
   * is the run's own settlement rather than an engine fault. A shutdown or
   * whole-run timeout reaches an in-flight turn as whatever the transport
   * noticed first — a closed app-server, an aborted poll — which describes
   * the run's exit, not the attempt's cause, so `failure` names the cause
   * and the observation is kept here rather than discarded. Null whenever
   * `failure` is already the engine's own account.
   */
  observedFailure: { kind: string; message: string } | null;
  /**
   * False where the attempt failed before anything was sent to a model: no
   * worker existed yet, or a held one was not given the turn. Absent, only
   * the failure's kind can say so.
   */
  dispatched?: false;
  /**
   * How the attempt's worker process died, when the engine observed it —
   * the exit status or terminating signal, so a killed leg is
   * distinguishable from one that returned nothing. Null when the worker
   * returned normally or its engine has no process handle to observe.
   */
  workerExit: { exitCode: number | null; signal: string | null } | null;
  /**
   * The Codex app-server diagnostic observed for this failed attempt. Null
   * when the engine supplied no diagnostic, rather than an inferred cause.
   */
  appServerDiagnostic: AppServerDiagnostic | null;
  rawOutput: string | null;
  validatedOutput: unknown;
  /** The served model this attempt's engine reported, when it reported one. */
  resolvedModel: string | null;
  /**
   * The reasoning effort this attempt's turn actually ran at, as its engine
   * reported it — the resolved-option analogue of `resolvedModel`, and the
   * only durable trace of an unpinned turn's ambient default. Null where the
   * engine reports none, never the requested pin (which `effort` on the
   * agent record already carries).
   */
  resolvedEffort: string | null;
  startedAt: string;
  endedAt: string;
  durationMs: number | null;
  firstDeltaMs: number | null;
  tokenUsageEvents: TokenUsageEvent[];
  transcripts: EngineTranscriptArtifact[];
  diagnostics?: JsonObject;
  /**
   * The background tasks this attempt's worker started and the harness
   * waited on, in the order observed; empty where none was, or the engine
   * has no such notion. A wait with `endedAt: null` is one the attempt's
   * own ending cut short — the task never woke the session in time.
   */
  backgroundWaits: BackgroundTaskWait[];
}

/** A served identity as an engine reports it, either half null where it reported none. */
export interface LiveAttemptIdentity {
  resolvedModel: string | null;
  resolvedEffort: string | null;
}

/** What the runtime knows as an attempt's execution begins. */
export interface LiveAttemptStart {
  effortResolution?: EffortResolution;
  attempt: number;
  startedAt: string;
  /** The target dispatched to: the requested pin, null when unpinned — as the settled attempt's `target`. */
  target: { engine: EngineName; model: string | null };
  /** As the settled attempt's `namedTarget`. */
  namedTarget: string | null;
  remap?: DispatchRemapEvidence;
  /**
   * The served identity the attempt starts with: null on both halves for a
   * fresh thread or session (a first attempt, a retry, a fallback step),
   * whose engine has yet to report; a held session's attempts start with
   * the identity its worker already served, including retries of the first
   * turn, since the engine need not report it again. A fallback target is
   * a fresh worker and starts without the preceding target's identity.
   */
  identity: LiveAttemptIdentity;
}

/**
 * The agent record's `current_attempt`, persisted while an attempt
 * executes and kept, field for field, as the evidence an abandoned
 * record's `attempts` entry is built from (`abandonedAttemptEntry`).
 * Snake-case because it is stored and published exactly as held.
 */
export interface LiveAttemptRecord {
  effort_resolution?: EffortResolution;
  attempt: number;
  started_at: string;
  /**
   * The attempt's live transcript, null until readable: archive-relative
   * for one the harness captures, the engine's own absolute path for one
   * the engine holds (`LIVE_TRANSCRIPTS`).
   */
  transcript: string | null;
  /** Already archived from this live file. A sweep verifies this prefix before skipping it. */
  transcript_prefix?: { bytes: number; sha256: string; session_id: string | null };
  target: { engine: EngineName; model: string | null };
  named_target: string | null;
  remap?: DispatchRemapEvidence;
  resolved_model: string | null;
  resolved_effort: string | null;
}

/**
 * An `attempts` entry for the attempt an abandoned record's writer died
 * with: the evidence the live record held, and null wherever an outcome
 * would stand. No outcome was observed, so a null here means unobserved —
 * not "no output", "no failure" or "no time taken" as it would on a settled
 * entry — and usage reads empty because live usage is not persisted. Same
 * keys as a settled entry, so a reader handles one shape and branches on
 * `status`.
 */
export interface AbandonedAttemptEntry {
  effort_resolution: EffortResolution | null;
  attempt: number;
  status: "abandoned";
  target: { engine: EngineName; model: string | null };
  named_target: string | null;
  remap?: DispatchRemapEvidence;
  failure: null;
  classification: null;
  chain_decision: null;
  observed_failure: null;
  worker_exit: null;
  app_server_diagnostic: null;
  background_waits: [];
  raw_output: null;
  validated_output: null;
  resolved_model: string | null;
  resolved_effort: string | null;
  started_at: string;
  ended_at: null;
  duration_ms: null;
  first_delta_ms: null;
  token_usage_events: [];
  diagnostics: Record<string, never>;
}

function worktreeAttemptEntry(by: Omit<WorktreeAttempt, "attempt"> & { attempt: number | null }): Record<string, unknown> {
  return { agent_id: by.agentId, label: by.label, engine: by.engine, model: by.model, attempt: by.attempt };
}

export function abandonedAttemptEntry(live: LiveAttemptRecord): AbandonedAttemptEntry {
  return {
    attempt: live.attempt,
    status: "abandoned",
    target: { engine: live.target.engine, model: live.target.model },
    // A live entry written before attempts named their target has none.
    named_target: live.named_target ?? null,
    ...(live.remap === undefined ? {} : { remap: live.remap }),
    effort_resolution: live.effort_resolution ?? null,
    failure: null,
    classification: null,
    chain_decision: null,
    observed_failure: null,
    worker_exit: null,
    app_server_diagnostic: null,
    background_waits: [],
    raw_output: null,
    validated_output: null,
    resolved_model: live.resolved_model,
    resolved_effort: live.resolved_effort,
    started_at: live.started_at,
    ended_at: null,
    duration_ms: null,
    first_delta_ms: null,
    token_usage_events: [],
    diagnostics: {}
  };
}

/** Bounded evidence emitted when the Codex transport cannot decode an inbound frame. */
export interface DecodeFailureDiagnostic {
  byteLength: number;
  linePrefix: string;
}

export interface RuntimeAgentRecord {
  id: number;
  engine: EngineName;
  /** The top-level engine, model, and effort describe the original request. */
  headerIdentity: "original_request";
  /** The dispatched prompt, recorded before the engine is called. */
  prompt: string;
  /** Options as the runtime resolved them at dispatch (defaults applied). */
  options: {
    timeoutMs: number | null;
    maxAttempts: number;
  };
  model: string | null;
  effort: string | null;
  effortResolution?: EffortResolution | null;
  /** The fallback chain in force for this record; null when none applies. */
  fallback: FallbackTarget[] | null;
  /**
   * Where `fallback` came from, so the record says why a chain applied or
   * why none did; see {@link FallbackSource}. Written on every record.
   */
  fallbackSource: FallbackSource;
  /** Entries of the chain that the machine's effort bounds ruled out for this call; absent where there were none. */
  fallbackLeftOut?: FallbackEntryLeftOut[];
  /**
   * The named target the call asked for, beside what it resolved to: the
   * name, the file whose binding answered, and the binding's engine and
   * model (null where the binding left the model to the engine's policy;
   * `model` above is then what that policy chose). Null where the call
   * named its engine literally.
   */
  namedTarget: NamedTargetResolution | null;
  /** Launch remap applied to the call or creating turn's first target. */
  remap?: DispatchRemapEvidence;
  /**
   * Which target answered: `entry` is -1 for the call's own target and
   * the chain index thereafter, beside that target's engine and model. Null
   * until an attempt completes — a failed agent names no answering target.
   */
  answeredBy: { entry: number; engine: EngineName; model: string | null } | null;
  resolvedModel: string | null;
  /** The served effort, last write wins across attempts; see the attempt field. */
  resolvedEffort: string | null;
  resolvedCwd: string;
  isolation: "worktree" | null;
  worktree: {
    branch: string | null;
    baseCommit: string;
    state: WorktreeState;
    tipCommit: string | null;
    changed: boolean;
    removed: boolean;
  } | null;
  /**
   * Every worktree this call kept, in the order they finished: a fallback
   * step opens one of its own, and `worktree` is the last alone. In each,
   * `answeredBy` is about this record's own answer.
   */
  worktrees: RunWorktree[];
  label: string | null;
  phase: string | null;
  status: AgentStatus;
  /**
   * Why this agent ended as it did, when the runtime ended it rather than
   * the engine — a run interrupt or a whole-run timeout reaches a worker as
   * whatever its transport happened to notice (a closed app-server, an
   * aborted poll), so the attempt's own failure names the symptom and this
   * names the cause — and, where the agent ended before any attempt was
   * observed, the account of that ending, since the attempts array has no
   * entry to carry it (an engine that refuses an unknown model at dispatch
   * is diagnosed here or nowhere). Null when an attempt's own failure is
   * the account, so one failure has one home and the two cannot disagree.
   * Never an inference: what is not observed reads as unavailable with its
   * reason, never as a manufactured cause.
   */
  terminationCause: TerminalErrorRecord | null;
  creationOrder: number;
  /** The engine group of the latest admitted target; initially the requested engine. */
  concurrencyGroup: string;
  schema: JsonSchema | null;
  /**
   * The call's effective capability strip: the requested names and the
   * per-capability route each resolved to on the dispatching engine's table
   * (`config` = stripped through engine configuration, `absent` = the
   * capability does not exist on that engine's tool surface). A capability
   * with no route is one the worker kept: `unhonouredOptions` says why. Null
   * when no strip was requested.
   */
  strip: {
    requested: StrippableCapability[];
    enforcement: Partial<Record<StrippableCapability, DischargedEnforcement>>;
  } | null;
  /**
   * The call's lean start, where one was requested: the route the
   * dispatching engine used and its configuration mechanism, or
   * `unsupported` and why where the worker was not lean. Null when no lean
   * start was requested.
   */
  lean: ({ requested: true } & LeanStartSupport) | null;
  /**
   * The options a target of this call ran without, in the order they were
   * found; absent where every one was honoured. A held session's later
   * turns repeat what the target serving the session runs without.
   */
  unhonouredOptions?: UnhonouredOption[];
  /**
   * The multi-turn worker session this record is one turn of: the
   * run-scoped session ordinal and this record's 1-based turn number within
   * it. Null for a one-shot call. Grouping per-turn records by `session.id`
   * and ordering by `turn` reconstructs a held worker's whole conversation
   * from the archive alone — each turn's prompt, attempts, and usage are
   * this record's own fields, exactly as for a one-shot call.
   */
  session: {
    id: number;
    turn: number;
    /**
     * Set where the turn compacted the session's conversation in place of
     * sending it anything: what the script asked the summary to keep, null
     * where it asked nothing. `prompt` is then those same words, or empty.
     */
    compaction?: { focus: string | null };
  } | null;
  /**
   * The session's compaction settings as the script gave them; one its
   * engine is not applying is in `unhonouredOptions`. Null where the session
   * set none, and for a one-shot call.
   */
  compaction: CompactionSettings | null;
  /**
   * How full the worker's context was when its engine last told, during this
   * call or turn: `window` is null where the engine does not tell its size,
   * and the whole is null where it told nothing, or where a compaction left
   * the size unknown.
   */
  context: ContextOccupancy | null;
  /**
   * What the engine's capture path observed for this turn. Null means this
   * engine has no capture-state observation, never that a capture was lost.
   */
  transcriptCapture: "retained" | "lost" | null;
  /** The successful schema parse route, once a schema agent has produced a valid value. */
  parseRoute: ParseRoute | null;
  /** Bounded evidence for the latest inbound Codex frame that could not be decoded. */
  decodeFailure: DecodeFailureDiagnostic | null;
  rawOutput: string | null;
  validatedOutput: unknown;
  queuedMs: number;
  executionMs: number;
  attempts: RuntimeAgentAttemptRecord[];
}

/**
 * The terminal error that ended a run, as a consumer holding only the
 * archive reads it. `kind` is the error's class name, which is what
 * discriminates a script bug (`WorkflowScriptError`) from an unknown-engine
 * typo (`UnknownEngineError`) from a whole-run timeout
 * (`WorkflowTimeoutError`) from a budget refusal (`BudgetExceededError`) —
 * four cases that otherwise all read as bare `failed`.
 */
export interface TerminalErrorRecord {
  kind: string;
  message: string;
}

export interface RunRecordFinishOptions {
  /**
   * The launcher's own terminal statuses. `abandoned` belongs to the reaper
   * alone, and `incomplete` to the writer alone — a launcher reporting a
   * clean run cannot also judge whether the archive that records it survived.
   */
  status: Exclude<RunStatus, "in-progress" | "abandoned" | "incomplete">;
  exitCode: number;
  result: unknown;
  /**
   * What ended the run, when it ended badly. Null on a clean finish and
   * where the launcher never saw an error — never an inferred cause.
   */
  error?: TerminalErrorRecord | null;
  /** The run's single-family judgement, for the manifest's `single_family`; omitted or null where the run says nothing. */
  singleFamily?: SingleFamilyJudgement | null;
  dispatchRemapUnmatched?: string[];
  endedAt?: string;
}

interface FileEntry {
  path: string;
  size: number;
  sha256: string;
}

/**
 * A file the manifest declares that the archive could not account for when
 * the run sealed. `missing` is the deleted-archive case (the file the
 * manifest promises is ENOENT); `size-mismatch` is a file replaced beneath
 * the writer. The reconciliation checks presence and size, not content —
 * the recorded `sha256` is the consumer's own walk, and re-hashing every
 * transcript at seal would buy nothing the consumer does not already do.
 */
interface FileLossRecord {
  path: string;
  reason: "missing" | "size-mismatch";
}

/**
 * What the archive says about its own wholeness — the answer to the two
 * questions the `files` table cannot answer about itself.
 *
 * `manifest_sha256` covers the manifest itself, which no entry in `files`
 * ever can: it is the sha256 of the manifest's own canonical form with this
 * field set to `null`. A consumer verifies it by parsing the manifest,
 * writing `null` over this field, re-canonicalising, and hashing — the same
 * two-space sorted-key JSON the writer emits. It is a self-attestation, not
 * a signature: it catches the edited field and the truncated write, and a
 * forger who recomputes it defeats it. There is no key material in the
 * archive with which to do better.
 *
 * `files_lost` is written at seal, when the writer reconciles the table
 * against the directory it describes. A run whose archive was deleted
 * mid-flight lands here rather than in a `complete` status over absent
 * files.
 */
interface ManifestIntegrity {
  algorithm: "sha256";
  /**
   * The verification rule for `manifest_sha256`, stated in the archive so
   * a cold consumer needs nothing from this codebase — the same
   * self-description discipline as the args' `canonical_archive_path`.
   * Always {@link DIGEST_RECIPE}; the sentinel's integrity block carries
   * the same rule for its own digest field.
   */
  recipe: string;
  manifest_sha256: string | null;
  files_lost: FileLossRecord[];
}

interface NamespaceRecord {
  strategy: "git-root-realpath-sha256";
  id: string;
  material: string;
  hash: string;
}

interface GitState {
  root: string | null;
  head: string | null;
  dirty: boolean | null;
  diffPath: string | null;
}

/**
 * Liveness evidence for the process that owns this manifest, written once at
 * start — the one write that makes a durable `in-progress` run decidable
 * after its writer dies without a heartbeat stream. A consumer (or the
 * reaper) checks the recorded pid against the live process table, with the
 * process start ticks discriminating pid reuse. `start_ticks` is
 * `/proc`-derived and null where no readable proc filesystem exists; a
 * null-ticks owner is never reaped — evidence that was never recorded
 * cannot be judged, so the conservative reading is "possibly live".
 */
type RunOwnerRecord = ProcessOwnerRecord;

/** Written by the reaper beside the flipped status: what it observed, when, and as whom. */
interface AbandonmentRecord {
  observed_at: string;
  reason: OwnerGoneReason;
  observed_by: { pid: number; run_uuid: string };
}

interface Manifest {
  schema_version: typeof SCHEMA_VERSION;
  kind: "run_manifest";
  run_id: string;
  run_uuid: string;
  /** The launching session's supplied identity; null means it was not supplied. */
  caller_identity: string | null;
  namespace: NamespaceRecord;
  status: RunStatus;
  owner: RunOwnerRecord;
  abandonment?: AbandonmentRecord;
  started_at: string;
  ended_at: string | null;
  workflow: {
    path: string;
    archive_path: string;
    sha256: string;
  };
  args: {
    archive_path: string;
    /**
     * The exact canonical JSON text whose bytes `sha256` covers. This is
     * archived separately from the descriptive args envelope so an archive
     * consumer can verify the digest without depending on writer behaviour.
     */
    canonical_archive_path: string;
    sha256: string;
  };
  meta: {
    task: unknown;
    raw: unknown;
  };
  cli_flags: CliFlagsRecord;
  worker_scope: Resolved<WorkerScopeGrouping>;
  concurrency: {
    agent_ceiling: Resolved<number | null>;
    engines: Partial<Record<EngineName, Resolved<number>>>;
  };
  /** See {@link EffectiveRunSettingsRecord}: values with their winning layers. */
  budget_ceilings: Partial<Record<EngineName, Resolved<number | null>>>;
  run_timeout_ms: Resolved<number | null>;
  dispatch_remap?: Resolved<string[]>;
  dispatch_remap_unmatched?: string[];
  /**
   * The named targets in force when the run started: the file they were read
   * from (null where the run had none) and each name's binding, its model
   * and chain null where the binding names none.
   */
  named_targets: NamedTargetsRecord;
  machine_fallback: MachineFallback | null;
  effort: EffortPolicy | null;
  /** Whether the machine's single-family notice was on for this run. */
  single_family_notice: boolean;
  /**
   * Set at the run's end, with the notice on, when every worker resolved
   * onto one model family: that family and the worker count. Null while the
   * run is open, with the notice off, and where the workers spanned
   * families, none ran, or one's family is unknown.
   */
  single_family: SingleFamilyJudgement | null;
  git: {
    start: GitState;
    end: GitState | null;
  };
  environment: {
    os: {
      platform: string;
      release: string;
      arch: string;
    };
    node: string;
    tools: Record<string, string | null>;
  };
  harness: {
    package_name: string;
    package_version: string;
    commit: string | null;
    commit_unavailable: "bundle-has-no-embedded-commit" | "git-head-unavailable" | null;
  };
  result: {
    archive_path: string | null;
    exit_code: number | null;
  };
  /**
   * What ended the run: the terminal error's kind and message, or null when
   * the run ended cleanly (or ended badly with no error observed). The one
   * thing a consumer cannot reconstruct from the rest of the archive.
   */
  error: TerminalErrorRecord | null;
  /**
   * The root workflow and every composed child it invoked, in call order.
   * One run, one grouping identity: the root's `meta.task` remains the
   * consumer's key, and a child is an invocation inside the run, never a
   * second run.
   */
  workflow_invocations: WorkflowInvocationEntry[];
  /**
   * The run's hold lifecycle, append-only in event order: each raise,
   * accepted answer, rejected answer, and timeout, so a consumer holding
   * only the archive can reconstruct what the run waited on and how each
   * wait ended. The hold files themselves are transient coordination state;
   * this list is their durable trace.
   */
  hold_events: HoldEventEntry[];
  /**
   * What happened to the run's multi-turn workers outside any one turn's
   * own outcome, append-only in event order. A turn's outcome is its agent
   * record's; an entry here is the session's, written when the event is
   * observed — between turns included — so a worker lost while it sat idle
   * is on record at once and no settled turn's record is rewritten to say
   * so. `session_id` is the `session.id` every turn's agent record carries.
   */
  session_events: SessionEventEntry[];
  /**
   * Script-recorded counts: names the author chose, numbers the
   * script recorded through the `tally` hook, stored verbatim beside the
   * usage rollup — a name recorded again replaces its value. The runtime
   * validates the shape and knows nothing of the meaning.
   */
  tallies: Record<string, number>;
  tallies_unavailable: "none-recorded" | null;
  cost_rollup: CostRollup;
  files: FileEntry[];
  integrity: ManifestIntegrity;
}

interface HoldEventEntry {
  hold_id: string;
  event: "raised" | "answered" | "answer-rejected" | "timed-out" | "retired";
  /** The accepted verdict on `answered`; null elsewhere. */
  verdict: string | null;
  /** The rejection reason on `answer-rejected`; null elsewhere. */
  reason: string | null;
  /** The rejected file's submitted verdict; null only when the state explains why. */
  attempted_verdict: string | null;
  /** The evidence quality for `attempted_verdict`; null outside rejected answers. */
  attempted_verdict_state: "submitted" | "missing-or-non-string" | "unparseable" | null;
  /** On `answered`: who wrote the answer, as the decision file named it; null when it named no one, and elsewhere. */
  answered_by: string | null;
  /** On `answered`: the decider's note; null when none, and elsewhere. */
  note: string | null;
  at: string;
}

/**
 * The session lifecycle vocabulary. `lost`: the session's engine established
 * that its held worker is gone for good while the session was still open
 * (`EngineSessionObserver.onLost`). A session the script closed, or the
 * run's ending closed, records nothing. `compacted`: the engine replaced
 * the held conversation with a summary, by itself or as the script asked.
 */
type SessionEventKind = "lost" | "compacted";

interface SessionEventEntry {
  /** The run-scoped session ordinal: `session.id` on each of its turns' agent records. */
  session_id: number;
  engine: EngineName;
  event: SessionEventKind;
  /**
   * The engine's own identity for the held worker — the value the session's
   * archived transcripts carry as `session_id` (Claude) or `thread_id`
   * (Codex) — or null where the engine had assigned none.
   */
  native_session: string | null;
  /** How many of the session's turns had settled when the event was observed. */
  turns_settled: number;
  /** The turn executing when the event was observed, or null when the session sat idle between turns. */
  turn_in_flight: number | null;
  /** The engine's account of the event, in its own words. */
  reason: string;
  /** On `compacted`: whether the script asked for it or the engine chose to. */
  trigger?: CompactionTrigger;
  /** On `compacted`: how full the context was before it and after, each null where the engine did not tell. */
  tokens_before?: number | null;
  tokens_after?: number | null;
  at: string;
}

/** One session lifecycle event, as the runtime hands it to `recordSessionEvent`. */
export type SessionEventRecord = SessionEventFields & (
  | { event: "lost" }
  | { event: "compacted"; trigger: CompactionTrigger; tokensBefore: number | null; tokensAfter: number | null }
);

interface SessionEventFields {
  sessionId: number;
  engine: EngineName;
  nativeSession: string | null;
  turnsSettled: number;
  turnInFlight: number | null;
  reason: string;
  /** Epoch ms the engine observed the event. */
  observedAt: number;
}

interface WorkflowInvocationEntry {
  /**
   * Recording order: 0 is the root; children take the next ordinal as their
   * pre-run record reaches the writer. Concurrent `workflow()` calls in one
   * `parallel()` are ordered by when each finished resolving, which is the
   * earliest moment provenance exists to record.
   */
  ordinal: number;
  /** The invoking entry's ordinal; null for the root. */
  parent: number | null;
  path: string;
  source: {
    /** sha256 of the archived source file's exact bytes. */
    archive_path: string;
    sha256: string;
  };
  args: {
    /**
     * sha256 of the exact canonical JSON text at `canonical_archive_path`,
     * matching the root manifest's `args.sha256` semantics. `archive_path`
     * remains the descriptive envelope with `{schema_version, kind, value}`.
     */
    archive_path: string;
    canonical_archive_path: string;
    sha256: string;
  };
}

export interface WorkflowInvocationRecord {
  /** The resolved script path the invocation ran. */
  scriptPath: string;
  source: string;
  args: unknown;
  /** The invoking invocation's ordinal — 0 when the root called it. */
  parentOrdinal: number;
}

/** One entry of an agent record's `transcripts`. */
interface TranscriptReference {
  attempt: number;
  /** Byte position in the native file at which this copy begins. */
  start_byte?: number;
  path: string;
  format: "jsonl" | "text";
  source: string;
  partial: boolean;
  thread_id: string | null;
  session_id: string | null;
}

interface AgentPublication {
  record: RuntimeAgentRecord;
  failure?: { error: unknown };
}

interface AgentPublicationBatch {
  entries: AgentPublication[];
  completion: Promise<void>;
}

export class RunRecordWriter {
  readonly archiveDir: string;
  readonly manifest: Manifest;

  #cwd: string;
  #files = new Map<string, FileEntry>();
  #agents = new Map<number, RuntimeAgentRecord>();
  #tmpSeq = 0;
  #writeChain: Promise<unknown> = Promise.resolve();
  #agentBatch: AgentPublicationBatch | null = null;
  #sealed = false;
  #currentAttempts = new Map<number, LiveAttemptRecord>();
  /** The archive-held live transcript each attempt wrote, by `<agent>:<attempt>`, kept for the attempt's settlement. */
  #liveTranscripts = new Map<string, { path: string; source: string }>();
  /** What links each attempt's archived transcripts, by `<agent>:<attempt>`, for a record written again after its content was let go. */
  #transcriptRefs = new Map<string, TranscriptReference[]>();
  /** Last successful copy per held session. Keep the running digest, never the conversation. */
  #sessionTranscripts = new Map<number, { path: string; sessionId: string | null; bytes: number; hash: Hash }>();
  /** The running digest of each such file, by path, so an append never re-reads what it has already written. */
  #liveTranscriptHashes = new Map<string, { hash: Hash; size: number }>();

  private constructor(archiveDir: string, cwd: string, manifest: Manifest) {
    this.archiveDir = archiveDir;
    this.#cwd = cwd;
    this.manifest = manifest;
  }

  /**
   * Concurrent agents settle independently, but the manifest is one shared
   * read-modify-write document: interleaved writes would race each other (and
   * previously collided on same-millisecond temp names). Every mutating public
   * operation runs through this chain, so each snapshot on disk reflects all
   * operations before it. One failed write must not poison later ones.
   */
  #serialise<T>(task: () => Promise<T>): Promise<T> {
    // A different operation is an ordering boundary: later agent writes
    // must not join a batch ahead of an attempt, tally, or seal.
    this.#agentBatch = null;
    const next = this.#writeChain.then(task, task);
    this.#writeChain = next.catch(() => undefined);
    return next;
  }

  static async start(options: RunRecordStartOptions): Promise<RunRecordWriter> {
    try {
      return await RunRecordWriter.#open(options);
    } catch (error) {
      throw new RunRecordStartError(options.storeDir, error);
    }
  }

  static async #open(options: RunRecordStartOptions): Promise<RunRecordWriter> {
    const namespace = await deriveNamespace(options.cwd);
    const runId = `${namespace.id}:${options.runUuid}`;
    const archiveDir = runDirectoryFor(options.storeDir, namespace, options.runUuid);
    await mkdir(archiveDir, { recursive: true });

    const harnessRoot = await findHarnessRoot();
    const packageInfo = await readPackageInfo(harnessRoot ?? path.dirname(fileURLToPath(import.meta.url)));
    // A standalone bundle has no checkout beside it. The workflow's cwd is
    // not the product's source and must never be reported as its commit.
    const harnessCommit = harnessRoot === null ? null : await git(["rev-parse", "HEAD"], harnessRoot);
    const gitStart = await readGitState(options.cwd, "git/start.diff", archiveDir);
    const canonicalArgs = canonicalJson(options.args);
    const writer = new RunRecordWriter(archiveDir, options.cwd, {
      schema_version: SCHEMA_VERSION,
      kind: "run_manifest",
      run_id: runId,
      run_uuid: options.runUuid,
      caller_identity: options.callerIdentity ?? null,
      namespace,
      status: "in-progress",
      owner: await captureProcessOwner(options.procDir ?? "/proc", os.hostname()),
      started_at: options.startedAt ?? new Date().toISOString(),
      ended_at: null,
      workflow: {
        path: options.workflowPath,
        archive_path: "workflow.js",
        sha256: sha256(options.workflowSource)
      },
      args: {
        archive_path: "args.json",
        canonical_archive_path: "args.canonical.json",
        sha256: sha256(canonicalArgs)
      },
      meta: {
        task: null,
        raw: null
      },
      cli_flags: options.cliFlags,
      worker_scope: options.workerScope ?? { value: "worker", layer: "default" },
      concurrency: {
        agent_ceiling: options.concurrency?.agentCeiling ?? { value: null, layer: "default" },
        engines: options.concurrency?.engines ?? {}
      },
      budget_ceilings: options.effectiveSettings?.budgetCeilings ?? {},
      run_timeout_ms: options.effectiveSettings?.runTimeoutMs ?? { value: null, layer: "default" },
      ...(options.effectiveSettings?.dispatchRemap === undefined ? {} : { dispatch_remap: options.effectiveSettings.dispatchRemap }),
      named_targets: namedTargetsRecord(options.namedTargets),
      machine_fallback: options.machineFallback === undefined ? null : structuredClone(options.machineFallback),
      effort: options.effortPolicy ?? null,
      single_family_notice: options.singleFamilyNotice ?? true,
      single_family: null,
      git: {
        start: gitStart,
        end: null
      },
      environment: {
        os: {
          platform: os.platform(),
          release: os.release(),
          arch: os.arch()
        },
        node: process.version,
        tools: await toolVersions(archiveDir)
      },
      harness: {
        package_name: packageInfo.name,
        package_version: packageInfo.version,
        commit: harnessCommit,
        commit_unavailable: harnessCommit !== null ? null : harnessRoot === null
          ? "bundle-has-no-embedded-commit"
          : "git-head-unavailable"
      },
      result: {
        archive_path: null,
        exit_code: null
      },
      error: null,
      workflow_invocations: [
        {
          ordinal: 0,
          parent: null,
          path: options.workflowPath,
          source: {
            archive_path: "workflow.js",
            sha256: sha256(options.workflowSource)
          },
          args: {
            archive_path: "args.json",
            canonical_archive_path: "args.canonical.json",
            sha256: sha256(canonicalArgs)
          }
        }
      ],
      hold_events: [],
      session_events: [],
      tallies: {},
      tallies_unavailable: "none-recorded",
      cost_rollup: {},
      files: [],
      integrity: {
        algorithm: "sha256",
        recipe: DIGEST_RECIPE,
        manifest_sha256: null,
        files_lost: []
      }
    });

    await writer.#writeText("workflow.js", options.workflowSource);
    await writer.#writeJson("args.json", {
      schema_version: SCHEMA_VERSION,
      kind: "run_args",
      value: options.args
    });
    await writer.#writeText("args.canonical.json", canonicalArgs);
    if (gitStart.diffPath !== null) {
      await writer.#trackFile(gitStart.diffPath);
    }
    await writer.#writeManifest();
    // A new writer starting in the namespace is the reap trigger: siblings
    // whose owner is provably gone become terminal now, so the store never
    // needs an age heuristic to tell abandoned from live. The sweep can
    // never fail this run (every failure path inside it is swallowed); it
    // is awaited, costing one or two manifest reads per sibling.
    await reapAbandonedRuns({
      namespaceDir: path.dirname(archiveDir),
      skipRunUuid: options.runUuid,
      procDir: options.procDir ?? "/proc",
      observer: { pid: process.pid, runUuid: options.runUuid }
    });
    return writer;
  }

  async noteMeta(meta: unknown): Promise<void> {
    await this.#serialise(async () => {
      if (this.#sealed) {
        return;
      }
      this.manifest.meta = {
        task: extractTask(meta),
        raw: meta
      };
      await this.#writeManifest();
    });
  }

  /**
   * Record a composed child's invocation: its source and args are archived
   * beside the root's (same hashing, same canonicalisation), the manifest
   * gains an ordered entry carrying the parent link, and the assigned
   * ordinal is returned so nested provenance (if a deeper level is ever
   * permitted) can name its parent. One run identity throughout — a child
   * never opens a second archive.
   */
  async recordWorkflowInvocation(invocation: WorkflowInvocationRecord): Promise<number> {
    // Snapshot at the boundary, like recordAgent: args may be a live object
    // a concurrent sibling mutates while this write waits on the chain.
    const args = structuredClone(invocation.args);
    return await this.#serialise(async () => {
      if (this.#sealed) {
        // Nothing was recorded, so no ordinal exists to return; -1 is the
        // honest non-value rather than a number that names a ghost entry.
        return -1;
      }
      const ordinal = this.manifest.workflow_invocations.length;
      const directory = `workflows/${padId(ordinal)}`;
      const sourcePath = `${directory}/workflow.js`;
      const argsPath = `${directory}/args.json`;
      const canonicalArgsPath = `${directory}/args.canonical.json`;
      const canonicalArgs = canonicalJson(args);
      await this.#writeText(sourcePath, invocation.source);
      await this.#writeJson(argsPath, {
        schema_version: SCHEMA_VERSION,
        kind: "workflow_args",
        value: args
      });
      await this.#writeText(canonicalArgsPath, canonicalArgs);
      this.manifest.workflow_invocations.push({
        ordinal,
        parent: invocation.parentOrdinal,
        path: invocation.scriptPath,
        source: {
          archive_path: sourcePath,
          sha256: sha256(invocation.source)
        },
        args: {
          archive_path: argsPath,
          canonical_archive_path: canonicalArgsPath,
          sha256: sha256(canonicalArgs)
        }
      });
      await this.#writeManifest();
      return ordinal;
    });
  }

  /**
   * Append one hold lifecycle event from the runtime's event stream.
   * Same intent-before-outcome principle as the dispatch-time agent write:
   * the raise is recorded when it happens, so a run that dies mid-hold
   * still shows what it was waiting on. Unrecognised methods are ignored —
   * the runtime forwards its hold events unfiltered.
   */
  async recordHoldEvent(event: { method: string; params: Record<string, unknown>; receivedAt: number }): Promise<void> {
    const kind = holdEventKind(event.method);
    if (kind === null || typeof event.params.holdId !== "string") {
      return;
    }
    const entry: HoldEventEntry = {
      hold_id: event.params.holdId,
      event: kind,
      verdict: kind === "answered" && typeof event.params.verdict === "string" ? event.params.verdict : null,
      reason: kind === "answer-rejected" && typeof event.params.reason === "string" ? event.params.reason : null,
      attempted_verdict:
        kind === "answer-rejected" && typeof event.params.attemptedVerdict === "string"
          ? event.params.attemptedVerdict
          : null,
      attempted_verdict_state:
        kind === "answer-rejected" && isAttemptedVerdictState(event.params.attemptedVerdictState)
          ? event.params.attemptedVerdictState
          : null,
      answered_by: (kind === "answered" || kind === "answer-rejected") && typeof event.params.answeredBy === "string" ? event.params.answeredBy : null,
      note: kind === "answered" && typeof event.params.note === "string" ? event.params.note : null,
      at: new Date(event.receivedAt).toISOString()
    };
    await this.#serialise(async () => {
      if (this.#sealed) {
        return;
      }
      this.manifest.hold_events.push(entry);
      await this.#writeManifest();
    });
  }

  /**
   * Append one session lifecycle event. It lands in the manifest at once,
   * whether or not any of the session's turns is executing, so the event is
   * in the archive however the run then ends; a manifest already sealed
   * takes nothing.
   */
  async recordSessionEvent(event: SessionEventRecord): Promise<void> {
    const entry: SessionEventEntry = {
      session_id: event.sessionId,
      engine: event.engine,
      event: event.event,
      native_session: event.nativeSession,
      turns_settled: event.turnsSettled,
      turn_in_flight: event.turnInFlight,
      reason: event.reason,
      ...(event.event === "compacted" ? { trigger: event.trigger, tokens_before: event.tokensBefore, tokens_after: event.tokensAfter } : {}),
      at: new Date(event.observedAt).toISOString()
    };
    await this.#serialise(async () => {
      if (this.#sealed) {
        return;
      }
      this.manifest.session_events.push(entry);
      await this.#writeManifest();
    });
  }

  /**
   * Record one named count from the script body. Last write wins per
   * name, and the write lands in the manifest at once — a count recorded
   * before the run ends by any handleable path is in the archive whether
   * or not `finish()` is ever reached.
   */
  async recordTally(name: string, value: number): Promise<void> {
    await this.#serialise(async () => {
      if (this.#sealed) {
        return;
      }
      // Names are the author's, reserved words included: a plain assignment
      // of `__proto__` would invoke the inherited setter and record nothing,
      // so the count is always defined as an own enumerable property.
      Object.defineProperty(this.manifest.tallies, name, { value, enumerable: true, writable: true, configurable: true });
      this.manifest.tallies_unavailable = null;
      await this.#writeManifest();
    });
  }

  /**
   * Publish execution start separately from dispatch and settlement. The
   * new attempt replaces any earlier one whole, so identity observed on a
   * refused or retried attempt never carries onto the next.
   */
  async recordAttemptStart(id: number, start: LiveAttemptStart): Promise<void> {
    await this.#serialise(async () => {
      if (this.#sealed) return;
      const record = this.#agents.get(id);
      if (record === undefined || record.status !== "in-progress") return;
      this.#currentAttempts.set(id, {
        attempt: start.attempt,
        started_at: start.startedAt,
        transcript: null,
        target: { engine: start.target.engine, model: start.target.model },
        named_target: start.namedTarget,
        ...(start.remap === undefined ? {} : { remap: start.remap }),
        ...(start.effortResolution === undefined ? {} : { effort_resolution: start.effortResolution }),
        resolved_model: start.identity.resolvedModel,
        resolved_effort: start.identity.resolvedEffort
      });
      await this.#publishCurrentAttempt(id);
    });
  }

  /**
   * Persist a served identity the engine reported for the running attempt,
   * before it settles, so a writer that dies mid-attempt leaves the model
   * and effort that were serving it. Each value replaces the live
   * attempt's own — a null clears it, since an engine reporting none for
   * this attempt has unsaid the earlier report — and the manifest's
   * roll-up is recomputed in the same write, so the running attempt books
   * under the model now serving it. Ignored unless `attempt` is the live
   * attempt, so a late callback from an attempt already replaced never
   * relabels its successor.
   */
  async recordAttemptIdentity(id: number, attempt: number, identity: LiveAttemptIdentity): Promise<void> {
    await this.#serialise(async () => {
      if (this.#sealed) return;
      const current = this.#currentAttempts.get(id);
      if (current?.attempt !== attempt) return;
      if (current.resolved_model === identity.resolvedModel && current.resolved_effort === identity.resolvedEffort) return;
      current.resolved_model = identity.resolvedModel;
      current.resolved_effort = identity.resolvedEffort;
      await this.#publishCurrentAttempt(id);
    });
  }

  /** Clear execution metadata before another target waits for admission. */
  async recordAttemptEnd(id: number, attempt: number): Promise<void> {
    await this.#serialise(async () => {
      if (this.#sealed || this.#currentAttempts.get(id)?.attempt !== attempt) return;
      this.#currentAttempts.delete(id);
      await this.#publishCurrentAttempt(id);
    });
  }

  /**
   * Publish the path of a transcript the engine holds itself as the running
   * attempt's, without copying a growing file. Rejects where the file is
   * not there to read. Ignored unless `attempt` is the live attempt.
   */
  async referenceEngineTranscript(id: number, attempt: number, transcriptPath: string): Promise<void> {
    await this.#serialise(async () => {
      if (this.#sealed) return;
      const current = this.#currentAttempts.get(id);
      if (current?.attempt !== attempt) return;
      await stat(transcriptPath);
      current.transcript = transcriptPath;
      const session = this.#agents.get(id)?.session;
      const prior = session && this.#sessionTranscripts.get(session.id);
      if (prior?.path === transcriptPath) {
        current.transcript_prefix = { bytes: prior.bytes, sha256: prior.hash.copy().digest("hex"), session_id: prior.sessionId };
      } else {
        delete current.transcript_prefix;
      }
      await this.#publishCurrentAttempt(id);
    });
  }

  /**
   * Append one event to the running attempt's live transcript: a JSONL
   * file in the archive that grows as the worker's output arrives, for an
   * engine whose transcript the harness captures (`LIVE_TRANSCRIPTS`). The
   * line is on disk before the file's path is published as the attempt's
   * transcript, which the first line does. Returns the archive-relative
   * path, or null where nothing was written: the archive is sealed,
   * `attempt` is not the live attempt, or its engine has no such transcript.
   *
   * The file takes the name the attempt's settled artefact will have, so
   * settlement meets it there (`#recordAgent`): an artefact with the same
   * bytes leaves the file as it is, any other content replaces it, and an
   * attempt that settles with no artefact of that name keeps the file,
   * linked as a partial transcript. A writer that dies first leaves the
   * path on `current_attempt`, from which the next run's sweep links it
   * (`reconcileAbandonedAgentRecord`).
   */
  async appendLiveTranscript(id: number, attempt: number, event: unknown): Promise<string | null> {
    const content = transcriptLine(event);
    return await this.#serialise(async () => {
      if (this.#sealed) return null;
      const current = this.#currentAttempts.get(id);
      if (current?.attempt !== attempt) return null;
      const transcript = LIVE_TRANSCRIPTS[current.target.engine];
      if (transcript?.held !== "archive") return null;
      const relativePath = attemptTranscriptPath(id, attempt, 1, transcript.filename, "jsonl");
      await mkdir(path.dirname(path.join(this.archiveDir, relativePath)), { recursive: true });
      await appendFile(path.join(this.archiveDir, relativePath), content);
      const digest = this.#liveTranscriptHashes.get(relativePath) ?? { hash: createHash("sha256"), size: 0 };
      digest.hash.update(content);
      digest.size += Buffer.byteLength(content);
      this.#liveTranscriptHashes.set(relativePath, digest);
      this.#files.set(relativePath, {
        path: relativePath, size: digest.size, sha256: digest.hash.copy().digest("hex")
      });
      this.#liveTranscripts.set(`${id}:${attempt}`, { path: relativePath, source: transcript.source });
      if (current.transcript !== relativePath) {
        current.transcript = relativePath;
        await this.#publishCurrentAttempt(id);
      } else {
        await this.#writeManifest();
      }
      return relativePath;
    });
  }

  /** Update live metadata without replaying settled attempt artefact writes. */
  async #publishCurrentAttempt(id: number): Promise<void> {
    const relativePath = `agents/${padId(id)}/agent.json`;
    const record = JSON.parse(await readFile(path.join(this.archiveDir, relativePath), "utf8"));
    const current = this.#currentAttempts.get(id);
    if (current === undefined) {
      delete record.current_attempt;
    } else {
      record.current_attempt = structuredClone(current);
    }
    await this.#writeJson(relativePath, record);
    this.manifest.cost_rollup = buildCostRollup(this.#rollupViews());
    await this.#writeManifest();
  }

  /**
   * The roll-up's view of every recorded agent: its settled attempts, then
   * its live attempt where one runs that is not already settled — the live
   * entry outlasts its own settlement until the next attempt or the
   * settled record replaces it, and must not book the attempt twice.
   */
  #rollupViews(): RollupAgentView[] {
    return [...this.#agents.values()].map((record) => {
      const attempts: RollupAttemptView[] = record.attempts.map((attempt) => ({
        attempt: attempt.attempt,
        engine: attempt.target.engine,
        resolvedModel: attempt.resolvedModel,
        settled: true,
        failureKind: attempt.failure?.kind ?? null,
        dispatched: attempt.dispatched !== false,
        tokenUsageEvents: attempt.tokenUsageEvents,
        unreadSubagents: unreadSubagentModels(attempt.diagnostics)
      }));
      const live = this.#currentAttempts.get(record.id);
      if (live !== undefined && !attempts.some((attempt) => attempt.attempt === live.attempt)) {
        attempts.push({
          attempt: live.attempt,
          engine: live.target.engine,
          resolvedModel: live.resolved_model,
          settled: false,
          failureKind: null,
          dispatched: true,
          tokenUsageEvents: [],
          unreadSubagents: []
        });
      }
      // Every start the runtime announced is in #currentAttempts before any
      // write of it can fail, so this view lists every attempt that ran.
      return { id: record.id, engine: record.engine, resolvedModel: record.resolvedModel, attempts, mayHaveUnlistedAttempt: false };
    });
  }

  /**
   * Write an agent's record as it now stands, with a copy of each attempt's
   * transcript. A record can be written any number of times. One whose
   * transcript content an earlier write archived may come back without it
   * (`content: null`): the archived copy stays, and stays linked.
   *
   * Rejects where a transcript could not be archived, once the record itself
   * is written without it. The caller then still holds the content, and the
   * next write tries again.
   */
  async recordAgent(record: RuntimeAgentRecord): Promise<void> {
    // Snapshot at the boundary: the runtime keeps mutating its live record
    // between the dispatch-time write and settlement, and the manifest
    // roll-up is recomputed from #agents on every later write — a retained
    // alias would let the manifest publish usage the agent's own persisted
    // JSON does not yet contain.
    const entry: AgentPublication = { record: snapshotOf(record) };
    let batch = this.#agentBatch;
    if (batch === null) {
      const entries: AgentPublication[] = [];
      const completion = this.#serialise(async () => {
        // Once writing starts, new arrivals queue behind this publication.
        // Each caller still waits for its files and manifest to reach disk.
        if (this.#agentBatch?.entries === entries) this.#agentBatch = null;
        if (this.#sealed) return;
        for (const publication of entries) {
          try {
            await this.#recordAgent(publication.record);
          } catch (error) {
            // One failed artefact must not discard the other callers' writes.
            publication.failure = { error };
          }
        }
        this.manifest.cost_rollup = buildCostRollup(this.#rollupViews());
        await this.#writeManifest();
      });
      batch = { entries, completion };
      this.#agentBatch = batch;
    }
    batch.entries.push(entry);
    await batch.completion;
    if (entry.failure !== undefined) throw entry.failure.error;
  }

  async #recordAgent(record: RuntimeAgentRecord): Promise<void> {
    this.#agents.set(record.id, { ...record, attempts: record.attempts.map(withoutTranscriptContent) });
    if (record.status !== "in-progress") this.#currentAttempts.delete(record.id);
    const agentDir = `agents/${padId(record.id)}`;
    const transcriptRefs: TranscriptReference[] = [];
    const lost: unknown[] = [];
    for (const attempt of record.attempts) {
      try {
        transcriptRefs.push(...await this.#archiveTranscripts(record.id, attempt));
      } catch (error) {
        lost.push(error);
      }
    }

    const agentJsonPath = `${agentDir}/agent.json`;
    const unsettledTiming = record.status === "in-progress" || record.status === "abandoned";
    await this.#writeJson(agentJsonPath, {
      ...(this.#currentAttempts.has(record.id) ? { current_attempt: structuredClone(this.#currentAttempts.get(record.id)!) } : {}),
      schema_version: SCHEMA_VERSION,
      kind: "agent_record",
      id: record.id,
      engine: record.engine,
      header_identity: record.headerIdentity,
      prompt: record.prompt,
      options: {
        timeout_ms: record.options.timeoutMs,
        max_attempts: record.options.maxAttempts
      },
      model: record.model,
      effort: record.effort,
      fallback: record.fallback,
      fallback_source: { ...record.fallbackSource },
      ...(record.fallbackLeftOut === undefined ? {} : { fallback_left_out: record.fallbackLeftOut }),
      named_target: record.namedTarget === null ? null : { ...record.namedTarget },
      ...(record.remap === undefined ? {} : { remap: record.remap }),
      effort_resolution: record.effortResolution ?? null,
      answered_by: record.answeredBy,
      resolved_model: record.resolvedModel,
      resolved_effort: record.resolvedEffort,
      resolved_cwd: record.resolvedCwd,
      isolation: record.isolation,
      worktree:
        record.worktree === null
          ? null
          : {
              branch: record.worktree.branch,
              base_commit: record.worktree.baseCommit,
              state: record.worktree.state,
              tip_commit: record.worktree.tipCommit,
              changed: record.worktree.changed,
              removed: record.worktree.removed
            },
      worktrees: record.worktrees.map((worktree) => ({
        path: worktree.path,
        branch: worktree.branch,
        base_commit: worktree.baseCommit,
        state: worktree.state,
        tip_commit: worktree.tipCommit,
        made_by: worktreeAttemptEntry(worktree.madeBy),
        answered_by: worktree.answeredBy === null ? null : worktreeAttemptEntry(worktree.answeredBy)
      })),
      label: record.label,
      phase: record.phase,
      status: record.status,
      termination_cause: record.status === "in-progress" && record.terminationCause === null
        ? { kind: "record-unsettled", message: "the writer has not observed this worker's outcome" }
        : record.terminationCause,
      creation_order: record.creationOrder,
      concurrency_group: record.concurrencyGroup,
      schema: record.schema,
      strip: record.strip,
      lean: record.lean,
      ...(record.unhonouredOptions === undefined ? {} : { unhonoured_options: record.unhonouredOptions }),
      session: record.session,
      compaction: record.compaction === null ? null : {
        at_tokens: record.compaction.atTokens ?? null,
        prompt: record.compaction.prompt ?? null
      },
      context: record.context,
      transcript_capture: record.transcriptCapture,
      parse_route: record.parseRoute,
      decode_failure:
        record.decodeFailure === null
          ? null
          : {
              byte_length: record.decodeFailure.byteLength,
              line_prefix: record.decodeFailure.linePrefix
            },
      raw_output: record.rawOutput,
      validated_output: record.validatedOutput,
      // Summary usage in the declared vocabulary, or the reason there is
      // none — an agent with no usage data must be legible as "unknown for
      // this reason", never indistinguishable from zero spend.
      usage: agentUsage(record),
      queued_ms: unsettledTiming && record.queuedMs === 0 ? null : record.queuedMs,
      execution_ms: unsettledTiming && record.executionMs === 0 ? null : record.executionMs,
      attempts: record.attempts.map((attempt) => ({
        attempt: attempt.attempt,
        status: attempt.status,
        target: attempt.target,
        named_target: attempt.namedTarget,
        ...(attempt.remap === undefined ? {} : { remap: attempt.remap }),
        effort_resolution: attempt.effortResolution ?? null,
        failure: attempt.failure,
        classification: attempt.classification,
        chain_decision: attempt.chainDecision,
        observed_failure: attempt.observedFailure,
        ...(wasRefused(attempt) ? { dispatched: false } : {}),
        worker_exit:
          attempt.workerExit === null
            ? null
            : { exit_code: attempt.workerExit.exitCode, signal: attempt.workerExit.signal },
        app_server_diagnostic:
          attempt.appServerDiagnostic === null
            ? null
            : {
                code: attempt.appServerDiagnostic.code,
                http_status_code: attempt.appServerDiagnostic.httpStatusCode,
                message: attempt.appServerDiagnostic.message,
                payload: attempt.appServerDiagnostic.payload
              },
        background_waits: attempt.backgroundWaits.map((wait) => ({
          task_id: wait.taskId,
          description: wait.description,
          observed_at: wait.observedAt,
          ended_at: wait.endedAt
        })),
        raw_output: attempt.rawOutput,
        validated_output: attempt.validatedOutput,
        resolved_model: attempt.resolvedModel,
        resolved_effort: attempt.resolvedEffort,
        started_at: attempt.startedAt,
        ended_at: attempt.endedAt,
        duration_ms: attempt.durationMs,
        first_delta_ms: attempt.firstDeltaMs,
        token_usage_events: attempt.tokenUsageEvents,
        diagnostics: attempt.diagnostics ?? {}
      })),
      // Keep the documented v3 array shape in every outcome. Its sibling
      // preserves why it is empty, so a consumer can distinguish an absent
      // transcript from one lost by the archive.
      transcripts: transcriptRefs,
      transcripts_unavailable: transcriptRefs.length > 0 ? null : lost.length > 0 ? "archive-write-failed" : transcriptAbsenceReason(record)
    });
    if (lost.length > 0) throw lost[0];
  }

  /** Put an attempt's transcripts in the archive, where an earlier write has not, and return what links them. */
  async #archiveTranscripts(id: number, attempt: RuntimeAgentAttemptRecord): Promise<TranscriptReference[]> {
    const key = `${id}:${attempt.attempt}`;
    const archived = this.#transcriptRefs.get(key) ?? [];
    const live = this.#liveTranscripts.get(key);
    const refs: TranscriptReference[] = [];
    let index = 0;
    for (const { content, filename, format, source, partial, threadId, sessionId } of attempt.transcripts) {
      // A reference is an assertion that a transcript exists. Codex held
      // sessions can honestly have no new transcript on a follow-up turn;
      // preserve that absence through transcripts_unavailable instead of
      // emitting a 0-byte artefact for consumers to discover later.
      if (content === "") continue;
      index += 1;
      const relativePath = attemptTranscriptPath(id, attempt.attempt, index, filename, format);
      const earlier = archived.find((ref) => ref.path === relativePath);
      // A retry of the publication can still carry content for a copy already made.
      if (content === null || earlier?.start_byte !== undefined) {
        if (earlier !== undefined) refs.push(earlier);
        continue;
      }
      let start: number | undefined;
      if (typeof content !== "string") {
        start = await this.#copyIn(id, relativePath, content, sessionId ?? null);
      } else if (live?.path === relativePath && await this.#holds(relativePath, content)) {
        await this.#trackFile(relativePath);
      } else {
        await this.#writeText(relativePath, content);
      }
      refs.push({
        attempt: attempt.attempt,
        path: relativePath,
        format,
        source,
        partial: partial === true,
        thread_id: threadId ?? null,
        session_id: sessionId ?? null,
        ...(start === undefined ? {} : { start_byte: start })
      });
    }
    // The attempt ended with no artefact where its live transcript grew:
    // what the file holds is all that was captured, so it is kept and
    // linked as it stands, re-measured because nothing vouches for it.
    if (live !== undefined && !refs.some((ref) => ref.path === live.path) &&
      (await stat(path.join(this.archiveDir, live.path)).catch(() => null)) !== null) {
      await this.#trackFile(live.path);
      refs.push({
        attempt: attempt.attempt,
        path: live.path,
        format: "jsonl",
        source: live.source,
        partial: true,
        thread_id: null,
        session_id: null
      });
    }
    this.#transcriptRefs.set(key, refs);
    return refs;
  }

  /** Whether the file a live transcript grew in already holds exactly this text. */
  async #holds(relativePath: string, content: string): Promise<boolean> {
    const file = this.#files.get(relativePath);
    return file?.sha256 === sha256(content) &&
      (await stat(path.join(this.archiveDir, relativePath)).catch(() => null))?.size === file.size;
  }

  /** Advance only after the copy lands. A rewrite starts another sequence at byte zero. */
  async #copyIn(id: number, relativePath: string, extent: TranscriptExtent, sessionId: string | null): Promise<number> {
    const session = this.#agents.get(id)?.session;
    const prior = session && this.#sessionTranscripts.get(session.id);
    const prefix = prior?.sessionId === sessionId && prior.bytes <= extent.bytes ? prior : undefined;
    const destination = path.join(this.archiveDir, relativePath);
    const { start, hash, file } = await copyTranscript(extent, destination, prefix);
    this.#files.set(relativePath, { path: relativePath, ...file });
    if (session) this.#sessionTranscripts.set(session.id, { path: extent.path, sessionId, bytes: extent.bytes, hash });
    return start;
  }

  async finish(options: RunRecordFinishOptions): Promise<void> {
    await this.#serialise(async () => {
      if (this.#sealed) {
        return;
      }
      this.manifest.status = options.status;
      this.manifest.ended_at = options.endedAt ?? new Date().toISOString();
      this.manifest.git.end = await readGitState(this.#cwd, "git/end.diff", this.archiveDir);
      if (this.manifest.git.end.diffPath !== null) {
        await this.#trackFile(this.manifest.git.end.diffPath);
      }
      this.manifest.result = {
        archive_path: "result.json",
        exit_code: options.exitCode
      };
      // The terminal cause rides both surfaces: a consumer that reads only
      // the manifest and one that reads only the result envelope must each
      // be able to say why the run ended, without the other file.
      this.manifest.error = options.error ?? null;
      this.manifest.single_family = options.singleFamily ?? null;
      if (options.dispatchRemapUnmatched !== undefined) {
        this.manifest.dispatch_remap_unmatched = [...options.dispatchRemapUnmatched];
      }
      await this.#writeJson("result.json", {
        schema_version: SCHEMA_VERSION,
        kind: "run_result",
        // The run's own outcome as the launcher reported it. Where the
        // manifest later degrades to `incomplete`, the two are answering
        // different questions: this envelope says how the run ended, the
        // manifest says whether the archive recording it is whole.
        status: options.status,
        exit_code: options.exitCode,
        error: options.error ?? null,
        value: options.result
      });
      // Reconcile before the manifest is written, so the self-digest attests
      // a file table that has been checked against the directory it
      // describes — and so no manifest ever carries `complete` over files
      // that are not there. Losing files is a recording failure, never a run
      // failure (the exit code and the terminal error stand as the launcher
      // reported them); what changes is what the record claims about itself.
      this.manifest.integrity.files_lost = await this.#reconcileFiles();
      if (this.manifest.integrity.files_lost.length > 0 && this.manifest.status === "complete") {
        this.manifest.status = "incomplete";
      }
      await this.#writeManifest();
      // Calls queued after finish belong to workers that outlived the workflow.
      // The archive is now a coherent final snapshot; reopening it would race
      // cleanup and could silently change the published result after return.
      this.#sealed = true;
    });
  }

  async #writeJson(relativePath: string, value: unknown): Promise<void> {
    await this.#writeText(relativePath, `${canonicalJson(value)}\n`);
  }

  async #writeText(relativePath: string, content: string): Promise<void> {
    const destination = path.join(this.archiveDir, relativePath);
    await mkdir(path.dirname(destination), { recursive: true });
    const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}${this.#tmpSuffix()}`);
    await writeAndRename(temporary, destination, content);
    await this.#trackFile(relativePath);
  }

  async #writeManifest(): Promise<void> {
    // Code-unit order: the table's order feeds the digested bytes, so it
    // must be locale-independent like the canonical form's key order.
    this.manifest.files = [...this.#files.values()].sort((a, b) => compareCodeUnits(a.path, b.path));
    // Self-attestation last, over everything above it: null the field, hash
    // the canonical form, then write. Computed on every manifest write, not
    // only at seal, so a manifest read mid-run is verifiable too.
    this.manifest.integrity.manifest_sha256 = null;
    this.manifest.integrity.manifest_sha256 = sha256(canonicalJson(this.manifest));
    const destination = path.join(this.archiveDir, MANIFEST_PATH);
    const temporary = path.join(this.archiveDir, `.manifest${this.#tmpSuffix()}`);
    await writeAndRename(temporary, destination, `${canonicalJson(this.manifest)}\n`);
  }

  // pid + sequence keeps names unique within the process; Date.now() alone
  // collided when two agents settled in the same millisecond.
  #tmpSuffix(): string {
    this.#tmpSeq += 1;
    return `.${process.pid}.${this.#tmpSeq}.tmp`;
  }

  /**
   * Checks every file the manifest declares against the archive directory,
   * returning what is no longer accountable. Presence and size only: the
   * recorded digest is what a consumer walks, and re-hashing the whole
   * archive at seal would repeat that walk for no extra evidence.
   */
  async #reconcileFiles(): Promise<FileLossRecord[]> {
    const lost: FileLossRecord[] = [];
    for (const entry of [...this.#files.values()].sort((a, b) => compareCodeUnits(a.path, b.path))) {
      const metadata = await stat(path.join(this.archiveDir, entry.path)).catch(() => null);
      if (metadata === null) {
        lost.push({ path: entry.path, reason: "missing" });
      } else if (metadata.size !== entry.size) {
        lost.push({ path: entry.path, reason: "size-mismatch" });
      }
    }
    return lost;
  }

  /**
   * The sealed manifest's self-digest, for a consumer of this writer that
   * publishes an attestation elsewhere (the completion sentinel). Null
   * until the archive seals: a mid-run digest is real but perishable —
   * `finish()` rewrites the manifest — so publishing it outside the file
   * it covers would attest bytes the seal then replaces.
   */
  sealedManifestDigest(): string | null {
    return this.#sealed ? this.manifest.integrity.manifest_sha256 : null;
  }

  async #trackFile(relativePath: string): Promise<void> {
    const absolute = path.join(this.archiveDir, relativePath);
    const [metadata, contentHash] = await Promise.all([stat(absolute), hashFile(absolute)]);
    this.#files.set(relativePath, {
      path: relativePath,
      size: metadata.size,
      sha256: contentHash
    });
  }
}

/**
 * Why an agent record carries no transcript, in the same vocabulary shape as
 * `usage.unavailable`: the record is not yet settled, no attempt ran, every
 * substrate refused before a worker existed, the runtime ended the turn
 * before a transcript existed, the Codex session client lost capture, or an
 * engine produced no transcript.
 */
function transcriptAbsenceReason(
  record: RuntimeAgentRecord
):
  | "record-unsettled"
  | "no-attempt-ran"
  | "worker-interrupted"
  | "worker-timed-out"
  | "session-client-capture-gap"
  | "engine-produced-no-transcript"
  | "substrate-never-started" {
  if (record.status === "in-progress") {
    return "record-unsettled";
  }
  if (record.attempts.length === 0) {
    return "no-attempt-ran";
  }
  if (substratesNeverStarted(record)) {
    return "substrate-never-started";
  }
  if (record.status === "interrupted") {
    return "worker-interrupted";
  }
  if (record.status === "timed-out") {
    return "worker-timed-out";
  }
  if (record.transcriptCapture === "lost") {
    return "session-client-capture-gap";
  }
  return "engine-produced-no-transcript";
}

/**
 * The record's usage in the declared vocabulary, or the reason there is
 * none. Absence is derived from what the record can say at the moment it
 * is written: the dispatch-time write (`in-progress`) has not settled an
 * attempt, so it says `record-unsettled` — the attempt in flight and its
 * spend are unobserved, not absent. That wording survives an unclean death
 * unchanged: the reaper resolves the status to `abandoned` and leaves
 * `usage` as written, so a killed run's record never denies the attempt its live
 * status snapshot showed running. Only a settled record with no attempts
 * says `no-attempt-ran`.
 */
function agentUsage(
  record: RuntimeAgentRecord
): { summary: UsageSummary } | {
  unavailable: UnobservedSpendReason | "no-attempt-ran" | "substrate-never-started";
} {
  // Summed attempt by attempt under each attempt's own engine: a fallback
  // chain can put one agent's attempts on two engines, and each engine's
  // native usage is read by its own inclusion rule before the summaries
  // fold together in the declared vocabulary.
  let summary: UsageSummary | null = null;
  for (const attempt of record.attempts) {
    const attemptSummary = summariseUsage(attempt.target.engine, attempt.tokenUsageEvents);
    if (attemptSummary !== null) {
      summary = summary === null ? attemptSummary : addUsageSummary(summary, attemptSummary);
    }
  }
  if (summary !== null) {
    return { summary };
  }
  if (record.status === "in-progress") {
    return { unavailable: "record-unsettled" };
  }
  if (record.attempts.length === 0) {
    return { unavailable: "no-attempt-ran" };
  }
  if (substratesNeverStarted(record)) {
    return { unavailable: "substrate-never-started" };
  }
  if (record.status === "interrupted") {
    return { unavailable: "worker-interrupted" };
  }
  if (record.status === "timed-out") {
    return { unavailable: "worker-timed-out" };
  }
  if (record.attempts.some((attempt) => isWorkerLossFailureKind(attempt.failure?.kind))) {
    return { unavailable: "worker-lost" };
  }
  if (record.attempts.some((attempt) => isWhitespaceStreamFailureKind(attempt.failure?.kind))) {
    return { unavailable: "whitespace-stream-stopped" };
  }
  return { unavailable: "engine-reported-no-usage" };
}

/** Every recorded attempt was refused before a worker existed. */
function substratesNeverStarted(record: RuntimeAgentRecord): boolean {
  return record.attempts.length > 0 && record.attempts.every((attempt) =>
    wasRefused(attempt)
  );
}

function wasRefused({ failure, dispatched }: RuntimeAgentAttemptRecord): boolean {
  return isRefusedBeforeDispatch(failure?.kind, dispatched !== false);
}

/**
 * The run's directory in the durable-record store. Exported for the
 * completion sentinel, which lands under the same derivable path whether or
 * not the archive itself is being written — one derivation, two consumers,
 * so a supervisor's watch path and the writer's archive path cannot drift.
 */
export async function resolveRunDirectory(storeDir: string, cwd: string, runUuid: string): Promise<string> {
  return runDirectoryFor(storeDir, await deriveNamespace(cwd), runUuid);
}

/** The public run identity, including when archive recording is disabled. */
export async function resolveRunId(cwd: string, runUuid: string): Promise<string> {
  return `${(await deriveNamespace(cwd)).id}:${runUuid}`;
}

export interface ReapAbandonedRunsOptions {
  /** The namespace directory whose run directories are swept. */
  namespaceDir: string;
  /** The sweeping run's own directory name, never judged. */
  skipRunUuid?: string;
  procDir?: string;
  /** Judged-same-host boundary; defaults to this machine's hostname. */
  host?: string;
  /** Recorded in each flipped manifest as the observation's provenance. */
  observer: { pid: number; runUuid: string };
}

/**
 * Rewrites every `in-progress` sibling manifest whose owning process is
 * provably gone to the terminal `abandoned` status, recording what was
 * observed. Judgement is evidence, never age: a recorded owner is dead when
 * its pid has left the process table or the pid's start ticks no longer
 * match (pid reuse); an owner on another host, or one recorded without
 * proc evidence, is never judged. The rewrite is made against a fresh
 * re-read taken after the judgement (see the loop): for an owner-bearing
 * manifest the owner's death precedes the judgement, so the fresh read
 * observes every write the dead process made — a landed finish() shows
 * terminal and is skipped — which closes the read-judge-write race for
 * every evidence-bearing manifest. A manifest with no owner block at all
 * predates owner recording and is reaped under its own recorded reason;
 * there no ordering argument exists, so a residual fresh-read-to-rename
 * window remains — confined to a pre-owner writer still running
 * mid-upgrade, and accepted as transition-era cost rather than claimed
 * away. Beside the manifest flip the reaper rewrites the run's own
 * still-`in-progress` agent records to `abandoned` with the same
 * abandonment provenance, because a dispatch-time agent record frozen at
 * `in-progress` would otherwise read to a consumer as a run still going.
 * For records since version 7 it also reconciles each one
 * from the evidence its writer persisted (`reconcileAbandonedAgentRecord`)
 * and recomputes the manifest's `cost_rollup` from the reconciled records
 * (`rollupViewOfArchivedRecord`), so the attempt that demonstrably ran is
 * listed and booked. Older records keep the status flip alone.
 * `abandoned` marks the recording as truncated: the record carries what was
 * recorded before the death, and the writer-side `record-unsettled`
 * absence reason survives the flip, so missing usage reads as unobserved,
 * never zero and never "no attempt ran". Every file the sweep rewrites,
 * re-measures or adds has its files-table entry refreshed in the same
 * manifest write as the status flip, so a reaped archive still verifies. The
 * reaper never deletes, never invents an outcome, usage or timing, and never
 * touches a record whose own terminal status landed.
 * Never-fail throughout — a sweep failure must never fail the run that
 * triggered it (it is awaited, so its cost is bounded by the namespace's
 * own run and agent counts). Returns the run uuids it flipped.
 */
export async function reapAbandonedRuns(options: ReapAbandonedRunsOptions): Promise<string[]> {
  const procDir = options.procDir ?? "/proc";
  const host = options.host ?? os.hostname();
  const reaped: string[] = [];
  const entries = await readdir(options.namespaceDir, { withFileTypes: true }).catch(() => null);
  if (entries === null) {
    return reaped;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === options.skipRunUuid) {
      continue;
    }
    try {
      const runDir = path.join(options.namespaceDir, entry.name);
      if (await abandonDeadRun(runDir, { procDir, host, observer: options.observer })) {
        reaped.push(entry.name);
      }
    } catch {
      // One unreadable or unwritable sibling must not end the sweep.
    }
  }
  return reaped;
}

/**
 * Rewrites one run's `in-progress` manifest, and the agent records it left
 * unsettled, to `abandoned` where its owner is provably gone, by the rules
 * `reapAbandonedRuns` states. False, with nothing written, for a run already
 * settled or possibly live. Rejects where the run's files cannot be read or
 * written.
 */
export async function abandonDeadRun(
  runDir: string,
  options: { procDir: string; host: string; observer: ReapAbandonedRunsOptions["observer"] }
): Promise<boolean> {
  const manifestPath = path.join(runDir, MANIFEST_PATH);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    status?: unknown;
    owner?: unknown;
  };
  if (manifest.status !== "in-progress") {
    return false;
  }
  const reason = await judgeOwnerGone(manifest.owner, options.procDir, options.host);
  if (reason === null) {
    return false;
  }
  // Judge first, then rewrite a FRESH read — never the snapshot the
  // judgement was made from, which may predate the owner's own final
  // flush. For an owner-bearing manifest this ordering closes the race
  // outright: the owner was observed dead before this read, so every
  // write that process ever made is visible here, and a finish() that
  // landed shows terminal below and is skipped. For a no-owner
  // manifest no such ordering exists — a residual window between this
  // read and the rename remains, confined to a pre-owner-recording
  // writer still running mid-upgrade, accepted as transition-era cost.
  const fresh = JSON.parse(await readFile(manifestPath, "utf8")) as {
    schema_version?: unknown;
    status?: unknown;
    abandonment?: AbandonmentRecord;
    cost_rollup?: CostRollup;
    files?: FileEntry[];
    integrity?: { manifest_sha256?: string | null } | null;
  };
  if (fresh.status !== "in-progress") {
    return false;
  }
  const abandonment: AbandonmentRecord = {
    observed_at: new Date().toISOString(),
    reason,
    observed_by: { pid: options.observer.pid, run_uuid: options.observer.runUuid }
  };
  // Agent records first, manifest last: the manifest's files table
  // carries each agent.json's size and digest from the dead writer's
  // own tracking, so the one manifest write below must also carry the
  // rewritten records' refreshed entries or a reaped archive stops
  // verifying. A reaper dying between the two writes leaves the
  // manifest `in-progress` and the next sweep re-runs both —
  // resolution is idempotent (already-abandoned attempts are not added twice).
  const rewritten = await resolveAbandonedAgentRecords(runDir, abandonment);
  if (Array.isArray(fresh.files)) {
    const files = new Map(fresh.files.map((file) => [file.path, file]));
    for (const [relativePath, update] of rewritten) {
      files.set(relativePath, { path: relativePath, ...update });
    }
    fresh.files = [...files.values()].sort((a, b) => compareCodeUnits(a.path, b.path));
  }
  if (canReconcile(fresh.schema_version)) {
    const rollup = await abandonedCostRollup(runDir);
    if (rollup !== null) fresh.cost_rollup = rollup;
  }
  fresh.status = "abandoned";
  fresh.abandonment = abandonment;
  // The reaper changes an attested manifest itself, so renew its
  // self-attestation just as the writer does: null its field, hash the
  // canonical form, then let the standalone helper atomically replace it.
  // Pre-attestation manifests have no self-digest to renew, but remain
  // eligible for the established reap route.
  if (fresh.integrity !== undefined && fresh.integrity !== null && typeof fresh.integrity.manifest_sha256 === "string") {
    fresh.integrity.manifest_sha256 = null;
    fresh.integrity.manifest_sha256 = sha256(canonicalJson(fresh));
  }
  await writeStandaloneText(manifestPath, `${canonicalJson(fresh)}\n`);
  return true;
}

/**
 * Resolve an abandoned run's own unsettled agent records: every
 * `in-progress` agent.json flips to `abandoned`, carrying the manifest's
 * abandonment provenance, so no record keeps asserting a dispatch-time
 * snapshot as an outcome. The same ordering argument as the manifest's
 * applies — the owner was observed dead before these reads, so every write
 * the dead process made is visible, and a settled record shows its
 * terminal status and is skipped. Live execution evidence is promoted into
 * abandoned attempts; captured content stays intact. An unreadable record is left
 * as it stands rather than ending the sweep. Returns the rewritten files'
 * refreshed table entries, keyed by archive-relative path, for the
 * caller's single manifest write.
 */
async function resolveAbandonedAgentRecords(
  runDir: string,
  abandonment: AbandonmentRecord
): Promise<Map<string, { size: number; sha256: string }>> {
  const rewritten = new Map<string, { size: number; sha256: string }>();
  const agentsDir = path.join(runDir, "agents");
  const agentEntries = await readdir(agentsDir, { withFileTypes: true }).catch(() => null);
  if (agentEntries === null) {
    return rewritten;
  }
  for (const agentEntry of agentEntries) {
    if (!agentEntry.isDirectory()) {
      continue;
    }
    try {
      const agentJsonPath = path.join(agentsDir, agentEntry.name, "agent.json");
      let agentRecord = JSON.parse(await readFile(agentJsonPath, "utf8")) as Record<string, unknown>;
      if (agentRecord.status !== "in-progress" &&
        !(agentRecord.status === "abandoned" && canReconcile(agentRecord.schema_version) && isObject(agentRecord.abandonment))) {
        continue;
      }
      if (canReconcile(agentRecord.schema_version)) {
        const reconciled = await reconcileAbandonedAgentRecord(runDir, agentRecord, abandonment);
        agentRecord = reconciled.record;
        for (const file of reconciled.files) rewritten.set(file.path, file);
      } else {
        agentRecord.status = "abandoned";
        agentRecord.abandonment = abandonment;
        delete agentRecord.current_attempt;
      }
      const content = `${canonicalJson(agentRecord)}\n`;
      await writeStandaloneText(agentJsonPath, content);
      rewritten.set(`agents/${agentEntry.name}/agent.json`, {
        size: Buffer.byteLength(content),
        sha256: sha256(content)
      });
    } catch {
      // One unresolvable agent record must not end the sweep.
    }
  }
  return rewritten;
}

/**
 * Reconcile one abandoned agent record from the evidence its writer
 * persisted. The sweep keeps the bare status flip for versions before 7.
 * Returns the reconciled record and the files-table entries to publish for
 * every file it rewrote, re-measured or added.
 *
 * Must hold of the returned record:
 * - `status` is `abandoned`, `abandonment` is the sweep's block, and
 *   `current_attempt` is gone.
 * - A `current_attempt` whose number no settled entry carries is appended
 *   to `attempts` as `abandonedAttemptEntry(current_attempt)`. A live entry
 *   already settled under its number adds nothing.
 * - The agent-level `resolved_model` and `resolved_effort` take the
 *   appended entry's values where they are non-null: last write wins, as
 *   across settled attempts.
 * - The entry's live transcript, where one exists, is linked in
 *   `transcripts` as `{ attempt, path, format: "jsonl", source, partial:
 *   true, thread_id: null }`, with `source` as the
 *   engine's settled capture names it (`LIVE_TRANSCRIPTS`), and
 *   `transcripts_unavailable` then reads null. An archive-held path is
 *   already in the archive: its size and digest are measured from disk,
 *   because a writer killed between an append and its manifest rewrite
 *   leaves the table's entry stale. An engine-held path lies outside the
 *   archive: its file is copied in under the name the settled writer uses
 *   (`attemptTranscriptPath`) and the copy is linked; an unreadable one is
 *   not linked, and nothing claims a transcript the archive does not hold.
 * - `usage`, `termination_cause`, `queued_ms` and `execution_ms` stand as
 *   the dead writer left them; nothing is inferred for them.
 */
export async function reconcileAbandonedAgentRecord(
  runDir: string,
  record: Record<string, unknown>,
  abandonment: AbandonmentRecord
): Promise<{ record: Record<string, unknown>; files: FileEntry[] }> {
  const reconciled = structuredClone(record);
  const files: FileEntry[] = [];
  const live = reconciled.current_attempt as LiveAttemptRecord | undefined;
  const attempts = reconciled.attempts as Array<Record<string, unknown>>;
  if (live !== undefined && !attempts.some((entry) => entry.attempt === live.attempt)) {
    const abandoned = abandonedAttemptEntry(live);
    attempts.push({ ...abandoned });
    if (abandoned.resolved_model !== null) reconciled.resolved_model = abandoned.resolved_model;
    if (abandoned.resolved_effort !== null) reconciled.resolved_effort = abandoned.resolved_effort;
    const transcript = LIVE_TRANSCRIPTS[live.target.engine];
    if (live.transcript !== null && transcript !== undefined) {
      const engineHeld = transcript.held === "engine";
      // Read before linking: absence must never assert a file exists. An
      // engine's own file may have been removed; an archive-held file's last
      // append may outdate its digest.
      const source = engineHeld ? live.transcript : path.join(runDir, live.transcript);
      const relativePath = engineHeld
        ? attemptTranscriptPath(reconciled.id as number, live.attempt, 1, transcript.filename, "jsonl")
        : live.transcript;
      const prefix = reconciled.schema_version === SCHEMA_VERSION ? live.transcript_prefix : undefined;
      const measured = await stat(source).then(async ({ size }) => {
        if (!engineHeld) return { file: { size, sha256: await hashFile(source) }, start: undefined };
        return copyTranscript({ path: source, bytes: size }, path.join(runDir, relativePath), prefix);
      }).catch(() => null);
      if (measured !== null) {
        files.push({ path: relativePath, ...measured.file });
        const transcripts = reconciled.transcripts as Array<Record<string, unknown>>;
        if (!transcripts.some((entry) => entry.attempt === live.attempt && entry.path === relativePath)) {
          transcripts.push({
            attempt: live.attempt, path: relativePath, format: "jsonl",
            source: transcript.source,
            partial: true, thread_id: null, session_id: prefix?.session_id ?? null,
            ...(measured.start === undefined || reconciled.schema_version !== SCHEMA_VERSION ? {} : { start_byte: measured.start })
          });
        }
        reconciled.transcripts_unavailable = null;
      }
    }
  }
  // A prior sweep can die after rewriting agent.json but before publishing
  // its manifest. Refresh references again without adding a second attempt.
  for (const transcript of reconciled.transcripts as Array<Record<string, unknown>>) {
    if (typeof transcript.path !== "string" || files.some((file) => file.path === transcript.path)) continue;
    const absolute = path.join(runDir, transcript.path);
    const metadata = await stat(absolute).catch(() => null);
    if (metadata !== null) files.push({ path: transcript.path, size: metadata.size, sha256: await hashFile(absolute) });
  }
  reconciled.status = "abandoned";
  reconciled.abandonment = abandonment;
  delete reconciled.current_attempt;
  return { record: reconciled, files };
}

/** Re-read every record, including records a previous sweep already repaired. */
async function abandonedCostRollup(runDir: string): Promise<CostRollup | null> {
  try {
    const entries = await readdir(path.join(runDir, "agents"), { withFileTypes: true });
    const views: RollupAgentView[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const record: unknown = JSON.parse(await readFile(path.join(runDir, "agents", entry.name, "agent.json"), "utf8"));
      const view = rollupViewOfArchivedRecord(record);
      if (view === null || !isObject(record) || record.status === "in-progress") return null;
      views.push(view);
    }
    return buildCostRollup(views);
  } catch {
    return null;
  }
}

/**
 * A persisted agent record as the roll-up reads it — the archive-side
 * twin of the writer's own projection, so the sweep recomputes a dead
 * run's `cost_rollup` from the same judgements its writer would have
 * made. The sweep recomputes the roll-up only for a run whose records are
 * all of a supported schema version, after reconciling them; null for
 * anything else, and the sweep then leaves the roll-up as written.
 *
 * An archived record's attempt starts are best-effort writes, so a record
 * its writer never settled — still `in-progress`, or `abandoned` by the
 * sweep and so carrying its `abandonment` block — that lists no unsettled
 * attempt may have had one running: `mayHaveUnlistedAttempt`. A record the
 * run's own close abandoned carries no such block; its writer knew no
 * attempt had begun.
 */
export function rollupViewOfArchivedRecord(value: unknown): RollupAgentView | null {
  if (!isObject(value) || !canReconcile(value.schema_version) || value.kind !== "agent_record") {
    return null;
  }
  const { id, engine, status, resolved_model: resolvedModel, attempts } = value;
  if (typeof id !== "number" || !isEngineName(engine) || !isAgentStatus(status) ||
    !(typeof resolvedModel === "string" || resolvedModel === null) || !Array.isArray(attempts)) {
    return null;
  }
  const views: RollupAttemptView[] = [];
  for (const attempt of attempts) {
    if (!isObject(attempt) || typeof attempt.attempt !== "number" || !isObject(attempt.target) ||
      !isEngineName(attempt.target.engine) || !Array.isArray(attempt.token_usage_events)) {
      return null;
    }
    const failure = attempt.failure;
    views.push({
      attempt: attempt.attempt,
      engine: attempt.target.engine,
      resolvedModel: typeof attempt.resolved_model === "string" ? attempt.resolved_model : null,
      settled: attempt.status !== "abandoned",
      failureKind: isObject(failure) && typeof failure.kind === "string" ? failure.kind : null,
      dispatched: attempt.dispatched !== false,
      tokenUsageEvents: attempt.token_usage_events as TokenUsageEvent[],
      unreadSubagents: unreadSubagentModels(attempt.diagnostics)
    });
  }
  const writerSettled = status !== "in-progress" && !(status === "abandoned" && isObject(value.abandonment));
  return {
    id,
    engine,
    resolvedModel,
    attempts: views,
    mayHaveUnlistedAttempt: !writerSettled && views.every((attempt) => attempt.settled)
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEngineName(value: unknown): value is EngineName {
  return value === "codex" || value === "claude" || value === "opencode" || value === "agy" || value === "zcode";
}

function isAgentStatus(value: unknown): value is AgentStatus {
  return value === "in-progress" || value === "complete" || value === "failed" ||
    value === "timed-out" || value === "interrupted" || value === "abandoned";
}

function runDirectoryFor(storeDir: string, namespace: NamespaceRecord, runUuid: string): string {
  // The path component is the same truncated hash the run id carries
  // (`namespace.id` is `cwd:<hash24>`), so the startup line's identifiers
  // carry to the filesystem without transformation: run id
  // `cwd:<hash24>:<uuid>` names `runs/cwd/<hash24>/<uuid>` verbatim. The
  // manifest's namespace block still records the full hash.
  return path.join(storeDir, "runs", "cwd", namespace.hash.slice(0, 24), runUuid);
}

async function deriveNamespace(cwd: string): Promise<NamespaceRecord> {
  const gitRoot = await git(["rev-parse", "--show-toplevel"], cwd);
  const material = await realpath(gitRoot ?? cwd);
  const hash = sha256(material);
  return {
    strategy: "git-root-realpath-sha256",
    id: `cwd:${hash.slice(0, 24)}`,
    material,
    hash
  };
}

async function readGitState(cwd: string, diffPath: string, archiveDir: string): Promise<GitState> {
  const root = await git(["rev-parse", "--show-toplevel"], cwd);
  const head = await git(["rev-parse", "HEAD"], cwd);
  const porcelain = await git(["status", "--porcelain"], cwd);
  const dirty = porcelain === null ? null : porcelain.length > 0;
  let archivedDiffPath: string | null = null;
  if (dirty === true) {
    // `diff HEAD` captures staged and unstaged changes — `status` counts both as
    // dirty, so the archived diff must too. Plain `diff` covers an unborn HEAD.
    const diff = (await git(["diff", "HEAD", "--binary"], cwd)) ?? (await git(["diff", "--binary"], cwd));
    if (diff !== null && diff.length > 0) {
      await writeStandaloneText(path.join(archiveDir, diffPath), diff);
      archivedDiffPath = diffPath;
    }
  }
  return { root, head, dirty, diffPath: archivedDiffPath };
}

async function readPackageInfo(cwd: string): Promise<{ name: string; version: string }> {
  try {
    const text = await readFile(path.join(cwd, "package.json"), "utf8");
    const parsed = JSON.parse(text) as { name?: unknown; version?: unknown };
    return {
      name: typeof parsed.name === "string" ? parsed.name : "ensemble-workflows",
      version: typeof parsed.version === "string" ? parsed.version : harnessVersion()
    };
  } catch {
    // The bundle ships with no package.json to find; its version is the
    // build-time-inlined constant rather than an off-disk read.
    return { name: "ensemble-workflows", version: harnessVersion() };
  }
}

async function findHarnessRoot(): Promise<string | null> {
  let current = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    try {
      const text = await readFile(path.join(current, "package.json"), "utf8");
      const parsed = JSON.parse(text) as { name?: unknown };
      if (parsed.name === "ensemble-workflows") {
        return current;
      }
    } catch {
      // Keep walking; bundled skill installs may not carry package metadata.
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

async function toolVersions(archiveDir: string): Promise<Record<string, string | null>> {
  const [gitVersion, codexVersion, claudeVersion, openCodeVersion, agyVersion, zcodeVersion] = await Promise.all([
    commandVersion("git", ["--version"]),
    commandVersion("codex", ["--version"]),
    commandVersion("claude", ["--version"], withoutRunScopedVariables(process.env)),
    queryOpenCodeVersion(archiveDir),
    commandVersion("agy", ["--version"]),
    commandVersion("zcode", ["--version"])
  ]);
  return { git: gitVersion, codex: codexVersion, claude: claudeVersion, opencode: openCodeVersion, agy: agyVersion, zcode: zcodeVersion };
}

/**
 * opencode initialises its XDG directories even for --version. Metadata
 * collection owns these writes: it must not touch the launcher's homes
 * before the worker's resource preflight has judged its own placement.
 */
async function queryOpenCodeVersion(archiveDir: string): Promise<string | null> {
  const scratch = await mkdtemp(path.join(archiveDir, ".opencode-version-"));
  try {
    const env = { ...process.env };
    for (const key of ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "TMPDIR", "TMP", "TEMP"]) {
      env[key] = path.join(scratch, key);
      await mkdir(env[key]);
    }
    return await commandVersion("opencode", ["--version"], env);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function commandVersion(command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    const { stdout, stderr } = await runLauncherCommand(command, args, { timeoutMs: 5_000, ...(env !== undefined ? { env } : {}) });
    return (stdout || stderr).trim() || null;
  } catch {
    return null;
  }
}

async function git(args: string[], cwd: string): Promise<string | null> {
  try {
    const { stdout } = await runLauncherCommand("git", ["--no-optional-locks", ...args], { cwd, timeoutMs: 10_000, maxOutputBytes: 20 * 1024 * 1024 });
    return stdout.trim();
  } catch {
    return null;
  }
}

function holdEventKind(method: string): HoldEventEntry["event"] | null {
  switch (method) {
    case "hold/raised":
      return "raised";
    case "hold/answered":
      return "answered";
    case "hold/answerRejected":
      return "answer-rejected";
    case "hold/timedOut":
      return "timed-out";
    case "hold/retired":
      // A dead-raiser hold this run's own sweep retired: the observation is
      // this run's, even though the hold was another (dead) run's.
      return "retired";
    default:
      return null;
  }
}

function isAttemptedVerdictState(value: unknown): value is NonNullable<HoldEventEntry["attempted_verdict_state"]> {
  return value === "submitted" || value === "missing-or-non-string" || value === "unparseable";
}

function extractTask(meta: unknown): unknown {
  if (typeof meta !== "object" || meta === null || !("task" in meta)) {
    return null;
  }
  return (meta as { task?: unknown }).task ?? null;
}

async function hashFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

const COPY_PIECE_BYTES = 1024 * 1024;

/**
 * A follower supplies the digest of the whole extent. Continuing the archived
 * prefix's hash over just the new bytes checks the join without reading the
 * history again. A sweep has neither a follower nor a running hash, so it
 * checks the prefix once against what the writer published.
 */
async function copyTranscript(
  extent: TranscriptExtent,
  destination: string,
  prefix?: { bytes: number; hash: Hash } | { bytes: number; sha256: string }
): Promise<{ start: number; hash: Hash; file: { size: number; sha256: string } }> {
  const { path: source, bytes } = extent;
  let start = 0;
  let hash = createHash("sha256");
  if (prefix && Number.isSafeInteger(prefix.bytes) && prefix.bytes > 0 && prefix.bytes <= bytes) {
    if ("hash" in prefix && extent.sha256 !== undefined) {
      hash = prefix.hash.copy();
      start = prefix.bytes;
    } else {
      const expected = "hash" in prefix ? prefix.hash.copy().digest("hex") : prefix.sha256;
      for await (const piece of createReadStream(source, { end: prefix.bytes - 1 })) hash.update(piece as Buffer);
      if (hash.copy().digest("hex") === expected) start = prefix.bytes;
      else hash = createHash("sha256");
    }
  }
  await mkdir(path.dirname(destination), { recursive: true });
  const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}.${process.pid}.${randomUUID()}.tmp`);
  const fileHash = createHash("sha256");
  let size = 0;
  try {
    await pipeline(
      async function* () {
        const range = { start, end: bytes - 1, highWaterMark: COPY_PIECE_BYTES };
        for await (const piece of start === bytes ? [] : createReadStream(source, range)) {
          hash.update(piece as Buffer);
          fileHash.update(piece as Buffer);
          size += (piece as Buffer).length;
          yield piece as Buffer;
        }
        if (start + size < bytes) throw new Error(`${source} holds ${start + size} bytes of the ${bytes} read from it earlier`);
      },
      createWriteStream(temporary)
    );
    if (extent.sha256 !== undefined && hash.copy().digest("hex") !== extent.sha256) {
      // The file may have been replaced between turns. Accept a fresh
      // start only if it reproduces exactly what the follower saw.
      if (start === 0) throw new Error(`${source} changed after it was read`);
      await rm(temporary);
      return copyTranscript(extent, destination);
    }
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return { start, hash, file: { size, sha256: fileHash.digest("hex") } };
}

/**
 * A copy of a record that later changes to it do not reach. Transcript text is
 * shared, not copied: it can be very long, and a string never changes.
 */
function snapshotOf(record: RuntimeAgentRecord): RuntimeAgentRecord {
  const snapshot = structuredClone({ ...record, attempts: record.attempts.map((attempt) => ({ ...attempt, transcripts: [] })) }) as RuntimeAgentRecord;
  for (const [index, attempt] of snapshot.attempts.entries()) {
    attempt.transcripts = record.attempts[index]!.transcripts.map((transcript) => ({ ...transcript }));
  }
  return snapshot;
}

/** An attempt as a run keeps it once its transcripts are archived. An empty one stays empty, since it was never archived. */
export function withoutTranscriptContent(attempt: RuntimeAgentAttemptRecord): RuntimeAgentAttemptRecord {
  return {
    ...attempt,
    transcripts: attempt.transcripts.map((transcript) => ({ ...transcript, content: transcript.content === "" ? "" : null }))
  };
}

async function writeStandaloneText(destination: string, content: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true });
  const temporary = path.join(path.dirname(destination), `.standalone.${process.pid}.${Date.now()}.tmp`);
  await writeAndRename(temporary, destination, content);
}

/** Atomic temp-then-rename write; a failed write never leaves its temp file behind. */
async function writeAndRename(temporary: string, destination: string, content: string | Uint8Array): Promise<void> {
  try {
    await writeFile(temporary, content, "utf8");
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function padId(id: number): string {
  return String(id).padStart(6, "0");
}

function padAttempt(attempt: number): string {
  return String(attempt).padStart(3, "0");
}

/**
 * Where an attempt's transcript sits in the archive: `index` counts the
 * attempt's transcripts from 1. A live transcript is written at index 1
 * under its settled filename, which is how settlement finds it.
 */
function attemptTranscriptPath(id: number, attempt: number, index: number, filename: string, format: "jsonl" | "text"): string {
  return `agents/${padId(id)}/attempt-${padAttempt(attempt)}-${index}-${safeName(filename, format === "jsonl" ? "jsonl" : "txt")}`;
}

function safeName(filename: string, suffix: string): string {
  const cleaned = filename.replace(/[^a-zA-Z0-9._-]/g, "-");
  return cleaned.endsWith(`.${suffix}`) ? cleaned : `${cleaned}.${suffix}`;
}
