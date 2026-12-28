import type { CompactionSettings } from "./compaction.js";
import type { EffortPolicy } from "./effort-resolution.js";
import type { WorkerScopeGrouping } from "./worker-scopes.js";
import type { DischargedEnforcement, StrippableCapability } from "./capability-stripping.js";
import type { DispatchRemap } from "./dispatch-remap.js";
import type { MachineFallback } from "./fallback-source.js";
import type { NamedTargets } from "./named-targets.js";
import type { ModelFamilyAssignments } from "./model-family.js";
import type { OpenCodeModelRegistryEntry, OpenCodeModelSource } from "./opencode-model-registry.js";

export type JsonObject = Record<string, unknown>;
export type JsonSchema = JsonObject;

export type EngineName = "codex" | "claude" | "opencode" | "agy" | "zcode";
export type IsolationMode = "worktree";
export type TokenAccountingMode = "last-delta" | "total-cumulative";
export type EngineBudgetCeilings = Partial<Record<EngineName, number | null>>;
export type EngineConcurrencyCaps = Partial<Record<EngineName, number>>;
/**
 * Machine-declared environment variables injected into dispatched workers,
 * scoped per engine. Injected values override inherited ones for that
 * engine's workers; everything undeclared still inherits from the launching
 * process.
 */
export type EngineWorkerEnvironment = Partial<Record<EngineName, Record<string, WorkerVariable>>>;

/**
 * One declared variable: its value, or the file that holds it. The file is
 * absolute or starts with `~/`, and is read each time an engine's process is
 * launched, so the declaration itself carries no secret.
 */
export type WorkerVariable = string | { file: string };

/**
 * One entry of a fallback chain: a full literal target — engine and model
 * both named, because a fallback that inherits an ambient default is a
 * substitution nobody chose — or a named target the machine configuration
 * binds, whose binding (never its chain) the entry takes. Either carries an
 * optional effort that otherwise takes the call's own canonical level,
 * clamped to the entry's engine as any dispatch is.
 */
export type FallbackTarget = LiteralFallbackTarget | NamedFallbackTarget;

export interface LiteralFallbackTarget {
  engine: EngineName;
  model: string;
  effort?: string;
  target?: undefined;
}

export interface NamedFallbackTarget {
  target: string;
  effort?: string;
  engine?: undefined;
  model?: undefined;
}

export interface AgentOptions {
  /**
   * The engine to dispatch on. A call names its engine here, or names a
   * `target` instead and leaves `engine` and `model` to the binding.
   */
  engine: EngineName;
  /**
   * A named target the machine configuration's `targets` map binds to an
   * engine, with or without a model and optionally a fallback chain. The
   * harness resolves it before any worker spawns; a call naming a target
   * names no `engine` or `model` of its own.
   */
  target?: string;
  schema?: JsonSchema;
  model?: string;
  /**
   * Canonical effort level — `none | minimal | low | medium | high | xhigh | max` —
   * converted to the engine's native form, clamping to the nearest level
   * the engine offers; the resolved native value lands in the run record.
   * opencode also takes a raw variant the registry entry declares. Where
   * the engine or model takes no such effort, the worker runs at the
   * model's default, warned of and recorded as unhonoured. `ultra`, a
   * blank string and a non-string are refused before any worker spawns.
   */
  effort?: string;
  /**
   * The ordered fallback chain: full targets the harness re-dispatches
   * this call on, in order, when the current target fails for
   * availability — allowance exhausted, provider overload past its
   * own retry, a substrate that is dead or cannot start. Output failures
   * never advance it. Each entry names its engine and model; an omitted
   * effort takes the call's own. Set false to disable inherited chains.
   */
  fallback?: FallbackTarget[] | false;
  cwd?: string;
  isolation?: IsolationMode;
  timeoutMs?: number;
  maxAttempts?: number;
  label?: string;
  phase?: string;
  /**
   * Opt-in identified resolution: the call resolves `{ label, phase,
   * output }` instead of the bare output — the same identity the salvage
   * envelope attaches — so a fan-in can filter failures out without losing
   * which worker produced each survivor. Default resolution unchanged.
   */
  identity?: boolean;
  /**
   * Named tool-surface capabilities to strip from this worker, enforced
   * through the engine's own configuration surface. United with the
   * run-wide strip list. What an engine cannot strip the worker keeps, with
   * a warning on stderr and an entry in the record's `unhonoured_options`
   * (`ENGINE_SUPPORT` says what each engine supports). Opt-in: an unstripped
   * worker keeps its engine's default tool surface.
   */
  strip?: StrippableCapability[];
  /**
   * Opt-in lean start: the worker begins without the operator's
   * interactive context — user-level rules and instructions, the skill
   * listing, the MCP tool set an interactive session would load — keeping
   * its reach and its engine's built-in tool surface. Combined with the
   * run-wide `lean`; on an engine that cannot arrange it the worker starts
   * as usual, warned of and recorded as an unenforced strip is. A worker
   * nobody asked to be lean is unchanged.
   */
  lean?: boolean;
}

