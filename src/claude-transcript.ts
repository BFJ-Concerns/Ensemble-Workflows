import { readFile } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";

import { cleanedCharacters } from "./claude-prompt-cleaning.js";
import { ClaudeTranscriptError } from "./errors.js";
import { addUsage, isTokenCount, subtractUsage, tellsMoreUsage, TokenCountReader } from "./usage-summary.js";

import type { CompactionReport } from "./compaction.js";
import type { TokenUsageBreakdown } from "./types.js";

/**
 * A Claude background session persists its conversation as newline-delimited
 * JSON at `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`. This module is
 * the *only* load-bearing reader of that file: `claude logs` emits mangled TUI
 * frames, so the worker's answer is recovered here from the clean transcript.
 *
 * It is deliberately pure (bar one thin `readFile` helper) and tolerant — the
 * transcript is a research-preview surface that may grow fields or interleave
 * entry types, so unknown shapes are skipped, never fatal.
 *
 * A worker is followed through a `TranscriptDigest`, which takes each entry
 * once and keeps the little of it these readers use
 * (`claude-transcript-follower.ts` feeds it from the growing file). A reader
 * that comes to use another field of an entry has `keptOf` keep it.
 */

/** One JSONL line. We model only the fields we read; everything else is ignored. */
export interface TranscriptEntry {
  type?: string;
  /** Served Claude Code version recorded on native transcript entries. */
  version?: unknown;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  origin?: { kind?: unknown };
  message?: TranscriptMessage;
  /** Which kind of `system` row it is: `compact_boundary` where the conversation before it was replaced by a summary. */
  subtype?: unknown;
  /** What a `compact_boundary` row tells of its compaction: `trigger` (`manual` or `auto`) and `preTokens`, how full the context was. */
  compactMetadata?: unknown;
  /** A `system` row's own text, such as Claude Code's notice of an unknown command (`unrunCommand`), or the prompt a `queue-operation` row is about. */
  content?: unknown;
  /** What a `queue-operation` row did with its prompt: `enqueue`, `dequeue` or `remove`. Read by `submissionReceipt`. */
  operation?: unknown;
  /** Why a `remove` took a prompt off the queue: `absorbed_mid_turn` where the running turn took it in. */
  reason?: unknown;
  /** Claude Code's persisted EnterWorktree state, or null after exiting it. */
  worktreeSession?: unknown;
  /**
   * Claude Code's record of a queued prompt absorbed into a turn already
   * in flight (`attachment.type === "queued_command"`, the prompt in
   * `attachment.prompt`): a message or a task notification that lands
   * mid-turn reaches the model this way rather than as a `user` row. Read
   * by `submittedUserText` and `deliveredNotifications`.
   */
  attachment?: unknown;
  /**
   * The effort level Claude Code served this entry at — a top-level field
   * on every assistant entry since Claude Code 2.1.283 (measured
   * 2026-09-27; absent on older builds). Read by `effortSince`.
   */
  effort?: unknown;
  /**
   * Claude Code's own annotation on a synthetic reply written in place of
   * a model answer because the API refused the request (observed
   * 2026-08-30 on Claude Code 2.1.251): the HTTP status and the API's
   * error code beside the diagnostic text. Read by `apiErrorSince` so the
   * failure classifier judges a refusal from the engine's structured
   * account, never from the diagnostic prose.
   */
  isApiErrorMessage?: unknown;
  apiErrorStatus?: unknown;
  apiErrorType?: unknown;
  error?: unknown;
}

/** The API refusal a synthetic reply reports, as its structured fields say it. */
export interface TranscriptApiError {
  status: number | null;
  code: string | null;
  /** The type the provider's response gave the error, absent where Claude Code recorded none. `code` is Claude Code's own, and the same for every 401 and 403. */
  type?: string;
}

interface TranscriptMessage {
  role?: string;
  /**
   * The API message id (`msg_…`). Claude Code writes one API call's reply
   * as several transcript rows — a `thinking` row, a `text` row, a
   * `tool_use` row — each carrying the whole message's `usage`, so the id
   * is what identifies one call across its rows. Read by `CallUsage`.
   */
  id?: unknown;
  model?: unknown;
  content?: unknown;
  usage?: unknown;
  stop_reason?: unknown;
}

/** A slash command Claude expanded natively: its name and its arguments as recorded. */
interface ExpandedCommand {
  name: string;
  args: string;
}

function expandedCommand(content: string): ExpandedCommand | null {
  const command = /^<command-message>[^]*?<\/command-message>\n<command-name>(\/[^<\n]+)<\/command-name>(?:\n<command-args>([^]*)<\/command-args>)?$/.exec(content);
  return command === null ? null : { name: command[1] ?? "", args: command[2] ?? "" };
}

/**
 * The operator's submitted text, excluding tool results and synthetic rows.
 * Claude records an expanded slash command as command-name/command-args;
 * reconstruct that submission, its name and arguments joined by one space,
 * so its arguments receive the same equality check as plain text.
 * Ordinary submissions remain unwrapped strings. One the session took in
 * during a running turn is an `attachment` row, whose `commandMode` tells
 * it from a task notification.
 */
export function submittedUserText(entry: TranscriptEntry): string | null {
  if (entry.type === "attachment") {
    const attachment = asRecord(entry.attachment);
    return attachment?.type === "queued_command" && attachment.commandMode === "prompt" && typeof attachment.prompt === "string"
      ? attachment.prompt : null;
  }
  if (entry.type !== "user" || entry.isMeta || entry.isCompactSummary || entry.origin?.kind === "task-notification") return null;
  const content = entry.message?.content;
  if (typeof content !== "string") return null;
  const command = expandedCommand(content);
  if (command === null) return content;
  return command.args === "" ? command.name : `${command.name} ${command.args}`;
}

/**
 * Whether `message` is what an expanded command row records: its name, then
 * — when it has arguments — a run of whitespace and the arguments exactly.
 * Claude takes the whitespace after a command's name as the separator and
 * does not record it, so that run is the one part of the message the row
 * cannot attest; every byte of the name and the arguments it does.
 */
function commandReceives(content: string, message: string): boolean {
  const command = expandedCommand(content);
  if (command === null) return false;
  if (command.args === "") return message === command.name;
  const separator = message.length - command.name.length - command.args.length;
  return separator > 0 && message.startsWith(command.name) && message.endsWith(command.args) &&
    /^\s+$/.test(message.slice(command.name.length, command.name.length + separator));
}

