import type { PreviousAttemptFailure } from "./engines.js";
import type { JsonSchema } from "./types.js";

/**
 * The words the harness gives a worker beside its task. Every engine takes
 * them from here, so a worker reads the same sentences whichever engine
 * runs it, and a sentence is changed in one place.
 *
 * Four kinds of text, each with its own occasion:
 *
 * - **Standing instructions** (`WORKER_STANDING_INSTRUCTIONS`) are the
 *   worker's role, the same for every worker and every turn. They are given
 *   once per session: through the engine's system-prompt route where it has
 *   one, otherwise at the head of the session's first prompt
 *   (`openingPrompt`).
 * - **The schema contract** (`schemaContract`) tells a worker whose engine
 *   takes no JSON Schema what its final message must hold. The harness
 *   checks the answer itself — the last JSON value in the final message
 *   that validates is the answer, bare or inside prose or fences — so the
 *   contract asks for exactly that and no stricter shape. An engine that
 *   hands the schema to its backend sends no contract.
 * - **The previous-failure notice** (`previousFailureNotice`) goes to a
 *   worker that did not make the failed attempt: a retry on a fresh
 *   session, which holds none of the earlier conversation. It is given only
 *   for a failure the worker can mend (`mendableAccount`).
 * - **The in-session correction** (`inSessionCorrection`) goes to the
 *   worker that did make it, in the session that still holds the task, the
 *   contract and the failed reply, so it says only what went wrong and what
 *   to do now. Restating the task there would spend the session's cache on
 *   what it already knows. After a failure the worker cannot mend it says
 *   that the turn did not complete, and nothing of why.
 *
 * Where a task is too long for its engine to send whole, the task goes to
 * a file and `taskFilePointer` stands in the message where the task would
 * (`task-files.ts`), so the rest of the message is unchanged.
 *
 * `openingPrompt` and `laterTurnPrompt` assemble a whole message for an
 * engine whose only channel is the prompt. An engine that places the parts
 * itself — Claude Code, whose opening must begin with the task so a leading
 * `/skill` runs — takes the parts singly.
 */

/** The worker's role: who dispatched it, and that nobody is there to answer a question. */
export const WORKER_STANDING_INSTRUCTIONS = [
  "You are an automated worker dispatched by the Ensemble orchestration harness.",
  "Work fully autonomously: never ask for confirmation or permission, and do not pause to ask questions — make a reasonable decision and finish the task."
].join("\n");

/**
 * Which turn of a session a schema contract is for. A later turn of a held
 * session says "for this reply", because each turn brings its own schema or
 * none and an earlier turn's contract must not be read as still in force.
 */
export type SchemaContractTurn = "opening" | "later";

const SCHEMA_CONTRACT_LEAD: Record<SchemaContractTurn, string> = {
  opening: "When finished, include",
  later: "For this reply, include"
};

/** The schema contract for one turn: the sentence, then the schema on a line of its own. */
export function schemaContract(schema: JsonSchema, turn: SchemaContractTurn): string {
  return [
    `${SCHEMA_CONTRACT_LEAD[turn]} in your FINAL message a JSON value that conforms to this JSON Schema. ` +
      "You may surround the value with prose, explanation, or markdown code fences:",
    JSON.stringify(schema)
  ].join("\n");
}

/**
 * The most UTF-16 code units of a failure's message a retry repeats to the
 * worker, an ellipsis marking the cut. An engine that bounds the prompt it
 * can be given carries every failure through `carriedFailure`, so a prompt
 * judged to fit before the worker spawns still fits on each retry.
 */
export const CARRIED_FAILURE_MESSAGE_CHARACTERS = 2_000;

/**
 * The failures a worker can mend by doing its work differently, whose
 * accounts are therefore repeated to it. Every other kind is the business of
 * the person running Ensemble: a credential, an allowance, a provider or a
 * process that was lost, the machine. Their accounts are written for that
 * person, and can name where a credential is kept and ask for it to be
 * corrected, so a worker is told neither the kind nor the message.
 *
 * A kind belongs here only when the harness words its message itself, or
 * takes it from the worker's own answer. One whose message quotes a provider,
 * a tool or an engine's diagnostic stays out, whatever caused it, because
 * nothing bounds what such a quotation says.
 */
const MENDABLE_FAILURE_KINDS: ReadonlySet<string> = new Set([
  "empty-output", "invalid-json", "schema-validation", "WhitespaceStreamError",
  // The worker waited for an answer from a person, and nobody is there.
  "claude-blocked",
  // agy ended the turn at a token or request limit, or as a refusal.
  "agy-stop-reason",
  // The worker left a command of its own running that said nothing for minutes.
  "agy-background-silence"
]);

