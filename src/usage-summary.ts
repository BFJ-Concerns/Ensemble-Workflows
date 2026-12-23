import type { EngineName, TokenUsageBreakdown, TokenUsageEvent } from "./types.js";

/**
 * The declared summary vocabulary: the one shape every summary usage
 * figure in the run record uses — the manifest's per-model rollup and the
 * per-agent totals alike. The classes are disjoint and sum to
 * `totalTokens` by construction, whatever the engine's native fields mean:
 *
 * - `freshInputTokens` — input actually processed uncached.
 * - `cachedInputTokens` — the combined cache figure retained for admission
 *   and total reconciliation. It is not itself a pricing class where it
 *   combines reads and writes: use `cacheReadTokens` and
 *   `cacheCreationTokens` when the engine separates them. Their absence
 *   means "not separable", never zero.
 * - `outputTokens` — generated output, excluding reasoning where the
 *   engine reports reasoning separately.
 * - `reasoningOutputTokens` — reasoning output where the engine separates
 *   it; `null` means the engine does not, and `outputTokens` carries the
 *   whole generation. `null` is never zero: a zero from a separating
 *   engine says "no reasoning spend", a `null` says "not knowable".
 *
 * - `unclassifiedTokens` — spend the engine reported in its own total that
 *   none of the declared classes covers (opencode steps carrying `total`
 *   alone are the known case). Naming it keeps the summary honest in both
 *   directions: no class absorbs tokens by lying about what they were, and
 *   no reported spend is erased into an all-zero summary.
 *
 * The engine-native usage events remain untouched beneath the summaries —
 * the vocabulary governs the summary, not the evidence.
 */
export interface UsageSummary {
  freshInputTokens: number;
  cachedInputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  outputTokens: number;
  reasoningOutputTokens: number | null;
  unclassifiedTokens: number;
  totalTokens: number;
}

/**
 * Reads the token counts of one usage account as its engine gave them: one
 * model call's, or one turn's. A figure that is no count of tokens
 * (negative, fractional or not a number) reads as undefined, since summing
 * it could lower the spend, and leaves the account unreadable.
 */
export class TokenCountReader {
  #unreadable = false;

  /** A count the engine always gives, so that one left out is spend untold. */
  required(value: unknown): number | undefined {
    if (isTokenCount(value)) return value;
    this.#unreadable = true;
    return undefined;
  }

  /** A count the engine may leave out, or give as null. */
  optional(value: unknown): number | undefined {
    return value === undefined || value === null ? undefined : this.required(value);
  }

  /** The mark a breakdown made from these counts carries. */
  get mark(): { unreadable?: number } {
    return unreadableMark(this.#unreadable ? 1 : 0);
  }
}

export function unreadableMark(accounts: number): { unreadable?: number } {
  return accounts > 0 ? { unreadable: accounts } : {};
}

/** Whether a usage event tells of spend that could not be read, and of nothing that could. */
function tellsNothing({ last }: TokenUsageEvent): boolean {
  return last.totalTokens === 0 && last.unreadable !== undefined;
}

export function isTokenCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** Whether one account of some spend tells more of it than another: more tokens, or as many with less left unread. */
export function tellsMoreUsage(account: TokenUsageBreakdown | null, than: TokenUsageBreakdown | null): boolean {
  if (account === null || than === null) return account !== null;
  return account.totalTokens > than.totalTokens ||
    (account.totalTokens === than.totalTokens && (account.unreadable ?? 0) < (than.unreadable ?? 0));
}

/** Sum two usages reported apart. A class neither reported stays absent. */
export function addUsage(total: TokenUsageBreakdown | null, last: TokenUsageBreakdown): TokenUsageBreakdown {
  if (total === null) return last;
  const optional = (key: "cacheCreationInputTokens" | "reasoningOutputTokens"): Partial<TokenUsageBreakdown> =>
    total[key] === undefined && last[key] === undefined ? {} : { [key]: (total[key] ?? 0) + (last[key] ?? 0) };
  return {
    inputTokens: total.inputTokens + last.inputTokens,
    cachedInputTokens: total.cachedInputTokens + last.cachedInputTokens,
    outputTokens: total.outputTokens + last.outputTokens,
    totalTokens: total.totalTokens + last.totalTokens,
    ...optional("cacheCreationInputTokens"),
    ...optional("reasoningOutputTokens"),
    ...unreadableMark((total.unreadable ?? 0) + (last.unreadable ?? 0))
  };
}

/**
 * Return the monotonic usage increase since the previous engine report.
 * Engines may repeat their cumulative total while a worker is live; clamping
 * each field keeps the event stream delta-shaped and never charges a reset.
 */
export function subtractUsage(total: TokenUsageBreakdown, previous: TokenUsageBreakdown | null): TokenUsageBreakdown {
  const before: TokenUsageBreakdown = previous ?? {
    cachedInputTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0
  };
  const cacheCreationInputTokens =
    total.cacheCreationInputTokens === undefined
      ? undefined
      : Math.max(0, total.cacheCreationInputTokens - (before.cacheCreationInputTokens ?? 0));
  const reasoningOutputTokens =
    total.reasoningOutputTokens === undefined
      ? undefined
      : Math.max(0, total.reasoningOutputTokens - (before.reasoningOutputTokens ?? 0));
  return {
    cachedInputTokens: Math.max(0, total.cachedInputTokens - before.cachedInputTokens),
    ...(cacheCreationInputTokens === undefined ? {} : { cacheCreationInputTokens }),
    inputTokens: Math.max(0, total.inputTokens - before.inputTokens),
    outputTokens: Math.max(0, total.outputTokens - before.outputTokens),
    ...(reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens }),
    totalTokens: Math.max(0, total.totalTokens - before.totalTokens),
    ...unreadableMark((total.unreadable ?? 0) - (before.unreadable ?? 0))
  };
}

