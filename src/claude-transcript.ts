import { readFile } from "node:fs/promises";

import { cleanedCharacters } from "./claude-prompt-cleaning.js";
import { ClaudeTranscriptError } from "./errors.js";
import { addUsage, tellsMoreUsage, TokenCountReader } from "./usage-summary.js";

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
   * by `submittedUserText` and `outstandingBackgroundTasks`.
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

export interface TranscriptFile {
  path: string;
  text: string;
  entries: TranscriptEntry[];
}

interface TranscriptMessage {
  role?: string;
  /**
   * The API message id (`msg_…`). Claude Code writes one API call's reply
   * as several transcript rows — a `thinking` row, a `text` row, a
   * `tool_use` row — each carrying the whole message's `usage`, so the id
   * is what identifies one call across its rows. Read by `usageSince`.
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
    message.content.some((block: unknown) => {
      const text = asRecord(block)?.text;
      return typeof text === "string" && text.startsWith("[Request interrupted by user");
    }));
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
    if (entry?.type === "system" && (content === `Unknown command: ${command}` || content.startsWith(`Unknown command: ${command}. `))) {
      return "unknown";
    }
    if ((entry?.type === "system" || entry?.type === "user") && content.startsWith(`<command-name>${command}</command-name>`)) {
      return "built-in";
    }
  }
  return null;
}

/** Parse a whole transcript file's text into entries, skipping blank/garbled lines. */
export function parseTranscriptText(text: string): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) {
      continue;
    }
    const entry = parseLine(line);
    if (entry !== null) {
      entries.push(entry);
    }
  }
  return entries;
}

/**
 * Worktrees the session entered, including ones it later left. Read native
 * state rows rather than tool requests or prose: a requested move may fail.
 * Repeated state snapshots name one visit; hook-created trees may have no
 * branch. The history spans turns so a held session keeps its placement
 * evidence even when its current turn did not enter the tree.
 */
export function enteredWorktrees(entries: TranscriptEntry[]): Array<{ path: string; branch: string | null }> {
  const worktrees: Array<{ path: string; branch: string | null }> = [];
  for (const entry of entries) {
    if (entry.type !== "worktree-state" || entry.worktreeSession === null ||
      typeof entry.worktreeSession !== "object" || Array.isArray(entry.worktreeSession)) continue;
    const state = entry.worktreeSession as Record<string, unknown>;
    if (typeof state.worktreePath !== "string" || state.worktreePath.length === 0) continue;
    const branch = typeof state.worktreeBranch === "string" && state.worktreeBranch.length > 0 ? state.worktreeBranch : null;
    if (!worktrees.some((tree) => tree.path === state.worktreePath && tree.branch === branch)) {
      worktrees.push({ path: state.worktreePath, branch });
    }
  }
  return worktrees;
}

/** Read and parse a transcript file. Missing/unreadable file → a worker error. */
export async function readTranscript(path: string): Promise<TranscriptEntry[]> {
  return (await readTranscriptFile(path)).entries;
}

/** Read a transcript with its raw JSONL text, used by the durable archive. */
export async function readTranscriptFile(path: string): Promise<TranscriptFile> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new ClaudeTranscriptError(`could not read Claude transcript at ${path}`, { cause: error });
  }
  return { path, text, entries: parseTranscriptText(text) };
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
 * The turn's token usage, counted once per API call over the assistant
 * entries at or after `fromIndex`.
 *
 * Claude Code persists one API call's reply as several rows — a `thinking`
 * row, a `text` row, a `tool_use` row — and every row repeats the call's
 * full `usage` (measured 2026-09-28 on Claude Code 2.1.283: three rows,
 * one `message.id`, identical usage on each). A row is therefore not a
 * call: the rows sharing a `message.id` are one call, counted once. Every
 * figure is then summed across the turn's distinct calls — output, and the
 * input and cache sides alike — because each call is billed its own input
 * (a two-call tool turn pays two contexts, not the last one). Rows with no
 * id (an older build) count as one call each.
 *
 * A `message.id` already seen before `fromIndex` belongs to an earlier turn
 * of the same session and is never counted again, so a held session's later
 * turn attributes only the calls it made. Claude does not report a separate
 * reasoning measurement, so the optional field stays absent and thinking
 * rides `outputTokens`. A call whose usage is missing or unreadable is counted
 * as `unreadable`. Returns all-zero when there is no call.
 */
