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

/**
 * A field in which a response, JSON or a gateway's print of one, names or
 * explains its error. It is read by its form and not parsed, since an engine
 * can pass a response on cut short or inside words of its own.
 */
const ERROR_FIELD = /(["'])(?:message|msg|error|error_description|detail|title|code|type|status)\1\s*:\s*("(?:[^"\\]|\\.)*(?:"|$)|'(?:[^'\\]|\\.)*(?:'|$))/gs;

/**
 * Whether a text says what `pattern` matches in words of its own: in a
 * sentence of the engine's or the provider's, or in an error field of a
 * response it passes on. The same words count for nothing in quotation marks
 * or where the sentence speaks of the text a worker was sent.
 */
export function saysOutright(text: string, pattern: RegExp): boolean {
  // Blanked to the same length, so a place in one is the same place in the other.
  const unquoted = text.replace(QUOTATION, (quotation) => "\"".repeat(quotation.length));
  if (unquoted.split(SENTENCE_END).some((sentence) => saysIn(sentence, pattern))) return true;
  const response = unquoted.indexOf("{");
  if (response === -1 || INTRODUCES_MENTION.test(unquoted.slice(0, response))) return false;
  return [...text.slice(response).matchAll(ERROR_FIELD)].some(([, , value = ""]) =>
    saysOutright(value.replace(/^["']|["']$/g, "").replace(/\\n/g, "\n").replace(/\\(["'\\/])/g, "$1"), pattern));
}

function saysIn(sentence: string, pattern: RegExp): boolean {
  const said = pattern.exec(sentence);
  return said !== null && !INTRODUCES_MENTION.test(sentence.slice(0, said.index)) &&
    !PLACES_MENTION.test(sentence.slice(said.index + said[0].length));
}
