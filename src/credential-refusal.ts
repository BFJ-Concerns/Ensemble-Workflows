import { QUOTATION, SENTENCE_END, saysOutright } from "./own-words.js";

/**
 * Whether a provider that answered with a status it also gives other
 * refusals says that the credential itself is refused. `messages` are the
 * engine's account of its words, and `codes` the names its response gives
 * the error.
 *
 * Only a sentence of the provider's own that opens with the refusal counts. A
 * good key can lack a permission, "token" is also a unit of text, and a
 * refusal can quote the prompt, so the same words count for nothing inside a
 * longer sentence or in quotation marks.
 */
export function refusesCredential(messages: readonly string[], codes: readonly unknown[] = []): boolean {
  return codes.some(isRefusalCode) || messages.some((message) => {
    const body = jsonIn(message);
    if (body === null) return saysRefused(message);
    return providerErrorCodes(body.text).some(isRefusalCode) || [body.before, ...providerMessages(body.value)].some(saysRefused);
  });
}

/**
 * Whether an engine says that a credential was missing or refused where no
 * status contradicts it. Its account can put the refusal anywhere in a
 * sentence (`OpenAI API key is missing. Pass it …`, `zcode run failed: HTTP
 * 401: Unauthorized`, `Invalid API key · Please run /login`), so the words
 * need not open one as they must for `refusesCredential`.
 */
export function reportsCredentialRefused(messages: readonly string[]): boolean {
  return messages.some((message) => saysOutright(message, REPORTED_REFUSAL));
}

/** A key that is missing a permission is not a missing key. */
const REPORTED_REFUSAL = new RegExp([
  String.raw`\b(?:HTTP(?: status)?|status(?: code)?)[: ]+401\b(?: Unauthorized)?`,
  String.raw`\b401 Unauthorized\b`,
  "Missing bearer or basic authentication",
  String.raw`\bAPI key is missing\b(?! (?:[\w-]+ ){0,4}(?:permission|scope|access|role|entitlement|privilege)s?\b)`,
  "invalid[_ -]api[_ -]key",
  "authentication[_ -](?:error|failed)"
].join("|"), "i");

function isRefusalCode(code: unknown): boolean {
  return typeof code === "string" && REFUSAL_CODE.test(code);
}

function saysRefused(text: string): boolean {
  return sentencesOf(text).some((sentence) => REFUSAL.test(sentence));
}

/**
 * The codes in a provider's error response: `error.code`, `error.type` and
 * `error.status` as OpenAI, Anthropic and Google write them, the same fields
 * where a gateway gives them unwrapped, or OAuth's bare `error`.
 */
export function providerErrorCodes(responseBody: unknown): string[] {
  const response = typeof responseBody === "string" ? errorResponse(parsed(responseBody)) : null;
  if (response === null) return [];
  return [...new Set([...namingFields(response), response.error].filter(isCode))];
}

/**
 * The names a provider's response gives its error, spelled as the provider
 * spells them (`Bad Request`), where the engine's `message` passes the
 * response on whole. A bare `error` can be the provider's message instead,
 * so it is a name only where it is written as a code.
 */
export function responseErrorNames(message: string): string[] {
  const response = errorResponse(jsonIn(message)?.value);
  if (response === null) return [];
  return [...namingFields(response).filter((name) => typeof name === "string"), ...[response.error].filter(isCode)];
}

/** The fields in which a response names its error, wrapped in `error` or not. */
function namingFields(response: Record<string, unknown>): unknown[] {
  const error = isRecord(response.error) ? response.error : response;
  return [error.code, error.type, error.status];
}

function isCode(value: unknown): value is string {
  return typeof value === "string" && /^[\w.-]{1,64}$/.test(value);
}

const REFUSAL_CODE = /^(?:(?:invalid|incorrect|expired|revoked|missing)[_-](?:api[_-]key|token|credentials?)|api[_-]key[_-](?:invalid|expired|revoked|disabled)|token[_-](?:expired|revoked)|authentication[_-](?:error|failed|required)|unauthenticated)$/i;

