/**
 * A quotation in an engine's or a provider's text. One whose end was cut off
 * runs to the end of the text, and an apostrophe inside a word opens none.
 */
export const QUOTATION = /"(?:[^"\\]|\\.)*(?:"|$)|`[^`]*(?:`|$)|“[^”]*(?:”|$)|(?<!\w)'[^']*'(?!\w)/gs;

/** Where one sentence of such a text ends and the next begins. */
export const SENTENCE_END = /(?<=[.!?;])\s+|\n+/;

/** What a refusal can be about, or can cite: the text a worker was sent. */
const SENT_TEXT = "(?:prompts?|contents?(?![- ]type)|instructions?|(?:the|your) (?:input|message|text|document))";

/** Words that make what follows them a mention: `Prompt rejected: …`, `Your prompt mentions …`. */
const INTRODUCES_MENTION = new RegExp(
  `\\b${SENT_TEXT}\\b[^:]*\\b(?:refused|rejected|blocked|flagged|denied|mentions?|contains?|holds?|includes?|quotes?|reads?|says?)\\b|` +
  `\\b(?:refused|rejected|blocked|flagged|denied) (?:(?:the|your|this|a) (?:user )?)?${SENT_TEXT}\\b|` +
  "\\b(?:mentions?|mentioned|quotes?|quoted|printed|wrote)\\b", "i");

/** Words that make what they follow a mention: `… appears in your prompt`. */
const PLACES_MENTION = new RegExp(
  `^\\W*(?:(?:is|was|appears?|appeared|found|mentioned|quoted) )*(?:in|within|from) (?:(?:the|your|this|a) (?:user )?)?${SENT_TEXT}\\b`, "i");

/** The fields in which a response names or explains its error. */
const ERROR_FIELDS: ReadonlySet<string> = new Set([
  "message", "msg", "error", "errors", "error_description", "detail", "details", "title", "code", "type", "status"
]);

/** The fields that hold more of the error's own account. Any other, such as `input`, can hold the request itself. */
const ERROR_HOLDERS: ReadonlySet<string> = new Set(["error", "errors", "detail", "details", "cause", "data", "response"]);

/** A string with the colon that makes it a field's name, or a bracket. */
const RESPONSE_TOKEN = /("(?:[^"\\]|\\.)*(?:"|$)|'(?:[^'\\]|\\.)*(?:'|$))(\s*:)?|[{}[\],]/gs;

/**
 * What a response, JSON or a gateway's print of one, says in its error's
 * fields. It is read token by token and not parsed, since an engine can pass
 * a response on cut short or inside words of its own.
 */
function errorFieldsOf(response: string): string[] {
  const values: string[] = [];
  // Each open object or list: the field it is under, and whether it is part of the error's account.
  const open: { list: string | null; counts: boolean }[] = [];
  let field: string | null = null;
  for (const [token, string, colon] of response.matchAll(RESPONSE_TOKEN)) {
    const within = open.at(-1);
    if (string !== undefined) {
      const value = unquoted(string);
      const name: string | null = field ?? within?.list ?? null;
      if (colon !== undefined) field = value;
      else if (within?.counts === true && name !== null && ERROR_FIELDS.has(name)) values.push(value);
    } else if (token === "{" || token === "[") {
      const under: string | null = field ?? within?.list ?? null;
      open.push({ list: token === "[" ? under : null, counts: within === undefined || (within.counts && (under === null || ERROR_HOLDERS.has(under))) });
      field = null;
    } else {
      if (token !== ",") open.pop();
      field = null;
    }
  }
  return values;
}

function unquoted(string: string): string {
  return string.replace(/^["']|["']$/g, "").replace(/\\n/g, "\n").replace(/\\(["'\\/])/g, "$1");
}

/**
 * Whether a text says what `pattern` matches in words of its own: in a
 * sentence of the engine's or the provider's, or in an error field of a
 * response it passes on. The same words count for nothing in quotation marks,
 * in what a response repeats of the request, or where the sentence speaks of the text a worker was sent.
 */
export function saysOutright(text: string, pattern: RegExp): boolean {
  // Blanked to the same length, so a place in one is the same place in the other.
  const blanked = text.replace(QUOTATION, (quotation) => "\"".repeat(quotation.length));
  if (blanked.split(SENTENCE_END).some((sentence) => saysIn(sentence, pattern))) return true;
  const response = blanked.indexOf("{");
  if (response === -1 || INTRODUCES_MENTION.test(blanked.slice(0, response))) return false;
  return errorFieldsOf(text.slice(response)).some((value) => saysOutright(value, pattern));
}

function saysIn(sentence: string, pattern: RegExp): boolean {
  const said = pattern.exec(sentence);
  return said !== null && !INTRODUCES_MENTION.test(sentence.slice(0, said.index)) &&
    !PLACES_MENTION.test(sentence.slice(said.index + said[0].length));
}