/**
 * What the transcript shows the session received for one submitted message
 * — the only evidence that a submission was delivered.
 *
 * - `verified` — the session holds the message exactly as sent, in the
 *   entry at `at`. What the model writes after that entry can answer it.
 * - `queued` — Claude Code has the message, exactly as sent or cleaned of
 *   unseen characters, and is keeping it until the running turn can take it
 *   in or ends. The model has not seen it yet, and the row that gives it to
 *   the model says which of the two it was.
 * - `differing` — the session took a submission in its place whose text is
 *   not the message (`received`). A turn is running, or ran, on text nobody
 *   sent; its reply answers that text and is never the message's answer.
 * - `missing` — the transcript shows no submission yet. That is not proof
 *   none will land: a later read from the same mark may find one.
 */
export type SubmissionReceipt =
  | { state: "verified"; at: number }
  | { state: "queued" }
  | { state: "differing"; received: string }
  | { state: "missing" };

/**
 * Read the receipt for `message`, submitted when the transcript held `mark`
 * entries: the first submission recorded at or after the mark, compared
 * with the message for equality and nothing looser, save the unrecorded
 * separator of an expanded command (`commandReceives`). A message Claude
 * Code queued is already known to have arrived, so a different submission
 * ahead of it is another message's and is passed over, as are
 * the messages the caller names as still queued `ahead` of it. Pure, so
 * the same submission can be judged again from the same mark for as long as
 * its receipt is missing or queued.
 */
export function submissionReceipt(
  entries: TranscriptEntry[], mark: number, message: string, ahead: readonly string[] = []
): SubmissionReceipt {
  const queued = isQueued(entries, mark, message);
  for (let index = Math.max(0, mark); index < entries.length; index += 1) {
    const entry = entries[index];
    const received = entry === undefined ? null : submittedUserText(entry);
    if (received === null) {
      continue;
    }
    const content = entry?.message?.content;
    if (received === message || content === message || (typeof content === "string" && commandReceives(content, message))) {
      return { state: "verified", at: index };
    }
    if ((!queued && !ahead.includes(received)) || cleanedCharacters(message, received) !== null) return { state: "differing", received };
  }
  return { state: queued ? "queued" : "missing" };
}

/**
 * Whether the turn running at or after `mark` was interrupted from the
 * prompt, as Claude Code records it once the worker has written some of its
 * reply (2.1.357). A turn interrupted earlier leaves no row, so false does
 * not say that a turn still runs.
 */
export function interruptedSince(entries: TranscriptEntry[], mark: number): boolean {
  return entries.slice(Math.max(0, mark)).some(({ type, message }) => type === "user" && Array.isArray(message?.content) &&
    message.content.some((block: unknown) => isInterruption(asRecord(block)?.text)));
}

function isInterruption(text: unknown): boolean {
  return typeof text === "string" && text.startsWith("[Request interrupted by user");
}

/**
 * Whether Claude Code queued `message` at or after `mark`, as sent or
 * cleaned of unseen characters, and has not dropped it since (rows measured
 * on Claude Code 2.1.341 and 2.1.357). It leaves the queue for the model by
 * a `dequeue`, which names no prompt, or by a `remove` with the reason
 * `absorbed_mid_turn`; the row that delivers it follows either.
 */
function isQueued(entries: TranscriptEntry[], mark: number, message: string): boolean {
  let queued = false;
  for (const entry of entries.slice(Math.max(0, mark))) {
    if (entry.type !== "queue-operation" || typeof entry.content !== "string" ||
      (entry.content !== message && cleanedCharacters(message, entry.content) === null)) continue;
    if (entry.operation === "enqueue") queued = true;
    if (entry.operation === "remove" && entry.reason !== "absorbed_mid_turn") queued = false;
  }
  return queued;
}

/**
 * The command a message opens with, when Claude Code reads its opening as
 * one: a `/`, then a name of the shape Claude Code accepts for a command
 * (letters, digits, `_`, `:` and `-`, opening with a letter, digit or `_`),
 * then whitespace or the message's end. Anything else — a path such as
 * `/etc/hostname`, or `/foo.bar` — Claude Code submits as text. Returned
 * with its leading `/`, as the transcript names it.
 */
export function openingCommand(message: string): string | null {
  const command = /^(\/[a-zA-Z0-9_][a-zA-Z0-9:_-]*)(?:\s|$)/.exec(message);
  return command === null ? null : command[1] ?? null;
}

/** How a row says Claude Code knows no command of that name. */
const UNKNOWN_COMMAND_ROW = "Unknown command: ";
/** How a row opens that records one of Claude Code's own commands. */
const COMMAND_NAME_ROW = "<command-name>";
/** How a row reads that holds what one of them printed. */
const COMMAND_OUTPUT_ROW = /^<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/;

/**
 * What Claude Code did with an opening command that ran no skill, read from
 * the rows written at or after `mark`, as measured on Claude Code 2.1.325:
 *
 * - `unknown` — Claude Code has no skill or command by that name. It writes
 *   a `system` row reading `Unknown command: /<name>` (a suggestion may
 *   follow) and no user row, so the message never reaches the model.
 * - `built-in` — the name is one of Claude Code's own commands, which it
 *   ran in place of a model turn. It records the command as a row opening
 *   `<command-name>/<name></command-name>`, on a `user` or a `system` row
 *   by command. A skill's expansion opens `<command-message>` instead, and
 *   is a receipt (`submissionReceipt`).
 *
 * `null` while the transcript shows neither.
 */
export function unrunCommand(entries: TranscriptEntry[], mark: number, command: string): "unknown" | "built-in" | null {
  for (let index = Math.max(0, mark); index < entries.length; index += 1) {
    const entry = entries[index];
    const content = entry?.content ?? entry?.message?.content;
    if (typeof content !== "string") continue;
    if (entry?.type === "system" && (content === `${UNKNOWN_COMMAND_ROW}${command}` || content.startsWith(`${UNKNOWN_COMMAND_ROW}${command}. `))) {
      return "unknown";
    }
    if ((entry?.type === "system" || entry?.type === "user") && content.startsWith(`${COMMAND_NAME_ROW}${command}</command-name>`)) {
      return "built-in";
    }
  }
  return null;
}

/** What the first of Claude Code's own commands run at or after `mark` printed, or null while none has ended. */
export function commandOutput(entries: TranscriptEntry[], mark: number): string | null {
  for (const entry of entries.slice(Math.max(0, mark))) {
    const content = entry.content ?? entry.message?.content;
    const output = typeof content === "string" ? COMMAND_OUTPUT_ROW.exec(content)?.[2] : undefined;
    if (output !== undefined) return stripVTControlCharacters(output).trim();
  }
  return null;
}

