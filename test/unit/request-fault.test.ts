import assert from "node:assert/strict";
import test from "node:test";

import { blamesRequest } from "../../src/request-fault.js";

const BLAMED = {
  "names for the error": [
    "invalid_request", "invalid_request_error", "not_found_error", "model_not_found", "request_too_large", "context_length_exceeded",
    "INVALID_ARGUMENT", "unsupported_parameter"
  ],
  "the request as a whole": [
    "Invalid request: messages must be non-empty",
    "Bad request: temperature must be <= 1",
    "The request was malformed",
    "Request contains an invalid argument.",
    "Invalid JSON payload received. Unknown name \"tools\": Cannot find field.",
    "We could not parse the JSON body of your request.",
    "Failed to deserialize the JSON body into the target type"
  ],
  "one of its parameters": [
    "messages.0.content.0.text.text: Field required",
    "messages: at least one message is required",
    "system.0.text: text content blocks must be non-empty",
    "tools.3.custom.input_schema: JSON schema is invalid",
    "Invalid value at 'contents[0].parts[0]' (oneof)",
    "Missing required parameter: 'messages'.",
    "Unsupported value: 'temperature' does not support 0.2 with this model.",
    "Unrecognized request argument supplied: foo",
    "foo: Extra inputs are not permitted",
    "metadata.user_id: Input should be a valid string",
    "Invalid type for 'messages[0].content': expected a string, but got null instead.",
    "'messages' is a required property",
    "tool_choice: Input should be a valid dictionary",
    "tools: Tool names must be unique."
  ],
  "a bound": [
    "max_tokens: 0 is less than the minimum of 1",
    "temperature: 2 is greater than the maximum of 1",
    "top_p must be between 0 and 1",
    "'n' must be at least 1",
    "max_tokens must be greater than thinking.budget_tokens",
    "The prompt cannot be empty"
  ],
  "parts that may not go together, or must": [
    "temperature and top_p cannot both be specified for this model.",
    "`temperature` may only be set to 1 when thinking is enabled.",
    "tool_choice is incompatible with thinking",
    "Only one of max_tokens and max_completion_tokens may be given",
    "response_format and tools are mutually exclusive",
    "Please ensure that the number of function response parts is equal to the number of function call parts of the function call turn.",
    "Please ensure that function call turn comes immediately after a user turn or after a function response turn.",
    "An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'.",
    "messages with role 'tool' must be a response to a preceding message with 'tool_calls'."
  ],
  "its length": [
    "prompt is too long: 210000 tokens > 200000 maximum",
    "Request too large",
    "input length and `max_tokens` exceed context limit: 190000 + 32000 > 200000",
    "This model's maximum context length is 128000 tokens.",
    "The input token count (200001) exceeds the maximum number of tokens allowed (200000).",
    "max_tokens: 99999 > 64000, which is the maximum allowed number of output tokens",
    "Please reduce the length of the messages.",
    "image exceeds 5 MB maximum",
    "Request payload size exceeds the limit: 20971520 bytes."
  ],
  "what it asks for": [
    "The model `x` does not exist",
    "model not found: x",
    "models/x is not found for API version v1beta, or is not supported for generateContent",
    "unknown provider for model x",
    "This model does not support image input",
    "`tool_use` ids were found without `tool_result` blocks immediately after",
    "messages: roles must alternate between \"user\" and \"assistant\"",
    "Could not process image"
  ]
};

for (const [fault, wordings] of Object.entries(BLAMED)) {
  test(`a provider's words blame the request: ${fault}`, () => {
    for (const words of wordings) assert.equal(blamesRequest(words), true, words);
  });
}

test("the words of an outage do not blame the request", () => {
  for (const words of [
    "Internal server error", "Internal error encountered.", "Bad Gateway", "Service Unavailable", "Overloaded", "api_error", "server_error",
    "<html><body><h1>504 Gateway Time-out</h1></body></html>",
    "The server had an error while processing your request. Sorry about that!",
    "An error occurred while processing your request. You can retry your request, or contact us with the request ID req_1 in your message.",
    "The model is overloaded. Please try again later.",
    "The engine is currently overloaded, please try again later",
    "Deadline expired before operation could complete.",
    "context deadline exceeded", "context canceled",
    "upstream request failed", "upstream request timeout", "error sending request for url (http://host/v1/messages)",
    "invalid response from the upstream", "invalid JSON response from upstream", "Received an invalid JSON from upstream",
    "unexpected end of JSON input", "failed to parse upstream response", "Unexpected response from the server",
    "exceeded the maximum number of retries", "exceeds the maximum number of connections", "request rate exceeds the limit",
    "too many requests", "queue is longer than the maximum", "request exceeds the time limit", "input tokens per minute exceeds the limit",
    "Internal error for invalid request id 7",
    "no available channel for model x", "no healthy upstream", "model x is not available", "The model does not respond", "model runner has unexpectedly stopped",
    // What failed is behind the provider, though the words are ones used of a request.
    "Upstream returned invalid JSON", "upstream sent malformed payload", "Error parsing model output: unexpected value",
    "Error processing messages: upstream service unavailable", "messages: upstream service unavailable",
    "failed to forward messages[0]: connection reset by peer", "Failed to validate upstream response: choices.0: Field required",
    "http: response body too large", "lookup metadata.google.internal: no such host", "Traceback: /srv/app/messages.py line 40",
    "Error processing messages", "failed to load tools: worker crashed", "write tcp 10.0.0.1:443: invalid argument",
    "maximum tokens per minute reached", "Failed to store messages in the database", "model runner failed to start",
    "connect: connection refused", "stream: connection reset", "system: out of memory", "model: failed to load",
    "This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (127.0.0.1:1)."
  ]) assert.equal(blamesRequest(words), false, words);
  assert.equal(blamesRequest(null, null), false);
  assert.equal(blamesRequest("invalid_request_error", "upstream service unavailable"), true, "a name for the error outranks the words");
});
