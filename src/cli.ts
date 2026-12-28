import { readFile, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { CALLER_IDENTITY_ENV, DISPATCH_REMAP_ENV, RUN_RECORD_DIR_ENV, RUN_RECORD_RETENTION_ENV, parseWorkerScopeGrouping, resolveAmbientSettings } from "./ambient-settings.js";
import { STRIPPABLE_CAPABILITIES } from "./capability-stripping.js";
import { CompletionSentinel } from "./completion-sentinel.js";
import { DispatchRemap } from "./dispatch-remap.js";
import type { SentinelManifestAttestation, SentinelWorkerOutcomes } from "./completion-sentinel.js";
import { assertValidFallbackOption, MAX_TIMER_DELAY_MS } from "./engine-option-validation.js";
import { ENGINE_SUPPORT, engineSupportRows } from "./engine-capabilities.js";
import { describeError, HoldTimeoutError, InvalidAgentSchemaError, PreSpawnAuthorError } from "./errors.js";
import { answerHold, defaultHoldsDirectory, enumerateHolds, holdListingState, resolveHoldScope } from "./holds.js";
import { callerIgnoresHangups } from "./ignored-hangup.js";
import { boundedEvidence, boundedFailure, presentOperationalError, presentTerminalError } from "./operator-diagnosis.js";
import { createRuntime } from "./index.js";
import { checkWorkflowScriptPath, readWorkflowMeta, runWorkflowScript, WorkflowTimeoutError } from "./script-runner.js";
import { StatusFileWriter } from "./status-file.js";
import { readWorkflowSource } from "./workflow-source-reader.js";
import { resolveRunId, RunRecordWriter } from "./run-record.js";
import { expireRunRecords } from "./run-record-expiry.js";
import { assertCompilableSchema } from "./schema.js";
import { declaredDirectory, defaultDirectory, readSetting } from "./resource-location.js";
import { judgeResources } from "./resource-preflight.js";

import type { EffectiveRunSettingsRecord, RuntimeAgentRecord } from "./run-record.js";
import type { SingleFamilyJudgement } from "./model-family.js";
import { defaultWorkflowRegistryDirs, listSavedWorkflows } from "./workflow-registry.js";
import { harnessVersion } from "./harness-version.js";

import { inlineCredentialEntries } from "./worker-variables.js";
import type { WorkerScopeGrouping } from "./worker-scopes.js";
import type { WorktreeAttribution } from "./worktree-isolation.js";
import type { AmbientSettings } from "./ambient-settings.js";
import type { ResourceRequirement } from "./resource-preflight.js";
import type { RunProgress } from "./progress.js";
import type { AttemptTallyEntry } from "./attempt-tally.js";
import type { CompletedAgentOutput, EnsembleRuntime, ShutdownTally, UnfinishedLeg } from "./runtime.js";
import type { StrippableCapability } from "./capability-stripping.js";
import type { AgentOptions, EngineBudgetCeilings, EngineConcurrencyCaps, EngineName, JsonSchema, RuntimeEvent } from "./types.js";
import type { Readable, Writable } from "node:stream";

type InterruptSignal = "SIGINT" | "SIGTERM" | "SIGHUP";

const MAX_JSON_ARGS_DEPTH = 256;

const AGENT_INVOCATION_OPTIONS = {
  engine: { type: "string" },
  target: { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  label: { type: "string" },
  phase: { type: "string" },
  cwd: { type: "string" },
  isolation: { type: "string" },
  identity: { type: "boolean" },
  schema: { type: "string" },
  fallback: { type: "string" },
  "timeout-ms": { type: "string" },
  "max-attempts": { type: "string" },
  strip: { type: "string", multiple: true },
  task: { type: "string" },
  budget: { type: "string", multiple: true },
  "agent-ceiling": { type: "string" },
  concurrency: { type: "string", multiple: true },
  timeout: { type: "string" },
  "caller-identity": { type: "string" },
  "hold-scope": { type: "string" },
  remap: { type: "string", multiple: true },
  "worker-scope": { type: "string" },
  lean: { type: "boolean" }
} as const;

export interface EnsembleCliOptions {
  cwd?: string;
  /**
   * How the caller addresses the CLI — the command word every usage line
   * leads with. The launcher derives it from its own invocation
   * (`programNameFor`); a library caller or test that gives none reads as
   * `ensemble`.
   */
  programName?: string;
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
  createRuntime?: typeof createRuntime;
  timeoutMs?: number;
  /**
   * Directory for the live status side-channel. A non-empty string enables
   * writing the run's snapshot for external consumers to read directly.
   * `null` disables it. `undefined` resolves the ambient setting in this call.
   */
  statusDir?: string | null;
  /**
   * Directory for the durable run archive. A non-empty string enables recording;
   * null disables it. `undefined` resolves the default-on ambient policy.
   */
  runRecordDir?: string | null;
  /** Injectable environment for registry resolution; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /**
   * Ends the process with the run's exit code, once its output has been
   * taken. Called when an accepted run's records are written and while
   * signals, `process.exit` and uncaught exceptions are still absorbed, so
   * none of them can cut the output short. The launcher gives this. A caller
   * whose process goes on after the run leaves it out.
   */
  endProcess?: (exitCode: number) => Promise<void>;
}

export async function runEnsembleCli(argv: string[], options: EnsembleCliOptions = {}): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const program = options.programName ?? DEFAULT_PROGRAM_NAME;

  // Discovery gestures for a cold arrival: help and version answer before
  // any invocation parsing, and each subcommand's --help prints its own
  // usage at exit 0 rather than a usage *error* at exit 2.
  if (argv[0] === "--help" || argv[0] === "-h") {
    // The help gesture answers with orientation, not just the flag grammar
    // the bare usage error already shows.
    stdout.write(usage(program));
    stdout.write(
      "\nRuns a JavaScript ensemble workflow over a fleet of engine-pinned agents,\n" +
        "or dispatches a single agent. Workflow and agent runs return JSON on stdout.\n" +
        "workflows and holds list prose on stdout; holds --json lists JSON.\n" +
        "--help and --version print text on stdout. Diagnostics go to stderr.\n" +
        "Subcommands: agent (one worker on a named engine; prompt from argv or stdin),\n" +
        "workflows (list saved workflows), holds (list open decision holds),\n" +
        "holds answer (answer one). Each subcommand answers its own --help.\n"
    );
    stdout.write(engineSupportHelp({ sessions: true }));
    return 0;
  }
  if (argv[0] === "--version") {
    stdout.write(`${harnessVersion()}\n`);
    return 0;
  }

  if (argv[0] === "workflows") {
    if (argv[1] === "--help" || argv[1] === "-h") {
      stdout.write(`${subcommandSynopsis(program, ["workflows"])}Lists saved workflows from the project and user registries.\n`);
      return 0;
    }
    if (argv.length > 1) {
      stderr.write(subcommandSynopsis(program, ["workflows"]));
      return 2;
    }
    const listing = await listSavedWorkflows({ cwd, env, readMeta: readWorkflowMeta });
    if (listing.entries.length === 0) {
      // An empty catalogue speaks: what was found (nothing) and where the
      // CLI looked, so a cold user learns the registry locations instead
      // of staring at silent exit 0.
      const dirs = defaultWorkflowRegistryDirs(cwd, env);
      stdout.write(`No saved workflows found. Looked in:\n  ${dirs.project}\n  ${dirs.user}\n`);
    }
    for (const entry of listing.entries) {
      const scope = entry.shadowed ? "user (shadowed by project)" : entry.scope;
      stdout.write(`${entry.name}\t${entry.description}\t${scope}\t${entry.scriptPath}\n`);
    }
    for (const note of listing.notes) {
      stderr.write(`[workflows] skipped ${note.scriptPath}: ${note.message}\n`);
    }
    return 0;
  }

  if (argv[0] === "agent" && (argv[1] === "--help" || argv[1] === "-h")) {
    stdout.write(usage(program));
    stdout.write(
      "\nDispatches one worker on the named engine\n" +
        "(--engine codex|claude|opencode|agy|zcode), or on the engine and model a\n" +
        "named target binds (--target <name>), and\n" +
        "prints its result as JSON on stdout. The prompt is the single positional\n" +
        "argument, or stdin when omitted; put flags before the prompt. --schema\n" +
        "validates the reply against a JSON Schema; --identity wraps the result as\n" +
        "{ label, phase, output, failure, answeredBy }.\n"
    );
    stdout.write(engineSupportHelp({ sessions: false }));
    return 0;
  }

  if (argv[0] === "holds" && argv[1] === "answer") {
    return answerHoldCommand(argv.slice(2), env, stdout, stderr, program);
  }

  if (argv[0] === "holds") {
    const holdsUsage =
      subcommandSynopsis(program, ["holds", "[--json]", "[--scope <scope> | --all]"]) +
      "Lists open holds: the inherited scope's (ENSEMBLE_HOLD_SCOPE), or machine-wide\n" +
      "when none is set. --scope names a scope explicitly, --all forces the\n" +
      "machine-wide view, --json emits the full records.\n";
    if (argv[1] === "--help" || argv[1] === "-h") {
      stdout.write(holdsUsage);
      return 0;
    }
    // The decision inbox, on its two listing contracts: one scope's
    // open holds (a lead's own view), or the machine-wide view across every
    // scope, the default shared scope included. Each listed hold carries the
    // content, accepted verdicts, and decision path a decider needs — so one
    // watcher can wake one orchestrator instead of a resident session per
    // run. `--json` is the machine-readable form; the answer is a JSON file
    // at `decision_path` carrying the hold's nonce and a listed verdict.
    let json = false;
    let all = false;
    let scopeFlag: string | undefined;
    const rest = argv.slice(1);
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === "--json") {
        json = true;
      } else if (arg === "--all") {
        all = true;
      } else if (arg === "--scope") {
        scopeFlag = rest[index + 1];
        index += 1;
        if (scopeFlag === undefined || scopeFlag.trim().length === 0) {
          stderr.write("--scope requires a non-empty value\n");
          return 2;
        }
      } else if (arg !== undefined && arg.startsWith("--scope=")) {
        scopeFlag = arg.slice("--scope=".length);
        if (scopeFlag.trim().length === 0) {
          stderr.write("--scope requires a non-empty value\n");
          return 2;
        }
      } else {
        stderr.write(`${arg?.startsWith("-") ? "Unknown option" : "Unexpected argument"} for ${program} holds: ${arg}\n`);
        return 2;
      }
    }
    if (all && scopeFlag !== undefined) {
      stderr.write("--scope and --all cannot be used together\n");
      return 2;
    }
    // --scope names one scope; --all forces machine-wide; otherwise the
    // inherited variable scopes the view, and no key means machine-wide.
    const scope = scopeFlag ?? (all ? null : resolveHoldScope(undefined, env));
    let enumeration;
    try {
      enumeration = await enumerateHolds(defaultHoldsDirectory(env), scope !== null ? { scope } : {});
    } catch (error) {
      // An unreadable holds directory is not an empty one: say so, exit 1.
      stderr.write(
        `cannot enumerate holds under ${defaultHoldsDirectory(env)}: ${error instanceof Error ? error.message : String(error)}\n`
      );
      return 1;
    }
    if (json) {
      stdout.write(
        `${JSON.stringify({
          holds: enumeration.holds.map((hold) => ({ ...hold.record, state: holdListingState(hold.record) })),
          retired: enumeration.retired
        })}\n`
      );
      return 0;
    }
    for (const record of enumeration.retired) {
      stdout.write(`retired ${record.hold_id} — raiser provably gone; nothing could await its answer\n`);
    }
    if (enumeration.holds.length === 0) {
      const view = scope !== null ? `scope ${scope}` : "any scope";
      stdout.write(`No open holds for ${view} under ${defaultHoldsDirectory(env)}\n`);
      return 0;
    }
    for (const hold of enumeration.holds) {
      const { record } = hold;
      stdout.write(
        `${record.hold_id}\t${holdListingState(record)}\tscope ${record.scope ?? "(shared)"}\traised ${record.raised_at}` +
          `${record.timeout_at !== null ? `\ttimes out ${record.timeout_at}` : ""}\n`
      );
      // The raising run's identity card, as of the raise: display-only.
      const identity = record.run_identity;
      if (identity !== undefined && identity !== null) {
        stdout.write(
          `  run:      ${identity.workflow ?? "(unnamed)"} · phase ${identity.phase ?? "(none)"} · ` +
            `agents ${identity.totals.done} done, ${identity.totals.active} active, ${identity.totals.queued} queued, ${identity.totals.failed} failed (at raise)\n`
        );
        if (identity.archive_path !== null) {
          stdout.write(`  archive:  ${identity.archive_path}\n`);
        }
      }
      stdout.write(`  verdicts: ${record.verdicts.join(" | ")}\n`);
      // A listed hold is answerable by construction: the enumeration retires
      // any whose raiser it can prove dead. The commands come first: they
      // copy the nonce, place the file and report what became of the answer.
      // The by-hand template spells a real verdict so the decider copies a
      // valid answer rather than a placeholder.
      for (const [index, command] of holdAnswerCommands(program, record.hold_id, record.verdicts).entries()) {
        stdout.write(`${index === 0 ? "  answer:   " : "            "}${command}\n`);
      }
      const [firstVerdict, ...otherVerdicts] = record.verdicts;
      stdout.write(
        `  by hand:  write {"nonce":"${record.nonce}","verdict":${JSON.stringify(firstVerdict)}} to ${record.decision_path}` +
          `${otherVerdicts.length > 0 ? ` (or use ${otherVerdicts.map((verdict) => JSON.stringify(verdict)).join(" or ")})` : ""}\n`
      );
      if (record.answer_rejection !== undefined) {
        const attempted =
          record.answer_rejection.attempted_verdict === null
            ? record.answer_rejection.attempted_verdict_state
            : JSON.stringify(record.answer_rejection.attempted_verdict);
        stdout.write(`  rejected: ${record.answer_rejection.reason} (${attempted}) at ${record.answer_rejection.rejected_at}\n`);
      }
      for (const line of record.content.split("\n")) {
        stdout.write(`  | ${line}\n`);
      }
    }
    return 0;
  }

  let invocation: ParsedInvocation;
  let ambientSettings: AmbientSettings;
  let remap: ReturnType<typeof resolveDispatchRemap>;
  try {
    invocation = await parseInvocation(argv, cwd, stdin, program);
    remap = resolveDispatchRemap(invocation.remap, env);
    ambientSettings = resolveAmbientSettings({
      env,
      cwd,
      flags: {
        ...(invocation.workerScope !== undefined ? { workerScope: invocation.workerScope } : {}),
        ...(invocation.agentCeiling !== undefined ? { agentCeiling: invocation.agentCeiling } : {}),
        ...(invocation.concurrencyCaps !== undefined ? { concurrencyCaps: invocation.concurrencyCaps } : {})
      }
    });
  } catch (error) {
    // Usage policy, spanning every invocation kind: a rejected named option
    // is its own one-line diagnostic — appending the usage dump would bury
    // the line the author must act on. The usage text belongs to exactly
    // one failure: an invocation that named no work at all (below). An
    // ambient-configuration failure takes the same clean surface through
    // the shared operator seam — the stack behind it is harness interior.
    stderr.write(`No run was started and nothing was recorded. ${presentOperationalError(error) ?? formatError(error)}\n`);
    return 2;
  }

  const configuredStatus = ambientSettings.statusDir;
  if (configuredStatus.value !== null && configuredStatus.layer !== "default" && !path.isAbsolute(configuredStatus.value)) {
    const setting = configuredStatus.layer === "env" ? "ENSEMBLE_STATUS_DIR" : `status.dir in ${JSON.stringify(ambientSettings.configFile)}`;
    stderr.write(`[status] ${setting}: path ${JSON.stringify(configuredStatus.value)} resolves to ${JSON.stringify(path.resolve(cwd, configuredStatus.value))} against cwd ${JSON.stringify(cwd)}; use an absolute path to choose a directory independently of cwd\n`);
  }

  if (invocation.kind === "workflow" && invocation.scriptArg === undefined) {
    stderr.write(usage(program));
    return 2;
  }

  // Store paths belong to the launcher process, independently of the
  // workflow cwd. Freeze them before probing so the probe, sentinel and
  // archive writer consume the same absolute directory.
  const configuredRecordDir = options.runRecordDir !== undefined ? options.runRecordDir : ambientSettings.runRecordDir.value;
  const runRecordDir = configuredRecordDir ? path.resolve(configuredRecordDir) : configuredRecordDir;
  const configuredSentinelDir = options.runRecordDir !== undefined ? options.runRecordDir : ambientSettings.runRecordStoreDir.value;
  const sentinelStoreDir = configuredSentinelDir ? path.resolve(configuredSentinelDir) : configuredSentinelDir;

  // The acceptance boundary: a run begins when the invocation is accepted —
  // flags parsed above, and here the script path checked (or the direct agent's
  // placement usable). Everything the launcher does for a run — the
  // sentinel's announcement, the archive, the status file, the envelope on
  // stdout — is downstream of this point, so a rejection here is a
  // rejection and nothing else: one clean line on stderr at exit 2, no
  // stdout, no sentinel, no archive. Every ending after it is a run ending.
  let prepared: PreparedRun;
  try {
    prepared = await prepareRun(invocation, cwd, program);
    await judgeResources(launcherResourceRequirements(configuredRecordDir, options.runRecordDir !== undefined, ambientSettings, env), env);
  } catch (error) {
    stderr.write(`No run was started and nothing was recorded. ${presentOperationalError(error) ?? formatError(error)}\n`);
    return 2;
  }

  const inlineCredentials = inlineCredentialEntries(ambientSettings.workerEnvironment);
  if (inlineCredentials.length > 0) {
    stderr.write(
      `[configuration] ${ambientSettings.configFile} holds what looks like a credential in ${inlineCredentials.join(", ")}, ` +
      `so printing the file shows it; keep the value in a file of its own and write { "file": "<path>" } in its place\n`
    );
  }

  let runtime: EnsembleRuntime | null = null;
  let progress: RunProgress | undefined;
  let statusWriter: StatusFileWriter | null = null;
  let runRecordWriter: RunRecordWriter | null = null;
  let recordingEnabled = false;
  let stopExpiry: (() => Promise<void>) | null = null;
  let finalRecord: { status: "complete" | "failed" | "timed-out" | "interrupted"; exitCode: number; result: unknown } | null = null;
  // What ended the run. The diagnostic exists on stderr already; a consumer
  // holding only the archive has no way to reconstruct it, so it is
  // resolved here — the one site that sees the terminal error — and carried
  // onto every durable surface (manifest, result envelope, sentinel).
  let terminalError: { kind: string; message: string } | null = null;
  // The launcher owns the sentinel: written on every terminal transition this
  // process can handle, even when recording is off.
  const sentinel = new CompletionSentinel();
  // Armed for the whole accepted run: from here to the sentinel write every
  // ending is a run ending with envelope, record and sentinel. A signal
  // during runtime creation or archive setup is observed and honoured at
  // the pre-body gate rather than handed to Node's default; a body's
  // `process.exit`, or an exception nothing in the body caught, is
  // intercepted the same way instead of ending this process unaccounted.
  const ending = watchRunEndings();
  void ending.promise.catch(() => undefined);
  // The sentinel's reports are one-line causes (`SentinelUnavailableError`
  // carries the message whole): a supervision aid that cannot be written
  // names the reason where its path would have been, never a stack.
  const reportSentinelError = (error: unknown): void => {
    stderr.write(`[sentinel] ${error instanceof Error ? error.message : String(error)}\n`);
  };
  // The exit code is settled by the body below but returned after teardown:
  // a teardown that fails after a clean body must be able to degrade it
  // rather than exit 0 under a `complete` sentinel.
  let exitCode = 1;

  try {
    // Flag outranks the inherited variable; resolved here against the
    // injectable env so a library-driven CLI call scopes consistently.
    const holdScope = resolveHoldScope(invocation.holdScope, env);
    runtime = await (options.createRuntime ?? createRuntime)({
      cwd,
      workerScope: ambientSettings.workerScope.value,
      ...(invocation.budgetCeilings !== undefined ? { budgetCeilings: invocation.budgetCeilings } : {}),
      ...(holdScope !== null ? { holdScope } : {}),
      ...(invocation.strip !== undefined ? { strip: invocation.strip } : {}),
      ...(invocation.lean === true ? { lean: true } : {}),
      ...(Object.keys(ambientSettings.workerEnvironment).length > 0
        ? { workerEnvironment: ambientSettings.workerEnvironment }
        : {}),
      ...(ambientSettings.openCodeModels.length > 0 ? { openCodeModels: ambientSettings.openCodeModels } : {}),
      // The file as resolved from this invocation's env, not process.env:
      // a refusal names the file this run actually read.
      openCodeModelSource: { kind: "machine-config", file: ambientSettings.configFile },
      effortPolicy: ambientSettings.effortPolicy,
      namedTargets: ambientSettings.namedTargets,
      machineFallback: ambientSettings.machineFallback,
      ...(remap === undefined ? {} : { dispatchRemap: remap.ledger }),
      modelFamilies: ambientSettings.modelFamilies,
      zcodeSessionStaleAfterMs: ambientSettings.zcodeSessionStaleAfterMs,
      ...runtimeConcurrencyOptions(ambientSettings)
    });
    // The CLI `--timeout` flag wins over a programmatically injected one; both
    // feed the same whole-workflow ceiling in `runWorkflowScript`.
    const timeoutMs = invocation.timeoutMs ?? options.timeoutMs;
    // Injected test runtimes may not carry a progress model; read it defensively.
    progress = (runtime as { progress?: RunProgress }).progress;

    recordingEnabled = runRecordDir !== null && runRecordDir.length > 0;
    const runtimeRunId = progress?.runId ?? "unknown-run";
    const callerIdentity = resolveCallerIdentity(invocation.callerIdentity, env);

    // Announce the sentinel path before any worker spawns. The store
    // directory resolves independently of the ambient record on/off switch:
    // the sentinel is supervision surface, not archive, so a *storage
    // preference* must not silently remove a supervisor's wake signal. An
    // explicit programmatic `runRecordDir: null` is a different thing — a
    // library caller opting out of the store entirely — and skips the
    // sentinel with it.
    if (sentinelStoreDir !== null && sentinelStoreDir.length > 0) {
      let sentinelPath: string | null = null;
      try {
        // Recording-on runs already judged this store before acceptance.
        // The optional sentinel still needs that diagnosis when recording
        // is off, but its unavailable store must never refuse the run.
        if (!recordingEnabled) {
          await judgeResources(launcherResourceRequirements(sentinelStoreDir, options.runRecordDir !== undefined,
            ambientSettings, env, "completion sentinel store"), env);
        }
        sentinelPath = await sentinel.prepare(
          { storeDir: sentinelStoreDir, cwd, runUuid: runtimeRunId },
          reportSentinelError
        );
      } catch (error) {
        reportSentinelError(new Error(`no sentinel will be written for this run — ${presentOperationalError(error) ?? formatError(error)}`));
      }
      if (sentinelPath !== null) {
        // The interrupt watch is already armed, so the published path is
        // honoured on every signal from the moment it is announced.
        stderr.write(`[sentinel] will write ${sentinelPath} when the run ends\n`);
      }
    }
    const statusDir = options.statusDir !== undefined ? options.statusDir : ambientSettings.statusDir.value;
    if (progress !== undefined && statusDir !== null && statusDir.length > 0) {
      statusWriter = new StatusFileWriter({
        progress,
        dir: path.resolve(cwd, statusDir),
        createDirectory: options.statusDir === undefined && ambientSettings.statusDir.layer === "default",
        onError: (error) => {
          stderr.write(`[status] failed to write progress snapshot: ${formatError(error)}\n`);
        }
      });
      if (await statusWriter.ready()) {
        try {
          stderr.write(`[status-file] ${JSON.stringify({ run_id: await resolveRunId(cwd, runtimeRunId), status_path: statusWriter.path })}\n`);
        } catch {
          // A broken supervision stream cannot fail a run that published status.
        }
      }
    }

    // Supervision is visible even while the source read is stalled.
    const sourceAbort = new AbortController();
    void ending.promise.catch((error: unknown) => sourceAbort.abort(error));
    const source = prepared.source ?? await readWorkflowSource(prepared.workflowPath, sourceAbort.signal);
    if (runRecordDir !== null && runRecordDir.length > 0) {
      runRecordWriter = await RunRecordWriter.start({
        storeDir: runRecordDir,
        cwd,
        runUuid: runtimeRunId,
        workflowPath: prepared.workflowPath,
        workflowSource: source,
        args: prepared.recordArgs,
        cliFlags: cliFlags(invocation),
        ...(callerIdentity !== undefined ? { callerIdentity } : {}),
        concurrency: recordConcurrency(ambientSettings, progress),
        workerScope: ambientSettings.workerScope,
        effectiveSettings: {
          ...recordEffectiveSettings(invocation, options.timeoutMs),
          ...(remap === undefined ? {} : { dispatchRemap: remap.setting })
        },
        effortPolicy: ambientSettings.effortPolicy,
        namedTargets: ambientSettings.namedTargets,
        machineFallback: ambientSettings.machineFallback,
        singleFamilyNotice: ambientSettings.singleFamilyNotice
      });
      (runtime as { setRunRecorder?: (recorder: RunRecordWriter | null) => void }).setRunRecorder?.(runRecordWriter);
      announceRunRecord(runRecordWriter, stderr);
    }
    // Sentinels are written with recording off too, so the store is swept
    // either way. The sweep shares the run's time and never holds it up.
    const retentionDays = ambientSettings.runRecordRetentionDays.value;
    if (sentinelStoreDir && retentionDays !== null) {
      stopExpiry = startRunRecordExpiry(sentinelStoreDir, retentionDays, runtimeRunId, stderr);
    }

    const recordFileOf = (event: RuntimeEvent): string | null =>
      typeof event.params.agentId === "number" ? writtenAgentRecordFile(runtime, event.params.agentId) : null;
    runtime.onEvent((event) => {
      if (event.method === "hold/raised") {
        const holdId = String(event.params.holdId);
        const verdicts = event.params.verdicts as string[];
        // JSON keeps opaque verdicts on one terminal line; single-quoted
        // shell arguments preserve their exact spelling in answer commands.
        const answerCommands = holdAnswerCommands(program, holdId, verdicts);
        stderr.write(`[hold] ${JSON.stringify({ hold_id: holdId, event: "raised", verdicts, answer_commands: answerCommands })}\n`);
        return;
      }
      if (event.method === "hold/answerRejected") {
        stderr.write(`[hold] ${JSON.stringify({
          hold_id: event.params.holdId,
          event: "answer-rejected",
          reason: event.params.reason,
          attempted_verdict: event.params.attemptedVerdict,
          attempted_verdict_state: event.params.attemptedVerdictState,
          answered_by: event.params.answeredBy ?? null
        })}\n`);
        return;
      }
      if (event.method === "session/lost") {
        // The loss is announced when it is observed, which may be long
        // before the script's next send learns of it as a failed turn.
        const engine = typeof event.params.engine === "string" ? event.params.engine : "session";
        const sessionId = typeof event.params.sessionId === "number" ? event.params.sessionId : "?";
        const label = typeof event.params.label === "string" ? ` (${event.params.label})` : "";
        const when =
          typeof event.params.turnInFlight === "number"
            ? `during turn ${event.params.turnInFlight}`
            : `while idle after turn ${typeof event.params.turnsSettled === "number" ? event.params.turnsSettled : "?"}`;
        stderr.write(
          `[${engine}] session ${sessionId}${label} lost its worker ${when}: ${boundedEvidence(String(event.params.reason ?? "unknown reason"))}; ` +
          "its context is gone and each later send fails with session-lost\n"
        );
        return;
      }
      if (event.method === "claude/workerScopeWatchError") {
        stderr.write(`[claude] session roster watch failed; retrying: ${boundedEvidence(String(event.params.reason ?? "unknown reason"))}\n`);
        return;
      }
      if (event.method === "claude/launchUnreclaimed") {
        const name = boundedEvidence(String(event.params.name ?? "unknown"));
        stderr.write(
          `[claude] launch ${name} not reclaimed: ${boundedEvidence(String(event.params.reason ?? "unknown reason"))}; ` +
          "a session under that name is left for the operator\n"
        );
        return;
      }
      if (event.method === "agy/sessionNotDeleted") {
        const which = typeof event.params.sessionId === "string" ? `Conversation ${boundedEvidence(event.params.sessionId)}` : "A worker conversation";
        stderr.write(`[agy] ${which} may remain in your history. ${boundedEvidence(String(event.params.reason))}.\n`);
        return;
      }
      if (event.method === "opencode/sessionNotDeleted") {
        const owner = boundedEvidence(String(event.params.owner ?? "a held worker's opencode session"));
        // This line is the account's only copy, and it ends with the command that clears the session.
        stderr.write(`[opencode] ${owner}: ${boundedFailure(String(event.params.reason ?? "unknown reason"), null)}\n`);
        return;
      }
      if (event.method === "codex/workerScopePlacement") {
        if (event.params.kind === "refused" && event.params.reason !== "every process to place had already exited") {
          const pid = typeof event.params.pid === "number" ? event.params.pid : "?";
          stderr.write(`[codex] app-server (pid ${pid}) scope placement refused: ${boundedEvidence(String(event.params.reason ?? "unknown reason"))}\n`);
        }
        return;
      }
      if (event.method === "claude/workerScopePlacement") {
        const name = boundedEvidence(String(event.params.name ?? "unknown"));
        const pid = typeof event.params.pid === "number" ? event.params.pid : "?";
        if (event.params.kind === "refused") {
          stderr.write(`[claude] worker ${name} (pid ${pid}) scope placement refused; retrying: ${boundedEvidence(String(event.params.reason ?? "unknown reason"))}\n`);
        } else if (event.params.kind === "placed") {
          stderr.write(`[claude] worker ${name} (pid ${pid}) scope placement recovered in ${boundedEvidence(String(event.params.unit ?? "unknown scope"))}\n`);
        }
        return;
      }
      if (event.method === "codex/sharedSubstrateFallback") {
        const entry = typeof event.params.entry === "number" ? event.params.entry : "?";
        const label = typeof event.params.label === "string" ? ` (${event.params.label})` : "";
        stderr.write(`[codex] fallback entry ${entry}${label} shares the run's app-server — it cannot answer after that substrate dies; Ensemble does not restart it within the run. Use a different engine to recover from substrate death\n`);
        return;
      }
      if (event.method === "claude/unpinnedModel") {
        const agentId = typeof event.params.agentId === "number" ? event.params.agentId : "?";
        const label = typeof event.params.label === "string" ? ` (${event.params.label})` : "";
        stderr.write(`[claude] agent ${agentId}${label} runs unpinned — no model pinned; the ambient default applies\n`);
        return;
      }
      if (event.method === "claude/unpinnedModelResolved") {
        const agentId = typeof event.params.agentId === "number" ? event.params.agentId : "?";
        const label = typeof event.params.label === "string" ? ` (${event.params.label})` : "";
        const model = typeof event.params.model === "string" ? event.params.model : "unknown";
        stderr.write(`[claude] agent ${agentId}${label} runs unpinned — resolved ambient default: ${model}\n`);
        return;
      }
      if (event.method === "codex/unpinnedModelResolved") {
        const agentId = typeof event.params.agentId === "number" ? event.params.agentId : "?";
        const label = typeof event.params.label === "string" ? ` (${event.params.label})` : "";
        const model = typeof event.params.model === "string" ? event.params.model : "unknown";
        const effort = typeof event.params.effort === "string" ? ` (${event.params.effort} effort)` : "";
        stderr.write(`[codex] agent ${agentId}${label} runs unpinned — resolved ambient default: ${model}${effort}\n`);
        return;
      }
      if (event.method === "dispatch/remapped") {
        const { agentId, label, entry, key, requested, dispatched } = event.params;
        const role = typeof label === "string" ? ` (${JSON.stringify(label)})` : "";
        const leg = typeof entry === "number" && entry >= 0 ? ` fallback entry ${entry}` : "";
        stderr.write(
          `[remap] agent ${String(agentId)}${role}${leg} matched ${JSON.stringify(key)} ` +
            `and dispatched to ${remapTargetName(dispatched)} (requested ${remapTargetName(requested)})\n`
        );
        return;
      }
      if (event.method === "dispatch/optionUnhonoured") {
        const { agentId, label, entry, reason } = event.params;
        const role = typeof label === "string" ? ` (${label})` : "";
        const target = entry === -1 ? ` on ${targetName(event.params)}` : ` fallback entry ${String(entry)} (${targetName(event.params)})`;
        stderr.write(
          `[unsupported] agent ${String(agentId)}${role}${target} runs ${unhonouredAccount(event.params)}: ${boundedEvidence(String(reason))}\n`
        );
        return;
      }
      if (event.method === "fallback/entryLeftOut") {
        const { entry, reason } = event.params;
        stderr.write(
          `[fallback] entry ${String(entry)} (${targetName(event.params)}) of ${chainName(event.params)} is left out ` +
            `where the machine's effort bounds rule it out: ${boundedEvidence(String(reason))}\n`
        );
        return;
      }
      if (event.method === "runRecord/writeFailed") {
        const message = typeof event.params.message === "string" ? event.params.message : "unknown error";
        stderr.write(`[run-record] failed to archive an agent record: ${message}\n`);
        return;
      }
      if (event.method.endsWith("/agentFailed")) {
        // A dispatched worker's failure resolves to the script as a value,
        // so this notice is where the operator watching stderr learns
        // which worker failed and why; the archive holds the full account.
        // The direct-agent form is exempt: its collapse is the run's own
        // failure, and the terminal diagnosis already renders every attempt.
        // One that leaves as its last target's refusal is reported as that
        // refusal alone, so this line is where its chain is accounted for.
        if (invocation.kind === "agent" && event.params.leaves !== true) {
          return;
        }
        const engine = event.method.slice(0, -"/agentFailed".length);
        const agentId = typeof event.params.agentId === "number" ? event.params.agentId : "?";
        const label = typeof event.params.label === "string" ? ` (${event.params.label})` : "";
        const attempts = typeof event.params.attempts === "number" ? event.params.attempts : 0;
        const failure = event.params.failure as { kind?: unknown; message?: unknown } | undefined;
        const kind = typeof failure?.kind === "string" ? failure.kind : "unknown";
        const message = typeof failure?.message === "string" ? boundedFailure(failure.message, recordFileOf(event)) : "";
        // A diagnosed failure (a deadline and its lever, a dead server and
        // how it died) reads as the diagnosis seam presents it — cause
        // first, detail indented beneath, the seam's own sanitisation
        // already applied to every worker-controlled line; an undiagnosed
        // one reads as the record's own kind and message, bounded here.
        const diagnosis = typeof event.params.diagnosis === "string" ? event.params.diagnosis : null;
        const count = `${attempts} attempt${attempts === 1 ? "" : "s"}`;
        // A chain that reached past the call's own target reads as how its
        // attempts ended and the failures of its first and last targets.
        const targetsTried = typeof event.params.targetsTried === "number" ? event.params.targetsTried : null;
        const account = diagnosis ?? `${kind}: ${message}`;
        const endings = (Array.isArray(event.params.attemptEndings) ? event.params.attemptEndings as AttemptTallyEntry[] : [])
          .map(({ attempts: ended, ending }) => `${ended} ${ending}`).join(", ");
        const first = event.params.firstTarget as { target?: unknown; failure?: { kind?: unknown; message?: unknown } | null } | null | undefined;
        const firstKind = typeof first?.failure?.kind === "string" ? boundedEvidence(first.failure.kind) : "unknown";
        const firstMessage = typeof first?.failure?.message === "string" ? boundedFailure(first.failure.message, recordFileOf(event)) : "";
        const outcome =
          targetsTried !== null && targetsTried > 1
            ? `${count} (${endings}) across ${targetsTried} chain targets — ` +
              `the first target's failure, on ${targetName(first?.target)}: ${firstKind}: ${firstMessage}; the last target's failure: ${account}`
            : `${count} — ${account}`;
        stderr.write(`[${engine}] agent ${agentId}${label} failed after ${outcome}\n`);
        return;
      }
      if (event.method.endsWith("/attemptRetried")) {
        const engine = event.method.slice(0, -"/attemptRetried".length);
        const agentId = typeof event.params.agentId === "number" ? event.params.agentId : "?";
        const label = typeof event.params.label === "string" ? ` (${event.params.label})` : "";
        const attempt = typeof event.params.attempt === "number" ? event.params.attempt : "?";
        const failure = event.params.failure as { kind?: unknown; message?: unknown } | undefined;
        const kind = typeof failure?.kind === "string" ? failure.kind : "unknown";
        const message = typeof failure?.message === "string" ? boundedFailure(failure.message, recordFileOf(event)) : "";
        stderr.write(`[${engine}] agent ${agentId}${label} attempt ${attempt} failed and is being tried again — ${kind}: ${message}\n`);
        return;
      }
      if (event.method.endsWith("/chainAdvanced")) {
        const engine = event.method.slice(0, -"/chainAdvanced".length);
        const agentId = typeof event.params.agentId === "number" ? event.params.agentId : "?";
        const label = typeof event.params.label === "string" ? ` (${event.params.label})` : "";
        const answeredBy = event.params.answeredBy as { entry?: unknown; engine?: unknown; model?: unknown } | undefined;
        const entry = typeof answeredBy?.entry === "number" ? answeredBy.entry : "?";
        const refusals = Array.isArray(event.params.refusals) ? event.params.refusals : [];
        const accounts = refusals.map((value: unknown) => {
          const refusal = value as { target?: unknown; failure?: { kind?: unknown; message?: unknown }; classification?: { rule?: unknown } };
          const kind = typeof refusal.failure?.kind === "string" ? boundedEvidence(refusal.failure.kind) : "unknown";
          const rule = typeof refusal.classification?.rule === "string" ? boundedEvidence(refusal.classification.rule) : "unmatched";
          // The app-server's stderr tail is context, not an attribution of
          // its exit to whichever warning happened to be printed last.
          const raw = typeof refusal.failure?.message === "string" ? refusal.failure.message : "";
          const message = boundedFailure(raw.replace(/Recent stderr:/g, "Engine stderr context:"), recordFileOf(event));
          return `${targetName(refusal.target)} (${rule}): ${kind}: ${message}`;
        });
        stderr.write(
          `[${engine}] agent ${agentId}${label} answered by fallback entry ${entry} (${targetName(answeredBy)}) — refused targets: ${accounts.join("; ")}\n`
        );
        return;
      }
      if (event.method.endsWith("/chainNotConsulted")) {
        const engine = event.method.slice(0, -"/chainNotConsulted".length);
        const agentId = typeof event.params.agentId === "number" ? event.params.agentId : "?";
        const label = typeof event.params.label === "string" ? ` (${event.params.label})` : "";
        const attempt = typeof event.params.attempt === "number" ? event.params.attempt : "?";
        const failure = event.params.failure as { kind?: unknown; message?: unknown } | null | undefined;
        const kind = typeof failure?.kind === "string" ? failure.kind : "unknown";
        const message = typeof failure?.message === "string" ? boundedFailure(failure.message, recordFileOf(event)) : "";
        const classification = event.params.classification as { class?: unknown; rule?: unknown } | undefined;
        const failureClass = classification?.class === "output" ? "output" : "unclassified";
        const rule = typeof classification?.rule === "string" ? `; rule ${boundedEvidence(classification.rule)}` : "";
        const entries = typeof event.params.chainEntries === "number" ? event.params.chainEntries : 0;
        stderr.write(
          `[${engine}] agent ${agentId}${label} fallback chain not consulted — attempt ${attempt} on ${targetName(event.params.target)} failed ${failureClass} (${kind}: ${message}${rule}); the declared chain (${entries} entr${entries === 1 ? "y" : "ies"}) advances only on an availability failure or past an entry that cannot run at its effort\n`
        );
        return;
      }
      if (event.method.endsWith("/attemptStopUnestablished")) {
        const engine = event.method.slice(0, -"/attemptStopUnestablished".length);
        const agentId = typeof event.params.agentId === "number" ? event.params.agentId : "?";
        const label = typeof event.params.label === "string" ? ` (${event.params.label})` : "";
        const attempt = typeof event.params.attempt === "number" ? event.params.attempt : "?";
        const stops = Array.isArray(event.params.stops) ? event.params.stops : [];
        const accounts = stops.map((value: unknown) => {
          const stop = value as { owner?: unknown; reason?: unknown };
          const owner = typeof stop.owner === "string" ? boundedEvidence(stop.owner) : "an unnamed command";
          const reason = typeof stop.reason === "string" ? boundedEvidence(stop.reason) : "no account";
          return `${owner} (${reason})`;
        });
        // A report, not a failure: the worker's own outcome is announced
        // where it settles, and the run ends as the script leaves it.
        stderr.write(
          `[${engine}] agent ${agentId}${label} attempt ${attempt} stopped a command and could not establish that everything it started has ended: ${accounts.join("; ")}\n`
        );
        return;
      }
      if (event.method === "worktree/leftBehind") {
        const { path: worktreePath, branch, remains, unseen } = event.params;
        const accounts = [
          ...(typeof remains === "string" ? [`this could not be removed: ${remains}`] : ["it was removed"]),
          ...(typeof unseen === "string" ? [unseen] : [])
        ];
        stderr.write(
          `[worktree] ${typeof remains === "string" ? "left behind" : "not certainly gone:"} ${String(worktreePath)} (${String(branch)}): ` +
            `its making did not finish, and ${accounts.join("; ")}${worktreeAttribution(event.params, "; ")}\n`
        );
        return;
      }
      if (event.method === "worktree/finalisationFailed") {
        const worktreePath = typeof event.params.path === "string" ? event.params.path : "<unknown>";
        const branch = typeof event.params.branch === "string" ? event.params.branch : "<unknown>";
        const message = typeof event.params.message === "string" ? event.params.message : "unknown error";
        stderr.write(`[worktree] finalisation failed for ${worktreePath} (${branch}): ${message}${worktreeAttribution(event.params, "; ")}\n`);
        return;
      }
      if (event.method !== "worktree/finished") {
        return;
      }
      const worktreePath = typeof event.params.path === "string" ? event.params.path : "<unknown>";
      const branch = typeof event.params.branch === "string" ? event.params.branch : "<unknown>";
      const reportUnchanged = invocation.kind === "agent" && invocation.agentOptions.isolation === "worktree";
      if (!reportUnchanged && event.params.changed !== true) {
        return;
      }
      const location = event.params.branch === null && typeof event.params.tipCommit === "string"
        ? `detached at ${event.params.tipCommit}` : branch;
      stderr.write(`[worktree] ${worktreeStatePhrase(event.params.state)} ${worktreePath} (${location})${worktreeAttribution(event.params, ": ")}\n`);
    });
    const runnerOptions = {
      source,
      filename: prepared.workflowPath,
      cwd,
      runtime,
      args: prepared.runnerArgs,
      env,
      log: (message: string) => {
        stderr.write(`${message}\n`);
      },
      onMeta: async (meta: unknown) => {
        progress?.setWorkflow(workflowName(meta));
        await statusWriter?.ready();
        await runRecordWriter?.noteMeta(meta);
        ending.throwIfEnded();
      },
      // From the body's own settlement an ending is late: a signal or a
      // lingering callback's exit changes nothing, and an uncaught
      // exception is a failure of the run to end cleanly (judged in the
      // finally). Marked by the runner in the body promise's continuation,
      // ahead of its own awaits, so a zero-delay timer armed before
      // `return` is already late when it fires.
      onBodySettled: () => ending.settleBody(),
      onWorkflowInvocation: async (invocation: { scriptPath: string; source: string; args: unknown }) => {
        try {
          // Nesting is one level, so every recorded child's parent is the
          // root (ordinal 0). Deeper nesting would thread the ordinal back
          // through the runner; today there is nothing to thread.
          await runRecordWriter?.recordWorkflowInvocation({ ...invocation, parentOrdinal: 0 });
        } catch (error) {
          // Recording is observability: a failed provenance write must not
          // fail the composition it describes. Same contract as agent
          // records (`runRecord/writeFailed`).
          stderr.write(`[run-record] failed to archive a workflow invocation: ${formatError(error)}\n`);
        }
      }
    };
    // A signal that landed while the run was being set up has already
    // declared the run interrupted: the body does not start, so nothing of
    // the script's own can print after the hand-off line the catch below
    // writes.
    ending.throwIfEnded();
    let raced: { result: unknown };
    try {
      raced = await superviseScriptSettlement(
        Promise.race([runWorkflowScript(runnerOptions), ending.promise]),
        prepared.workflowPath,
        timeoutMs
      );
    } finally {
      // The runner's callback settles the body on its own promise; this
      // settles it when the race ends any other way — the whole-workflow
      // timeout, a run ending that won the race — so an ending the still-
      // running body raises during teardown is judged as late, never
      // recorded against a race that has already settled and lost.
      ending.settleBody();
    }
    const { result } = raced;
    // Under identity the resolution is an envelope, so the collapse
    // signal is the envelope's output — an exhausted identified worker
    // must still fail the run, not print `{output: null}` at exit 0.
    const directAgentOutput =
      invocation.kind === "agent" && invocation.agentOptions.identity === true && result !== null
        ? (result as { output: unknown }).output
        : result;
    if (invocation.kind === "agent" && directAgentOutput === null && !completedDirectAgentWithNull(runtime)) {
      throw new SingleAgentFailedError(runtime.lastAgentRecord?.()?.attempts.at(-1)?.failure ?? null);
    }

    const serialised = serialiseResult(result);
    stdout.write(`${serialised}\n`);
    finalRecord = { status: "complete", exitCode: 0, result: JSON.parse(serialised) };
    exitCode = 0;
  } catch (error) {
    // A failed workflow would otherwise discard every completed worker's
    // output — whether it was stopped, timed out, or threw (a transport hiccup
    // an hour in counts). The partial envelope is published after teardown:
    // a worker can still settle successfully while its engine is closing.
    const status =
      error instanceof WorkflowTimeoutError ? "timed-out" : error instanceof WorkflowInterruptedError ? "interrupted" : "failed";
    terminalError = error instanceof SingleAgentFailedError && error.failure !== null
      ? error.failure : describeError(error);
    // The recorded exit code is the code the process exits with: a
    // signal-stopped run takes the shell convention (128 + the signal
    // number) so an archive reconciled against `$?` agrees with it.
    finalRecord = { status, exitCode: error instanceof WorkflowInterruptedError ? error.exitCode : 1, result: null };
    // Operational failures present a cause-first operator diagnosis;
    // author errors keep their clean line, and only a genuinely unknown
    // error falls through to its stack — internals as evidence, never as
    // the default surface.
    const lastAgentRecord =
      (runtime as { lastAgentRecord?: () => RuntimeAgentRecord | null } | null)?.lastAgentRecord?.() ?? null;
    const diagnosis = presentTerminalError(error, {
      archiveDir: runRecordWriter?.archiveDir ?? null,
      lastAgentRecord,
      agentRecordFile: lastAgentRecord === null ? null : writtenAgentRecordFile(runtime, lastAgentRecord.id)
    });
    stderr.write(`${diagnosis ?? formatError(error)}\n`);
    exitCode = finalRecord.exitCode;
  } finally {
    // A teardown failure is the run's own failure to end cleanly: workers
    // may still be alive, the archive may be unsealed. It surfaces here —
    // on stderr, in the sentinel, and in the exit code — instead of
    // escaping past a `complete` sentinel that has already promised a clean
    // end. Surfacing only: nothing is retried.
    let teardownError: { kind: string; message: string } | null = null;
    const judgeLateEnding = lateEndingJudge(ending, stderr);
    try {
      try {
        // The interrupt watch stays armed through everything below: a
        // second signal during teardown, seal, or sentinel write is
        // absorbed, never handed to the signal's default.
        // Tear workers down while the archive is still open so their terminal
        // status can replace the dispatch-time snapshot before the run is sealed.
        if (runtime !== null) {
          const terminalStatus = finalRecord?.status;
          // A run whose body returned cleanly did not fail, so the workers it
          // tears down here were interrupted by the run ending — not failed
          // with a `run-failed` cause — and their records say the body
          // returned, not that the run was interrupted. The word and the
          // occasion are chosen here, the one site that already knows the
          // body's outcome; `abandoned` stays the reaper's alone.
          const pendingWorkers = progress?.snapshot().totals;
          if (pendingWorkers !== undefined && pendingWorkers.active + pendingWorkers.queued > 0) {
            stderr.write("[teardown] stopping workers and their commands\n");
          }
          await runtime.close(
            terminalStatus === "complete" ? "interrupted" : terminalStatus === undefined ? "failed" : terminalStatus,
            terminalStatus === "complete" ? "body-returned" : "run-ended"
          );
          if (terminalStatus === "complete") {
            reportLegsUnfinishedAtReturn(runtime, stderr);
          }
        }
      } catch (error) {
        teardownError = describeError(error);
        // Through the shared seam first: a teardown-time engine or
        // app-server death must not be attributed to the author's own
        // calls with a stack into the bundle.
        stderr.write(`[teardown] the run failed to end cleanly: ${presentOperationalError(error) ?? formatError(error)}\n`);
      }
      const unmatched = remap?.ledger.unmatched();
      for (const rule of unmatched ?? []) {
        stderr.write(`[remap] rule ${JSON.stringify(rule)} matched no dispatch\n`);
      }
      const singleFamily = ambientSettings.singleFamilyNotice ? reportSingleFamily(runtime, stderr) : null;
      progress?.finish();
      if (finalRecord !== null && finalRecord.status !== "complete" && terminalError !== null) {
        // close() has settled the workers, including any answer that
        // outraced cancellation. stdout and the archive share this one
        // serialisation, after the same barrier the sentinel's tally uses.
        const serialised = serialiseResult(partialResult(runtime, finalRecord.status, terminalError));
        stdout.write(`${serialised}\n`);
        finalRecord.result = JSON.parse(serialised);
      }
      teardownError ??= judgeLateEnding();
      // The seal runs even when worker teardown failed: close() rejects by
      // design when a cancellation cause must surface, and skipping the seal
      // for it would strand the archive in-progress — unattestable by the
      // sentinel and left for the reaper to misread as an abandoned run.
      try {
        if (runRecordWriter !== null) {
          // A teardown failure degrades the sealed status the same way it
          // degrades the sentinel below: the archive must not read
          // `complete` under a sentinel saying the run failed to end.
          await runRecordWriter.finish({
            ...(finalRecord ?? { status: "failed" as const, exitCode: 1, result: null }),
            ...(teardownError !== null ? { status: "failed" as const, exitCode: 1 } : {}),
            error: terminalError ?? teardownError,
            ...(unmatched === undefined ? {} : { dispatchRemapUnmatched: unmatched }),
            singleFamily
          });
        }
      } catch (error) {
        teardownError ??= describeError(error);
        stderr.write(`[teardown] the archive failed to seal: ${presentOperationalError(error) ?? formatError(error)}\n`);
      }
    } finally {
      // The sentinel ends the run for whoever is watching it, so the finished
      // snapshot is published first: asking for it does not wait for the
      // write, and with recording off nothing else here would. The wait is
      // for that snapshot and not for later heartbeats, and a status write
      // that fails never rejects.
      await statusWriter?.ready();
      // Last, so a supervisor woken by the sentinel finds the archive already
      // sealed — and in its own finally, so a teardown or archive-seal error
      // cannot skip the wake signal. Every terminal transition this launcher
      // can handle passes through here — success, failure, timeout,
      // interruption, salvage — and a missing finalRecord is itself a
      // failure outcome.
      const settled = finalRecord ?? { status: "failed" as const, exitCode: 1 };
      // An uncaught exception that landed during the seal is judged here,
      // after the archive: the sentinel and the exit code still say the run
      // did not end cleanly, even where the manifest sealed before it.
      teardownError ??= judgeLateEnding();
      // A teardown failure degrades whatever the body earned: the outcome
      // the sentinel publishes and the code the process exits with both say
      // the run did not end cleanly. The reason has a field of its own, and
      // also fills `error` where nothing else ended the run: a run that had
      // already failed keeps what ended it there, and still says its
      // teardown could not confirm a clean end.
      const terminal = teardownError === null ? settled : { status: "failed" as const, exitCode: 1 };
      exitCode = terminal.exitCode;
      try {
        await sentinel.writeTerminal(terminal.status, terminal.exitCode, reportSentinelError, {
          workers: workerOutcomes(progress, runtime),
          error: terminalError ?? teardownError,
          teardownError,
          // The sealed manifest's own digest, attested from outside the file
          // it covers. A missing writer or an unsealed archive says why no
          // digest can be attested rather than omitting the field.
          manifest: manifestAttestation(runRecordWriter, recordingEnabled)
        });
      } finally {
        try {
          // The live status file goes only once the sentinel is written (or
          // its write has failed), so a supervisor watching the run always
          // finds one or the other: never neither, which is what a run that
          // vanished looks like. Its last snapshot is the finished run's.
          if (statusWriter !== null) {
            await statusWriter.close();
          }
          await options.endProcess?.(exitCode);
        } finally {
          try {
            await stopExpiry?.();
          } finally {
            // The run's terminal work is done: the handlers come off so a
            // library caller's process keeps its own signal behaviour.
            ending.dispose();
          }
        }
      }
    }
  }
  return exitCode;
}

