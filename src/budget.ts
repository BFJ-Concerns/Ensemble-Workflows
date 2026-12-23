import { BudgetExceededError } from "./errors.js";
import { isTokenCount, TokenCountReader } from "./usage-summary.js";

import type {
  Budget,
  EngineBudgetCeilings,
  EngineName,
  JsonObject,
  TokenAccountingMode,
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
  const tokenUsage = params.tokenUsage;

  if (typeof threadId !== "string" || typeof turnId !== "string" || !isJsonObject(tokenUsage)) {
    return null;
  }

  const last = breakdownFromUnknown(tokenUsage.last);
  const total = breakdownFromUnknown(tokenUsage.total);
  if (last === null || total === null) {
    return null;
  }

  return { threadId, turnId, last, total, raw: params };
}

function breakdownFromUnknown(value: unknown): TokenUsageEvent["last"] | null {
  if (!isJsonObject(value)) {
    return null;
  }

  const counts = new TokenCountReader();
  const cachedInputTokens = numericField(value, "cachedInputTokens", counts);
  const inputTokens = numericField(value, "inputTokens", counts);
  const outputTokens = numericField(value, "outputTokens", counts);
  const reasoningOutputTokens = value.reasoningOutputTokens === undefined
    ? undefined : numericField(value, "reasoningOutputTokens", counts);
  const totalTokens = numericField(value, "totalTokens", counts);

  if (
    cachedInputTokens === null ||
    inputTokens === null ||
    outputTokens === null ||
    reasoningOutputTokens === null ||
    totalTokens === null
  ) {
    return null;
  }

  return {
    cachedInputTokens,
    inputTokens,
    outputTokens,
    ...(reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens }),
    // A total that is no count leaves the classes, which here hold their cached and reasoning shares.
    totalTokens: isTokenCount(value.totalTokens) ? totalTokens : inputTokens + outputTokens,
    ...counts.mark
  };
}

/** A field that must be a number: null where it is not, and 0 where the number is no count of tokens. */
function numericField(source: JsonObject, key: string, counts: TokenCountReader): number | null {
  const value = source[key];
  return typeof value === "number" && Number.isFinite(value) ? counts.read(value) ?? 0 : null;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
