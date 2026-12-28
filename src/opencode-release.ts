import {
  arrangeOpenCode1Compaction, arrangeOpenCode2Compaction, openCode1ModelLimits, openCode2ModelLimits, splitRoute,
  type ArrangedCompaction, type OpenCodeAsk, type OpenCodeCompaction, type OpenCodeModelLimits
} from "./opencode-compaction.js";
import { prepareOpenCode2Launch, readInjectedConfig } from "./opencode-2-launch-config.js";
import { parseObject } from "./opencode-json.js";
import {
  prepareOpenCode1Launch, type OpenCodeAnswer, type OpenCodeLaunchConfig, type OpenCodeLaunchRequest
} from "./opencode-launch-config.js";
import { readPassedOver, type PassedOverReading } from "./opencode-passed-over-configuration.js";
import { openCode1SubagentSessions, openCode2SubagentSessions, type SubagentSessions } from "./opencode-subagent-sessions.js";

/** What one `opencode run` is asked for on its command line. */
export interface OpenCodeRunSelection {
  /** The `provider/model` route. */
  providerModel: string;
  variant?: string | undefined;
  cwd: string;
  /** The session to continue. Absent, the run opens one of its own. */
  sessionId?: string | undefined;
}

/**
 * The session a run works in. opencode 2 opens a session under an id it does
 * not find, so what continues one has to know that it is there.
 */
function sessionArguments(sessionId: string | undefined): string[] {
  return sessionId === undefined ? ["--title", "ensemble-worker"] : ["--session", sessionId];
}

/**
 * How a stopped worker's turn is kept from running on. opencode's background
 * service, when it starts, resumes every session whose turn neither finished
 * nor was cancelled: it tells the model to continue and runs what it asks for.
 */
export interface OpenTurnHandling {
  /** How long `opencode run`, told to end, has to cancel its turn on the server it started. */
  readonly cancelMs: number;
  /** The exit code of an `opencode run` that was told to end and has cancelled its turn. */
  readonly cancelledExitCode: number;
  /** The command that deletes a session, and with it a turn that could not be cancelled. */
  deleteArguments(sessionId: string): string[];
}

/** How a release is asked about the environment one launch gives it. */
export interface OpenCodeInquiry {
  providerModel: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Runs one opencode command there. */
  run: (args: string[]) => Promise<OpenCodeAnswer>;
  /** What `converse` learns from a private opencode server started there, or null where none answered. */
  converse: <T>(converse: (ask: OpenCodeAsk) => Promise<T>) => Promise<T | null>;
}

/** How one major release of the opencode CLI is driven. */
export interface OpenCodeRelease {
  /**
   * A short command to finish before any other starts, for a release whose
   * commands fail when two of them create or update its data store together.
   */
  readonly openingArguments?: readonly string[];
  /** The worker's command. Its prompt goes on stdin, and it is started in `cwd`. */
  runArguments(selection: OpenCodeRunSelection): string[];
  /** The command that prints a finished session as JSON. */
  exportArguments(sessionId: string): string[];
  /** The command that answers one GET request of opencode's API. Absent, a server has to be started to ask. */
  apiArguments?(request: string): string[];
  /** Asks which configuration files the release carried on without. Absent, it stops at such a file. */
  readPassedOver?(cwd: string, run: (args: string[]) => Promise<OpenCodeAnswer>): Promise<PassedOverReading>;
  /** Reads the sessions of a worker's subagents, which neither its stream nor its export covers. */
  subagentSessions(sessionId: string, get: (request: string) => Promise<OpenCodeAnswer>): Promise<SubagentSessions>;
  /** For a release that takes a turn left open up again; absent, a stopped turn stays stopped. */
  readonly openTurns?: OpenTurnHandling;
  /** The command that starts a private server on this machine alone. */
  readonly serveArguments: readonly string[];
  /** Reads what the model's conversations are compacted by, or null where opencode does not tell it. */
  modelLimits(inquiry: OpenCodeInquiry): Promise<OpenCodeModelLimits | null>;
  /** Lays compaction settings over the environment of a launch. */
  arrangeCompaction(
    env: NodeJS.ProcessEnv, compaction: OpenCodeCompaction, inquiry: OpenCodeInquiry, limits: () => Promise<OpenCodeModelLimits | null>
  ): Promise<ArrangedCompaction>;
  /** A failure waiting after acceptance can leave a turn for the service to resume. */
  compactSession(sessionId: string, providerModel: string, ask: OpenCodeAsk): Promise<{ prevented: string | null; turnLeftOpen?: boolean }>;
  /** Arranges the worker's stripped or lean configuration. */
  prepareLaunch(request: OpenCodeLaunchRequest): Promise<OpenCodeLaunchConfig>;
}

