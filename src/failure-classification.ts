import { agyNoticeFailureWords, agyReportedError, type AgyReportedError } from "./agy-server-log.js";
import type { EngineName, JsonObject } from "./types.js";
import type { DeclaredCredential } from "./worker-variables.js";
import { providerCause, providerFields, type ProviderCause } from "./provider-error.js";

/**
 * The three classes every failed attempt lands in, and what each one
 * means for the fallback chain:
 *
 * - `availability` — the engine refused or lost the worker before it
 *   answered: allowance exhausted, provider overload past its own retry,
 *   missing or rejected credentials, or a substrate that is dead or cannot
 *   start. Only this class advances the chain.
 * - `output` — the worker answered badly: empty text, unparseable JSON, a
 *   schema miss. Retried in place on the same target, never chained: a bad
 *   answer is evidence about the prompt as much as the model.
 * - `unclassified` — neither. With a `rule` named, the classifier
 *   recognised the failure and judged it neither class (a turn deadline, a
 *   client diagnostic about a bad model name). With `rule: null`, nothing
 *   in the table matched: the engine's diagnostic is recorded beside it
 *   untouched, and a consumer reading `null` here is reading a table that
 *   has gone stale as the engine reworded its errors — visible in the
 *   archive, never defaulted into a class.
 */
export type FailureClass = "availability" | "output" | "unclassified";

export interface FailureClassification {
  class: FailureClass;
  /** The classifier rule that matched, or null when none did. */
  rule: string | null;
}

/**
 * What one failed attempt gives the classifier: the failure the attempt
 * recorded (an engine attempt-failure kind, or a thrown error's class name
 * and message), the Codex app-server diagnostic where one rode the error,
 * and the engine-specific diagnostics the attempt result carried.
 */
export interface AttemptFailureEvidence {
  engine: EngineName;
  failure: { kind: string; message: string };
  appServerDiagnostic: { code: number | string | null; httpStatusCode?: number | null; message?: string | null; payload?: string | null } | null;
  diagnostics: JsonObject | undefined;
  /** The worker was started lean. */
  lean?: boolean;
  /** The credentials the machine declares for this engine's workers (`declaredCredentials`). */
  credentials?: readonly DeclaredCredential[];
}

/**
 * The failure kind of a held worker its engine has established is gone
 * (`EngineAttemptFailure`). One name on every engine, so it is spelt here
 * once, for the two tables below that read it.
 */
const SESSION_LOST_KIND = "session-lost";

/**
 * The kinds a harness's own observation gives, with no provider diagnostic
 * behind them to re-read. They keep their kind whatever their message says,
 * since it can quote a path or a hook's reason that reads like a refused
 * credential.
 */
const HARNESS_OBSERVED_KINDS: ReadonlySet<string> = new Set([
  SESSION_LOST_KIND, "agy-strip-refused", "agy-strip-unread", "agy-strip-unchecked", "zcode-no-model-request"
]);

/**
 * The failed-attempt kinds that settle their call at once: the attempt is
 * recorded and spent like any other, no further attempt runs, and the call
 * resolves its ordinary failed value. A kind belongs here only when a retry
 * would meet the same failure by construction, whatever the worker did.
 */
const SETTLING_FAILURE_KINDS: ReadonlySet<string> = new Set([
  // Codex refused the authored schema before generation, and a retry sends the same schema.
  "CodexSchemaSubsetUnsupportedError",
  "effort-rejected",
  // The held worker no longer exists, and a retry would address the same absent session.
  SESSION_LOST_KIND,
  // The engine had to stop the native session to end its whitespace stream.
  "ClaudeHeldWhitespaceStreamError",
  // Claude Code ran no skill for the command the task opens with, and a retry sends the same opening.
  "claude-command-not-skill",
  // Claude Code cleaned the message of characters that do not show, and cleans every copy alike.
  "claude-prompt-altered"
]);

/**
 * Whether a failed attempt settles its call without another attempt. The
 * attempt loops ask this of the failure as the engine raised it — a returned
 * failure's kind, a thrown error's class name — before diagnosis rewords it
 * for the operator, and only of a failure that stays on its target: an
 * availability failure a later chain entry takes has already left.
 */
export function settlesWithoutRetry(failure: { kind: string }): boolean {
  return SETTLING_FAILURE_KINDS.has(failure.kind);
}

/** Preserve the provider's cause and add the engine's recovery step. */
export function diagnoseAttemptFailure(evidence: AttemptFailureEvidence): AttemptFailureEvidence["failure"] {
  const { failure } = evidence;
  const diagnosed = diagnosedCause(evidence);
  // A provider can answer a request that carries no credential with any
  // status and any words, so a lean opencode worker's failure with no other
  // diagnosis says what the lean start may have withheld. One that met its
  // deadline carries this already (`TurnTimeoutDeadline.advice`).
  if (diagnosed !== failure || isOpenCodeToolFailure(evidence) ||
      !(isLeanOpenCodeCondition(evidence) || (evidence.lean === true && failure.kind === "opencode-worker-lost"))) return diagnosed;
  return { kind: failure.kind, message: `${failure.message} (${LEAN_OPENCODE_ADVICE})` };
}

