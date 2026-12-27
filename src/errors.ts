import type { EffortBounds } from "./effort-resolution.js";
import type { EngineAttemptResult } from "./engines.js";
import type { OpenCodeModelRegistry } from "./opencode-model-registry.js";
import type { EngineTranscriptArtifact } from "./types.js";
import type { IsolatedWorktree } from "./worktree-isolation.js";

export class EnsembleError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/**
 * The exempt pre-spawn author-error family. The combinators deliberately
 * collapse runtime worker failures to `null`, but any rejection the runtime
 * raises *before a worker spawns* — from any hook — propagates out of
 * `parallel()`/`pipeline()` and fails the run: a fan-out of
 * identically-invalid calls would otherwise return an array of nulls that
 * `.filter(Boolean)` turns into a silent empty success with no worker ever
 * run. Met after an earlier attempt of the same call had a worker, a member
 * is that attempt's failure instead, and the call resolves as a value. The
 * membership is a criterion — any rejection raised before a worker
 * spawns — not a closed list: a new pre-spawn rejection joins by extending
 * this class, and the combinators and the CLI's clean-line rendering pick it
 * up with no further change.
 */
export class PreSpawnAuthorError extends EnsembleError {}

/** A workflow-authored agent option that the runtime cannot honour. */
export class AgentOptionRejectedError extends PreSpawnAuthorError {}

/** An agent prompt that cannot be meaningfully sent to a worker. */
export class AgentPromptRejectedError extends PreSpawnAuthorError {}

/**
 * A per-call working directory that cannot be used for worker placement.
 * This is pre-spawn: accepting it would let the engine substitute an
 * unspecified directory while the run record claims the requested one.
 */
export class AgentCwdRejectedError extends PreSpawnAuthorError {}

/**
 * A workflow script path that cannot be read — missing, a directory, or
 * unreadable. Pre-spawn by construction: the script's source is the first
 * thing a run needs, so nothing has been dispatched when the read fails,
 * and the author's fix is the path itself — the message names it and what
 * the filesystem said, never a raw errno stack.
 */
export class WorkflowScriptReadError extends PreSpawnAuthorError {}

/**
 * A hold the runtime cannot raise: malformed options, or a raise after the
 * run began closing. Pre-spawn in the family's sense — nothing was asked of
 * anyone, and the author's fix is the call itself.
 */
export class HoldRejectedError extends PreSpawnAuthorError {}

/**
 * A tally the runtime cannot record: a blank name or a value that is
 * not a finite number. Pre-spawn in the family's sense — the author's own
 * call is what is wrong, and a fan-out that recorded an unusable tally
 * must fail rather than archive a count that means nothing.
 */
export class TallyRejectedError extends PreSpawnAuthorError {}

/**
 * An engine's substrate refused the dispatch before any worker existed —
 * Claude Code declining to start a background session, a daemon that will
 * not come up. Pre-spawn by the family's criterion — a substrate that exits
 * or refuses before the worker exists is a rejection raised before a worker
 * spawns — though the remedy is the launch environment's rather than the
 * script's. The runtime records the refused dispatch with its availability
 * class and advances the call's fallback chain where an entry remains. With
 * none, the call's earlier attempts decide. A call that has had no worker
 * spends no attempt, and the refusal propagates — through the combinators,
 * out of the run — so a fan-out whose every call meets the same refusal
 * cannot end `complete` with an array of nulls and no worker ever run. A
 * call, or a held session, that has had a worker is owed a value: the
 * refusal spends an attempt, kept on the agent's record, and is retried
 * within the bound. Where no later attempt answers, the call resolves
 * `null`, and the failure notice on stderr and the sentinel's count of
 * failed workers show it. Members name the substrate that refused.
 */
export class SubstrateRefusedError extends PreSpawnAuthorError {}

/**
 * An optional per-hold timeout expired with no accepted answer. An
 * operational bound, not an authoring mistake — deliberately outside the
 * pre-spawn family (like WorkflowTimeoutError), rendered as one clean line;
 * a script that treats expiry as an outcome catches it.
 */
export class HoldTimeoutError extends EnsembleError {
  constructor(holdId: string, timeoutAt: string) {
    super(`hold ${holdId} timed out unanswered${timeoutAt.length > 0 ? ` at ${timeoutAt}` : ""}`);
  }
}

/**
 * A multi-turn worker session requested on an engine that does not hold
 * sessions open across turns. Pre-spawn by the options invariant: an engine
 * without `createSession` must throw before any worker spawns rather than
 * silently dispatch a fresh session per send. Every engine Ensemble ships
 * holds sessions, so this reaches a library caller's own adapter alone.
 */
export class MultiTurnUnsupportedError extends AgentOptionRejectedError {
  constructor(engine: string) {
    super(
      `engine '${engine}' does not support multi-turn worker sessions — ` +
        "create the session on an engine that does, or use one-shot agent() calls"
    );
  }
}

/**
 * A send on a worker session that has already been closed (explicitly, or by
 * the run ending). Pre-spawn: nothing was dispatched, and the author's fix
 * is the call ordering.
 */
export class SessionClosedError extends PreSpawnAuthorError {
  constructor() {
    super("this worker session is closed; create a new session to continue");
  }
}

/**
 * A send on a worker session whose previous turn has not settled. A session
 * is one conversation: turns are strictly sequential, and overlapping sends
 * would interleave prompts into one transcript with no defined attribution.
 * Pre-spawn: the second send is rejected before anything is dispatched.
 */
export class SessionBusyError extends PreSpawnAuthorError {
  constructor() {
    super("this worker session is mid-turn; await the previous send() before sending again");
  }
}