/**
 * A failed run's recovered work, marked so a driver can tell it apart from a clean
 * return. The `partial: true` flag plus the non-zero exit code distinguish it
 * from a normal result (which is the script's raw return value); `reason` says
 * how the run ended and `error` what ended it — the same `{ kind, message }`
 * the manifest and the sentinel carry, so stdout alone answers "why".
 */
interface PartialResult {
  partial: true;
  reason: "interrupted" | "timed-out" | "failed";
  error: { kind: string; message: string };
  completed: readonly CompletedAgentOutput[];
}

function partialResult(
  runtime: EnsembleRuntime | null,
  reason: PartialResult["reason"],
  error: PartialResult["error"]
): PartialResult {
  // Injected test runtimes may not carry the collector; read it defensively,
  // mirroring how `progress` is read above.
  const completed =
    (runtime as { completedOutputs?: () => readonly CompletedAgentOutput[] } | null)?.completedOutputs?.() ?? [];
  return { partial: true, reason, error, completed };
}

/**
 * The run's worker tally as the launcher observed it, or null when there was
 * nothing to count (an injected test runtime with no progress model). It is
 * a partition of the run's legs: settled on their own account (`done`,
 * `failed`), cut short by the run ending with a record naming the run's
 * shutdown status (`cutShort`), or abandoned with no outcome ever observed
 * (`unsettled`).
 */
