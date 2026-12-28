import { setTimeout as delay } from "node:timers/promises";

import {
  AcpClient,
  acpPermissionChoice,
  acpUpdateText,
  type AcpPermissionPolicy,
  type AcpPromptResult,
  type AcpSession,
  type AcpExit,
  type AcpSessionUpdate,
  type AcpUsage
} from "./acp-client.js";
import {
  AgyStripPreparer,
  agyPromptSurface,
  customisationArgs,
  isPreparedAgyStrip,
  type AgyCustomisation,
  type AgyPromptSurface,
  type AgyRepliedTurn,
  type AgyStripGuard,
  type AgySurfaceRequest
} from "./agy-strip-preparation.js";
import {
  AGY_USER_REQUEST_BYTES,
  agyConversationRecordPath,
  agyHome,
  readAgyConversationRecord,
  type AgyRecordedCut,
  type AgyRecordReading
} from "./agy-conversation-record.js";
import { AGY_STOP_UNCONFIRMED, AgyConversation } from "./agy-history.js";
import { AgyModelListing } from "./agy-model-listing.js";
import { AGY_NOTICE_FAILURE_PREFIX, AgyServerLog, agyNoticeWords, agyReportedError, type AgyReportedError } from "./agy-server-log.js";
import { compactionNotMade } from "./compaction.js";
import { CommandContainment, unestablishedStopDiagnostics, type CommandStop } from "./contained-command.js";
import { defaultAgyConcurrency } from "./concurrency-defaults.js";
import { isCanonicalEffort, type EngineEffortReport, type ServedEffortLevels } from "./effort-resolution.js";
import { isServerErrorStatus } from "./failure-classification.js";
import { launchEnvironmentReader } from "./engine-environment.js";
import {
  AcpExitedError,
  AcpProtocolError,
  AcpRequestError,
  AcpRequestTimeoutError,
  AgentPromptRejectedError,
  AgyProviderUnreachableError,
  AgySubstrateRefusedError,
  CapabilityStripUnsupportedError,
  EngineShutdownError,
  InvalidAgentOptionValueError,
  TurnTimeoutError,
  WhitespaceStreamError,
  attachFailedTurnResult,
  attachPartialWorkerText,
  attachWorkerExitStatus,
  untilDispatched,
  workerExitStatusOf,
  type WorkerExitStatus
} from "./errors.js";
import { saysOutright } from "./own-words.js";
import { startCaptureProvider } from "./provider-capture.js";
import { namesRequestFault } from "./request-fault.js";
import { Scheduler } from "./scheduler.js";
import { addUsage, isTokenCount, TokenCountReader } from "./usage-summary.js";
import { WhitespaceStream } from "./whitespace-stream.js";
import { NoWorkerScopes } from "./worker-scopes.js";
import {
  deliverableMessage,
  taskFileDiagnostics,
  taskFilePathOfLength,
  TaskFiles,
  type DeliverableMessage,
  type TaskFile
} from "./task-files.js";
import {
  carriedFailure,
  inSessionCorrection,
  laterTurnPrompt,
  LONGEST_CARRIED_FAILURE,
  openingPrompt,
  previousFailureNotice,
  taskFilePointer
} from "./worker-instructions.js";

import type { CompactionGaps } from "./compaction.js";
import type { LeanStartSupport } from "./lean-start.js";
import type { EngineCapabilityTable, PreparedStrip, StrippableCapability } from "./capability-stripping.js";
import type {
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
  PreviousAttemptFailure,
  StripPreparationContext
} from "./engines.js";
import { MessageTexts } from "./message-texts.js";
import type { ContextOccupancy, EngineTranscriptArtifact, JsonObject, JsonSchema, RuntimeEvent, TokenUsageBreakdown, TokenUsageEvent, WorkerVariable } from "./types.js";

/**
 * The Antigravity engine: workers on Google's Antigravity CLI, each one an
 * `agy acp` server process holding one Agent Client Protocol session.
 *
 * - **Model and effort are session settings**, set after `session/new` and
 *   before the first prompt: the model by its base name, the canonical
 *   level as agy's `thought_level`. agy lists a model's levels only once
 *   that model is set, and a model with a single level offers no setting.
 * - **Every tool approval is granted**, once where agy offers that, since a
 *   worker runs with nobody to ask (`AGY_PERMISSION_POLICY`).
 * - **The schema rides the prompt.** agy takes no JSON Schema, so the turn's
 *   contract goes in the message (`worker-instructions.ts`) and the
 *   runtime's own check judges the answer.
 * - **A one-shot worker lives for one attempt**: it is stopped when its
 *   turn ends, so the stop is that attempt's to account, and a retry opens a
 *   fresh worker, told of a failure it can mend.
 * - **A held session corrects in place** while its worker lives: the
 *   session holds the task and the failed reply, so the correction names
 *   only the failure.
 * - **The answer is the final message**, including agy's automatic follow-up
 *   when shell commands outlive the prompt reply. The whole attempt's text
 *   is kept as `deltaText`.
 * - **A message agy would cut is never sent.** agy shows a worker at most
 *   `AGY_USER_REQUEST_BYTES` of a message and cuts the rest without an
 *   error, so a message whose task would take it past that bound carries
 *   the task as a file instead (`task-files.ts`). A call whose message
 *   would not fit even then, its schema alone too long, is refused before
 *   the worker spawns (`assertAgyPromptFits`); every message is checked
 *   again as it is sent, and a turn agy's own record shows it cut fails
 *   rather than answering (`agy-prompt-cut`). A held session never corrects
 *   a turn whose message agy cut: its retry sends the turn again whole.
 * - **agy's own notice is never the answer.** Where a model request fails,
 *   a reached quota among the causes, agy ends the turn as it ends any
 *   other and sends a notice in place of the reply. The turn fails with the
 *   notice as its message (`noticeFailure`). A worker that writes a line of
 *   the same form has answered (`AGY_NOTICE`).
 * - **A strip is loaded from a private directory** prepared and confirmed
 *   before the worker starts (`agy-strip-preparation.ts`), and a worker that
 *   does not show it loaded is stopped before its first prompt. While it
 *   runs, every turn agy starts in it waits for a check that nothing the
 *   strip removes is back, and no answer is taken while agy's record shows a
 *   turn that ran without one (`AgyStripGuard`). Either is the attempt's
 *   failure: the worker has its prompt by then.
 */

/** The command an operator knows the server by: it names the worker in errors and teardown reports. */
const AGY_ACP = "agy acp";

/** How long a cancelled turn may take to end before its worker is stopped. */
const CANCEL_GRACE_MS = 10_000;

/** agy can send a usage update immediately before announcing another tool call. */
const FOLLOW_UP_SETTLE_MS = 250;

/**
 * How long agy has to start a stopped automatic turn again after its prompt
 * replied, before a blank message takes the turn up; agy 1.6.2 took 0.2
 * seconds where it started one at all.
 */
const STOPPED_TURN_RESTART_MS = 2_000;

/** Bound on silence after the prompt replies with outstanding shell commands. */
const FOLLOW_UP_SILENCE_MS = 15 * 60_000;

/** How long a session may take to list its commands, which show whether a strip loaded; agy 1.6.2 took milliseconds. */
const STRIP_LOAD_MS = 10_000;

/** agy's command that compacts a conversation, sent as a message of its own. */
const COMPACT_COMMAND = "compact";

/** How long agy's record may take to show a compaction agy has already replied to, and how often it is read. */
const CHECKPOINT_MS = 1_000;
const CHECKPOINT_POLL_MS = 20;

/**
 * The form of agy's own notice, which it sends whole as one message chunk:
 * a line opening with the sign, set off by a newline on each side. A worker
 * can write the same, so the form alone does not show whose words they are:
 * after a worker's message agy reports the model's usage, and records the
 * message as the model's. It does neither for a notice of its own.
 */
const AGY_NOTICE = /^\n⚠ [\s\S]+\n$/;

/**
 * What takes up a turn that was stopped before its model was called: agy
 * refuses an empty message, and the conversation already holds what the
 * turn was to answer.
 */
const BLANK_MESSAGE = " ";

/** A model id whose last segment names a canonical level: how a model with a single level spells it (`gpt-oss-120b-medium`). */
const SOLE_LEVEL_SUFFIX = /-(none|minimal|low|medium|high|xhigh|max)$/;

/** How often a model found again may be missing from the very next list before a call stops looking for it. */
const MODEL_SEARCHES = 3;

/** agy's JSON-RPC code for a request it will not serve without a sign-in. */
const AGY_AUTHENTICATION_REQUIRED = -32000;
/** agy's JSON-RPC code for a setting value it does not offer. */
const AGY_INVALID_PARAMS = -32602;

/**
 * Room kept within `AGY_USER_REQUEST_BYTES` for the sections agy wraps a
 * message in. agy 1.5.29 and 1.6.1 wrapped a first turn in 411 to 414
 * bytes, the spread following the length of the model's display name.
 */
const AGY_WRAPPER_RESERVE_BYTES = 4_096;

/** The most bytes of one message the engine sends a worker: what agy shows whole. */
export const AGY_MESSAGE_BYTES = AGY_USER_REQUEST_BYTES - AGY_WRAPPER_RESERVE_BYTES;

/** Whether agy shows a worker the whole of this message. */
function agyMessageFits(message: string): boolean {
  return Buffer.byteLength(message, "utf8") <= AGY_MESSAGE_BYTES;
}

/**
 * Refuses, before any worker spawns, a call agy could not be sent whole
 * even with its task in a file: one whose schema alone, with the worker's
 * instructions, passes the bound. A task of any length fits, since one too
 * long for the message goes to the worker as a file. The bound is judged on
 * the longest message a worker is sent, the opening prompt with room for
 * the longest failure a retry carries and a pointer naming a path as long
 * as the task file would have; a later turn's prompt and an in-session
 * correction are shorter.
 */
export function assertAgyPromptFits(prompt: string, schema: JsonSchema | undefined): void {
  const longest = (task: string): string => openingPrompt({
    task, ...(schema !== undefined ? { schema } : {}), previousFailure: LONGEST_CARRIED_FAILURE
  });
  if (agyMessageFits(longest(prompt)) || agyMessageFits(longest(taskFilePointer(taskFilePathOfLength())))) return;
  throw new AgentPromptRejectedError(
    `the agy engine cannot be given this call: agy shows a worker at most ${AGY_USER_REQUEST_BYTES} bytes of one message, ` +
    `its own wrapper included, and cuts the rest without an error; a task too long for that goes to the worker as a file, ` +
    `but this call's schema is ${Buffer.byteLength(JSON.stringify(schema ?? null), "utf8")} bytes, too long to send even then ` +
    `once the worker's instructions and room for a retry's correction are counted; shorten the schema, ` +
    "or dispatch it on an engine that takes longer prompts"
  );
}

/** A message for agy: the whole task where it fits, else a pointer to the task's file. */
function agyMessage(task: string, assemble: (task: string) => string, files: TaskFiles): Promise<DeliverableMessage> {
  return deliverableMessage(task, assemble, agyMessageFits, files);
}

