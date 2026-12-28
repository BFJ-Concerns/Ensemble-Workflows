/**
 * The names for an error that put the fault on the request itself, which
 * would meet the same answer again. A name for a refused account, such as
 * Google's `FAILED_PRECONDITION` for a region or a billing state it does not
 * serve, is not one: another target can answer that request.
 */
const REQUEST_FAULTS = new Map([
  // Anthropic's error types, and Claude Code's own code.
  "invalid_request_error", "not_found_error", "request_too_large", "invalid_request",
  // OpenAI's error codes, which gateways copy.
  "model_not_found", "context_length_exceeded", "string_above_max_length", "invalid_value", "invalid_type",
  "unknown_parameter", "unsupported_parameter", "unsupported_value", "missing_required_parameter", "bad_request", "bad_request_error",
  // Google's status names, as agy gives them too.
  "invalid_argument", "out_of_range", "not_found"
].map((name) => [letters(name), name]));

/** Keep only the recognised name when a gateway adds a label such as "Error: Bad Request". */
export function requestFaultCode(name: string): string | undefined {
  for (const part of name.split(":")) {
    const code = REQUEST_FAULTS.get(letters(part));
    if (code) return code;
  }
  return undefined;
}

/** A name by its letters alone, since gateways write one name as `BAD_REQUEST`, `Bad Request` or `BadRequest`. */
function letters(name: string): string {
  return name.toLowerCase().replace(/[^a-z]/g, "");
}
