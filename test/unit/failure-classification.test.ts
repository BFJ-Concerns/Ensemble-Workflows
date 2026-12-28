import assert from "node:assert/strict";
import test from "node:test";

import { appServerErrorFromPayload } from "../../src/app-server.js";
import { appServerDiagnosticOf, CodexSchemaSubsetUnsupportedError } from "../../src/errors.js";
import { classifyAttemptFailure, diagnoseAttemptFailure, settlesWithoutRetry } from "../../src/failure-classification.js";

import type { AttemptFailureEvidence } from "../../src/failure-classification.js";
import type { JsonObject } from "../../src/types.js";

function evidence(overrides: Partial<AttemptFailureEvidence> & Pick<AttemptFailureEvidence, "engine" | "failure">): AttemptFailureEvidence {
  return { appServerDiagnostic: null, diagnostics: undefined, ...overrides };
}

test("output failures classify as output on every engine, never advancing a chain", () => {
  for (const engine of ["codex", "claude", "opencode"] as const) {
    for (const kind of ["empty-output", "invalid-json", "schema-validation"]) {
      assert.deepEqual(
        classifyAttemptFailure(evidence({ engine, failure: { kind, message: "bad answer" } })),
        { class: "output", rule: "output" }
      );
    }
  }
});

test("a Codex refusal is classified from the app-server's own code, outranking the harness error class", () => {
  // The same harness class (a terminal error notification surfaces as
  // AppServerRequestError) carries different provider codes; the code is
  // what the table reads. The codes are codex-cli 0.153.2's vocabulary.
  const cases: Array<[string, string]> = [
    ["usageLimitExceeded", "codex.usage-limit"],
    ["rateLimitExceeded", "codex.rate-limit"],
    ["serverOverloaded", "codex.server-overloaded"],
    ["httpConnectionFailed", "codex.provider-unreachable"],
    ["internalServerError", "codex.provider-internal-error"]
  ];
  for (const [code, rule] of cases) {
    assert.deepEqual(
      classifyAttemptFailure(
        evidence({
          engine: "codex",
          failure: { kind: "AppServerRequestError", message: `turn notification failed (${code})` },
          appServerDiagnostic: { code }
        })
      ),
      { class: "availability", rule }
    );
  }
});

test("a Codex turn that exhausted Codex's own retries is classified by the provider status it forwarded", () => {
  // The archived shape from the 2026-10-26 rate-limit incident: Codex spent
  // its retries on 429s and ended the turn with an object-shaped
  // codexErrorInfo carrying the last status.
  const exhausted = (httpStatusCode: number | null) =>
    classifyAttemptFailure(
      evidence({
        engine: "codex",
        failure: {
          kind: "AppServerRequestError",
          message:
            'turn notification failed (responseTooManyFailedAttempts): {"responseTooManyFailedAttempts":{"httpStatusCode":429}}: exceeded retry limit, last status: 429 Too Many Requests'
        },
        appServerDiagnostic: { code: "responseTooManyFailedAttempts", httpStatusCode }
      })
    );
  assert.deepEqual(exhausted(429), { class: "availability", rule: "codex.rate-limit" });
  assert.deepEqual(exhausted(500), { class: "availability", rule: "codex.provider-internal-error" });
  assert.deepEqual(exhausted(503), { class: "availability", rule: "codex.provider-internal-error" });
  // The message still names a 429; only the structured status is read.
  assert.deepEqual(exhausted(400), { class: "unclassified", rule: null });
  assert.deepEqual(exhausted(null), { class: "unclassified", rule: null });
});

test("a dead or unstartable Codex substrate is availability, a deadline is recognised but unclassified", () => {
  assert.deepEqual(
    classifyAttemptFailure(evidence({ engine: "codex", failure: { kind: "AppServerExitedError", message: "exited" } })),
    { class: "availability", rule: "codex.substrate-dead" }
  );
  assert.deepEqual(
    classifyAttemptFailure(evidence({ engine: "codex", failure: { kind: "AppServerStartupTimeoutError", message: "handshake" } })),
    { class: "availability", rule: "codex.substrate-unstartable" }
  );
  // The substrate never started or was gone when a thread was asked for:
  // the pre-spawn refusal the runtime spends no attempt on.
  assert.deepEqual(
    classifyAttemptFailure(
      evidence({ engine: "codex", failure: { kind: "CodexSubstrateRefusedError", message: "could not serve a thread" } })
    ),
    { class: "availability", rule: "codex.substrate-refused" }
  );
  assert.deepEqual(
    classifyAttemptFailure(evidence({ engine: "codex", failure: { kind: "TurnTimeoutError", message: "deadline" } })),
    { class: "unclassified", rule: "codex.deadline" }
  );
  assert.deepEqual(
    classifyAttemptFailure(evidence({ engine: "codex", failure: { kind: "AppServerTurnEndedError", message: "interrupted" } })),
    { class: "unclassified", rule: "codex.turn-ended" }
  );
  assert.deepEqual(
    classifyAttemptFailure(evidence({ engine: "opencode", failure: { kind: "TurnTimeoutError", message: "deadline" } })),
    { class: "unclassified", rule: "opencode.deadline" }
  );
  assert.deepEqual(
    classifyAttemptFailure(evidence({ engine: "agy", failure: { kind: "agy-background-silence", message: "background wait" } })),
    { class: "unclassified", rule: "agy.background-silence" }
  );
  for (const [kind, expected] of [
    ["agy-quota-reached", { class: "availability", rule: "agy.quota-reached" }],
    ["agy-rate-limited", { class: "availability", rule: "agy.rate-limit" }],
    ["agy-overloaded", { class: "availability", rule: "agy.overloaded" }],
    ["agy-turn-error", { class: "unclassified", rule: "agy.turn-error" }]
  ] as const) {
    assert.deepEqual(classifyAttemptFailure(evidence({ engine: "agy", failure: { kind, message: "⚠ notice" } })), expected);
  }
});

test("Codex schema rejection before generation is recognised without attributing a worker answer", () => {
  assert.deepEqual(
    classifyAttemptFailure(evidence({
      engine: "codex",
      failure: { kind: "CodexSchemaSubsetUnsupportedError", message: "arbitrary wording" },
      appServerDiagnostic: { code: -32602 }
    })),
    { class: "unclassified", rule: "codex.schema-rejected" }
  );
});

test("Codex schema rejections forwarded as typed invalid requests keep their specific rule", () => {
  const body = JSON.stringify({ error: {
    message: "Invalid schema for response_format 'x'",
    type: "invalid_request_error",
    param: "text.format.schema",
    code: "invalid_json_schema"
  } });
  const error = appServerErrorFromPayload("turn notification", {
    code: "other",
    message: body,
    data: { error: { message: body, codexErrorInfo: "other" } }
  });
  assert.ok(error instanceof CodexSchemaSubsetUnsupportedError);
  assert.deepEqual(classifyAttemptFailure(evidence({
    engine: "codex",
    failure: { kind: error.constructor.name, message: error.message },
    appServerDiagnostic: appServerDiagnosticOf(error)
  })), { class: "unclassified", rule: "codex.schema-rejected" });
});

test("Codex recognises a typed provider request rejection, never the catch-all code or prose alone", () => {
  const classify = (payload: string | null, code = "other") => classifyAttemptFailure(evidence({
    engine: "codex",
    failure: { kind: "AppServerRequestError", message: "invalid_request_error: prompt rejected" },
    appServerDiagnostic: { code, payload }
  }));
  const notification = (message: unknown) => JSON.stringify({ error: { message } });
  const provider = JSON.stringify({ error: { type: "invalid_request_error", message: "arbitrary wording" } });
  assert.deepEqual(classify(notification(provider)), { class: "unclassified", rule: "codex.provider-request-rejected" });
  for (const payload of [null, "not JSON", "null", "[]", "{}", notification(null), notification("prompt rejected"),
    notification("null"), notification("[]"), notification(JSON.stringify({ error: { type: "unknown_error" } }))]) {
    assert.deepEqual(classify(payload), { class: "unclassified", rule: null });
  }
  assert.deepEqual(classify(notification(provider), "somethingNew"), { class: "unclassified", rule: null });
  assert.deepEqual(classify(notification(provider), "serverOverloaded"), { class: "availability", rule: "codex.server-overloaded" });
});