/** What to change where a lean opencode worker's provider may have wanted a credential it was not given. */
export const LEAN_OPENCODE_ADVICE = "The worker was lean. If its provider needs a credential that only the project's opencode configuration " +
  "or an external plugin supplies, drop `lean` from the call.";

/** The failure under the cause its evidence establishes, or the failure itself where it establishes none. */
function diagnosedCause(evidence: AttemptFailureEvidence): AttemptFailureEvidence["failure"] {
  const { engine, failure, appServerDiagnostic, diagnostics } = evidence;
  if (HARNESS_OBSERVED_KINDS.has(failure.kind)) {
    return failure;
  }
  // An opencode tool can report its own missing credentials after dispatch.
  // That diagnostic does not describe the provider's admission of the turn.
  if (isOpenCodeToolFailure(evidence)) {
    return failure;
  }
  const classification = classifyAttemptFailure(evidence);
  if (classification.rule === engine + ".authentication-failure") return authenticationFailure(evidence);
  if (classification.class === "availability") return failure;
  const unsetKey = engine === "codex" && appServerDiagnostic?.httpStatusCode == null
    ? codexErrorMessages(evidence).map((said) => CODEX_UNSET_KEY.exec(said)?.[1]).find((name) => name !== undefined)
    : undefined;
  if (unsetKey !== undefined) {
    return {
      kind: "authentication-failure",
      message: `codex authentication failed. Its model provider takes its key from the environment variable ${unsetKey}, which is unset or empty for the worker. ` +
        `Declare it under \`worker_environment\` in Ensemble's configuration, or set it where Ensemble is launched. Engine diagnostic: ${failure.message}`
    };
  }
  if (isProviderEffortRejection(evidence)) {
    return { kind: "effort-rejected", message: failure.message };
  }
  if (engine === "codex" && appServerDiagnostic?.code === "modelNotFound") {
    return { kind: "model-not-found", message: `Codex modelNotFound: choose a model available to your account (run \`codex\` and use /model to list models), or correct the call's model option. Engine diagnostic: ${failure.message}` };
  }
  if (engine === "zcode" && failure.kind === "zcode-run-error" && isZCodeUnlistedRefusal(failure.message)) {
    return { kind: "model-not-found", message: `ZCode does not list the model: name a provider and model as \`zcode models\` prints them, spelt provider/model. Engine diagnostic: ${failure.message}` };
  }
  const status = claudeApiErrorOf(diagnostics)?.status;
  if (engine === "claude" && failure.kind === "claude-worker-diagnostic" &&
      (status == null || status === 400 || status === 404) &&
      /\bunknown provider for model\s+\S+/i.test(failure.message)) {
    return { kind: "model-not-found", message: `Claude model not found: choose a model available to your account (run \`claude\` and use /model to list models), or correct the call's model option. Engine diagnostic: ${failure.message}` };
  }
  return failure;
}

/**
 * Codex's refusal of a turn whose model provider names a variable (`env_key`)
 * that holds nothing. It comes from Codex itself, before any request.
 */
