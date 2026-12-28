import assert from "node:assert/strict";
import test from "node:test";

import { providerCause } from "../../src/provider-error.js";

test("a name that puts the fault on the request decides, and a name for anything else does not", () => {
  for (const name of ["invalid_request", "invalid_request_error", "not_found_error", "context_length_exceeded", "INVALID_ARGUMENT", "OUT_OF_RANGE", "NOT_FOUND", "invalid-argument", "Bad Request", "BadRequest", "Error: Bad Request"]) {
    assert.equal(providerCause(500, [null, name], ["upstream unavailable"]), "request", name);
  }
  for (const name of ["server_error", "api_error", "INTERNAL", "UNKNOWN", "UNIMPLEMENTED", "FAILED_PRECONDITION", null]) {
    assert.equal(providerCause(500, [name], ["Internal server error"]), "provider-internal-error", String(name));
  }
});

test("the name is read from a provider's response passed on whole, and from no other words", () => {
  for (const response of [
    '{"error":{"type":"server_error","code":"context_length_exceeded","message":"x"}}',
    '{"type":"invalid_request_error","message":"x"}',
    '{"error":{"code":"Bad Request","message":"x"}}',
    'API Error: 500 [{"error":{"code":500,"status":"INVALID ARGUMENT","message":"x"}}]',
    '{"error":{"type":"Error: Bad Request"}}',
    '{"error":"invalid_request","error_description":"x"}',
    'API Error: 500 [{"error":{"code":500,"status":"INVALID_ARGUMENT","message":"x"}}]. This is a server-side issue.'
  ]) assert.equal(providerCause(500, [], [response]), "request", response);
  for (const words of [
    "Invalid request: prompt is too long",
    "invalid_request_error",
    '{"error":"Bad Request"}',
    'upstream said {"error":{"type":"invalid_request_error"}}',
    '{"error":{"type":"api_error","message":"invalid_request_error"}}'
  ]) assert.equal(providerCause(500, [], [words]), "provider-internal-error", words);
});