/**
 * The one inclusion rule per engine, in one place — the shared
 * `TokenUsageBreakdown` deliberately preserves each engine's native field
 * semantics, so the summary boundary is where those semantics are mapped
 * onto the declared classes. Each row states how it is known: "measured"
 * rows are verifiable from this repository's own capture code; "judgement"
 * rows are claims about upstream payloads the repo cannot verify by
 * construction, checked by reconciling the recorded summaries against the
 * native usage events kept beside them in the run record.
 *
 * - **codex** reports `inputTokens` *including* the cached share (measured:
 *   the ~2× dashboard overcount that motivated this vocabulary), and
 *   `outputTokens`
 *   *including* the reasoning share (judgement, 2026-08-27, from OpenAI
 *   usage-field semantics) — both are subtracted out to keep the classes
 *   disjoint.
 * - **claude** reports `inputTokens` *excluding* cache,
 *   `cachedInputTokens` as reads + creation with the creation share carried
 *   separately, but no reasoning split. The transcript adapter leaves the
 *   optional native field absent, so the summary publishes reasoning as
 *   `null` and keeps the whole generation in `outputTokens`
 *   (measured: `usageSince` in `src/claude-transcript.ts` builds exactly
 *   this shape).
 * - **opencode** reports input, output, reasoning, and cache all disjointly
 *   (measured harness-side: `aggregateOpenCodeUsage` in
 *   `src/opencode-engine.ts` sums them into its total; the disjointness of
 *   the upstream fields themselves is judgement, reconciled the same
 *   way); cache
 *   creation is separable only when the stream carried a cache object.
 * - **agy** reports, on each `session/prompt` reply, `inputTokens`
 *   *excluding* the cached share and `outputTokens` *including*
 *   `thoughtTokens` (measured 2026-11-22 on agy 1.5.14, gemini-4-hydrogen
 *   at low: `totalTokens` was input plus cached reads plus output, 9380 +
 *   0 + 29 = 9409 and 2217 + 7331 + 74 = 9622, beside 24 and 59 thought
 *   tokens). Cache writes were reported as 0 in both turns, so whether
 *   they sit beside the reads is judgement.
 * - **zcode** reports `inputTokens` *including* the cached share and a
 *   total of input plus output (measured 2026-11-22 on zcode 0.17.1:
 *   32011 input with 15872 cache reads, 36 output, 32047 total), and
 *   reasoning as `reasoningTokens`, taken as part of the output by the
 *   OpenAI usage-field convention its gateway provider follows (judgement).
 */
const ENGINE_INCLUSION_RULES: Record<
  EngineName,
  { cachedWithinInput: boolean; reasoningWithinOutput: boolean }
> = {
  codex: { cachedWithinInput: true, reasoningWithinOutput: true },
  claude: { cachedWithinInput: false, reasoningWithinOutput: true },
  opencode: { cachedWithinInput: false, reasoningWithinOutput: false },
  agy: { cachedWithinInput: false, reasoningWithinOutput: true },
  zcode: { cachedWithinInput: true, reasoningWithinOutput: true }
};