/**
 * A call naming a target in place of its engine and model: every other
 * `agent()` option, with the binding the machine configuration gives the
 * name supplying the engine and model.
 */
export type TargetedAgentOptions = Omit<AgentOptions, "engine" | "model" | "target"> & { target: string };

/** What an `agent()` call declares: a literal engine with an optional model, or a named target. */
export type AgentRequest = AgentOptions | TargetedAgentOptions;

/**
 * Options fixed for a multi-turn worker session's whole life. Engine,
 * model, and effort never vary per turn — changing them would invalidate the
 * session's prompt cache, the asset the capability exists to exploit — and
 * escalation is a fresh dispatch. Everything here is resolved once, at
 * creation; the only per-turn variation is `schema` on `send()`.
 */
export type WorkerSessionOptions = WorkerSessionCallOptions & ({ engine: EngineName; model?: string } | { target: string });

/**
 * Session options as the runtime holds them: every dispatch target is a
 * literal engine once a named target resolves. `target` stays in the shape
 * because a library caller's options are judged before they resolve.
 */
export type LiteralWorkerSessionOptions = WorkerSessionCallOptions & { engine: EngineName; model?: string; target?: string };

/**
 * Every `session()` option but where it dispatches, which is declared one of
 * two ways: a literal `engine` (one that does not hold sessions throws
 * before spawn) with an optional `model`, or a named
 * `target` resolved as for `agent()`. Never both: naming both is refused
 * before spawn.
 */
export interface WorkerSessionCallOptions {
  /** Canonical effort level, as for `agent()`; converted once, at creation. */
  effort?: string;
  /**
   * The fallback chain for the session's *creating* turn alone: the
   * engine and model are fixed for the session's life once a target
   * answers, so a later turn's availability failure fails that turn and
   * escalation is a fresh dispatch. Set false to disable inherited chains.
   */
  fallback?: FallbackTarget[] | false;
  cwd?: string;
  isolation?: IsolationMode;
  /** Per-turn deadline applied to every send; same semantics as a one-shot call's. */
  timeoutMs?: number;
  /** Per-turn retry bound applied to every send; same semantics as a one-shot call's. */
  maxAttempts?: number;
  label?: string;
  phase?: string;
  /** Resolve every turn with its label, output and failure account. */
  identity?: boolean;
  /**
   * Named tool-surface capabilities to strip from the session's worker,
   * enforced once at creation for the session's whole life.
   */
  strip?: StrippableCapability[];
  /** Opt-in lean start for the session's worker, arranged once at creation for its whole life (see `AgentOptions.lean`). */
  lean?: boolean;
  /**
   * The advisory staleness mark: on by default. When false the session
   * never reads stale, whatever its idle gap. The mark is author-facing
   * information only — it never blocks or reroutes a send.
   */
  stalenessMark?: boolean;
  /**
   * How the engine's own automatic compaction runs for the session. An
   * engine that cannot apply a setting runs the session without it: the run
   * says so on stderr and in its record.
   */
  compaction?: CompactionSettings;
}

