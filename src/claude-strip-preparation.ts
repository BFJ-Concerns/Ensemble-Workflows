import { confirmClaudeStrip, deriveClaudeStrip, unrelatedToolsLost, CLAUDE_TOOL_CLASSIFICATION } from "./claude-tool-surface.js";
import { CapabilityStripUnsupportedError, ClaudeDispatchError, ClaudePromptEditorError, ClaudeRegistrationTimeoutError, EngineShutdownError, SubstrateRefusedError } from "./errors.js";

import type { StrippableCapability } from "./capability-stripping.js";
import type { ClaudeToolSurfaceProbe } from "./claude-control-plane.js";
import type { ClaudeToolClassification, ClaudeToolSurface, DerivedClaudeStrip, PreparedClaudeStrip } from "./claude-tool-surface.js";

/** What one stripped Claude dispatch needs prepared: the inputs that can change the tool surface its worker sees. */
export interface ClaudeStripRequest {
  strip: readonly StrippableCapability[];
  /** The worker's resolved placement. Project settings and MCP configuration there shape the surface. */
  cwd: string;
  /** The worker's model pin, which the probes also carry. */
  model?: string;
  /** The inventory and confirming probe use the worker's context mode. */
  lean?: boolean;
}

export interface ClaudeStripPreparerOptions {
  /** The control plane's probe; omitted, no strip can be prepared, as no surface can be read. */
  probe: ClaudeToolSurfaceProbe | undefined;
  /** Bound on one whole preparation, every probe included. */
  timeoutMs?: number;
  /** Injectable so a witness can stand a known tool in for one nobody has classified. */
  classification?: ClaudeToolClassification;
}

/**
 * Decided: 90 seconds for all of a preparation's probes. Each probe is one
 * session launch, a few seconds normally, and the dispatch's own
 * registration window is 30 seconds.
 */
const DEFAULT_TIMEOUT_MS = 90_000;

interface Entry {
  promise: Promise<PreparedClaudeStrip>;
  /** Set once the preparation settles successfully. */
  cliVersion: string | null;
}

/**
 * The one route from Claude's live tool surface to both the deny rules a
 * stripped worker is dispatched under and its record's enforcement
 * detail. The Claude adapter owns one for the run.
 *
 * - Timing: only a stripped dispatch prepares, after admission and once
 *   its placement is open, so an unstripped worker never pays for a probe.
 *   Retries reuse their call's preparation. A held session prepares at its
 *   creating turn. A chain step onto Claude prepares for its own target.
 * - Sharing: one preparation for each working directory, model, context
 *   mode and strip set, memoised as a promise, so concurrent dispatches share one in
 *   flight. No shared table is mutated.
 * - Failure: no probe, an unreadable capture or a failed confirmation
 *   reports the strip as not holding (`CapabilityStripUnsupportedError`).
 *   A substrate refusal or an expired preparation deadline is availability
 *   failure (`SubstrateRefusedError`), eligible for the call's fallback
 *   chain. Failed preparations are forgotten so later calls probe again.
 * - Version: a prepared entry holds for the run while the served version
 *   stays the same. When a worker reports serving another version (its
 *   transcript's `version`), `retainVersion` drops every entry prepared
 *   for a different one, so later dispatches prepare against the version
 *   that is serving.
 * - Cancellation: `close()` aborts probes in flight, and their
 *   preparations reject as the engine's shutdown.
 */
export class ClaudeStripPreparer {
  #probe: ClaudeToolSurfaceProbe | undefined;
  #timeoutMs: number;
  #classification: ClaudeToolClassification;
  #entries = new Map<string, Entry>();
  #abort = new AbortController();

  constructor(options: ClaudeStripPreparerOptions) {
    this.#probe = options.probe;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#classification = options.classification ?? CLAUDE_TOOL_CLASSIFICATION;
  }

