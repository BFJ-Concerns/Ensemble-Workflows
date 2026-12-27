import { isCanonicalEffort } from "./effort-resolution.js";
import { CLAUDE_NATIVE_EFFORT_LEVELS } from "./claude-engine.js";
import { randomUUID } from "node:crypto";
import { parseWorkerScopeGrouping } from "./ambient-settings.js";
import type { TurnProgressObserver } from "./app-server.js";
import type { LiveTranscriptObserver } from "./types.js";
import { LazyCodexAppServerTransport } from "./app-server.js";
import { ClaudeCliControlPlane } from "./claude-control-plane.js";
import { CommandContainment } from "./contained-command.js";
import { createWorkerScopes, RUN_SCOPE_GROUP, type WorkerScopeGrouping, type WorkerScopes } from "./worker-scopes.js";
import { ClaudeEngineInvocation, claudeNativeEffort } from "./claude-engine.js";
import { ClaudeStripPreparer } from "./claude-strip-preparation.js";
import { codexStripOverlay, requireAgentToolsWithheld } from "./codex-strip.js";
import { assertDeclaredOpenCodeVariant, requireRegisteredOpenCodeModel } from "./engine-option-validation.js";
import { engineResourceRequirements } from "./engine-resources.js";
import {
  AppServerExitedError,
  AppServerStartupTimeoutError,
  attachWorkerExitStatus,
  CodexSubstrateRefusedError,
  EngineShutdownError,
  OpenCodeModelRequiredError,
  firstDeltaMsOf,
  partialTranscriptOf,
  partialWorkerTextOf,
  untilDispatched,
  workerExitStatusOf
} from "./errors.js";
import { AgyEngineAdapter } from "./agy-engine.js";
import { OpenCodeCliRunner, OpenCodeEngineInvocation } from "./opencode-engine.js";
import { OpenCodeWorkerSession } from "./opencode-worker-session.js";
import { ZCodeCliRunner, ZCodeEngineAdapter } from "./zcode-engine.js";
import { presentOperationalError } from "./operator-diagnosis.js";
import { createOpenCodeModelRegistry, defaultOpenCodeModelRegistry } from "./opencode-model-registry.js";
import { Scheduler } from "./scheduler.js";
import { normaliseForCodexOutputSchema } from "./schema.js";
import { inSessionCorrection, previousFailureNotice, WORKER_STANDING_INSTRUCTIONS } from "./worker-instructions.js";
import {
  defaultClaudeConcurrency,
  defaultCodexConcurrency,
  defaultOpenCodeConcurrency
} from "./concurrency-defaults.js";

import { unusedCompactionPrompt } from "./codex-compaction-prompt.js";
import { compactionNotMade } from "./compaction.js";
import type { CompactionControl, CompactionGaps, CompactionSettings } from "./compaction.js";
import type { LeanStartSupport } from "./lean-start.js";
import type { EngineCapabilityTable, PreparedStrip, StrippableCapability } from "./capability-stripping.js";
import type { ClaudeControlPlane } from "./claude-control-plane.js";
import type { WorkerExitStatus } from "./errors.js";
import type { ClaudeEngineConfig } from "./claude-engine.js";
import type { EngineEffortReport, EffortResolution } from "./effort-resolution.js";
import type { OpenCodeRunner } from "./opencode-engine.js";
import type { OpenCodeModelRegistry, OpenCodeModelRegistryEntry, OpenCodeModelSource } from "./opencode-model-registry.js";
import type { ResourceRequirement } from "./resource-preflight.js";
import type {
  BackgroundTaskWaitSnapshot,
  EngineName,
  EngineConcurrencyCaps,
  EngineWorkerEnvironment,
  JsonSchema,
  RuntimeEvent,
  RuntimeTransport,
  TurnResult,
  TurnStartOptions
} from "./types.js";

export interface EngineTurnOptions {
  schema?: JsonSchema;
  model?: string;
  effort?: string;
  /** A model-backed native resolution overrides a listing; pass-through still needs adapter validation. */
  effortResolution?: EffortResolution;
  cwd?: string;
  // Omitted → unbounded per turn. No default; see the runtime's resolution below.
  timeoutMs?: number;
  /**
   * The call's effective capability strip (run-wide ∪ per-call), already
   * enforcement-checked by the runtime against this adapter's declared
   * table. Adapters act only on their `config`-routed capabilities;
   * `absent` ones need nothing by construction.
   */
  strip?: StrippableCapability[];
  /**
   * This dispatch's strip as the adapter's `prepareStrip` settled it, handed
   * back unchanged. Present exactly when the adapter prepares strips and
   * `strip` is non-empty; the adapter's dispatch applies this and nothing
   * re-derived.
   */
  preparedStrip?: PreparedStrip;
  /** Start without the operator's interactive context, using this adapter's declared route. */
  lean?: boolean;
  /** A held session's compaction settings, of which the adapter applies those its `compactionGaps` leaves out. */
  compaction?: CompactionSettings;
}

/** What a strip preparation is judged against: the dispatch's resolved inputs that can change the tool surface. */
export interface StripPreparationContext {
  /** Whether the worker starts without custom context, which changes its tool inventory. */
  lean?: boolean;
  /** The attempt's resolved placement (a worktree's root under isolation). */
  cwd: string;
  model?: string;
}

/**
 * A failure an engine observed and *returned* on the attempt result, in the
 * engine's own vocabulary. A refused Claude dispatch is not among them: it is
 * thrown (`ClaudeDispatchError`, pre-spawn) rather than returned.
 *
 * `session-lost` is the one kind every engine shares, and only a held
 * worker (`EngineWorkerSession`) returns it: the engine has established that
 * the worker no longer exists, so the attempt's message was submitted to
 * nothing and no later one can be. The call settles on it at once — one
 * recorded attempt, no retry (`settlesWithoutRetry`), no fallback step
 * (`session.lost` is not an availability rule) — and resolves its ordinary
 * failed value. It is returned, never thrown: a thrown failure is recorded
 * under its error's class name, and this kind has one name on every engine.
 * A one-shot invocation never returns it: its lost worker is replaced by
 * redispatch, so that loss retries like any other failure.
 *
 * `compaction-not-made` is shared too: a compaction the script asked for
 * ended without the engine showing that it compacted anything.
 */
export interface EngineAttemptFailure {
  kind:
    | "empty-output"
    | "invalid-json"
    | "schema-validation"
    | "WhitespaceStreamError"
    | "ClaudeHeldWhitespaceStreamError"
    | "session-lost"
    | "compaction-not-made"
    | "claude-worker-error"
    | "claude-worker-lost"
    | "claude-poll-timeout"
    | "claude-first-life-timeout"
    | "claude-registration-timeout"
    | "claude-prompt-editor"
    | "claude-blocked"
    | "claude-valve-error"
    | "claude-delivery-error"
    | "claude-command-not-skill"
    | "claude-prompt-altered"
    | "claude-transcript-error"
    | "claude-collection-error"
    | "claude-worker-diagnostic"
    | "opencode-run-error"
    | "opencode-configuration-error"
    | "opencode-worker-lost"
    | "opencode-retry-promise-broken"
    | "agy-stop-reason"
    | "agy-background-silence"
    | "agy-sign-in-required"
    | "agy-prompt-error"
    | "agy-quota-reached"
    | "agy-rate-limited"
    | "agy-overloaded"
    | "agy-provider-error"
    | "agy-provider-unreachable"
    | "agy-turn-error"
    | "agy-invalid-prompt-reply"
    | "agy-worker-lost"
    | "agy-prompt-cut"
    | "agy-message-too-long"
    | "agy-strip-refused"
    | "agy-strip-unread"
    | "agy-strip-unchecked"
    | "zcode-run-error"
    | "zcode-no-model-request"
    | "zcode-worker-lost";
  message: string;
}

