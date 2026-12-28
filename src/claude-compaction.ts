import { writeFile } from "node:fs/promises";
import path from "node:path";

import type { CompactionSettings } from "./compaction.js";

/**
 * How a held Claude session's compaction settings reach Claude Code: through
 * the settings file its dispatch is given (measured on Claude Code 2.1.358).
 */

/** The smallest window Claude Code takes for compaction. A smaller one is raised to this. */
const SMALLEST_WINDOW = 100_000;
/** What Claude Code keeps of the window for a reply. A percentage is taken of what this leaves. */
const REPLY_RESERVE = 20_000;
/** How far short of that remainder it compacts where no lower percentage is set. */
const TRIGGER_MARGIN = 13_000;

/** The longest text a hook's output adds to the instructions whole. */
const LONGEST_HOOK_OUTPUT = 10_000;

const PROMPT_FILE = "compaction-prompt.txt";
const PROMPT_READ_FILE = "compaction-prompt-read";

/** Claude Code caps the window at the model's own, so a threshold past what the model allows leaves it compacting where it would have. */
function thresholdVariables(atTokens: number): Record<string, string> {
  const window = Math.max(SMALLEST_WINDOW, atTokens + REPLY_RESERVE + TRIGGER_MARGIN);
  const percentage = window > SMALLEST_WINDOW ? 100 : atTokens / (SMALLEST_WINDOW - REPLY_RESERVE) * 100;
  return {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(window),
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(percentage),
    // The operator's own switches, which a session that asks for a threshold needs off.
    DISABLE_AUTO_COMPACT: "0",
    DISABLE_COMPACT: "0"
  };
}

/** Why Claude Code would not give a session's summaries `prompt`, or null where it can. */
export function claudePromptGap(prompt: string, lean: boolean): string | null {
  if (lean) return "Claude Code takes it from a hook, and a lean worker's Claude Code runs no hooks";
  return prompt.length > LONGEST_HOOK_OUTPUT
    ? `Claude Code takes it from a hook, of whose output it reads ${LONGEST_HOOK_OUTPUT} characters, and this prompt has ${prompt.length}` : null;
}

/** The parts of a dispatch's settings file that carry its compaction settings. */
export interface ClaudeCompactionOverlay {
  env: Record<string, string>;
  settings: Record<string, unknown>;
}

/**
 * Arranges `compaction` for the dispatch whose settings file is in
 * `directory`. Claude Code has no setting for a summary's instructions, but
 * adds what a `PreCompact` hook prints to its own, on the compactions it
 * makes by itself as on those it is asked for. The hook here prints the
 * prompt from its own file, and leaves another to show that it ran.
 */
export async function arrangeClaudeCompaction({ atTokens, prompt }: CompactionSettings, directory: string): Promise<ClaudeCompactionOverlay> {
  if (prompt !== undefined) await writeFile(path.join(directory, PROMPT_FILE), prompt, { mode: 0o600 });
  const file = (name: string): string => `'${path.join(directory, name).replaceAll("'", `'\\''`)}'`;
  return {
    env: atTokens === undefined ? {} : thresholdVariables(atTokens),
    settings: {
      ...(atTokens === undefined ? {} : { autoCompactEnabled: true }),
      ...(prompt === undefined ? {} : {
        hooks: { PreCompact: [{ hooks: [{ type: "command", command: `cat ${file(PROMPT_FILE)} && : > ${file(PROMPT_READ_FILE)}` }] }] }
      })
    }
  };
}

/** The file that is there once a compaction has been given the prompt. */
export function compactionPromptReadFile(directory: string): string {
  return path.join(directory, PROMPT_READ_FILE);
}