test("an unrecognised Codex diagnostic is unclassified with no rule, never defaulted into a class", () => {
  // A code the table has never seen — the shape a stale table produces when
  // Codex rewords its errors. `rule: null` is the archive's tell.
  assert.deepEqual(
    classifyAttemptFailure(
      evidence({
        engine: "codex",
        failure: { kind: "AppServerRequestError", message: "turn notification failed (somethingNew)" },
        appServerDiagnostic: { code: "somethingNew" }
      })
    ),
    { class: "unclassified", rule: null }
  );
});

test("a Claude API refusal is classified from the synthetic reply's status and code, not its prose", () => {
  // The observed 2026-08-30 shape: status 429, code rate_limit.
  assert.deepEqual(
    classifyAttemptFailure(
      evidence({
        engine: "claude",
        failure: { kind: "claude-worker-diagnostic", message: "API Error: Request rejected (429) · cooling down" },
        diagnostics: { apiError: { status: 429, code: "rate_limit" } }
      })
    ),
    { class: "availability", rule: "claude.rate-limit" }
  );
  // The overload family by status alone, when the code is one the table
  // does not carry.
  assert.deepEqual(
    classifyAttemptFailure(
      evidence({
        engine: "claude",
        failure: { kind: "claude-worker-diagnostic", message: "API Error: 529" },
        diagnostics: { apiError: { status: 529, code: null } }
      })
    ),
    { class: "availability", rule: "claude.overloaded" }
  );
  // A refusal the API made for a reason that is not availability — a bad
  // model name — is recognised and judged neither class.
  assert.deepEqual(
    classifyAttemptFailure(
      evidence({
        engine: "claude",
        failure: { kind: "claude-worker-diagnostic", message: "API Error: 400 unknown provider for model x" },
        diagnostics: { apiError: { status: 400, code: "invalid_request" } }
      })
    ),
    { class: "unclassified", rule: "claude.api-refusal" }
  );
  // A synthetic reply that carried no annotation at all: a client
  // diagnostic, judged neither class — and distinct from a stale table.
  assert.deepEqual(
    classifyAttemptFailure(
      evidence({ engine: "claude", failure: { kind: "claude-worker-diagnostic", message: "the session produced no model reply" } })
    ),
    { class: "unclassified", rule: "claude.client-diagnostic" }
  );
});

test("a Claude worker that could not start or never showed life is availability; a stall is not", () => {
  // A refused dispatch reaches the classifier as the thrown class name (the
  // engine rethrows it rather than returning a failed turn), like Codex's
  // thrown transport classes.
  assert.deepEqual(
    classifyAttemptFailure(
      evidence({ engine: "claude", failure: { kind: "ClaudeDispatchError", message: "Claude Code refused to dispatch" } })
    ),
    { class: "availability", rule: "claude.dispatch-refused" }
  );
  // The daemon took the dispatch but never registered the session: an
  // operational availability failure, spent and retried — not a refusal.
  assert.deepEqual(
    classifyAttemptFailure(
      evidence({ engine: "claude", failure: { kind: "claude-registration-timeout", message: "did not register" } })
    ),
    { class: "availability", rule: "claude.no-registration" }
  );
  assert.deepEqual(
    classifyAttemptFailure(evidence({ engine: "claude", failure: { kind: "claude-prompt-editor", message: "another editor" } })),
    { class: "availability", rule: "claude.prompt-editor" }
  );
  assert.deepEqual(
    classifyAttemptFailure(evidence({ engine: "claude", failure: { kind: "claude-first-life-timeout", message: "no transcript" } })),
    { class: "availability", rule: "claude.no-first-life" }
  );
  assert.deepEqual(
    classifyAttemptFailure(evidence({ engine: "claude", failure: { kind: "claude-blocked", message: "blocked" } })),
    { class: "unclassified", rule: "claude.blocked" }
  );
});

test("a connection lost past the engine's own retries is an unreachable provider on Codex and Claude", () => {
  const codex = (message: string, codexErrorInfo = "other") => {
    const error = appServerErrorFromPayload("turn notification", { code: codexErrorInfo, message: `${codexErrorInfo}: ${message}`, data: { error: { message, codexErrorInfo }, willRetry: false } });
    return classifyAttemptFailure(evidence({
      engine: "codex", failure: { kind: error.name, message: error.message }, appServerDiagnostic: appServerDiagnosticOf(error)
    }));
  };
  // As codex-cli 0.177.1 words a request that got no reply and a stream that broke off.
  for (const words of ["error sending request", "Transport error: network error: error decoding response body"]) {
    assert.deepEqual(codex(`stream disconnected before completion: ${words}`), { class: "availability", rule: "codex.provider-unreachable" });
  }
  // The provider answered here, and ended its reply for a reason of its own.
  assert.deepEqual(codex("stream disconnected before completion: Incomplete response returned, reason: content_filter"), { class: "unclassified", rule: null });

  const claude = (message: string, apiError: JsonObject | undefined) => classifyAttemptFailure(evidence({
    engine: "claude", failure: { kind: "claude-worker-diagnostic", message }, diagnostics: apiError === undefined ? {} : { apiError }
  }));
  const unanswered = { status: null, code: "server_error" };
  // As Claude Code 2.1.357 words them.
  for (const words of [
    "Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)",
    "Connection dropped (ECONNRESET). Check the gateway set in ANTHROPIC_BASE_URL, then try again.",
    "Connection to the API was lost (ECONNRESET). This is usually temporary — try again.",
    "Request timed out. If the API is slow to answer, or a proxy or gateway holds responses, set API_TIMEOUT_MS above 4000."
  ]) {
    assert.deepEqual(claude(`API Error: ${words}`, unanswered), { class: "availability", rule: "claude.provider-unreachable" });
    assert.equal(claude(`API Error: ${words}`, { status: 400, code: "invalid_request" }).rule, "claude.api-refusal", "the API answered");
    assert.equal(claude(`API Error: ${words}`, undefined).rule, "claude.client-diagnostic");
  }
  assert.equal(claude("API Error: the reply could not be read", unanswered).rule, "claude.api-refusal");
});

test("a server error past Claude Code's own retries is availability, unless a name puts the fault on the request", () => {
  const claude = (status: number, words: string, type?: string, code = "server_error") => classifyAttemptFailure(evidence({
    engine: "claude",
    failure: {
      kind: "claude-worker-diagnostic",
      message: `API Error: ${status} ${words}. This is a server-side issue, usually temporary — try again in a moment.`
    },
    diagnostics: { apiError: { status, code, ...(type === undefined ? {} : { type }) } }
  }));
  // As Claude Code 2.1.357 records an API error, a proxy's page and a bare status.
  const outage = { class: "availability", rule: "claude.provider-internal-error" };
  assert.deepEqual(claude(500, "Internal server error", "api_error"), outage);
  assert.deepEqual(claude(500, "upstream broke"), outage);
  assert.deepEqual(claude(502, "Bad Gateway"), outage);
  assert.deepEqual(claude(504, "Internal server error", "api_error"), outage);
  assert.deepEqual(claude(520, ""), outage);
  assert.equal(claude(503, "busy", "api_error").rule, "claude.service-unavailable");
  assert.equal(claude(529, "Overloaded", "overloaded_error").rule, "claude.overloaded");

  const refusal = { class: "unclassified", rule: "claude.api-refusal" };
  assert.deepEqual(claude(500, "messages: text content blocks must be non-empty", "invalid_request_error"), refusal);
  assert.deepEqual(claude(501, "model: x", "not_found_error"), refusal);
  assert.deepEqual(claude(500, "no words for it", "api_error", "invalid_request"), refusal, "Claude Code's own code says so");
  // Words alone name nothing.
  assert.deepEqual(claude(500, "Invalid request: messages must be non-empty", "api_error"), outage);
  assert.deepEqual(claude(502, "unknown provider for model claude-x", "api_error"), outage);
});