const REFUSAL = (() => {
  const credential = "(?:x-)?(?:api[ _-]?key|(?:access|auth|authentication|oauth|bearer|security)[ _-]token|credentials?)";
  // What a sentence may go on to say without making the refusal one of something else.
  const end = "(?=$|[.,:!(]|,? or )";
  const sent = "(?: (?:was |were )?(?:provided|supplied|given|sent|found))?(?: (?:in|from) (?:the |your )?(?:request|(?:authorization |request )?headers?))?";
  const refused = "(?:not valid|invalid|incorrect|expired|revoked|disabled|deactivated|missing|malformed|rejected|wrong|not recogni[sz]ed)";
  const determiner = "(?:(?:the|your|this|an?|provided|supplied|given|specified) )*";
  return new RegExp(`^(?:${[
    `(?:no|${determiner}(?:invalid|incorrect|expired|revoked|missing|malformed|wrong))(?: or (?:invalid|incorrect|expired|revoked|missing|malformed))? ` +
      `(?:(?!parameter|param|field|argument|property|prompt)[\\w-]+ )?${credential}${sent}${end}`,
    `${determiner}${credential}(?: (?:you )?(?:provided|supplied))?(?: (?:is|are|was|were|has|have)(?: been)?)? ${refused}${sent}(?: (?:on|at|since) .*)?${end}`,
    `${determiner}token (?:is |was |has |has been )?(?:expired|revoked)${end}`,
    // A bare "invalid token" can be a word of the prompt or the body, unless it is all that is said.
    `${determiner}invalid token(?: provided| supplied)?\\.?$`,
    `authentication (?:error|failed|required)${end}`,
    `missing (?:bearer|basic)(?: or (?:bearer|basic))? authentication${sent}${end}`,
    `(?:(?:unexpected |upstream (?:returned |answered )?)?(?:HTTP(?: status)?|status(?: code)?)[: ]+401(?: Unauthorized)?|401 Unauthorized)(?=$|[.:!(])`,
    `${REFUSAL_CODE.source.slice(1, -1)}(?=$|[.,:])`
  ].join("|")})`, "i");
})();

/** What stands before a provider's words: the engine's account of the failure, a status, the name of an error class. */
const LABEL = new RegExp("^(?:" + [
  "opencode was silent for \\d+ms after a promised retry: ",
  String.raw`Failed to authenticate\. `,
  String.raw`Reconnecting\.\.\. `,
  String.raw`\d+/\d+: `,
  String.raw`unexpected status \d{3}[^:]*: `,
  String.raw`(?:HTTP(?: status)?|status(?: code)?):? (?=\d{3}\b)`,
  String.raw`\d{3}:? `,
  String.raw`(?:(?:opencode|zcode) run|request) (?:failed|rejected)(?: \([^)]*\))?: `,
  String.raw`(?:API )?[\w.]*(?:error|exception|unauthorized|forbidden|denied|bad request|unauthenticated)(?: \(\w+\))?(?::| -) `
].join("|") + ")", "i");

/** The sentences of a provider's text, without what it quotes and what the engine put around it. */
function sentencesOf(text: string): string[] {
  return text
    .replace(/, url: \S+.*$/s, "")
    .replace(QUOTATION, "\"\"")
    .split(SENTENCE_END)
    .flatMap((sentence) => withoutLabels(sentence.trim().replace(/;$/, "")));
}

/** The text with each of its labels taken off in turn, since the last one can be the provider's own (`authentication_error: …`). */
function withoutLabels(text: string): string[] {
  const readings = [text];
  for (let rest = text; LABEL.test(rest); readings.push(rest)) rest = rest.replace(LABEL, "");
  return readings;
}

/**
 * The provider's response where the engine passed it on whole, and the text
 * before it. JSON that follows words of the provider's own is something it
 * quotes, such as the prompt, and is left in the text.
 */
function jsonIn(message: string): { text: string; value: unknown; before: string } | null {
  const start = message.search(/[{[]/);
  if (start === -1 || withoutLabels(`${message.slice(0, start)}{`).at(-1) !== "{") return null;
  const text = message.slice(start, Math.max(message.lastIndexOf("}"), message.lastIndexOf("]")) + 1);
  const value = parsed(text);
  return value === undefined ? null : { text, value, before: message.slice(0, start) };
}

function providerMessages(value: unknown): string[] {
  const response = errorResponse(value);
  if (response === null) return [];
  const error = isRecord(response.error) ? response.error : response;
  return [error.message, response.error_description, response.error, response.detail].filter((text) => typeof text === "string");
}

/** Google's endpoints can answer with a list of one. */
function errorResponse(body: unknown): Record<string, unknown> | null {
  const response: unknown = Array.isArray(body) ? body[0] : body;
  return isRecord(response) ? response : null;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
