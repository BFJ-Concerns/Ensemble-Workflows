import { InvalidAgentOptionValueError } from "./errors.js";

import type { EngineName } from "./types.js";

/**
 * The named tool-surface capabilities a caller may strip from a dispatched
 * worker. The vocabulary is deliberately closed: stripping is enforced
 * through each engine's own configuration surface, so a capability only
 * joins this list together with an enforcement judgement on every shipped
 * engine — an open string would reintroduce the silent no-op the options
 * invariant forbids.
 */
export type StrippableCapability = "skills" | "agents";
export const STRIPPABLE_CAPABILITIES: readonly StrippableCapability[] = ["skills", "agents"];

/**
 * How one engine discharges a strip request for one capability.
 *
 * - `config` — the engine strips it mechanically through its own
 *   configuration surface; `detail` names the route.
 * - `absent` — the capability does not exist on the engine's tool surface,
 *   so the request is satisfied by construction; `detail` states why. This
 *   is a stated judgement, never a silent skip: it is recorded on the
 *   agent's durable record like any other route.
 * - `unsupported` — the engine has (or may have) the capability but the
 *   harness cannot strip it. The worker runs with the capability, and the
 *   runtime warns and records the strip as unhonoured, so a restriction
 *   asked for and not delivered is never silent.
 */
export type CapabilityEnforcement =
  | { route: "config"; detail: string }
  | { route: "absent"; detail: string }
  | { route: "unsupported"; detail: string };

export type EngineCapabilityTable = Record<StrippableCapability, CapabilityEnforcement>;

const CAPABILITY_SET = new Set<string>(STRIPPABLE_CAPABILITIES);

/**
 * Validate a `strip` option value: an array of known capability names.
 * Duplicates are tolerated (stripping is idempotent); unknown names fail
 * before anything is paid for.
 */
export function assertValidStripOption(value: unknown): asserts value is StrippableCapability[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !CAPABILITY_SET.has(entry))) {
    throw new InvalidAgentOptionValueError(
      "strip",
      value,
      `an array of capability names from: ${STRIPPABLE_CAPABILITIES.join(", ")}`
    );
  }
}

/**
 * The effective strip set for one call: the run-wide list united with the
 * per-call list. Union only — a call can add strips but never lift a
 * run-wide one, so no worker regains a capability someone asked stripped.
 */
export function effectiveStrip(
  runWide: readonly StrippableCapability[] | undefined,
  perCall: readonly StrippableCapability[] | undefined
): StrippableCapability[] {
  return [...new Set([...(runWide ?? []), ...(perCall ?? [])])];
}

/** An enforcement route that lets a worker dispatch, with its provenance. */
export type DischargedEnforcement = { route: "config" | "absent"; detail: string };

/**
 * One dispatch's strip, settled by an engine that judges enforcement
 * against what is live rather than against its declared table alone
 * (`EngineAdapter.prepareStrip`). The runtime records `enforcement` as the
 * agent record's strip entry and hands the whole object back unchanged in
 * `EngineTurnOptions.preparedStrip`, so the record states the enforcement
 * that was actually dispatched. `engine` keeps one engine's preparation
 * from reaching another's dispatch: a chain step onto another engine
 * prepares afresh. Each engine extends this with the native settings its
 * dispatch applies.
 */
export interface PreparedStrip {
  readonly engine: EngineName;
  readonly requested: readonly StrippableCapability[];
  readonly enforcement: Readonly<Partial<Record<StrippableCapability, DischargedEnforcement>>>;
}

/** A requested strip judged against one engine's declared table. */
export interface JudgedStrip {
  /** The route and its detail for each capability the engine strips, for the durable record. */
  enforcement: Partial<Record<StrippableCapability, DischargedEnforcement>>;
  /** The capabilities it does not, with why. */
  unsupported: { capability: StrippableCapability; detail: string }[];
}

/**
 * Judges a strip against an engine's declared table. An engine with no
 * table supports nothing, as with an `unsupported` entry: an adapter that
 * never considered stripping must not read as having stripped.
 */
export function judgeStrip(table: EngineCapabilityTable | undefined, strip: readonly StrippableCapability[]): JudgedStrip {
  const judged: JudgedStrip = { enforcement: {}, unsupported: [] };
  for (const capability of strip) {
    const declared = table?.[capability];
    if (declared === undefined || declared.route === "unsupported") {
      judged.unsupported.push({ capability, detail: declared?.detail ?? "the engine declares no capability-stripping surface" });
    } else {
      judged.enforcement[capability] = { route: declared.route, detail: declared.detail };
    }
  }
  return judged;
}
