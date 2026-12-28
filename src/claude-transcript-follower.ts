import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

import { parseTranscriptLine, TranscriptDigest, unreadableTranscript } from "./claude-transcript.js";

import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import type { TranscriptContent } from "./types.js";

/** How much of the file is read, and so parsed, at a time. */
const CHUNK_BYTES = 1024 * 1024;

/** How many of the last bytes read are kept, to tell a file that grew from one written afresh. */
const TAIL_BYTES = 4096;

const NEWLINE = 0x0a;

/**
 * A session's transcript as far as it has been read: its digest, and the
 * stretch of the file the digest was made from. The two advance together with
 * each look, for as long as the file only grows.
 */
export interface FollowedTranscript {
  readonly digest: TranscriptDigest;
  content: Exclude<TranscriptContent, null>;
}

/**
 * Follows a Claude session's transcript as Claude Code appends to it. Each
 * look reads and parses what was added since the last one, so a look costs the
 * same however long the session has run, and holds no more of the file than
 * its `TranscriptDigest` does.
 *
 * The file is read again from its start where it is not the one read before,
 * grown: another file stands at its path, it is shorter, it was written to
 * without growing, or the last bytes read are no longer where they were. A
 * last line still being written becomes an entry once it is whole, with or
 * without the newline that ends it.
 */
export class ClaudeTranscriptFollower {
  #transcript: FollowedTranscript = { digest: new TranscriptDigest(), content: "" };
  #letGoBefore = 0;
  #path: string | null = null;
  #file: BigIntStats | null = null;
  /** How many of the file's bytes have been read. */
  #offset = 0;
  #hash = createHash("sha256");
  #tail: Buffer = Buffer.alloc(0);
  /** What has been read of the last line, where the line is not yet an entry. */
  #unfinished: Buffer[] = [];
  /** The last line was whole without its newline, and is an entry already. */
  #takenUnended = false;

  /** Read what the file has gained. A missing or unreadable file rejects with `ClaudeTranscriptError`. */
  async look(path: string): Promise<FollowedTranscript> {
    try {
      const handle = await open(path, "r");
      try {
        const file = await handle.stat({ bigint: true });
        if (path !== this.#path || !await this.#hasOnlyGrown(handle, file)) this.#restart();
        this.#path = path;
        this.#file = file;
        while (!await this.#readTo(handle, path, Number(file.size))) this.#restart();
      } finally {
        await handle.close();
      }
    } catch (error) {
      throw unreadableTranscript(path, error);
    }
    return this.#transcript;
  }

  /** Let go of the entries before `row`, which no turn still to be judged reads (`TranscriptDigest.letGo`). */
  letGo(row: number): void {
    this.#letGoBefore = Math.max(this.#letGoBefore, row);
    this.#transcript.digest.letGo(row);
  }

  async #hasOnlyGrown(handle: FileHandle, file: BigIntStats): Promise<boolean> {
    const before = this.#file;
    if (before === null || file.dev !== before.dev || file.ino !== before.ino || file.size < this.#offset) return false;
    if (Number(file.size) === this.#offset) return file.mtimeNs === before.mtimeNs;
    const tail = Buffer.alloc(this.#tail.length);
    const { bytesRead } = await handle.read(tail, 0, tail.length, this.#offset - tail.length);
    return bytesRead === tail.length && tail.equals(this.#tail);
  }

  #restart(): void {
    this.#transcript = { digest: new TranscriptDigest([], this.#letGoBefore), content: "" };
    this.#offset = 0;
    this.#hash = createHash("sha256");
    this.#tail = Buffer.alloc(0);
    this.#unfinished = [];
    this.#takenUnended = false;
  }

  /** Read on to `size`. False where the file shows that a line taken as whole was not, so that it has to be read again. */
  async #readTo(handle: FileHandle, path: string, size: number): Promise<boolean> {
    if (this.#offset >= size) return true;
    const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, size - this.#offset));
    while (this.#offset < size) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - this.#offset), this.#offset);
      if (bytesRead === 0) break;
      const read = chunk.subarray(0, bytesRead);
      this.#offset += bytesRead;
      this.#hash.update(read);
      this.#tail = Buffer.concat([this.#tail, read.subarray(-TAIL_BYTES)]).subarray(-TAIL_BYTES);
      if (!this.#take(read)) return false;
    }
    this.#transcript.content = { path, bytes: this.#offset, sha256: this.#hash.copy().digest("hex") };
    this.#takeUnendedLine();
    return true;
  }

  #take(read: Buffer): boolean {
    let from = 0;
    for (let end = read.indexOf(NEWLINE); end !== -1; end = read.indexOf(NEWLINE, from)) {
      if (!this.#continueLine(read.subarray(from, end))) return false;
      this.#addEntry(this.#unfinishedLine());
      this.#unfinished = [];
      this.#takenUnended = false;
      from = end + 1;
    }
    return from === read.length || this.#continueLine(read.subarray(from));
  }

  /** Add to the last line. False where the line had already been taken as whole. */
  #continueLine(piece: Buffer): boolean {
    if (this.#takenUnended) return piece.toString("utf8").trim() === "";
    // A copy, since the next read overwrites the chunk it is a view of.
    this.#unfinished.push(Buffer.from(piece));
    return true;
  }

  #takeUnendedLine(): void {
    if (this.#unfinished.length === 0 || !this.#unfinishedLine().trimEnd().endsWith("}")) return;
    if (this.#addEntry(this.#unfinishedLine())) {
      this.#unfinished = [];
      this.#takenUnended = true;
    }
  }

  #unfinishedLine(): string {
    return Buffer.concat(this.#unfinished).toString("utf8");
  }

  #addEntry(line: string): boolean {
    const entry = parseTranscriptLine(line);
    if (entry !== null) this.#transcript.digest.add(entry);
    return entry !== null;
  }
}