/**
 * The failed attempt of a message agy would not show its worker whole,
 * returned without sending it; null where the message fits.
 * `assertAgyPromptFits` admits a call on the longest message it can send, so
 * this fails only a call that changed after admission, as one whose schema
 * object the script enlarged once the call was made. The call has been
 * admitted, so the failure is a value that spends an attempt, not a throw.
 */
function unsentOversizedMessage(message: string): EngineAttemptResult | null {
  const bytes = Buffer.byteLength(message, "utf8");
  if (bytes <= AGY_MESSAGE_BYTES) return null;
  return {
    text: "", deltaText: "", durationMs: null, firstDeltaMs: null, items: {}, tokenUsageEvents: [],
    attemptFailure: {
      kind: "agy-message-too-long",
      message: `the agy engine did not send this attempt's message: it is ${bytes} bytes, over the ${AGY_MESSAGE_BYTES} agy shows a worker whole ` +
        `(${AGY_USER_REQUEST_BYTES} bytes of one message, its own wrapper included, the rest cut without an error); ` +
        "the call was admitted at a size that fitted, so its prompt or schema grew after it was made"
    }
  };
}

/** Grants every approval, once where agy offers that. */
export const AGY_PERMISSION_POLICY: AcpPermissionPolicy = (request) => acpPermissionChoice(request, "allow_once", "allow_always");

/** How the adapter starts an `agy acp` server. */
export interface AgyLaunch {
  /** The `agy` binary. Defaults to `agy` on the launch environment's PATH. */
  bin: string;
  /** Read once for each worker opened: the adapter's reads the declared values kept in files. */
  env: NodeJS.ProcessEnv;
  commands: CommandContainment;
  /** What the run has seen of agy's model list. */
  models: AgyModelListing;
  /** Whether agy's sign-in was found only by a server started as from a local session, which every later one then is. */
  signIn: { needsLocalSession: boolean };
  clientInfo: { name: string; version: string };
  /** The bound on every request but a prompt. */
  requestTimeoutMs?: number;
  /** The bound on a session showing that its strip loaded. */
  stripLoadTimeoutMs?: number;
  /** Receives the `transport/decodeFailed` event for a frame the client could not use. */
  onEvent?: (event: RuntimeEvent) => void;
}

/** What a worker is opened with: where it runs, and the settings it is given before its first prompt. */
interface AgyWorkerSettings {
  cwd: string;
  model?: string;
  effort?: string;
  /** The prepared strip the worker loads. */
  customisation?: AgyCustomisation;
  /** What keeps the strip true while the worker runs; the worker closes it. */
  guard?: AgyStripGuard;
  /** Further directories a stripped session works in. */
  workspaces?: readonly string[];
  /** Ends a wait for a model missing from agy's list. */
  signal?: AbortSignal;
}

/**
 * One `agy acp` process and its one session. Opening it is the dispatch:
 * every refusal before a prompt is sent surfaces from `open`.
 */
class AgyWorker {
  readonly client: AcpClient;
  readonly session: AcpSession;
  readonly history: AgyConversation;
  /** The level the model runs at, where it has one to report. */
  readonly effort: string | null;
  /** This worker's session usage: a replacement worker starts its own. */
  readonly account: AgyAccount;
  /** What keeps the worker's strip true while it runs, where that takes any keeping. */
  readonly guard: AgyStripGuard | null;
  /** What agy's server logs of the turns that fail. */
  readonly log: AgyServerLog;
  /** Whether the session offers `/compact`; null until agy lists its commands. */
  offersCompaction: boolean | null = null;
  /** How many tokens the session's context held, as agy last told; null while that is not known. */
  contextTokens: number | null = null;
  #listener: ((update: AcpSessionUpdate) => void) | null = null;
  #exitListener: ((exit: AcpExit) => void) | undefined;
  #stop: Promise<CommandStop> | null = null;
  /** Where agy keeps its own record of a conversation. */
  #recordOf: (conversation: string) => string;
  /** How many of the record's steps earlier turns have judged. */
  #judgedSteps = 0;
  /**
   * A turn that ended unjudged, so the record may hold steps past
   * `#judgedSteps` that are not the next turn's. It names the turn's
   * message where only the record can show whether the session holds it.
   */
  #unjudged: { message: string | null } | null = null;
  /** How many times each text has been sent into the session. */
  #sends = new Map<string, number>();

  private constructor(
    client: AcpClient, session: AcpSession, history: AgyConversation, effort: string | null, account: AgyAccount, recordOf: (conversation: string) => string,
    home: string, guard: AgyStripGuard | null, route: (worker: AgyWorker) => void
  ) {
    this.client = client;
    this.session = session;
    this.history = history;
    this.effort = effort;
    this.account = account;
    this.#recordOf = recordOf;
    this.log = new AgyServerLog(home, client.pid);
    this.guard = guard;
    route(this);
    void client.exited.then((exit) => this.#exitListener?.(exit));
  }

  /**
   * Start the server, open the session and apply the model and level.
   * Rejects with `AgySubstrateRefusedError` where agy could not start, has
   * no sign-in or opened no session, with its `AgyProviderUnreachableError`
   * where an outage kept agy from renewing its sign-in, or where a setting
   * was asked for and agy has no model list or one that leaves out a model
   * it may serve (`AgyModelListing`), and with `InvalidAgentOptionValueError`
   * for a model agy does not serve or a level the model does not offer, and
   * with `CapabilityStripUnsupportedError` where agy did not load the
   * worker's strip;
   * every rejection stops the process first.
   */
  static async open(launch: AgyLaunch, settings: AgyWorkerSettings): Promise<AgyWorker> {
    try {
      for (let searches = 0; ; searches += 1) {
        try {
          return await AgyWorker.#openSignedIn(launch, settings);
        } catch (error) {
          if (!(error instanceof ModelNotListedError)) throw error;
          if (searches === MODEL_SEARCHES) throw launch.models.omission(error.model, error.offered);
          await launch.models.appears(error.model, error.offered, settings.signal);
        }
      }
    } catch (error) {
      settings.guard?.close();
      throw error;
    }
  }

  /**
   * Opens the worker on whichever sign-in agy has. Under any of
   * `SSH_VARIABLES` agy 1.6.4 reads its token file alone and answers that it
   * is signed out where the sign-in is in the desktop's keyring. Without
   * them it reads the keyring and then the file, so a refusal is met by one
   * more start without them. They are kept until then: a worker whose
   * sign-in is in the file never waits on a locked keyring.
   */
  static async #openSignedIn(launch: AgyLaunch, settings: AgyWorkerSettings): Promise<AgyWorker> {
    let env: NodeJS.ProcessEnv;
    try {
      env = launch.env;
    } catch (error) {
      throw refusal(`${AGY_ACP} could not start in ${settings.cwd}`, error);
    }
    const local = withoutSshVariables(env);
    if (launch.signIn.needsLocalSession || !SSH_VARIABLES.some((name) => env[name] !== undefined)) {
      return AgyWorker.#start(launch, settings, local);
    }
    try {
      return await AgyWorker.#start(launch, settings, env);
    } catch (error) {
      if (!foundNoSignIn(error)) throw error;
    }
    if (settings.signal?.aborted === true) throw new EngineShutdownError("agy");
    try {
      const worker = await AgyWorker.#start(launch, settings, local);
      launch.signIn.needsLocalSession = true;
      return worker;
    } catch (error) {
      // A session that opened and then lacked its model had found the sign-in too.
      if (error instanceof ModelNotListedError) launch.signIn.needsLocalSession = true;
      throw error;
    }
  }