/**
 * Terminalisation invariant: whatever ends a turn, the text the worker had
 * produced travels with the failure instead of dying with the turn state.
 * The carrier is a plain property so any error class can carry it without
 * changing its hierarchy; attachment never overwrites an earlier value, so
 * the text closest to the turn wins over a later re-wrap.
 */
interface PartialWorkerTextCarrier {
  partialWorkerText?: string;
}

export function attachPartialWorkerText<T extends Error>(error: T, text: string): T {
  const carrier = error as T & PartialWorkerTextCarrier;
  if (text.length > 0 && carrier.partialWorkerText === undefined) {
    carrier.partialWorkerText = text;
  }
  return error;
}

export function partialWorkerTextOf(error: unknown): string | null {
  if (error instanceof Error) {
    const text = (error as PartialWorkerTextCarrier).partialWorkerText;
    if (typeof text === "string" && text.length > 0) {
      return text;
    }
  }
  return null;
}

/** The transcript observed by a turn that ended before completion. */
interface PartialTranscriptCarrier {
  partialTranscript?: EngineTranscriptArtifact;
}

export function attachPartialTranscript<T extends Error>(error: T, transcript: EngineTranscriptArtifact): T {
  const carrier = error as T & PartialTranscriptCarrier;
  if (carrier.partialTranscript === undefined) {
    carrier.partialTranscript = transcript;
  }
  return error;
}

export function partialTranscriptOf(error: unknown): EngineTranscriptArtifact | null {
  return error instanceof Error ? (error as PartialTranscriptCarrier).partialTranscript ?? null : null;
}

/** First answer delta timing observed before a failed turn was discarded. */
interface FirstDeltaMsCarrier {
  firstDeltaMs?: number;
}

export function attachFirstDeltaMs<T extends Error>(error: T, firstDeltaMs: number): T {
  const carrier = error as T & FirstDeltaMsCarrier;
  if (carrier.firstDeltaMs === undefined) {
    carrier.firstDeltaMs = firstDeltaMs;
  }
  return error;
}

export function firstDeltaMsOf(error: unknown): number | null {
  return error instanceof Error ? (error as FirstDeltaMsCarrier).firstDeltaMs ?? null : null;
}

/**
 * A thrown terminal interruption keeps the turn result the engine had already
 * assembled. The shared retry loop still receives the same rejection; the
 * recorder alone reads these established result fields for its failed attempt.
 */
interface FailedTurnResultCarrier {
  failedTurnResult?: EngineAttemptResult;
}

export function attachFailedTurnResult<T extends Error>(error: T, result: EngineAttemptResult): T {
  const carrier = error as T & FailedTurnResultCarrier;
  if (carrier.failedTurnResult === undefined) {
    carrier.failedTurnResult = result;
  }
  return error;
}

export function failedTurnResultOf(error: unknown): EngineAttemptResult | null {
  if (error instanceof Error) {
    return (error as FailedTurnResultCarrier).failedTurnResult ?? null;
  }
  return null;
}

/**
 * The app-server's own account of a failed request or notification. This is
 * deliberately a sibling evidence carrier, not an extension of the partial
 * worker-text carrier: engine diagnostics and worker output are different
 * facts with different producers.
 */
export interface AppServerDiagnostic {
  code: number | string | null;
  /** The provider's HTTP status Codex forwarded with a turn's error, or null when it forwarded none. */
  httpStatusCode: number | null;
  message: string;
  payload: string;
}

interface AppServerDiagnosticCarrier {
  appServerDiagnostic?: AppServerDiagnostic;
}

export function attachAppServerDiagnostic<T extends Error>(error: T, diagnostic: AppServerDiagnostic): T {
  const carrier = error as T & AppServerDiagnosticCarrier;
  if (carrier.appServerDiagnostic === undefined) {
    carrier.appServerDiagnostic = diagnostic;
  }
  return error;
}

export function appServerDiagnosticOf(error: unknown): AppServerDiagnostic | null {
  if (error instanceof Error) {
    return (error as AppServerDiagnosticCarrier).appServerDiagnostic ?? null;
  }
  return null;
}

/**
 * The remedy for a Codex pre-generation schema rejection. The alternative
 * names the engines an author can move the call to — Codex is the one that
 * refused.
 */
export const CODEX_SCHEMA_REJECTION_REMEDY =
  "Use a schema within Codex's outputSchema subset, or run this agent on engine 'claude', 'opencode', 'agy' or 'zcode', which validate the full JSON Schema client-side.";

/**
 * The diagnostic's payload with every string that restates the diagnostic's
 * message replaced by a pointer back to it. The app-server routinely echoes
 * its message inside `data`, and rendering both puts the same diagnostic in
 * front of the reader twice — once readable, once as an escaped JSON string.
 * The payload's other fields stay; a payload that only restated the message
 * renders as "". An unparseable payload is returned unchanged.
 */
export function payloadBesideMessage(diagnostic: AppServerDiagnostic): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(diagnostic.payload);
  } catch {
    return diagnostic.payload;
  }
  const message = diagnostic.message.trim();
  const restates = (value: string) => {
    const trimmed = value.trim();
    return trimmed.length > 0 && (trimmed === message || (trimmed.length >= 32 && message.endsWith(trimmed)));
  };
  let replaced = false;
  const walk = (value: unknown, depth: number): unknown => {
    if (typeof value === "string" && restates(value)) {
      replaced = true;
      return "(the diagnostic above)";
    }
    if (depth > 16 || value === null || typeof value !== "object") {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((item) => walk(item, depth + 1));
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, depth + 1)]));
  };
  const rendered = walk(parsed, 0);
  if (!replaced) {
    return diagnostic.payload;
  }
  return rendered === "(the diagnostic above)" ? "" : JSON.stringify(rendered);
}

