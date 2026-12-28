import { requestFaultCode } from "./request-fault.js";

/** Codex can prefix the same HTTP failure with "stream error:" on a streaming request. */
const HTTP_FAILURE = /^(?:(?:unexpected )?HTTP(?: status)?|(?:unexpected |Request failed with )?status(?: code)?|API Error)[: ]+([45]\d\d)\b/i;

function response(body: string): Record<string, unknown> | undefined {
  if (!body.startsWith("{") && !body.startsWith("[")) return undefined;
  try {
    const value: unknown = JSON.parse(body.slice(0, body.lastIndexOf(body.startsWith("[") ? "]" : "}") + 1));
    const first: unknown = Array.isArray(value) ? value[0] : value;
    return isRecord(first) ? first : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A gateway can pass on the original status inside the error. */
function responseStatus(error: Record<string, unknown>): number | undefined {
  return [error.status, error.statusCode, error.code].find((value): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599);
}

/** Read a provider error and any separately carried response body. Keep
 * codes, never the rest of a detail object or an arbitrary error label. */
export function providerFields(...values: unknown[]): { status?: number; codes: string[] } {
  let status: number | undefined;
  const codes = new Set<string>();
  for (const value of values) {
    const body = typeof value === "string" ? response(value.trim()) : Array.isArray(value) ? value[0] as unknown : value;
    if (!isRecord(body)) continue;
    status ??= responseStatus(body);
    const error = isRecord(body.error) ? body.error : body;
    status ??= responseStatus(error);
    for (const field of [error.code, error.type, error.status, error.reason]) {
      if (typeof field !== "string") continue;
      const code = isCode(field) ? field : requestFaultCode(field);
      if (code) codes.add(code);
    }
    if (error.name === "ProviderAuthError") codes.add(error.name);
    if (isCode(body.error)) codes.add(body.error);
    // Google puts the specific reason in google.rpc.ErrorInfo alongside
    // other detail types. Only the immediate reason describes the error.
    if (Array.isArray(error.details)) {
      for (const detail of error.details) {
        if (isRecord(detail) && isCode(detail.reason)) codes.add(detail.reason);
      }
    }
  }
  return { ...(status === undefined ? {} : { status }), codes: [...codes] };
}

function isCode(value: unknown): value is string {
  return typeof value === "string" && /^[\w.-]{1,64}$/.test(value);
}

const REFUSAL_CODE = /^(?:(?:invalid|incorrect|expired|revoked|missing)[_-](?:api[_-]key|token|credentials?)|api[_-]key[_-](?:invalid|expired|revoked|disabled)|token[_-](?:expired|revoked)|authentication[_-](?:error|failed|required)|unauthenticated|ProviderAuthError|auth_failed|model_request_auth_missing)$/i;

// Engine and SDK diagnostics. Match a known phrase, without interpreting the surrounding prose.
const REFUSALS = [
  /\b(?:HTTP|status code) 401\b|\b401 Unauthorized\b/i,
  /\b(?:invalid (?:x-)?api key|incorrect api key provided|missing api key|no api key provided|missing bearer or basic authentication)\b/i,
  /\bapi key is missing(?:$|[.,]| or not configured)|\bapi key not valid\./i,
  /\baccess token has expired\b|\bauthentication (?:failed|error)\b|^invalid token\.?$/i,
  /^(?:Missing auth header|Could not load the default credentials|The security token included in the request is invalid)\b/i
];

/** agy's own allowance notices distinguish a spent balance from a temporary rate limit. */
const QUOTA_REACHED = /^(?:(?:individual|third-party) quota reached|you have exhausted your (?:quota|capacity)|your (?:organization's )?prepaid balance is insufficient|resource has been used up)\b/i;

export type ProviderCause = "authentication-failure" | "usage-limit" | "rate-limit" | "overloaded" |
  "provider-internal-error" | "provider-unreachable" | "request";

/** Read the same provider response the same way on every transport. */
export function providerCause(status: number | null | undefined, codes: readonly unknown[], messages: string[]): ProviderCause | undefined {
  const names = codes.filter((code): code is string => typeof code === "string");
  const words = messages.flatMap((message) => {
    const text = message.trim().replace(/^stream error:\s*/i, "");
    const http = HTTP_FAILURE.exec(text);
    if (http) status ??= Number(http[1]);
    const content = http
      ? text.slice(http[0].length).replace(/^[^:{[\n]*:\s*/, "").trimStart()
      : text.replace(/^Error from provider:\s*/i, "");
    const body = response(content);
    if (!body) return [message];
    const fields = providerFields(body);
    names.push(...fields.codes);
    status ??= fields.status;
    const error = isRecord(body.error) ? body.error : body;
    return [error.message, body.error_description, body.error].filter((word): word is string => typeof word === "string");
  });

  if (status === 401) return "authentication-failure";
  const quotaNotice = words.some((text) => QUOTA_REACHED.test(text));
  if (status === 429 && quotaNotice) return "usage-limit";
  if (status === 402 || names.some((name) => /^(?:insufficient_quota|quota_exceeded|usage_limit_exceeded|billing_error)$/i.test(name))) return "usage-limit";
  if (status === 429 || names.some((name) => /^(?:rate_limit(?:ed|_error|_exceeded)?|model_rate_limited|resource_exhausted)$/i.test(name))) return "rate-limit";
  if (names.some((name) => REFUSAL_CODE.test(name))) return "authentication-failure";
  // Google's bad-key response uses INVALID_ARGUMENT, just like a malformed request.
  if (status === 400 && names.includes("INVALID_ARGUMENT") &&
      words.some((text) => text.startsWith("API key not valid. Please pass a valid API key."))) return "authentication-failure";
  if (names.some(requestFaultCode)) return "request";
  if (names.some((name) => /^(?:network_error|connection_error|ECONNREFUSED|ECONNRESET|ETIMEDOUT)$/i.test(name))) return "provider-unreachable";
  if (names.some((name) => /^(?:overloaded_error|provider_overloaded)$/i.test(name))) return "overloaded";
  if (status == null && names.includes("server_error")) return "provider-internal-error";
  if (status === 408 || (status != null && status >= 500 && status <= 599)) return "provider-internal-error";
  if (status != null && ![400, 403, 407, 422].includes(status)) return undefined;
  if (names.some((name) => /^(?:permission_error|permission_denied|insufficient_permissions)$/i.test(name))) return "request";
  if (quotaNotice && (status == null || names.includes("FAILED_PRECONDITION"))) return "usage-limit";
  if (words.some((text) => REFUSAL_CODE.test(text) || REFUSALS.some((phrase) => phrase.test(text)))) return "authentication-failure";
  return undefined;
}
