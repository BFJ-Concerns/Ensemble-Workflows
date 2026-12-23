import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/**
 * agy's own record of a conversation, and the cut it shows when agy did not
 * show the worker a whole message.
 *
 * agy (1.5.29 and 1.6.1) takes the text of a `session/prompt`, every text
 * and embedded-resource block of it joined, as one user request, wraps it
 * in its own sections (`<USER_REQUEST>`, `<ADDITIONAL_METADATA>` with the
 * local time, `<USER_SETTINGS_CHANGE>` naming the model on a first turn),
 * and keeps at most `AGY_USER_REQUEST_BYTES` of the result. Past that it
 * writes `<truncated N bytes>` and a note, raises no error, and the worker
 * answers from what it was shown. The record is the one place the cut
 * shows: the `USER_INPUT` step of
 * `$HOME/.gemini/antigravity-cli/brain/<session id>/.system_generated/logs/transcript_full.jsonl`,
 * written within a fraction of a second of the prompt, while the session
 * lives. The layout is agy's own and undocumented, so a record that is
 * absent or unreadable shows nothing either way.
 */

/** The most bytes of one user request agy shows a worker, its own wrapper included. */
export const AGY_USER_REQUEST_BYTES = 192_000;

/** How much of a user request agy has kept and cut. */
export interface AgyRecordedCut {
  /** Bytes agy kept of the wrapped request. */
  keptBytes: number;
  /** Bytes agy cut from its end, as its `<truncated N bytes>` mark says. */
  cutBytes: number;
  /** The record that shows the cut. */
  record: string;
}

/** agy's own directory for an agy whose environment is `env`, started in `cwd`: a relative `HOME` names it from there. */
export function agyHome(env: NodeJS.ProcessEnv, cwd: string): string {
  const home = env.HOME !== undefined && env.HOME.length > 0 ? path.resolve(cwd, env.HOME) : homedir();
  return path.join(home, ".gemini", "antigravity-cli");
}

/** The record of the session `sessionId`, which agy keeps under its home. */
export function agyConversationRecordPath(env: NodeJS.ProcessEnv, cwd: string, sessionId: string): string {
  return path.join(agyHome(env, cwd), "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl");
}

/** agy's mark where it cut a step's content; the newline after it is left unconsumed, so a mark directly before another still matches. */
const CUT_MARK = /\n<truncated (\d+) bytes>(?=\n)/g;

/**
 * The cut in one step's content, or null where it holds none. Every section
 * agy wraps a request in closes with a tag, so a mark after the last
 * closing tag is agy's own cut; a mark the prompt itself carried has agy's
 * closing tags after it.
 */
export function cutOfUserInput(content: string): Omit<AgyRecordedCut, "record"> | null {
  const mark = [...content.matchAll(CUT_MARK)].at(-1);
  if (mark === undefined || content.lastIndexOf("</") > mark.index) return null;
  return { keptBytes: Buffer.byteLength(content.slice(0, mark.index), "utf8"), cutBytes: Number(mark[1]) };
}

/** What a read of the record found past the steps already judged. */
export interface AgyRecordReading {
  /** How many steps the record held when read: the next read judges those after them. */
  steps: number;
  /** The first cut `USER_INPUT` step among those judged, or null. */
  cut: AgyRecordedCut | null;
  /** The last message a model gave among those steps, or null. A notice of agy's own is not one. */
  modelMessage: string | null;
}

/**
 * Reads the record and judges the steps after the first `judged`. An absent
 * or unreadable record, or a line that is not a step, shows neither a cut nor
 * a model's message.
 */
export async function readAgyConversationRecord(record: string, judged: number): Promise<AgyRecordReading> {
  let text: string;
  try {
    text = await readFile(record, "utf8");
  } catch {
    return { steps: judged, cut: null, modelMessage: null };
  }
  // A line still being written is left for the next read.
  const complete = text.slice(0, text.lastIndexOf("\n") + 1);
  const lines = complete.split("\n").filter((line) => line.trim().length > 0);
  let cut: AgyRecordedCut | null = null;
  let modelMessage: string | null = null;
  for (const line of lines.slice(judged)) {
    let step: unknown;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof step !== "object" || step === null) continue;
    const { type, content } = step as { type?: unknown; content?: unknown };
    if (typeof content !== "string") continue;
    if (type === "PLANNER_RESPONSE") modelMessage = content;
    if (type !== "USER_INPUT" || cut !== null) continue;
    const found = cutOfUserInput(content);
    if (found !== null) cut = { ...found, record };
  }
  return { steps: Math.max(judged, lines.length), cut, modelMessage };
}