const CODEX_UNSET_KEY = /^Missing environment variable: `([^`]+)`/;

/** Codex's own error words: the structured turn error when present, else the RPC error message, else the failure message. */
function codexErrorMessages(evidence: AttemptFailureEvidence): string[] {
  const turnErrors = codexTurnErrorOf(evidence);
  if (turnErrors.length > 0) return turnErrors;
  if (typeof evidence.appServerDiagnostic?.message === "string") return [evidence.appServerDiagnostic.message];
  return [evidence.failure.message];
}

/** The log can cut a long response whose full JSON the notice still carries. */
export function agyNoticeCause(words: string, error: AgyReportedError | null): ProviderCause | undefined {
  const messages = error ? [error.message, agyReportedError(words)?.message ?? words] : [words];
  return providerCause(error?.status, [error?.name], messages);
}

/** The provider's error agy's server logged behind the notice that ended the turn (`diagnostics.agy.logged_error`), or null. */
function agyLoggedError({ engine, diagnostics }: AttemptFailureEvidence): AgyReportedError | null {
  const logged = engine === "agy" ? objectField(diagnostics?.agy, "logged_error") : undefined;
  const [status, name, message] = ["status", "name", "message"].map((key) => objectField(logged, key));
  return typeof status === "number" && typeof name === "string" && typeof message === "string" ? { status, name, message } : null;
}

/** What Codex's own error for the turn says, apart from what Ensemble's account of it adds. */
function codexTurnErrorOf({ appServerDiagnostic }: AttemptFailureEvidence): string[] {
  if (appServerDiagnostic?.payload == null) return [];
  try {
    const error = objectField(JSON.parse(appServerDiagnostic.payload), "error");
    return [objectField(error, "message"), objectField(error, "additionalDetails")].filter((said) => typeof said === "string");
  } catch {
    return [];
  }
}

/**
 * An authentication failure with the step that mends it. A credential the
 * machine declares is put in the worker's environment whatever account the
 * engine is signed in to, so where there is one it is named first.
 */
function authenticationFailure({ engine, failure: { message: diagnostic }, lean, credentials = [] }: AttemptFailureEvidence): AttemptFailureEvidence["failure"] {
  if (credentials.length > 0) {
    const named = (certain: boolean) => credentials.filter((credential) => credential.certain === certain)
      .map(({ entry, file }) => file === null ? `${entry} (written inline)` : `${entry} (read from ${file})`).join(" and ");
    const [signedWith, possible] = [named(true), named(false)];
    const step = signedWith !== ""
      ? `Its workers are given the credential declared in Ensemble's configuration as ${signedWith}. Correct it there: signing in does not change it.` +
        (possible === "" ? "" : ` They are also given ${possible}, which a gateway may read a credential from.`)
      : `Its workers are given ${possible} by Ensemble's configuration. If your model provider reads a credential from there, ` +
        `correct it there: signing in does not change it. Otherwise: ${engine === "opencode" && lean === true
          ? "Drop `lean` from the call, since a lean worker is given no credential that the project's opencode configuration or an external plugin supplies."
          : signInStep(engine)}`;
    return { kind: "authentication-failure", message: `${engine} authentication failed. ${step} Engine diagnostic: ${diagnostic}` };
  }
  if (engine === "opencode" && lean === true) {
    // A good key can be missing here, so signing in is not the first remedy.
    return {
      kind: "authentication-failure",
      message: "opencode authentication failed for a lean worker, which is given no credential that the project's opencode configuration " +
        `or an external plugin supplies. Drop \`lean\` from the call. Engine diagnostic: ${diagnostic}`
    };
  }
  return { kind: "authentication-failure", message: `${engine} authentication failed. ${signInStep(engine)} Engine diagnostic: ${diagnostic}` };
}

/** How the operator gives an engine a credential of its own. */
function signInStep(engine: EngineName): string {
  return engine === "codex" ? "Run `codex login`, or check the credentials configured for your model provider." : engine === "claude"
    ? "Run `claude auth login`." : engine === "zcode"
      ? "Configure the provider's credentials in ZCode for the provider the model names."
      : engine === "agy" ? "Run `agy` and sign in, or, where agy uses a model gateway, correct the key in `AGY_LLM_GATEWAY_API_KEY`."
      : "Run `opencode auth login` for the provider you selected.";
}

const OUTPUT_FAILURE_KINDS = new Set([
  "empty-output", "invalid-json", "schema-validation", "WhitespaceStreamError", "ClaudeHeldWhitespaceStreamError"
]);

/**
 * Codex names its terminal conditions in the `codexErrorInfo` field of the
 * turn's error notification (the app-server diagnostic's `code`). The names
 * are the app-server's own vocabulary, read from codex-cli 0.153.2, and
 * the table lists only those whose meaning is settled; an unlisted name is
 * left `unclassified` with `rule: null` rather than guessed.
 */
const CODEX_AVAILABILITY_CODES = new Map<string, string>([
  ["usageLimitExceeded", "codex.usage-limit"],
  ["rateLimitExceeded", "codex.rate-limit"],
  ["serverOverloaded", "codex.server-overloaded"],
  ["httpConnectionFailed", "codex.provider-unreachable"],
  ["responseStreamConnectionFailed", "codex.provider-unreachable"],
  ["internalServerError", "codex.provider-internal-error"]
]);

/** Thrown error classes (the attempt's `failure.kind`) whose meaning is fixed by this harness. */
const CODEX_ERROR_CLASSES = new Map<string, FailureClassification>([
  // The substrate died or never came up: the worker was lost before answering.
  ["AppServerExitedError", { class: "availability", rule: "codex.substrate-dead" }],
  ["AppServerStartupTimeoutError", { class: "availability", rule: "codex.substrate-unstartable" }],
  // The substrate never started or was already gone when a thread was asked
  // for: a pre-spawn refusal the runtime spends no attempt on.
  ["CodexSubstrateRefusedError", { class: "availability", rule: "codex.substrate-refused" }],
  // The server refused to take more load (JSON-RPC -32001).
  ["AppServerBackpressureError", { class: "availability", rule: "codex.backpressure" }],
  // The provider promised a retry and then went silent past the bound.
  ["AppServerRetryPromiseBrokenError", { class: "availability", rule: "codex.retry-promise-broken" }],
  // Codex refused the authored schema before generation: no worker answer exists.
  ["CodexSchemaSubsetUnsupportedError", { class: "unclassified", rule: "codex.schema-rejected" }],
  // A started turn that never produced output before the transport's bound.
  ["AppServerFirstOutputTimeoutError", { class: "unclassified", rule: "codex.first-output-deadline" }],
  // Codex's completion notice named an ending other than completed and gave no error.
  ["AppServerTurnEndedError", { class: "unclassified", rule: "codex.turn-ended" }],
  ["TurnTimeoutError", { class: "unclassified", rule: "codex.deadline" }]
]);