  prepare(request: ClaudeStripRequest): Promise<PreparedClaudeStrip> {
    if (this.#abort.signal.aborted) {
      return Promise.reject(new EngineShutdownError("claude"));
    }
    const strip = [...new Set(request.strip)].sort();
    const key = JSON.stringify([request.cwd, request.model ?? null, request.lean === true, strip]);
    const existing = this.#entries.get(key);
    if (existing !== undefined) return existing.promise;
    const entry: Entry = { promise: this.#prepare({ ...request, strip }), cliVersion: null };
    this.#entries.set(key, entry);
    entry.promise.then(
      (prepared) => { entry.cliVersion = prepared.cliVersion; },
      () => { if (this.#entries.get(key) === entry) this.#entries.delete(key); }
    );
    return entry.promise;
  }

  /** Forget every settled preparation made for a served version other than `cliVersion`. */
  retainVersion(cliVersion: string): void {
    for (const [key, entry] of this.#entries) {
      if (entry.cliVersion !== null && entry.cliVersion !== cliVersion) this.#entries.delete(key);
    }
  }

  close(): void {
    this.#abort.abort();
    this.#entries.clear();
  }

  async #prepare(request: ClaudeStripRequest): Promise<PreparedClaudeStrip> {
    const probe = this.#probe;
    if (probe === undefined) {
      throw new CapabilityStripUnsupportedError("claude", request.strip, "this Claude control plane cannot probe the live tool surface");
    }
    // The timer and the run's shutdown abort the same probe, so a probe
    // still in flight is torn down whichever ends first.
    const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(this.#timeoutMs)]);
    const base = { cwd: request.cwd, ...(request.lean === true ? { lean: true } : {}), ...(request.model !== undefined ? { model: request.model } : {}), signal };
    try {
      const inventory = await probe({ ...base, permissionDenyRules: [], settingsEnv: {} });
      const tryStrip = async (strip: readonly StrippableCapability[]) => {
        const derived = deriveClaudeStrip(inventory, strip, this.#classification);
        const confirmation = await probe({ ...base, permissionDenyRules: derived.permissionDenyRules, settingsEnv: derived.settingsEnv });
        return { derived, confirmation };
      };
      const { derived, confirmation } = await tryStrip(request.strip);
      try {
        return confirmClaudeStrip(derived, confirmation);
      } catch (error) {
        if (!(error instanceof CapabilityStripUnsupportedError) || error.capabilities.length < 2) throw error;
        if (unrelatedToolsLost(derived, confirmation).length === 0) throw error;
        // Which capability's rules took an unrelated tool away shows only
        // when each is tried alone, so that the other can still be kept.
        const alone = await Promise.all(error.capabilities.map(async (capability) => {
          const tried = await tryStrip([capability]);
          return holds(tried.derived, tried.confirmation) ? [] : [capability];
        }));
        const atFault = alone.flat();
        throw atFault.length === 0 ? error : new CapabilityStripUnsupportedError("claude", atFault, error.detail);
      }
    } catch (error) {
      if (this.#abort.signal.aborted) throw new EngineShutdownError("claude");
      if (error instanceof CapabilityStripUnsupportedError || error instanceof SubstrateRefusedError) throw error;
      if (error instanceof ClaudeRegistrationTimeoutError || error instanceof ClaudePromptEditorError) {
        throw new ClaudeDispatchError(`Claude tool-surface probe failed to register or submit: ${error.message}`, { cause: error });
      }
      if (signal.aborted) {
        throw new SubstrateRefusedError(`Claude tool-surface probe did not answer within ${this.#timeoutMs}ms`, { cause: error });
      }
      throw new CapabilityStripUnsupportedError("claude", request.strip,
        `the live tool surface could not be established: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function holds(derived: DerivedClaudeStrip, confirmation: ClaudeToolSurface): boolean {
  try {
    confirmClaudeStrip(derived, confirmation);
    return true;
  } catch (error) {
    if (error instanceof CapabilityStripUnsupportedError) return false;
    throw error;
  }
}