/** Parse a whole transcript file's text into entries, skipping blank/garbled lines. */
export function parseTranscriptText(text: string): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const line of text.split("\n")) {
    const entry = parseTranscriptLine(line);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

/** Read and parse a whole transcript file. Missing/unreadable file → a worker error. */
export async function readTranscript(path: string): Promise<TranscriptEntry[]> {
  try {
    return parseTranscriptText(await readFile(path, "utf8"));
  } catch (error) {
    throw unreadableTranscript(path, error);
  }
}

export function unreadableTranscript(path: string, cause: unknown): ClaudeTranscriptError {
  return new ClaudeTranscriptError(`could not read Claude transcript at ${path}`, { cause });
}

/**
 * The worker's answer: the last assistant message that carries any text,
 * considering only entries appended at or after `fromIndex`. Intermediate
 * narration interleaved with tool calls is naturally superseded by the final
 * text-bearing message; pure thinking/tool_use entries are ignored.
 *
 * `fromIndex` is the high-water mark recorded before an in-session correction,
 * so a re-prompted session yields only the corrected answer, never the stale one.
 */
export function finalAssistantText(entries: TranscriptEntry[], fromIndex = 0): string | null {
  for (let index = entries.length - 1; index >= Math.max(0, fromIndex); index -= 1) {
    const entry = entries[index];
    if (entry === undefined || entry.type !== "assistant") {
      continue;
    }
    const text = textFromContent(entry.message?.content);
    if (text !== null && text.length > 0) {
      return text;
    }
  }
  return null;
}

/**
 * Text, with what tells its message from another, and tool or reasoning
 * activity (null), recorded since the previous transcript read. Claude Code
 * writes one message across several entries that share its id.
 */
export function* streamOutputSince(entries: TranscriptEntry[], fromIndex: number): Iterable<{ message: unknown; text: string } | null> {
  for (const entry of entries.slice(fromIndex)) {
    const content = entry.message?.content;
    if (entry.type === "user" && Array.isArray(content) &&
      content.some((block) => asRecord(block)?.type === "tool_result")) {
      yield null;
    }
    if (entry.type !== "assistant" || entry.message?.model === SYNTHETIC_MODEL_PLACEHOLDER) continue;
    const message = entry.message?.id ?? entry;
    if (typeof content === "string") {
      yield { message, text: content };
    } else if (Array.isArray(content)) {
      for (const block of content) {
        const part = asRecord(block);
        if (part?.type === "text" && typeof part.text === "string") {
          yield { message, text: part.text };
        } else if (part?.type === "thinking" || part?.type === "redacted_thinking" ||
                   part?.type === "tool_use" || part?.type === "server_tool_use") {
          yield null;
        }
      }
    }
  }
}

/**
 * Claude Code's placeholder model id on a message it composed itself — a
 * client-side diagnostic rather than a model reply. It names no served
 * model, so it is never reported as one.
 */
export const SYNTHETIC_MODEL_PLACEHOLDER = "<synthetic>";

/**
 * Whether the turn's last assistant message is Claude Code's own synthetic
 * reply: the client answered in place of a model, so whatever text the
 * message carries is a diagnostic, not the worker's answer.
 */
export function endsInSyntheticReply(entries: TranscriptEntry[], fromIndex = 0): boolean {
  for (let index = entries.length - 1; index >= Math.max(0, fromIndex); index -= 1) {
    const entry = entries[index];
    if (entry === undefined || entry.type !== "assistant") {
      continue;
    }
    return entry.message?.model === SYNTHETIC_MODEL_PLACEHOLDER;
  }
  return false;
}

/**
 * The API refusal behind the turn's last synthetic reply, when the entry
 * annotates one: `{ status, code }` from Claude Code's own fields, with the
 * `type` the provider's response gave where it is recorded, or null
 * where the last assistant entry is not synthetic or carries no
 * annotation. A synthetic reply for an unknown model name arrives without
 * these fields; one for a 429 arrives with both.
 */
export function apiErrorSince(entries: TranscriptEntry[], fromIndex = 0): TranscriptApiError | null {
  for (let index = entries.length - 1; index >= Math.max(0, fromIndex); index -= 1) {
    const entry = entries[index];
    if (entry === undefined || entry.type !== "assistant") {
      continue;
    }
    if (entry.message?.model !== SYNTHETIC_MODEL_PLACEHOLDER || entry.isApiErrorMessage !== true) {
      return null;
    }
    return {
      status: typeof entry.apiErrorStatus === "number" ? entry.apiErrorStatus : null,
      code: typeof entry.error === "string" ? entry.error : null,
      ...(typeof entry.apiErrorType === "string" ? { type: entry.apiErrorType } : {})
    };
  }
  return null;
}

/**
 * The last model id Claude reports for an assistant message in this turn.
 * The synthetic placeholder is not a model id: a record that published it as
 * `resolved_model` would put a sentinel string in a typed slot, so it reads
 * as "no model reported" (the same honesty rule as `worker_exit: null`).
 */
export function resolvedModelSince(entries: TranscriptEntry[], fromIndex = 0): string | null {
  for (let index = entries.length - 1; index >= Math.max(0, fromIndex); index -= 1) {
    const entry = entries[index];
    if (entry === undefined || entry.type !== "assistant") {
      continue;
    }
    const model = entry.message?.model;
    if (typeof model === "string" && model.length > 0 && model !== SYNTHETIC_MODEL_PLACEHOLDER) {
      return model;
    }
  }
  return null;
}

/**
 * The effort level Claude Code reports serving for the last assistant
 * message in this turn. Served evidence, never the dispatched flag: a
 * clamped or ignored `--effort` shows here as the level the CLI actually
 * ran at, and a turn whose entries carry no `effort` field reads as "no
 * effort reported" (`null`), the same honesty rule as `resolvedModelSince`.
 */
export function effortSince(entries: TranscriptEntry[], fromIndex = 0): string | null {
  for (let index = entries.length - 1; index >= Math.max(0, fromIndex); index -= 1) {
    const entry = entries[index];
    if (entry === undefined || entry.type !== "assistant") {
      continue;
    }
    if (typeof entry.effort === "string" && entry.effort.length > 0) {
      return entry.effort;
    }
  }
  return null;
}

/**
 * Whether the worker's turn has *completed* — the load-bearing done-signal.
 *
 * In `claude 2.1.178` the daemon's `state` field is unreliable as a turn-done
 * marker: it can stick at `working` long after a turn has cleanly ended (verified
 * live — a worker whose transcript shows `stop_reason: end_turn` still reported
 * `idle/working` indefinitely). The transcript is authoritative instead: a turn
 * is complete when the **last** assistant message at or after `fromIndex` carries
 * a terminal `stop_reason` (anything other than `tool_use`, which means "expecting
 * a tool result, still mid-turn") **and carries text**. Claude Code writes one
 * API reply as several rows — a `thinking` row, then the `text` row — each
 * stamped with the whole message's `stop_reason`, and the thinking row lands
 * first (measured 2026-09-30: 1.8 s before its text row). A thinking-only
 * `end_turn` row is therefore a reply still being written, not a finished
 * turn: reading it as complete would collect whatever text-bearing message
 * came before it — an interim message — as the answer. Returns false when no
 * assistant message has landed yet, the latest is awaiting a tool result, or
 * the latest is a terminal row whose text has not yet been written.
 */
export function turnComplete(entries: TranscriptEntry[], fromIndex = 0): boolean {
  for (let index = entries.length - 1; index >= Math.max(0, fromIndex); index -= 1) {
    const entry = entries[index];
    if (entry === undefined || entry.type !== "assistant") {
      continue;
    }
    const stopReason = entry.message?.stop_reason;
    return typeof stopReason === "string" && stopReason !== "tool_use" && textFromContent(entry.message?.content) !== null;
  }
  return false;
}

/** The stop reasons of a reply the model finished. Any other (`max_tokens`, `model_context_window_exceeded`, `refusal`) cut it short. */
const FINISHED_REPLY = new Set<unknown>(["end_turn", "stop_sequence"]);

/** Whether the model finished the last reply at or after `fromIndex`, rather than being stopped partway through it. */
export function finishedReply(entries: TranscriptEntry[], fromIndex = 0): boolean {
  const last = entries.slice(Math.max(0, fromIndex)).findLast((entry) => entry.type === "assistant");
  return FINISHED_REPLY.has(last?.message?.stop_reason);
}

/**
 * The session's token usage, counted once per API call over every assistant
 * entry it is given.
 *
 * Claude Code persists one API call's reply as several rows — a `thinking`
 * row, a `text` row, a `tool_use` row — and every row repeats the call's
 * full `usage` (measured 2026-09-28 on Claude Code 2.1.283: three rows,
 * one `message.id`, identical usage on each). A row is therefore not a
 * call: the rows sharing a `message.id` are one call, counted once. Every
 * figure is then summed across the distinct calls — output, and the
 * input and cache sides alike — because each call is billed its own input
 * (a two-call tool turn pays two contexts, not the last one). Rows with no
 * id (an older build) count as one call each.
 *
 * Claude does not report a separate reasoning measurement, so the optional
 * field stays absent and thinking rides `outputTokens`. A call whose usage is
 * missing or unreadable is counted as `unreadable`. The total is all-zero
 * when there is no call.
 */
class CallUsage {
  /** What each call has told, by its id: a row met again, however late, is not counted twice. */
  #calls = new Map<string, TokenUsageBreakdown>();
  #total: TokenUsageBreakdown | null = null;
  #latest: TokenUsageBreakdown | null = null;

  add({ id, usage, model }: TranscriptMessage): void {
    // A reply Claude Code composed itself was no call, so it has no spend to tell.
    if (usage === undefined && model === SYNTHETIC_MODEL_PLACEHOLDER) return;
    const told = callUsage(usage);
    if (told.unreadable === undefined && told.totalTokens > 0) this.#latest = told;
    if (typeof id === "string") {
      const earlier = this.#calls.get(id) ?? null;
      // Another row of the call can tell what the first did not.
      if (!tellsMoreUsage(told, earlier)) return;
      this.#calls.set(id, told);
      if (earlier !== null && this.#total !== null) this.#total = subtractUsage(this.#total, earlier);
    }
    this.#total = addUsage(this.#total, told);
  }

  get total(): TokenUsageBreakdown {
    return this.#total ?? zeroUsage();
  }

  /** What the calls so far held of the conversation has been replaced, so none of them measures it now. */
  contextReplaced(): void {
    this.#latest = null;
  }

  /** The last call's own usage, or null where no call has told its whole. */
  get latest(): TokenUsageBreakdown | null {
    return this.#latest;
  }
}

/**
 * One call's usage. Claude separates cache reads from cache creation and they
 * mean different things to a consumer scoring cache efficiency, so the
 * creation share is carried beside the combined figure: `cachedInputTokens`
 * stays the sum (the budget's admission arithmetic is unchanged), and
 * `cacheCreationInputTokens` says how much of it was writes.
 */
function callUsage(reported: unknown): TokenUsageBreakdown {
  const usage = asRecord(reported);
  const counts = new TokenCountReader();
  const inputTokens = counts.required(usage?.input_tokens) ?? 0;
  const outputTokens = counts.required(usage?.output_tokens) ?? 0;
  const cacheCreationInputTokens = counts.optional(usage?.cache_creation_input_tokens) ?? 0;
  const cachedInputTokens = (counts.optional(usage?.cache_read_input_tokens) ?? 0) + cacheCreationInputTokens;
  return {
    cachedInputTokens,
    ...(usage === null ? {} : { cacheCreationInputTokens }),
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + cachedInputTokens + outputTokens,
    ...counts.mark
  };
}

/** A point at which Claude Code replaced a session's conversation with a summary. */
export interface TranscriptCompaction extends Pick<CompactionReport, "trigger" | "tokensBefore"> {
  /** The row that records it. */
  row: number;
}

/** A background task a session started, as its tool result and notification name it. */
export interface BackgroundTask {
  id: string;
  description: string;
}

/**
 * The tool results by which Claude Code reports a task it backgrounded, each
 * with the calls it can be read from. A `run_in_background` Bash call or a
 * Monitor reports its task at start (measured 2026-09-28, Claude Code
 * 2.1.283). A *foreground* Bash call that outlives Claude Code's 120 s tool
 * timeout is moved to the background by Claude Code itself and reports that
 * at the head of its result (measured 2026-09-30, 2.1.285: `Command did not
 * complete within its 120s timeout and was moved to the background (ID:
 * <id>). … You will be notified when it completes.`) — a task the model
 * never asked for, so it is read from any Bash call, anchored at the start
 * of the result so a Bash `cat` of a file quoting the phrase mid-output
 * starts nothing. Workflow launches report their task at the head of their
 * own result, without a run_in_background option.
 */
const BACKGROUND_TASK_STARTS: ReadonlyArray<{ pattern: RegExp; from: (call: ToolCall) => boolean }> = [
  { pattern: /Command running in background with ID: ([A-Za-z0-9_-]+)/, from: (call) => call.backgrounds },
  { pattern: /^Workflow launched in background\. Task ID: ([A-Za-z0-9_-]+)/, from: (call) => call.tool === "Workflow" },
  { pattern: /Monitor started \(task ([A-Za-z0-9_-]+)/, from: (call) => call.backgrounds },
  { pattern: /^Command did not complete within its \S+ timeout and was moved to the background \(ID: ([A-Za-z0-9_-]+)\)/, from: (call) => call.tool === "Bash" }
];
/**
 * The tool result by which Claude Code reports a task the model stopped
 * itself: `TaskStop`'s result is a JSON string whose `message` reads
 * `Successfully stopped task: <id> (<command>)` beside a `task_id`
 * (measured 2026-09-30, Claude Code 2.1.285, for a backgrounded command
 * and for a Monitor alike). A stopped task gets no `<task-notification>`,
 * so this result is the only account of its ending. A `TaskStop` result
 * that does not carry the success message — a refusal, an unknown id — is
 * an unmeasured shape and holds the task, as an unmeasured status does.
 */
const TASK_STOP_RESULT = /Successfully stopped task: ([A-Za-z0-9_-]+)/;
/** The notification block by which Claude Code wakes the model about a task; its id, status, and event are read inside the block only. */
const TASK_NOTIFICATION_BLOCK = /<task-notification>([\s\S]*?)<\/task-notification>/g;
const TASK_NOTIFICATION_ID = /<task-id>([^<]+)<\/task-id>/;
const TASK_NOTIFICATION_STATUS = /<status>([^<]+)<\/status>/;
const TASK_NOTIFICATION_EVENT = /<event>([\s\S]*?)<\/event>/;
/**
 * The statuses by which a backgrounded command's notification reports the
 * task ended: Claude Code 2.1.285's own alternation is
 * `completed|failed|killed|blocked`, and the operator's transcripts add
 * `stopped` (measured 2026-09-29). An allow-list, so a status it does not
 * name — `running` (a Monitor event), `blocked`, or one a later build adds —
 * holds the wait: the call's deadline then ends it, never an interim reply
 * promoted to the answer.
 */
const TASK_ENDED_STATUSES = new Set(["completed", "failed", "killed", "stopped"]);
/**
 * A Monitor's events carry no `<status>` — each arrives with `<summary>`
 * and `<event>` alone — and the Monitor ends two ways. Its watched source
 * ending is reported like a command's: a status-bearing notification
 * (`completed`, `failed`, `killed`; summary `Monitor "…" stream ended`),
 * which the status branch of `notificationEnded` owns. Its own expiry,
 * timeout, or stop is a notice in the event slot — `[Monitor expired after
 * …]`, `[Monitor timed out …]`, `[Monitor stopped — too much output …]`
 * or the bare `[Monitor stopped]` — the notices Claude Code 2.1.285 writes
 * (measured from its binary and the operator's transcripts, 2026-09-29),
 * matched by their opening words so watched output that merely begins with
 * `[Monitor` is not taken for one. Any other event is the source's output:
 * the Monitor is still running.
 */
const MONITOR_OWN_NOTICE = /^\s*\[Monitor (?:expired after|timed out|stopped)\b/;

/** What one row says of the session's background tasks. */
interface TaskNews {
  started: BackgroundTask[];
  /** Ids of the tasks the model stopped itself. */
  stopped: string[];
  notified: Array<{ id: string; ended: boolean }>;
}

/**
 * The background tasks the session started, in whichever turn. Those whose
 * ending has not yet reached the model are `outstanding` — the evidence that
 * a turn ending in `end_turn` is an interim message, not the answer, or that
 * the session has more to write about an earlier turn's work.
 *
 * Claude Code backgrounds a long command (`run_in_background`), a Monitor,
 * a native Workflow, or — on its own — a foreground command that outlives
 * its tool timeout, and lets the model end its turn; the tool result names the task
 * (`BACKGROUND_TASK_STARTS`), and each start phrase is read only from the
 * calls that can produce it — a worker reading a file that quotes the
 * phrase has started nothing. When the task
 * ends, Claude Code notifies the model with a `<task-notification>` block
 * naming the `<task-id>`, and the model's next turn is the one to collect.
 * The block is written twice — enqueued the moment the task ends, then
 * delivered once the model can receive it — and only the delivery counts
 * (`deliveredNotifications`): a task that ends while the model is composing
 * its interim reply is enqueued before that reply and delivered after it,
 * so a wait closed on the enqueue row takes the interim reply as the answer.
 * A task the model stops itself with `TaskStop` is never notified: its
 * ending is the successful `TaskStop` result naming it (`TASK_STOP_RESULT`),
 * read only from a `TaskStop` call's own result. A task is outstanding from
 * its start until a delivered notification reports it ended
 * (`notificationEnded`) or its `TaskStop` result lands, **and an assistant
 * entry follows**: the delivery lands seconds before the model's reply, and
 * a turn read in that window still ends on the interim message; the reply
 * after the stop is likewise the one to collect. The description is the
 * tool call's own (`description`, else a bounded `command`, else the tool
 * name), matched to the result by `tool_use_id`.
 */
class BackgroundTasks {
  /** The calls whose result can tell of a task and has yet to land. */
  #calls = new Map<string, ToolCall>();
  #outstanding = new Map<string, BackgroundTask>();
  /**
   * Tasks whose ending has reached the model — delivered, or reported by its
   * own TaskStop — but is not yet answered: they leave the outstanding set
   * at the next assistant entry, the model's reply.
   */
  #notified = new Set<string>();
  /** The row each task was first reported started in. */
  #startedAt = new Map<string, number>();

  /** Takes the entry at row `at`, and returns what it says of any task, or null where it says nothing. */
  add(entry: TranscriptEntry, at: number): TaskNews | null {
    if (entry.type === "assistant") {
      for (const id of this.#notified) this.#outstanding.delete(id);
      this.#notified.clear();
      for (const call of taskCalls(entry.message?.content)) this.#calls.set(call.id, call);
      return null;
    }
    const results = toolResults(entry, this.#calls);
    const news = { started: startedTasks(results), stopped: stoppedTasks(results), notified: deliveredNotifications(entry) };
    for (const { call } of results) this.#calls.delete(call.id);
    for (const task of news.started) {
      this.#outstanding.set(task.id, task);
      if (!this.#startedAt.has(task.id)) this.#startedAt.set(task.id, at);
    }
    for (const id of [...news.stopped, ...news.notified.filter(({ ended }) => ended).map(({ id }) => id)]) {
      if (this.#outstanding.has(id)) this.#notified.add(id);
    }
    return news.started.length + news.stopped.length + news.notified.length === 0 ? null : news;
  }

  get outstanding(): BackgroundTask[] {
    return [...this.#outstanding.values()];
  }

  startedBefore(id: string, row: number): boolean {
    return (this.#startedAt.get(id) ?? Infinity) < row;
  }
}

/**
 * The tasks a row's results report started. A start result must come from a
 * call that can produce it: a worker reading a file that quotes the phrase has
 * started nothing, and its `cat` must not hold the turn open.
 */
function startedTasks(results: ToolResult[]): BackgroundTask[] {
  const tasks: BackgroundTask[] = [];
  for (const { call, text } of results) {
    for (const start of BACKGROUND_TASK_STARTS) {
      const id = start.from(call) ? start.pattern.exec(text)?.[1] : undefined;
      if (id !== undefined) tasks.push({ id: ownText(id), description: call.description });
    }
  }
  return tasks;
}

/**
 * The tasks a row's results report the model stopped. Only TaskStop's own
 * result ends a task: the success line quoted by any other tool's result — a
 * `cat` of this file — ends nothing.
 */
function stoppedTasks(results: ToolResult[]): string[] {
  return results.flatMap(({ call, text }) => {
    const stopped = call.stops ? TASK_STOP_RESULT.exec(text)?.[1] : undefined;
    return stopped === undefined ? [] : [ownText(stopped)];
  });
}

/**
 * The transcript with the assistant rows that answer an earlier turn's
 * background tasks blanked, every row keeping its index, so that whatever
 * reads the turn's reply reads only what the worker wrote for this turn.
 *
 * A held session's turn can begin, at `turnFrom`, while a task an earlier
 * turn started is still running. The worker replies to the turn's message,
 * and when the task ends Claude Code opens a native turn of its own for the
 * notification, in which the worker writes about that task. Such a native
 * turn is the earlier turn's: one opened, once the turn's latest message has
 * a finished reply, by a notification naming only tasks from before
 * `turnFrom` or from another such native turn. It lasts until a submitted
 * message, the notification of any other task, or the result of a `TaskStop`
 * on a task this turn started reaches the model. A message in `nudges` only
 * resumes the work it finds blocked, so it ends no such native turn. A
 * notification the model takes in while still working on this turn opens
 * nothing, and the reply that follows is this turn's.
 *
 * Ownership is read from `turnFrom` on whichever attempt is asking, so a
 * retry knows the tasks that began in such a native turn before it.
 */
class TurnReplies {
  readonly rows: TranscriptEntry[];
  readonly #turnFrom: number;
  readonly #nudges: ReadonlySet<string>;
  readonly #tasks: BackgroundTasks;
  /** The tasks that began in a native turn an earlier turn's task opened. */
  #elsewhereTasks = new Set<string>();
  #ownTasks = new Set<string>();
  #replied = false;
  #elsewhere = false;

  /** `before` is the transcript's rows up to `turnFrom`, which are none of this turn's. */
  constructor(turnFrom: number, nudges: ReadonlySet<string>, tasks: BackgroundTasks, before: TranscriptEntry[]) {
    this.rows = before;
    this.#turnFrom = turnFrom;
    this.#nudges = new Set(nudges);
    this.#tasks = tasks;
  }

  /** Whether these are the replies to a turn that began at `turnFrom`, resumed by these nudges: a session's nudges only ever grow. */
  answer(turnFrom: number, nudges: ReadonlySet<string>): boolean {
    return this.#turnFrom === turnFrom && this.#nudges.size === nudges.size;
  }

  /** Takes the transcript's next row, with what it says of any background task. */
  add(entry: TranscriptEntry, news: TaskNews | undefined): void {
    if (this.rows.length < this.#turnFrom) {
      this.rows.push(entry);
      return;
    }
    if (entry.type === "assistant") {
      if (!this.#elsewhere) this.#replied = turnComplete([entry]);
      this.rows.push(this.#elsewhere ? BLANK : entry);
      return;
    }
    this.rows.push(entry);
    for (const task of news?.started ?? []) (this.#elsewhere ? this.#elsewhereTasks : this.#ownTasks).add(task.id);
    const submitted = submittedUserText(entry);
    if (submitted !== null && !this.#nudges.has(submitted)) {
      this.#replied = false;
      this.#elsewhere = false;
    } else if (news === undefined) {
      return;
    } else if (news.notified.some(({ id }) => !this.#isEarlier(id)) || news.stopped.some((id) => this.#ownTasks.has(id))) {
      this.#elsewhere = false;
    } else if (news.notified.length > 0 && entry.type === "user" && this.#replied) {
      this.#elsewhere = true;
    }
  }

  #isEarlier(id: string): boolean {
    return this.#elsewhereTasks.has(id) || this.#tasks.startedBefore(id, this.#turnFrom);
  }
}

/** A row nothing is read from any more. It holds its place, so that the rows after it keep their index. */
const BLANK: TranscriptEntry = Object.freeze({});

/**
 * A session's transcript as a turn is judged from it, taking each entry once.
 *
 * What is asked about the whole session — its spend, the model and effort it
 * serves, its background tasks, the worktrees it entered — is folded in as
 * each entry arrives. What is asked about a turn is read from `rows`: one row
 * for each entry, holding only what the readers in this module use, so a tool
 * result or a tool's input is not held. A row an ended turn has left behind is
 * blanked by `letGo`. What remains for good is small beside the
 * transcript: a place in a list for each row, an id and a few counts for
 * each API call, and each background task's id.
 */
export class TranscriptDigest {
  readonly rows: TranscriptEntry[] = [];
  /** The compactions of the session's conversation, oldest first. */
  readonly compactions: TranscriptCompaction[] = [];
  #letGoBefore: number;
  #usage = new CallUsage();
  #tasks = new BackgroundTasks();
  /** What the rows still held say of background tasks, by row. */
  #taskNews = new Map<number, TaskNews>();
  #replies: TurnReplies | null = null;
  #worktrees: Array<{ path: string; branch: string | null }> = [];
  #version: string | null = null;
  #model: string | null = null;
  #effort: string | null = null;
  #lastAssistantRow = -1;
  #contextRow = -1;

  /** Rows before `letGoBefore` are taken as already let go (`letGo`). */
  constructor(entries: Iterable<TranscriptEntry> = [], letGoBefore = 0) {
    this.#letGoBefore = letGoBefore;
    for (const entry of entries) this.add(entry);
  }

  add(entry: TranscriptEntry): void {
    const at = this.rows.length;
    const held = at >= this.#letGoBefore;
    this.rows.push(held ? keptOf(entry) : BLANK);
    const news = this.#tasks.add(entry, at);
    if (news !== null && held) this.#taskNews.set(at, news);
    if (typeof entry.version === "string") this.#version = entry.version;
    this.#noteWorktree(entry);
    if (entry.type === "system" && entry.subtype === "compact_boundary") {
      const { trigger, preTokens } = asRecord(entry.compactMetadata) ?? {};
      this.compactions.push({
        row: at,
        ...(trigger === "manual" || trigger === "auto" ? { trigger: trigger === "manual" ? "requested" : "automatic" } : {}),
        tokensBefore: isTokenCount(preTokens) ? preTokens : this.contextTokens
      });
      this.#usage.contextReplaced();
    }
    if (entry.type !== "assistant") return;
    this.#lastAssistantRow = at;
    this.#model = resolvedModelSince([entry]) ?? this.#model;
    this.#effort = effortSince([entry]) ?? this.#effort;
    const previous = this.#usage.latest;
    this.#usage.add(entry.message ?? {});
    if (this.#usage.latest !== previous) this.#contextRow = at;
  }

  /** Lets go of the rows before `row`, which no turn still to be judged reads. */
  letGo(row: number): void {
    for (let at = this.#letGoBefore; at < Math.min(row, this.rows.length); at += 1) {
      this.rows[at] = BLANK;
      this.#taskNews.delete(at);
    }
    this.#letGoBefore = Math.max(this.#letGoBefore, row);
    this.#replies = null;
  }

  /** The Claude Code version the latest entry to name one was written by. */
  get version(): string | null {
    return this.#version;
  }

  /** The model the session last reported serving (`resolvedModelSince`). */
  get model(): string | null {
    return this.#model;
  }

  /** The effort the session last reported serving (`effortSince`). */
  get effort(): string | null {
    return this.#effort;
  }

  /** The session's whole token usage (`CallUsage`). */
  get usage(): TokenUsageBreakdown {
    return this.#usage.total;
  }

  /**
   * How many tokens the session's last model call read and wrote: what its
   * context then held. Null before one tells, and from a compaction until
   * the next call: Claude Code's own count of what a compaction left covers
   * the summary and none of what is sent beside it.
   */
  get contextTokens(): number | null {
    return this.#usage.latest?.totalTokens ?? null;
  }

  /** Which transcript row last measured the context, even when successive calls used the same number of tokens. */
  get contextRow(): number {
    return this.#contextRow;
  }

  /** The background tasks whose ending has not yet reached the model (`BackgroundTasks`). */
  get outstandingTasks(): BackgroundTask[] {
    return this.#tasks.outstanding;
  }

  /**
   * Worktrees the session entered, including ones it later left. The history
   * spans turns so a held session keeps its placement evidence even when its
   * current turn did not enter the tree.
   */
  get enteredWorktrees(): Array<{ path: string; branch: string | null }> {
    return this.#worktrees.map((worktree) => ({ ...worktree }));
  }

  /** The row of the last assistant entry, or -1 where there is none. */
  get lastAssistantRow(): number {
    return this.#lastAssistantRow;
  }

  /**
   * The rows without what the worker wrote about background tasks begun
   * before the turn that `turnFrom` opens (`TurnReplies`). Null, for a turn
   * whose prompt no session has taken, leaves every row as it is.
   */
  repliesTo(turnFrom: number | null, nudges: ReadonlySet<string>): TranscriptEntry[] {
    if (turnFrom === null) return this.rows;
    let replies = this.#replies;
    if (replies === null || !replies.answer(turnFrom, nudges)) {
      replies = new TurnReplies(turnFrom, nudges, this.#tasks, this.rows.slice(0, turnFrom));
      this.#replies = replies;
    }
    for (let at = replies.rows.length; at < this.rows.length; at += 1) {
      replies.add(this.rows[at] ?? BLANK, this.#taskNews.get(at));
    }
    return replies.rows;
  }

  /**
   * Read native state rows rather than tool requests or prose: a requested
   * move may fail. Repeated state snapshots name one visit; hook-created trees
   * may have no branch.
   */
  #noteWorktree(entry: TranscriptEntry): void {
    const state = entry.type === "worktree-state" ? asRecord(entry.worktreeSession) : null;
    if (typeof state?.worktreePath !== "string" || state.worktreePath.length === 0) return;
    const branch = typeof state.worktreeBranch === "string" && state.worktreeBranch.length > 0 ? state.worktreeBranch : null;
    if (!this.#worktrees.some((tree) => tree.path === state.worktreePath && tree.branch === branch)) {
      this.#worktrees.push({ path: state.worktreePath, branch });
    }
  }
}

/** What a digest keeps of an entry: the parts the readers of rows use, and none of what a tool was given or gave back. */
function keptOf(entry: TranscriptEntry): TranscriptEntry {
  switch (entry.type) {
    case "assistant":
      return {
        type: entry.type,
        ...(entry.effort === undefined ? {} : { effort: entry.effort }),
        ...(entry.isApiErrorMessage === undefined ? {} : {
          isApiErrorMessage: entry.isApiErrorMessage, apiErrorStatus: entry.apiErrorStatus,
          apiErrorType: entry.apiErrorType, error: entry.error
        }),
        message: {
          id: entry.message?.id, model: entry.message?.model, stop_reason: entry.message?.stop_reason,
          content: keptBlocks(entry.message?.content, (block) =>
            block.type === "text" ? { type: block.type, text: block.text } : { type: block.type })
        }
      };
    case "user": {
      const { content } = entry.message ?? {};
      const message = { content: typeof content !== "string"
        ? keptBlocks(content, (block) => block.type === "text" && isInterruption(block.text) ? { type: block.type, text: block.text } : { type: block.type })
        : submittedUserText(entry) !== null || content.startsWith(COMMAND_NAME_ROW) || COMMAND_OUTPUT_ROW.test(content) ? content : "" };
      return {
        type: entry.type, message,
        ...(entry.isMeta === undefined ? {} : { isMeta: entry.isMeta }),
        ...(entry.isCompactSummary === undefined ? {} : { isCompactSummary: entry.isCompactSummary }),
        ...(entry.origin === undefined ? {} : { origin: entry.origin })
      };
    }
    case "attachment":
      return submittedUserText(entry) === null ? BLANK : { type: entry.type, attachment: entry.attachment };
    case "queue-operation":
      return { type: entry.type, operation: entry.operation, content: entry.content, reason: entry.reason };
    case "system":
      return typeof entry.content === "string" && (entry.content.startsWith(UNKNOWN_COMMAND_ROW) || entry.content.startsWith(COMMAND_NAME_ROW) || COMMAND_OUTPUT_ROW.test(entry.content))
        ? { type: entry.type, content: entry.content } : BLANK;
    default:
      return BLANK;
  }
}

function keptBlocks(content: unknown, keep: (block: Record<string, unknown>) => Record<string, unknown>): unknown {
  return Array.isArray(content) ? content.map((block: unknown) => keep(asRecord(block) ?? {})) : content;
}

/** The tools whose call can background work: Bash with `run_in_background`, and Monitor always. */
const BACKGROUNDING_TOOLS: Record<string, (input: Record<string, unknown> | null) => boolean> = {
  Bash: (input) => input?.run_in_background === true,
  Monitor: () => true
};
/** The tool whose successful call ends a task the model started (`task_id` in its input, the id echoed in its result). */
const STOPPING_TOOL = "TaskStop";
/** Every tool whose result can tell of a background task: those that start one (`BACKGROUND_TASK_STARTS`), and the one that ends one. */
const TASK_TOOLS: ReadonlySet<string> = new Set([...Object.keys(BACKGROUNDING_TOOLS), "Workflow", STOPPING_TOOL]);

/** A tool call as `BackgroundTasks` needs it: which tool, whether it asked to background work, whether it stops a task, and how to describe what it started. */
interface ToolCall {
  id: string;
  tool: string;
  description: string;
  backgrounds: boolean;
  stops: boolean;
}

/** The calls a message makes whose result can tell of a background task. */
function taskCalls(content: unknown): ToolCall[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const calls: ToolCall[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (record?.type !== "tool_use" || typeof record.id !== "string" || typeof record.name !== "string" || !TASK_TOOLS.has(record.name)) {
      continue;
    }
    const input = asRecord(record.input);
    const backgrounds = BACKGROUNDING_TOOLS[record.name]?.(input) ?? false;
    const stops = record.name === STOPPING_TOOL;
    const description =
      typeof input?.description === "string" && input.description.length > 0
        ? input.description
        : typeof input?.command === "string" && input.command.length > 0
          ? ownText(input.command.slice(0, 200))
          : record.name;
    calls.push({ id: record.id, tool: record.name, description, backgrounds, stops });
  }
  return calls;
}

/** What a call that can tell of a background task got back. */
interface ToolResult {
  call: ToolCall;
  text: string;
}

/**
 * The results a row gave the model for any of `calls`. Only a `user` row gives
 * any: Claude Code also writes request bodies (`api-request-blob`), which
 * repeat results from earlier in the session and would start an ended task
 * again.
 */
function toolResults(entry: TranscriptEntry, calls: ReadonlyMap<string, ToolCall>): ToolResult[] {
  const content = entry.message?.content;
  if (entry.type !== "user" || !Array.isArray(content)) {
    return [];
  }
  const results: ToolResult[] = [];
  for (const block of content) {
    const record = asRecord(block);
    const call = record?.type === "tool_result" && typeof record.tool_use_id === "string" ? calls.get(record.tool_use_id) : undefined;
    if (call !== undefined) results.push({ call, text: blockText(record?.content) });
  }
  return results;
}

/**
 * The task notifications this row delivered to the model, each with whether
 * it reports its task ended. A delivery is a `user` row carrying the block
 * (the session was idle when the task ended) or an `attachment` row of type
 * `queued_command` carrying it as its prompt (the notification was absorbed
 * into a turn already in flight; Claude Code marks the matching queue row
 * `remove`, `reason: "absorbed_mid_turn"`). A `queue-operation` row is
 * bookkeeping about the queue, never a delivery, whatever block it carries.
 */
function deliveredNotifications(entry: TranscriptEntry): Array<{ id: string; ended: boolean }> {
  let texts: string[];
  if (entry.type === "user") {
    texts = messageTexts(entry.message?.content);
  } else if (entry.type === "attachment") {
    const attachment = asRecord(entry.attachment);
    texts = attachment?.type === "queued_command" && typeof attachment.prompt === "string" ? [attachment.prompt] : [];
  } else {
    return [];
  }
  const notifications: Array<{ id: string; ended: boolean }> = [];
  for (const text of texts) {
    for (const block of text.matchAll(TASK_NOTIFICATION_BLOCK)) {
      const body = block[1] ?? "";
      const id = TASK_NOTIFICATION_ID.exec(body)?.[1];
      if (id !== undefined) {
        notifications.push({ id: ownText(id), ended: notificationEnded(body) });
      }
    }
  }
  return notifications;
}

/** Whether a notification reports its task ended: by status where it carries one (a command; a Monitor whose source ended), else by the Monitor's own notice. */
function notificationEnded(body: string): boolean {
  const status = TASK_NOTIFICATION_STATUS.exec(body)?.[1]?.trim();
  if (status !== undefined) {
    return TASK_ENDED_STATUSES.has(status);
  }
  return MONITOR_OWN_NOTICE.test(TASK_NOTIFICATION_EVENT.exec(body)?.[1] ?? "");
}

/** A copy of a piece cut from a longer text. The engine's own slice of a string keeps the whole of it in memory. */
function ownText(piece: string): string {
  return Buffer.from(piece, "utf16le").toString("utf16le");
}

/** Every text a message carries: its string content, or its text blocks. */
function messageTexts(content: unknown): string[] {
  if (typeof content === "string") {
    return [content];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  const texts: string[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (record?.type === "text" && typeof record.text === "string") {
      texts.push(record.text);
    }
  }
  return texts;
}

/** A tool result's content: a string, or text blocks joined. */
function blockText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => {
      const record = asRecord(block);
      return record?.type === "text" && typeof record.text === "string" ? record.text : "";
    })
    .join("\n");
}

/** One line's entry, or null for a blank or garbled line. */
export function parseTranscriptLine(line: string): TranscriptEntry | null {
  if (line.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(line) as unknown;
    return asRecord(parsed) === null ? null : (parsed as TranscriptEntry);
  } catch {
    return null;
  }
}

/** Join the text blocks of an assistant message; tolerate a bare-string content. */
function textFromContent(content: unknown): string | null {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return null;
  }

  const parts: string[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (record?.type === "text" && typeof record.text === "string") {
      parts.push(record.text);
    }
  }
  return parts.length > 0 ? parts.join("") : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function zeroUsage(): TokenUsageBreakdown {
  return {
    cachedInputTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0
  };
}