/**
 * How a lost connection to the API reads once Claude Code's own retries are
 * spent: the code `server_error` with no status, since nothing answered, and
 * the system's name for the fault in the words, as in "API Error: Connection
 * refused … (ECONNREFUSED)", or "Request timed out" where the API took the
 * request and never replied (driven on 2.1.357).
 */
const CLAUDE_CONNECTION_FAULT =
  /\bRequest timed out\b|\((?:ECONNREFUSED|ECONNRESET|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|ENETDOWN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE)\)/;

/**
 * The availability class moves a call down its fallback chain, where the
 * same prompt is launched on another target. A kind the engine raises may
 * therefore sit in that class only when the failure shows the session never
 * held the prompt or is gone before answering. A prompt that did not
 * arrive as sent is a delivery failure. It can retry on the same target
 * once the engine has stopped the session or followed its turn to the end.
 * (A refusal by the API is classed from the
 * status the transcript records, in `providerRule`: the provider
 * declined the turn, whatever the session held.)
 */
const CLAUDE_FAILURE_KINDS = new Map<string, FailureClassification>([
  // The Claude dispatch command failed before a worker registered. The engine throws
  // it rather than returning a failed turn, so the kind is the thrown class
  // name, as the Codex rows are keyed; the runtime spends no attempt on it —
  // it advances the chain or propagates as a pre-spawn refusal.
  ["ClaudeDispatchError", { class: "availability", rule: "claude.dispatch-refused" }],
  // The daemon took the dispatch but the session never registered within
  // the bound: the substrate lost the worker before it could answer.
  ["claude-registration-timeout", { class: "availability", rule: "claude.no-registration" }],
  // Claude Code opened some other prompt editor, so the opening was never
  // submitted: the session is stopped without having held the prompt.
  ["claude-prompt-editor", { class: "availability", rule: "claude.prompt-editor" }],
  // The session registered but never produced a transcript: a dead worker.
  ["claude-first-life-timeout", { class: "availability", rule: "claude.no-first-life" }],
  ["claude-worker-lost", { class: "availability", rule: "claude.worker-lost" }],
  ["claude-poll-timeout", { class: "unclassified", rule: "claude.deadline" }],
  ["claude-blocked", { class: "unclassified", rule: "claude.blocked" }],
  ["claude-valve-error", { class: "unclassified", rule: "claude.valve" }],
  // Submitted, but the transcript never showed the session holding the text
  // as sent: evidence about the delivery, not about the engine's availability.
  ["claude-delivery-error", { class: "unclassified", rule: "claude.delivery" }],
  // The task opened with a command Claude Code ran no skill for: the
  // operator's text named something absent, not the engine unavailable.
  ["claude-command-not-skill", { class: "unclassified", rule: "claude.command-not-skill" }],
  // Claude Code took unseen characters out of the message: the text is what
  // it will not carry, and the engine is available for any other.
  ["claude-prompt-altered", { class: "unclassified", rule: "claude.prompt-altered" }],
  ["claude-transcript-error", { class: "unclassified", rule: "claude.transcript" }],
  ["claude-collection-error", { class: "unclassified", rule: "claude.collection" }]
]);

/** Whether zcode refused a run because it lists no such provider, or no such model for it. */
export function isZCodeUnlistedRefusal(message: string): boolean {
  return /^zcode run failed: Unknown (?:model|provider) "/.test(message);
}

/**
 * The availability rule for a zcode run refused as unlisted whose provider
 * could not be listed (`diagnostics.zcode.listing_failure`). zcode has no
 * models for a provider whose listing failed, so it calls one unknown; the
 * listing failure's HTTP status or transport reason says whether the
 * provider itself was unavailable or refused credentials.
 */
function zcodeListingFailureRule(diagnostics: JsonObject | undefined): string | undefined {
  const reason = objectField(objectField(diagnostics?.zcode, "listing_failure"), "reason");
  if (typeof reason !== "string") return undefined;
  const http = /^HTTP (\d{3})\b/.exec(reason);
  if (http !== null) {
    return availabilityRule("zcode", providerCause(Number(http[1]), [], []));
  }
  if (/^Model listing timed out\b|^Model listing request failed\b/i.test(reason)) {
    return "zcode.provider-unreachable";
  }
  return undefined;
}