test("an opencode configuration error is availability whatever its file is called, and is not put down to a lean start", () => {
  const failure = { kind: "opencode-configuration-error", message: "opencode run failed: Config file at /home/invalid-api-key/opencode.json is not valid JSON(C)" };
  const input = evidence({ engine: "opencode", failure, lean: true });
  assert.deepEqual(diagnoseAttemptFailure(input), failure);
  assert.deepEqual(classifyAttemptFailure(input), { class: "availability", rule: "opencode.configuration-error" });
});

test("run settlement and a local engine shutdown have distinct non-refusal rules", () => {
  for (const engine of ["codex", "claude", "opencode"] as const) {
    assert.deepEqual(
      classifyAttemptFailure(evidence({ engine, failure: { kind: "run-interrupted", message: "the run ended" } })),
      { class: "unclassified", rule: "run-settlement" }
    );
    assert.deepEqual(
      classifyAttemptFailure(evidence({ engine, failure: { kind: "EngineShutdownError", message: "shutting down" } })),
      { class: "unclassified", rule: "engine-shutdown" }
    );
  }
});

test("credential diagnoses preserve engine evidence and name each engine's sign-in step", () => {
  for (const [engine, remedy] of [["codex", "codex login"], ["claude", "claude auth login"], ["opencode", "opencode auth login"]] as const) {
    const input = evidence({ engine, failure: { kind: "engine-error", message: "HTTP 401: invalid credentials" } });
    const failure = diagnoseAttemptFailure(input);
    assert.equal(failure.kind, "authentication-failure");
    assert.ok(failure.message.includes(remedy));
    if (engine === "codex") {
      assert.match(failure.message, /model provider/);
    }
    assert.ok(failure.message.includes(input.failure.message));
    assert.deepEqual(classifyAttemptFailure({ ...input, failure }), { class: "availability", rule: `${engine}.authentication-failure` });
  }
  const input = evidence({ engine: "codex", failure: { kind: "engine-error", message: "gateway mentions invalid_api_key" }, appServerDiagnostic: { code: "serverOverloaded", httpStatusCode: 503 } });
  assert.deepEqual(diagnoseAttemptFailure(input), input.failure);
  assert.equal(diagnoseAttemptFailure(evidence({ engine: "claude", failure: { kind: "claude-worker-diagnostic", message: "denied" }, diagnostics: { apiError: { status: 401, code: "authentication_error" } } })).kind, "authentication-failure");
});

/** A refusal with `status` in the words each engine gives a provider's `said`, and the codes opencode reads from its response. */
function refusalOf(engine: "codex" | "claude" | "opencode" | "agy", status: number, said: string, codes?: string[]): AttemptFailureEvidence {
  if (engine === "agy") {
    return evidence({
      engine,
      failure: { kind: "agy-turn-error", message: `agy reported a failure in place of an answer: ⚠ ${said} (in agy's log: REFUSED (code ${status}))` },
      diagnostics: { agy: { logged_error: { status, name: "REFUSED", message: said } } },
      credentials: [{ entry: "worker_environment.agy.DEMO_KEY", file: "/keys/demo", certain: false }]
    });
  }
  const text = engine === "codex" ? `unexpected status ${status} Refused: ${said}, url: http://127.0.0.1/v1/responses`
    : engine === "claude" ? `API Error: ${status} ${said}` : `opencode run failed: ${said}`;
  return evidence({
    engine,
    failure: { kind: engine === "codex" ? "AppServerRequestError" : engine === "claude" ? "claude-worker-diagnostic" : "opencode-run-error", message: text },
    appServerDiagnostic: engine === "codex" ? { code: "httpConnectionFailed", httpStatusCode: status, payload: JSON.stringify({ error: { message: text } }) } : null,
    // Claude Code gives its own name to every 401 and 403.
    diagnostics: engine === "claude" ? { apiError: { status, code: "authentication_failed" } }
      : engine === "opencode" ? { opencode: { http_status: status, ...(codes === undefined ? {} : { provider_codes: codes }) } } : undefined,
    credentials: [{ entry: `worker_environment.${engine}.DEMO_KEY`, file: "/keys/demo", certain: false }]
  });
}

test("Codex forwards the status and body of a failed stream even without a separate HTTP field", () => {
  for (const [message, rule] of [
    ["HTTP 401", "codex.authentication-failure"],
    ["unexpected status 429 Too Many Requests", "codex.rate-limit"],
    ["unexpected status 502 Bad Gateway", "codex.provider-internal-error"],
    ['unexpected status 403 Forbidden: {"error":{"code":"invalid_api_key"}}', "codex.authentication-failure"],
    ['unexpected status 500: {"error":{"type":"Bad Request"}}', "codex.provider-request-rejected"],
    ['unexpected HTTP status 429: {"error":{"code":"insufficient_quota"}}', "codex.usage-limit"]
  ]) {
    for (const code of ["other", "httpConnectionFailed", "responseStreamConnectionFailed", "internalServerError"]) {
      for (const prefix of ["", "stream error: "]) {
        const text = prefix + message;
        const error = appServerErrorFromPayload("turn notification", {
          code, message: text, data: { error: { message: text, codexErrorInfo: code } }
        });
        const input = evidence({
          engine: "codex", failure: { kind: error.name, message: error.message }, appServerDiagnostic: appServerDiagnosticOf(error)
        });
        const messageOnly = evidence({
          engine: "codex", failure: { kind: error.name, message: text }, appServerDiagnostic: { code }
        });
        for (const attempt of [input, messageOnly]) {
          const failure = diagnoseAttemptFailure(attempt);
          assert.equal(classifyAttemptFailure({ ...attempt, failure }).rule, rule, code + text);
          if (rule === "codex.authentication-failure") assert.match(failure.message, /codex login/);
        }
      }
    }
  }
});

test("a specific response inside an opencode transport or server error decides the fallback", () => {
  for (const type of ["provider.internal", "provider.transport"]) {
    for (const [code, expected] of [
      ["context_length_exceeded", "opencode.run-error"], ["invalid_api_key", "opencode.authentication-failure"],
      ["insufficient_quota", "opencode.usage-limit"], ["rate_limit_exceeded", "opencode.rate-limit"],
      ["ENOTFOUND", "opencode.provider-unreachable"]
    ]) {
      const body = JSON.stringify({ error: { code, message: "Denied" } });
      const input = { ...unstatusedFailure("opencode", body), diagnostics: { opencode: { error_type: type } } };
      const failure = diagnoseAttemptFailure(input);
      assert.equal(classifyAttemptFailure({ ...input, failure }).rule, expected, type + body);
      if (code === "invalid_api_key") assert.match(failure.message, /opencode auth login/);
    }
  }
});

test("all provider connection codes advance the chain, including those Claude prints in parentheses", () => {
  for (const code of ["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "ECONNABORTED",
    "EPIPE", "ECONNREFUSED", "ETIMEDOUT", "ECONNRESET"]) {
    for (const engine of ENGINES) {
      const input = unstatusedFailure(engine, JSON.stringify({ error: { code, message: "Denied" } }));
      assert.deepEqual(classifyAttemptFailure(input), { class: "availability", rule: engine + ".provider-unreachable" }, engine + code);
    }
    const claude = unstatusedFailure("claude", `API Error: Connection failed (${code})`);
    assert.equal(classifyAttemptFailure({ ...claude, diagnostics: { apiError: { code: "server_error" } } }).rule, "claude.provider-unreachable");
  }
});