/**
 * What the next attempt is given of the last one (one retry rule on every
 * engine): the previous attempt's failure as the record holds it — an engine's
 * returned failure under its own kind, or a thrown one under the error's class
 * name (`TurnTimeoutError`, `AppServerSystemError`), so the kind is open here
 * and nowhere else. Its message is written for the person running Ensemble.
 * `worker-instructions.ts` decides how much of it a worker is told, and an
 * engine puts none of it in a prompt by any other way.
 */
export interface PreviousAttemptFailure {
  kind: string;
  message: string;
  /**
   * The call's own time limit, where that is what ended the attempt. Absent
   * for every other deadline, such as a request Codex left unanswered. The
   * next attempt runs under the same limit.
   */
  turnLimitMs?: number;
  /** The worker's tool that failed last, where the turn ended on that failure with no answer. */
  failedTool?: string;
}

export interface EngineAttemptContext extends LiveTranscriptObserver, TurnProgressObserver {
  attempt: number;
  previousFailure?: PreviousAttemptFailure;
  /**
   * Called at the first observed sign of worker output — a transcript
   * appearing, a streamed frame, a first stdout chunk. Engines may call it
   * more than once (per attempt, or per frame kind); the consumer keeps the
   * earliest observation, so callers need no dedup of their own.
   */
  onLiveEvidence?: () => void;
  /**
   * Called whenever what the worker is waiting on changes: a background
   * task the session started and is not yet woken for (`wait`), or nothing
   * (`null`) once it ends. Observability for the live status only — the
   * durable account rides the result's `backgroundWaits`.
   */
  onWaiting?: (wait: BackgroundTaskWaitSnapshot | null) => void;
}

export interface EngineAttemptResult extends TurnResult {
  /** Operational failure that should retain its identity through the shared retry loop. */
  attemptFailure?: EngineAttemptFailure;
  /**
   * How the worker process died, when the engine observed it — the same
   * evidence a thrown failure carries via `attachWorkerExitStatus`, riding a
   * failed result so classifying a failure engine-side never discards it.
   */
  workerExit?: WorkerExitStatus;
}

export interface EngineInvocation {
  runAttempt(context: EngineAttemptContext): Promise<EngineAttemptResult>;
  close?(): Promise<void>;
}

/** The one per-turn variation a session's engine sees: the turn's schema. */
export interface EngineSessionTurn {
  schema?: JsonSchema;
}

/**
 * One held worker on one engine, alive across turns. `beginTurn`
 * returns the invocation the runtime's shared bounded-retry loop drives for
 * that turn — turn invocations never own the session's lifetime, so they
 * carry no `close`. The session or adapter owns teardown, including when
 * the engine must terminate a stuck worker. Engine, model, and effort were fixed at
 * creation; the turn brings only its prompt and schema.
 *
 * A held worker can be lost: gone for good while its session was still
 * open, by nothing the session's `close()` or the run's ending did. The
 * engine alone establishes that, and from then on the session is terminal:
 * it reports the loss once (`EngineSessionObserver.onLost`), and every
 * attempt of every later turn returns a `session-lost` attempt failure
 * without submitting anything or starting a replacement worker. `close()`
 * stays safe to call.
 */
export interface EngineWorkerSession {
  beginTurn(prompt: string, turn: EngineSessionTurn): EngineInvocation;
  /**
   * Returns the invocation that compacts the session's conversation, keeping
   * what `focus` names. Run as a turn, under the session's own deadline, but
   * attempted once. It returns a result with no text, or a
   * `compaction-not-made` failure where the engine did not show a compaction.
   * Called only where the adapter's `compactionGaps` leaves out `request`,
   * and given a `focus` only where they leave out that too.
   */
  compact?(focus: string | undefined): EngineInvocation;
  close(): Promise<void>;
}

/** A held worker's loss, as the engine that established it reports it. */
export interface EngineSessionLoss {
  /**
   * The engine's own identity for the lost worker, as the session's turn
   * transcripts carry it (a Claude session id, a Codex thread id); null
   * where the engine had assigned none.
   */
  nativeSession: string | null;
  /** How the engine established the loss, in one sentence an operator can act on. */
  reason: string;
  /** Epoch ms of the observation that established it. */
  observedAt: number;
}

/**
 * What the runtime hands an engine with each session it asks for
 * (`EngineAdapter.createSession`), so the engine can report on the held
 * worker at any moment of the session's life, in a turn or between turns.
 */
export interface EngineSessionObserver {
  /**
   * The held worker is lost. Called at most once per session, when the
   * engine establishes the loss and however it does: a watch that runs
   * between turns, or an attempt that found the worker gone, which reports
   * here before it returns its `session-lost` failure. Three things are
   * never a loss, and the engine tells them apart before it reports: an
   * observation that itself failed (a roster query that errored says
   * nothing about the worker), an absence the engine's substrate produces
   * on its way to restoring the worker (the engine reports only once its
   * own rule says the worker will not come back), and the worker ending
   * because the session was closed or the run ended. The call is
   * synchronous, and like every observer callback it is reporting: the
   * engine guards it, so a throw out of it never fails a turn or stops a
   * watch.
   */
  onLost(loss: EngineSessionLoss): void;
  /**
   * The held worker, once started, turned out not to apply a compaction
   * setting the engine's `compactionGaps` leaves out. Reporting, as `onLost`
   * is.
   */
  onCompactionUnavailable?(control: CompactionControl, reason: string): void;
}