const ZCODE_FAILURE_KINDS = new Map<string, FailureClassification>([
  // The installed zcode cannot be driven (missing, or lacking per-run model
  // selection or its model listing): refused before any worker existed.
  ["ZCodeSubstrateRefusedError", { class: "availability", rule: "zcode.substrate-refused" }],
  // The run's process ended without zcode's closing result: killed, or
  // crashed past zcode's own handling. The worker is gone, so the
  // substrate died before it answered.
  ["zcode-worker-lost", { class: "availability", rule: "zcode.worker-dead" }],
  ["zcode-run-error", { class: "unclassified", rule: "zcode.run-error" }],
  ["zcode-no-model-request", { class: "unclassified", rule: "zcode.no-model-request" }],
  ["TurnTimeoutError", { class: "unclassified", rule: "zcode.deadline" }]
]);

// The opencode runner's failure kinds: a run that exited in error, and the
// harness's own bounds ending the subprocess.
const OPENCODE_FAILURE_KINDS = new Map<string, FailureClassification>([
  ["opencode-worker-lost", { class: "availability", rule: "opencode.worker-lost" }],
  // As on Codex, the broken promise is the failure, whatever condition
  // opencode was retrying on.
  ["opencode-retry-promise-broken", { class: "availability", rule: "opencode.retry-promise-broken" }],
  // opencode 1 stopped at a configuration file, or opencode 2 passed one over
  // and has no route to the model: every retry meets the same file.
  ["opencode-configuration-error", { class: "availability", rule: "opencode.configuration-error" }],
  ["opencode-run-error", { class: "unclassified", rule: "opencode.run-error" }],
  ["TurnTimeoutError", { class: "unclassified", rule: "opencode.deadline" }]
]);

/**
 * The provider conditions opencode 2 names in a run's error (read from
 * v2.6.7), which the engine records as `diagnostics.opencode.error_type`.
 * opencode has already spent its own request retries on a rate limit, an
 * internal error or a lost connection before the run fails on it.
 */
const OPENCODE_AVAILABILITY_TYPES = new Map<string, string>([
  ["provider.quota", "opencode.usage-limit"],
  ["provider.chatgpt-limit", "opencode.usage-limit"],
  ["provider.chatgpt-workspace-limit", "opencode.usage-limit"],
  ["provider.go-limit", "opencode.usage-limit"],
  ["provider.go-active", "opencode.usage-limit"],
  ["provider.free-limit", "opencode.usage-limit"],
  ["provider.budget-limit", "opencode.usage-limit"],
  ["provider.model-budget-limit", "opencode.usage-limit"],
  ["provider.rate-limit", "opencode.rate-limit"],
  ["provider.internal", "opencode.provider-internal-error"],
  ["provider.transport", "opencode.provider-unreachable"]
]);

/**
 * The agy engine's failure kinds (`src/agy-engine.ts`). A refused start, a
 * missing sign-in at `session/new` and a session agy would not open are
 * thrown as `AgySubstrateRefusedError`, a substrate refusal. A strip found
 * not to hold on a worker at work has kinds of its own, where one refused
 * before the prompt is sent throws. A prompt error
 * with any other JSON-RPC code is left `rule: null` beside agy's own
 * message.
 *
 * A reached quota is not a prompt error. agy ends the turn `end_turn` and
 * sends a notice of its own where the answer would be, such as
 * `⚠ Individual quota reached. … Resets in 3h12m5s.` or
 * `⚠ You have exhausted your quota on this model.` (agy 1.5.15 and 1.6.2);
 * an overloaded provider, one that answers with a server error or not at
 * all, and any other failed model request end a turn the same way. The
 * engine tells those notices from an answer and from each other
 * (`noticeFailure`).
 */