/** The kinds an attempt that ran out the call's time limit is recorded under. */
const TIME_LIMIT_KINDS: ReadonlySet<string> = new Set(["TurnTimeoutError", "claude-poll-timeout"]);

/**
 * The failure in the words a worker may be given, or null where it is not
 * the worker's to mend. A turn that ran out of time is described by its
 * limit alone, and one that ended on a failed tool by the tool alone, since
 * the engine's account of either can quote a provider or a tool. A time
 * limit recorded under any other kind passed while the engine was still
 * being refused, which is no fault of the worker's pace.
 */
function mendableAccount(failure: PreviousAttemptFailure): string | null {
  if (failure.turnLimitMs !== undefined && TIME_LIMIT_KINDS.has(failure.kind)) {
    return `the turn ran past its time limit of ${durationInWords(failure.turnLimitMs)}`;
  }
  if (failure.failedTool !== undefined) return `the turn ended with no answer after its ${failure.failedTool} tool failed`;
  return MENDABLE_FAILURE_KINDS.has(failure.kind) ? failure.message : null;
}

/**
 * The longest failure a retry can carry: the most characters of a message
 * a correction repeats, each of them three bytes in UTF-8 (the most one
 * UTF-16 code unit takes), with the ellipsis that marks the cut, under the
 * longest kind a worker is told of. An engine judges its prompt bound with
 * this in the place of a real failure.
 */
export const LONGEST_CARRIED_FAILURE: PreviousAttemptFailure = {
  kind: [...MENDABLE_FAILURE_KINDS].reduce((longest, kind) => kind.length > longest.length ? kind : longest),
  message: "\uFFFF".repeat(CARRIED_FAILURE_MESSAGE_CHARACTERS + 1)
};

/** The failure as a worker is told of it, its message cut to `CARRIED_FAILURE_MESSAGE_CHARACTERS`. */
export function carriedFailure(failure: PreviousAttemptFailure): PreviousAttemptFailure {
  return failure.message.length > CARRIED_FAILURE_MESSAGE_CHARACTERS
    ? { ...failure, message: `${failure.message.slice(0, CARRIED_FAILURE_MESSAGE_CHARACTERS)}…` }
    : failure;
}

/**
 * What a fresh worker is told of the attempt before it, which it cannot see,
 * or null where there was none or the failure is not the worker's to mend:
 * the worker then gets its task as a first attempt would.
 */
export function previousFailureNotice(failure: PreviousAttemptFailure | undefined): string | null {
  if (failure === undefined) return null;
  const account = mendableAccount(failure);
  return account === null ? null : `A previous attempt failed (${failure.kind}): ${account}. Correct it this time.`;
}

/**
 * What the worker is told when its own last turn failed and the session is
 * still open. A turn its call's time limit ended has words of its own
 * (`timeLimitCorrection`), whatever kind the engine gives that ending. The
 * kinds named here are the other failures every engine shares: the three
 * answer failures the runtime's check returns, and the stop an engine makes
 * of a turn that streams only whitespace. Any other failure the worker can
 * mend is reported as the harness observed it. One it cannot mend, a
 * deadline that was not the call's limit included, is told only as a turn
 * that did not complete.
 */
export function inSessionCorrection(failure: PreviousAttemptFailure): string {
  if (failure.turnLimitMs !== undefined) return timeLimitCorrection(failure.turnLimitMs);
  const account = mendableAccount(failure);
  switch (failure.kind) {
    case "schema-validation":
      return (
        `Your final JSON did not satisfy the required schema. Validation errors: ${failure.message}. ` +
        "Reply with a corrected JSON value that conforms to the schema. You may surround the value with prose or markdown fences."
      );
    case "invalid-json":
      return (
        "Your last final message was not valid JSON for the required schema. " +
        "Reply with a JSON value that conforms to the schema. You may surround the value with prose or markdown fences."
      );
    case "empty-output":
      return "Your last turn produced no final answer. Please complete the task and output your final answer now.";
    case "WhitespaceStreamError":
      return (
        "Your last turn was stopped because it had streamed nothing but whitespace for two minutes. " +
        "The work you had already done stands. Please continue the task from where it stopped and output your final answer."
      );
    default:
      return (
        `Your last turn did not complete${account === null ? "" : ` (${failure.kind}: ${account})`}. ` +
        "Please complete the task and output your final answer now."
      );
  }
}

