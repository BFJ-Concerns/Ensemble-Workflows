/**
 * Bounds total silence after an unfulfilled in-band retry promise. A genuine
 * server-side retry backs off in seconds, so minutes of nothing at all means
 * the promise is broken; 15 minutes prefers never killing a theoretically
 * alive turn over freeing its slot promptly.
 */
export const DEFAULT_RETRY_PROMISE_SILENCE_TIMEOUT_MS = 15 * 60 * 1_000;

/** How a command reports, in its own stream, that it will retry a failed request. */
export interface RetryPromiseBounds {
  /** How long the command may send nothing at all while a promise is its last word. */
  silenceTimeoutMs: number;
  /** How many promises it may make in a row with no progress between them. */
  maxConsecutive: number;
  /** What a complete line of its stdout says: a promise, the turn moving on, or neither. */
  readLine(line: string): RetryPromiseSign;
}

export type RetryPromiseSign = "promise" | "progress" | null;

/** Holds one command's stream to its `RetryPromiseBounds`. */
export class RetryPromiseWatch {
  readonly #bounds: RetryPromiseBounds;
  readonly #onBroken: (broken: string) => void;
  #consecutive = 0;
  #silence: NodeJS.Timeout | undefined;

  /** `onBroken` hears how the bounds were broken, worded to follow the command's name. */
  constructor(bounds: RetryPromiseBounds, onBroken: (broken: string) => void) {
    this.#bounds = bounds;
    this.#onBroken = onBroken;
  }

  /** Any output at all: the clock measures silence, so it starts again. */
  observeOutput(): void {
    if (this.#silence !== undefined) this.#startSilence();
  }

  observeLine(line: string): void {
    const sign = this.#bounds.readLine(line);
    if (sign === null) return;
    if (sign === "progress") {
      this.clear();
      this.#consecutive = 0;
      return;
    }
    this.#consecutive += 1;
    if (this.#consecutive > this.#bounds.maxConsecutive) {
      this.clear();
      this.#onBroken(`promised ${this.#consecutive} retries in a row without progress`);
      return;
    }
    this.#startSilence();
  }

  #startSilence(): void {
    clearTimeout(this.#silence);
    const { silenceTimeoutMs } = this.#bounds;
    this.#silence = setTimeout(() => this.#onBroken(`was silent for ${silenceTimeoutMs}ms after a promised retry`), silenceTimeoutMs);
  }

  clear(): void {
    clearTimeout(this.#silence);
    this.#silence = undefined;
  }
}
