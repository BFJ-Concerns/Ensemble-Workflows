import { responseErrorNames } from "./credential-refusal.js";

/**
 * The names for an error that put the fault on the request itself, which
 * would meet the same answer again. A name for a refused account, such as
 * Google's `FAILED_PRECONDITION` for a region or a billing state it does not
 * serve, is not one: another target can answer that request.
 */
const REQUEST_FAULTS: ReadonlySet<string> = new Set([
  // Anthropic's error types, and Claude Code's own code.
  "invalid_request_error", "not_found_error", "request_too_large", "invalid_request",
  // OpenAI's error codes, which gateways copy.
  "model_not_found", "context_length_exceeded", "string_above_max_length", "invalid_value", "invalid_type",
  "unknown_parameter", "unsupported_parameter", "unsupported_value", "missing_required_parameter", "bad_request", "bad_request_error",
  // Google's status names, as agy gives them too.
  "invalid_argument", "out_of_range", "not_found"
].map(letters));

/** Whether a name, or a part of one such as `Error: Bad Request`, is a request fault's. */
function isRequestFault(name: string): boolean {
  return name.split(":").some((part) => REQUEST_FAULTS.has(letters(part)));
}

/** A name by its letters alone, since gateways write one name as `BAD_REQUEST`, `Bad Request` or `BadRequest`. */
function letters(name: string): string {
  return name.toLowerCase().replace(/[^a-z]/g, "");
}

/**
 * Whether a server error is named as the request's own fault: by a name the
 * engine gives it, or by one in the provider's response where the engine's
 * `message` passes that on whole. The message's words are not read, since a
 * gateway tells of its upstream's failure in the words a provider uses of a
 * request. A server error with no such name is the provider's, as Codex's
 * and opencode's are by their status alone.
 */
export function namesRequestFault(names: readonly (string | null)[], message: string): boolean {
  return [...names, ...responseErrorNames(message)].some((name) => name !== null && isRequestFault(name));
}