function workerOutcomes(progress: RunProgress | undefined, runtime: EnsembleRuntime | null): SentinelWorkerOutcomes | null {
  // The runtime's shutdown tally is the determinate figure: it was taken at
  // the instant the run ended, before teardown settled some in-flight legs
  // and not others. Reading the live progress model here would report
  // whichever stragglers happened to land first.
  const tally = (runtime as { shutdownTally?: () => ShutdownTally | null } | null)?.shutdownTally?.() ?? null;
  if (tally !== null) {
    return { done: tally.done, failed: tally.failed, cutShort: tally.cutShort, unsettled: tally.unsettled };
  }
  // An injected test runtime that never closed, or one with no progress
  // model at all, falls back to whatever the launcher itself can count.
  if (progress === undefined) {
    return null;
  }
  // An injected runtime that publishes no tally never told the launcher how
  // it disposed of its legs, so the launcher cannot claim any of them were
  // cut short with a record: what it observed is workers whose outcome it
  // never saw, which is exactly `unsettled`.
  const totals = progress.snapshot().totals;
  return { done: totals.done, failed: totals.failed, cutShort: 0, unsettled: totals.active + totals.queued };
}

/** The file that holds an agent's record, or null where none does and stderr is a failure's only account. */
function writtenAgentRecordFile(runtime: EnsembleRuntime | null, agentId: number): string | null {
  return (runtime as { agentRecordFile?: (agentId: number) => string | null } | null)?.agentRecordFile?.(agentId) ?? null;
}

