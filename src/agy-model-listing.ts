import { setTimeout as sleep } from "node:timers/promises";

import { AgyProviderUnreachableError, EngineShutdownError, InvalidAgentOptionValueError } from "./errors.js";

/**
 * How long to wait before each further reading of agy's model list, where a
 * session's list left out the model a call asks for. A short list on agy
 * 1.6.4 was whole again within the minute.
 */
const RELIST_PAUSES_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

/** The readings a name gets that nothing suggests agy serves: enough to outlast a passing omission, and few enough that a misspelt name is refused soon. */
const UNKNOWN_NAME_READINGS = 4;

/** How long an omission that outlasted every reading stands for the calls that meet it next, which read a list of their own first. */
const OMISSION_STANDS_MS = 60_000;

/**
 * Tells a model that agy's list leaves out for a moment from one agy does
 * not serve. agy's provider can give one session a list with models missing
 * and the next a whole one, so a name missing from one list is read for
 * again, in fresh sessions that are never prompted. A name still missing is
 * the caller's mistake only where agy's lists give no reason to doubt them:
 * agy never listed it in this run, and the last list has every model that
 * agy listed before.
 */
export class AgyModelListing {
  #readList: () => Promise<readonly string[] | null>;
  #pauses: readonly number[];
  #closing = new AbortController();
  /** Every model a session of this run has listed. */
  #known = new Set<string>();
  /** The search for each missing name, shared by the calls that wait on it. */
  #searches = new Map<string, Promise<void>>();
  /** The refusal of each name found misspelt, which stands until a session lists it. */
  #misspelt = new Map<string, InvalidAgentOptionValueError>();

  /** `readList` gives a fresh session's models, or null where agy could not fetch them. */
  constructor(readList: () => Promise<readonly string[] | null>, pauses: readonly number[] = RELIST_PAUSES_MS) {
    this.#readList = readList;
    this.#pauses = pauses;
  }

  /** Notes the models a session listed. */
  note(offered: readonly string[]): void {
    for (const model of offered) {
      this.#known.add(model);
      this.#misspelt.delete(model);
    }
  }

  /**
   * Resolves once agy lists the model that `offered` left out. Rejects with
   * `InvalidAgentOptionValueError` for a name agy does not serve, with
   * `AgyProviderUnreachableError` where agy's lists stay in doubt, and with
   * `EngineShutdownError` where the caller or the engine closes first.
   */
  async appears(model: string, offered: readonly string[], signal?: AbortSignal): Promise<void> {
    const misspelt = this.#misspelt.get(model);
    if (misspelt !== undefined) throw misspelt;
    let search = this.#searches.get(model);
    if (search === undefined) {
      search = this.#search(model, offered);
      this.#searches.set(model, search);
      const forget = (): void => { this.#searches.delete(model); };
      search.then(forget, (error: unknown) => {
        if (error instanceof InvalidAgentOptionValueError) this.#misspelt.set(model, error);
        if (error instanceof AgyProviderUnreachableError) setTimeout(forget, OMISSION_STANDS_MS).unref();
        else forget();
      });
    }
    if (signal === undefined) return search;
    const { promise: closed, reject } = Promise.withResolvers<never>();
    const abort = (): void => reject(new EngineShutdownError("agy"));
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
    try {
      await Promise.race([search, closed]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  /** The failure of a call whose model agy's list leaves out, though agy serves it or may. */
  omission(model: string, offered: readonly string[] | null): AgyProviderUnreachableError {
    const dropped = offered === null ? [] : this.#droppedFrom(offered);
    const why = this.#known.has(model) ? "which it listed earlier in this run"
      : dropped.length > 0 ? `and is short of models it listed earlier in this run (${dropped.join(" | ")})`
        : "and could not be read again to tell whether agy serves it";
    return new AgyProviderUnreachableError(`agy's model list leaves out ${JSON.stringify(model)}, ${why}; ` +
      `it now offers ${offered === null ? "no models" : offered.join(" | ")}`);
  }

  /** Ends every search, and resolves once none holds a session open. */
  async close(): Promise<void> {
    this.#closing.abort();
    await Promise.allSettled(this.#searches.values());
  }

  #droppedFrom(offered: readonly string[]): string[] {
    return [...this.#known].filter((model) => !offered.includes(model));
  }

  async #search(model: string, first: readonly string[]): Promise<void> {
    let offered: readonly string[] | null = first;
    const inDoubt = (): boolean => offered === null || this.#known.has(model) || this.#droppedFrom(offered).length > 0;
    for (const [reading, pause] of this.#pauses.entries()) {
      if (reading >= UNKNOWN_NAME_READINGS && !inDoubt()) break;
      await sleep(pause, undefined, { signal: this.#closing.signal }).catch(() => { throw new EngineShutdownError("agy"); });
      offered = await this.#readList();
      if (this.#closing.signal.aborted) throw new EngineShutdownError("agy");
      if (offered?.includes(model) === true) return;
    }
    if (offered === null || inDoubt()) throw this.omission(model, offered);
    throw new InvalidAgentOptionValueError("model", model,
      `one of ${offered.join(" | ")} (the models agy lists; the effort is set apart from the model, so a name carries no level)`);
  }
}
