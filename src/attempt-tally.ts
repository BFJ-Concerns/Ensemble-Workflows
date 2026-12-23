import { isTimeoutFailureKind, isWorkerLossFailureKind } from "./cost-rollup.js";

import type { RuntimeAgentAttemptRecord } from "./run-record.js";

/** How many of a call's attempts ended one way, in words that follow the number. */
export interface AttemptTallyEntry {
  ending: AttemptTallyWord;
  attempts: number;
}

/**
 * How an attempt ended, for a person reading the call's failure:
 *
 * - `answered`: a model gave an answer, which the call could not use;
 * - `ended with no answer`: the turn ended, or was stopped, with nothing in it
 *   that could be read as an answer;
 * - `lost`: the worker, or the engine process it ran on, was gone before it answered;
 * - `refused`: the engine or its provider would not run the worker;
 * - `timed out`: a deadline ended it;
 * - `failed`: any other failure, which its own account explains.
 */
export type AttemptTallyWord = "answered" | "ended with no answer" | "lost" | "refused" | "timed out" | "failed";

/** The failures that come after a model's answer was read, and are about that answer. */
const UNUSABLE_ANSWER_KINDS: ReadonlySet<string> = new Set(["invalid-json", "schema-validation"]);

/** Workers gone before they answered, under names that do not say so (`isWorkerLossFailureKind` knows the rest). */
const LOST_BEFORE_ANSWERING_KINDS: ReadonlySet<string> = new Set([
  "AppServerExitedError", "claude-registration-timeout", "claude-first-life-timeout"
]);

/** A call's attempts counted by how each ended, in the order the endings first came. */
export function tallyAttempts(attempts: readonly RuntimeAgentAttemptRecord[]): AttemptTallyEntry[] {
  const counts = new Map<AttemptTallyWord, number>();
  for (const attempt of attempts) {
    const word = attemptTallyWord(attempt);
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts].map(([ending, count]) => ({ ending, attempts: count }));
}

function attemptTallyWord({ status, failure, classification }: RuntimeAgentAttemptRecord): AttemptTallyWord {
  const kind = failure?.kind ?? "";
  if (status === "complete" || UNUSABLE_ANSWER_KINDS.has(kind)) return "answered";
  if (isTimeoutFailureKind(kind)) return "timed out";
  if (isWorkerLossFailureKind(kind) || LOST_BEFORE_ANSWERING_KINDS.has(kind)) return "lost";
  if (classification?.class === "output") return "ended with no answer";
  return classification?.class === "availability" ? "refused" : "failed";
}