function completedDirectAgentWithNull(runtime: EnsembleRuntime): boolean {
  const completed =
    (runtime as { completedOutputs?: () => readonly CompletedAgentOutput[] }).completedOutputs?.() ?? [];
  return completed.some((agent) => agent.output === null);
}

/** Where a chain is declared: the call that carries it, the script's `defaults`, or its place in the machine's file. */
function chainName({ source, agentId, label }: Record<string, unknown>): string {
  const { kind, target, key, engine } = (source ?? {}) as { kind?: unknown; target?: unknown; key?: unknown; engine?: unknown };
  switch (kind) {
    case "call": return `agent ${String(agentId)}${typeof label === "string" ? ` (${label})` : ""}'s fallback chain`;
    case "defaults": return `the script's defaults.${String(engine)}.fallback chain`;
    case "target": return `the machine's chain targets.${String(target)}.fallback`;
    default: return `the machine's chain fallback.${String(key)}`;
  }
}

/** What a worker runs without, or at instead, as the rest of "agent 3 runs …". */
function unhonouredAccount({ option, requested }: Record<string, unknown>): string {
  switch (option) {
    case "lean": return "without the lean start it asked for";
    case "strip": return `with its ${(requested as string[]).join(" and ")}, which it asked to strip`;
    case "compaction.atTokens": return `without its compaction threshold of ${String(requested)} tokens`;
    case "compaction.prompt": return "without its compaction prompt";
    case "compact": return "without the compaction that compact() asked for";
    case "focus": return "without the focus given to compact()";
    default: return `at its model's default effort, not ${JSON.stringify(requested)}`;
  }
}

/** A chain target as a notice names it: `engine/model`, or the engine alone when the target left its model unpinned. */
function targetName(target: unknown): string {
  const { engine, model } = (target ?? {}) as { engine?: unknown; model?: unknown };
  const name = typeof engine === "string" ? engine : "unknown";
  return typeof model === "string" ? `${name}/${model}` : name;
}

function workflowName(meta: unknown): string | null {
  if (typeof meta === "object" && meta !== null && "name" in meta) {
    const name = (meta as { name?: unknown }).name;
    return typeof name === "string" ? name : null;
  }
  return null;
}

interface InvocationTuning {
  workerScope?: WorkerScopeGrouping;
  budgetCeilings?: EngineBudgetCeilings;
  agentCeiling?: number | null;
  concurrencyCaps?: EngineConcurrencyCaps;
  timeoutMs?: number;
  /** Run-wide capability strip, united with each call's own list. */
  strip?: StrippableCapability[];
  /** Optional opaque identity of the process or session that invoked this run. */
  callerIdentity?: string;
  /** The scope this run's holds publish under; outranks the inherited env variable. */
  holdScope?: string;
  remap?: string[];
  /** Run-wide lean start: every worker begins without the operator's interactive context. */
  lean?: boolean;
}

interface ParsedWorkflowInvocation extends InvocationTuning {
  kind: "workflow";
  scriptArg: string | undefined;
  args: unknown;
  /** Whether args came through --json-args, independent of the parsed value's shape. */
  jsonArgsProvided: boolean;
}

interface ParsedAgentInvocation extends InvocationTuning {
  kind: "agent";
  prompt: string;
  /** The call's options: `engine` absent where `--target` names a binding instead. */
  agentOptions: Omit<AgentOptions, "engine"> & { engine?: EngineName };
  task?: string;
}

type ParsedInvocation = ParsedWorkflowInvocation | ParsedAgentInvocation;

