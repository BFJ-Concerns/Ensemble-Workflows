/**
 * How one engine arranges a lean start — a worker that begins without the
 * operator's interactive context: the user-level rules and instructions,
 * the skill listing, and the MCP tool set an interactive session of that
 * engine would load. Reach and the engine's built-in tool surface are not
 * changed by a lean request: the worker keeps both.
 *
 * - `config` — the engine withholds that context mechanically through its
 *   own launch surface; `detail` names the route.
 * - `unsupported` — the harness knows no route. The worker starts with that
 *   context, and the runtime warns and records the lean start as unhonoured.
 */
export type LeanStartSupport = { route: "config"; detail: string } | { route: "unsupported"; detail: string };

/** The effective lean request for one call: the run-wide flag or the call's own. Opt-in only — a call cannot lift a run-wide lean. */
export function effectiveLean(runWide: boolean | undefined, perCall: boolean | undefined): boolean {
  return runWide === true || perCall === true;
}

/** The engine's declaration, or `unsupported` for an engine that declares nothing. */
export function resolveLeanStart(support: LeanStartSupport | undefined): LeanStartSupport {
  return support ?? { route: "unsupported", detail: "the engine declares no lean-start route" };
}
