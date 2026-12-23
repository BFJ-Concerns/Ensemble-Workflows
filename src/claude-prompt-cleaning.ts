/**
 * Claude Code cleans every prompt it is given of characters that do not
 * show, whichever way the prompt reaches a background session (the prompt
 * editor, typing, a paste, the launch argument or standard input; measured
 * on 2.1.308 and 2.1.357). Which characters it takes depends on their
 * neighbours and on its version: 2.1.357 keeps the zero-width space between
 * Khmer letters and the joiner inside an emoji, and takes both elsewhere.
 * So nothing here predicts what a version removes. It compares the text
 * that was sent with the text Claude Code made of it.
 */

/** Characters that do not show, or show only as space: format, control, unassigned, private and lone surrogate ones among them. */
const UNSEEN = String.raw`[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]`;
/** A line's ordinary ends and tabs are left alone. */
const UNSEEN_IN_TEXT = new RegExp(String.raw`(?!\t|\n|\r\n)${UNSEEN}`, "u");
const UNSEEN_CHARACTER = new RegExp(`^${UNSEEN}$`, "u");
/** The control characters and separators Claude Code turns into a line feed. */
const LINE_BREAKS: ReadonlySet<string> = new Set(["\r", "\v", "\f", "\u0085", "\u2028", "\u2029"]);

const NAMES: ReadonlyMap<string, string> = new Map([
  ["\0", "null"],
  ["\u0007", "bell"],
  ["\b", "backspace"],
  ["\v", "vertical tab"],
  ["\f", "form feed"],
  ["\r", "carriage return"],
  ["\u001b", "escape"],
  ["\u007f", "delete"],
  ["\u0085", "next line"],
  ["\u00ad", "soft hyphen"],
  ["\u200b", "zero-width space"],
  ["\u200c", "zero-width non-joiner"],
  ["\u200d", "zero-width joiner"],
  ["\u200e", "left-to-right mark"],
  ["\u200f", "right-to-left mark"],
  ["\u2028", "line separator"],
  ["\u2029", "paragraph separator"],
  ["\u202a", "left-to-right embedding"],
  ["\u202b", "right-to-left embedding"],
  ["\u202c", "pop directional formatting"],
  ["\u202d", "left-to-right override"],
  ["\u202e", "right-to-left override"],
  ["\u2060", "word joiner"],
  ["\ufe0f", "variation selector-16"],
  ["\ufeff", "zero-width no-break space, or byte-order mark"]
]);

/** One character of a sent text that did not arrive. */
export interface CleanedCharacter {
  /** Its index in the sent text, in UTF-16 units. */
  at: number;
  character: string;
  /** Whether a line feed arrived in its place. */
  becameLineFeed: boolean;
}

/** Whether a text holds any character Claude Code might take out, on any version: true says only that it is worth looking. */
export function holdsUnseenCharacter(text: string): boolean {
  return UNSEEN_IN_TEXT.test(text);
}

/**
 * The characters whose removal accounts for the whole difference between
 * `sent` and `received`, or null when the texts are equal or differ in any
 * other way. Claude Code trims the ends of what it has cleaned, so space
 * that a removed character kept off an end may be missing too. It also
 * turns every CRLF of a text it cleans into a line feed, and leaves them
 * alone in a text with nothing to clean (2.1.308 and 2.1.357), so their
 * carriage returns are listed only where nothing else is missing.
 */
export function cleanedCharacters(sent: string, received: string): CleanedCharacter[] | null {
  const cleaned: CleanedCharacter[] = [];
  const lineEnds: CleanedCharacter[] = [];
  let arrived = 0;
  for (let at = 0; at < sent.length;) {
    const character = String.fromCodePoint(sent.codePointAt(at) ?? 0);
    if (received.startsWith(character, arrived)) {
      arrived += character.length;
    } else if (UNSEEN_CHARACTER.test(character) && character !== "\n" && character !== "\t") {
      const endsLine = character === "\r" && sent[at + 1] === "\n";
      const becameLineFeed = LINE_BREAKS.has(character) && !endsLine && received[arrived] === "\n";
      if (becameLineFeed) arrived += 1;
      (endsLine ? lineEnds : cleaned).push({ at, character, becameLineFeed });
    } else if (character.trim() !== "" || (arrived !== 0 && arrived !== received.length)) {
      return null;
    }
    at += character.length;
  }
  if (arrived !== received.length) return null;
  const missing = cleaned.length > 0 ? cleaned : lineEnds;
  return missing.length > 0 ? missing : null;
}

/**
 * The failure account for a message Claude Code cleaned, or null when
 * cleaning does not explain what became of it. It names the first character
 * taken and where it sits in `prompt`, the caller's own text within the
 * message, or in the message where Ensemble's additions hold it.
 */
export function cleanedPromptAccount(
  message: { what: string; sent: string; received: string; prompt: string }
): string | null {
  const cleaned = cleanedCharacters(message.sent, message.received);
  const first = cleaned?.[0];
  if (cleaned === null || first === undefined) return null;
  const promptAt = promptHolding(message.sent, message.prompt, first.at);
  const place = promptAt === null
    ? `${lineAndColumn(message.sent, first.at)} of the message Ensemble sent, outside the prompt itself`
    : `${lineAndColumn(message.prompt, first.at - promptAt)} of the prompt`;
  const others = cleaned.length - 1;
  return `${message.what} holds ${characterName(first.character)} at ${place}, and Claude Code ` +
    `${first.becameLineFeed ? "turned it into a line feed" : "removed it"} instead of giving it to the worker` +
    (others === 0 ? "" : ` (the first of ${cleaned.length} characters it took out)`) +
    ". Ensemble does not alter a prompt to get it through, and a retry would meet the same cleaning. " +
    "Take the character out, write it as an escape, have the worker read the text from a file, or send the prompt to another engine";
}

/** `U+200B (zero-width space)`, or the code point alone for a character with no name here. */
function characterName(character: string): string {
  const code = `U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
  const name = NAMES.get(character);
  return name === undefined ? code : `${code} (${name})`;
}

/** Where the copy of `prompt` that covers index `at` starts in `message`, or null when none does. */
function promptHolding(message: string, prompt: string, at: number): number | null {
  if (prompt === "") return null;
  const start = message.lastIndexOf(prompt, at);
  return start !== -1 && at < start + prompt.length ? start : null;
}

/** A position as an editor shows it: lines and columns from 1, a column being one character. */
function lineAndColumn(text: string, at: number): string {
  const before = text.slice(0, at).split("\n");
  return `line ${before.length}, column ${[...(before.at(-1) ?? "")].length + 1}`;
}