/** Errors thrown by an attempt that had sent nothing to a model (`untilDispatched`). */
const undispatched = new WeakSet<Error>();

/**
 * Runs an attempt, or the part of one that prepares and starts its worker,
 * and marks whatever it throws before it calls `dispatched` as a failure that
 * can have spent nothing: no worker existed yet, or a held one was not sent
 * the turn. The mark says nothing of how the call goes on; a failure to
 * prepare a worker is retried like any other.
 */
export async function untilDispatched<T>(run: (dispatched: () => void) => Promise<T>): Promise<T> {
  let reached = false;
  try {
    return await run(() => { reached = true; });
  } catch (error) {
    if (!reached) markUndispatched(error);
    throw error;
  }
}

export function markUndispatched(error: unknown): void {
  if (error instanceof Error) undispatched.add(error);
}

export function wasUndispatched(error: unknown): boolean {
  return error instanceof Error && undispatched.has(error);
}

/**
 * How a worker process actually died, when the engine observed it. A sibling
 * carrier to the partial-text one above, and deliberately not a generalised
 * metadata channel: it carries exactly the evidence the contract names — the
 * exit status or terminating signal — so a killed leg is distinguishable from
 * one that returned nothing. Attachment never overwrites an earlier value,
 * so the observation closest to the process wins over a later re-wrap.
 */
export interface WorkerExitStatus {
  exitCode: number | null;
  signal: string | null;
}

interface WorkerExitStatusCarrier {
  workerExitStatus?: WorkerExitStatus;
}

export function attachWorkerExitStatus<T extends Error>(error: T, exit: WorkerExitStatus): T {
  const carrier = error as T & WorkerExitStatusCarrier;
  if ((exit.exitCode !== null || exit.signal !== null) && carrier.workerExitStatus === undefined) {
    carrier.workerExitStatus = exit;
  }
  return error;
}

export function workerExitStatusOf(error: unknown): WorkerExitStatus | null {
  if (error instanceof Error) {
    const exit = (error as WorkerExitStatusCarrier).workerExitStatus;
    if (exit !== undefined) {
      return exit;
    }
  }
  return null;
}

/**
 * The identity an `identity: true` call declared, riding an operational
 * failure out of `agent()` so a combinator's collapse can keep it (an
 * identified leg's failure resolves `{ label, phase, output: null, failure }`
 * — the failure field the in-script discrimination reads — never bare
 * `null`). A sibling carrier to the ones above, and deliberately not a
 * general metadata channel: it carries exactly the identity the envelope
 * needs, only on calls that opted in. Attachment never overwrites an earlier
 * value, so the identity closest to the failing call wins over a later
 * re-wrap.
 */
export interface AgentCallIdentity {
  label: string | null;
  phase: string | null;
}

interface AgentIdentityCarrier {
  agentCallIdentity?: AgentCallIdentity;
}

export function attachAgentIdentity<T extends Error>(error: T, identity: AgentCallIdentity): T {
  const carrier = error as T & AgentIdentityCarrier;
  if (carrier.agentCallIdentity === undefined) {
    carrier.agentCallIdentity = identity;
  }
  return error;
}

export function agentIdentityOf(error: unknown): AgentCallIdentity | null {
  if (error instanceof Error) {
    return (error as AgentIdentityCarrier).agentCallIdentity ?? null;
  }
  return null;
}

/**
 * The mark the runtime puts on the run's own ending as it leaves `agent()`
 * or a session's `send()`: an interrupt, the whole-run timeout, the
 * launcher closing the run under a leg still in flight. A worker's failure
 * is a value the combinators collapse; the run ending is not the worker
 * failing, and a body awaiting `parallel()` or `pipeline()` must not resume
 * to run further code after the ending has begun — so the combinators
 * rethrow a marked error, identity envelope or not. A sibling carrier to
 * the identity, and like it not a metadata channel: it says one thing.
 */
interface RunEndingCarrier {
  ensembleRunEnding?: true;
}

export function markRunEnding<T extends Error>(error: T): T {
  (error as T & RunEndingCarrier).ensembleRunEnding = true;
  return error;
}

export function isRunEnding(error: unknown): boolean {
  return error instanceof Error && (error as RunEndingCarrier).ensembleRunEnding === true;
}

/**
 * A stop that could not establish that processes the run owns have ended:
 * `owner` names where the operator finds them — a scope unit, a process
 * group — and `reason` what was observed: processes still there when the
 * stop's bound ran out, or a command cut short where the run could see no
 * further than its process group. One shape wherever such a stop is
 * reported: by the run's teardown (`StopUnconfirmedError`), or on the
 * account of the attempt that made it (`CommandStop.attemptAccount`).
 */
export interface UnestablishedStop {
  owner: string;
  reason: string;
}

/**
 * Teardown could not establish that processes the run owns have ended.
 * Raised from the close that owns the processes, it fails the run's ending,
 * so no surface reports work the run cut short as stopped on the strength of
 * a signal having been sent. A stop an attempt made while the script was
 * running is that attempt's to disclose, and is named here only where the
 * close itself found its processes running still: a worker's failure the
 * script received as a value leaves the run to end as the script left it.
 */
export class StopUnconfirmedError extends EnsembleError {
  readonly unconfirmed: readonly UnestablishedStop[];

  constructor(unconfirmed: readonly UnestablishedStop[]) {
    super(`run-owned processes may still be running: ${unconfirmed.map(({ owner, reason }) => `${owner} (${reason})`).join("; ")}`);
    this.unconfirmed = unconfirmed;
  }
}

export class AppServerExitedError extends EnsembleError {}