interface PreparedRun {
  workflowPath: string;
  source?: string;
  runnerArgs: unknown;
  recordArgs: unknown;
}

async function prepareRun(invocation: ParsedInvocation, cwd: string, program: string): Promise<PreparedRun> {
  if (invocation.kind === "agent") {
    // The direct agent's own pre-run check, judged before any run artefact
    // exists: the runtime would reject the same path at agent(), but by
    // then a record and a sentinel would already claim a run for a worker
    // that was never going to be placed.
    if (invocation.agentOptions.cwd !== undefined) {
      const requestedCwd = path.resolve(cwd, invocation.agentOptions.cwd);
      let isDirectory = false;
      try {
        isDirectory = (await stat(requestedCwd)).isDirectory();
      } catch {
        isDirectory = false;
      }
      if (!isDirectory) {
        throw new CliUsageError(`${program} agent: --cwd must name an existing directory; got ${requestedCwd}; choose an existing directory or omit --cwd`);
      }
    }
    return {
      workflowPath: path.join(cwd, "<ensemble-agent>"),
      source: singleAgentWorkflowSource(invocation),
      runnerArgs: [],
      recordArgs: {
        prompt: invocation.prompt,
        options: invocation.agentOptions
      }
    };
  }

  if (invocation.scriptArg === undefined) {
    throw new Error("workflow invocation has no script path");
  }
  const workflowPath = path.resolve(cwd, invocation.scriptArg);
  await checkWorkflowScriptPath(workflowPath);
  return {
    workflowPath,
    runnerArgs: invocation.args,
    recordArgs: invocation.args
  };
}

/**
 * The launcher's own filesystem requirements, judged at the acceptance
 * boundary so a denial is a rejected invocation rather than a run that
 * fails after it began: the durable record's store, when recording is on.
 * With recording off a store the launcher cannot use costs only the
 * sentinel, which the run reports and runs on without, so it is not
 * required. The status directory is not among them, since a failed status
 * write never breaks a run, and no engine's is: the runtime judges an
 * engine's requirements before that engine's first attempt.
 */
function launcherResourceRequirements(
  recordDir: string | null,
  injectedRecordDir: boolean,
  settings: AmbientSettings,
  env: NodeJS.ProcessEnv,
  role = "run record store"
): ResourceRequirement[] {
  if (recordDir === null || recordDir.length === 0) {
    return [];
  }
  const layer = settings.runRecordStoreDir.layer;
  const setting = injectedRecordDir ? "the runRecordDir option"
    : layer === "config-file" ? `run_record.dir in ${settings.configFile}` : RUN_RECORD_DIR_ENV;
  const directory = !injectedRecordDir && layer === "default"
    ? defaultDirectory({ rule: "$XDG_DATA_HOME/ensemble (else ~/.local/share/ensemble)", movedBy: RUN_RECORD_DIR_ENV },
      env.XDG_DATA_HOME ? readSetting("XDG_DATA_HOME", env.XDG_DATA_HOME, process.cwd()) : path.join(homedir(), ".local", "share"), "ensemble")
    : declaredDirectory(readSetting(setting, recordDir, process.cwd()));
  return [{ owner: "launcher", role, access: "create-entries", ...directory }];
}

function singleAgentWorkflowSource(invocation: ParsedAgentInvocation): string {
  const meta = {
    name: "ensemble-agent",
    description: "Single worker invoked from the Ensemble CLI",
    ...(invocation.task !== undefined ? { task: invocation.task } : {})
  };
  return [
    `export const meta = ${JSON.stringify(meta)};`,
    `return await agent(${JSON.stringify(invocation.prompt)}, ${JSON.stringify(invocation.agentOptions)});`,
    ""
  ].join("\n");
}

function cliFlags(invocation: ParsedInvocation): {
  workerScope?: WorkerScopeGrouping;
  budget?: Record<string, number | null>;
  agentCeiling?: number | null;
  concurrency?: Record<string, number>;
  timeoutMs?: number;
  strip?: string[];
  lean?: boolean;
  remap?: string[];
  jsonArgs: boolean;
} {
  return {
    ...(invocation.budgetCeilings !== undefined ? { budget: invocation.budgetCeilings } : {}),
    ...(invocation.agentCeiling !== undefined ? { agentCeiling: invocation.agentCeiling } : {}),
    ...(invocation.workerScope !== undefined ? { workerScope: invocation.workerScope } : {}),
    ...(invocation.concurrencyCaps !== undefined ? { concurrency: invocation.concurrencyCaps } : {}),
    ...(invocation.timeoutMs !== undefined ? { timeoutMs: invocation.timeoutMs } : {}),
    ...(invocation.strip !== undefined ? { strip: invocation.strip } : {}),
    ...(invocation.lean === true ? { lean: true } : {}),
    ...(invocation.remap === undefined ? {} : { remap: invocation.remap }),
    jsonArgs: invocation.kind === "workflow" && invocation.jsonArgsProvided
  };
}

function runtimeConcurrencyOptions(settings: AmbientSettings): {
  agentCeiling?: number | null;
  concurrencyCaps?: EngineConcurrencyCaps;
} {
  const concurrencyCaps: EngineConcurrencyCaps = {};
  for (const engine of ["codex", "claude", "opencode", "agy", "zcode"] as const) {
    const resolved = settings.concurrencyCaps[engine];
    if (resolved.layer !== "default") {
      concurrencyCaps[engine] = resolved.value;
    }
  }
  return {
    ...(settings.agentCeiling.layer !== "default" ? { agentCeiling: settings.agentCeiling.value } : {}),
    ...(Object.keys(concurrencyCaps).length > 0 ? { concurrencyCaps } : {})
  };
}

function recordConcurrency(
  settings: AmbientSettings,
  progress: RunProgress | undefined
): {
  agentCeiling: AmbientSettings["agentCeiling"];
  engines: Partial<AmbientSettings["concurrencyCaps"]>;
} {
  const snapshot = progress?.snapshot();
  if (snapshot === undefined) {
    return { agentCeiling: settings.agentCeiling, engines: settings.concurrencyCaps };
  }
  const engines: Partial<AmbientSettings["concurrencyCaps"]> = {};
  for (const engine of ["codex", "claude", "opencode", "agy", "zcode"] as const) {
    const cap = snapshot.engines[engine]?.cap;
    if (cap !== null && cap !== undefined) {
      engines[engine] = { value: cap, layer: settings.concurrencyCaps[engine].layer };
    }
  }
  return { agentCeiling: settings.agentCeiling, engines };
}

/**
 * Effective budget ceilings and whole-run timeout with their winning
 * layers, the shape `recordConcurrency` established. Both settings resolve
 * from the flag alone today, so absence is honestly `default` — never an
 * inferred env or config attribution. A programmatically injected timeout
 * (a library caller's `timeoutMs`) records under `default` too: it is the
 * baseline this run started from, not a layer the operator chose.
 */
function recordEffectiveSettings(
  invocation: ParsedInvocation,
  injectedTimeoutMs: number | undefined
): EffectiveRunSettingsRecord {
  const budgetCeilings: EffectiveRunSettingsRecord["budgetCeilings"] = {};
  for (const engine of ["codex", "claude", "opencode", "agy", "zcode"] as const) {
    const flagged = invocation.budgetCeilings?.[engine];
    budgetCeilings[engine] =
      flagged !== undefined ? { value: flagged, layer: "flag" } : { value: null, layer: "default" };
  }
  const timeoutMs = invocation.timeoutMs ?? injectedTimeoutMs ?? null;
  return {
    budgetCeilings,
    runTimeoutMs: { value: timeoutMs, layer: invocation.timeoutMs !== undefined ? "flag" : "default" }
  };
}

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

class WorkflowInterruptedError extends Error {
  constructor(readonly signal: InterruptSignal) {
    super(`Workflow interrupted by ${signal}`);
    this.name = new.target.name;
  }

  /** The shell convention for a signal-stopped process: 128 + the signal number. */
  get exitCode(): number {
    return 128 + INTERRUPT_SIGNAL_NUMBERS[this.signal];
  }
}

/**
 * The workflow body called `process.exit`. The body runs in the launcher's
 * own process, so the call is intercepted and settled as a run ending — a
 * failed one, since the script returned nothing — rather than ending the
 * process with the record unsealed and no sentinel. The requested code is
 * named; the run's own exit code is the failure's.
 */
class WorkflowProcessExitError extends Error {
  constructor(readonly requestedCode: number | null) {
    super(
      `Workflow script called process.exit(${requestedCode === null ? "" : String(requestedCode)}); ` +
        "a script ends its run by returning a result, so the run is recorded as failed"
    );
    this.name = new.target.name;
  }
}

/**
 * An exception reached the process with nothing to catch it while the run
 * was live — most often a throw inside a timer or callback the script left
 * running, but equally an unhandled rejection (Node raises it as an
 * uncaught exception) or a fault in the launcher itself; the message names
 * the exception, not its author. Node's default would end the process
 * there, record unsealed and sentinel unwritten; during a run it is a run
 * ending, and after the body has settled it is a failure to end cleanly.
 */
class WorkflowUncaughtExceptionError extends Error {
  constructor(cause: unknown) {
    super(`Uncaught exception ended the run: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause
    });
    this.name = new.target.name;
  }
}

const INTERRUPT_SIGNAL_NUMBERS: Record<InterruptSignal, number> = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 };

interface RunEndingWatch {
  /** Rejects with the ending on the first one observed while the body runs or is still to start — the run's ending. */
  promise: Promise<never>;
  /** Throws that same ending if one has already been observed — the gate before work that must not start once the run is declared ended. */
  throwIfEnded: () => void;
  /** Marks the body settled: every ending observed from now on is late (`lateEnding`), absorbed rather than rejected. */
  settleBody: () => void;
  /**
   * The most consequential ending observed after the body settled, or null.
   * A signal or a lingering callback's `process.exit` is absorbed and
   * changes nothing — the result already printed stands; an uncaught
   * exception is the run failing to end cleanly, and the terminal path
   * degrades the outcome. An exception replaces an earlier absorbed ending;
   * an ending that lands during the sentinel's own write or later, after the
   * last judgement, is outside every surface.
   */
  readonly lateEnding: Error | null;
  /** Releases the handlers and restores `process.exit`: only once the launcher's terminal work is done, never on the way there. */
  dispose: () => void;
}

/**
 * The judge of a late ending for the terminal path, asked twice — after the
 * worker teardown and again after the archive's seal, so an exception that
 * lands mid-seal is still judged, an exception that replaced an already
 * reported exit included — and reporting each ending once. An
 * uncaught exception after the body settled is reported and returned as the
 * teardown failure; a late `process.exit` is reported as ignored, in a line
 * that says what stands (the result) rather than borrowing the in-window
 * message's consequence; a late signal is silent — docs/cli.md documents it
 * as absorbed. Null when there is nothing to degrade.
 */
function lateEndingJudge(ending: RunEndingWatch, stderr: Writable): () => { kind: string; message: string } | null {
  let reported: Error | null = null;
  return () => {
    const late = ending.lateEnding;
    if (late === null) {
      return null;
    }
    const unreported = late !== reported;
    reported = late;
    if (late instanceof WorkflowUncaughtExceptionError) {
      if (unreported) {
        stderr.write(`[teardown] the run failed to end cleanly: ${late.message}\n`);
      }
      return describeError(late);
    }
    if (unreported && late instanceof WorkflowProcessExitError) {
      const code = late.requestedCode === null ? "" : String(late.requestedCode);
      stderr.write(`[teardown] a process.exit(${code}) after the script returned was ignored; the run's result stands\n`);
    }
    return null;
  };
}

/**
 * One line per worker the run's end left unfinished after the body
 * returned: the script started the call and returned without awaiting it.
 * A worker past dispatch was torn down — its record reads `interrupted`
 * with a `run-interrupted` cause, the sentinel counts it `cut_short`; one
 * whose dispatch record was still landing was abandoned — its record reads
 * `abandoned`, the sentinel counts it `unsettled`. Either record's cause
 * message names the return (the runtime's `body-returned` close occasion),
 * so the archive tells the same story as this line. Either way its answer
 * is lost. The line makes the slip visible without punishing it: the run is
 * complete on the body's own account.
 */
function reportLegsUnfinishedAtReturn(runtime: EnsembleRuntime, stderr: Writable): void {
  // Injected test runtimes may not carry the accessor; read it defensively,
  // as `workerOutcomes` reads the tally.
  const legs = (runtime as { unfinishedLegs?: () => readonly UnfinishedLeg[] }).unfinishedLegs?.() ?? [];
  for (const leg of legs) {
    const label = leg.label === null ? "" : ` (${leg.label})`;
    const fate = leg.disposition === "cut-short" ? "cut short" : "abandoned before its dispatch record landed";
    stderr.write(`[teardown] the script returned without awaiting agent ${leg.id}${label}: ${fate}, its answer lost — await the call to keep it\n`);
  }
}

/**
 * Says on stderr, at the run's end, that every worker resolved onto one
 * model family at dispatch, before any fallback step, and returns that judgement for the manifest; null, with
 * nothing said, where the workers spanned families, none ran, or a
 * worker's family is unknown. A doer and its reviewer on one family have
 * lost the cross-check the run was written for, and a binding mistake that
 * puts them there shows nowhere in the launch.
 */
function reportSingleFamily(runtime: EnsembleRuntime | null, stderr: Writable): SingleFamilyJudgement | null {
  // Injected test runtimes may not carry the judgement; read it defensively.
  const judgement = (runtime as { singleFamily?: () => SingleFamilyJudgement | null } | null)?.singleFamily?.() ?? null;
  if (judgement !== null) {
    const workers = judgement.workers === 1 ? "1 worker" : `all ${judgement.workers} workers`;
    stderr.write(`[single-family] ${workers} resolved onto one model family at dispatch: ${judgement.family}\n`);
  }
  return judgement;
}

/**
 * Arms the run's endings for the life of the run: SIGINT, SIGTERM and,
 * unless the caller asked for hangups to be ignored, SIGHUP, a
 * `process.exit` call from the body, and an exception nothing in the body
 * caught. The first observed declares the run ended; every later one is
 * absorbed — the handlers stay installed through the handled shutdown, so an
 * impatient second Ctrl-C, or an exit the body calls from a lingering
 * callback, cannot hand the process to Node's default and kill it with the
 * envelope printed but the record unsealed and the sentinel unwritten. A run
 * the launcher has declared ended ends exactly once, fully accounted; the
 * operator who needs it dead sooner has SIGKILL, which no handler can absorb
 * and the sentinel never promised.
 *
 * `process.exit` is replaced for the window, never merely observed: the
 * body runs in this process, so the only way to make its exit a handled
 * ending is to keep the process alive at the call. The replacement records
 * the ending and throws, so an uncaught call unwinds the caller's stack; a
 * body that catches the throw keeps running into a runtime that is already
 * closing — its later `agent()` calls fail on shutdown and its return value
 * is discarded, because the ending stands. A throw from a detached
 * callback reaches the `uncaughtException` handler armed beside it, which
 * recognises the ending it already recorded. Any other uncaught exception
 * in the window is a run ending of its own kind.
 */