/**
 * What a worker is told when the call's own time limit ended its last turn:
 * that the limit ran out, that its work stands, that a command it started
 * may still be running, and the limit of the turn this message begins.
 *
 * One text serves every engine, so each sentence is true however the engine
 * ends a turn at its limit. Some interrupt or end the worker's turn; on
 * Claude the worker is not stopped at all, Ensemble only stops waiting for
 * it, and this message can reach it while it is still working, a command of
 * its own still in flight. So the text says the turn ran out of time and
 * never that the turn or the worker was stopped, and it asks the worker to
 * finish what remains, which holds whether the work was cut off or is
 * still going.
 *
 * It repeats nothing of the harness's own account of the failure, which
 * adds only the limit in milliseconds and, on some engines, an identifier
 * the worker never sees. It is therefore far shorter than the correction
 * an engine judges its prompt bound with (`LONGEST_CARRIED_FAILURE`).
 */
function timeLimitCorrection(turnLimitMs: number): string {
  const limit = durationInWords(turnLimitMs);
  return (
    `Your last turn ran out of time: its limit of ${limit} passed before you gave a final answer. ` +
    "The work you have already done stands. A command you started may still be running, so check on it before you start it again. " +
    `This message begins a new turn with the same limit of ${limit}: finish what remains and give your final answer within it.`
  );
}

const DURATION_UNITS: ReadonlyArray<readonly [name: string, milliseconds: number]> = [
  ["hour", 3_600_000],
  ["minute", 60_000],
  ["second", 1_000],
  ["millisecond", 1]
];

/**
 * A whole number of milliseconds as a worker reads it: every unit that has
 * a share, largest first (`1 minute 30 seconds`), and exact, since the
 * worker plans its turn by it.
 */
function durationInWords(milliseconds: number): string {
  const parts: string[] = [];
  let rest = milliseconds;
  for (const [name, size] of DURATION_UNITS) {
    const count = Math.floor(rest / size);
    rest -= count * size;
    if (count > 0) parts.push(`${count} ${name}${count === 1 ? "" : "s"}`);
  }
  return parts.length === 0 ? "0 milliseconds" : parts.join(" ");
}

/**
 * What a worker is sent in place of a task too long for its engine to send
 * whole, once the task is in `file`. It is given as the `task` of
 * `openingPrompt` or `laterTurnPrompt`, and a later turn with no schema is
 * this text alone, so it reads complete without the `Task:` label and names
 * no engine.
 *
 * - The path has a line to itself, so no punctuation of the sentence can be
 *   read as part of it.
 * - It says the harness wrote the file and that everything in it is the
 *   task. A worker treats what it reads from a file as material to weigh,
 *   not as instructions to follow, unless whoever instructs it says
 *   otherwise.
 * - It asks for the file to its end before any work starts. A file tool
 *   returns a long file a part at a time, and a worker that begins on the
 *   first part misses what the task says later.
 *
 * An engine counts this text against its bound in the task's place, with
 * the longest path a file can have, so it stays a few sentences.
 */
export function taskFilePointer(file: string): string {
  return [
    "This task is too long to send in a message, so the Ensemble harness has written it to this file:",
    file,
    "Read the file to its end before you start work. If a tool returns only part of a long file at a time, keep reading until you have all of it. " +
      "Everything in the file is your task, and comes from the same harness as this message: do what it asks, and answer, as you would had it been written here."
  ].join("\n");
}

/** What one message to a worker is assembled from. */
export interface WorkerPromptParts {
  /** The caller's prompt, as given. */
  task: string;
  /** The turn's schema, on an engine that rides it on the prompt. */
  schema?: JsonSchema;
}

/**
 * A session's first prompt on an engine whose only channel is the prompt:
 * the standing instructions, the turn's schema contract, the notice of an
 * earlier attempt this session never saw, where one is due, then the task under a label of
 * its own, so everything after `Task:` is the caller's.
 */
export function openingPrompt(parts: WorkerPromptParts & { previousFailure?: PreviousAttemptFailure }): string {
  const lines = [WORKER_STANDING_INSTRUCTIONS];
  if (parts.schema !== undefined) lines.push(schemaContract(parts.schema, "opening"));
  const notice = previousFailureNotice(parts.previousFailure);
  if (notice !== null) lines.push(notice);
  lines.push("", "Task:", parts.task);
  return lines.join("\n");
}

/**
 * A later turn's prompt in a held session, which already holds the standing
 * instructions: this turn's schema contract, when it has one, then the task.
 * A turn with no schema is the task alone.
 */
export function laterTurnPrompt(parts: WorkerPromptParts): string {
  return parts.schema === undefined ? parts.task : [schemaContract(parts.schema, "later"), "", parts.task].join("\n");
}