export class AppServerRequestError extends EnsembleError {
  readonly code: number | string | undefined;
  readonly data?: unknown;

  constructor(method: string, error: { code: number | string | undefined; message: string | undefined; data?: unknown }) {
    const code = error.code === undefined ? "" : ` (${String(error.code)})`;
    const data = error.data === undefined ? "" : `; data: ${renderDiagnostic(error.data)}`;
    super(`${method} failed${code}: ${error.message ?? "unknown app-server error"}${data}`, { cause: error });
    this.code = error.code;
    this.data = error.data;
  }
}

export class AppServerBackpressureError extends AppServerRequestError {}

export class AppServerOverloadedError extends AppServerRequestError {}

export class AppServerRetryPromiseBrokenError extends AppServerRequestError {}

/** A terminal app-server status with no protocol-level retryability signal. */
export class AppServerSystemError extends AppServerRequestError {}

/** A turn Codex said it had ended short of completing, with no error to say why, as when something interrupts it. */
export class AppServerTurnEndedError extends AppServerRequestError {}

/**
 * An Agent Client Protocol agent answered a request with a JSON-RPC error.
 * `code` is the agent's own and is what tells one refusal from another: a
 * parameter it rejects (-32602: a model it does not list, a thought level
 * the model does not offer), a method it lacks (-32601), or a code of the
 * agent's own range (-32000, a missing sign-in on Antigravity's server).
 * The message names the agent's command and the method refused, and keeps
 * the agent's words and any `data` beside them.
 */
export class AcpRequestError extends EnsembleError {
  readonly method: string;
  readonly code: number | undefined;
  readonly data?: unknown;

  constructor(agent: string, method: string, error: { code: number | undefined; message: string | undefined; data?: unknown }) {
    const code = error.code === undefined ? "" : ` (${error.code})`;
    const data = error.data === undefined ? "" : `; data: ${renderDiagnostic(error.data)}`;
    super(`${agent}: ${method} failed${code}: ${error.message ?? "the agent gave no message"}${data}`, { cause: error });
    this.method = method;
    this.code = error.code;
    this.data = error.data;
  }
}

/**
 * An Agent Client Protocol agent's process is gone: it exited, its pipes
 * closed, or the harness stopped it. Every request it had not answered
 * rejects with this, and so does one made afterwards. How the process
 * died rides the error (`workerExitStatusOf`) where it was observed.
 */
export class AcpExitedError extends EnsembleError {}

/**
 * An Agent Client Protocol agent left a control request unanswered past the
 * client's own bound: `initialize`, `session/new`, a setting. A prompt is
 * never bounded this way, since a turn's deadline is the call's `timeoutMs`
 * and the engine's to keep.
 */
export class AcpRequestTimeoutError extends EnsembleError {
  readonly method: string;
  readonly timeoutMs: number;