export interface EngineAdapter {
  readonly name: EngineName;
  readonly concurrency: number;
  /**
   * How this engine discharges each strippable capability. Absent
   * reads as "cannot enforce anything": the runtime fails a strip request
   * loud before the worker spawns, so an adapter that never considered
   * stripping can never silently dispatch an unrestricted worker.
   */
  readonly capabilities?: EngineCapabilityTable;
  /** Absent means a lean start cannot be arranged; requests refuse pre-spawn. */
  readonly leanStart?: LeanStartSupport;
  /**
   * What this engine cannot do about compacting a held session, each with its
   * reason. Absent means it can do none of it. Nothing here refuses a session:
   * the runtime says what is not applied, and carries on.
   */
  readonly compactionGaps?: CompactionGaps;
  /**
   * Settle one dispatch's strip against what is live, for an engine whose
   * declared table says only that a route exists. Optional: an adapter
   * without it dispatches on its table alone. The runtime still judges the
   * table pre-admission, synchronously, so dispatch order stays the
   * admission order. Then, for a non-empty strip, it awaits this once per
   * target, after the placement opens and before the invocation or
   * session is created. That covers each chain target and a held
   * session's creating turn; retries reuse the result and later turns keep
   * it. The record's strip entry takes the returned `enforcement`, until a
   * turn reports its own (`TurnResult.stripEnforcement`), and
   * `EngineTurnOptions.preparedStrip` carries the object to the dispatch.
   * A rejection with `CapabilityStripUnsupportedError` refuses the worker
   * before it spawns. A substrate refusal is recorded as an availability
   * failure and advances a remaining chain entry without requesting a worker.
   */
  prepareStrip?(strip: readonly StrippableCapability[], context: StripPreparationContext): Promise<PreparedStrip>;
  /**
   * The identity of a model this engine is asked to run, as the built-in
   * effort table knows models (`EffortDispatch.identity`): for an engine
   * that reaches models by names of its own, such as a registry key
   * standing for a routed model, so a well-known model is recognised
   * whatever route reaches it. Undefined where the engine cannot name the
   * model behind the name. Optional: absent, the dispatched name is the
   * model's identity.
   */
  modelIdentity?(model: string): string | undefined;
  /**
   * The engine's own account of the model a dispatch runs on, for effort
   * resolution (`EffortDispatch.engineReport`): which model that is — the
   * engine's default where `model` is undefined — and the levels the
   * engine says it serves. Resolves null where the engine can give none:
   * it does not list the model, or its listing could not be read. A
   * missing report is never a failed dispatch — the level falls to the
   * next source — and a substrate that is down refuses the worker it is
   * then asked for, as it does without a report. Optional: an engine with
   * no such account leaves a model's served levels to the machine's map
   * and the built-in table.
   */
  effortReport?(model: string | undefined): Promise<EngineEffortReport | null>;
  /**
   * The same account for an engine that can give it with nothing started,
   * so a fallback entry on it is judged before the call's first worker.
   * Optional: absent, an entry's levels are learnt when the chain reaches it.
   */
  effortReportAhead?(model: string): EngineEffortReport | null;
  schedule<T>(task: () => Promise<T>): Promise<T>;
  createInvocation(prompt: string, options: EngineTurnOptions): EngineInvocation;
  /**
   * Open a multi-turn worker session. Optional by design: an adapter
   * that does not implement it holds its engine at the one-shot surface,
   * and the runtime fails a session request loud before any worker spawns
   * (any engine that never considered sessions is safe by construction).
   * `options.schema` is ignored here — schema is per-turn, carried by each
   * `beginTurn`. `observer` is the session's own, for its whole life: an
   * engine whose held worker can be lost reports the loss through it.
   */
  createSession?(options: EngineTurnOptions, observer: EngineSessionObserver): EngineWorkerSession;
  /**
   * Tear the adapter down, cancelling active invocations. Contract: every
   * active invocation's attempt must settle (resolve or reject) as a
   * consequence of close — even when close itself rejects — because the
   * runtime's shutdown accounting waits on those settlements before it
   * publishes the run's tally. An adapter that rejects without settling
   * its legs would stall the run's close.
   *
   * An adapter whose workers run a command it contained
   * (`CommandContainment.contain`) stops that command itself, as part of
   * cancelling the worker, and never waits for the registry's shared
   * resources to end it: the registry closes those only after every
   * adapter's close has settled, so an adapter waiting on them — on a pipe a
   * contained descendant holds open, say — would never settle. A stop made
   * here is the run's teardown, and the adapter reports nothing for it: the
   * containment's own close, which follows, names every command whose end
   * the run could not establish. What a stop made earlier, for one attempt,
   * could not establish rides that attempt's result instead
   * (`unestablishedStopDiagnostics`).
   */
  close(): Promise<void>;
}

/** A resource the engines share and the registry therefore owns. */
export interface SharedEngineResource {
  /**
   * The run has begun to end and is about to cancel its workers: whatever
   * the resource does for an engine from here on is done for the run's
   * teardown, not for an attempt of a script still running. Synchronous, so
   * it holds before the first cancellation; may be called more than once.
   * A resource that draws no such line omits it.
   */
  runEnding?(): void;
  close(): Promise<void>;
}

export class EngineRegistry {
  #engines = new Map<EngineName, EngineAdapter>();
  /** Closed after every engine has, in the order given. */
  #shared: readonly SharedEngineResource[];

  /** What each engine needs at the attempt's resolved placement, judged before dispatch (`EngineResourceGate`). */
  #resources: (name: EngineName, cwd: string) => readonly ResourceRequirement[];

  /**
   * `resources` resolves an engine's filesystem requirements at each
   * attempt's resolved placement, so a run resolves only the engines it
   * uses. Omitted, no engine declares any, which is what a registry of
   * test doubles wants; the default registry declares every engine's
   * (`createDefaultEngineRegistry`).
   */
  constructor(
    engines: EngineAdapter[],
    shared: readonly SharedEngineResource[] = [],
    resources: (name: EngineName, cwd: string) => readonly ResourceRequirement[] = () => []
  ) {
    for (const engine of engines) {
      this.#engines.set(engine.name, engine);
    }
    this.#shared = shared;
    this.#resources = resources;
  }

  get(name: EngineName): EngineAdapter | undefined {
    return this.#engines.get(name);
  }

  resourceRequirements(name: EngineName, cwd: string): readonly ResourceRequirement[] {
    return this.#resources(name, cwd);
  }