/**
 * Summarise an agent's usage events into the declared vocabulary. Deltas
 * (`event.last`) are summed, matching the rollup's long-standing
 * convention. Returns `null` when no event tells of any spend — the caller
 * records *why* there is no summary rather than publishing a zero-spend
 * figure no engine reported.
 */
export function summariseUsage(engine: EngineName, events: readonly TokenUsageEvent[]): UsageSummary | null {
  if (events.every(tellsNothing)) {
    return null;
  }
  const rules = ENGINE_INCLUSION_RULES[engine];
  let fresh = 0;
  let cached = 0;
  let cacheCreation = 0;
  let cacheCreationSeparable = true;
  let output = 0;
  let reasoning = 0;
  let reasoningSeparable = true;
  let unclassified = 0;
  for (const event of events) {
    const delta = event.last;
    cached += delta.cachedInputTokens;
    if (delta.cacheCreationInputTokens === undefined) {
      cacheCreationSeparable = false;
    } else {
      cacheCreation += delta.cacheCreationInputTokens;
    }
    const deltaFresh = rules.cachedWithinInput
      ? Math.max(0, delta.inputTokens - delta.cachedInputTokens)
      : delta.inputTokens;
    const deltaReasoning = delta.reasoningOutputTokens;
    if (deltaReasoning === undefined) {
      reasoningSeparable = false;
    }
    const reportedReasoning = deltaReasoning ?? 0;
    const deltaOutput = rules.reasoningWithinOutput && deltaReasoning !== undefined
      ? Math.max(0, delta.outputTokens - reportedReasoning)
      : delta.outputTokens;
    fresh += deltaFresh;
    reasoning += reportedReasoning;
    output += deltaOutput;
    // Spend the engine's own total covers but no class does — opencode's
    // total-only steps are the known case. Counting it keeps a wholly
    // unclassifiable event from collapsing into a zero-spend summary.
    unclassified += Math.max(
      0,
      delta.totalTokens - (deltaFresh + delta.cachedInputTokens + deltaOutput + reportedReasoning)
    );
  }
  const separableReasoning = reasoningSeparable ? reasoning : null;
  return {
    freshInputTokens: fresh,
    cachedInputTokens: cached,
    ...(cacheCreationSeparable
      ? { cacheReadTokens: Math.max(0, cached - cacheCreation), cacheCreationTokens: cacheCreation }
      : {}),
    outputTokens: separableReasoning === null ? output + reasoning : output,
    reasoningOutputTokens: separableReasoning,
    unclassifiedTokens: unclassified,
    // The total is the class sum by construction, so the vocabulary's
    // disjoint-and-summing invariant cannot drift from the fields beside it.
    totalTokens: fresh + cached + output + reasoning + unclassified
  };
}

/**
 * Fold one summary into an accumulating one (rollup buckets). The cache
 * split and the reasoning class survive only while every contributor
 * carries them — a single not-separable contributor makes the merged
 * figure not separable, because a partial split presented whole would
 * claim precision the evidence never had.
 */
export function addUsageSummary(target: UsageSummary, delta: UsageSummary): UsageSummary {
  const splitSurvives =
    target.cacheReadTokens !== undefined &&
    target.cacheCreationTokens !== undefined &&
    delta.cacheReadTokens !== undefined &&
    delta.cacheCreationTokens !== undefined;
  const reasoningSurvives = target.reasoningOutputTokens !== null && delta.reasoningOutputTokens !== null;
  return {
    freshInputTokens: target.freshInputTokens + delta.freshInputTokens,
    cachedInputTokens: target.cachedInputTokens + delta.cachedInputTokens,
    ...(splitSurvives
      ? {
          cacheReadTokens: (target.cacheReadTokens ?? 0) + (delta.cacheReadTokens ?? 0),
          cacheCreationTokens: (target.cacheCreationTokens ?? 0) + (delta.cacheCreationTokens ?? 0)
        }
      : {}),
    outputTokens:
      reasoningSurvives || (target.reasoningOutputTokens === null && delta.reasoningOutputTokens === null)
        ? target.outputTokens + delta.outputTokens
        : target.outputTokens +
          (target.reasoningOutputTokens ?? 0) +
          delta.outputTokens +
          (delta.reasoningOutputTokens ?? 0),
    reasoningOutputTokens: reasoningSurvives
      ? (target.reasoningOutputTokens ?? 0) + (delta.reasoningOutputTokens ?? 0)
      : null,
    unclassifiedTokens: target.unclassifiedTokens + delta.unclassifiedTokens,
    totalTokens: target.totalTokens + delta.totalTokens
  };
}