  constructor(agent: string, method: string, timeoutMs: number) {
    super(`${agent}: ${method} went unanswered for ${timeoutMs}ms`);
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * An Agent Client Protocol agent answered in a way the client cannot use:
 * another protocol version, or a reply without the field the method exists
 * to return. Distinct from `AcpRequestError`, where the agent itself said
 * the request failed.
 */
export class AcpProtocolError extends EnsembleError {}

/** A started turn that produced no output-bearing frame before its transport deadline. */
export class AppServerFirstOutputTimeoutError extends EnsembleError {
  constructor(timeoutMs: number) {
    super(`codex app-server turn did not deliver its first output-bearing frame within ${timeoutMs}ms`);
  }
}

export class WhitespaceStreamError extends EnsembleError {
  constructor() {
    super("worker streamed only whitespace for two minutes");
  }
}

export class ClaudeHeldWhitespaceStreamError extends WhitespaceStreamError {}

export class AppServerStartupTimeoutError extends EnsembleError {
  constructor(timeoutMs: number) {
    super(`codex app-server initialize handshake timed out after ${timeoutMs}ms`);
  }
}

/**
 * Codex validates `outputSchema` against its own accepted subset before
 * generation. This is not the same failure as an agent returning JSON that does
 * not satisfy the user's schema, so keep it loud and distinguishable.
 */
export class CodexSchemaSubsetUnsupportedError extends EnsembleError {
  readonly code: number | string | undefined;
  readonly data?: unknown;

  constructor(
    error: { code: number | string | undefined; message: string | undefined; data?: unknown },
    diagnostic?: AppServerDiagnostic
  ) {
    const engineDiagnostic =
      diagnostic === undefined ? "" : ` App-server diagnostic (${String(diagnostic.code)}): ${diagnostic.message}`;
    const payload = diagnostic === undefined ? "" : payloadBesideMessage(diagnostic);
    super(
      "Codex rejected outputSchema before generation: the schema is outside Codex's accepted subset or malformed. " +
        CODEX_SCHEMA_REJECTION_REMEDY +
        engineDiagnostic +
        (payload === "" ? "" : `; data: ${payload}`),
      { cause: error }
    );
    this.code = error.code;
    this.data = error.data;
  }
}

/**
 * A token budget refused a dispatch or session turn. A ceiling of 0 never ran out —
 * it admitted nothing from the start — so it says that rather than
 * describing a spend that never happened.
 */
export class BudgetExceededError extends EnsembleError {
  readonly engine: string;
  readonly total: number;
  readonly spent: number;

  constructor(engine: string, total: number, spent: number, admission = "dispatch") {
    const reason = total === 0
      ? `Token budget for ${engine} is 0, which admits no dispatch`
      : `Token budget exhausted for ${engine}: spent ${spent} of ${total} tokens`;
    super(`${reason}; remaining ${Math.max(0, total - spent)}; refused ${admission}`);
    this.engine = engine;
    this.total = total;
    this.spent = spent;
  }
}

export class MissingEngineError extends AgentOptionRejectedError {
  constructor() {
    super("agent() requires an engine field: use engine: 'codex', engine: 'claude', engine: 'opencode', engine: 'agy', or engine: 'zcode'");
  }
}

export class UnknownEngineError extends AgentOptionRejectedError {
  constructor(engine: unknown) {
    super(`Unknown agent engine ${JSON.stringify(engine)}; expected 'codex', 'claude', 'opencode', 'agy', or 'zcode'`);
  }
}

export class EngineNotImplementedError extends EnsembleError {}

/** Rejection for work still queued (never started) when its engine shuts down. */
export class EngineShutdownError extends EnsembleError {
  constructor(engine: string) {
    super(`${engine} engine is shutting down`);
  }
}

/**
 * Base for *operational* failures of a Claude background worker that
 * existed — polling timed out, the worker stalled past the recovery bound,
 * the valve couldn't inject, the transcript couldn't be read. The Claude
 * engine catches these and degrades to a graceful failed turn, which the
 * shared loop spends an attempt on and retries within the bound, resolving
 * `null` at exhaustion on either call shape. It never lets one hang. A
 * dispatch Claude Code refused is not a member: no worker existed, so it is
 * a `ClaudeDispatchError` on the pre-spawn side. Any other failure that is
 * *not* a `ClaudeWorkerError` is not degraded by the engine: it propagates to
 * the runtime as the attempt's thrown failure — spent, retried within the
 * bound, and resolved `null` at exhaustion — so a genuine bug is legible on
 * the record and the failure notice rather than swallowed.
 */
export class ClaudeWorkerError extends EnsembleError {}

/**
 * The background dispatch command failed. A seeded roster entry is not proof
 * that launch succeeded; the error retains command exit status, output and
 * any native session evidence before the owned launch is removed.
 */
export class ClaudeDispatchError extends SubstrateRefusedError {}

/**
 * agy could not give an attempt a worker: `agy acp` would not start or
 * initialise, has no sign-in, or opened no session. No prompt was sent, so
 * the refusal is pre-spawn, and agy's own account of it is kept as the
 * cause.
 */
export class AgySubstrateRefusedError extends SubstrateRefusedError {
  constructor(message: string, cause?: Error) {
    super(message, cause === undefined ? undefined : { cause });
  }
}

/**
 * agy could not get from its provider what a session needs, so no prompt was
 * sent. Either its sign-in had expired and the provider was out of reach, or
 * answering with errors, when agy tried to renew it, or it opened a session with no model to run on, having failed
 * to fetch its model list: the provider is out of reach, or answers with an
 * error, and agy does not say which. The call then asked for a model or a
 * level, which cannot be set or judged without the list. Or that list left
 * out the model asked for, and is known to be short (`AgyModelListing`).
 */
export class AgyProviderUnreachableError extends AgySubstrateRefusedError {}

/**
 * The Codex app-server could not serve a thread for this attempt because
 * the substrate itself never started or is already gone — the handshake
 * timed out, the process exited or failed to spawn — so no worker existed
 * — a substrate that exits or refuses before the worker exists is pre-spawn.
 * A `thread/start` the running server *rejected* is the server answering and
 * is not a member: that stays the attempt's own failure. The cause is kept
 * whole, and the app-server's exit evidence rides the carrier as it rode the
 * cause.
 */
export class CodexSubstrateRefusedError extends SubstrateRefusedError {
  /**
   * `detail` is the cause as the raising site presents it — the diagnosis
   * seam's rendering where one exists (how the server died, its last stderr
   * kept whole and control-stripped), the cause's message otherwise — so the
   * refusal line the run fails on carries the same evidence the failure
   * notice would have.
   */
  constructor(cwd: string | undefined, cause: Error, detail: string = cause.message) {
    super(`Codex app-server could not serve a thread${cwd === undefined ? "" : ` in ${cwd}`}: ${detail}`, { cause });
  }
}

/**
 * The installed `zcode` cannot serve the `zcode` engine: it could not be
 * run, or it lacks an ability the engine drives it through — choosing a
 * run's provider, model and reasoning level (`--provider`, `--model`,
 * `--reasoning-level`) or printing its model listing (`zcode models`). No
 * worker existed, so it is a substrate refusal: the call advances its
 * chain where an entry remains and otherwise fails the run, naming what
 * the installed zcode lacks.
 */
export class ZCodeSubstrateRefusedError extends SubstrateRefusedError {}

export class ClaudeWorkerLostError extends ClaudeWorkerError {}

export class ClaudePollTimeoutError extends ClaudeWorkerError {}

/**
 * The background session registered but never produced a transcript at all.
 * With no transcript there is no receipt to read and no turn the session
 * can have run, so this is a worker that never held its opening prompt, not
 * a delivery failure (`ClaudeDeliveryError`).
 */
export class ClaudeFirstLifeTimeoutError extends ClaudeWorkerError {}

/**
 * The dispatch command returned successfully, but the native session never
 * acquired a PID or the opening could not be submitted before cleanup. Availability-classed:
 * a declared fallback may run rather than retrying an unstarted target.
 */
export class ClaudeRegistrationTimeoutError extends ClaudeWorkerError {}

/**
 * The session registered, but Claude Code opened an editor other than
 * Ensemble's copy helper for the prompt, could not start one, or found none,
 * so the opening was never submitted. Availability-classed like
 * `ClaudeRegistrationTimeoutError`: the session never held the prompt.
 */
export class ClaudePromptEditorError extends ClaudeWorkerError {}

export class ClaudeBlockedError extends ClaudeWorkerError {}

/**
 * The reply valve did not submit a message: a step before the submit
 * keystroke failed, or the valve is unavailable. Nothing reached the
 * session, so the retry may send the same message again.
 */
export class ClaudeValveError extends ClaudeWorkerError {}

/**
 * A message was submitted to the session — by the valve, or by the launch
 * that carried its opening prompt — and its receipt did not verify: the
 * transcript shows the session received different text, or shows no
 * submission at all within the receipt deadline. Distinct from
 * `ClaudeValveError` because the session may hold, and may be running, a
 * turn nobody sent — the retry must account for that turn before it sends
 * anything, and must never send the message again as though it were new.
 * Distinct from a failed launch for the same reason: a session exists and
 * took something, so the failure is never grounds for launching the prompt
 * on another target.
 */
export class ClaudeDeliveryError extends ClaudeWorkerError {}

/**
 * The turn's message opened with a `/<name>` Claude Code took as a command,
 * and no skill by that name ran: Claude Code knows no such command, or the
 * name is one of its own built-in commands, which it ran instead of a model
 * turn. The task never reached the model. Every retry would send the same
 * opening to the same Claude Code, so the call settles on it.
 */
export class ClaudeCommandNotSkillError extends ClaudeWorkerError {}

/**
 * Claude Code took characters that do not show out of a message, so the
 * worker was given different text or, where Claude Code held the cleaned
 * text for review, none. Every retry would meet the same cleaning, so the
 * call settles on it.
 */
export class ClaudePromptAlteredError extends ClaudeWorkerError {}

export class ClaudeTranscriptError extends ClaudeWorkerError {}

/**
 * The daemon reports the session settled, but its transcript never proved the
 * turn complete and holds no final assistant text to collect. Collection
 * failure must be loud: the alternative is a poll loop spinning silently
 * behind a worker that will never say more.
 */
export class ClaudeCollectionError extends ClaudeWorkerError {}

/**
 * The turn ended with Claude Code's own diagnostic in place of a model
 * reply — the session never reached a model, so the text on the transcript
 * is the client explaining why (an unknown model, a rejected request), not
 * the worker's answer. Its own kind: promoting that text to an answer would
 * archive a success that never happened, and it is neither a dispatch nor a
 * collection failure.
 */
export class ClaudeWorkerDiagnosticError extends ClaudeWorkerError {}

/**
 * The opencode refusals take the registry the refusing site consulted, so
 * the message is rendered from that registry's names and its `source` —
 * where those models were declared — and never from a location resolved
 * at the throw site.
 */
export class OpenCodeModelRequiredError extends AgentOptionRejectedError {
  constructor(registry: OpenCodeModelRegistry) {
    super(`agent({ engine:'opencode' }) requires a model from the opencode registry; ${registeredOpenCodeModels(registry)}`);
  }
}

/**
 * A zcode call names its model as zcode's listing does, provider first:
 * `<provider>/<model>`, split at the first `/`, so a model id that itself
 * holds `/` or `:` (`nanogpt/z-ai/glm-5.3-flash`) keeps its spelling.
 * Raised before any worker spawns for a call with no model, or one whose
 * model names no provider.
 */
export class ZCodeModelRequiredError extends AgentOptionRejectedError {
  constructor(model: string | undefined) {
    super(model === undefined
      ? "agent({ engine:'zcode' }) requires a model: name a provider and one of its models as `zcode models` lists them, spelt provider/model (gateway/claude-opus-5-5), or declare defaults.zcode.model"
      : `zcode model ${JSON.stringify(model)} names no provider: spell it provider/model as \`zcode models\` lists them (gateway/claude-opus-5-5)`);
  }
}

export class OpenCodeModelNotRegisteredError extends AgentOptionRejectedError {
  constructor(model: string, registry: OpenCodeModelRegistry) {
    super(`OpenCode model ${JSON.stringify(model)} is not registered; ${registeredOpenCodeModels(registry)}`);
  }
}

/** The registry's choices and the source the operator can edit to declare more. */
function registeredOpenCodeModels(registry: OpenCodeModelRegistry): string {
  const registered = registry.names();
  const choices = registered.length > 0
    ? `expected one of ${registered.map((name) => JSON.stringify(name)).join(", ")}`
    : "no opencode models are declared";
  const remedy = registry.source.kind === "machine-config"
    ? `declare them under opencode_models in the machine configuration (${registry.source.file})`
    : "supply model entries through openCodeModels or the adapter's modelRegistry";
  return `${choices}; ${remedy}`;
}

function renderDiagnostic(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch (error) {
    return `[unrenderable diagnostic: ${error instanceof Error ? error.message : String(error)}]`;
  }
}

export class WorktreeGitUnavailableError extends AgentOptionRejectedError {
  constructor(options?: ErrorOptions) {
    super("isolation:'worktree' requires the git executable, which was not found on PATH; install git or put it on PATH", options);
  }
}

export class WorktreePlacementRejectedError extends AgentOptionRejectedError {
  constructor(cwd: string, options?: ErrorOptions) {
    super(`isolation:'worktree' requires cwd to be inside a git repository: ${cwd}`, options);
  }
}

/**
 * A worktree that could not be made, or whose making the run's end stopped.
 * Pre-spawn: a worker is dispatched only into a worktree that was made.
 * What git had made of it was taken away again, and `left` is null where that
 * is certain. Otherwise `left` identifies the worktree, `remains` says what is
 * still in the repository and why, and `unseen` why something may still be
 * running that writes the worktree back; either is null where it does not
 * apply.
 */
export class WorktreeCreationError extends PreSpawnAuthorError {
  readonly left: IsolatedWorktree | null;
  readonly remains: string | null;
  readonly unseen: string | null;

  constructor(
    account: string,
    leftover: { worktree: IsolatedWorktree; remains: string | null; unseen: string | null } | null,
    options?: ErrorOptions
  ) {
    super([
      account,
      ...(leftover?.remains == null ? [] : [`left behind: ${leftover.remains}`]),
      ...(leftover?.unseen == null ? [] : [leftover.unseen])
    ].join("; "), options);
    this.left = leftover?.worktree ?? null;
    this.remains = leftover?.remains ?? null;
    this.unseen = leftover?.unseen ?? null;
  }
}

/**
 * Which deadline expired, carried as structure beside the message. One class
 * covers two causes with different operator remedies: a `turn` deadline is
 * the one the author set on the `agent()` call, so that call's `timeoutMs`
 * is the lever; a `request` deadline is the transport's own wait for an
 * app-server reply, which no `agent()` option lengthens — telling an
 * operator to raise `timeoutMs` there would send them to the wrong knob.
 * Diagnosis reads these fields rather than re-parsing the message, so the
 * operator-facing line never couples to prose the harness itself wrote.
 */
export type TurnTimeoutDeadline =
  | {
      readonly kind: "turn"; readonly timeoutMs: number; readonly threadId: string;
      /** Another thing to change than the deadline, where the engine knows of one. */
      readonly advice?: string;
    }
  | { readonly kind: "request"; readonly timeoutMs: number; readonly method: string };

export class TurnTimeoutError extends EnsembleError {
  readonly deadline: TurnTimeoutDeadline;

  constructor(message: string, deadline: TurnTimeoutDeadline) {
    super(message);
    this.deadline = deadline;
  }
}

/**
 * Thrown before any worker spawns when a fallback chain is malformed
 * or names a target the harness will not dispatch to. A chain that cannot
 * be honoured must fail at declaration, not on the day it first advances:
 * a fallback nobody exercises is exactly the silent no-op the options
 * invariant forbids.
 */
export class FallbackTargetRejectedError extends AgentOptionRejectedError {
  constructor(detail: string) {
    super(`Invalid fallback chain: ${detail}`);
  }
}

/**
 * Thrown before any worker spawns when a named target cannot be honoured:
 * the machine configuration binds no such name, or the call names a target
 * beside a literal engine or model. The script chose a role and the machine
 * has not said what runs it; dispatching a default in its place would be a
 * substitution nobody chose.
 */
export class NamedTargetRejectedError extends AgentOptionRejectedError {
  constructor(detail: string) {
    super(`Invalid named target: ${detail}`);
  }
}

/**
 * Thrown before a worker spawns when the machine's effort bounds for the
 * dispatched target admit no level its model serves. The machine declared
 * one limit and the model's served levels another, and a dispatch that
 * honoured either would break the other, so the worker is not dispatched.
 * The message names each bound with the `effort` section key that set it,
 * the model, and where the section was read from.
 */
export class EffortBoundsUnservedError extends AgentOptionRejectedError {
  constructor(refusal: {
    engine: string;
    /** The model the dispatch runs on, or null where it pinned none and its engine named none. */
    model: string | null;
    requested: string;
    bounds: EffortBounds;
    /** The canonical levels the model serves, ascending. */
    served: readonly string[];
    /** Where the bounds were read from (`EffortPolicy.source`). */
    source: string;
  }) {
    const bounds = [
      ...(refusal.bounds.ceiling !== null ? [`ceiling ${refusal.bounds.ceiling.level} (effort key ${JSON.stringify(refusal.bounds.ceiling.key)})`] : []),
      ...(refusal.bounds.floor !== null ? [`floor ${refusal.bounds.floor.level} (effort key ${JSON.stringify(refusal.bounds.floor.key)})`] : [])
    ];
    super(
      `effort ${JSON.stringify(refusal.requested)} cannot be served on ${refusal.engine} ` +
        `${refusal.model !== null ? `model ${JSON.stringify(refusal.model)}` : "at the engine's default model"}: ` +
        `the machine's ${bounds.join(" and ")} in ${refusal.source} admit${bounds.length === 1 ? "s" : ""} none of the levels the model serves ` +
        `(${refusal.served.join(" | ")}). The worker was not dispatched. ` +
        "Move the bound, or declare the model's served levels in the effort section."
    );
  }
}

/**
 * A lean start asked for on an engine that cannot arrange one. Pre-spawn
 * by construction: the judgement is made before any worker exists, so no
 * worker ever dispatches carrying the operator's context the author
 * believes withheld.
 */
export class LeanStartUnsupportedError extends AgentOptionRejectedError {
  /** `advice` is the refusal's last sentence; empty where nothing the author could change in the call would help. */
  constructor(engine: string, detail: string, advice = "Remove the lean request, or use an engine that can withhold the operator's context.") {
    super(`the ${engine} engine cannot arrange a lean start: ${detail}. The worker was not dispatched. ${advice}`.trimEnd());
  }
}

/**
 * Thrown when a requested capability strip cannot be enforced through the
 * target engine's own configuration surface, before a worker is given its
 * prompt. A restriction the author asked for and did not get is exactly the
 * silent no-op the options invariant exists to prevent. A strip found not to
 * hold on a worker already at work is that attempt's failure instead
 * (`EngineAttemptFailure`).
 */
export class CapabilityStripUnsupportedError extends AgentOptionRejectedError {
  /** `advice` is as for `LeanStartUnsupportedError`. */
  constructor(
    readonly engine: string, readonly capability: string, readonly detail: string,
    advice = "Remove the strip request, or use an engine that can enforce it."
  ) {
    super(`the ${engine} engine cannot strip the ${JSON.stringify(capability)} capability: ${detail}. The worker was not dispatched. ${advice}`.trimEnd());
  }
}

export class RemovedAgentOptionError extends AgentOptionRejectedError {
  constructor(option: string) {
    super(
      option === "fallbackModel"
        ? 'agent() option "fallbackModel" was removed: the Claude-only engine-side model swap is retired. ' +
            "Declare an ordered fallback chain instead — `fallback: [{ engine, model, effort? }, …]` — " +
            "which the harness advances on every engine and records in the run record."
        : `agent() option ${JSON.stringify(option)} was removed: all workers now run unrestricted with filesystem and network access. ` +
            `Remove ${JSON.stringify(option)} from this call.`
    );
  }
}

export class UnrecognisedAgentOptionError extends AgentOptionRejectedError {
  constructor(option: string, recognised: readonly string[]) {
    super(
      `Unrecognised agent() option ${JSON.stringify(option)}; expected one of ${recognised
        .map((name) => JSON.stringify(name))
        .join(", ")}`
    );
  }
}

export class InvalidAgentOptionValueError extends AgentOptionRejectedError {
  constructor(readonly option: string, value: unknown, expected: string) {
    super(
      `Invalid agent() option ${JSON.stringify(option)} value ${formatAgentOptionValue(value)}; expected ${expected}`
    );
  }
}

/** Whether a dispatch was refused, with no worker asked, because its target cannot run at the effort it carries. */
export function isEffortRefusal(error: unknown): boolean {
  return error instanceof EffortBoundsUnservedError || (error instanceof InvalidAgentOptionValueError && error.option === "effort");
}

/** One pre-spawn rejection for all option faults found on a single agent() call. */
export class InvalidAgentOptionsError extends AgentOptionRejectedError {
  constructor(errors: readonly AgentOptionRejectedError[]) {
    super(`Invalid agent() options: ${errors.map((error) => error.message).join("; ")}`);
  }
}

/**
 * Thrown when reading an option's value throws — a getter or a Proxy trap
 * that refuses the read itself, so there is no value to describe. Named as a
 * rejection rather than left to escape: the read happens inside pre-spawn
 * validation, so an unnamed throw surfaces as the value's own error with
 * nothing tying it to the option that carried it, and reaches the operator
 * and the run record as whatever the author's object chose to raise.
 */
export class UnreadableAgentOptionError extends AgentOptionRejectedError {
  constructor(option: string, expected: string, cause: unknown) {
    super(
      `Invalid agent() option ${JSON.stringify(option)}: reading its value threw, so it has no value to judge; expected ${expected}`,
      { cause }
    );
  }
}

/**
 * Thrown by `agent()` before any worker spawns when the requested schema does
 * not compile as JSON Schema. Failing fast here beats paying for a full turn
 * only to discover the schema at validation time.
 */
export class InvalidAgentSchemaError extends AgentOptionRejectedError {
  constructor(message: string, options?: ErrorOptions & { offending?: unknown }) {
    // The offending value beside the validator's reason: an author fixing
    // "must be object" needs to see what was actually passed, bounded so a
    // pathological schema cannot flood the diagnostic.
    super(
      `agent schema does not compile as JSON Schema: ${message}${renderOffendingSchema(options?.offending)}`,
      options
    );
  }
}

/** A schema cycle the selected local path cannot compile is rejected before a worker spawns. */
export class CyclicAgentSchemaError extends InvalidAgentSchemaError {
  constructor(location: string, firstSeenAt: string, kind: "object" | "reference" = "object") {
    super(kind === "object"
      ? `object-reference cycle at ${location} (back to ${firstSeenAt}); replace the object link with a JSON Schema $ref`
      : `JSON Schema $ref cycle at ${location} (back to ${firstSeenAt}); make a reference lead through a concrete schema constraint`);
  }
}

function renderOffendingSchema(offending: unknown): string {
  if (offending === undefined) {
    return "";
  }
  let rendered: string;
  try {
    rendered = JSON.stringify(offending) ?? String(offending);
  } catch {
    rendered = String(offending);
  }
  const bounded = rendered.length > 300 ? `${rendered.slice(0, 300)}…` : rendered;
  return ` (offending schema: ${bounded})`;
}

function formatAgentOptionValue(value: unknown): string {
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "undefined") {
    return String(value);
  }
  if (typeof value === "bigint") {
    return `${String(value)}n`;
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    // Both routes can be refused by the value itself: `JSON.stringify` runs
    // the object's own key enumeration and `toJSON`, and `String` runs its
    // `Symbol.toPrimitive`/`toString`. A value that throws from either would
    // otherwise replace this rejection with its own opaque throw — the
    // rejection message exists to say why the option was refused, so it
    // reports the value as undescribable rather than failing to be written.
    try {
      return String(value);
    } catch {
      return "[a value that cannot be described]";
    }
  }
}

/**
 * The durable run record could not start: its directory could not be
 * created or its opening artefacts could not be written. An operational
 * failure of the run (recording was enabled, so the run has no archive),
 * rendered cause-first in one line; the filesystem error rides `cause`.
 */
export class RunRecordStartError extends EnsembleError {
  constructor(readonly storeDir: string, cause: unknown) {
    super(
      `the durable run record could not start under ${storeDir}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    );
  }
}

/**
 * An error described for a durable record: the class name as a
 * discriminating kind, plus the message. The kind is what lets a consumer
 * holding only the archive tell a script bug from an unknown-engine typo
 * from a budget refusal, all of which otherwise read as bare `failed`.
 */
export function describeError(error: unknown): { kind: string; message: string } {
  if (error instanceof Error) {
    return { kind: error.name, message: error.message };
  }
  return { kind: "error", message: String(error) };
}