const AGY_FAILURE_KINDS = new Map<string, FailureClassification>([
  ["AgySubstrateRefusedError", { class: "availability", rule: "agy.substrate-refused" }],
  // An outage kept agy from renewing its sign-in, or agy could not fetch its model list, so nothing the call asked for could be set.
  ["AgyProviderUnreachableError", { class: "availability", rule: "agy.provider-unreachable" }],
  // The prompt was refused for want of a sign-in: the session never held it.
  ["agy-sign-in-required", { class: "availability", rule: "agy.sign-in-required" }],
  // The worker's process ended mid-turn: the substrate lost it before it answered.
  ["agy-worker-lost", { class: "availability", rule: "agy.worker-lost" }],
  ["agy-invalid-prompt-reply", { class: "output", rule: "agy.invalid-prompt-reply" }],
  // agy reported its account's quota used up in place of an answer.
  ["agy-quota-reached", { class: "availability", rule: "agy.quota-reached" }],
  // agy's log gives the provider's 429 behind its notice, past agy's own retries.
  ["agy-rate-limited", { class: "availability", rule: "agy.rate-limit" }],
  // agy reported its provider overloaded, past its own retries.
  ["agy-overloaded", { class: "availability", rule: "agy.overloaded" }],
  // agy reported its provider's server error, past its own retries.
  ["agy-provider-error", { class: "availability", rule: "agy.provider-internal-error" }],
  // agy lost its connection past its own retries, could not renew its sign-in for an outage, or had no model to run on because it could not fetch its list.
  ["agy-provider-unreachable", { class: "availability", rule: "agy.provider-unreachable" }],
  // agy reported some other failure of its own in place of an answer.
  ["agy-turn-error", { class: "unclassified", rule: "agy.turn-error" }],
  // agy ended the turn as a refusal, at a token or request limit, or cancelled it itself.
  ["agy-stop-reason", { class: "unclassified", rule: "agy.stop-reason" }],
  ["agy-background-silence", { class: "unclassified", rule: "agy.background-silence" }],
  // agy's own record shows it cut the turn's message: the reply answered part of the prompt.
  ["agy-prompt-cut", { class: "unclassified", rule: "agy.prompt-cut" }],
  // The call grew past what agy shows whole after it was admitted, and the message was not sent.
  ["agy-message-too-long", { class: "unclassified", rule: "agy.message-too-long" }],
  // agy still offered what the strip removes, such as a skill it cannot hide. Found before a worker starts, that refuses the call outright, so no chain is consulted.
  ["agy-strip-refused", { class: "unclassified", rule: "agy.strip-refused" }],
  // The check of what agy offers could not be completed, so the turn was stopped before its model was called.
  ["agy-strip-unread", { class: "availability", rule: "agy.strip-unread" }],
  // The worker answered, and nothing shows that each of its turns was checked first.
  ["agy-strip-unchecked", { class: "unclassified", rule: "agy.strip-unchecked" }],
  ["TurnTimeoutError", { class: "unclassified", rule: "agy.deadline" }]
]);

/**
 * Classify one failed attempt from the evidence its record carries. Pure
 * and total: every input yields a classification, and only a diagnostic
 * the table does not recognise yields `rule: null`.
 */
export function classifyAttemptFailure(evidence: AttemptFailureEvidence): FailureClassification {
  if (evidence.failure.kind === "effort-rejected") return { class: "unclassified", rule: "effort.rejected" };
  const { kind } = evidence.failure;
  if (kind === "authentication-failure") {
    return { class: "availability", rule: `${evidence.engine}.authentication-failure` };
  }
  if (kind === "model-not-found") {
    return { class: "unclassified", rule: `${evidence.engine}.${kind}` };
  }
  if (OUTPUT_FAILURE_KINDS.has(kind)) {
    return { class: "output", rule: "output" };
  }
  // The run ended under the worker: the harness settled it, the engine did
  // not fail, so no engine table has a say.
  if (kind.startsWith("run-")) {
    return { class: "unclassified", rule: "run-settlement" };
  }
  if (kind === "EngineShutdownError") {
    return { class: "unclassified", rule: "engine-shutdown" };
  }
  // The launch environment denied a resource the engine needs, judged
  // before its substrate started: the same on every engine, and the engine
  // never saw the prompt.
  if (kind === "SubstrateRefusedError") {
    return { class: "availability", rule: "substrate.refused" };
  }
  if (kind === "ResourcePreflightRefusedError") {
    return { class: "availability", rule: "preflight.resource-denied" };
  }
  // A held worker its engine established is gone: the same on every engine.
  // Recognised, and judged neither class. Availability would start the
  // turn's prompt on another target, and what the turn lost is the context
  // the held worker carried, which no other target has.
  if (kind === SESSION_LOST_KIND) {
    return { class: "unclassified", rule: "session.lost" };
  }
  if (evidence.engine === "codex") return classifyCodex(evidence);
  const rule = providerRule(evidence);
  if (rule !== undefined) return { class: "availability", rule };
  const unknown: FailureClassification = { class: "unclassified", rule: null };
  switch (evidence.engine) {
    case "claude":
      return kind === "claude-worker-diagnostic"
        ? { class: "unclassified", rule: claudeApiErrorOf(evidence.diagnostics) ? "claude.api-refusal" : "claude.client-diagnostic" }
        : CLAUDE_FAILURE_KINDS.get(kind) ?? unknown;
    case "opencode": return OPENCODE_FAILURE_KINDS.get(kind) ?? unknown;
    case "agy": return AGY_FAILURE_KINDS.get(kind) ?? unknown;
    case "zcode": return ZCODE_FAILURE_KINDS.get(kind) ?? unknown;
  }
}

/** Keep the rule names consumers of existing records use. */
function availabilityRule(engine: EngineName, cause: ProviderCause | undefined): string | undefined {
  if (!cause || cause === "request") return undefined;
  if (cause === "usage-limit" && engine === "agy") return "agy.quota-reached";
  if (cause === "usage-limit" && engine === "zcode") return "zcode.quota";
  if (cause === "overloaded" && engine === "codex") return "codex.server-overloaded";
  return engine + "." + cause;
}

