import { BudgetExceededError } from "./errors.js";
import { isTokenCount, TokenCountReader, unreadableMark } from "./usage-summary.js";

import type {
  Budget,
  EngineBudgetCeilings,
  EngineName,
  JsonObject,
  TokenAccountingMode,
  TokenUsageBreakdown,
  TokenUsageEvent
} from "./types.js";

export class TokenBudget implements Budget {
  readonly ceilings: Readonly<Record<EngineName, number | null>>;

  readonly accountingMode: TokenAccountingMode = "last-delta";
  readonly events: Array<{ engine: EngineName; event: TokenUsageEvent }> = [];

  #spent: Record<string, number> = {};

  constructor(ceilings: EngineBudgetCeilings = {}) {
    this.ceilings = {
      codex: ceilings.codex ?? null,
      claude: ceilings.claude ?? null,
      opencode: ceilings.opencode ?? null,
      agy: ceilings.agy ?? null,
      zcode: ceilings.zcode ?? null,
      ...ceilings
    };
  }

  spent(engine: EngineName): number {
    return this.#spent[engine] ?? 0;
  }

  remaining(engine: EngineName): number {
    const ceiling = this.ceilings[engine] ?? null;
    if (ceiling === null) {
      return Number.POSITIVE_INFINITY;
    }
    return Math.max(0, ceiling - this.spent(engine));
  }

  assertCanStart(engine: EngineName, admission = "dispatch"): void {
    const ceiling = this.ceilings[engine] ?? null;
    const spent = this.spent(engine);
    if (ceiling !== null && spent >= ceiling) {
      throw new BudgetExceededError(engine, ceiling, spent, admission);
    }
  }

  record(engine: EngineName, event: TokenUsageEvent): void {
    this.events.push({ engine, event });
    this.#spent[engine] = this.spent(engine) + event.last.totalTokens;
  }
}

export function tokenUsageEventFromParams(params: JsonObject): TokenUsageEvent | null {
  const threadId = params.threadId;
  const turnId = params.turnId;

  if (typeof threadId !== "string" || typeof turnId !== "string") {
    return null;
  }

  const tokenUsage = isJsonObject(params.tokenUsage) ? params.tokenUsage : {};
  return { threadId, turnId, last: breakdownFromUnknown(tokenUsage.last), total: breakdownFromUnknown(tokenUsage.total), raw: params };
}

/** A breakdown whose missing or unreadable counts are left at 0, and marked. */
function breakdownFromUnknown(value: unknown): TokenUsageBreakdown {
  const source = isJsonObject(value) ? value : {};
  const counts = new TokenCountReader();
  const cachedInputTokens = counts.required(source.cachedInputTokens) ?? 0;
  const inputTokens = counts.required(source.inputTokens) ?? 0;
  const outputTokens = counts.required(source.outputTokens) ?? 0;
  const reasoningOutputTokens = counts.optional(source.reasoningOutputTokens);
  // Codex's input holds its cached share, and its output its reasoning.
  const totalTokens = counts.required(source.totalTokens) ?? inputTokens + outputTokens;
  // An adapter's own event says how many of the accounts it sums could not be read.
  const unreadable = Math.max(counts.mark.unreadable ?? 0, isTokenCount(source.unreadable) ? source.unreadable : 0);
  return {
    cachedInputTokens,
    inputTokens,
    outputTokens,
    ...(reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens }),
    totalTokens,
    ...unreadableMark(unreadable)
  };
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