/**
 * The one per-turn variation a session permits: a restate turn's shape
 * differs from a build turn's, so each `send()` takes its own optional
 * schema under the same validated-return and bounded-retry contract as a
 * one-shot call.
 */
export interface SessionTurnOptions {
  schema?: JsonSchema;
}

/**
 * The identified resolution shape `identity: true` opts a call into. Every
 * resolution wears it — a text answer, a validated object, and the `null`
 * a dispatched worker's failure resolves to alike.
 */
export interface IdentifiedAgentResult {
  label: string | null;
  phase: string | null;
  output: unknown;
  /**
   * The discrimination: `null` on success — a `null` output beside a
   * `null` failure is a worker's genuine answer — and the failure's
   * one-line account when a combinator collapsed this leg, so a fan-in
   * tells a failed worker from one that legitimately answered `null`
   * without parsing logs.
   */
  failure: { kind: string; message: string } | null;
  /**
   * The target that answered: its engine, the model it served (the
   * requested model where the engine reported none, null where neither is
   * known), and that target's model family, null where the harness cannot
   * tell. After a fallback step this is the chain entry that answered, not
   * the call's own target. Null when no target answered — a failed worker.
   */
  answeredBy: DispatchTarget | null;
}

/**
 * Where a dispatch runs: an engine, its model (null where the engine's own
 * default decides and the harness does not know it), and the model family,
 * judged from the model whichever engine runs it, and null where the
 * harness cannot tell.
 */
export interface DispatchTarget {
  engine: EngineName;
  model: string | null;
  family: string | null;
}

/**
 * The dispatch lookup's answer for a call's options, with nothing
 * dispatched: where the call's first dispatch would go, with `target` the
 * name the call asked for (null for a literal engine). A name the machine
 * does not bind answers `bound: false` where the call itself would be
 * refused.
 */
export type DispatchLookup =
  | ({ target: string | null; bound: true } & DispatchTarget)
  | { target: string; bound: false; engine: null; model: null; family: null };

/**
 * The canonical `agent()` call signature — the one overload set every
 * dispatch surface presents: the runtime method, the package-level
 * wrapper, and the typed hooks surface. Declared once so the surfaces
 * cannot drift; each conforms to this interface rather than restating
 * its own copy.
 *
 * Signature order is resolution order: `identity: true` wins over
 * `schema` (an identified schema call resolves the envelope), and the
 * final general signature admits the dynamically-composed options an
 * author builds at runtime — typed as the honest union, narrowed by
 * nothing, resolved by the runtime's own validation.
 */
export interface AgentCallSignature {
  (prompt: string, options: AgentRequest & { identity: true }): Promise<IdentifiedAgentResult>;
  (prompt: string, options: AgentRequest & { schema: JsonSchema }): Promise<unknown | null>;
  (prompt: string, options: AgentRequest & { schema?: undefined }): Promise<string | null>;
  (prompt: string, options: Partial<AgentOptions>): Promise<string | unknown | null>;
}