export function usageSince(entries: TranscriptEntry[], fromIndex = 0): TokenUsageBreakdown {
  const start = Math.max(0, fromIndex);
  const counted = new Set<string>();
  for (let index = 0; index < Math.min(start, entries.length); index += 1) {
    const id = entries[index]?.type === "assistant" ? entries[index]?.message?.id : undefined;
    if (typeof id === "string") {
      counted.add(id);
    }
  }

  const calls = new Map<string | number, TokenUsageBreakdown>();
  for (let index = start; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry === undefined || entry.type !== "assistant") {
      continue;
    }
    const { id, usage, model } = entry.message ?? {};
    // A reply Claude Code composed itself was no call, so it has no spend to tell.
    if ((typeof id === "string" && counted.has(id)) || (usage === undefined && model === SYNTHETIC_MODEL_PLACEHOLDER)) {
      continue;
    }
    const call = typeof id === "string" ? id : index;
    const told = callUsage(usage);
    // Another row of the call can tell what the first did not.
    if (tellsMoreUsage(told, calls.get(call) ?? null)) calls.set(call, told);
  }

  let total: TokenUsageBreakdown | null = null;
  for (const call of calls.values()) total = addUsage(total, call);
  return total ?? zeroUsage();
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

/**
 * The background tasks the session started, in whichever turn, whose ending
 * has not yet reached the model — the evidence that a turn ending in
 * `end_turn` is an interim message, not the answer, or that the session has
 * more to write about an earlier turn's work.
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
export function outstandingBackgroundTasks(entries: TranscriptEntry[]): BackgroundTask[] {
  const toolCalls = new Map<string, ToolCall>();
  const outstanding = new Map<string, BackgroundTask>();
  // Tasks whose ending has reached the model — delivered, or reported by its
  // own TaskStop — but is not yet answered: they leave the outstanding set
  // at the next assistant entry, the model's reply.
  const notified = new Set<string>();
  for (const entry of entries) {
    if (entry.type === "assistant") {
      for (const id of notified) {
        outstanding.delete(id);
      }
      notified.clear();
      for (const call of toolUseBlocks(entry.message?.content)) {
        toolCalls.set(call.id, call);
      }
      continue;
    }
    for (const task of startedTasks(entry, toolCalls)) {
      outstanding.set(task.id, task);
    }
    for (const id of stoppedTasks(entry, toolCalls)) {
      if (outstanding.has(id)) notified.add(id);
    }
    for (const notification of deliveredNotifications(entry)) {
      if (notification.ended && outstanding.has(notification.id)) {
        notified.add(notification.id);
      }
    }
  }
  return [...outstanding.values()];
}

/**
 * The tasks a row reports started. A start result must come from a call that
 * can produce it: a worker reading a file that quotes the phrase has started
 * nothing, and its `cat` must not hold the turn open.
 */
function startedTasks(entry: TranscriptEntry, toolCalls: ReadonlyMap<string, ToolCall>): BackgroundTask[] {
  const tasks: BackgroundTask[] = [];
  for (const result of toolResults(entry)) {
    const call = toolCalls.get(result.toolUseId);
    if (call === undefined) continue;
    for (const start of BACKGROUND_TASK_STARTS) {
      const id = start.from(call) ? start.pattern.exec(result.text)?.[1] : undefined;
      if (id !== undefined) tasks.push({ id, description: call.description });
    }
  }
  return tasks;
}

/**
 * The tasks a row reports the model stopped. Only TaskStop's own result ends
 * a task: the success line quoted by any other tool's result — a `cat` of
 * this file — ends nothing.
 */