/** One model response in agy's record of a conversation. */
export interface AgyModelResponse {
  step: number;
  /** The step of the response or sent message before it, or -1: the call that gave this one began after that. */
  after: number;
}

/** The model calls agy's record of a conversation shows, and the agents its turns started. */
export interface AgyModelCalls {
  /** The conversation's own responses, without those it holds a copy of. */
  responses: AgyModelResponse[];
  /**
   * The step after which the call for a response still due began, or null where
   * none is due. One is due where the last response called a tool or a message
   * follows it: agy ends a turn on a response that called none.
   */
  due: number | null;
  /** The conversations of those agents. */
  started: string[];
}

/** What agy heads a tool's result with, before an `invoke_subagent` result or a `swarm` one that added a worker. */
const AGENT_STARTED = /^Created At: .*\nCompleted At: .*\n(?:Created the following subagent:\s*\{\s*"conversationId":\s*|\{"status":"added",.*?"conversation_id":\s*)"([\w-]+)"/;
/** What agy reports of a finished `run_workflow`, whose log then has a line for each agent it ran. */
const WORKFLOW_ENDED = /^(?:Workflow ".*" completed\.|Encountered error in tool execution: workflow execution failed)/m;
/** What agy tells a `swarm` worker started from another's conversation, after the copy of that conversation's steps. */
const COPY_ENDS = /\n<SYSTEM_MESSAGE>\nYou are @\S+\. Everything before this turn is @\S+'s memory, copied when you were started/;
const WORKFLOW_AGENT = /^- \[agent:.*/gm;
/** The conversation such a line names. Its label or answer can read the same, so each match may be the one; a name that is no conversation has no record. */
const WORKFLOW_CONVERSATION = /: \w+ \(([\w-]+)\)/g;

/**
 * Reads every model call a conversation's record shows, whether or not agy
 * ran a hook for it, or null where there is no record. Rejects where there
 * is one that cannot be read, since that shows nothing. agy 1.6.2
 * keeps one `PLANNER_RESPONSE` step for each response, written within a few
 * milliseconds of sending its text. Every agent a turn starts has a
 * conversation and a record of its own.
 */
export async function readAgyModelCalls(record: string): Promise<AgyModelCalls | null> {
  let text: string;
  try {
    text = await readFile(record, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const calls: AgyModelCalls = { responses: [], due: null, started: [] };
  let after = -1;
  // A line still being written is left for a later read.
  for (const line of text.slice(0, text.lastIndexOf("\n") + 1).split("\n")) {
    let step: unknown;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof step !== "object" || step === null) continue;
    const { type, content, step_index: at, tool_calls: tools } = step as { type?: unknown; content?: unknown; step_index?: unknown; tool_calls?: unknown };
    // agy counts a sent message before it asks the hook, and one of its own after: a call begun before a sent message was for an earlier one.
    if (type === "USER_INPUT" && typeof at === "number") after = at;
    if (type === "USER_INPUT" || type === "SYSTEM_MESSAGE") calls.due = after;
    if (type === "PLANNER_RESPONSE" && typeof at === "number") {
      calls.responses.push({ step: at, after });
      after = at;
      calls.due = Array.isArray(tools) && tools.length > 0 ? at : null;
    } else if ((type === "GENERIC" || type === "SYSTEM_MESSAGE") && typeof content === "string") {
      const agent = type === "GENERIC" ? AGENT_STARTED.exec(content) : null;
      if (agent !== null) calls.started.push(agent[1]!);
      if (type === "SYSTEM_MESSAGE" && COPY_ENDS.test(content)) calls.responses = [];
      if (WORKFLOW_ENDED.test(content)) {
        for (const [line] of content.matchAll(WORKFLOW_AGENT)) calls.started.push(...[...line.matchAll(WORKFLOW_CONVERSATION)].map((match) => match[1]!));
      }
    }
  }
  return calls;
}