export const OPENCODE_1: OpenCodeRelease = {
  runArguments: ({ providerModel, variant, cwd, sessionId }) => [
    "run", "--auto", "--format", "json", "--model", providerModel, "--dir", cwd, ...sessionArguments(sessionId),
    ...(variant === undefined ? [] : ["--variant", variant])
  ],
  exportArguments: (sessionId) => ["export", sessionId],
  subagentSessions: openCode1SubagentSessions,
  serveArguments: ["serve", "--hostname", "127.0.0.1", "--port", "0", "--mdns=false"],
  modelLimits: ({ providerModel, env, run }) => openCode1ModelLimits(providerModel, env, run),
  arrangeCompaction: (env, compaction, { providerModel, run }, limits) => arrangeOpenCode1Compaction(env, providerModel, compaction, {
    limits,
    async ownPrompt() {
      const agent = await run(["debug", "agent", "compaction"]);
      const prompt = "failure" in agent ? undefined : parseObject(agent.stdout)?.prompt;
      return typeof prompt === "string" ? prompt : undefined;
    }
  }),
  async compactSession(sessionId, providerModel, ask) {
    const { provider, model } = splitRoute(providerModel);
    const answer = await ask(`/session/${sessionId}/summarize`, { body: { providerID: provider, modelID: model } });
    return { prevented: "failure" in answer ? answer.failure : null };
  },
  prepareLaunch: prepareOpenCode1Launch
};

/**
 * opencode 2 works in the directory it is started in, and takes a variant as
 * the model's suffix. `--standalone` gives a command a private server: without
 * it a command joins the background service the operator may have running,
 * whose environment is not the worker's, or leaves one running behind it.
 */
export const OPENCODE_2: OpenCodeRelease = {
  // Every command starts a server. Of two that find no data store yet, one
  // exits with "Standalone server exited before reporting readiness".
  openingArguments: ["--standalone", "session", "list"],
  runArguments: ({ providerModel, variant, sessionId }) => [
    "run", "--standalone", "--auto", "--format", "json",
    "--model", variant === undefined ? providerModel : `${providerModel}#${variant}`,
    ...(sessionId === undefined ? ["--archived"] : []), ...sessionArguments(sessionId)
  ],
  exportArguments: (sessionId) => ["--standalone", "session", "export", sessionId],
  serveArguments: ["serve", "--hostname", "127.0.0.1", "--port", "0"],
  modelLimits: ({ providerModel, cwd, converse }) => converse((ask) => openCode2ModelLimits(ask, providerModel, cwd)),
  arrangeCompaction: (env, compaction, { providerModel, cwd, run }, limits) =>
    arrangeOpenCode2Compaction(env, providerModel, compaction, { limits, injected: () => readInjectedConfig(cwd, run) }),
  async compactSession(sessionId, _providerModel, ask) {
    // The request only queues the compaction, which runs at once in a session at rest.
    const queued = await ask(`/api/session/${sessionId}/compact`, { body: {} });
    if ("failure" in queued) return { prevented: queued.failure };
    const settled = await ask(`/api/experimental/session/${sessionId}/wait`, { body: {} });
    return "failure" in settled ? { prevented: settled.failure, turnLeftOpen: true } : { prevented: null };
  },
  apiArguments: (request) => ["--standalone", "api", "get", request],
  readPassedOver,
  subagentSessions: openCode2SubagentSessions,
  openTurns: {
    // Told to end, opencode 2.6.7 exits in under a second, a running shell
    // command that ignores SIGTERM included. Its server must outlive the
    // cancellation: one ended first leaves the turn open.
    cancelMs: 5_000,
    cancelledExitCode: 143,
    // A command without --standalone would start the service that resumes the turn.
    deleteArguments: (sessionId) => ["--standalone", "session", "delete", sessionId]
  },
  prepareLaunch: prepareOpenCode2Launch
};

/**
 * The release behind an `opencode --version` line: `1.19.6`, or
 * `opencode v2.6.7`. A build whose line names no number is driven as the
 * current release.
 */
export function openCodeReleaseOf(versionOutput: string): OpenCodeRelease {
  const major = /(?:^|[\sv])(\d+)\.\d+/.exec(versionOutput)?.[1];
  return major === "1" ? OPENCODE_1 : OPENCODE_2;
}