test("OAuth refusals and provider error lists retain the sign-in remedy on each engine", () => {
  for (const engine of ENGINES) {
    for (const body of [
      { error: "invalid_client", error_description: "Denied" },
      { error: "invalid_grant", error_description: "Denied" },
      { error: { code: "invalid_grant", message: "Denied" } },
      { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
      { errors: [null, { message: "Authentication error" }] },
      { errors: ["Invalid API key"] },
      { error: { errors: [{ code: "invalid_grant" }] } },
      [{ message: "Denied" }, { error: { code: "invalid_client" } }]
    ]) {
      for (const prefix of ["", "HTTP 400: "]) {
        const input = unstatusedFailure(engine, prefix + JSON.stringify(body));
        const failure = diagnoseAttemptFailure(input);
        assert.equal(failure.kind, "authentication-failure", engine + input.failure.message);
        assert.match(failure.message, /login|sign in|Configure the provider's credentials/);
        assert.equal(classifyAttemptFailure({ ...input, failure }).rule, engine + ".authentication-failure");
      }
    }
    for (const body of [
      { error: "invalid_scope" }, { error: "temporarily_unavailable" },
      { errors: [{ input: { code: "invalid_grant", message: "Authentication error" } }] },
      { error: { input: { errors: ["Invalid API key"] } } }
    ]) {
      const input = unstatusedFailure(engine, "HTTP 400: " + JSON.stringify(body));
      assert.deepEqual(diagnoseAttemptFailure(input), input.failure);
    }
    const outage = unstatusedFailure(engine, 'HTTP 503: {"errors":[{"message":"Authentication error"}]}');
    assert.deepEqual(diagnoseAttemptFailure(outage), outage.failure);
  }
});

test("Google's error detail identifies a rejected key independently of the language of the message", () => {
  for (const engine of ENGINES) {
    const input = (details: unknown[]) => unstatusedFailure(engine, JSON.stringify({
      error: { code: 400, status: "INVALID_ARGUMENT", message: "Requête refusée", details }
    }));
    const reason = { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" };
    const failure = diagnoseAttemptFailure(input([null, { locale: "fr" }, reason]));
    assert.equal(failure.kind, "authentication-failure", engine);
    for (const unrelated of [{ input: reason }, { metadata: reason }, { reason: "API_KEY_SERVICE_BLOCKED" }]) {
      const other = input([unrelated]);
      assert.deepEqual(diagnoseAttemptFailure(other), other.failure, engine);
    }
  }
});

test("outer and inner provider fields both count, including in lists", () => {
  for (const engine of ENGINES) {
    for (const [code, rule] of [
      ["invalid_api_key", "authentication-failure"], ["insufficient_quota", "quota"],
      ["ENOTFOUND", "provider-unreachable"], ["rate_limit_error", "rate-limit"]
    ] as const) {
      for (const body of [
        { code, error: { message: "Denied" } },
        { type: code, error: { message: "Denied" } },
        { status: code, error: { message: "Denied" } },
        { reason: code, error: { message: "Denied" } },
        { details: [{ reason: code }], error: { message: "Denied" } },
        { errors: [{ code, error: { message: "Denied" } }] },
        { error: { errors: [{ code }] }, errors: [{ message: "Denied" }] },
        { message: "Denied", error: { code } }
      ]) {
        const input = unstatusedFailure(engine, JSON.stringify(body));
        const failure = diagnoseAttemptFailure(input);
        const result = classifyAttemptFailure({ ...input, failure });
        assert.equal(result.class, "availability", engine + input.failure.message);
        if (rule === "quota") assert.match(result.rule ?? "", /quota|usage-limit/);
        else assert.equal(result.rule, engine + "." + rule);
        if (rule === "authentication-failure") assert.match(failure.message, /login|sign in|Configure the provider's credentials/);
      }
    }
  }
});

test("Codex reads a provider error list alongside the turn message", () => {
  for (const [body, rule] of [
    [{ errors: ["Invalid API key"] }, "codex.authentication-failure"],
    [{ errors: [{ message: "Individual quota reached" }] }, "codex.usage-limit"],
    [{ input: { message: "Invalid API key" } }, null]
  ] as const) {
    const payload = JSON.stringify({ error: { message: "Denied", ...body } });
    const input = { ...unstatusedFailure("codex", "Denied"), appServerDiagnostic: { code: "other", payload } };
    assert.equal(classifyAttemptFailure(input).rule, rule);
  }
});

test("a named limit or overload decides when a status alone leaves the cause open", () => {
  for (const status of [400, 403, 407, 422]) {
    for (const [code, rule] of [
      ["usageLimitExceeded", "codex.usage-limit"], ["rateLimitExceeded", "codex.rate-limit"], ["serverOverloaded", "codex.server-overloaded"]
    ] as const) {
      const input = { ...unstatusedFailure("codex", "Denied"), appServerDiagnostic: { code, httpStatusCode: status } };
      assert.equal(classifyAttemptFailure(input).rule, rule);
    }
    for (const [type, rule] of [["provider.quota", "opencode.usage-limit"], ["provider.rate-limit", "opencode.rate-limit"]] as const) {
      const input = refusalOf("opencode", status, "Invalid API key");
      const diagnostics = { opencode: { error_type: type, http_status: status } };
      assert.equal(classifyAttemptFailure({ ...input, diagnostics }).rule, rule);
    }
  }
});

test("the same provider responses give the same fallback decision across transports", () => {
  for (const engine of ENGINES) {
    for (const [text, rule] of [
      ['{"errors":[{"status":"401","title":"Denied"}]}', /authentication-failure$/],
      ['{"error":{"statusCode":"402"}}', /quota|usage-limit/],
      ['{"status":"429"}', /rate-limit$/],
      ['{"error":{"code":"503"}}', /provider-internal-error$/],
      ["HTTP 429: Individual quota reached", /quota|usage-limit/]
    ] as const) {
      const input = unstatusedFailure(engine, text);
      const failure = diagnoseAttemptFailure(input);
      const result = classifyAttemptFailure({ ...input, failure });
      assert.equal(result.class, "availability", engine + text);
      assert.match(result.rule ?? "", rule, engine + text);
    }
    for (const [code, expected] of [
      ["invalid_api_key", "authentication-failure"], ["insufficient_quota", "quota"],
      ["rate_limit_exceeded", "rate-limit"], ["network_error", "provider-unreachable"],
      ["context_length_exceeded", null]
    ] as const) {
      const input = unstatusedFailure(engine, JSON.stringify({ error: { code, message: "Invalid API key" } }));
      const failure = diagnoseAttemptFailure(input);
      const result = classifyAttemptFailure({ ...input, failure });
      assert.equal(result.class, expected ? "availability" : "unclassified", engine + code);
      if (expected === "quota") assert.match(result.rule ?? "", /quota|usage-limit/);
      else if (expected) assert.equal(result.rule, engine + "." + expected);
    }
  }
});

test("a specific provider code decides even when the error type is generic", () => {
  for (const engine of ["codex", "claude", "opencode", "agy"] as const) {
    for (const status of [400, 403, 407, 422, 500]) {
      const input = refusalOf(engine, status, JSON.stringify({ error: { code: "invalid_api_key", type: "invalid_request_error" } }));
      const failure = diagnoseAttemptFailure(input);
      assert.equal(failure.kind, "authentication-failure", engine + status);
      assert.match(failure.message, /DEMO_KEY \(read from \/keys\/demo\)/);
    }
    for (const status of [404, 429, 503]) {
      const input = refusalOf(engine, status, "Invalid API key");
      assert.deepEqual(diagnoseAttemptFailure(input), input.failure, engine + status);
    }
  }
  const typed = (type: string) => {
    const input = refusalOf("claude", 403, "Access denied");
    return diagnoseAttemptFailure({ ...input, diagnostics: { apiError: { status: 403, code: "authentication_failed", type } } });
  };
  for (const type of ["invalid_api_key", "authentication_error"]) assert.match(typed(type).message, /^claude authentication failed.*DEMO_KEY/);
  assert.equal(typed("permission_error").kind, "claude-worker-diagnostic");
  for (const code of ["invalid_api_key", "invalid_token", "UNAUTHENTICATED"]) {
    assert.equal(diagnoseAttemptFailure(refusalOf("opencode", 403, "denied", [code])).kind, "authentication-failure");
  }
});

test("a refusal that speaks of a credential without refusing it keeps its own kind", () => {
  for (const said of [
    "Your API key is missing the required permissions for this model", "Your API key does not have access to this model", "API key is not valid for this model",
    "Invalid token count", "Invalid token count: 9000", "Invalid token in JSON", "Invalid token in JSON at position 4", "Invalid token: unexpected end of input",
    "missing required parameter: api_key", "Invalid parameter api_key", "blocked", "maximum context length is 8192 tokens",
    "The parameter invalid_api_key is not supported",
    JSON.stringify({ error: { type: "invalid_request_error", message: 'Prompt refused: "invalid_api_key"' } }),
    JSON.stringify({ error: { type: "permission_error", message: "Your API key is missing the required permissions for this model" } })
  ]) {
    for (const engine of ["codex", "claude", "opencode", "agy"] as const) {
      for (const status of [400, 402, 403, 404, 407, 408, 409, 413, 422, 451, 500, 503]) {
        const input = refusalOf(engine, status, said);
        assert.deepEqual(diagnoseAttemptFailure(input), input.failure, `${engine} ${status} ${said}`);
      }
      // Without a logged or structured HTTP status, the same non-refusal and quoted wordings still keep their kind.
      const noStatus = evidence({
        engine,
        failure: {
          kind: engine === "agy" ? "agy-turn-error" : engine === "claude" ? "claude-worker-diagnostic" : engine === "opencode" ? "opencode-run-error" : "AppServerRequestError",
          message: engine === "agy" ? `agy reported a failure in place of an answer: ⚠ ${said}` : said
        }
      });
      assert.deepEqual(diagnoseAttemptFailure(noStatus), noStatus.failure, `${engine} no-status ${said}`);
    }
  }
  assert.notEqual(diagnoseAttemptFailure(refusalOf("opencode", 403, "denied", ["insufficient_permissions"])).kind, "authentication-failure");
  // Unquoted "Missing bearer or basic authentication" without a structured status still diagnoses as authentication-failure.
  assert.equal(
    diagnoseAttemptFailure(evidence({ engine: "codex", failure: { kind: "AppServerRequestError", message: "Missing bearer or basic authentication" } })).kind,
    "authentication-failure"
  );
  // Codex RPC errors without `data` (whose `payload` renders as "undefined") still read the RPC error's own message.
  for (const [message, expectedKind] of [
    ["HTTP 401: denied", "authentication-failure"],
    ["Missing bearer or basic authentication", "authentication-failure"],
    ["Invalid API key", "authentication-failure"],
    ["Your API key is missing the required permissions for this model", "AppServerRequestError"]
  ] as const) {
    const error = appServerErrorFromPayload("turn/start", { code: -32000, message });
    const input = evidence({
      engine: "codex",
      failure: { kind: error.name, message: error.message },
      appServerDiagnostic: appServerDiagnosticOf(error)
    });
    const diagnosed = diagnoseAttemptFailure(input);
    assert.equal(diagnosed.kind, expectedKind, message);
    if (expectedKind === "authentication-failure") {
      assert.deepEqual(classifyAttemptFailure({ ...input, failure: diagnosed }), { class: "availability", rule: "codex.authentication-failure" });
    }
  }
});

test("a 400's body that Codex hands on without the status is read by the provider's own words", () => {
  const diagnosed = (error: Record<string, string> | string) => {
    const body = typeof error === "string" ? error : JSON.stringify({ error });
    return diagnoseAttemptFailure(evidence({
      engine: "codex", failure: { kind: "AppServerRequestError", message: `turn notification failed (other): other: ${body}` },
      appServerDiagnostic: { code: "other", httpStatusCode: null, payload: JSON.stringify({ error: { message: body, codexErrorInfo: "other" } }) }
    })).kind;
  };
  for (const error of [{ message: "Invalid API key: x" }, { message: "Invalid token" }, { message: "denied", code: "invalid_api_key" },
    "Incorrect API key provided: fake-example", "Invalid token", "unexpected status 401 Unauthorized: denied", "401 Unauthorized"]) {
    assert.equal(diagnosed(error), "authentication-failure", JSON.stringify(error));
  }
  for (const message of ['Prompt refused: "invalid_api_key"', "Invalid token in JSON", "Your API key is missing the required permissions for this model"]) {
    assert.equal(diagnosed({ message, type: "invalid_request_error" }), "AppServerRequestError", message);
    assert.equal(diagnosed(message), "AppServerRequestError", message);
  }
});

test("Codex's refusal for a provider key variable that is not set is a missing sign-in that names the variable", () => {
  const refusal = (said: string, httpStatusCode: number | null = null) => evidence({
    engine: "codex",
    failure: { kind: "AppServerRequestError", message: `turn notification failed (other): ${said}` },
    appServerDiagnostic: { code: "other", httpStatusCode, payload: JSON.stringify({ error: { message: said, codexErrorInfo: "other" } }) }
  });
  const input = refusal("Missing environment variable: `GATEWAY_KEY`.");
  const failure = diagnoseAttemptFailure(input);
  assert.equal(failure.kind, "authentication-failure");
  assert.match(failure.message, /environment variable GATEWAY_KEY.*worker_environment.*Missing environment variable: `GATEWAY_KEY`\.$/);
  assert.deepEqual(classifyAttemptFailure({ ...input, failure }), { class: "availability", rule: "codex.authentication-failure" });
  for (const other of [refusal("The worker printed: Missing environment variable: `GATEWAY_KEY`."), refusal("Missing environment variable: `GATEWAY_KEY`.", 400)]) {
    assert.deepEqual(diagnoseAttemptFailure(other), other.failure);
  }
});

test("a refused credential the machine declares is named before any sign-in, and never offered to Claude as one", () => {
  const refusal = (engine: AttemptFailureEvidence["engine"], file: string | null, { lean = false, certain = engine === "claude" } = {}) => diagnoseAttemptFailure(evidence({
    engine, lean, failure: { kind: "engine-error", message: "HTTP 401: invalid credentials" },
    credentials: [{ entry: `worker_environment.${engine}.GATEWAY_KEY`, file, certain }]
  }));
  for (const file of ["~/keys/gateway", null]) {
    for (const [engine, step] of [["codex", "codex login"], ["opencode", "opencode auth login"], ["zcode", "in ZCode"], ["agy", "Run `agy`"]] as const) {
      const { kind, message } = refusal(engine, file);
      assert.equal(kind, "authentication-failure");
      const named = message.indexOf(`worker_environment.${engine}.GATEWAY_KEY (${file === null ? "written inline" : `read from ${file}`})`);
      assert.ok(named > 0 && named < message.indexOf(step), message);
      assert.ok(message.endsWith("HTTP 401: invalid credentials"));
    }
    const { message } = refusal("claude", file);
    assert.ok(message.includes(`worker_environment.claude.GATEWAY_KEY (${file === null ? "written inline" : `read from ${file}`})`));
    assert.doesNotMatch(message, /auth login/);
  }
  assert.match(refusal("claude", "/keys/headers", { certain: false }).message, /GATEWAY_KEY \(read from .*Otherwise: Run `claude auth login`/,
    "headers Claude Code sends beside its own sign-in");
  const several = (engine: "codex" | "claude", certain: boolean) => diagnoseAttemptFailure(evidence({
    engine, failure: { kind: "engine-error", message: "HTTP 401: denied" },
    credentials: [{ entry: "FIRST", file: "/keys/first", certain }, { entry: "SECOND", file: null, certain: false }]
  })).message;
  assert.match(several("codex", false), /given FIRST \(read from \/keys\/first\) and SECOND \(written inline\) by .*Otherwise: Run `codex login`/);
  assert.match(several("claude", true), /configuration as FIRST \(read from \/keys\/first\)\. Correct it there.*also given SECOND \(written inline\)/);
  assert.doesNotMatch(several("claude", true), /auth login/);
  const lean = refusal("opencode", null, { lean: true }).message;
  assert.match(lean, /worker_environment\.opencode\.GATEWAY_KEY.*Otherwise: Drop `lean` from the call/);
  assert.doesNotMatch(lean, /auth login/);
  for (const [status, said, named] of [
    [401, "denied", true], [403, "Invalid API key", true], [400, "Missing API key", true],
    [400, "Your API key is missing the required permissions for this model", false], [422, "Your API key is missing the required permissions for this model", false],
    [403, "Invalid token count", false], [407, "Invalid token in JSON", false], [403, 'Prompt refused: "invalid_api_key"', false], [403, "blocked", false]
  ] as const) {
    const { kind, message } = diagnoseAttemptFailure({ ...refusalOf("opencode", status, said), lean: true });
    assert.equal(kind, named ? "authentication-failure" : "opencode-run-error", said);
    assert.equal(message.includes("DEMO_KEY"), named, `${status} ${said}`);
    assert.match(message, /drop `lean` from the call/i);
  }
});

test("a lean opencode worker's credential failure names lean, and not a sign-in, as the thing to change", () => {
  const lean = (message: string, opencode: JsonObject | undefined, kind = "opencode-run-error") => evidence({
    engine: "opencode", failure: { kind, message }, diagnostics: opencode === undefined ? undefined : { opencode }, lean: true
  });
  for (const [said, opencode] of [
    ["refused", { http_status: 401 }],
    ["Missing API key", { error_type: "provider.auth" }],
    ["Missing API key", { http_status: 403 }],
    ["API key is missing", { http_status: 403 }],
    ["API key not valid. Please pass a valid API key.", { http_status: 400 }],
    ["Missing auth header", { http_status: 400 }],
    ["Could not load the default credentials.", undefined],
    ["The security token included in the request is invalid.", undefined]
  ] as Array<[string, JsonObject | undefined]>) {
    for (const kind of ["opencode-run-error", "opencode-retry-promise-broken"]) {
      const input = lean(`opencode run failed: ${said}`, opencode, kind);
      const failure = diagnoseAttemptFailure(input);
      assert.equal(failure.kind, "authentication-failure", said);
      assert.match(failure.message, /lean worker.*Drop `lean` from the call/);
      assert.ok(failure.message.endsWith(said));
      assert.doesNotMatch(failure.message, /auth login/);
      assert.deepEqual(classifyAttemptFailure({ ...input, failure }), { class: "availability", rule: "opencode.authentication-failure" });
      assert.doesNotMatch(diagnoseAttemptFailure({ ...input, lean: false }).message, /lean/);
    }
  }
  const tool = lean("opencode run failed: tool bash failed: 403 Forbidden, API key is missing", undefined);
  assert.deepEqual(diagnoseAttemptFailure(tool), tool.failure, "a tool's failure is not the provider's");
  const deadline = lean("API key is missing", undefined, "TurnTimeoutError");
  assert.equal(diagnoseAttemptFailure(deadline).kind, "TurnTimeoutError");
  // A lean worker still gets recovery advice when the evidence does not establish a bad key.
  for (const input of [
    lean("opencode run failed: Forbidden", { error_type: "provider.auth", http_status: 403 }),
    lean("opencode run failed: No api_key passed in", { http_status: 500 }),
    lean("opencode run failed: Missing header", { http_status: 400 }),
    lean("opencode run failed: Not Found", { http_status: 404 }),
    lean("opencode run failed: exit code 1", undefined),
    lean("opencode run was ended by signal SIGKILL", undefined, "opencode-worker-lost"),
    lean("opencode run failed: this API key has used its allowance", { http_status: 429 }),
    lean("silent after a promised retry: this API key is over its rate", { http_status: 429 }, "opencode-retry-promise-broken"),
    lean("opencode run failed: add credit to this API key", { http_status: 402 }),
    lean("opencode run failed: maximum context length is 8192 tokens", { http_status: 400 }),
    lean("opencode run failed: overloaded", { http_status: 503 })
  ]) {
    const failure = diagnoseAttemptFailure(input);
    assert.equal(failure.kind, input.failure.kind);
    assert.ok(failure.message.startsWith(`${input.failure.message} (The worker was lean.`), "the provider's own words come first");
    assert.match(failure.message, /drop `lean` from the call/);
    assert.deepEqual(classifyAttemptFailure({ ...input, failure }), classifyAttemptFailure(input));
    assert.deepEqual(diagnoseAttemptFailure({ ...input, lean: false }), input.failure);
  }
  const claude = evidence({ engine: "claude", failure: { kind: "engine-error", message: "HTTP 401: invalid credentials" }, lean: true });
  assert.match(diagnoseAttemptFailure(claude).message, /claude auth login/, "a lean Claude worker keeps the operator's sign-in");
});

test("an opencode provider's missing API key advances the chain, while a tool's does not", () => {
  for (const [diagnostic, expected] of [
    ["API key is missing. Pass it using the 'apiKey' parameter.", { class: "availability", rule: "opencode.authentication-failure" }],
    ["tool bash failed: API key is missing", { class: "unclassified", rule: "opencode.run-error" }]
  ] as const) {
    const input = evidence({
      engine: "opencode",
      failure: { kind: "opencode-run-error", message: `opencode run failed: ${diagnostic}` }
    });
    const failure = diagnoseAttemptFailure(input);
    assert.deepEqual(classifyAttemptFailure({ ...input, failure }), expected);
  }
});

/** A failure whose only account of itself is `said`, as each engine's adapter records it. */
function unstatusedFailure(engine: AttemptFailureEvidence["engine"], said: string): AttemptFailureEvidence {
  const [kind, introduction] = {
    codex: ["AppServerRequestError", ""], claude: ["claude-worker-diagnostic", ""],
    opencode: ["opencode-run-error", "opencode run failed: "], zcode: ["zcode-run-error", "zcode run failed: "],
    agy: ["agy-turn-error", "agy reported a failure in place of an answer: ⚠ "]
  }[engine] as [string, string];
  return evidence({ engine, failure: { kind, message: `${introduction}${said}` } });
}

const ENGINES = ["codex", "claude", "opencode", "zcode", "agy"] as const;

test("a missing or refused credential an engine reports with no status is an authentication failure, wherever its sentence puts it", () => {
  for (const said of [
    // The AI SDK's, on opencode 1.19.6 and zcode 0.17.1, with the names they give their providers.
    ...["OpenAI", "Anthropic", "Google Generative AI", "Alibaba Cloud (DashScope)", "DeepInfra's API key", "xAI API key"].map((provider) =>
      `${provider} API key is missing. Pass it using the 'apiKey' parameter or the PROVIDER_API_KEY environment variable.`),
    "API key is missing", "Gemini API key is missing or not configured", "AI Gateway authentication failed: No authentication provided.",
    "Provider authentication failed.", "Provider authentication failed (openai): denied", "OAuth2 authentication error",
    // Claude Code 2.1.358's.
    "Invalid API key · Please run /login", "Invalid API key · Fix external API key", "AWS authentication failed", "Microsoft Foundry authentication failed · Fix it",
    // Codex 0.177.1's.
    "Gateway OAuth authentication failed; check the gateway configuration and credential store.", "stream error: unexpected status 401 Unauthorized",
    // Statuses in words and JSON error responses.
    "API Error: 403 Invalid token", "stream error: unexpected status 403 Forbidden: Invalid token",
    "API Error: 403 Missing auth header", "unexpected status 403 Forbidden: invalid_api_key",
    "Invalid API key", "Missing API key", "Your access token has expired", "HTTP 401: Unauthorized", "HTTP 401 denied", "Request failed with status code 401", "POST http://127.0.0.1/v1: 401 Unauthorized",
    'Error from provider: {"error":{"message":"denied","code":"invalid_api_key"}}',
    '{"name":"ProviderAuthError","data":{"message":"Denied"}}',
    '{"error":{"input":{"message":"x"},"message":"Invalid API key"}}',
    "Gateway said so: Your access token has expired",
    "Failed to send the prompt: HTTP 401", "Error message: access denied: Invalid API key"
  ]) {
    for (const engine of ENGINES) {
      const input = unstatusedFailure(engine, said);
      const failure = diagnoseAttemptFailure(input);
      assert.equal(failure.kind, "authentication-failure", `${engine} ${said}`);
      assert.ok(failure.message.endsWith(input.failure.message));
      assert.deepEqual(classifyAttemptFailure({ ...input, failure }), { class: "availability", rule: `${engine}.authentication-failure` });
    }
    // A generic 400 does not identify the cause.
    assert.equal(diagnoseAttemptFailure(unstatusedFailure("agy", `request failed (code 400): ${said}`)).kind, "authentication-failure", said);
  }
});

test("an error response's input field cannot supply a credential failure", () => {
  for (const said of [
    '{"error":{"message":"bad value","input":"Invalid API key"}}',
    // What a validation error repeats of the request.
    '{"error":{"message":"Invalid request","input":{"message":"Invalid API key"}}}', '{"error":{"message":"bad","input":{"error":{"code":"invalid_api_key"}}}}',
    '{"detail":[{"msg":"Field required","type":"missing","input":[{"message":"Invalid API key"}]}]}',
    'Unknown model "invalid_api_key" for provider "gateway".'
  ]) {
    for (const engine of ENGINES) {
      assert.notEqual(diagnoseAttemptFailure(unstatusedFailure(engine, said)).kind, "authentication-failure", `${engine} ${said}`);
    }
  }
});

test("credential words do not override an established availability diagnosis", () => {
  const cases: Array<[AttemptFailureEvidence, string]> = [
    [evidence({ engine: "codex", failure: { kind: "AppServerExitedError", message: "Recent stderr: 401 Unauthorized" } }), "codex.substrate-dead"],
    [evidence({ engine: "codex", failure: { kind: "CodexSubstrateRefusedError", message: "Recent stderr: HTTP 401" } }), "codex.substrate-refused"],
    [evidence({ engine: "claude", failure: { kind: "ClaudeDispatchError", message: "authentication failed" } }), "claude.dispatch-refused"],
    [evidence({ engine: "claude", failure: { kind: "claude-registration-timeout", message: "invalid_api_key" } }), "claude.no-registration"],
    [evidence({ engine: "codex", failure: { kind: "AppServerRequestError", message: "Recent stderr: HTTP 401" }, appServerDiagnostic: { code: "httpConnectionFailed" } }), "codex.provider-unreachable"]
  ];
  for (const [input, rule] of cases) {
    const failure = diagnoseAttemptFailure(input);
    assert.deepEqual(failure, input.failure);
    assert.deepEqual(classifyAttemptFailure({ ...input, failure }), { class: "availability", rule });
  }
});

test("a structured provider 401 outranks the retry-promise availability wrapper", () => {
  for (const status of [401, 429, 503, null]) {
    const input = evidence({
      engine: "codex",
      failure: { kind: "AppServerRetryPromiseBrokenError", message: "Reconnecting... unexpected status 401 Unauthorized" },
      appServerDiagnostic: { code: "responseStreamDisconnected", httpStatusCode: status }
    });
    const failure = diagnoseAttemptFailure(input);
    if (status === 401) {
      assert.equal(failure.kind, "authentication-failure");
      assert.match(failure.message, /codex login/);
      assert.ok(failure.message.includes(input.failure.message));
      assert.deepEqual(classifyAttemptFailure({ ...input, failure }), { class: "availability", rule: "codex.authentication-failure" });
    } else {
      assert.deepEqual(failure, input.failure);
      assert.equal(classifyAttemptFailure({ ...input, failure }).class, "availability");
    }
  }
});


test("unknown-model diagnoses preserve engine evidence and name the engine model picker", () => {
  for (const engine of ["codex", "claude"] as const) {
    const input = evidence({ engine,
      failure: { kind: engine === "claude" ? "claude-worker-diagnostic" : "AppServerRequestError", message: "API Error: 400 unknown provider for model bad" },
      appServerDiagnostic: engine === "codex" ? { code: "modelNotFound" } : null,
      diagnostics: engine === "claude" ? { apiError: { status: 400, code: "invalid_request" } } : undefined
    });
    const failure = diagnoseAttemptFailure(input);
    assert.equal(failure.kind, "model-not-found");
    assert.ok(failure.message.includes(`run \`${engine}\` and use /model`));
    assert.ok(failure.message.includes(input.failure.message));
    assert.deepEqual(classifyAttemptFailure({ ...input, failure }), { class: "unclassified", rule: `${engine}.model-not-found` });
  }
  for (const [kind, status, message] of [
    ["claude-worker-diagnostic", 400, "API Error: 400 invalid request"],
    ["claude-worker-diagnostic", 503, "unknown provider for model bad"],
    ["claude-worker-diagnostic", 401, "unknown provider for model bad"],
    ["claude-collection-error", 400, "unknown provider for model bad"],
    ["claude-worker-diagnostic", null, "the worker mentioned a model"]
  ] as const) {
    const failure = diagnoseAttemptFailure(evidence({ engine: "claude", failure: { kind, message }, diagnostics: { apiError: { status, code: null } } }));
    assert.notEqual(failure.kind, "model-not-found");
  }
});

test("a lost held worker is one recognised rule on every engine, and never availability", () => {
  for (const engine of ["codex", "claude", "opencode"] as const) {
    assert.deepEqual(
      classifyAttemptFailure(evidence({ engine, failure: { kind: "session-lost", message: "the held worker is gone" } })),
      { class: "unclassified", rule: "session.lost" }
    );
  }
});

test("a lost held worker keeps its kind whatever the session's last diagnostic said", () => {
  const failure = { kind: "session-lost", message: "the session left the roster after: 401 Unauthorized" };
  assert.deepEqual(
    diagnoseAttemptFailure(evidence({ engine: "claude", failure, diagnostics: { apiError: { status: 401, code: "authentication_error" } } })),
    failure
  );
});

test("only a failure a retry would meet again settles its call without one", () => {
  for (const kind of ["CodexSchemaSubsetUnsupportedError", "session-lost"]) {
    assert.equal(settlesWithoutRetry({ kind }), true, kind);
  }
  for (const kind of ["empty-output", "claude-valve-error", "claude-poll-timeout", "TurnTimeoutError", "AppServerExitedError"]) {
    assert.equal(settlesWithoutRetry({ kind }), false, kind);
  }
});


test("a provider effort rejection in the structured payload settles without a retry or chain advance", () => {
  const error = appServerErrorFromPayload("turn", { code: "badRequest", message: "Unsupported value minimal for this model",
    data: { param: "reasoning.effort", supported_values: ["none", "low", "high"] } });
  const original = evidence({ engine: "codex", failure: { kind: error.name, message: error.message }, appServerDiagnostic: appServerDiagnosticOf(error) });
  const failure = diagnoseAttemptFailure(original);
  assert.equal(failure.kind, "effort-rejected");
  assert.equal(settlesWithoutRetry(failure), true);
  assert.deepEqual(classifyAttemptFailure({ ...original, failure }), { class: "unclassified", rule: "effort.rejected" });
});

test("effort words from workers, lost sessions and substrate errors never become a provider refusal", () => {
  for (const kind of ["invalid-json", "schema-validation", "empty-output", "session-lost", "AppServerExitedError", "TurnTimeoutError"]) {
    const failure = { kind, message: "The worker wrote: invalid effort level" };
    assert.deepEqual(diagnoseAttemptFailure(evidence({ engine: "codex", failure })), failure);
  }
  const failure = { kind: "claude-worker-diagnostic", message: "invalid reasoning_effort" };
  assert.deepEqual(diagnoseAttemptFailure(evidence({ engine: "claude", failure })), failure);
  assert.deepEqual(diagnoseAttemptFailure(evidence({ engine: "claude", failure: { ...failure, kind: "session-lost" },
    diagnostics: { apiError: { status: 400, code: "invalid_request_error" } } })), { ...failure, kind: "session-lost" });
});

test("Claude effort rejection needs the synthetic API request-refusal evidence", () => {
  const failure = { kind: "claude-worker-diagnostic", message: "Invalid reasoning_effort: supported values are low and high" };
  for (const status of [400, 422]) {
    assert.equal(diagnoseAttemptFailure(evidence({ engine: "claude", failure,
      diagnostics: { apiError: { status, code: "invalid_request_error" } } })).kind, "effort-rejected");
  }
  for (const status of [401, 429, 503]) {
    assert.notEqual(diagnoseAttemptFailure(evidence({ engine: "claude", failure,
      diagnostics: { apiError: { status, code: "invalid_request_error" } } })).kind, "effort-rejected");
  }
});

test("Codex effort rejection reads the provider's typed error rather than arbitrary payload text", () => {
  const failure = { kind: "AppServerRequestError", message: "failed" };
  const provider = { error: { type: "invalid_request_error", message: "Unsupported reasoning.effort minimal" } };
  const payload = JSON.stringify({ error: { message: JSON.stringify(provider) } });
  assert.equal(diagnoseAttemptFailure(evidence({ engine: "codex", failure,
    appServerDiagnostic: { code: "other", payload } })).kind, "effort-rejected");
  for (const arbitrary of ["invalid effort level", JSON.stringify({ text: "invalid effort level" }), JSON.stringify(provider)]) {
    assert.deepEqual(diagnoseAttemptFailure(evidence({ engine: "codex", failure,
      appServerDiagnostic: { code: "other", payload: arbitrary } })), failure);
  }
});

test("echoed worker text inside a provider error is not an effort refusal", () => {
  const failure = { kind: "AppServerRequestError", message: "request failed" };
  const provider = { error: { type: "invalid_request_error", message: "missing input",
    request: { prompt: "invalid effort level" } } };
  const payload = JSON.stringify({ error: { message: JSON.stringify(provider) } });
  assert.deepEqual(diagnoseAttemptFailure(evidence({ engine: "codex", failure,
    appServerDiagnostic: { code: "other", payload } })), failure);
});

test("an opencode run error is classed by the condition opencode names, then by its HTTP status", () => {
  const failure = { kind: "opencode-run-error", message: "opencode run failed: refused" };
  const classed = (opencode: JsonObject) => {
    const input = evidence({ engine: "opencode", failure, diagnostics: { opencode } });
    const diagnosed = diagnoseAttemptFailure(input);
    return [diagnosed.kind, classifyAttemptFailure({ ...input, failure: diagnosed }).rule];
  };
  const kept = "opencode-run-error";
  for (const [diagnostic, expected] of [
    // OpenAI reports an exhausted balance as a 429.
    [{ error_type: "provider.quota", http_status: 429 }, [kept, "opencode.usage-limit"]],
    [{ error_type: "provider.go-limit" }, [kept, "opencode.usage-limit"]],
    [{ error_type: "provider.rate-limit" }, [kept, "opencode.rate-limit"]],
    [{ error_type: "provider.internal" }, [kept, "opencode.provider-internal-error"]],
    [{ error_type: "provider.transport" }, [kept, "opencode.provider-unreachable"]],
    [{ error_type: "provider.auth" }, ["authentication-failure", "opencode.authentication-failure"]],
    [{ error_type: "provider.auth", http_status: 401 }, ["authentication-failure", "opencode.authentication-failure"]],
    [{ error_type: "provider.auth", http_status: 403 }, [kept, "opencode.run-error"]],
    [{ error_type: "provider.no-route" }, [kept, "opencode.run-error"]],
    [{ http_status: 503 }, [kept, "opencode.provider-internal-error"]]
  ] as const) {
    assert.deepEqual(classed(diagnostic), expected, JSON.stringify(diagnostic));
  }
});

test("both opencode retry bounds preserve the provider's refusal inside a generic failure", () => {
  for (const reason of ["was silent for 900000ms after a promised retry", "promised 5 retries in a row without progress"]) {
    const failure = { kind: "opencode-retry-promise-broken", message: `opencode ${reason}: {"error":"invalid_grant"}` };
    const input = evidence({ engine: "opencode", failure, diagnostics: { opencode: { error_type: "provider.internal" } } });
    assert.match(diagnoseAttemptFailure(input).message, /opencode auth login/);
  }
});

test("a retry promise opencode broke is an availability failure whatever it was retrying on, save refused credentials", () => {
  const failure = { kind: "opencode-retry-promise-broken", message: "opencode was silent for 900000ms after a promised retry: refused" };
  for (const [opencode, kind, rule] of [
    [{ error_type: "provider.quota", http_status: 429 }, failure.kind, "opencode.retry-promise-broken"],
    [{ error_type: "provider.transport" }, failure.kind, "opencode.retry-promise-broken"],
    [{ error_type: "provider.auth", http_status: 401 }, "authentication-failure", "opencode.authentication-failure"]
  ] as const) {
    const input = evidence({ engine: "opencode", failure, diagnostics: { opencode } });
    const diagnosed = diagnoseAttemptFailure(input);
    assert.equal(diagnosed.kind, kind);
    assert.deepEqual(classifyAttemptFailure({ ...input, failure: diagnosed }), { class: "availability", rule });
  }
});

test("a variant opencode 2 does not offer settles as an effort rejection", () => {
  const failure = { kind: "opencode-run-error", message: "opencode run failed: Variant unavailable for gateway/gpt-6-luna: bogus" };
  const diagnosed = diagnoseAttemptFailure(evidence({ engine: "opencode", failure, diagnostics: { opencode: { error_type: "provider.no-route" } } }));
  assert.deepEqual(diagnosed, { kind: "effort-rejected", message: failure.message });
  assert.equal(settlesWithoutRetry(diagnosed), true);
  const named = { ...failure, message: "opencode run failed: Variant unavailable for auth-gateway/api-key-model: bogus" };
  assert.deepEqual(diagnoseAttemptFailure(evidence({ engine: "opencode", failure: named, diagnostics: { opencode: { error_type: "provider.no-route" } }, lean: true })),
    { kind: "effort-rejected", message: named.message }, "a name is not the provider speaking of a credential");
});