/** Late endings by consequence: a failure to end cleanly above an absorbed exit above an absorbed signal. */
function lateEndingRank(error: Error): number {
  return error instanceof WorkflowUncaughtExceptionError ? 2 : error instanceof WorkflowProcessExitError ? 1 : 0;
}

function watchRunEndings(): RunEndingWatch {
  // The exit-code table is the one enumeration of handled signals: a
  // signal that joins it is armed here with no further change.
  const signals = (Object.keys(INTERRUPT_SIGNAL_NUMBERS) as InterruptSignal[])
    .filter((signal) => signal !== "SIGHUP" || !callerIgnoresHangups());
  const handlers = new Map<InterruptSignal, () => void>();
  const originalExit = process.exit;
  let observed: Error | null = null;
  let lateEnding: Error | null = null;
  let bodySettled = false;
  let reject: (error: Error) => void = () => undefined;

  const promise = new Promise<never>((_resolve, rejectRun) => {
    reject = rejectRun;
  });
  const end = (error: Error): void => {
    if (bodySettled) {
      // The most consequential late ending is kept: an uncaught exception
      // outranks an absorbed exit, which outranks an absorbed signal, so an
      // exit that fired first cannot mask the exception the terminal path
      // must judge.
      if (lateEnding === null || lateEndingRank(error) > lateEndingRank(lateEnding)) {
        lateEnding = error;
      }
      return;
    }
    if (observed !== null) {
      return;
    }
    observed = error;
    reject(error);
  };

  for (const signal of signals) {
    const handler = () => end(new WorkflowInterruptedError(signal));
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  const intercepted = ((code?: number | string | null): never => {
    const requested = typeof code === "number" ? code : typeof code === "string" ? Number.parseInt(code, 10) : null;
    const error = new WorkflowProcessExitError(Number.isNaN(requested) ? null : requested);
    end(error);
    throw error;
  }) as typeof process.exit;
  process.exit = intercepted;
  const onUncaught = (error: unknown): void => {
    end(error instanceof WorkflowProcessExitError ? error : new WorkflowUncaughtExceptionError(error));
  };
  process.on("uncaughtException", onUncaught);

  return {
    promise,
    throwIfEnded: () => {
      if (observed !== null) {
        throw observed;
      }
    },
    settleBody: () => {
      bodySettled = true;
    },
    get lateEnding() {
      return lateEnding;
    },
    dispose: () => {
      for (const [signal, handler] of handlers) {
        process.off(signal, handler);
      }
      handlers.clear();
      process.off("uncaughtException", onUncaught);
      if (process.exit === intercepted) {
        process.exit = originalExit;
      }
    }
  };
}

class WorkflowUnsettledError extends Error {
  constructor(filename: string) {
    super(`Workflow script ${filename} is still awaiting a promise, but the event loop has no work left to settle it`);
    this.name = new.target.name;
  }
}

/** Own the body's liveness until it settles or another ending wins the race. */
async function superviseScriptSettlement<T>(promise: Promise<T>, filename: string, timeoutMs: number | undefined): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  let idleCheck: NodeJS.Immediate | undefined;
  let onBeforeExit: (() => void) | undefined;
  const terminal = new Promise<never>((_resolve, reject) => {
    if (timeoutMs !== undefined) {
      // A deadline bounds live work; it cannot settle an otherwise stranded
      // script and must not suppress the idle ending.
      timeout = setTimeout(() => reject(new WorkflowTimeoutError(timeoutMs)), timeoutMs);
      timeout.unref();
    }
    onBeforeExit = () => {
      // A signal sent in the last timer callback can still be queued for
      // delivery. Give it a turn before declaring the body stranded.
      idleCheck = setImmediate(() => reject(new WorkflowUnsettledError(filename)));
    };
    process.once("beforeExit", onBeforeExit);
  });
  try {
    return await Promise.race([promise, terminal]);
  } finally {
    clearTimeout(timeout);
    clearImmediate(idleCheck);
    if (onBeforeExit !== undefined) process.off("beforeExit", onBeforeExit);
  }
}

class SingleAgentFailedError extends Error {
  constructor(readonly failure: { kind: string; message: string } | null) {
    super(failure?.message ?? "Agent failed without producing a result");
    this.name = new.target.name;
  }
}

async function parseInvocation(argv: string[], cwd: string, stdin: Readable, program: string): Promise<ParsedInvocation> {
  if (argv[0] === "agent") {
    return parseAgentInvocation(argv.slice(1), cwd, stdin, program);
  }
  return parseWorkflowInvocation(argv, cwd, program);
}

/** The run-tuning flags a workflow invocation takes before the script path; a value-less flag is one whose `type` is `boolean`. */
const WORKFLOW_TUNING_OPTIONS = {
  "json-args": { type: "string" },
  budget: { type: "string", multiple: true },
  "agent-ceiling": { type: "string" },
  concurrency: { type: "string", multiple: true },
  timeout: { type: "string" },
  strip: { type: "string", multiple: true },
  "caller-identity": { type: "string" },
  "hold-scope": { type: "string" },
  remap: { type: "string", multiple: true },
  "worker-scope": { type: "string" },
  lean: { type: "boolean" }
} as const;

async function parseWorkflowInvocation(argv: string[], cwd: string, program: string): Promise<ParsedWorkflowInvocation> {
  // A real workflow named run is valid; only diagnose the guessed verb
  // when that path does not exist. The terminator bypasses this hint.
  if (argv[0] === "run") {
    try {
      await stat(path.resolve(cwd, "run"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new CliUsageError(`${program}: "run" was taken as the script path; there is no run subcommand. Use: ${program} [run options] <script.js> [args...]`);
    }
  }
  const split = splitTuningFlags(argv, program);
  rejectDuplicateScalarFlags(split.tuningArgs);
  let parsed;
  try {
    parsed = parseArgs({
      args: split.tuningArgs,
      options: WORKFLOW_TUNING_OPTIONS,
      strict: true,
      allowPositionals: false
    });
  } catch (error) {
    // Same rendering contract as the agent path: a parseArgs rejection is
    // an author-facing usage error — one clean line, never a stack.
    const message = error instanceof Error ? error.message : String(error);
    throw new CliUsageError(message);
  }

  const jsonArgs = parsed.values["json-args"];
  const positionalArgs = split.scriptArg === undefined ? [] : split.scriptArgs;
  const args = jsonArgs === undefined ? positionalArgs : await parseJsonArgs(jsonArgs, cwd);
  const budgetCeilings = parseEngineMap(parsed.values.budget, parseBudgetCeiling, "--budget");
  const agentCeiling = parseAgentCeiling(parsed.values["agent-ceiling"]);
  const concurrencyCaps = parseEngineMap(parsed.values.concurrency, parseConcurrencyCap, "--concurrency");
  const timeoutMs = parseTimeoutMs(parsed.values.timeout);
  const strip = parseStripList(parsed.values.strip);
  const callerIdentity = parseCallerIdentity(parsed.values["caller-identity"]);
  const holdScope = parseHoldScope(parsed.values["hold-scope"]);
  const workerScope = parsed.values["worker-scope"] === undefined ? undefined : parseWorkerScopeGrouping(parsed.values["worker-scope"], "--worker-scope");

  return {
    kind: "workflow",
    scriptArg: split.scriptArg,
    args,
    jsonArgsProvided: jsonArgs !== undefined,
    ...(budgetCeilings !== undefined ? { budgetCeilings } : {}),
    ...(agentCeiling !== undefined ? { agentCeiling } : {}),
    ...(concurrencyCaps !== undefined ? { concurrencyCaps } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(strip !== undefined ? { strip } : {}),
    ...(callerIdentity !== undefined ? { callerIdentity } : {}),
    ...(workerScope !== undefined ? { workerScope } : {}),
    ...(holdScope !== undefined ? { holdScope } : {}),
    ...(parsed.values.remap === undefined ? {} : { remap: parsed.values.remap }),
    ...(parsed.values.lean === true ? { lean: true } : {})
  };
}

async function parseAgentInvocation(
  argv: string[],
  cwd: string,
  stdin: Readable,
  program: string
): Promise<ParsedAgentInvocation> {
  for (const argument of argv) {
    if (argument === "--") {
      break;
    }
    if (optionName(argument) === "--fallback-model") {
      throw new CliUsageError(
        "--fallback-model was retired; use --fallback with a JSON fallback chain instead."
      );
    }
  }
  rejectMisplacedAgentTuningFlags(argv, program);
  rejectDuplicateScalarFlags(argv);
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: AGENT_INVOCATION_OPTIONS,
      strict: true,
      allowPositionals: true
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const unknown = error instanceof Error && "code" in error && error.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION"
      ? unknownAgentOption(argv)
      : undefined;
    const missing = error instanceof Error && "code" in error && error.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE"
      ? missingAgentOptionValue(argv)
      : undefined;
    throw new CliUsageError(unknown !== undefined
      ? `${program} agent: ${unknownAgentOptionMessage(unknown)}`
      : missing !== undefined
        ? `${program} agent: ${missing} requires a value; put a value immediately after ${missing}, or omit the option`
        : message);
  }

  if (parsed.positionals.length > 1) {
    throw new CliUsageError(`${program} agent accepts exactly one prompt argument, or reads the prompt from stdin`);
  }
  const prompt = parsed.positionals[0] ?? (await readPrompt(stdin));
  if (prompt.trim().length === 0) {
    throw new CliUsageError(`${program} agent requires a prompt argument or a non-empty prompt on stdin`);
  }

  const rawEngine = parsed.values.engine;
  const target = parsed.values.target;
  if (rawEngine === undefined && target === undefined) {
    throw new CliUsageError(`${program} agent requires --engine or --target`);
  }
  // --target beside --engine or --model is the runtime's to refuse, naming
  // the configuration file whose binding would have supplied them.
  const engine = rawEngine === undefined ? undefined : parseEngineName(rawEngine, "--engine");
  const isolation = parseIsolation(parsed.values.isolation);
  const schema =
    parsed.values.schema === undefined
      ? undefined
      : ((await parseJsonValue(parsed.values.schema, cwd, "--schema")) as JsonSchema);
  if (schema !== undefined) {
    try {
      assertCompilableSchema(schema);
    } catch (error) {
      if (!(error instanceof InvalidAgentSchemaError)) throw error;
      const source = parsed.values.schema!.startsWith("@")
        ? path.resolve(cwd, parsed.values.schema!.slice(1))
        : "the inline argument";
      throw new CliUsageError(`--schema from ${source}: ${error.message}`);
    }
  }
  const fallback = parsed.values.fallback === undefined
    ? undefined
    : await parseJsonValue(parsed.values.fallback, cwd, "--fallback");
  try {
    assertValidFallbackOption(fallback);
  } catch (error) {
    throw new CliUsageError(`--fallback: ${error instanceof Error ? error.message : String(error)}`);
  }
  const agentTimeoutMs = parseTimeoutMs(parsed.values["timeout-ms"], "--timeout-ms");
  const budgetCeilings = parseEngineMap(parsed.values.budget, parseBudgetCeiling, "--budget");
  const agentCeiling = parseAgentCeiling(parsed.values["agent-ceiling"]);
  const concurrencyCaps = parseEngineMap(parsed.values.concurrency, parseConcurrencyCap, "--concurrency");
  const timeoutMs = parseTimeoutMs(parsed.values.timeout);
  const maxAttempts = parseMaxAttempts(parsed.values["max-attempts"]);
  const strip = parseStripList(parsed.values.strip);
  const callerIdentity = parseCallerIdentity(parsed.values["caller-identity"]);
  const holdScope = parseHoldScope(parsed.values["hold-scope"]);
  const workerScope = parsed.values["worker-scope"] === undefined ? undefined : parseWorkerScopeGrouping(parsed.values["worker-scope"], "--worker-scope");
  const agentOptions: ParsedAgentInvocation["agentOptions"] = {
    ...(engine !== undefined ? { engine } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(parsed.values.model !== undefined ? { model: parsed.values.model } : {}),
    ...(parsed.values.effort !== undefined ? { effort: parsed.values.effort } : {}),
    ...(parsed.values.label !== undefined ? { label: parsed.values.label } : {}),
    ...(parsed.values.phase !== undefined ? { phase: parsed.values.phase } : {}),
    ...(parsed.values.cwd !== undefined ? { cwd: parsed.values.cwd } : {}),
    ...(isolation !== undefined ? { isolation } : {}),
    ...(parsed.values.identity === true ? { identity: true } : {}),
    ...(schema !== undefined ? { schema } : {}),
    ...(fallback !== undefined ? { fallback } : {}),
    ...(agentTimeoutMs !== undefined ? { timeoutMs: agentTimeoutMs } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    ...(strip !== undefined ? { strip } : {})
  };

  return {
    kind: "agent",
    prompt,
    agentOptions,
    ...(parsed.values.task !== undefined ? { task: parsed.values.task } : {}),
    ...(budgetCeilings !== undefined ? { budgetCeilings } : {}),
    ...(agentCeiling !== undefined ? { agentCeiling } : {}),
    ...(concurrencyCaps !== undefined ? { concurrencyCaps } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(callerIdentity !== undefined ? { callerIdentity } : {}),
    ...(workerScope !== undefined ? { workerScope } : {}),
    ...(holdScope !== undefined ? { holdScope } : {}),
    ...(parsed.values.remap === undefined ? {} : { remap: parsed.values.remap }),
    ...(parsed.values.lean === true ? { lean: true } : {})
  };
}

function missingAgentOptionValue(argv: string[]): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--") return undefined;
    if (isKnownAgentOption(argument) && !isBooleanAgentFlag(argument)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) return argument;
      index += 1;
    }
  }
  return undefined;
}

/** Read the option from tokens: diagnostic punctuation can occur inside the argument itself. */
function unknownAgentOption(argv: string[]): string | undefined {
  try {
    const { tokens } = parseArgs({
      args: argv,
      options: AGENT_INVOCATION_OPTIONS,
      strict: false,
      allowPositionals: true,
      tokens: true
    });
    const unknown = tokens.find((token) => token.kind === "option" && !Object.hasOwn(AGENT_INVOCATION_OPTIONS, token.name));
    return unknown?.kind === "option" ? argv[unknown.index] : undefined;
  } catch {
    // A later malformed option must not replace the original diagnostic.
    return undefined;
  }
}

/** Keep option hints stable across Node versions and quote the positional example completely. */
function unknownAgentOptionMessage(option: string): string {
  const suggestion = suggestedOption(option);
  if (suggestion !== undefined) {
    return `Unknown option ${JSON.stringify(option)}. Did you mean ${JSON.stringify(suggestion)}?`;
  }
  return `Unknown option ${JSON.stringify(option)}. For a dash-leading prompt, put it after --, as in: -- ${quoteShellArgument(option)}`;
}

function suggestedOption(option: string, names = Object.keys(AGENT_INVOCATION_OPTIONS)): string | undefined {
  const name = option.split("=", 1)[0]!;
  const candidates = names
    .map((key) => ({ flag: `--${key}`, distance: optionDistance(name, `--${key}`) }))
    .filter(({ distance }) => distance <= 2)
    .sort((left, right) => left.distance - right.distance || left.flag.localeCompare(right.flag));
  const best = candidates[0];
  return best !== undefined && (candidates[1] === undefined || best.distance < candidates[1].distance)
    ? best.flag : undefined;
}

function workflowOptionMessage(option: string, program: string): string {
  const name = option.split("=", 1)[0]!;
  const known = isKnownAgentOption(name);
  const suggestion = known ? name : suggestedOption(option, [...new Set([...Object.keys(AGENT_INVOCATION_OPTIONS), ...Object.keys(WORKFLOW_TUNING_OPTIONS)])]);
  const hint = !known && suggestion !== undefined ? ` Did you mean ${JSON.stringify(suggestion)}?` : "";
  const placement = suggestion !== undefined && !Object.hasOwn(WORKFLOW_TUNING_OPTIONS, suggestion.slice(2))
    ? ` ${suggestion} belongs to ${program} agent; set script models and other worker options in agent() calls.`
    : "";
  return `${known ? "Agent option before script path:" : "Unknown option before script path:"} ${option}${hint || placement ? "." : ""}${hint}${placement}`;
}

function optionDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1) {
      current[column] = Math.min(
        current[column - 1]! + 1,
        previous[column]! + 1,
        previous[column - 1]! + (left[row - 1] === right[column - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[right.length]!;
}

async function readPrompt(stdin: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseIsolation(value: string | undefined): "worktree" | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value !== "worktree") {
    throw new CliUsageError(`--isolation must be worktree; got ${value}`);
  }
  return value;
}

function parseStripList(values: string[] | undefined): StrippableCapability[] | undefined {
  if (values === undefined) {
    return undefined;
  }
  for (const value of values) {
    if (!(STRIPPABLE_CAPABILITIES as readonly string[]).includes(value)) {
      throw new CliUsageError(
        `--strip must name a capability from: ${STRIPPABLE_CAPABILITIES.join(", ")}; got ${value}`
      );
    }
  }
  return [...new Set(values)] as StrippableCapability[];
}

function splitTuningFlags(
  argv: string[],
  program: string
): { tuningArgs: string[]; scriptArg: string | undefined; scriptArgs: string[] } {
  const tuningArgs: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === undefined) {
      continue;
    }

    if (value === "--") {
      return {
        tuningArgs,
        scriptArg: argv[index + 1],
        scriptArgs: argv.slice(index + 2)
      };
    }

    if (value === "agent" && tuningArgs.length > 0) {
      throw new CliUsageError(`${program}: Run option ${tuningArgs[0]} must come after agent: ${program} agent ${tuningArgs.join(" ")} --engine <engine> <prompt>`);
    }

    if (isKnownInlineOption(value) || isBooleanTuningOption(value)) {
      tuningArgs.push(value);
      continue;
    }

    if (isKnownOption(value)) {
      const optionValue = argv[index + 1];
      if (optionValue === undefined) {
        throw new CliUsageError(`Option ${value} expects a value`);
      }
      tuningArgs.push(value, optionValue);
      index += 1;
      continue;
    }

    if (value.startsWith("-")) {
      throw new CliUsageError(`${program}: ${workflowOptionMessage(value, program)}`);
    }

    const scriptArgs = argv.slice(index + 1);
    const misplacedTuningFlag = scriptArgs.find(
      (argument) => isKnownOption(argument) || isKnownInlineOption(argument) || isBooleanTuningOption(argument)
    );
    if (misplacedTuningFlag !== undefined) {
      throw new CliUsageError(
        `${program}: Run option ${misplacedTuningFlag} appears after the script path; put run options before the script, or put \`--\` before the script path to pass it through`
      );
    }

    return { tuningArgs, scriptArg: value, scriptArgs };
  }

  return { tuningArgs, scriptArg: undefined, scriptArgs: [] };
}

function rejectMisplacedAgentTuningFlags(argv: string[], program: string): void {
  let promptSeen = false;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === undefined) {
      continue;
    }
    if (value === "--") {
      return;
    }
    if (promptSeen && (isKnownOption(value) || isKnownInlineOption(value))) {
      throw new CliUsageError(`${program}: Tuning flag ${value} appears after the agent prompt; put tuning flags before the prompt`);
    }
    if (promptSeen && (isKnownAgentOption(value) || isKnownInlineAgentOption(value))) {
      // Same misplacement contract as the workflow form's post-script scan:
      // a flag after the prompt is a placement mistake to name, never an
      // option to quietly apply or a second positional to misroute.
      throw new CliUsageError(
        `${program}: Flag ${value} appears after the agent prompt; put flags before the prompt, or put \`--\` before a dash-leading prompt`
      );
    }
    // Whether a flag consumes the next token is the option map's `type`,
    // not a hand-kept flag list: a boolean flag declared in
    // AGENT_INVOCATION_OPTIONS takes no value, so the token after it may
    // be the prompt.
    if (isKnownInlineOption(value) || isBooleanAgentFlag(value)) {
      continue;
    }
    if (isKnownAgentOption(value) || isKnownOption(value)) {
      index += 1;
      continue;
    }
    if (!value.startsWith("-")) {
      promptSeen = true;
    }
  }
}