  /** Starts the server under `env` and readies its session; every rejection stops the process first. */
  static async #start(launch: AgyLaunch, settings: AgyWorkerSettings, env: NodeJS.ProcessEnv): Promise<AgyWorker> {
    const startedAt = Date.now();
    const warn = (reason: string, sessionId?: string): void => {
      safely(() => launch.onEvent?.({ method: "agy/sessionNotDeleted", params: { reason, sessionId: sessionId ?? null }, receivedAt: Date.now() }));
    };
    const beforeSession = (stop: CommandStop): void => {
      if (stop.outcome.kind === "unconfirmed") warn(AGY_STOP_UNCONFIRMED);
    };
    let client: AcpClient;
    try {
      client = await AcpClient.start({
        name: AGY_ACP,
        file: launch.bin,
        args: ["acp", ...customisationArgs(settings.customisation, settings.workspaces)],
        cwd: settings.cwd,
        env: { ...env, ...settings.guard?.env },
        commands: launch.commands,
        clientInfo: launch.clientInfo,
        permissionPolicy: AGY_PERMISSION_POLICY,
        onInitialisationStop: beforeSession,
        onDecodeFailure: (failure) => launch.onEvent?.({
          method: "transport/decodeFailed",
          params: { byteLength: failure.byteLength, linePrefix: failure.linePrefix },
          receivedAt: Date.now()
        }),
        ...(launch.requestTimeoutMs !== undefined ? { requestTimeoutMs: launch.requestTimeoutMs } : {})
      });
    } catch (error) {
      throw refusal(`${AGY_ACP} could not start in ${settings.cwd}`, error);
    }
    const loaded = Promise.withResolvers<boolean>();
    let offersCompaction: boolean | null = null;
    const noteCommands = (update: AcpSessionUpdate): void => {
      if (update.kind === "available_commands_update") offersCompaction = listsCommand(update, COMPACT_COMMAND);
    };
    // agy lists a session's commands as it opens, which can be before there is a worker to tell.
    let deliver = (update: AcpSessionUpdate): void => {
      noteCommands(update);
      if (settings.customisation !== undefined && listsCommand(update, settings.customisation.marker)) loaded.resolve(true);
    };
    let history: AgyConversation | undefined;
    try {
      const session = await client.newSession({ cwd: settings.cwd, onUpdate: (update) => deliver(update) });
      history = await AgyConversation.opened(session.id, startedAt, launch.bin, settings.cwd, env, warn);
      if (settings.customisation !== undefined) await confirmLoaded(client, loaded, launch.stripLoadTimeoutMs ?? STRIP_LOAD_MS);
      if (session.model !== null) launch.models.note(session.model.values);
      const effort = await applySettings(session, settings);
      const recordOf = (conversation: string): string => agyConversationRecordPath(env, settings.cwd, conversation);
      return new AgyWorker(client, session, history, effort, new AgyAccount(launch.onEvent), recordOf, agyHome(env, settings.cwd), settings.guard ?? null, (worker) => {
        deliver = (update) => {
          noteCommands(update);
          worker.offersCompaction = offersCompaction;
          worker.#listener?.(update);
        };
        worker.offersCompaction = offersCompaction;
      });
    } catch (error) {
      const stop = await client.close();
      if (history === undefined) beforeSession(stop);
      else await history.close(stop.outcome);
      if (error instanceof ModelNotListedError || error instanceof InvalidAgentOptionValueError || error instanceof CapabilityStripUnsupportedError ||
          error instanceof AgyProviderUnreachableError) throw error;
      const signInRefused = error instanceof AcpRequestError && error.code === AGY_AUTHENTICATION_REQUIRED;
      const log = new AgyServerLog(agyHome(env, settings.cwd), client.pid);
      // agy tries an expired sign-in twice, 15 seconds each, so with nothing answering it can outlast the bound on the request.
      if (signInRefused || error instanceof AcpRequestTimeoutError) {
        const outage = await log.renewalOutage();
        if (outage !== null) throw new AgyProviderUnreachableError(signInNotRenewed(error, outage), error);
      }
      if (signInRefused) {
        throw refusal(await log.keyringUnanswered()
          ? "agy could not read its sign-in from this machine's keyring, which gave it no answer, and found none in its token file: " +
            "unlock the keyring, or run `agy` once from an SSH session and sign in there, which keeps the sign-in in the file"
          : "agy is not signed in: run `agy` once and sign in to the account its workers should use", error);
      }
      throw refusal(`${AGY_ACP} opened no session in ${settings.cwd}`, error);
    }
  }

  /** The model the session runs on, as agy names it; null where agy offers no model setting. */
  get model(): string | null {
    return this.session.model?.current ?? null;
  }

  /** Receives this worker's updates and exit; one turn listens at a time. */
  listen(listener: ((update: AcpSessionUpdate) => void) | null, onExit?: (exit: AcpExit) => void): void {
    this.#listener = listener;
    this.#exitListener = onExit;
  }

  /**
   * Judges the steps an earlier turn that ended without a reply left in
   * agy's record: any cut they show, and whether the session is shown to hold
   * the turn's message whole. Null where no turn was left. Called before a
   * held session's next message, so that message is judged on its own, and a
   * retry knows whether the message it would correct reached the worker
   * whole.
   */
  async judgeUnjudged(): Promise<{ reached: boolean; cut: AgyRecordedCut | null } | null> {
    if (this.#unjudged === null) return null;
    const { message } = this.#unjudged;
    this.#unjudged = null;
    const { cut, received } = await this.judgeTurn(message);
    return { cut, reached: received };
  }

  /** What agy's record shows of the turn that just ended, and of its message where `sent` names it. */
  async judgeTurn(sent: string | null): Promise<AgyRecordReading> {
    const reading = await readAgyConversationRecord(this.#record, this.#judgedSteps,
      sent === null ? null : { text: sent, sends: this.#sends.get(sent) ?? 0 });
    this.#judgedSteps = reading.steps;
    return reading;
  }

  /** Whether agy's record gives these words as the model's last message in the turn being played. */
  async wroteLast(message: string): Promise<boolean> {
    const { modelMessage } = await readAgyConversationRecord(this.#record, this.#judgedSteps);
    return modelMessage?.trim() === message;
  }

  /** Why the turn that just replied cannot be answered under the worker's strip, or null. */
  async unprovenStrip(turn: AgyRepliedTurn): Promise<EngineAttemptFailure | null> {
    return await this.guard?.unproven(this.#recordOf, turn) ?? null;
  }

  get #record(): string {
    return this.#recordOf(this.session.id);
  }

  /** Notes that this text is about to be sent into the session. */
  sending(text: string): void {
    this.guard?.sending(this.session.id);
    this.#sends.set(text, (this.#sends.get(text) ?? 0) + 1);
  }

  /** Whether agy's record shows it compacted the conversation in the turn just judged, or in a step written since. */
  async compacted(judged: AgyRecordReading): Promise<boolean> {
    const until = Date.now() + CHECKPOINT_MS;
    for (let reading = judged; ; reading = await this.judgeTurn(null)) {
      if (reading.compacted) return true;
      if (Date.now() >= until) return false;
      await delay(CHECKPOINT_POLL_MS);
    }
  }

  /** Notes a turn that ended without a reply to judge, and its message where the record is to show whether it arrived. */
  leaveUnjudged(message: string | null): void {
    this.#unjudged = { message };
  }

  /** Stops the process; every call shares the one stop. */
  close(): Promise<CommandStop> {
    this.guard?.close();
    this.#stop ??= this.client.close().then(async (stop) => {
      await this.history.close(stop.outcome);
      return stop;
    });
    return this.#stop;
  }

  get closed(): boolean {
    return this.#stop !== null;
  }
}

/** What makes agy take its session for one over SSH; `SSH_AUTH_SOCK` does not. */
const SSH_VARIABLES = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"] as const;

function withoutSshVariables(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const local = { ...env };
  for (const name of SSH_VARIABLES) delete local[name];
  return local;
}

/** Whether agy refused to open a session for want of a sign-in, and not for one an outage kept it from renewing. */
function foundNoSignIn(error: unknown): boolean {
  return error instanceof AgySubstrateRefusedError && !(error instanceof AgyProviderUnreachableError) &&
    error.cause instanceof AcpRequestError && error.cause.code === AGY_AUTHENTICATION_REQUIRED;
}

/** A session's list left out the model asked for. Never leaves `AgyWorker.open`, which finds out why. */
class ModelNotListedError extends Error {
  constructor(readonly model: string, readonly offered: readonly string[]) {
    super(`agy did not list ${model}`);
  }
}

function refusal(detail: string, cause: unknown): AgySubstrateRefusedError {
  const reason = cause instanceof Error ? cause.message : String(cause);
  const refused = new AgySubstrateRefusedError(`${detail}: ${reason}`, cause instanceof Error ? cause : undefined);
  const exit = workerExitStatusOf(cause);
  return exit === null ? refused : attachWorkerExitStatus(refused, exit);
}

function listsCommand(update: AcpSessionUpdate, name: string): boolean {
  const commands = update.kind === "available_commands_update" ? update.body.availableCommands : undefined;
  return Array.isArray(commands) && commands.some((command) => (command as { name?: unknown } | null)?.name === name);
}

/** Waits for the session to list its strip's marker, and rejects where it does not within the bound. */
async function confirmLoaded(client: AcpClient, loaded: PromiseWithResolvers<boolean>, timeoutMs: number): Promise<void> {
  const bound = setTimeout(() => loaded.resolve(false), timeoutMs);
  const ended = client.exited.then((exit) => { throw new AcpExitedError(describeExit(exit)); });
  try {
    if (await Promise.race([loaded.promise, ended])) return;
  } finally {
    clearTimeout(bound);
    ended.catch(() => undefined);
  }
  throw new CapabilityStripUnsupportedError("agy", "requested",
    `the worker's session did not show the strip loaded within ${timeoutMs}ms, and was stopped before its prompt`);
}

/**
 * What agy would show a model for a session, read by pointing its model
 * gateway at a stand-in that refuses every request, so no model is called
 * and the operator's sign-in is not used.
 */
async function readPromptSurface(
  launch: AgyLaunch, { cwd, customisation, workspaces, env, signal }: AgySurfaceRequest
): Promise<AgyPromptSurface | null> {
  signal.throwIfAborted();
  const provider = await startCaptureProvider();
  try {
    const worker = await AgyWorker.open({
      ...launch,
      // The stand-in's list says nothing of what the provider serves.
      models: new AgyModelListing(async () => null),
      env: { ...launch.env, ...env, AGY_LLM_GATEWAY_URL: provider.origin, AGY_LLM_GATEWAY_API_KEY: "stand-in", AGY_LLM_GATEWAY_MODELS: "gemini-4-hydrogen" }
    }, { cwd, customisation, workspaces });
    const abort = (): void => { void worker.close(); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      await worker.session.prompt("hello");
    } finally {
      signal.removeEventListener("abort", abort);
      await worker.close();
    }
    return agyPromptSurface(provider.requests());
  } finally {
    await provider.close();
  }
}

/**
 * Sets the dispatch's model and level on a fresh session and returns the
 * level it runs at. The model is checked against the session's own list
 * before it is asked for, and one missing there rejects with
 * `ModelNotListedError`; a level is checked against the levels agy lists once the model is
 * set. A model with a single level offers no setting: a level asked of it
 * is accepted where it is that model's one level and refused otherwise.
 *
 * agy opens a session even where it could not fetch its model list, and
 * that session offers no model setting. Nothing asked for can be judged
 * then, so the dispatch is refused for the provider and not for the name.
 */
async function applySettings(session: AcpSession, settings: AgyWorkerSettings): Promise<string | null> {
  if (session.model === null && (settings.model !== undefined || settings.effort !== undefined)) {
    throw new AgyProviderUnreachableError(`${AGY_ACP} opened a session with no models to choose from: ${NO_MODEL_LIST}`);
  }
  if (settings.model !== undefined) {
    const offered = session.model?.values ?? [];
    if (!offered.includes(settings.model)) throw new ModelNotListedError(settings.model, offered);
    try {
      await session.setModel(settings.model);
    } catch (error) {
      if (error instanceof AcpRequestError && error.code === AGY_INVALID_PARAMS) {
        throw new InvalidAgentOptionValueError("model", settings.model, `a model agy serves (${error.message})`);
      }
      throw error;
    }
  }
  const model = session.model?.current ?? settings.model ?? "the default model";
  const levels = session.thoughtLevel;
  if (levels === null) {
    const sole = soleLevelOf(model);
    if (settings.effort !== undefined && settings.effort !== sole) {
      throw new InvalidAgentOptionValueError("effort", settings.effort,
        sole === null ? `absent — agy offers no thought level for ${model}` : `${sole}, the one level agy offers for ${model}`);
    }
    return sole;
  }
  if (settings.effort === undefined) return levels.current;
  if (!levels.values.includes(settings.effort)) {
    throw new InvalidAgentOptionValueError("effort", settings.effort,
      `one of ${levels.values.join(" | ")} (the thought levels agy offers for ${model})`);
  }
  if (levels.current !== settings.effort) {
    try {
      await session.setThoughtLevel(settings.effort);
    } catch (error) {
      if (error instanceof AcpRequestError && error.code === AGY_INVALID_PARAMS) {
        throw new InvalidAgentOptionValueError("effort", settings.effort, `a thought level agy serves for ${model} (${error.message})`);
      }
      throw error;
    }
  }
  return session.thoughtLevel?.current ?? settings.effort;
}

function soleLevelOf(model: string): string | null {
  return SOLE_LEVEL_SUFFIX.exec(model)?.[1] ?? null;
}

/**
 * The models agy offers and the canonical levels each serves, read once
 * from a session that is never prompted, so effort resolution can clamp a
 * level before a worker is dispatched.
 */
interface AgyModelCatalogue {
  defaultModel: string | null;
  levels: ReadonlyMap<string, ServedEffortLevels | null>;
}

async function readCatalogue(launch: AgyLaunch, cwd: string): Promise<AgyModelCatalogue> {
  const worker = await AgyWorker.open(launch, { cwd });
  try {
    // Without a list there is nothing to keep: a later reading may find the provider back.
    if (worker.session.model === null) throw new AgyProviderUnreachableError(`${AGY_ACP} listed no models: ${NO_MODEL_LIST}`);
    const defaultModel = worker.model;
    const levels = new Map<string, ServedEffortLevels | null>();
    for (const model of worker.session.model?.values ?? []) {
      await worker.session.setModel(model);
      const offered = worker.session.thoughtLevel?.values ?? [];
      const sole = soleLevelOf(model);
      const canonical = worker.session.thoughtLevel === null ? (sole === null ? [] : [sole]) : offered.filter(isCanonicalEffort);
      levels.set(model, canonical.length === 0 ? null : Object.fromEntries(canonical.map((level) => [level, level])));
    }
    return { defaultModel, levels };
  } finally {
    await worker.close();
  }
}

/** The models a fresh session lists, or null where agy could not fetch them. */
async function readModelList(launch: AgyLaunch, cwd: string): Promise<readonly string[] | null> {
  let worker: AgyWorker;
  try {
    worker = await AgyWorker.open(launch, { cwd });
  } catch (error) {
    if (error instanceof AgyProviderUnreachableError) return null;
    throw error;
  }
  const offered = worker.session.model?.values ?? null;
  await worker.close();
  return offered;
}

/** Why the harness cancelled the turn. */
type AgyTurnStop =
  | { kind: "deadline" }
  | { kind: "whitespace" }
  | { kind: "background-silence"; commands: string[] }
  /** A turn agy was starting could not be let through under the worker's strip. */
  | { kind: "strip-refused"; failure: EngineAttemptFailure }
  /** agy's own notice ended the turn while its shell commands still ran. */
  | { kind: "notice"; notice: string };

/** How one turn ended, with everything it showed on the way. */
interface AgyTurn {
  ending:
    | AgyTurnStop
    | { kind: "replied"; reply: AcpPromptResult }
    | { kind: "rejected"; error: AcpRequestError }
    | { kind: "invalid-reply"; error: AcpProtocolError }
    | { kind: "lost"; error: Error };
  /**
   * The replies to the turn's message and to any blank one that took it up
   * again. The last may precede the end of the attempt.
   */
  replies: AcpPromptResult[];
  /** An RPC error received after cancellation, kept alongside the stop reason. */
  cancellationError?: AcpRequestError;
  /** The last message since the turn's latest tool call: the answer, where the turn ends in one. */
  finalText: string;
  /** agy's own notice, where that is the turn's last message; null where the turn ends in anything else. */
  notice: string | null;
  /** The provider's error behind that notice, or null where agy's log shows none. */
  loggedError: AgyReportedError | null;
  /** agy's words for the outage that kept it from renewing its sign-in, where it refused the prompt for want of one; else null. */
  renewalOutage: string | null;
  /** Every message of the turn. */
  written: MessageTexts;
  startedAt: number;
  firstDeltaAt: number | null;
  endedAt: number;
  /** The turn as it was exchanged, one JSON value per line. */
  transcript: string[];
  artifact: EngineTranscriptArtifact;
  /** Stops of the turn's worker, for the attempt's account: the caller adds the stop of a worker that is gone or was stopped. */
  stops: CommandStop[];
  /**
   * Whether the session is known to hold the turn's message. A turn stopped
   * before agy answered it leaves that to its record (`judgeUnjudged`).
   */
  reached: boolean;
  /** The cut agy's own record shows in the turn's message, or null where it shows none. */
  promptCut: AgyRecordedCut | null;
  /** Why the turn's reply cannot be an answer under the worker's strip, or null. */
  unprovenStrip: EngineAttemptFailure | null;
  /** Whether the worker's model was let see the turn's message. */
  shown: boolean;
  /** Whether agy's record shows it compacted the conversation during the turn. */
  compacted: boolean;
  /** The file the turn's task went to, where it was too long to send in the message. */
  taskFile: TaskFile | null;
}

/** Track agy's shell commands by tool-call ID, including updates that only name the ID. */
function trackCommand(commands: Set<string>, { name, toolCallId, status }: JsonObject): void {
  if (typeof toolCallId !== "string") return;
  if (status === "completed" || status === "failed") {
    commands.delete(toolCallId);
  } else if (name === "run_command" && (status === "pending" || status === "in_progress")) {
    commands.add(toolCallId);
  }
}

/**
 * One wait, after a message's reply, for the turn agy starts by itself. Every
 * timer armed for the wait is its own and ends with it, so none reaches the
 * message sent next or a later turn.
 */
class FollowUpWait {
  #outcome = Promise.withResolvers<AcpExit | null>();
  #timers = new Map<"settle" | "silence" | "restart", NodeJS.Timeout>();
  #over = false;

  /** Resolves as the wait ends: with the worker's exit where that ended it, else null. */
  get ended(): Promise<AcpExit | null> {
    return this.#outcome.promise;
  }

  get over(): boolean {
    return this.#over;
  }

  /** Arms a timer in place of the last of its name. */
  arm(name: "settle" | "silence" | "restart", ms: number, act: () => void): void {
    this.disarm(name);
    if (!this.#over) this.#timers.set(name, setTimeout(act, ms));
  }

  disarm(...names: ("settle" | "silence" | "restart")[]): void {
    for (const name of names) clearTimeout(this.#timers.get(name));
  }

  end(exit: AcpExit | null = null): void {
    this.#over = true;
    this.disarm(...this.#timers.keys());
    this.#outcome.resolve(exit);
  }
}

/**
 * Holds the attempt open across agy's out-of-turn command updates and
 * automatic response. The deadline and whitespace bound still apply, and
 * silence after the prompt reply has a bound of its own. A stripped worker
 * also answers to its guard: a turn it stopped for listing a new skill is
 * taken up again, a strip that can no longer be delivered ends the turn, and
 * a reply is an answer only once every turn behind it is known to be checked.
 * A turn sent to compact the conversation (`compacting`) gives no answer.
 */
async function runTurn(
  worker: AgyWorker, sent: DeliverableMessage, timeoutMs: number | undefined, context: EngineAttemptContext, compacting = false
): Promise<AgyTurn> {
  const { message, taskFile } = sent;
  const artifact: EngineTranscriptArtifact = {
    filename: "transcript.agy.jsonl", format: "jsonl", source: "agy acp session/update stream",
    sessionId: worker.session.id, content: null
  };
  worker.history.startTurn(artifact);
  await worker.log.startTurn();
  const startedAt = Date.now();
  const turn: AgyTurn = {
    ending: { kind: "lost", error: new Error("unsettled") },
    replies: [], finalText: "", notice: null, loggedError: null, renewalOutage: null, written: new MessageTexts(), startedAt, firstDeltaAt: null, endedAt: startedAt,
    transcript: [], artifact,
    stops: [],
    reached: false,
    promptCut: null,
    unprovenStrip: null,
    shown: worker.guard === null,
    compacted: false,
    taskFile
  };
  let stopping: AgyTurnStop | null = null;
  let grace: NodeJS.Timeout | undefined;
  /** The wait in force, from a reply that leaves agy at work until its follow-up settles. */
  let wait: FollowUpWait | null = null;
  const stop = (reason: AgyTurnStop): void => {
    if (stopping !== null) return;
    stopping = reason;
    wait?.disarm("settle", "silence", "restart");
    worker.session.cancel();
    // The stop is the caller's to account: it finds the worker closed.
    grace = setTimeout(() => { void worker.close(); }, CANCEL_GRACE_MS);
  };
  const whitespace = new WhitespaceStream(startedAt, () => stop({ kind: "whitespace" }));
  const deadline = timeoutMs === undefined ? undefined : setTimeout(() => stop({ kind: "deadline" }), timeoutMs);
  const commands = new Set<string>();
  const { guard } = worker;
  const resetSilence = (waiting: FollowUpWait): void => {
    waiting.arm("silence", FOLLOW_UP_SILENCE_MS, () => stop({ kind: "background-silence", commands: [...commands] }));
  };
  /**
   * Ends the turn on a notice that came while agy was still at work, unless
   * the words are the worker's own. agy may follow up on its commands later,
   * but the request the notice stands for has failed; cancelling ends them,
   * so a held session does not answer its next message with them. Reading
   * whose words they are takes time, so the notice counts for nothing once
   * its wait is over or it is `superseded` by something later.
   */
  const failOn = async (notice: string, waiting: FollowUpWait, superseded: () => boolean): Promise<void> => {
    const own = await worker.wroteLast(notice);
    if (own || waiting.over || stopping !== null || superseded()) return;
    stop({ kind: "notice", notice });
    // With no command left to cancel, nothing would show that the cancel took.
    if (commands.size === 0) waiting.end();
  };
  /** Sets aside what the worker has said so far, which something after it showed to be no answer. */
  const supersede = (): void => {
    turn.finalText = "";
    turn.written.end();
  };
  let seen = false;
  let messageId: unknown;
  let noticeMessageId: unknown;
  worker.listen((update) => {
    turn.transcript.push(JSON.stringify({ type: "update", at: new Date(update.receivedAt).toISOString(), update: update.body }));
    if (!seen) {
      seen = true;
      safely(() => context.onLiveEvidence?.());
    }
    const waiting = wait;
    const text = update.kind === "agent_message_chunk" ? acpUpdateText(update) : null;
    if (text !== null) {
      waiting?.disarm("settle");
      turn.firstDeltaAt ??= update.receivedAt;
      turn.written.add(update.body.messageId, text);
      // A message with nothing in it leaves the one before it as the last.
      const { latest } = turn.written;
      if (latest.trim().length > 0 || turn.finalText.trim().length === 0) turn.finalText = latest;
      whitespace.observeText(text);
      // A chunk that continues a message is the worker's own words.
      const opensMessage = update.body.messageId === undefined || update.body.messageId !== messageId;
      messageId = update.body.messageId;
      // Blank text after a notice, unless it names the notice's own message, says nothing of whose words the notice is.
      const continuesNotice = messageId !== undefined && messageId === noticeMessageId;
      if (continuesNotice || text.trim().length > 0) {
        turn.notice = opensMessage && AGY_NOTICE.test(text) ? text.trim() : null;
        noticeMessageId = turn.notice === null ? undefined : messageId;
      }
      // agy sends no usage after a notice that ends the automatic follow-up.
      const { notice } = turn;
      if (notice !== null && waiting !== null && stopping === null) {
        // Only words sent with nothing left running can be the follow-up itself.
        const last = commands.size === 0;
        waiting.arm("settle", FOLLOW_UP_SETTLE_MS, () => {
          if (last) waiting.end();
          else void failOn(notice, waiting, () => turn.notice !== notice);
        });
      }
    } else if (update.kind === "tool_call" || update.kind === "tool_call_update") {
      // News of a running command does not put off a notice's check.
      if (update.kind === "tool_call" || turn.notice === null) waiting?.disarm("settle");
      const { toolCallId, status } = update.body;
      const backgroundCommand = typeof toolCallId === "string" && commands.has(toolCallId);
      trackCommand(commands, update.body);
      // After end_turn, cancel can end a background command without a second
      // prompt reply. A failed update for the last outstanding command is
      // evidence of cancellation; an unrelated tool failure is not.
      if (stopping !== null && backgroundCommand && status === "failed" && commands.size === 0) waiting?.end();
      supersede();
      // A command that ends after a notice is no word from the model.
      if (update.kind === "tool_call") turn.notice = null;
      whitespace.observeActivity();
    } else if (update.kind === "agent_thought_chunk" || update.kind === "plan") {
      waiting?.disarm("settle");
      whitespace.observeActivity();
    } else if (update.kind === "usage_update") {
      // The model spoke last, so its words are not a notice.
      waiting?.disarm("settle");
      turn.notice = null;
      const { used, size } = update.body;
      // agy reports nothing used before its first model call.
      if (isTokenCount(used) && used > 0) {
        worker.contextTokens = used;
        safely(() => context.onContext?.({ tokens: used, window: isTokenCount(size) && size > 0 ? size : null }));
      }
    }
    if (waiting !== null && !waiting.over && stopping === null) {
      if (update.kind === "usage_update" && commands.size === 0 && turn.finalText.trim().length > 0) {
        // The automatic response has no RPC reply. After its text and usage
        // update, leave room for a tool announcement from the same model
        // step, and for another turn still being checked.
        waiting.arm("settle", FOLLOW_UP_SETTLE_MS, () => { if (guard?.checking !== true) waiting.end(); });
      }
      resetSilence(waiting);
    }
    safely(() => context.onOutput?.());
  }, (exit) => wait?.end(exit));
  /** Ends the wait for a follow-up that was stopped, unless agy starts it again by itself. */
  const awaitRestart = (waiting: FollowUpWait): void => {
    if (stopping === null) waiting.arm("restart", STOPPED_TURN_RESTART_MS, () => waiting.end());
    else if (commands.size === 0) waiting.end();
  };
  guard?.watch({
    // A follow-up starting now has nothing to show until it is answered.
    onTurnStart: () => wait?.disarm("restart", "settle"),
    onTurnStopped: () => { if (wait !== null) awaitRestart(wait); },
    onRefused: (failure) => stop({ kind: "strip-refused", failure })
  });
  const converse = async (text: string): Promise<AcpPromptResult> => {
    wait = null;
    turn.transcript.push(JSON.stringify({ type: "prompt", at: new Date().toISOString(), text }));
    worker.sending(text);
    let left: string | null = null;
    const reply = await worker.session.prompt(text, (reply) => {
      turn.replies.push(reply);
      turn.transcript.push(JSON.stringify({ type: "reply", at: new Date().toISOString(), reply: reply.reply }));
      if (stopping === null && reply.stopReason === "end_turn" && (commands.size > 0 || guard?.checking === true)) {
        left = turn.notice;
        supersede();
        turn.notice = null;
        wait = new FollowUpWait();
        resetSilence(wait);
        if (guard?.leftStopped === true) awaitRestart(wait);
      }
    });
    // Set as the reply was read, which the compiler does not see.
    const waiting = wait as FollowUpWait | null;
    if (waiting !== null) {
      if (left !== null) await failOn(left, waiting, () => false);
      const exit = await waiting.ended;
      if (exit !== null) {
        const error = new AcpExitedError(describeExit(exit));
        throw attachWorkerExitStatus(error, { exitCode: exit.exitCode, signal: exit.signal });
      }
    }
    return reply;
  };
  try {
    let reply = await converse(message);
    while (guard?.leftStopped === true && stopping === null) {
      turn.shown ||= guard.showedMessage;
      supersede();
      // Whitespace the stopped turn showed says nothing of the message that takes it up.
      whitespace.observeActivity();
      reply = await converse(BLANK_MESSAGE);
    }
    turn.ending = stopping ?? { kind: "replied", reply };
  } catch (error) {
    if (error instanceof AcpProtocolError) {
      turn.transcript.push(JSON.stringify({ type: "invalid-reply", at: new Date().toISOString(), message: error.message }));
    }
    if (stopping !== null) {
      turn.ending = stopping;
      if (error instanceof AcpRequestError) turn.cancellationError = error;
    } else if (error instanceof AcpRequestError) {
      turn.ending = { kind: "rejected", error };
    } else if (error instanceof AcpProtocolError) {
      turn.ending = { kind: "invalid-reply", error };
    } else {
      turn.ending = { kind: "lost", error: error instanceof Error ? error : new Error(String(error)) };
    }
  } finally {
    clearTimeout(deadline);
    clearTimeout(grace);
    (wait as FollowUpWait | null)?.end();
    whitespace.clear();
    worker.listen(null);
    guard?.watch(null);
    turn.shown ||= guard?.showedMessage === true;
    turn.endedAt = Date.now();
  }
  const ending = turn.ending as AgyTurn["ending"];
  const holds = repliesShowMessageHeld(turn);
  // Only a reply can pass for an answer, so only a replied turn is judged.
  if (ending.kind === "replied") {
    const judged = await worker.judgeTurn(message);
    const { cut, received, modelMessage } = judged;
    turn.promptCut = cut;
    turn.reached = holds ?? received;
    if (turn.notice !== null && modelMessage?.trim() === turn.notice) turn.notice = null;
    // A timer or subagent the failed turn left would wake the session during its next message.
    if (turn.notice !== null) worker.session.cancel();
    turn.unprovenStrip = await worker.unprovenStrip({
      // agy gathers no skills for a compaction and may run no hook for it, so it is held only to the responses beside it.
      answered: !compacting && ending.reply.stopReason === "end_turn" && turn.notice === null,
      metered: !compacting && turn.replies.some(({ usage }) => usage !== null)
    });
    turn.compacted = compacting && turnCompleted(turn) ? await worker.compacted(judged) : judged.compacted;
    if (turn.compacted && !compacting) {
      // The record does not say how full the context was when agy chose to compact it.
      safely(() => context.onCompacted?.({ nativeSession: worker.session.id, tokensBefore: null, tokensAfter: worker.contextTokens }));
    }
  } else {
    turn.reached = holds ?? false;
    worker.leaveUnjudged(holds === null ? message : null);
    if (ending.kind === "notice") turn.notice = ending.notice;
  }
  if (turn.notice !== null) turn.loggedError = await worker.log.turnError();
  if (ending.kind === "rejected" && ending.error.code === AGY_AUTHENTICATION_REQUIRED) {
    turn.renewalOutage = await worker.log.renewalOutage();
  }
  return turn;
}

function safely(observe: () => void): void {
  try { observe(); } catch { /* Observability cannot fail a turn. */ }
}

/** Turns a reply's counts into the shared breakdown: agy's input excludes the cached share, and its output includes the thought tokens. */
function breakdownOf(usage: Partial<AcpUsage>): TokenUsageBreakdown {
  const counts = new TokenCountReader();
  const cachedRead = counts.optional(usage.cachedReadTokens) ?? 0;
  const cachedWrite = counts.optional(usage.cachedWriteTokens);
  const reportedTotal = counts.optional(usage.totalTokens);
  // The total covers a share the reply leaves out.
  const share = (value: unknown): number => (reportedTotal === undefined ? counts.required(value) : counts.optional(value)) ?? 0;
  const input = share(usage.inputTokens);
  const output = share(usage.outputTokens);
  const thought = counts.optional(usage.thoughtTokens);
  return {
    inputTokens: input,
    cachedInputTokens: cachedRead + (cachedWrite ?? 0),
    ...(cachedWrite !== undefined ? { cacheCreationInputTokens: cachedWrite } : {}),
    outputTokens: output,
    ...(thought !== undefined ? { reasoningOutputTokens: thought } : {}),
    totalTokens: reportedTotal ?? input + cachedRead + (cachedWrite ?? 0) + output,
    ...counts.mark
  };
}

/**
 * What one worker's turns are accounted under: its session's usage, summed
 * across its turns. Each worker holds its own, so the totals of a session
 * that replaced a dead one start from that session's first turn.
 */
class AgyAccount {
  #total: TokenUsageBreakdown | null = null;
  #turns = 0;
  #onEvent: ((event: RuntimeEvent) => void) | undefined;

  constructor(onEvent: ((event: RuntimeEvent) => void) | undefined) {
    this.#onEvent = onEvent;
  }

  /**
   * Records the usage of a turn's replies, reports it, and returns its
   * events: none where no reply carried any. Where another reply did, one
   * that carried none is spend agy did not tell.
   */
  usage(worker: AgyWorker, replies: readonly AcpPromptResult[], context: EngineAttemptContext): TokenUsageEvent[] {
    if (replies.every((reply) => reply.usage === null)) return [];
    return replies.map(({ usage }) => this.#reply(worker, usage ?? {}, context)).filter((event) => event !== null);
  }

  #reply(worker: AgyWorker, usage: Partial<AcpUsage>, context: EngineAttemptContext): TokenUsageEvent | null {
    const last = breakdownOf(usage);
    if (last.totalTokens === 0 && last.unreadable === undefined) return null;
    this.#total = addUsage(this.#total, last);
    this.#turns += 1;
    const threadId = worker.session.id;
    const turnId = `${threadId}:agy-${this.#turns}`;
    const raw: JsonObject = {
      threadId, turnId, model: worker.model, tokenUsage: { last: { ...last }, total: { ...this.#total } }, usage: { ...usage }
    };
    const event: TokenUsageEvent = { threadId, turnId, last, total: this.#total, raw };
    safely(() => context.onUsage?.(event));
    safely(() => this.#onEvent?.({ method: "thread/tokenUsage/updated", params: raw, receivedAt: Date.now() }));
    return event;
  }
}

/**
 * Whether agy ran the turn to its end. A reply that gives another stop reason
 * ended it early, and a notice stands where the model's request failed. What
 * Ensemble then makes of a completed turn's answer does not count here.
 */
function turnCompleted({ ending, notice }: AgyTurn): boolean {
  return ending.kind === "replied" && ending.reply.stopReason === "end_turn" && notice === null;
}

/**
 * What a turn showed, as an attempt result with no failure yet: all its text,
 * its usage (accounted and reported here), its transcript and agy's own
 * diagnostics.
 */
function turnEvidence(worker: AgyWorker, turn: AgyTurn, context: EngineAttemptContext): EngineAttemptResult {
  const ending = turn.ending;
  const usageEvents = worker.account.usage(worker, turn.replies, context);
  const requestError = ending.kind === "rejected" ? ending.error : turn.cancellationError;
  turn.artifact.content = `${turn.transcript.join("\n")}\n`;
  if (!turnCompleted(turn)) turn.artifact.partial = true;
  const model = worker.model;
  const { guard } = worker;
  const stripHeld = ending.kind !== "strip-refused" && turn.unprovenStrip === null;
  return {
    text: turn.written.all,
    ...(guard !== null ? { stripEnforcement: stripHeld ? guard.enforcement : {} } : {}),
    ...(model !== null ? { resolvedModel: model } : {}),
    ...(worker.effort !== null ? { resolvedEffort: worker.effort } : {}),
    deltaText: turn.written.all,
    durationMs: turn.endedAt - turn.startedAt,
    firstDeltaMs: turn.firstDeltaAt === null ? null : turn.firstDeltaAt - turn.startedAt,
    items: {},
    tokenUsageEvents: usageEvents,
    transcripts: [turn.artifact],
    diagnostics: {
      agy: {
        session_id: worker.session.id,
        stop_reason: turn.replies.at(-1)?.stopReason ?? null,
        ...(requestError !== undefined ? { error: { code: requestError.code ?? null, message: requestError.message } } : {}),
        ...(turn.loggedError !== null ? { logged_error: { ...turn.loggedError } } : {}),
        ...(turn.promptCut !== null
          ? { prompt_cut: { kept_bytes: turn.promptCut.keptBytes, cut_bytes: turn.promptCut.cutBytes, record: turn.promptCut.record } }
          : {}),
        ...taskFileDiagnostics(turn.taskFile)
      },
      ...unestablishedStopDiagnostics(turn.stops)
    }
  };
}

/**
 * Settles a turn's evidence as the attempt's outcome: the answer, or a
 * returned failure the runtime's retry rule governs, which keeps all the
 * worker wrote. A deadline and the whitespace bound throw, carrying the
 * evidence, as they do on every engine. A turn that gave no answer of its own
 * fails for its own reason, whatever its strip shows.
 */
function settleTurn(evidence: EngineAttemptResult, turn: AgyTurn, sessionId: string, timeoutMs: number | undefined): EngineAttemptResult {
  const ending = turn.ending;
  const modelless = evidence.resolvedModel === undefined;
  switch (ending.kind) {
    case "replied":
      if (turn.notice !== null) {
        evidence.attemptFailure = noticeFailure(turn.notice, turn.loggedError, modelless);
      } else if (turn.promptCut !== null) {
        evidence.attemptFailure = { kind: "agy-prompt-cut", message: promptCutMessage(turn.promptCut) };
      } else if (ending.reply.stopReason !== "end_turn") {
        evidence.attemptFailure = { kind: "agy-stop-reason", message: `agy ended the turn with stop reason ${JSON.stringify(ending.reply.stopReason)}` };
      } else if (turn.unprovenStrip !== null) {
        evidence.attemptFailure = turn.unprovenStrip;
      } else if (turn.finalText.trim().length === 0 && turn.written.all.trim().length > 0) {
        evidence.attemptFailure = {
          kind: "empty-output", message: "agy's turn ended with no text after its last tool call, so the worker gave no answer"
        };
      } else {
        evidence.text = turn.finalText;
      }
      return evidence;
    case "deadline": {
      const error = new TurnTimeoutError(`agy turn timed out after ${timeoutMs}ms`, { kind: "turn", timeoutMs: timeoutMs ?? 0, threadId: sessionId });
      throw attachPartialWorkerText(attachFailedTurnResult(error, evidence), turn.written.all);
    }
    case "whitespace":
      throw attachPartialWorkerText(attachFailedTurnResult(new WhitespaceStreamError(), evidence), turn.written.all);
    case "notice":
      evidence.attemptFailure = noticeFailure(ending.notice, turn.loggedError, modelless);
      return evidence;
    case "strip-refused":
      evidence.attemptFailure = ending.failure;
      return evidence;
    case "background-silence": {
      const waitingFor = ending.commands.length > 0
        ? `background tool calls ${ending.commands.join(", ")}`
        : "the automatic follow-up";
      evidence.attemptFailure = {
        kind: "agy-background-silence",
        message: `agy sent no session updates for ${FOLLOW_UP_SILENCE_MS / 60_000} minutes while waiting for ${waitingFor}`
      };
      return evidence;
    }
    case "rejected":
      if (turn.renewalOutage !== null) {
        evidence.attemptFailure = { kind: "agy-provider-unreachable", message: signInNotRenewed(ending.error, turn.renewalOutage) };
        return evidence;
      }
      evidence.attemptFailure = ending.error.code === AGY_AUTHENTICATION_REQUIRED
        ? { kind: "agy-sign-in-required", message: `agy refused the prompt for want of a sign-in (run \`agy\` and sign in): ${ending.error.message}` }
        : { kind: "agy-prompt-error", message: ending.error.message };
      return evidence;
    case "invalid-reply":
      evidence.attemptFailure = { kind: "agy-invalid-prompt-reply", message: ending.error.message };
      return evidence;
    case "lost": {
      evidence.attemptFailure = { kind: "agy-worker-lost", message: `the agy worker ended before its turn did: ${ending.error.message}` };
      const exit = workerExitStatusOf(ending.error);
      if (exit !== null) evidence.workerExit = exit;
      return evidence;
    }
  }
}

/** agy 1.6.2's wordings for a used-up allowance, and the provider's status where agy passes that on. */
const QUOTA_REACHED = /\bquota reached\b|\bexhausted your (?:quota|capacity)\b|\bprepaid balance is insufficient\b|\bresource_exhausted\b/i;
/** agy 1.6.2's own wording for an overloaded provider when no provider error is parsed. */
const PROVIDER_HIGH_TRAFFIC = /^(?:our )?servers are experiencing high traffic\b/i;

/** Whether a parsed provider error is Google's 503 UNAVAILABLE overload. */
function isOverloadError(error: AgyReportedError): boolean {
  return error.status === 503 && error.name.toUpperCase() === "UNAVAILABLE";
}

/** What it says, on 1.6.3, once its retries on a connection that breaks are spent. */
const PROVIDER_CONNECTION_LOST = /\bnetwork issue connecting to the server\b/i;
/** Its wording for a provider's 504 or 408. */
const PROVIDER_TIMED_OUT = /\btimed out waiting for a response from the server\b/i;
/** The whole of a server error's standard wording, which stands for its status where agy shows none. */
const SERVER_ERROR_WORDS = /^(?:internal (?:server )?error(?: encountered)?|bad gateway|service (?:temporarily )?unavailable|gateway time-?out)\.?$/i;
/** How a turn ends in a session that has no model to run on. */
const NO_MODEL_TO_RUN = /\bplan model not specified\b/i;

/** Why a session has no models, for the operator. */
const NO_MODEL_LIST = "agy could not fetch its model list, so its provider is out of reach or is answering with errors";

/** The failure of a session or prompt agy had no sign-in for because of `outage`, its log's words. The sign-in itself may be good. */
function signInNotRenewed(failed: Error, outage: string): string {
  const why = outage.startsWith("token refresh failed: oauth2: ") ? "answered with an error" : "could not be reached";
  return `agy could not renew its sign-in because its provider ${why}: ${failed.message} (in agy's log: ${outage})`;
}

/**
 * Whether the provider's error is an outage: a 5xx, or the 408 agy words as
 * it words a 504, that no name puts on the request. A name in the response
 * counts too, read from the notice as well since agy's log cuts a long one.
 */
function isProviderOutage(error: AgyReportedError, words: string): boolean {
  return (isServerErrorStatus(error.status) || error.status === 408) &&
    ![error.message, agyReportedError(words)?.message ?? words].some((message) => namesRequestFault([error.name], message));
}

/** The notice as a failure's message, with the status and name agy's log gives the error where the notice leaves them out. */
function noticeMessage(notice: string, logged: AgyReportedError | null): string {
  const message = `${AGY_NOTICE_FAILURE_PREFIX}${notice}`;
  return logged === null || notice.includes(reportedStatus(logged)) ? message : `${message} (in agy's log: ${reportedStatus(logged)})`;
}

/** The error's name and status, as agy writes the two in a notice and in its log. */
function reportedStatus({ name, status }: AgyReportedError): string {
  return `${name} (code ${status})`;
}

/**
 * What a turn that ended in agy's own notice failed with. `logged` is the
 * provider's error in agy's log, or null where it shows none; the head of the
 * notice then stands in for it. A used-up quota is read from the notice's own
 * words, whatever it quotes, and never where the error's name puts the fault on
 * the request. Overload (503 `UNAVAILABLE`), rate limit
 * (429) and server errors are judged from that parsed error; agy's own
 * high-traffic, lost-connection, timeout and server-error wordings count
 * only where no provider error was parsed, since a provider can quote the
 * same in a refused request. A 401, or a refusal whose words or name reject
 * the credential, is made a credential failure by the runtime's diagnosis
 * (`diagnoseAttemptFailure`). `modelless` is a turn whose session has no
 * model to run on, which agy opens where it could not fetch its model list.
 */
function noticeFailure(notice: string, logged: AgyReportedError | null, modelless: boolean): EngineAttemptFailure {
  const message = noticeMessage(notice, logged);
  const words = agyNoticeWords(notice);
  const error = logged ?? agyReportedError(words);
  const refusesRequest = error !== null && error.status !== 429 && namesRequestFault([error.name], error.message);
  if (!refusesRequest && saysOutright(words, QUOTA_REACHED)) return { kind: "agy-quota-reached", message };
  if (error !== null) {
    if (isOverloadError(error)) return { kind: "agy-overloaded", message };
    if (error.status === 429) return { kind: "agy-rate-limited", message };
    return { kind: isProviderOutage(error, words) ? "agy-provider-error" : "agy-turn-error", message };
  }
  if (PROVIDER_HIGH_TRAFFIC.test(words)) return { kind: "agy-overloaded", message };
  if (PROVIDER_CONNECTION_LOST.test(notice)) return { kind: "agy-provider-unreachable", message };
  if (modelless && NO_MODEL_TO_RUN.test(notice)) return { kind: "agy-provider-unreachable", message: `${message} (${NO_MODEL_LIST})` };
  if (PROVIDER_TIMED_OUT.test(notice) || SERVER_ERROR_WORDS.test(words)) return { kind: "agy-provider-error", message };
  return { kind: "agy-turn-error", message };
}

/** What a turn whose message agy cut failed with: what agy kept and cut, and where it says so. */
function promptCutMessage(cut: AgyRecordedCut): string {
  return `agy showed the worker the first ${cut.keptBytes} bytes of this turn's message, its own wrapper included, ` +
    `and cut the last ${cut.cutBytes} without an error (its record ${cut.record} marks the step <truncated ${cut.cutBytes} bytes>), ` +
    "so the worker's reply was set aside; shorten the prompt, or dispatch it on an engine that takes longer prompts";
}

/**
 * The shutdown a turn cut short by the run's ending throws, carrying what
 * the turn had shown — its text, usage and transcript — so the interrupted
 * attempt keeps them.
 */
function shutdownWithEvidence(turn: AgyTurn, evidence: EngineAttemptResult): EngineShutdownError {
  return attachPartialWorkerText(attachFailedTurnResult(new EngineShutdownError("agy"), evidence), turn.written.all);
}

/** The stop reasons agy gives a turn that had begun. `cancelled` can precede that. */
const WORKED_STOP_REASONS: ReadonlySet<string> = new Set(["end_turn", "max_tokens", "max_turn_requests"]);

/**
 * Whether what agy answered shows the session holding the turn's message, or
 * null where it settles nothing and agy's record is to say. Read from the
 * answers and not from how the turn ended, since a stop of the harness's
 * hides an answer that came after it. ACP drops a `refusal`'s message from
 * the session, and agy may have written a message to its record before it
 * refused it, so neither a refusal nor an error is left to the record.
 */
function repliesShowMessageHeld(turn: AgyTurn): boolean | null {
  if (turn.replies.some((reply) => reply.stopReason === "refusal")) return false;
  if (turn.replies.some((reply) => WORKED_STOP_REASONS.has(reply.stopReason))) return true;
  return turn.ending.kind === "rejected" || turn.cancellationError !== undefined ? false : null;
}

function harnessStopped(ending: AgyTurn["ending"]): ending is AgyTurnStop {
  return ["deadline", "whitespace", "background-silence", "strip-refused", "notice"].includes(ending.kind);
}

interface AgyInvocationOptions {
  prompt: string;
  options: EngineTurnOptions;
  cwd: string;
  launch: AgyLaunch;
  files: TaskFiles;
  onClose: (closed: AgyEngineInvocation) => void;
}

/**
 * One one-shot worker: each attempt opens its own `agy acp` worker and
 * stops it when the turn ends, so the stop — and anything it could not
 * establish within its reach — is that attempt's to disclose. A retry's
 * fresh session is told of a failure it can mend, as a one-shot Codex or
 * opencode retry is.
 */
export class AgyEngineInvocation implements EngineInvocation {
  #options: AgyInvocationOptions;
  /** The attempt in flight's worker, for a close that cuts it short. */
  #worker: AgyWorker | null = null;
  #closed = false;
  /** Aborted at the close, which a worker waiting for its model to be listed must not hold up. */
  #closing = new AbortController();
  #settlement: Promise<unknown> | null = null;

  constructor(options: AgyInvocationOptions) {
    this.#options = options;
  }

  runAttempt(context: EngineAttemptContext): Promise<EngineAttemptResult> {
    const settlement = untilDispatched((dispatched) => this.#runAttempt(context, dispatched));
    this.#settlement = settlement;
    return settlement;
  }

  async #runAttempt(context: EngineAttemptContext, dispatched: () => void): Promise<EngineAttemptResult> {
    if (this.#closed) throw new EngineShutdownError("agy");
    const options = this.#options.options;
    const sent = await agyMessage(this.#options.prompt, (task) => openingPrompt({
      task,
      ...(options.schema !== undefined ? { schema: options.schema } : {}),
      ...(context.previousFailure !== undefined ? { previousFailure: carriedFailure(context.previousFailure) } : {})
    }), this.#options.files);
    const unsent = unsentOversizedMessage(sent.message);
    if (unsent !== null) return unsent;
    if (this.#closed) throw new EngineShutdownError("agy");
    const worker = await AgyWorker.open(this.#options.launch, await workerSettings(this.#options.cwd, options, this.#closing.signal));
    this.#worker = worker;
    try {
      // A close that ran while the worker was opening found nothing to stop.
      if (this.#closed) throw new EngineShutdownError("agy");
      safely(() => context.onIdentity?.({ resolvedModel: worker.model, resolvedEffort: worker.effort }));
      dispatched();
      const turn = await runTurn(worker, sent, options.timeoutMs, context);
      // The containment says whose stop this is: one the run's ending
      // made carries no account for the attempt.
      turn.stops.push(await worker.close());
      const evidence = turnEvidence(worker, turn, context);
      if (this.#closed) throw shutdownWithEvidence(turn, evidence);
      return settleTurn(evidence, turn, worker.session.id, options.timeoutMs);
    } finally {
      await worker.close();
      if (this.#worker === worker) this.#worker = null;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#closing.abort();
    try {
      await this.#worker?.close();
      await this.#settlement?.catch(() => undefined);
    } finally {
      this.#worker = null;
      this.#options.onClose(this);
    }
  }
}

async function workerSettings(cwd: string, options: EngineTurnOptions, signal: AbortSignal): Promise<AgyWorkerSettings> {
  return {
    cwd, signal,
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.effort !== undefined ? { effort: options.effort } : {}),
    ...await strippedBy(options)
  };
}

/** The prepared strip a dispatch loads: a strip nobody prepared refuses rather than run unstripped. */
async function strippedBy({ strip = [], preparedStrip }: EngineTurnOptions): Promise<Pick<AgyWorkerSettings, "customisation" | "guard">> {
  if (strip.length === 0) return {};
  if (!isPreparedAgyStrip(preparedStrip) || !strip.every((capability) => preparedStrip.requested.includes(capability))) {
    throw new CapabilityStripUnsupportedError("agy", strip.join(", "), "no strip preparation reached this dispatch");
  }
  const guard = await preparedStrip.guard();
  return { customisation: preparedStrip.customisation, ...(guard !== null ? { guard } : {}) };
}

interface AgySessionOptions {
  options: EngineTurnOptions;
  cwd: string;
  launch: AgyLaunch;
  files: TaskFiles;
  observer: EngineSessionObserver | undefined;
  onClose: (closed: AgyWorkerSession) => void;
}

/**
 * One held agy worker: one `agy acp` process and session, opened at the
 * first turn and kept for every later one, so the conversation and its
 * prompt cache build up in agy. A retry corrects in the same session. The
 * worker is lost when its process ends while the session is open; from
 * then on every attempt returns `session-lost`.
 *
 * A turn that ran without its strip's check stays in the conversation, which
 * can then give no answer, so its worker is stopped. A session whose first
 * turn that was has nothing to lose, and opens another worker for what it is
 * sent next; any other is lost.
 */
class AgyWorkerSession implements EngineWorkerSession {
  #options: AgySessionOptions;
  #worker: AgyWorker | null = null;
  #opening: Promise<AgyWorker> | null = null;
  /** Whether any turn's message is known to have reached the session, so a later turn is not its first. */
  #opened = false;
  /** Whether the worker's conversation may hold a turn, `#opened` or not: one was sent that agy did not answer with an error. */
  #mayHoldTurn = false;
  #lost: EngineSessionLoss | null = null;
  #lostExit: WorkerExitStatus | null = null;
  #closed = false;
  /** Aborted at the close, which a worker waiting for its model to be listed must not hold up. */
  #closing = new AbortController();

  constructor(options: AgySessionOptions) {
    this.#options = options;
  }

  beginTurn(prompt: string, turn: EngineSessionTurn): EngineInvocation {
    /** Whether the session is known to hold this turn's own message, whole. */
    let turnDelivered = false;
    /** Whether the worker's conversation can hold no turn but this one. */
    const onlyTurn = !this.#mayHoldTurn;
    /** Whether agy's record is still to show that a message of this turn's, which the model was shown, arrived. */
    let unproven = false;
    return {
      runAttempt: (context) => untilDispatched(async (dispatched) => {
        if (this.#lost !== null) return this.#lostResult();
        if (this.#closed) throw new EngineShutdownError("agy");
        const failure = context.previousFailure === undefined ? undefined : carriedFailure(context.previousFailure);
        // Before a worker opens the turn can only be sent whole, so it is checked first.
        if (this.#worker === null) {
          const unsent = unsentOversizedMessage((await this.#turnMessage(prompt, turn.schema, failure)).message);
          if (unsent !== null) return unsent;
          if (this.#closed) throw new EngineShutdownError("agy");
        }
        const worker = await this.#ensureWorker();
        if (this.#lost !== null) return this.#lostResult();
        if (this.#closed) throw new EngineShutdownError("agy");
        // An earlier attempt that ended without a reply is judged now. A
        // correction builds on the message the session holds, so where agy
        // cut that message, or nothing shows it arrived, the turn is sent
        // again whole instead.
        const left = await worker.judgeUnjudged();
        if (left?.reached === true) {
          this.#opened = true;
          if (unproven) turnDelivered = true;
        }
        if (left !== null && left.cut !== null) turnDelivered = false;
        unproven = false;
        const sent = turnDelivered && failure !== undefined
          ? { message: inSessionCorrection(failure), taskFile: null }
          : await this.#turnMessage(prompt, turn.schema, failure);
        const unsent = unsentOversizedMessage(sent.message);
        if (unsent !== null) return unsent;
        safely(() => context.onIdentity?.({ resolvedModel: worker.model, resolvedEffort: worker.effort }));
        dispatched();
        const ran = await runTurn(worker, sent, this.#options.options.timeoutMs, context);
        // A message whose turn ended before its check let it through was never
        // shown to the model, though the session holds it: a retry sends it
        // again. A correction the model was not shown, or that never arrived,
        // leaves the task it was shown before.
        if (ran.reached) {
          turnDelivered ||= ran.shown;
          this.#opened = true;
        } else {
          unproven = ran.shown && ran.notice === null;
        }
        if (ran.reached || ran.ending.kind !== "rejected") this.#mayHoldTurn = true;
        // A message agy cut did not reach the worker whole, and one that met
        // agy's own notice got no answer: a retry sends either again rather
        // than correcting a reply.
        if (ran.promptCut !== null || ran.notice !== null) turnDelivered = false;
        return this.#settleRun(worker, ran, context, onlyTurn ? () => { turnDelivered = false; } : null);
      })
    };
  }

  /**
   * Sends agy's own `/compact`, bare or with what the summary should keep.
   * agy ends the bare one with no text at all, so whether it compacted is
   * read from its record of the conversation. The first usage it reports is
   * the compaction call's own, over the whole of the old context: only a
   * later one, which a focus brings, measures the new (agy 1.6.4).
   */
  compact(focus: string | undefined): EngineInvocation {
    return {
      runAttempt: (context) => untilDispatched(async (dispatched) => {
        if (this.#lost !== null) return this.#lostResult();
        if (this.#closed) throw new EngineShutdownError("agy");
        const worker = this.#worker;
        if (worker !== null && (await worker.judgeUnjudged())?.reached === true) this.#opened = true;
        if (this.#lost !== null) return this.#lostResult();
        if (this.#closed) throw new EngineShutdownError("agy");
        if (worker === null || !this.#opened) return compactionNotMade("no message has reached the agy worker, so there is no conversation to compact");
        if (worker.offersCompaction === false) return compactionNotMade(`this agy does not offer /${COMPACT_COMMAND} in its sessions`);
        const message = focus === undefined ? `/${COMPACT_COMMAND}` : `/${COMPACT_COMMAND} ${focus.trim()}`;
        const unsent = unsentOversizedMessage(message);
        if (unsent !== null) return unsent;
        const tokensBefore = worker.contextTokens;
        let reports = 0;
        let after: ContextOccupancy | null = null;
        safely(() => context.onIdentity?.({ resolvedModel: worker.model, resolvedEffort: worker.effort }));
        dispatched();
        const ran = await runTurn(worker, { message, taskFile: null }, this.#options.options.timeoutMs, {
          ...context,
          onContext: (occupancy) => {
            reports += 1;
            if (reports > 1) after = occupancy;
          }
        }, true);
        if (ran.compacted) {
          const measured = after as ContextOccupancy | null;
          worker.contextTokens = measured?.tokens ?? null;
          safely(() => context.onContext?.(measured));
          safely(() => context.onCompacted?.({ nativeSession: worker.session.id, tokensBefore, tokensAfter: worker.contextTokens }));
        } else {
          worker.contextTokens = tokensBefore;
        }
        const result = await this.#settleRun(worker, ran, context, null);
        if (ran.compacted || result.attemptFailure !== undefined) return result;
        return { ...result, attemptFailure: compactionNotMade("agy ended the turn, and its record of the conversation shows no compaction").attemptFailure! };
      })
    };
  }

  /**
   * Settles a turn that ran, and what became of the worker in it. `restart`
   * is given where the conversation holds that turn alone, so a worker its
   * strip made unusable can be replaced; it is called where one is to be.
   */
  async #settleRun(worker: AgyWorker, ran: AgyTurn, context: EngineAttemptContext, restart: (() => void) | null): Promise<EngineAttemptResult> {
    const unusable = worker.guard?.broken === true;
    const gone = ran.ending.kind === "lost" || worker.closed || unusable;
    if (gone) ran.stops.push(await worker.close());
    const evidence = turnEvidence(worker, ran, context);
    if (this.#closed) throw shutdownWithEvidence(ran, evidence);
    if (unusable && restart !== null) {
      this.#worker = null;
      this.#opened = false;
      this.#mayHoldTurn = false;
      restart();
    } else if (unusable) {
      this.#noteLost(worker, "it was stopped, as its conversation holds a turn that ran without the check its \"skills\" strip needs", await worker.client.exited);
    } else if (gone) {
      // The worker went with the turn, or would not end it and was
      // stopped: the session is gone, and the turn's evidence rides the loss.
      const exit = await worker.client.exited;
      this.#noteLost(worker, ran.ending.kind === "lost" ? ran.ending.error.message : "it did not end a cancelled turn and was stopped", exit);
      const lost = this.#lostResult();
      if (lost.workerExit !== undefined) evidence.workerExit = lost.workerExit;
      if (!harnessStopped(ran.ending)) {
        return { ...evidence, attemptFailure: lost.attemptFailure! };
      }
    }
    return settleTurn(evidence, ran, worker.session.id, this.#options.options.timeoutMs);
  }

  /**
   * A turn's message: the opening prompt for the session's first, which
   * carries the standing instructions, and the later-turn prompt after.
   * A turn sent again carries the notice of the failure, where one is due.
   * A task too long for the message goes to the worker as a file.
   */
  #turnMessage(prompt: string, schema: JsonSchema | undefined, previousFailure: PreviousAttemptFailure | undefined): Promise<DeliverableMessage> {
    const opened = this.#opened;
    return agyMessage(prompt, (task) => {
      if (opened) {
        const message = laterTurnPrompt({ task, ...(schema !== undefined ? { schema } : {}) });
        const notice = previousFailureNotice(previousFailure);
        return notice === null ? message : `${notice}\n\n${message}`;
      }
      return openingPrompt({
        task,
        ...(schema !== undefined ? { schema } : {}),
        ...(previousFailure !== undefined ? { previousFailure } : {})
      });
    }, this.#options.files);
  }

  /**
   * Single-flight worker open, not failure-memoised: a failed open leaves
   * the session without a worker, so the call's next attempt or next turn
   * may try again.
   */
  #ensureWorker(): Promise<AgyWorker> {
    if (this.#worker !== null) return Promise.resolve(this.#worker);
    this.#opening ??= (async () => {
      try {
        const worker = await AgyWorker.open(this.#options.launch, await workerSettings(this.#options.cwd, this.#options.options, this.#closing.signal));
        if (this.#closed) {
          await worker.close();
          throw new EngineShutdownError("agy");
        }
        this.#worker = worker;
        void worker.client.exited.then((exit) => {
          if (!worker.closed) this.#noteLost(worker, describeExit(exit), exit);
        });
        return worker;
      } finally {
        this.#opening = null;
      }
    })();
    return this.#opening;
  }

  #noteLost(worker: AgyWorker, reason: string, exit: AcpExit): void {
    if (this.#closed || this.#lost !== null) return;
    this.#lost = { nativeSession: worker.session.id, reason: `the agy worker is gone: ${reason}`, observedAt: Date.now() };
    this.#lostExit = exit.exitCode !== null || exit.signal !== null ? { exitCode: exit.exitCode, signal: exit.signal } : null;
    safely(() => this.#options.observer?.onLost(this.#lost!));
  }

  #lostResult(): EngineAttemptResult {
    return {
      text: "", deltaText: "", durationMs: null, firstDeltaMs: null, items: {}, tokenUsageEvents: [],
      attemptFailure: { kind: "session-lost", message: this.#lost!.reason },
      ...(this.#lostExit !== null ? { workerExit: this.#lostExit } : {})
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#closing.abort();
    try {
      await this.#opening?.catch(() => undefined);
      await this.#worker?.close();
    } finally {
      this.#worker = null;
      this.#options.onClose(this);
    }
  }
}

function describeExit(exit: AcpExit): string {
  const how = exit.signal !== null ? `${AGY_ACP} was ended by ${exit.signal}` : `${AGY_ACP} exited with code ${exit.exitCode}`;
  const stderr = exit.stderrTail.trim();
  return stderr.length > 0 ? `${how}; its last stderr: ${stderr}` : how;
}

export interface AgyEngineAdapterOptions {
  /** Defaults to the fixed per-engine cap (12; see concurrency-defaults). */
  concurrency?: number;
  /** Base working directory workers are dispatched from. Defaults to `process.cwd()`. */
  cwd?: string;
  /** The `agy` binary. Defaults to `agy`, found on the launch environment's PATH. */
  bin?: string;
  /** The machine's declared variables for agy's processes. */
  workerEnv?: Readonly<Record<string, WorkerVariable>>;
  /**
   * The run's command containment, which every `agy acp` process starts
   * inside. Omitted, the adapter owns containment of its own and closes it
   * when it closes.
   */
  commands?: CommandContainment;
  clientInfo?: { name: string; version: string };
  requestTimeoutMs?: number;
  /** The bound on a session showing that its strip loaded (10 seconds by default). */
  stripLoadTimeoutMs?: number;
  /** How long to wait before each further reading of a model list that leaves out the model asked for. */
  modelRelistPausesMs?: readonly number[];
  /** Routes agy token usage and decode diagnostics into the runtime. */
  onEvent?: (event: RuntimeEvent) => void;
}

export class AgyEngineAdapter implements EngineAdapter {
  readonly name = "agy" as const;
  readonly concurrency: number;
  /** Both routes are prepared and confirmed per working directory (`prepareStrip`). */
  readonly capabilities: EngineCapabilityTable = {
    skills: { route: "config", detail: "agy skills.json excluding every skill agy lists" },
    agents: { route: "config", detail: "agy custom agent without agy's subagent tools" }
  };

  readonly leanStart: LeanStartSupport = {
    route: "unsupported",
    detail: "no established route withholds agy's user instructions, skills and MCP servers from one session"
  };

  readonly compactionGaps: CompactionGaps = {
    atTokens: "agy has no setting for how full a session's context gets before it compacts it; watch contextTokens and call compact()",
    prompt: "agy has no setting for the instructions its summaries are written to; give compact() a focus instead"
  };

  #cwd: string;
  #launch: AgyLaunch;
  #ownsCommands: boolean;
  #scheduler: Scheduler;
  #invocations = new Set<AgyEngineInvocation>();
  #sessions = new Set<AgyWorkerSession>();
  #catalogue: Promise<AgyModelCatalogue> | null = null;
  #files = new TaskFiles();
  #strips: AgyStripPreparer;
  #closed = false;

  constructor(options: AgyEngineAdapterOptions = {}) {
    this.concurrency = options.concurrency ?? defaultAgyConcurrency();
    this.#scheduler = new Scheduler(this.concurrency);
    this.#cwd = options.cwd ?? process.cwd();
    this.#ownsCommands = options.commands === undefined;
    const readEnvironment = launchEnvironmentReader("agy", options.workerEnv);
    this.#launch = {
      bin: options.bin ?? "agy",
      get env() { return readEnvironment(); },
      commands: options.commands ?? new CommandContainment(new NoWorkerScopes()),
      models: new AgyModelListing(() => readModelList(this.#launch, this.#cwd), options.modelRelistPausesMs),
      signIn: { needsLocalSession: false },
      clientInfo: options.clientInfo ?? { name: "ensemble-workflows", version: "0" },
      ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
      ...(options.stripLoadTimeoutMs !== undefined ? { stripLoadTimeoutMs: options.stripLoadTimeoutMs } : {}),
      ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {})
    };
    this.#strips = new AgyStripPreparer({
      get env() { return readEnvironment(); },
      probe: (request) => readPromptSurface(this.#launch, request)
    });
  }

  prepareStrip(strip: readonly StrippableCapability[], context: StripPreparationContext): Promise<PreparedStrip> {
    return this.#strips.prepare(strip, context.cwd);
  }

  schedule<T>(task: () => Promise<T>): Promise<T> {
    return this.#scheduler.schedule(task);
  }

  /**
   * agy's own account of a model's levels: read once per adapter from a
   * session that is never prompted, and read again after a failed reading.
   * A model its list leaves out is looked for as a worker's own would be
   * (`AgyModelListing`), so a list short for a moment is not kept. Null
   * where agy cannot be read or does not list the model.
   */
  async effortReport(model: string | undefined): Promise<EngineEffortReport | null> {
    if (this.#closed) return null;
    let catalogue: AgyModelCatalogue;
    try {
      catalogue = await this.#readCatalogue();
      for (let searches = 0; model !== undefined && !catalogue.levels.has(model) && searches < MODEL_SEARCHES; searches += 1) {
        const short = this.#catalogue;
        await this.#launch.models.appears(model, [...catalogue.levels.keys()]);
        if (this.#catalogue === short) this.#catalogue = null;
        catalogue = await this.#readCatalogue();
      }
    } catch {
      // A reading that failed is not evidence about the worker: its own dispatch refuses as it must.
      return null;
    }
    const identity = model ?? catalogue.defaultModel;
    if (identity === null || !catalogue.levels.has(identity)) return null;
    return { identity, levels: catalogue.levels.get(identity) ?? null };
  }

  /** The catalogue, whose failed reading is not kept. */
  #readCatalogue(): Promise<AgyModelCatalogue> {
    if (this.#catalogue !== null) return this.#catalogue;
    const reading = readCatalogue(this.#launch, this.#cwd);
    this.#catalogue = reading;
    reading.catch(() => { if (this.#catalogue === reading) this.#catalogue = null; });
    return reading;
  }

  createInvocation(prompt: string, options: EngineTurnOptions): EngineInvocation {
    if (this.#closed) throw new EngineShutdownError(this.name);
    const invocation = new AgyEngineInvocation({
      prompt, options, cwd: options.cwd ?? this.#cwd, launch: this.#launch, files: this.#files,
      onClose: (closed) => this.#invocations.delete(closed)
    });
    this.#invocations.add(invocation);
    return invocation;
  }

  createSession(options: EngineTurnOptions, observer?: EngineSessionObserver): EngineWorkerSession {
    if (this.#closed) throw new EngineShutdownError(this.name);
    const session = new AgyWorkerSession({
      options, cwd: options.cwd ?? this.#cwd, launch: this.#launch, files: this.#files, observer,
      onClose: (closed) => this.#sessions.delete(closed)
    });
    this.#sessions.add(session);
    return session;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#scheduler.close(new EngineShutdownError(this.name));
    // An attempt may be waiting on its strip.
    this.#strips.abort();
    await Promise.allSettled([
      this.#launch.models.close(),
      ...[...this.#invocations].map((invocation) => invocation.close()),
      ...[...this.#sessions].map((session) => session.close()),
      this.#catalogue?.catch(() => undefined)
    ]);
    try {
      // Last, since a live worker reads its task's file and its strip's directory.
      await Promise.all([this.#files.close(), this.#strips.close()]);
    } finally {
      if (this.#ownsCommands) await this.#launch.commands.close();
    }
  }
}