function stoppedTasks(entry: TranscriptEntry, toolCalls: ReadonlyMap<string, ToolCall>): string[] {
  return toolResults(entry).flatMap(({ toolUseId, text }) => {
    const stopped = toolCalls.get(toolUseId)?.stops === true ? TASK_STOP_RESULT.exec(text)?.[1] : undefined;
    return stopped === undefined ? [] : [stopped];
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
export function repliesToTurn(entries: TranscriptEntry[], turnFrom: number, nudges: ReadonlySet<string>): TranscriptEntry[] {
  const toolCalls = new Map<string, ToolCall>();
  const earlierTasks = new Set<string>();
  const ownTasks = new Set<string>();
  let replied = false;
  let elsewhere = false;
  return entries.map((entry, index) => {
    if (entry.type === "assistant") {
      for (const call of toolUseBlocks(entry.message?.content)) toolCalls.set(call.id, call);
      if (elsewhere) return {};
      if (index >= turnFrom) replied = turnComplete([entry]);
      return entry;
    }
    const tasksHere = index < turnFrom || elsewhere ? earlierTasks : ownTasks;
    for (const task of startedTasks(entry, toolCalls)) tasksHere.add(task.id);
    const notifications = deliveredNotifications(entry);
    const submitted = submittedUserText(entry);
    if (submitted !== null && !nudges.has(submitted)) {
      replied = false;
      elsewhere = false;
    } else if (notifications.some(({ id }) => !earlierTasks.has(id)) || stoppedTasks(entry, toolCalls).some((id) => ownTasks.has(id))) {
      elsewhere = false;
    } else if (notifications.length > 0 && entry.type === "user" && replied) {
      elsewhere = true;
    }
    return entry;
  });
}

/** The tools whose call can background work: Bash with `run_in_background`, and Monitor always. */
const BACKGROUNDING_TOOLS: Record<string, (input: Record<string, unknown> | null) => boolean> = {
  Bash: (input) => input?.run_in_background === true,
  Monitor: () => true
};
/** The tool whose successful call ends a task the model started (`task_id` in its input, the id echoed in its result). */
const STOPPING_TOOL = "TaskStop";

/** A tool call as the outstanding-task reader needs it: which tool, whether it asked to background work, whether it stops a task, and how to describe what it started. */
interface ToolCall {
  id: string;
  tool: string | null;
  description: string;
  backgrounds: boolean;
  stops: boolean;
}

function toolUseBlocks(content: unknown): ToolCall[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const calls: ToolCall[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (record?.type !== "tool_use" || typeof record.id !== "string") {
      continue;
    }
    const input = asRecord(record.input);
    const backgrounds = typeof record.name === "string" && (BACKGROUNDING_TOOLS[record.name]?.(input) ?? false);
    const stops = record.name === STOPPING_TOOL;
    const description =
      typeof input?.description === "string" && input.description.length > 0
        ? input.description
        : typeof input?.command === "string" && input.command.length > 0
          ? input.command.slice(0, 200)
          : typeof record.name === "string"
            ? record.name
            : "background task";
    calls.push({ id: record.id, tool: typeof record.name === "string" ? record.name : null, description, backgrounds, stops });
  }
  return calls;
}

/**
 * The tool results a row gave the model. Only a `user` row gives any: Claude
 * Code also writes request bodies (`api-request-blob`), which repeat results
 * from earlier in the session and would start an ended task again.
 */
function toolResults(entry: TranscriptEntry): Array<{ toolUseId: string; text: string }> {
  const content = entry.message?.content;
  if (entry.type !== "user" || !Array.isArray(content)) {
    return [];
  }
  const results: Array<{ toolUseId: string; text: string }> = [];
  for (const block of content) {
    const record = asRecord(block);
    if (record?.type !== "tool_result" || typeof record.tool_use_id !== "string") {
      continue;
    }
    results.push({ toolUseId: record.tool_use_id, text: blockText(record.content) });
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
        notifications.push({ id, ended: notificationEnded(body) });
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

function parseLine(line: string): TranscriptEntry | null {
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