function classifyCodex(evidence: AttemptFailureEvidence): FailureClassification {
  const kind = evidence.failure.kind;
  const known = CODEX_ERROR_CLASSES.get(kind);
  const { code, httpStatusCode, payload } = evidence.appServerDiagnostic ?? {};
  if (known && kind !== "AppServerRetryPromiseBrokenError") return known;
  const named = typeof code === "string" ? CODEX_AVAILABILITY_CODES.get(code) : undefined;
  const fields = providerFields(payload);
  const status = httpStatusCode ?? fields.status;
  const codes = [code, ...fields.codes];
  // A broken retry promise can quote the last retry message. Only structured
  // evidence can replace that failure or a named transport failure.
  const messages = status == null && (known || named) ? [] : codexErrorMessages(evidence);
  const cause = providerCause(status, codes, messages);
  const rule = availabilityRule("codex", cause);
  if (rule) return { class: "availability", rule };
  if (known) return known;
  if (status == null && named) return { class: "availability", rule: named };
  if (code === "other") {
    if (cause === "request") return { class: "unclassified", rule: "codex.provider-request-rejected" };
    if (status == null && messages.some((text) => CODEX_CONNECTION_LOST.test(text))) {
      return { class: "availability", rule: "codex.provider-unreachable" };
    }
  }
  return { class: "unclassified", rule: null };
}

/** Read provider fields only on failed requests. Harness errors can carry unrelated stderr. */
function providerRule(evidence: AttemptFailureEvidence): string | undefined {
  const { engine, diagnostics, failure: { kind, message } } = evidence;
  const rule = (cause: ProviderCause | undefined) => availabilityRule(engine, cause);
  switch (engine) {
    case "claude": {
      if (kind !== "claude-worker-diagnostic" && kind !== "engine-error") return undefined;
      const api = claudeApiErrorOf(diagnostics);
      const status = api?.status;
      // Claude Code labels every 403 authentication_failed, including permission refusals.
      // Its server_error without a status can also mean that nothing answered.
      const code = api?.code;
      const generic = code === "server_error" || (status != null && code === "authentication_failed");
      const cause = providerCause(status, [api?.type, generic ? null : code], [message]);
      if (cause === "provider-internal-error" && status === 503) return "claude.service-unavailable";
      if (cause === "provider-internal-error" && status === 529) return "claude.overloaded";
      if (!cause && status == null && code === "server_error" && CLAUDE_CONNECTION_FAULT.test(message)) return "claude.provider-unreachable";
      return rule(cause);
    }
    case "opencode": {
      if (!OPENCODE_CONDITION_KINDS.has(kind) && kind !== "engine-error") return undefined;
      if (isOpenCodeToolFailure(evidence) || isProviderEffortRejection(evidence)) return undefined;
      const error = diagnostics?.opencode;
      const type = objectField(error, "error_type");
      const status = objectField(error, "http_status");
      const codes = objectField(error, "provider_codes");
      const named = typeof type === "string" ? OPENCODE_AVAILABILITY_TYPES.get(type) : undefined;
      const retry = kind === "opencode-retry-promise-broken";
      if (named && status == null && !Array.isArray(codes)) return retry ? undefined : named;
      const cause = providerCause(typeof status === "number" ? status : null, [type, ...(Array.isArray(codes) ? codes : [])],
        [message.replace(/^(?:opencode run failed|opencode was silent for \d+ms after a promised retry): /, "")]);
      if (cause === "authentication-failure" || (!cause && status == null && type === "provider.auth")) return "opencode.authentication-failure";
      if (retry || cause === "request") return undefined;
      return named === "opencode.usage-limit" ? named : rule(cause) ?? named;
    }
    case "zcode": {
      if ((kind !== "zcode-run-error" && kind !== "engine-error") || isProviderEffortRejection(evidence)) return undefined;
      if (isZCodeUnlistedRefusal(message)) return zcodeListingFailureRule(diagnostics);
      const error = objectField(diagnostics?.zcode, "turn_error");
      const names = ["reason", "code", "type"].map((key) => objectField(error, key));
      const codes = objectField(error, "provider_codes");
      if (Array.isArray(codes)) names.push(...codes);
      if (names.includes("provider_not_configured")) return "zcode.provider-not-configured";
      const status = objectField(error, "http_status");
      const text = objectField(error, "message");
      return rule(providerCause(typeof status === "number" ? status : null, names,
        [message.replace(/^zcode run failed: /, ""), ...(typeof text === "string" ? [text] : [])]));
    }
    case "agy": {
      const notice = agyNoticeFailureWords(message);
      if (kind !== "agy-turn-error" && kind !== "engine-error") return undefined;
      const words = notice ?? message;
      const error = agyLoggedError(evidence) ?? agyReportedError(words);
      return rule(agyNoticeCause(words, error));
    }
  }
}

/** The failures whose diagnostics carry the condition the provider reported. */
const OPENCODE_CONDITION_KINDS = new Set(["opencode-run-error", "opencode-retry-promise-broken"]);