export interface RuntimeOptions {
  effortPolicy?: EffortPolicy;
  cwd?: string;
  codexBin?: string;
  agentCeiling?: number | null;
  concurrencyCaps?: EngineConcurrencyCaps;
  budgetCeilings?: EngineBudgetCeilings;
  requestTimeoutMs?: number;
  /**
   * Bounds total Codex or opencode silence after an in-band retry promise; expiry
   * terminalises the turn. A library-level option like `requestTimeoutMs` —
   * deliberately not a CLI flag or ambient setting. Defaults to 15 minutes.
   */
  retryPromiseSilenceTimeoutMs?: number;
  /**
   * Bounds a started Codex turn's wait for its first output-bearing frame;
   * expiry terminalises the turn. A library-level option like
   * `requestTimeoutMs` — deliberately not a CLI flag or ambient setting.
   * Defaults to 15 minutes.
   */
  firstOutputTimeoutMs?: number;
  startupHandshakeTimeoutMs?: number;
  /**
   * Idle gap after which a Claude multi-turn worker reads stale — the
   * subscription's fixed one-hour prompt-cache TTL, past which resuming
   * pays a full uncached re-read. A library-level option like
   * `requestTimeoutMs` —
   * deliberately not a CLI flag or ambient setting — so library callers
   * and tests can reach expiry. Defaults to 1 hour.
   */
  claudeSessionStaleAfterMs?: number;
  /**
   * Idle gap after which a Codex multi-turn worker reads stale — the
   * measured coin-flip point on Codex's cache-decay curve. Same library-only
   * seam as `claudeSessionStaleAfterMs`. Defaults to 60 minutes.
   */
  codexSessionStaleAfterMs?: number;
  /**
   * Idle gap after which an agy multi-turn worker reads stale — the
   * five-minute prompt-cache lifetime the operator reports for agy. Same
   * library-only seam as `claudeSessionStaleAfterMs`. Defaults to 5 minutes.
   */
  agySessionStaleAfterMs?: number;
  /**
   * Idle gap, per zcode provider, after which a zcode multi-turn worker on
   * that provider's model reads stale. A provider absent here leaves its
   * workers unmarked: each provider keeps its own prompt cache, and none
   * is assumed. The CLI passes the machine configuration's
   * `zcode_providers` thresholds; a library caller passes its own.
   */
  zcodeSessionStaleAfterMs?: Readonly<Record<string, number>>;
  /**
   * Machine-declared per-engine worker environment (the config file's
   * `worker_environment` section). Injected values override inherited ones
   * for the declared engine's workers only, so one engine's settings never
   * reach another's workers.
   */
  workerEnvironment?: EngineWorkerEnvironment;
  /**
   * The models opencode workers may name (the config file's
   * `opencode_models` section, or the library caller's own list). Omitted,
   * the opencode engine has no models and every opencode call is refused
   * before its worker spawns.
   */
  openCodeModels?: readonly OpenCodeModelRegistryEntry[];
  /**
   * Where `openCodeModels` were declared, carried on the registry so an
   * opencode refusal can name it. The CLI passes the machine configuration
   * file it resolved, even when that file declares no models. Omitted, the
   * source is `caller`.
   */
  openCodeModelSource?: OpenCodeModelSource;
  /**
   * The named targets calls may name (the config file's `targets` section
   * and the file it was read from, which every refusal names). A call,
   * session or `ensemble agent` naming a target resolves against them
   * before any worker spawns; omitted, every named target is refused as
   * unbound.
   */
  namedTargets?: NamedTargets;
  /** Fallback chains for dispatched models or engines, from the machine file. */
  machineFallback?: MachineFallback;
  /** Launch rules for this run. */
  dispatchRemap?: DispatchRemap;
  /**
   * The families the machine assigns to models by name (the config file's
   * `model_families` section), outranking the harness's own grouping of
   * model names wherever a family is judged. Omitted, the grouping alone
   * decides.
   */
  modelFamilies?: ModelFamilyAssignments;
  /**
   * Run-wide capability strip: united with every call's own `strip`
   * list before enforcement, so a run can restrict all its workers without
   * each call restating it. Union only — a call cannot lift a run-wide
   * strip.
   */
  strip?: StrippableCapability[];
  /**
   * Run-wide lean start: every worker begins without the operator's
   * interactive context, as if each call had asked (`AgentOptions.lean`).
   * Opt-in only — a call cannot lift it.
   */
  lean?: boolean;
  defaultTurnTimeoutMs?: number;
  defaultMaxAttempts?: number;
  clientName?: string;
  clientVersion?: string;
  /**
   * Directory holds are published to and answered in. Shared across
   * runs so open holds are enumerable machine-wide; defaults to
   * `<XDG_DATA_HOME>/ensemble/holds`.
   */
  holdsDir?: string;
  /**
   * The launcher-supplied scope this run's holds publish under: an
   * opaque key — a lead session's own id is a natural value — that confines
   * the scoped listing to one lead's holds. Outranks the inherited
   * `ENSEMBLE_HOLD_SCOPE` environment variable; omitted with no variable
   * set, holds land in the default shared scope.
   */
  holdScope?: string;
  /** Systemd scope grouping; defaults to worker (Codex threads share one app-server scope). */
  workerScope?: WorkerScopeGrouping;
  /** Gap between hold decision-file polls; a library/test knob like the timeouts above. */
  holdPollIntervalMs?: number;
}

