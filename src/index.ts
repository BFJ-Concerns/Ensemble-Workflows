import { createRuntime as createRuntimeInstance } from "./runtime.js";

import type { AgentOptions, AgentRequest, IdentifiedAgentResult as IdentifiedAgentResultType, JsonSchema, RuntimeOptions } from "./types.js";
export type { AgentCallSignature, DispatchLookup, DispatchTarget, IdentifiedAgentResult } from "./types.js";
import type { EnsembleRuntime } from "./runtime.js";

let defaultRuntime: Promise<EnsembleRuntime> | null = null;

// The canonical AgentCallSignature (src/types.ts), restated as function
// overloads because an arrow cannot implement a multi-signature interface;
// conformance is compile-checked where the hooks typing tests assign this
// wrapper to the interface.
export async function agent(prompt: string, options: AgentRequest & { identity: true }): Promise<IdentifiedAgentResultType>;
export async function agent(prompt: string, options: AgentRequest & { schema: JsonSchema }): Promise<unknown | null>;
export async function agent(prompt: string, options: AgentRequest & { schema?: undefined }): Promise<string | null>;
export async function agent(prompt: string, options: Partial<AgentOptions>): Promise<string | unknown | null>;
export async function agent(prompt: string, options: Partial<AgentOptions> = {}): Promise<string | unknown | null> {
  const runtime = await getDefaultRuntime();
  return runtime.agent(prompt, options);
}

export async function createRuntime(options: RuntimeOptions = {}): Promise<EnsembleRuntime> {
  return createRuntimeInstance(options);
}

export async function closeDefaultRuntime(): Promise<void> {
  if (defaultRuntime === null) {
    return;
  }
  const runtime = await defaultRuntime;
  defaultRuntime = null;
  await runtime.close();
}