function isLeanOpenCodeCondition({ engine, lean, failure }: AttemptFailureEvidence): boolean {
  return engine === "opencode" && lean === true && OPENCODE_CONDITION_KINDS.has(failure.kind);
}

function isOpenCodeToolFailure({ engine, failure }: AttemptFailureEvidence): boolean {
  return failedToolOf(engine, failure) !== null;
}

/** The tool whose failure an opencode worker's turn ended on without an answer, or null where the attempt failed otherwise. */
export function failedToolOf(engine: EngineName, failure: { kind: string; message: string }): string | null {
  if (engine !== "opencode" || failure.kind !== "opencode-run-error") return null;
  return /^opencode run failed: tool (\S+) failed:/.exec(failure.message)?.[1] ?? null;
}

/**
 * How Codex words a connection to its provider that failed or broke off, once
 * its own retries are spent. It names the condition only `other` by then
 * (driven on codex-cli 0.177.1). A reply the provider itself ended early
 * opens with the same words and goes on in others.
 */
const CODEX_CONNECTION_LOST = /^stream disconnected before completion: (?:error sending request|Transport error: network error)/;

function objectField(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key] : undefined;
}

/** The `{ status, code }` the Claude engine records under `diagnostics.apiError`, when the transcript carried one. */
function claudeApiErrorOf(diagnostics: JsonObject | undefined): { status: number | null; code: string | null; type: string | null } | null {
  const apiError = diagnostics?.apiError;
  if (typeof apiError !== "object" || apiError === null || Array.isArray(apiError)) {
    return null;
  }
  const record = apiError as Record<string, unknown>;
  return {
    status: typeof record.status === "number" ? record.status : null,
    code: typeof record.code === "string" ? record.code : null,
    type: typeof record.type === "string" ? record.type : null
  };
}

/** Whether opencode 2's own account of a failure says the model lacks the variant asked for. */
export function isOpenCodeVariantRefusal(account: string): boolean {
  return account.startsWith("Variant unavailable for ");
}

/** A provider's explicit refusal of the selected reasoning level is permanent for this dispatch. */
function isEffortRejection(message: string): boolean {
  return /(?:reasoning[._ -]?effort|model_reasoning_effort|reasoning level|effort level)/i.test(message) &&
    /(?:unsupported|not supported|does not support|not (?:a )?valid|invalid|not allowed|must be one of|supported values|supported (?:efforts|levels))/i.test(message);
}

/** Only request-refusal envelopes are evidence of a provider rejecting effort. */
function isProviderEffortRejection(evidence: AttemptFailureEvidence): boolean {
  const { engine, failure, appServerDiagnostic, diagnostics } = evidence;
  // ZCode refuses a reasoning level its listing does not hold before any
  // request, in its own words, and a retry sends the same level.
  if (engine === "zcode") {
    return failure.kind === "zcode-run-error" && /^zcode run failed: Unsupported reasoning level "/.test(failure.message);
  }
  // opencode 2 refuses a variant the model does not offer in the same way.
  if (engine === "opencode") {
    return failure.kind === "opencode-run-error" && isOpenCodeVariantRefusal(failure.message.replace(/^opencode run failed: /, ""));
  }
  if (engine === "claude" && failure.kind === "claude-worker-diagnostic") {
    const api = claudeApiErrorOf(diagnostics);
    return api !== null &&
      (api.status === 400 || api.status === 422 ||
        (api.status === null && (api.code === "invalid_request_error" || api.code === "invalid_request"))) &&
      isEffortRejection(failure.message);
  }
  if (engine !== "codex" || appServerDiagnostic?.payload == null) return false;
  // A transport error's text and arbitrary JSON strings may contain a worker's
  // words. Read only a typed request error or a named rejected parameter.
  if (appServerDiagnostic.httpStatusCode != null &&
      appServerDiagnostic.httpStatusCode !== 400 && appServerDiagnostic.httpStatusCode !== 422) return false;
  try {
    const payload: unknown = JSON.parse(appServerDiagnostic.payload);
    const param = objectField(payload, "param");
    if ((appServerDiagnostic.code === "badRequest" || appServerDiagnostic.code === -32602 ||
        appServerDiagnostic.httpStatusCode === 400 || appServerDiagnostic.httpStatusCode === 422) &&
        typeof param === "string" && /^(?:reasoning[._]effort|model_reasoning_effort)$/.test(param)) {
      return isEffortRejection(failure.message) || Array.isArray(objectField(payload, "supported_values"));
    }
    const message = objectField(objectField(payload, "error"), "message");
    if (typeof message !== "string") return false;
    const providerError = objectField(JSON.parse(message), "error");
    const providerMessage = objectField(providerError, "message");
    const providerParam = objectField(providerError, "param");
    return objectField(providerError, "type") === "invalid_request_error" && typeof providerMessage === "string" &&
      isEffortRejection(`${providerMessage} ${typeof providerParam === "string" ? providerParam : ""}`);
  } catch {
    return false;
  }
}