export interface Budget {
  spent(engine: EngineName): number;
  remaining(engine: EngineName): number;
}

export interface RuntimeEvent {
  method: string;
  params: JsonObject;
  receivedAt: number;
}

export interface TokenUsageBreakdown {
  cachedInputTokens: number;
  /**
   * The portion of `cachedInputTokens` spent *writing* cache rather than
   * reading it, where the engine separates the two (Claude reports
   * `cache_creation_input_tokens` beside `cache_read_input_tokens`).
   * Optional and absent for engines that report a single cached figure —
   * absent means "not separable", never "zero creation".
   */
  cacheCreationInputTokens?: number;
  inputTokens: number;
  outputTokens: number;
  /**
   * Reasoning output where the engine reports it separately. Absent means
   * the engine did not report a separable measurement, never zero spend.
   */
  reasoningOutputTokens?: number;
  totalTokens: number;
  /**
   * How many of the accounts summed here (a model call's, or a turn's) did
   * not tell their spend whole: a figure was missing, or was no count of
   * tokens. What could be read is counted, so the figures are a lower bound.
   * Absent where every account was read whole.
   */
  unreadable?: number;
}

export interface TokenUsageEvent {
  threadId: string;
  turnId: string;
  last: TokenUsageBreakdown;
  total: TokenUsageBreakdown;
  raw: JsonObject;
  /**
   * Set where one of the worker's subagents spent this, on a session of its
   * own. `model` is the served model that session ran on, null where the
   * engine did not name it. Absent, the spend is the worker's own.
   */
  subagent?: { model: string | null };
}

/** How full a worker's context was at its engine's latest report of one model request. */
export interface ContextOccupancy {
  tokens: number;
  /** The size of the context window, null where the engine does not tell it. */
  window: number | null;
}

/** An attempt's transcript where the engine keeps it: the first `bytes` bytes of its file, which may since have grown. */
export interface TranscriptExtent {
  path: string;
  bytes: number;
  /** Digest at the time of the read, to distinguish an append from a rewritten session. */
  sha256?: string;
}

/**
 * What an attempt's transcript holds: its text, or for an engine that writes a
 * transcript file of its own, the stretch of that file. Null once the archive
 * holds it, or where the run keeps no archive: a transcript can be as long as
 * its session, so a finished attempt does not keep it in memory.
 */
export type TranscriptContent = string | TranscriptExtent | null;

export interface EngineTranscriptArtifact {
  filename: string;
  format: "jsonl" | "text";
  source: string;
  content: TranscriptContent;
  /** True when the turn ended before its transcript proved completion. */
  partial?: boolean;
  threadId?: string;
  sessionId?: string;
}

/**
 * A background task a Claude worker started during a turn, and the wait it
 * cost: Claude Code backgrounds a long command (or a Monitor) and lets the
 * model end its turn with an interim message, then re-invokes it when the
 * task ends. The turn is not settled while such a task is outstanding.
 */
export interface BackgroundTaskWait {
  /** Claude Code's own task id, as its tool result and notification name it. */
  taskId: string;
  /** Claude Code's description of the task (the tool call's own description, else its command or name). */
  description: string;
  /** When the harness first observed the task outstanding (ISO 8601). */
  observedAt: string;
  /** When its ending notification was observed, or null where the attempt ended first. */
  endedAt: string | null;
}

/**
 * A running worker waiting on a background task its session started. The
 * worker's engine observes the wait and is the only thing that reports it.
 */