export { EnsembleRuntime, defaultConcurrency } from "./runtime.js";
export { DispatchRemap } from "./dispatch-remap.js";
export { TokenBudget, tokenUsageEventFromParams } from "./budget.js";
export { EngineRegistry, CodexEngineAdapter, ClaudeEngineAdapter, OpenCodeEngineAdapter } from "./engines.js";
export { createOpenCodeModelRegistry, defaultOpenCodeModelRegistry } from "./opencode-model-registry.js";
export type { OpenCodeModelRegistry, OpenCodeModelRegistryEntry } from "./opencode-model-registry.js";
export type { NamedTargetBinding, NamedTargetResolution, NamedTargets } from "./named-targets.js";
export type { FamilyJudgedTarget, ModelFamilyAssignments, SingleFamilyJudgement } from "./model-family.js";
export { createWorkflowHooks, parallel, pipeline } from "./hooks.js";
export {
  runWorkflowScript,
  extractWorkflowSource,
  readWorkflowScript,
  WorkflowScriptError,
  WorkflowTimeoutError
} from "./script-runner.js";
export { parseJsonFromText, validateJsonSchema } from "./schema.js";
export { RunProgress, workerDisposition } from "./progress.js";
export { RunRecordWriter, resolveRunDirectory } from "./run-record.js";
export type { WorkflowInvocationRecord } from "./run-record.js";
export {
  CompletionSentinel,
  SENTINEL_FILENAME,
  SENTINEL_SCHEMA_VERSION
} from "./completion-sentinel.js";
export type {
  CompletionSentinelOptions,
  SentinelManifestAttestation,
  SentinelOutcome
} from "./completion-sentinel.js";
export {
  HOLD_SCOPE_ENV,
  HoldManager,
  defaultHoldsDirectory,
  enumerateHolds,
  holdScopeSegment,
  resolveHoldScope
} from "./holds.js";
export type {
  EnumeratedHold,
  EnumerateHoldsOptions,
  HoldAnswerRejection,
  HoldDecision,
  HoldEnumeration,
  HoldFileRecord,
  RaiseHoldOptions
} from "./holds.js";
export {
  FallbackTargetRejectedError,
  NamedTargetRejectedError,
  HoldRejectedError,
  HoldTimeoutError,
  MultiTurnUnsupportedError,
  LeanStartUnsupportedError,
  CodexSubstrateRefusedError,
  PreSpawnAuthorError,
  SubstrateRefusedError,
  SessionBusyError,
  SessionClosedError,
  StopUnconfirmedError,
  TallyRejectedError,
  WorkflowScriptReadError,
  attachPartialWorkerText,
  partialWorkerTextOf,
  attachWorkerExitStatus,
  workerExitStatusOf,
  markRunEnding,
  isRunEnding
} from "./errors.js";
export type { UnestablishedStop, WorkerExitStatus } from "./errors.js";
export { ResourcePreflightRefusedError } from "./resource-preflight.js";
export type { CallerSandbox, ResourceDenial, ResourceRequirement } from "./resource-preflight.js";
export type { LocatedDirectory, ResourceLocation, SettingName, SettingReading } from "./resource-location.js";
export {
  AmbientConfigError,
  CONFIG_SCHEMA_VERSION,
  AGENT_CEILING_ENV,
  CALLER_IDENTITY_ENV,
  WORKER_SCOPE_ENV,
  RUN_RECORD_ENV,
  RUN_RECORD_DIR_ENV,
  RUN_RECORD_RETENTION_ENV,
  resolveAmbientSettings,
  resolveRunRecordDir,
  resolveStatusDir
} from "./ambient-settings.js";
export {
  LEGACY_STATUS_FILENAME,
  STATUS_FILE_PREFIX,
  STATUS_FILE_SUFFIX,
  StatusFileWriter,
  isStatusFileName,
  snapshotOwnerGone,
  statusFileName
} from "./status-file.js";
export type { SnapshotOwnerEvidence } from "./status-file.js";
export {
  NestedWorkflowError,
  WorkflowResolutionError,
  defaultWorkflowRegistryDirs,
  listSavedWorkflows,
  resolveWorkflowReference
} from "./workflow-registry.js";
export type { WorkflowHooks, WorkflowLogSink, WorkflowRuntime } from "./hooks.js";
export type {
  AmbientSettings,
  AmbientSettingFlags,
  Resolved,
  SettingLayer
} from "./ambient-settings.js";
export type {
  AdmissionView,
  AgentCeilingSnapshot,
  AgentState,
  BudgetView,
  DispositionCounts,
  DispositionEvidence,
  EngineProgressSnapshot,
  LiveAgentSnapshot,
  ProgressSnapshot,
  RunProgressOptions,
  ShutdownStatus,
  WorkerDisposition
} from "./progress.js";
export type {
  AdmissionGate,
  AdmissionWaitSnapshot,
  AgentOptions,
  AgentRequest,
  TargetedAgentOptions,
  AgentWaitSnapshot,
  BackgroundTaskWaitSnapshot,
  Budget,
  ContextOccupancy,
  EngineBudgetCeilings,
  EngineConcurrencyCaps,
  EngineName,
  EngineWorkerEnvironment,
  FallbackTarget,
  IsolationMode,
  JsonObject,
  JsonSchema,
  RuntimeEvent,
  RuntimeOptions,
  RuntimeTransport,
  CodexThreadAgentSettings,
  SessionTurnOptions,
  ThreadStartOptions,
  TokenAccountingMode,
  TokenUsageBreakdown,
  TokenUsageEvent,
  TurnResult,
  TurnStartOptions,
  WorkerSessionOptions,
  WorkerVariable
} from "./types.js";
export { WorkerSession } from "./runtime.js";
export type { CompactionControl, CompactionGaps, CompactionReport, CompactionSettings } from "./compaction.js";
export type {
  EngineAdapter,
  EngineAttemptContext,
  EngineAttemptFailure,
  EngineAttemptResult,
  EngineInvocation,
  EngineSessionLoss,
  EngineSessionObserver,
  EngineSessionTurn,
  EngineTurnOptions,
  EngineWorkerSession,
  SharedEngineResource
} from "./engines.js";
export { STRIPPABLE_CAPABILITIES } from "./capability-stripping.js";
export { effectiveLean, resolveLeanStart } from "./lean-start.js";
export type { LeanStartSupport } from "./lean-start.js";
export { ENGINE_SUPPORT } from "./engine-capabilities.js";
export type { EngineSupport, UnhonouredOption } from "./engine-capabilities.js";
export type { CapabilityEnforcement, EngineCapabilityTable, StrippableCapability } from "./capability-stripping.js";
export { classifyAttemptFailure } from "./failure-classification.js";
export type { AttemptFailureEvidence, FailureClass, FailureClassification } from "./failure-classification.js";
export type { DeclaredCredential } from "./worker-variables.js";
export { summariseUsage } from "./usage-summary.js";
export type { UsageSummary } from "./usage-summary.js";
export type {
  IsolatedWorktree,
  IsolatedWorktreeRecord,
  RunWorktree,
  WorktreeAttempt,
  WorktreeAttribution,
  WorktreeIsolationManager,
  WorktreeState
} from "./worktree-isolation.js";
export { NoWorkerScopes, SystemdWorkerScopes, containingSlice, createWorkerScopes, parentSlice, processTree } from "./worker-scopes.js";
export type { LaunchOptions, ScopePlacement, StopBounds, StopOutcome, WorkerScopeGrouping, WorkerScopes } from "./worker-scopes.js";
export type {
  SavedWorkflowEntry,
  SavedWorkflowMeta,
  WorkflowReference,
  WorkflowRegistryDirs,
  WorkflowRegistryListing,
  WorkflowRegistryNote
} from "./workflow-registry.js";

async function getDefaultRuntime(): Promise<EnsembleRuntime> {
  defaultRuntime ??= createRuntimeInstance();
  return defaultRuntime;
}

export type {
  CanonicalEffort, EffortPolicy, EffortSection, EffortTargetPolicy,
  EffortResolution, EngineEffortReport, ServedEffortLevels
} from "./effort-resolution.js";