  names(): EngineName[] {
    return [...this.#engines.keys()];
  }

  /**
   * Tell the shared resources the run has begun to end
   * (`SharedEngineResource.runEnding`). Whoever ends the run calls this
   * before it cancels any worker by any route — a held session closed ahead
   * of the engines included — and `close()` calls it for a caller that
   * cancels through the registry alone.
   */
  runEnding(): void {
    for (const resource of this.#shared) {
      resource.runEnding?.();
    }
  }

  async close(): Promise<void> {
    this.runEnding();
    // allSettled first: one adapter's close failure must not stop the
    // caller waiting for — and therefore observing — the others' teardown.
    // The failures are then rethrown together, once every adapter has
    // settled: an engine cancel that failed silently would make the run's
    // cancellation promise unattributable. The async wrapper converts a
    // synchronously-throwing close into a rejection, so one bad adapter
    // cannot stop the others from being closed at all.
    const results = await Promise.allSettled([...this.#engines.values()].map(async (engine) => engine.close()));
    const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
    // Shared resources go after the engines that used them: a worker scope
    // stopped while its engine is still tearing a worker down would end the
    // worker under the engine's feet. Engines never wait on them in turn
    // (`EngineAdapter.close`), so the order cannot deadlock. They close one
    // after another, in the order given, each attempted whatever the one
    // before did. Their closes are where the run confirms that what it
    // owns has ended, so a failure there is the run's as much as an
    // engine's and is rethrown with the rest.
    for (const resource of this.#shared) {
      try {
        await resource.close();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "engine teardown failed");
    }
  }
}

export interface CodexEngineAdapterOptions {
  transport: RuntimeTransport;
  concurrency: number;
}

export class CodexEngineAdapter implements EngineAdapter {
  readonly name = "codex" satisfies EngineName;
  readonly concurrency: number;
  /**
   * Provider-wire boundary coverage on codex-cli 0.177.1 and 0.179.0:
   * test/integration/codex-strip-boundary-estate.test.ts dispatches real
   * Codex workers against a credential-free capture provider. Unstripped
   * siblings before and after a stripped thread establish the controls;
   * each request is matched to its archived thread and turn.
   *
   * - `agents`: the per-thread overlay sets `agents.enabled=false`, and
   *   `features.multi_agent_v2=false` because that feature overrides it.
   *   Codex then withholds the tool group holding `spawn_agent`
   *   (`multi_agent_v1`, or `collaboration` under the feature) and
   *   `list_agent_models`, which it registers only beside `spawn_agent`.
   *   Managed configuration can outrank the overlay, so both settings are
   *   checked before the thread is given a turn. `multi_agent_v2` is read
   *   back from the thread. `agents.enabled` is read from the configuration
   *   of the thread's directory, which leaves the overlay out, and judged by
   *   whether the layer that set it outranks a thread's own settings.
   * - `skills`: there is no dedicated skill tool on these versions. Skills
   *   appear as an instruction listing; a `$name` mention invokes a skill
   *   by injecting its body. Disabling bundled skills and every discovered
   *   name removes both the listing and the invoked body, including a
   *   seeded body token. Shell reads are outside this capability boundary.
   *   Codex reports no thread's own skills, so this overlay is set and not
   *   read back. No configuration layer outranks its deny rules.
   *
   * Discovery still has no protocol-level completion signal. Fresh
   * `skills/list` calls must grow then repeat, or remain unchanged across
   * every sample (up to 10 at 1000 ms spacing). A shrink after growth is
   * rejected. Once a directory's set has settled, each later stripped thread
   * there lists it again and denies what has been added. This timing
   * heuristic can under-strip a future multi-stage discovery; the boundary
   * test must keep running on Codex upgrades.
   */
  readonly capabilities: EngineCapabilityTable = {
    skills: {
      route: "config",
      detail:
        "provider-wire boundary tested on codex-cli 0.177.1 and 0.179.0: thread/start disables bundled skills and denies every discovered name, removing the skill listing and invoked body; discovery grows then repeats or stays unchanged across every sample, including plugin scope (up to 10 samples at 1000 ms spacing; re-verify per codex-cli upgrade); skills are listed again as each stripped thread starts; Codex reports no thread's own skills, so the overlay is not read back"
    },
    agents: {
      route: "config",
      detail:
        "provider-wire boundary tested on codex-cli 0.177.1 and 0.179.0: thread/start config overlay agents.enabled=false with features.multi_agent_v2=false removes the tool group holding spawn_agent (multi_agent_v1 or collaboration) and list_agent_models; before its first turn multi_agent_v2 is read back from the started thread, and agents.enabled from its directory's configuration, which refuses the strip where a layer that outranks the thread's own settings turns it on"
    }
  };

  readonly leanStart: LeanStartSupport = {
    route: "unsupported",
    detail: "no supported per-thread route withholds Codex user instructions, skills and MCP servers"
  };

  readonly compactionGaps: CompactionGaps = {
    focus: "Codex takes no instructions with a compaction it is asked for; the session's compaction prompt, set as it is created, is the one it uses"
  };

  #transport: RuntimeTransport;
  #scheduler: Scheduler;
  #sessions = new Set<CodexWorkerSession>();
  #closed = false;

  constructor(options: CodexEngineAdapterOptions) {
    this.concurrency = options.concurrency;
    this.#transport = options.transport;
    this.#scheduler = new Scheduler(options.concurrency);
  }

  schedule<T>(task: () => Promise<T>): Promise<T> {
    return this.#scheduler.schedule(task);
  }

  async effortReport(model: string | undefined): Promise<EngineEffortReport | null> {
    if (this.#transport.listModels === undefined) return null;
    try {
      const models = await this.#transport.listModels();
      const entry = models.find((entry) => model === undefined ? entry.isDefault : entry.model === model);
      if (entry === undefined) return null;
      const levels = Object.fromEntries(entry.supportedReasoningEfforts.filter(isCanonicalEffort).map((level) => [level, level]));
      return { identity: entry.model, levels: Object.keys(levels).length === 0 ? null : levels };
    } catch {
      // Optional discovery is not evidence that the worker itself cannot run.
      return null;
    }
  }

  createInvocation(prompt: string, options: EngineTurnOptions): EngineInvocation {
    return new CodexEngineInvocation({
      prompt,
      options,
      transport: this.#transport
    });
  }

  createSession(options: EngineTurnOptions, observer?: EngineSessionObserver): EngineWorkerSession {
    if (this.#closed) throw new EngineShutdownError(this.name);
    const session = new CodexWorkerSession({
      options, transport: this.#transport,
      ...(observer !== undefined ? { observer } : {}),
      onClose: (closed) => { this.#sessions.delete(closed); }
    });
    this.#sessions.add(session);
    return session;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#scheduler.close(new EngineShutdownError(this.name));
    await Promise.all([...this.#sessions].map((session) => session.close()));
    await this.#transport.close();
  }
}

/**
 * One held Codex worker: one app-server thread, opened at the first turn and
 * reused by every later one, so the session's context — and its prompt
 * cache — accumulates on the server side. Retries stay in-session too: a
 * failed attempt's correction rides the same thread as a follow-up turn,
 * unlike the one-shot invocation whose retries open a fresh thread. A retry
 * carries the turn's prompt as well until Codex has recorded it on the
 * thread.
 */
class CodexWorkerSession implements EngineWorkerSession {
  #options: EngineTurnOptions;
  #transport: RuntimeTransport;
  #threadId: string | null = null;
  #opening: Promise<string> | null = null;
  #observer: EngineSessionObserver | undefined;
  #onClose: (session: CodexWorkerSession) => void;
  #unsubscribe: (() => void) | undefined;
  #closed = false;
  #lost: EngineSessionLoss | null = null;
  #transportFailure: Error | undefined;

  constructor(options: {
    options: EngineTurnOptions;
    transport: RuntimeTransport;
    observer?: EngineSessionObserver;
    onClose: (session: CodexWorkerSession) => void;
  }) {
    this.#options = options.options;
    this.#transport = options.transport;
    this.#observer = options.observer;
    this.#onClose = options.onClose;
    this.#unsubscribe = this.#transport.onTermination?.((error) => {
      this.#transportFailure = error;
      this.#noteLost(error);
    });
  }

  beginTurn(prompt: string, turn: EngineSessionTurn): EngineInvocation {
    /** Whether the thread holds this turn's prompt. */
    let promptRecorded = false;
    return {
      runAttempt: (context) =>
        this.#runTurnAttempt(prompt, turn.schema, context, promptRecorded, () => { promptRecorded = true; })
    };
  }

  async #runTurnAttempt(
    prompt: string,
    schema: JsonSchema | undefined,
    context: EngineAttemptContext,
    promptRecorded: boolean,
    onPromptRecorded: () => void
  ): Promise<EngineAttemptResult> {
    if (this.#lost !== null) return this.#lostResult();
    if (this.#closed) throw new EngineShutdownError("codex");
    const threadId = await this.#ensureThread();
    if (this.#lost !== null) return this.#lostResult();
    if (this.#closed) throw new EngineShutdownError("codex");
    // Where the thread holds the prompt, a correction names only the failure:
    // restating the prompt would spend cache re-reading what the thread knows.
    // An attempt can also fail before the prompt gets there — the thread did
    // not open, or Codex refused the turn — and the failure alone would then
    // reach a worker never told its task.
    const message = promptRecorded && context.previousFailure !== undefined
      ? inSessionCorrection(context.previousFailure)
      : promptWithFailureFeedback(prompt, context.previousFailure);
    return this.#onHeldThread(() => this.#transport.runTurn(threadId, message, {
      onPromptRecorded,
      ...(schema !== undefined ? { schema: normaliseForCodexOutputSchema(schema) } : {}),
      ...(this.#options.model !== undefined ? { model: this.#options.model } : {}),
      ...this.#turnOptions(context)
    }));
  }

  compact(): EngineInvocation {
    return {
      runAttempt: async (context) => {
        if (this.#lost !== null) return this.#lostResult();
        if (this.#closed) throw new EngineShutdownError("codex");
        const threadId = this.#threadId;
        if (threadId === null || this.#transport.compactThread === undefined) {
          return compactionNotMade(threadId === null
            ? "the session's Codex thread was never opened, so there is no conversation to compact"
            : "the run's Codex transport cannot ask for a compaction");
        }
        let compacted = false;
        const result = await this.#onHeldThread(() => this.#transport.compactThread!(threadId, this.#turnOptions({
          ...context,
          onCompacted: (compaction) => {
            compacted = true;
            context.onCompacted?.(compaction);
          }
        })));
        if (compacted || result.attemptFailure !== undefined) return result;
        return { ...result, attemptFailure: compactionNotMade("Codex ended the compaction without reporting the context compacted").attemptFailure! };
      }
    };
  }

  /** What every turn on the thread runs with, whatever began it. */
  #turnOptions(context: EngineAttemptContext): TurnStartOptions & TurnProgressObserver {
    return {
      ...(this.#options.timeoutMs !== undefined ? { timeoutMs: this.#options.timeoutMs } : {}),
      ...codexProgressObservers(context),
      ...(context.onTranscriptEvent !== undefined ? { onTranscriptEvent: context.onTranscriptEvent } : {}),
      ...(context.onTranscriptPath !== undefined ? { onTranscriptPath: context.onTranscriptPath } : {})
    };
  }

  /** Runs a turn on the thread, and settles one the app-server's death ended as the session's loss. */
  async #onHeldThread(run: () => Promise<TurnResult>): Promise<EngineAttemptResult> {
    try {
      return await run();
    } catch (error) {
      if (!this.#closed && error instanceof AppServerExitedError) {
        this.#transportFailure ??= error;
        this.#noteLost(error);
        return this.#lostResult(error);
      }
      throw error;
    }
  }

  #noteLost(error: Error): void {
    // Until thread/start succeeds there is no held worker to lose: startup
    // and thread-open refusals keep their ordinary availability handling.
    if (this.#closed || this.#threadId === null || this.#lost !== null) return;
    this.#lost = { nativeSession: this.#threadId, reason: error.message, observedAt: Date.now() };
    try { this.#observer?.onLost(this.#lost); }
    catch { /* Observability cannot fail a turn or another session's notice. */ }
  }

  #lostResult(error: unknown = this.#transportFailure): EngineAttemptResult {
    const text = partialWorkerTextOf(error) ?? "";
    const transcript = partialTranscriptOf(error);
    const exit = workerExitStatusOf(error);
    return {
      text, deltaText: text, durationMs: null, firstDeltaMs: firstDeltaMsOf(error),
      items: {}, tokenUsageEvents: [],
      attemptFailure: { kind: "session-lost", message: this.#lost!.reason },
      ...(transcript === null ? {} : { transcripts: [transcript] }),
      ...(exit === null ? {} : { workerExit: exit })
    };
  }

  /**
   * Single-flight thread open, not failure-memoised: a failed open leaves
   * the session threadless so the bounded retry (or the next turn) may try
   * again — memoising the failure would terminalise a whole session on one
   * transient spawn error.
   */
  #ensureThread(): Promise<string> {
    if (this.#threadId !== null) {
      return Promise.resolve(this.#threadId);
    }
    this.#opening ??= (async () => {
      try {
        const prompted = this.#options.compaction?.prompt !== undefined;
        let provider: string | null = null;
        const threadId = await openCodexThread(this.#transport, this.#options, this.#options.cwd,
          prompted ? (id) => { provider = id; } : undefined);
        if (prompted) await this.#judgeCompactionPrompt(provider);
        this.#threadId = threadId;
        if (this.#transportFailure !== undefined) this.#noteLost(this.#transportFailure);
        return threadId;
      } finally {
        this.#opening = null;
      }
    })();
    return this.#opening;
  }

  /**
   * Says where the session's compaction prompt goes unused on the provider
   * its thread opened on. Read once the thread is open, as Codex takes a
   * project's configuration only then.
   */
  async #judgeCompactionPrompt(id: string | null): Promise<void> {
    try {
      const provider = id === null ? null : await this.#transport.readModelProvider?.(id, this.#options.cwd) ?? null;
      const unused = unusedCompactionPrompt(provider);
      if (unused !== null) this.#observer?.onCompactionUnavailable?.("prompt", unused);
    } catch (error) {
      this.#observer?.onCompactionUnavailable?.("prompt",
        `whether Codex uses the prompt is not known, as its configuration could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async close(): Promise<void> {
    // An app-server thread needs no per-thread teardown: it is server-side
    // state that dies with the shared transport, which the adapter owns.
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe?.();
    this.#onClose(this);
  }
}

/** The compaction settings as Codex's own configuration names them. */
function codexCompactionOverlay({ atTokens, prompt }: CompactionSettings = {}): Record<string, unknown> {
  return {
    // An operator's own scope can have the limit count only what follows the thread's opening context.
    ...(atTokens !== undefined ? { model_auto_compact_token_limit: atTokens, model_auto_compact_token_limit_scope: "total" } : {}),
    ...(prompt !== undefined ? { compact_prompt: prompt } : {})
  };
}

interface CodexEngineInvocationOptions {
  prompt: string;
  options: EngineTurnOptions;
  transport: RuntimeTransport;
}

class CodexEngineInvocation implements EngineInvocation {
  #prompt: string;
  #options: EngineTurnOptions;
  #transport: RuntimeTransport;

  constructor(options: CodexEngineInvocationOptions) {
    this.#prompt = options.prompt;
    this.#options = options.options;
    this.#transport = options.transport;
  }

  async runAttempt(context: EngineAttemptContext): Promise<TurnResult> {
    // Codex retries open a fresh thread, so the correction rides the prompt —
    // the same degraded-correction shape the opencode engine uses.
    const prompt = promptWithFailureFeedback(this.#prompt, context.previousFailure);
    return this.#runTurnInCwd(prompt, this.#options.cwd, context);
  }

  async #runTurnInCwd(
    prompt: string,
    cwd: string | undefined,
    context: EngineAttemptContext
  ): Promise<TurnResult> {
    const threadId = await openCodexThread(this.#transport, this.#options, cwd);

    return this.#transport.runTurn(threadId, prompt, {
      ...(this.#options.timeoutMs !== undefined ? { timeoutMs: this.#options.timeoutMs } : {}),
      ...(this.#options.schema !== undefined ? { schema: normaliseForCodexOutputSchema(this.#options.schema) } : {}),
      ...(this.#options.model !== undefined ? { model: this.#options.model } : {}),
      ...codexProgressObservers(context),
      ...(context.onTranscriptEvent !== undefined ? { onTranscriptEvent: context.onTranscriptEvent } : {}),
      ...(context.onTranscriptPath !== undefined ? { onTranscriptPath: context.onTranscriptPath } : {})
    });
  }

}

/** Preserve observer fields through RuntimeTransport's narrower public option type. */
function codexProgressObservers(context: EngineAttemptContext): TurnProgressObserver & {
  onFirstOutput?: () => void;
} {
  return {
    ...(context.onLiveEvidence !== undefined ? { onFirstOutput: context.onLiveEvidence } : {}),
    ...(context.onOutput !== undefined ? { onOutput: context.onOutput } : {}),
    ...(context.onIdentity !== undefined ? { onIdentity: context.onIdentity } : {}),
    ...(context.onUsage !== undefined ? { onUsage: context.onUsage } : {}),
    ...(context.onContext !== undefined ? { onContext: context.onContext } : {}),
    ...(context.onCompacted !== undefined ? { onCompacted: context.onCompacted } : {})
  };
}

export interface ClaudeEngineAdapterOptions {
  /** Defaults to the fixed per-engine cap (12; see concurrency-defaults). */
  concurrency?: number;
  /** Base working directory workers are dispatched from. Defaults to `process.cwd()`. */
  cwd?: string;
  /**
   * Injectable for tests; defaults to the real `claude`/`tmux` control
   * plane. The adapter owns the control plane it is given and closes it
   * when the adapter closes.
   */
  controlPlane?: ClaudeControlPlane;
  /** Routes best-effort transcript-derived token usage into the runtime budget recorder. */
  onEvent?: (event: RuntimeEvent) => void;
  config?: ClaudeEngineConfig;
}

const CLAUDE_STRIP_ROUTE =
  "permissions.deny in the per-dispatch settings file, derived from the served Claude Code's live tool surface";

export class ClaudeEngineAdapter implements EngineAdapter {
  readonly name = "claude" satisfies EngineName;
  readonly concurrency: number;
  /**
   * The route only. Which tools a strip denies is settled per dispatch by
   * `prepareStrip` from the served Claude Code's live tool surface, and the
   * record's detail is replaced by that preparation's.
   */
  readonly capabilities: EngineCapabilityTable = {
    skills: { route: "config", detail: CLAUDE_STRIP_ROUTE },
    agents: { route: "config", detail: CLAUDE_STRIP_ROUTE }
  };

  /** Safe mode preserves native tools, authentication and permissions while disabling custom context. */
  readonly leanStart: LeanStartSupport = {
    route: "config",
    detail: "claude --bg --safe-mode disables custom instructions (including project instructions), installed skills, plugins, hooks and configured MCP servers; native tools and skills, authentication, permissions and per-dispatch settings remain enabled"
  };

  /** Claude Code takes all of it, though from a session's own start it can turn out not to run the hook its prompt goes through. */
  readonly compactionGaps: CompactionGaps = {};

  #scheduler: Scheduler;
  #cwd: string;
  #controlPlane: ClaudeControlPlane;
  #onEvent: ((event: RuntimeEvent) => void) | undefined;
  #config: ClaudeEngineConfig | undefined;
  #activeInvocations = new Set<ClaudeEngineInvocation>();
  #strips: ClaudeStripPreparer;
  #closed = false;

  constructor(options: ClaudeEngineAdapterOptions = {}) {
    this.concurrency = options.concurrency ?? defaultClaudeConcurrency();
    this.#scheduler = new Scheduler(this.concurrency);
    this.#cwd = options.cwd ?? process.cwd();
    this.#controlPlane = options.controlPlane ?? new ClaudeCliControlPlane();
    this.#onEvent = options.onEvent;
    this.#config = options.config;
    this.#strips = new ClaudeStripPreparer({
      probe: this.#controlPlane.probeToolSurface?.bind(this.#controlPlane)
    });
  }

  schedule<T>(task: () => Promise<T>): Promise<T> {
    return this.#scheduler.schedule(task);
  }

  prepareStrip(strip: readonly StrippableCapability[], context: StripPreparationContext): Promise<PreparedStrip> {
    return this.#strips.prepare({ strip, ...context });
  }

  async effortReport(model: string | undefined): Promise<EngineEffortReport> {
    return this.effortReportAhead(model);
  }

  effortReportAhead(model: string | undefined): EngineEffortReport {
    return { identity: model ?? null, levels: Object.fromEntries(CLAUDE_NATIVE_EFFORT_LEVELS.map((level) => [level, level])) };
  }

  createInvocation(prompt: string, options: EngineTurnOptions): EngineInvocation {
    if (this.#closed) {
      // A worker already past the scheduler when close() ran must not
      // register into a set nothing will ever cancel again.
      throw new EngineShutdownError(this.name);
    }
    // The runtime resolves the canonical level before adapter creation.
    // Only a supported native value may reach the CLI. The run record's
    // `resolved_effort` is not this value: it is the level the CLI's own
    // transcript reports serving (claude-transcript's `effortSince`).
    const effort = claudeNativeEffort(options.effort);
    const invocation = new ClaudeEngineInvocation({
      prompt,
      cwd: options.cwd ?? this.#cwd,
      options: effort === undefined ? options : { ...options, effort },
      controlPlane: this.#controlPlane,
      ...(this.#onEvent !== undefined ? { onEvent: this.#onEvent } : {}),
      ...(this.#config !== undefined ? { config: this.#config } : {}),
      onVersion: (version) => this.#strips.retainVersion(version),
      onClose: (closed) => this.#activeInvocations.delete(closed)
    });
    this.#activeInvocations.add(invocation);
    return invocation;
  }

  createSession(options: EngineTurnOptions, observer?: EngineSessionObserver): EngineWorkerSession {
    if (this.#closed) {
      throw new EngineShutdownError(this.name);
    }
    // Validate the resolved native level once when creating the session.
    const effort = claudeNativeEffort(options.effort);
    // A session is the invocation generalised across turns: same dispatch,
    // valve, and collection machinery, registered for cancellation like any
    // one-shot invocation so adapter close() tears held workers down too.
    const session = new ClaudeEngineInvocation({
      prompt: "",
      cwd: options.cwd ?? this.#cwd,
      options: effort === undefined ? options : { ...options, effort },
      multiTurn: true,
      ...(observer === undefined ? {} : { sessionObserver: observer }),
      controlPlane: this.#controlPlane,
      ...(this.#onEvent !== undefined ? { onEvent: this.#onEvent } : {}),
      ...(this.#config !== undefined ? { config: this.#config } : {}),
      onVersion: (version) => this.#strips.retainVersion(version),
      onClose: (closed) => this.#activeInvocations.delete(closed)
    });
    this.#activeInvocations.add(session);
    return session;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#scheduler.close(new EngineShutdownError(this.name));
    this.#strips.close();
    // Beside the workers' own teardown, not after it: an invocation's close
    // can wait on an attempt that is itself waiting on a dispatch, and only
    // the control plane's close cancels that dispatch.
    await Promise.allSettled([
      ...[...this.#activeInvocations].map((invocation) => invocation.close()),
      this.#controlPlane.close()
    ]);
  }
}

export interface OpenCodeEngineAdapterOptions {
  /** Defaults to 2: opencode providers have independent rate and resource limits. */
  concurrency?: number;
  /** Base working directory workers are dispatched from. Defaults to `process.cwd()`. */
  cwd?: string;
  /** CLI binary. Defaults to `opencode`; tests can inject a runner instead. */
  bin?: string;
  runner?: OpenCodeRunner;
  modelRegistry?: OpenCodeModelRegistry;
  /** Routes opencode token usage into the runtime budget recorder. */
  onEvent?: (event: RuntimeEvent) => void;
}

export class OpenCodeEngineAdapter implements EngineAdapter {
  readonly name = "opencode" satisfies EngineName;
  readonly concurrency: number;
  readonly capabilities: EngineCapabilityTable = {
    skills: { route: "config", detail: "opencode's skill permission is denied" },
    agents: { route: "config", detail: "opencode's permissions for its agent tools are denied" }
  };

  readonly leanStart: LeanStartSupport = {
    route: "config",
    detail: "isolated opencode configuration with provider settings and permissions"
  };

  /** opencode takes all of it, on either release. */
  readonly compactionGaps: CompactionGaps = {};

  #scheduler: Scheduler;
  #cwd: string;
  #runner: OpenCodeRunner;
  #modelRegistry: OpenCodeModelRegistry;
  #onEvent: ((event: RuntimeEvent) => void) | undefined;
  #active = new Set<OpenCodeEngineInvocation | OpenCodeWorkerSession>();
  #closed = false;

  constructor(options: OpenCodeEngineAdapterOptions = {}) {
    this.concurrency = options.concurrency ?? defaultOpenCodeConcurrency();
    this.#scheduler = new Scheduler(this.concurrency);
    this.#cwd = options.cwd ?? process.cwd();
    this.#runner = options.runner ?? new OpenCodeCliRunner(options.bin);
    this.#modelRegistry = options.modelRegistry ?? defaultOpenCodeModelRegistry;
    this.#onEvent = options.onEvent;
  }

  /**
   * The registry this adapter dispatches against — exposed so load-time
   * validation consults the same registry, never a parallel resolution of
   * the module default that an injected registry would silently disagree
   * with (rejecting before the body a model the runtime would run).
   */
  get modelRegistry(): OpenCodeModelRegistry {
    return this.#modelRegistry;
  }

  schedule<T>(task: () => Promise<T>): Promise<T> {
    return this.#scheduler.schedule(task);
  }

  modelIdentity(model: string): string | undefined {
    const routed = this.#modelRegistry.get(model)?.providerModel;
    return routed?.split("/").at(-1);
  }

  async effortReport(model: string | undefined): Promise<EngineEffortReport | null> {
    return model === undefined ? null : this.effortReportAhead(model);
  }

  effortReportAhead(model: string): EngineEffortReport | null {
    const entry = this.#modelRegistry.get(model);
    if (entry === undefined) return null;
    const levels = Object.fromEntries(entry.variants.filter(isCanonicalEffort).map((level) => [level, level]));
    return { identity: this.modelIdentity(model) ?? null, levels: Object.keys(levels).length === 0 ? null : levels };
  }

  createInvocation(prompt: string, options: EngineTurnOptions): EngineInvocation {
    if (this.#closed) {
      // A worker already past the scheduler when close() ran must not
      // register into a set nothing will ever cancel again.
      throw new EngineShutdownError(this.name);
    }
    const invocation = new OpenCodeEngineInvocation({
      prompt,
      ...this.#worker(options),
      onClose: (closed) => this.#active.delete(closed)
    });
    this.#active.add(invocation);
    return invocation;
  }

  createSession(options: EngineTurnOptions, observer: EngineSessionObserver): EngineWorkerSession {
    if (this.#closed) throw new EngineShutdownError(this.name);
    const session = new OpenCodeWorkerSession({
      ...this.#worker(options),
      observer,
      onClose: (closed) => this.#active.delete(closed)
    });
    this.#active.add(session);
    return session;
  }

  /** What a one-shot and a held worker are started with alike, once the model and its effort are judged. */
  #worker(options: EngineTurnOptions) {
    if (options.model === undefined) {
      throw new OpenCodeModelRequiredError(this.#modelRegistry);
    }
    const model = requireRegisteredOpenCodeModel(options.model, this.#modelRegistry);
    // Only a model-backed resolution can override the registry's variants.
    // Pass-through has no served-level source, so the registry must judge
    // it too: opencode 1 silently forwards unknown variants to the provider.
    const resolution = options.effortResolution;
    const modelBackedEffort = resolution !== undefined && resolution.served !== null &&
      resolution.dispatched === options.effort;
    if (options.effort !== undefined && (options.effort === "ultra" || !modelBackedEffort)) {
      assertDeclaredOpenCodeVariant(model, options.effort);
    }
    return {
      cwd: options.cwd ?? this.#cwd,
      providerModel: model.providerModel,
      modelKey: model.key,
      options,
      runner: this.#runner,
      ...(this.#onEvent !== undefined ? { onEvent: this.#onEvent } : {})
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#scheduler.close(new EngineShutdownError(this.name));
    await Promise.allSettled([...this.#active].map((worker) => worker.close()));
  }
}

export interface CreateDefaultEngineRegistryOptions {
  cwd: string;
  codexBin: string;
  openCodeBin?: string;
  zcodeBin?: string;
  requestTimeoutMs: number;
  retryPromiseSilenceTimeoutMs?: number;
  firstOutputTimeoutMs?: number;
  startupHandshakeTimeoutMs: number;
  clientName: string;
  clientVersion: string;
  concurrencyCaps?: EngineConcurrencyCaps;
  workerEnvironment?: EngineWorkerEnvironment;
  openCodeModels?: readonly OpenCodeModelRegistryEntry[];
  openCodeModelSource?: OpenCodeModelSource;
  /**
   * The run's resolved hold scope (null for the shared scope), handed to the
   * Claude control plane for delivery to every worker session. Omitted, the
   * control plane resolves the scope its own environment names.
   */
  holdScope?: string | null;
  /**
   * The scope manager the engines place and launch processes through.
   * Omitted, the machine's own is built here — the systemd one where a
   * user manager answers, the fallback otherwise — and the registry owns
   * its close.
   */
  workerScopes?: WorkerScopes;
  workerScope?: WorkerScopeGrouping;
  onEvent: (event: RuntimeEvent) => void;
  onClaudeEvent: (event: RuntimeEvent) => void;
  onOpenCodeEvent: (event: RuntimeEvent) => void;
  onAgyEvent: (event: RuntimeEvent) => void;
  onZCodeEvent: (event: RuntimeEvent) => void;
}

export async function createDefaultEngineRegistry(
  options: CreateDefaultEngineRegistryOptions
): Promise<EngineRegistry> {
  // The one I/O here is the scope manager's probe of the systemd user
  // manager; the engines themselves stay lazy. The app-server spawns when
  // the first worker names Codex, so a run needs only the engines its
  // script actually uses (no engine is privileged).
  const grouping = parseWorkerScopeGrouping(options.workerScope ?? "worker", "workerScope");
  const ownsScopes = options.workerScopes === undefined;
  const workerScopes = options.workerScopes ?? (await createWorkerScopes({ label: `${process.pid}-${randomUUID()}` }));
  // The run's contained commands: an engine whose workers run a command of
  // their own starts it through this. It is the run's whoever owns the
  // scope manager, so the registry always closes it.
  const workerCommands = new CommandContainment(workerScopes, { grouping });
  const transport = new LazyCodexAppServerTransport({
    cwd: options.cwd,
    codexBin: options.codexBin,
    scopes: workerScopes,
    scopeGroup: grouping === "run" ? RUN_SCOPE_GROUP : "codex",
    ...(options.workerEnvironment?.codex !== undefined ? { workerEnv: options.workerEnvironment.codex } : {}),
    requestTimeoutMs: options.requestTimeoutMs,
    ...(options.retryPromiseSilenceTimeoutMs !== undefined
      ? { retryPromiseSilenceTimeoutMs: options.retryPromiseSilenceTimeoutMs }
      : {}),
    ...(options.firstOutputTimeoutMs !== undefined ? { firstOutputTimeoutMs: options.firstOutputTimeoutMs } : {}),
    startupHandshakeTimeoutMs: options.startupHandshakeTimeoutMs,
    clientName: options.clientName,
    clientVersion: options.clientVersion,
    onEvent: options.onEvent
  });

  return new EngineRegistry(
    [
      new CodexEngineAdapter({
        transport,
        concurrency: options.concurrencyCaps?.codex ?? defaultCodexConcurrency()
      }),
      new ClaudeEngineAdapter({
        cwd: options.cwd,
        controlPlane: new ClaudeCliControlPlane({
          ...(options.workerEnvironment?.claude !== undefined ? { workerEnv: options.workerEnvironment.claude } : {}),
          ...(options.holdScope !== undefined ? { holdScope: options.holdScope } : {}),
          scopes: workerScopes,
          workerScope: grouping,
          ...(options.onClaudeEvent !== undefined ? { onEvent: options.onClaudeEvent } : {})
        }),
        ...(options.concurrencyCaps?.claude !== undefined ? { concurrency: options.concurrencyCaps.claude } : {}),
        // Claude deliberately emits the same usage event shape as Codex. Keep the
        // adapter sink labelled so accounting never has to infer engine from payload.
        onEvent: options.onClaudeEvent
      }),
      new OpenCodeEngineAdapter({
        cwd: options.cwd,
        ...(options.openCodeBin !== undefined ? { bin: options.openCodeBin } : {}),
        runner: new OpenCodeCliRunner(options.openCodeBin, {
          commands: workerCommands,
          ...(options.workerEnvironment?.opencode !== undefined ? { workerEnv: options.workerEnvironment.opencode } : {}),
          ...(options.retryPromiseSilenceTimeoutMs !== undefined
            ? { retryPromiseSilenceTimeoutMs: options.retryPromiseSilenceTimeoutMs }
            : {})
        }),
        ...(options.concurrencyCaps?.opencode !== undefined ? { concurrency: options.concurrencyCaps.opencode } : {}),
        ...(options.openCodeModels !== undefined || options.openCodeModelSource !== undefined
          ? { modelRegistry: createOpenCodeModelRegistry(options.openCodeModels ?? [], options.openCodeModelSource) }
          : {}),
        onEvent: options.onOpenCodeEvent
      }),
      new AgyEngineAdapter({
        cwd: options.cwd,
        commands: workerCommands,
        clientInfo: { name: options.clientName, version: options.clientVersion },
        requestTimeoutMs: options.requestTimeoutMs,
        ...(options.workerEnvironment?.agy !== undefined ? { workerEnv: options.workerEnvironment.agy } : {}),
        ...(options.concurrencyCaps?.agy !== undefined ? { concurrency: options.concurrencyCaps.agy } : {}),
        onEvent: options.onAgyEvent
      }),
      new ZCodeEngineAdapter({
        cwd: options.cwd,
        runner: new ZCodeCliRunner(options.zcodeBin, {
          commands: workerCommands,
          ...(options.workerEnvironment?.zcode !== undefined ? { workerEnv: options.workerEnvironment.zcode } : {})
        }),
        ...(options.concurrencyCaps?.zcode !== undefined ? { concurrency: options.concurrencyCaps.zcode } : {}),
        onEvent: options.onZCodeEvent
      })
    ],
    // Commands before scopes: a command's scope is one of the manager's, and
    // the manager's close would report a survivor by unit alone, where the
    // containment names the command and judges how it was stopped.
    [workerCommands, ...(ownsScopes ? [workerScopes] : [])],
    // The Codex app-server is shared and starts in the run base; Claude,
    // opencode, agy and zcode launch a process in each invocation's placement.
    (engine, cwd) => engineResourceRequirements(engine, options.workerEnvironment?.[engine], engine === "codex" ? options.cwd : cwd)
  );
}

/**
 * Opens the thread a Codex attempt runs on: the strip overlay first, then
 * `thread/start`, then the check that an `agents` strip took effect, which
 * refuses the thread before any turn. The thread carries the worker's
 * standing instructions, so no turn's prompt repeats them. The overlay is
 * sent only when this dispatch strips: an unstripped worker keeps whatever
 * default tool surface the machine's own config.toml gives it (stripping is
 * opt-in in both directions — a strip removes nothing unasked, and its
 * absence grants nothing the machine had turned off).
 *
 * A substrate that never started or is already gone when asked — the
 * handshake timed out, the process exited or failed to spawn — is a
 * substrate refusal: no worker existed for this attempt, so it is raised as
 * `CodexSubstrateRefusedError` (pre-spawn) with the app-server's exit
 * evidence carried across. A `thread/start` the running server rejected is
 * the server answering and passes through as the attempt's own failure.
 *
 * The requested model and effort both ride the thread: `thread/start`'s
 * answer reports the model and reasoning effort the thread runs at, and
 * that answer is what the record's `resolved_model` / `resolved_effort`
 * carry (`ThreadStartOptions.effort`). Neither is re-sent on the turn.
 */
function openCodexThread(
  transport: RuntimeTransport,
  options: CodexThreadOptions,
  cwd: string | undefined,
  onModelProvider?: (provider: string) => void
): Promise<string> {
  // No turn is sent here, so whatever fails, nothing was spent.
  return untilDispatched(() => startCodexThread(transport, options, cwd, onModelProvider));
}

type CodexThreadOptions = Pick<EngineTurnOptions, "strip" | "model" | "effort" | "compaction">;

async function startCodexThread(
  transport: RuntimeTransport,
  options: CodexThreadOptions,
  cwd: string | undefined,
  onModelProvider: ((provider: string) => void) | undefined
): Promise<string> {
  try {
    const threadConfig = { ...codexCompactionOverlay(options.compaction), ...await codexStripOverlay(options.strip, transport, cwd) };
    const threadId = await transport.openThread({
      standingInstructions: WORKER_STANDING_INSTRUCTIONS,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.effort !== undefined ? { effort: options.effort } : {}),
      ...(Object.keys(threadConfig).length > 0 ? { threadConfig } : {}),
      ...(onModelProvider !== undefined ? { onModelProvider } : {})
    });
    await requireAgentToolsWithheld(options.strip, transport, threadId, cwd);
    return threadId;
  } catch (error) {
    if (error instanceof AppServerStartupTimeoutError || error instanceof AppServerExitedError) {
      // The refusal is what the run fails on, so it carries the cause as the
      // failure notice would have presented it — how the server died and its
      // last stderr, control-stripped — not just the class's one-liner.
      const refused = new CodexSubstrateRefusedError(cwd, error, presentOperationalError(error) ?? error.message);
      const exit = workerExitStatusOf(error);
      throw exit === null ? refused : attachWorkerExitStatus(refused, exit);
    }
    throw error;
  }
}

function promptWithFailureFeedback(prompt: string, failure: PreviousAttemptFailure | undefined): string {
  const notice = previousFailureNotice(failure);
  return notice === null ? prompt : `${prompt}\n\n${notice}`;
}

export {
  defaultAgyConcurrency,
  defaultClaudeConcurrency,
  defaultCodexConcurrency,
  defaultOpenCodeConcurrency,
  defaultZCodeConcurrency
} from "./concurrency-defaults.js";