export interface BackgroundTaskWaitSnapshot {
  kind: "background-task";
  taskId: string;
  description: string;
  /** Epoch ms the wait was first observed. */
  sinceMs: number;
}

/**
 * The limit holding a queued worker back. A worker both limits hold reads
 * `engine-cap`: its engine's cap holds it whatever the ceiling does, and the
 * snapshot's `agentCeiling` already says the ceiling is full. `agent-ceiling`
 * therefore means its engine has a free slot the ceiling will not let it
 * take.
 */
export type AdmissionGate = "engine-cap" | "agent-ceiling";

/**
 * A queued worker waiting for admission. Admission owns its queue and is the
 * only thing that reports the wait.
 */
export interface AdmissionWaitSnapshot {
  kind: "admission";
  gate: AdmissionGate;
  /**
   * Epoch ms the worker began this wait for admission. It stays fixed while
   * the gate changes; a fallback step to another engine starts a new wait.
   */
  sinceMs: number;
}

/**
 * What a worker is waiting on right now, as the status snapshot shows it.
 * Every variant carries `kind` and `sinceMs`; a reader switches on `kind`.
 */
export type AgentWaitSnapshot = BackgroundTaskWaitSnapshot | AdmissionWaitSnapshot;

export interface TurnResult {
  text: string;
  resolvedModel?: string;
  resolvedEffort?: string;
  /**
   * The background tasks this turn waited on, in the order observed. Only
   * engines whose sessions can background work report it; omission means
   * the engine has no such observation.
   */
  backgroundWaits?: BackgroundTaskWait[];
  itemText?: string;
  deltaText: string;
  durationMs: number | null;
  firstDeltaMs: number | null;
  items: Record<string, number>;
  tokenUsageEvents: TokenUsageEvent[];
  transcripts?: EngineTranscriptArtifact[];
  /**
   * Whether this turn's engine-side transcript capture was still present when
   * the result was assembled. Only engines that own such a capture report it;
   * omission means the runtime has no observation to record.
   */
  transcriptCapture?: "retained" | "lost";
  /**
   * How the worker's strip was enforced up to the end of this turn, in place
   * of what its preparation recorded; empty where the turn showed the strip
   * did not hold. Only an engine whose enforcement can change while a worker
   * runs reports it.
   */
  stripEnforcement?: Partial<Record<StrippableCapability, DischargedEnforcement>>;
  /** Engine-specific operational evidence retained by the durable attempt record. */
  diagnostics?: JsonObject;
}

/**
 * How an engine makes a running attempt's transcript followable. Which of
 * the two an attempt is handed follows from the engine's row in
 * `LIVE_TRANSCRIPTS` (live-transcript.ts); an engine calls the one it is
 * given and never both.
 */
export interface LiveTranscriptObserver {
  /**
   * For an engine whose transcript the harness captures: receives each
   * transcript event in arrival order, one JSON value per call, and appends
   * it to the attempt's live transcript as one line.
   */
  onTranscriptEvent?: (event: unknown) => void;
  /** For an engine that writes a transcript file of its own: receives that file's readable absolute path. */
  onTranscriptPath?: (path: string) => void;
}

export interface TurnStartOptions extends LiveTranscriptObserver {
  schema?: JsonSchema;
  model?: string;
  // Omitted → no per-turn deadline (unbounded). There is no default; a backstop
  // is the orchestrator's choice (see the skill's backstop section).
  timeoutMs?: number;
  /**
   * Called once, when the turn's first output-bearing frame arrives — the
   * same frame class that disarms the first-output deadline. Live liveness
   * evidence for a supervisor; never affects the turn's own outcome.
   */
  onFirstOutput?: () => void;
  /**
   * Called when Codex reports this turn's own prompt recorded on the thread,
   * which is what lets a retry on that thread leave the prompt out; an
   * accepted `turn/start` does not show it. A transport that never calls it
   * has every retry carry the prompt.
   */
  onPromptRecorded?: () => void;
}