function rejectDuplicateScalarFlags(argv: string[]): void {
  const repeated = new Set<string>();
  for (const value of argv) {
    if (value === "--") {
      // Everything past the terminator is positional — a dash-leading
      // prompt repeating a pre-terminator flag's spelling is not a
      // duplicate option.
      return;
    }
    const flag = optionName(value);
    if (flag === undefined || isRepeatableOption(flag)) {
      continue;
    }
    if (repeated.has(flag)) {
      throw new CliUsageError(`Option ${flag} may only be specified once`);
    }
    repeated.add(flag);
  }
}

function optionName(value: string): string | undefined {
  if (!value.startsWith("--") || value === "--") {
    return undefined;
  }
  const equalsIndex = value.indexOf("=");
  return equalsIndex === -1 ? value : value.slice(0, equalsIndex);
}

function isRepeatableOption(flag: string): boolean {
  return flag === "--budget" || flag === "--concurrency" || flag === "--strip" || flag === "--remap";
}

function isKnownAgentOption(value: string): boolean {
  return value.startsWith("--") && Object.hasOwn(AGENT_INVOCATION_OPTIONS, value.slice(2));
}

/** The `--flag=value` spelling of a declared agent option. */
function isKnownInlineAgentOption(value: string): boolean {
  if (!value.startsWith("--") || !value.includes("=")) {
    return false;
  }
  return Object.hasOwn(AGENT_INVOCATION_OPTIONS, value.slice(2, value.indexOf("=")));
}

/** A declared agent flag that consumes no value token, read off the option map's own `type`. */
function isBooleanAgentFlag(value: string): boolean {
  if (!isKnownAgentOption(value)) {
    return false;
  }
  const name = value.slice(2) as keyof typeof AGENT_INVOCATION_OPTIONS;
  return AGENT_INVOCATION_OPTIONS[name].type === "boolean";
}

function isKnownOption(value: string): boolean {
  return (
    value === "--json-args" ||
    value === "--budget" ||
    value === "--agent-ceiling" ||
    value === "--concurrency" ||
    value === "--timeout" ||
    value === "--strip" ||
    value === "--caller-identity" ||
    value === "--worker-scope" ||
    value === "--hold-scope" ||
    value === "--remap"
  );
}

/** A tuning flag that consumes no value token, read off the option map's own `type` — not a hand-kept flag list. */
function isBooleanTuningOption(value: string): boolean {
  if (!value.startsWith("--")) {
    return false;
  }
  const name = value.slice(2);
  return Object.hasOwn(WORKFLOW_TUNING_OPTIONS, name) && WORKFLOW_TUNING_OPTIONS[name as keyof typeof WORKFLOW_TUNING_OPTIONS].type === "boolean";
}

function isKnownInlineOption(value: string): boolean {
  if (!value.startsWith("--") || !value.includes("=")) {
    return false;
  }
  return Object.hasOwn(WORKFLOW_TUNING_OPTIONS, value.slice(2, value.indexOf("=")));
}

async function parseJsonArgs(value: string, cwd: string): Promise<unknown> {
  return parseJsonValue(value, cwd, "--json-args");
}

async function parseJsonValue(value: string, cwd: string, flagName: "--json-args" | "--schema" | "--fallback"): Promise<unknown> {
  let source = value;
  let sourceDescription = "the argument";
  if (value.startsWith("@")) {
    const filename = value.slice(1);
    if (filename.length === 0) {
      throw new CliUsageError(`${flagName} @file requires a file path`);
    }
    const filePath = path.resolve(cwd, filename);
    sourceDescription = filePath;
    try {
      source = await readFile(filePath, "utf8");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CliUsageError(`${flagName} could not read ${filePath}: ${message}`);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const diagnosticPrefix = flagName === "--json-args" ? `${flagName}: ` : `${flagName} `;
    throw new CliUsageError(`${diagnosticPrefix}${sourceDescription} must contain valid JSON: ${message}`);
  }
  if (flagName === "--json-args") {
    assertJsonArgsDepth(parsed);
  }
  return parsed;
}

function assertJsonArgsDepth(value: unknown): void {
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current.value === null || typeof current.value !== "object") continue;
    const depth = current.depth + 1;
    if (depth > MAX_JSON_ARGS_DEPTH) {
      throw new CliUsageError(`--json-args exceeds maximum nesting depth of ${MAX_JSON_ARGS_DEPTH}`);
    }
    for (const child of Object.values(current.value)) {
      pending.push({ value: child, depth });
    }
  }
}

function parseEngineMap<T>(
  values: string[] | undefined,
  parseValue: (raw: string) => T,
  flagName: "--budget" | "--concurrency"
): Partial<Record<EngineName, T>> | undefined {
  if (values === undefined || values.length === 0) {
    return undefined;
  }

  const result: Partial<Record<EngineName, T>> = {};
  for (const entry of values) {
    const separatorIndex = entry.indexOf("=");
    if (separatorIndex <= 0 || separatorIndex === entry.length - 1) {
      throw new CliUsageError(`${flagName} expects engine=value`);
    }
    const engine = parseEngineName(entry.slice(0, separatorIndex), flagName);
    if (result[engine] !== undefined) {
      throw new CliUsageError(`${flagName} repeats ${engine}`);
    }
    result[engine] = parseValue(entry.slice(separatorIndex + 1));
  }

  return result;
}

function parseEngineName(value: string, flagName: string): EngineName {
  if (value === "codex" || value === "claude" || value === "opencode" || value === "agy" || value === "zcode") {
    return value;
  }
  if (flagName === "--engine") {
    throw new CliUsageError(`${flagName} must be codex, claude, opencode, agy, or zcode; got ${value}`);
  }
  throw new CliUsageError(`${flagName} engine must be codex, claude, opencode, agy, or zcode; got ${value}`);
}

function parseBudgetCeiling(value: string): number {
  const ceiling = Number(value);
  if (!Number.isInteger(ceiling) || ceiling < 0) {
    throw new CliUsageError(`--budget value must be a non-negative integer; got ${value}`);
  }
  return ceiling;
}

function parseConcurrencyCap(value: string): number {
  const cap = Number(value);
  if (!Number.isInteger(cap) || cap < 1) {
    throw new CliUsageError(`--concurrency value must be a positive integer; got ${value}`);
  }
  return cap;
}

function parseAgentCeiling(value: string | undefined): number | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value.trim() === "null") {
    return null;
  }
  const ceiling = Number(value);
  if (!Number.isInteger(ceiling) || ceiling < 1) {
    throw new CliUsageError(`--agent-ceiling value must be a positive integer or null; got ${value}`);
  }
  return ceiling;
}

// Both whole-run and per-agent deadlines use the platform timer bound.
function parseTimeoutMs(value: string | undefined, flag = "--timeout"): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const timeoutMs = Number(value);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new CliUsageError(`${flag} value must be a positive integer of milliseconds; got ${value}`);
  }
  // Same 32-bit timer bound the per-agent timeoutMs enforces: above it the
  // platform coerces the delay (~1ms) or throws from Node internals — a limit
  // the author set but did not get, which is the fail-loud invariant's case.
  if (timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new CliUsageError(`${flag} value must be at most ${MAX_TIMER_DELAY_MS} milliseconds; got ${value}`);
  }
  return timeoutMs;
}

function parseMaxAttempts(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const maxAttempts = Number(value);
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new CliUsageError(`--max-attempts value must be a positive integer; got ${value}`);
  }
  return maxAttempts;
}

function parseCallerIdentity(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value.trim().length === 0) {
    throw new CliUsageError("--caller-identity must be a non-empty string");
  }
  return value;
}

function resolveDispatchRemap(flag: string[] | undefined, env: NodeJS.ProcessEnv) {
  const value = flag ?? (env[DISPATCH_REMAP_ENV] ?? "").split(",").map((rule) => rule.trim()).filter(Boolean);
  if (value.length === 0) return undefined;
  const layer = flag === undefined ? "env" : "flag";
  try {
    return { ledger: new DispatchRemap(value), setting: { value, layer } as const };
  } catch (error) {
    const source = flag === undefined ? DISPATCH_REMAP_ENV : "--remap";
    throw new CliUsageError(`${source}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function remapTargetName(value: unknown): string {
  if (typeof value !== "object" || value === null || !("engine" in value)) return "?";
  const engine = String(value.engine);
  return "model" in value && typeof value.model === "string" ? `${engine}:${JSON.stringify(value.model)}` : engine;
}

function parseHoldScope(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value.trim().length === 0) {
    throw new CliUsageError("--hold-scope must be a non-empty string");
  }
  return value;
}

function resolveCallerIdentity(flag: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (flag !== undefined) {
    return flag;
  }
  const inherited = env[CALLER_IDENTITY_ENV];
  return inherited !== undefined && inherited.trim().length > 0 ? inherited : undefined;
}

/**
 * What the sentinel can say about the run manifest: its self-digest where
 * the archive sealed, and otherwise the reason there is none. The digest
 * is gated on sealing — a writer whose `finish()` never completed (or
 * threw) may hold a real mid-run digest, but the seal would rewrite the
 * manifest, so attesting it would vouch for bytes the archive no longer
 * claims are final. `manifest-unsealed` therefore means exactly that: the
 * manifest beside this sentinel, whatever its own self-digest says, is
 * not one this run sealed.
 */
function manifestAttestation(writer: RunRecordWriter | null, recordingEnabled: boolean): SentinelManifestAttestation {
  if (writer === null) {
    return { unavailable: recordingEnabled ? "recording-start-failed" : "recording-disabled" };
  }
  const digest = writer.sealedManifestDigest();
  return digest === null ? { unavailable: "manifest-unsealed" } : { sha256: digest };
}

function announceRunRecord(writer: RunRecordWriter, stderr: Writable): void {
  try {
    stderr.write(`[run-record-archive] ${JSON.stringify({ run_id: writer.manifest.run_id, archive_path: writer.archiveDir })}\n`);
  } catch {
    // The archive already exists. A broken supervision stream must not turn a
    // durable-record success into a failed run.
  }
}

/**
 * Starts removing the store's expired records beside the run. The returned
 * function ends that work: it lets the removal in hand finish, leaves the
 * rest to a later run, and says on stderr what became of the operator's
 * records.
 */
function startRunRecordExpiry(storeDir: string, retentionDays: number, runUuid: string, stderr: Writable): () => Promise<void> {
  const stop = new AbortController();
  const swept = expireRunRecords({
    storeDir,
    retentionDays,
    signal: stop.signal,
    observer: { pid: process.pid, runUuid }
  }).then(({ removed, failure }) => {
    const period = `${retentionDays} ${retentionDays === 1 ? "day" : "days"}`;
    if (removed > 0) {
      stderr.write(
        `[run-record-expiry] removed ${removed} ${removed === 1 ? "record" : "records"} of finished runs, older than ${period}, from ${storeDir}; ` +
        `set ${RUN_RECORD_RETENTION_ENV} or run_record.retention_days to keep records longer, or to off to keep them all\n`
      );
    }
    if (failure !== null) {
      stderr.write(`[run-record-expiry] could not clear ${failure.path} while removing records older than ${period}: ${describeError(failure.error).message}\n`);
    }
  }).catch(() => undefined);
  return async () => {
    stop.abort();
    await swept;
  };
}

function holdAnswerCommands(program: string, holdId: string, verdicts: string[]): string[] {
  return verdicts.map((verdict) =>
    `${program} holds answer '${holdId.replaceAll("'", "'\"'\"'")}' --verdict='${verdict.replaceAll("'", "'\"'\"'")}'`
  );
}

