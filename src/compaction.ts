import type { EngineAttemptResult } from "./engines.js";
import type { EngineName } from "./types.js";

/**
 * Compaction, as a script asks for it on a held session. An engine compacts
 * a conversation by replacing it with a summary, so that the turns after it
 * no longer pay to read the whole of what came before.
 */

/** A session's `compaction` option: how its engine's own automatic compaction runs. */
export interface CompactionSettings {
  /** Compact once the session's context holds this many tokens. */
  atTokens?: number;
  /** The instructions the engine's summary is written to, in place of the engine's own. */
  prompt?: string;
}

/**
 * What a script can ask of compaction: the two settings, one compaction made
 * now (`request`), and what that one summary should keep (`focus`).
 */
export type CompactionControl = keyof CompactionSettings | "request" | "focus";

/** What an engine cannot do of that, each with the reason a script's operator is given. */
export type CompactionGaps = Readonly<Partial<Record<CompactionControl, string>>>;

/** A session's settings, and those of them its engine is not applying. */
export interface SessionCompaction {
  settings: CompactionSettings;
  unavailable: Partial<Record<CompactionControl, string>>;
}

/** One compaction an engine made. A size is null where the engine has not told it. */
export interface CompactionReport {
  /** The engine's own identity for the held worker, as its transcripts carry it. */
  nativeSession: string | null;
  tokensBefore: number | null;
  tokensAfter: number | null;
}

/** Why `engine` cannot do what `control` asks, or null where it can. An engine that declares nothing can do none of it. */
export function compactionGap(engine: EngineName, gaps: CompactionGaps | undefined, control: CompactionControl): string | null {
  if (gaps === undefined) return `Ensemble has no way to control compaction on ${engine}`;
  return gaps[control] ?? null;
}

/** A compaction that ended with nothing to show it was made, or could not be asked for. */
export function compactionNotMade(message: string): EngineAttemptResult {
  return {
    text: "", deltaText: "", durationMs: null, firstDeltaMs: null, items: {}, tokenUsageEvents: [],
    attemptFailure: { kind: "compaction-not-made", message }
  };
}