export interface ThreadStartOptions {
  cwd?: string;
  /** Requested model for the ephemeral thread whose response reports its resolved identity. */
  model?: string;
  /**
   * Requested reasoning effort for the thread, sent in `thread/start`'s
   * `config` overlay as `model_reasoning_effort`. The response's
   * `reasoningEffort` is then the server's own account of the level the
   * thread runs at — the one place the protocol confirms served effort,
   * which is why the pin rides the thread rather than the turn
   * (`turn/start`'s `effort` override is never echoed back; measured
   * 2026-09-27 against codex-cli 0.157.1).
   */
  effort?: string;
  /**
   * What the thread's worker is told apart from its turns' prompts, given
   * once for the thread. Sent as `developerInstructions`, after any
   * `developer_instructions` Codex's own configuration sets for `cwd`.
   */
  standingInstructions?: string;
  /**
   * Per-thread configuration overlay, sent as `thread/start`'s `config`
   * field. The app server applies it over the machine's own `config.toml`
   * for this one thread — sibling threads on the same process are
   * unaffected, and the overlay wins over process-level config in both
   * directions. The Codex capability-stripping route rides this
   * (`agents` turns off Codex's agent tools; `skills` disables bundled
   * skills and denies every name from the app-server's stabilised discovery
   * result); it is sent only when a dispatch asks for it, so an unstripped
   * worker keeps the machine's own default tool surface.
   */
  threadConfig?: Record<string, unknown>;
  /** Called as the thread opens with the model provider Codex says it runs on, where it says. */
  onModelProvider?: (provider: string) => void;
}

/** The model provider a Codex thread runs on, as Codex's configuration has it. */
export interface CodexModelProvider {
  id: string;
  /** Null for a provider built into Codex, which its configuration does not name. */
  name: string | null;
  baseUrl: string | null;
  /** The provider's declared `remote_compaction` capability, null where it declares none. */
  remoteCompaction: string | null;
}

export interface CodexModelListing {
  model: string;
  isDefault: boolean;
  supportedReasoningEfforts: readonly string[];
}

export interface CodexThreadAgentSettings {
  /** The thread's own `multi_agent_v2` feature, or null where Codex does not list that feature. */
  multiAgentV2: boolean | null;
  /**
   * `agents.enabled` as Codex's configuration files set it for the thread's
   * directory, without the thread's own overlay, and the type of the layer
   * it comes from (null where Codex names none). Null where no file sets it.
   */
  agentsEnabled: { value: boolean; layer: string | null } | null;
}

export interface RuntimeTransport {
  listModels?(): Promise<readonly CodexModelListing[]>;
  readonly cwd: string;
  /**
   * Observe terminal substrate failure, including between turns. Registration
   * does not start the substrate; a known failure is replayed synchronously.
   * Intentional close is not a failure. Returns an unsubscribe function.
   */
  onTermination?(listener: (error: Error) => void): () => void;
  /**
   * The Codex app-server's stabilised skill discovery result for a worker
   * cwd. Asked as each thread stripped of skills starts, so an answer must
   * include a skill added since the last one.
   */
  listSkills?(cwd?: string): Promise<readonly string[]>;
  /**
   * What the app-server reports of the settings that decide whether a
   * started thread has agent tools. Asked of each thread stripped of agents
   * before its first turn; without it that strip cannot be
   * enforced.
   */
  readThreadAgentSettings?(threadId: string, cwd?: string): Promise<CodexThreadAgentSettings>;
  openThread(options: ThreadStartOptions): Promise<string>;
  /** What Codex's configuration, as it stands in `cwd`, says of the model provider `id`. */
  readModelProvider?(id: string, cwd?: string): Promise<CodexModelProvider>;
  runTurn(threadId: string, prompt: string, options: TurnStartOptions): Promise<TurnResult>;
  /** Compacts a thread's conversation, which Codex runs as a turn of its own. */
  compactThread?(threadId: string, options: TurnStartOptions): Promise<TurnResult>;
  close(): Promise<void>;
}