function holdsAnswerUsage(program: string): string {
  return (
    subcommandSynopsis(program, ["holds answer", "<hold-id>", "--verdict <verdict>", "[--note <note>]"]) +
    "Answers an open hold: writes the decision file the hold names (nonce copied\n" +
    "from the hold), then reports what the raiser did with it, as one JSON object\n" +
    "on stdout. The answerer is recorded as ENSEMBLE_CALLER_IDENTITY when set,\n" +
    "otherwise host:pid.\n" +
    "Exit codes: 0 consumed (the raiser accepted the answer); 3 bounced (rejected;\n" +
    "the hold keeps waiting and the reason is reported); 4 not yet consumed (the\n" +
    "raiser has not read it within its poll cadence; the answer file stays in\n" +
    "place); 5 no open hold with that id; 6 retired (the hold settled without\n" +
    "judging this answer; its decision file is removed); 2 usage; 1 I/O failure.\n"
  );
}

/**
 * `holds answer`: a convenience writer of the same hand-writable
 * decision file, reporting what the write produced under the protocol's
 * settled-means-removed rule. Never claims acceptance it did not observe.
 */
async function answerHoldCommand(
  args: string[],
  env: NodeJS.ProcessEnv,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
  program: string
): Promise<number> {
  const answerUsage = holdsAnswerUsage(program);
  if (args[0] === "--help" || args[0] === "-h") {
    stdout.write(answerUsage);
    return 0;
  }
  let holdId: string | undefined;
  let verdict: string | undefined;
  let note: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    const flag = /^--(verdict|note)(?:=(.*))?$/s.exec(arg);
    if (flag !== null) {
      const value = flag[2] ?? args[++index];
      if (value === undefined || (flag[1] === "verdict" && value.trim().length === 0)) {
        stderr.write(answerUsage);
        return 2;
      }
      if (flag[1] === "verdict") {
        verdict = value;
      } else {
        note = value;
      }
    } else if (holdId === undefined && !arg.startsWith("-") && arg.trim().length > 0) {
      holdId = arg;
    } else {
      stderr.write(answerUsage);
      return 2;
    }
  }
  if (holdId === undefined || verdict === undefined) {
    stderr.write(answerUsage);
    return 2;
  }
  const answeredBy = resolveCallerIdentity(undefined, env) ?? `${hostname()}:${process.pid}`;
  let result;
  try {
    result = await answerHold({
      dir: defaultHoldsDirectory(env),
      holdId,
      verdict,
      answeredBy,
      ...(note !== undefined ? { note } : {})
    });
  } catch (error) {
    stderr.write(`cannot answer hold ${holdId}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const answerCommands = result.outcome === "bounced" ? holdAnswerCommands(program, holdId, result.verdicts) : undefined;
  stdout.write(`${JSON.stringify({ ...result, answered_by: answeredBy, ...(answerCommands !== undefined ? { answer_commands: answerCommands } : {}) })}\n`);
  switch (result.outcome) {
    case "consumed":
      stderr.write(`hold ${holdId}: answer consumed — the run resumed with verdict ${JSON.stringify(verdict)}\n`);
      return 0;
    case "retired":
      stderr.write(`hold ${holdId}: hold settled without judging this answer — the stale decision file was removed\n`);
      return 6;
    case "bounced":
      stderr.write(
        `hold ${holdId}: answer bounced (${result.rejection.reason}) — allowed verdicts: ${JSON.stringify(result.verdicts)}; the hold is still waiting for a valid answer\n`
      );
      stderr.write(`[hold] ${JSON.stringify({ hold_id: holdId, verdicts: result.verdicts, answer_commands: answerCommands })}\n`);
      return 3;
    case "not-consumed":
      stderr.write(
        `hold ${holdId}: answer written to ${result.decision_path} but not yet consumed after ${result.waited_ms}ms — not accepted yet\n`
      );
      return 4;
    case "not-found":
      stderr.write(`hold ${holdId}: no open hold with that id under ${defaultHoldsDirectory(env)}\n`);
      return 5;
  }
}

/** The command word usage lines lead with when the caller names none. */
const DEFAULT_PROGRAM_NAME = "ensemble";

/**
 * The absolute invocation path, preserving a symlink's name rather than
 * resolving its target. Script files run through Node; executable shims
 * name themselves. Shell quoting keeps each path a single argument.
 */
export function programNameFor(scriptPath: string | undefined): string {
  if (scriptPath === undefined || scriptPath.length === 0) {
    return DEFAULT_PROGRAM_NAME;
  }
  const absolutePath = path.resolve(scriptPath);
  const quotedPath = /^[a-zA-Z0-9_./:@%+=,-]+$/.test(absolutePath)
    ? absolutePath
    : quoteShellArgument(absolutePath);
  return /\.(?:mjs|cjs|js)$/.test(absolutePath) ? `node ${quotedPath}` : quotedPath;
}

/** A single literal argument in a POSIX shell, including embedded apostrophes. */
function quoteShellArgument(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

/** Usage wraps at tokens; the absolute launcher path may exceed the width. */
const USAGE_WIDTH = 80;
const USAGE_LEAD = "Usage: ";

/** The tuning flags a workflow run accepts before the script path. */
const RUN_OPTION_SYNOPSES: readonly string[] = [
  "--json-args '<json>|@file'",
  "--budget engine=N",
  "--concurrency engine=N",
  "--agent-ceiling N|null",
  "--timeout ms",
  "--strip capability",
  "--caller-identity <identity>",
  "--hold-scope <scope>",
  "--remap key=engine[:model]",
  "--worker-scope worker|run",
  "--lean"
];

/** The flags `agent` accepts between the subcommand and the prompt (`--engine` and `--target` are in the synopsis). */
const AGENT_OPTION_SYNOPSES: readonly string[] = [
  "--model <model>",
  "--effort <effort>",
  "--label <label>",
  "--phase <phase>",
  "--cwd <path>",
  "--isolation worktree",
  "--identity",
  "--schema '<json>|@file'",
  "--fallback '<json>|@file'",
  "--timeout-ms ms",
  "--max-attempts N",
  "--task <identity>",
  "--strip capability",
  "--budget engine=N",
  "--agent-ceiling N|null",
  "--concurrency engine=N",
  "--timeout ms",
  "--caller-identity <identity>",
  "--hold-scope <scope>",
  "--remap key=engine[:model]",
  "--worker-scope worker|run",
  "--lean"
];

/**
 * The usage text: a synopsis of every invocation form naming the program
 * as the caller invoked it, the option groups, and the route to more help.
 * Printed on stdout as the head of the help answers and on stderr for the
 * one usage error that names no work at all. A new subcommand or flag
 * joins here in the same change that adds it.
 */
function usage(program: string): string {
  const forms: readonly (readonly string[])[] = [
    ["[run options]", "<script.js>", "[args...]"],
    ["agent", "--engine <engine>|--target <name>", "[agent options]", "[prompt]"],
    ["workflows"],
    ["holds", "[--json]", "[--scope <scope> | --all]"],
    ["holds answer", "<hold-id>", "--verdict <verdict>", "[--note <note>]"]
  ];
  const continuation = " ".repeat(Math.min(USAGE_LEAD.length + program.length + 1, 24));
  const lines: string[] = [];
  forms.forEach((tokens, index) => {
    const lead = `${index === 0 ? USAGE_LEAD : " ".repeat(USAGE_LEAD.length)}${program}`;
    lines.push(...wrapTokens(lead, tokens, continuation, " "));
  });
  lines.push(
    "",
    "Run options (before the script path):",
    ...wrapTokens("  ", RUN_OPTION_SYNOPSES, "  ", "  "),
    "Agent options (after agent, before the prompt):",
    ...wrapTokens("  ", AGENT_OPTION_SYNOPSES, "  ", "  "),
    "The prompt is the one positional argument, or stdin when omitted.",
    ...wrapTokens("Run", [`\`${program} --help\``, "for orientation;", "each subcommand answers --help."], "  ", " "),
    ""
  );
  return lines.join("\n");
}

/** The part of the help answers that says which engine supports which option, and what comes of asking for one it lacks. What only a held session can ask for is left out where there are no sessions. */
function engineSupportHelp({ sessions }: { sessions: boolean }): string {
  const engines = Object.keys(ENGINE_SUPPORT) as EngineName[];
  const line = (head: string, cells: readonly string[]): string =>
    `  ${head.padEnd(21)}${cells.map((cell) => cell.padEnd(10)).join("")}`.trimEnd();
  return [
    "",
    "What each engine supports:",
    line("", engines),
    ...engineSupportRows().filter(({ sessionOnly }) => sessions || !sessionOnly).map(({ option, supported }) => line(option, engines.map((engine) => supported[engine] ? "yes" : "no"))),
    "Asking for one an engine lacks does not stop the run: the worker runs without",
    "it, a warning goes to stderr and the run record lists it. The same goes for an",
    "effort its model does not serve. Effort variants are a model's own effort",
    "names, beside Ensemble's levels. An unknown engine, or a value that no engine",
    "takes, is refused.",
    ""
  ].join("\n");
}

/**
 * One subcommand's own synopsis, laid out like the top-level usage: the
 * program as invoked, the form's tokens, wrapped at `USAGE_WIDTH` with the
 * continuation indented by at most 24 columns. Every standalone `Usage:` line a
 * subcommand prints comes through here.
 */
function subcommandSynopsis(program: string, tokens: readonly string[]): string {
  const continuation = " ".repeat(Math.min(USAGE_LEAD.length + program.length + 1, 24));
  return `${wrapTokens(`${USAGE_LEAD}${program}`, tokens, continuation, " ").join("\n")}\n`;
}

/**
 * Greedy wrap of `tokens` after `lead`, never splitting a token: a line that
 * would pass `USAGE_WIDTH` ends before the token, which opens the next line
 * at `indent`. An overlong launcher lead stays whole on its own line.
 */
function wrapTokens(lead: string, tokens: readonly string[], indent: string, separator: string): string[] {
  const lines: string[] = [];
  let line = lead;
  tokens.forEach((token, index) => {
    const joined = index === 0 ? `${lead}${lead.endsWith(" ") ? "" : " "}${token}` : `${line}${separator}${token}`;
    if (joined.length > USAGE_WIDTH && line.trim().length > 0) {
      lines.push(line);
      line = `${indent}${token}`;
    } else {
      line = joined;
    }
  });
  lines.push(line);
  return lines;
}

/**
 * Whose work a `[worktree]` line's worktree holds, after `lead`: the attempt
 * that made it, and, where the worktree is kept, whether it holds the call's
 * answer. Empty for an event that names no maker.
 */
function worktreeAttribution(params: Record<string, unknown>, lead: string): string {
  const { madeBy, answeredBy, state } = params as Partial<WorktreeAttribution> & { state?: unknown };
  if (madeBy === undefined) return "";
  const agent = `agent ${madeBy.agentId}${madeBy.label === null ? "" : ` (${madeBy.label})`}`;
  if (madeBy.attempt === null) {
    return `${lead}made for ${agent} on ${targetName(madeBy)}, which recorded no attempt in it`;
  }
  const maker = `${lead}made by ${agent} attempt ${madeBy.attempt} on ${targetName(madeBy)}`;
  if (state === "unchanged") return maker;
  if (answeredBy == null) return `${maker}; does not hold the answer`;
  if (answeredBy.agentId === madeBy.agentId && answeredBy.attempt === madeBy.attempt) return `${maker}; holds the answer`;
  const turn = answeredBy.agentId === madeBy.agentId ? "" : `agent ${answeredBy.agentId} `;
  return `${maker}; holds the answer, from ${turn}attempt ${answeredBy.attempt} on ${targetName(answeredBy)}`;
}

function worktreeStatePhrase(state: unknown): string {
  switch (state) {
    case "unchanged": return "unchanged and removed";
    case "uncommitted": return "uncommitted";
    case "committed": return "committed";
    case "committed-and-uncommitted": return "committed with uncommitted edits";
    default: return "state unknown";
  }
}

function serialiseResult(result: unknown): string {
  // A non-JSON return value fails the run at settlement (script-runner's
  // assertJsonSerialisable), so by the time a value reaches this point it
  // serialises cleanly. The guards remain for the values the check does not
  // gate: a bare `undefined` return (no top-level return statement) prints
  // as null, and the salvage envelope is harness-built JSON.
  try {
    const json = JSON.stringify(result);
    return json === undefined ? "null" : json;
  } catch {
    return "null";
  }
}

function formatError(error: unknown): string {
  if (error instanceof CliUsageError) {
    return error.message;
  }
  // The pre-spawn author-error family — rejected options, unresolvable
  // workflow() references, nesting violations, workflow-authoring errors
  // (WorkflowScriptError is a member) — is the author's to fix: one clean
  // line, no stack. A breached deadline is not an authoring mistake but
  // gets the same operator-facing surface.
  if (error instanceof PreSpawnAuthorError || error instanceof WorkflowTimeoutError || error instanceof WorkflowUnsettledError || error instanceof HoldTimeoutError) {
    return `${error.name}: ${error.message}`;
  }
  if (isError(error)) {
    const stack: unknown = error.stack;
    return typeof stack === "string" && stack.trim().length > 0 ? stack : String(error);
  }
  return String(error);
}

function isError(error: unknown): error is Error {
  return (Error as ErrorConstructor & { isError(value: unknown): value is Error }).isError(error);
}
