import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { SubstrateRefusedError } from "./errors.js";
import { withoutJsonComments } from "./opencode-json.js";

import type { EngineName, EngineWorkerEnvironment, WorkerVariable } from "./types.js";

/**
 * An engine's declared variables with every value in hand: one written
 * inline as it stands, one kept in a file read from it now, without the line
 * endings that close the file.
 *
 * A file that gives no usable value refuses the dispatch before any worker
 * exists. Launching without the variable would send the worker to its
 * provider with no credential, or with an inherited one the declaration was
 * there to replace. The refusal names the entry and the file, and never
 * quotes what the file holds.
 */
export function readWorkerVariables(
  engine: EngineName,
  declared: Readonly<Record<string, WorkerVariable>> | undefined
): Record<string, string> {
  return Object.fromEntries(Object.entries(declared ?? {}).map(([name, declaration]) => {
    const value = typeof declaration === "string" ? declaration : readValueFile(entryOf(engine, name), declaration.file);
    rememberCredential(engine, name, declaration, value);
    return [name, value];
  }));
}

/**
 * The absolute path a declaration's `file` names, or null where it names
 * none. A path is absolute or starts at the home directory (`~/`): the
 * configuration serves runs started anywhere, so a relative path would name
 * a different file in each.
 */
export function valueFilePath(file: string): string | null {
  if (file.startsWith("~/")) return path.join(homedir(), file.slice(2));
  return path.isAbsolute(file) ? file : null;
}

/** The words that name a credential, in a variable or a header: `OPENAI_API_KEY`, `GATEWAY_AUTH`, `X-Access-Token`. */
const CREDENTIAL_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|AUTHORI[SZ]ATION|CREDENTIALS?|BEARER|JWT|COOKIE)([_-]|\d|$)/i;

/** The variables Claude Code signs its model requests with. */
const CLAUDE_CREDENTIALS: ReadonlySet<string> = new Set([
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK"
]);

/** Headers Claude Code sends beside whatever it signs with, one `Name: value` to a line. */
const CLAUDE_HEADERS = "ANTHROPIC_CUSTOM_HEADERS";

/** A credential declared for an engine's workers: where it is kept, and never its value. */
export interface DeclaredCredential {
  /** The declaration, as a `worker_environment` key. */
  entry: string;
  /** The file the value is read from, as declared; null for a value written inline. */
  file: string | null;
  /** Whether the engine is known to sign with it. Otherwise the provider may read another entry, or none. */
  certain: boolean;
}

/**
 * The declarations that may be the credential an engine's workers sign their
 * model requests with, the likeliest first. Claude Code fixes those
 * variables' names; a gateway may also read a credential from the headers it
 * is told to send. On the other engines the model provider's own
 * configuration chooses the variable and can call it anything, so every
 * declaration is returned that is not plainly some other setting. A variable
 * declared empty supplies nothing.
 */
export function declaredCredentials(
  engine: EngineName,
  declared: Readonly<Record<string, WorkerVariable>> | undefined
): DeclaredCredential[] {
  const found = Object.entries(declared ?? {})
    .filter(([name, declaration]) => {
      if (declaration === "") return false;
      if (engine !== "claude") return isLikelyCredential(name, declaration) || !isPlainSetting(declaration as string);
      return CLAUDE_CREDENTIALS.has(name) || (name === CLAUDE_HEADERS && sendsCredentialHeader(entryOf(engine, name), declaration));
    });
  const likely = found.filter(([name, declaration]) => isLikelyCredential(name, declaration));
  return [...likely, ...found.filter((candidate) => !likely.includes(candidate))].map(([name, declaration]) => ({
    entry: entryOf(engine, name),
    file: typeof declaration === "string" ? null : declaration.file,
    certain: CLAUDE_CREDENTIALS.has(name) && engine === "claude"
  }));
}

/** Whether a declaration's name says it is a credential, or its value is kept in a file as a credential should be. */
function isLikelyCredential(name: string, declaration: WorkerVariable): boolean {
  return typeof declaration !== "string" || CREDENTIAL_NAME.test(name);
}

/** Whether a value is plainly a switch, a path or an address with no credential in it. */
function isPlainSetting(value: string): boolean {
  return /^(true|false)$/i.test(value) || isPath(value) || (isUrl(value) && urlCredentials(value).length === 0);
}

/** A key can start with a slash too, as base64 does, so an absolute path is one that is there. */
function isPath(value: string): boolean {
  return /^(~|\.{1,2})\//.test(value) || (value.startsWith("/") && existsSync(value));
}

function isUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(value);
}

/** The password and the credential parameters written into an address. */
function urlCredentials(value: string): string[] {
  if (!URL.canParse(value)) return [];
  const url = new URL(value);
  return [url.password, ...[...url.searchParams].filter(([name]) => CREDENTIAL_NAME.test(name)).map(([, parameter]) => parameter)]
    .filter((part) => part !== "");
}

/** The headers that describe a request or its sender. Any other can be the one a gateway reads a credential from. */
const DESCRIPTIVE_HEADER = new RegExp("^(?:accept(?:-.+)?|content-.+|user-agent|referer|origin|cache-control|traceparent|tracestate|baggage|anthropic-(?:beta|version)|" +
  "(?:.+-)?(?:(?:trace|span|request|correlation|session|user|team|org|organi[sz]ation|project|tenant|client|app)(?:-(?:id|name))?|" +
  "version|environment|env|region|source|title|tags?|metadata))$", "i");

/** The credentials among the headers in a value; none where the value is not a list of headers. */
function headerCredentials(value: string): string[] {
  return value.split(/\r?\n/).flatMap((line) => {
    const [, name, sent] = /^\s*([\w-]+)\s*:(?!\/\/)\s*(.+?)\s*$/.exec(line) ?? [];
    return name !== undefined && sent !== undefined && isCredentialHeader(name, sent) ? [sent] : [];
  });
}

function isCredentialHeader(name: string, sent: string): boolean {
  return CREDENTIAL_NAME.test(name) || !(DESCRIPTIVE_HEADER.test(name) || isPlainSetting(sent));
}

/** A value that is a JSON object or list, comments allowed, as opencode's configuration is when a variable holds it; null for any other. */
function jsonIn(value: string): object | null {
  if (!/^(?:[{[]|\/[/*])/.test(value)) return null;
  try {
    const parsed: unknown = JSON.parse(withoutJsonComments(value));
    return typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** The fields that hold a credential in opencode's stored sign-ins, beside those whose name says so. */
const SIGN_IN_FIELD = /^(?:access|refresh)$/i;

/** The credentials in JSON: in a field named like one, among the headers it says to send, and in an address. */
function jsonCredentials(value: unknown, field = "", inHeaders = false): string[] {
  if (typeof value === "string") {
    // `{env:NAME}` and `{file:path}` say where opencode finds the key.
    if (/\{(?:env|file):/.test(value)) return [];
    const named = inHeaders ? isCredentialHeader(field, value) : CREDENTIAL_NAME.test(field) || SIGN_IN_FIELD.test(field);
    return named ? [value] : isUrl(value) ? urlCredentials(value) : [];
  }
  if (typeof value !== "object" || value === null) return [];
  // What a list holds goes by the name of the list.
  if (Array.isArray(value)) return value.flatMap((item) => jsonCredentials(item, field, inHeaders));
  return Object.entries(value).flatMap(([name, item]) => jsonCredentials(item, name, /headers$/i.test(field)));
}

/** The key in a value that has its scheme before it, `Bearer <key>`. */
function afterScheme(value: string): string[] {
  const [, key] = /^(?:bearer|basic|token|key|apikey|digest)\s+(\S+)$/i.exec(value.trim()) ?? [];
  return key === undefined ? [] : [key];
}

/** Judged for a file by what its workers were last given from it, and assumed where nothing has been read. */
function sendsCredentialHeader(entry: string, declaration: WorkerVariable): boolean {
  const value = typeof declaration === "string" ? declaration : lastRead.get(entry);
  return value === undefined || headerCredentials(value).length > 0;
}

function entryOf(engine: EngineName, name: string): string {
  return `worker_environment.${engine}.${name}`;
}

/** A value a worker has been given that may be a credential, and the `worker_environment` key that declares it. */
export interface CredentialReading {
  engine: EngineName;
  entry: string;
  /** The value, the same without the spaces around it, and each part of it that a provider could quote as the key. */
  values: string[];
  /** False where the declaration may well be an ordinary setting, by its name and its length. */
  likely: boolean;
}

/**
 * Every such value this process has given a worker. A key file can be
 * replaced while a worker still holds the key it was started with, so the
 * values are remembered as they are read.
 */
const readings = new Map<string, CredentialReading>();
/** The value last read for each entry. */
const lastRead = new Map<string, string>();

/** The credential values given to workers so far. Only ever added to. */
export function credentialReadings(): ReadonlyMap<string, CredentialReading> {
  return readings;
}

/** The length from which a value under a name that says nothing is likely a key. */
const KEY_LENGTH = 16;

function rememberCredential(engine: EngineName, name: string, declaration: WorkerVariable, value: string): void {
  const entry = entryOf(engine, name);
  lastRead.set(entry, value);
  const key = `${entry}\0${value}`;
  const known = readings.get(key);
  const named = isLikelyCredential(name, declaration);
  // A provider quotes a key without the spaces around it, which a key file can easily end in.
  const trimmed = value.trim();
  if (known?.likely === true || trimmed === "" || /^(true|false)$/i.test(trimmed) || isPath(trimmed)) return;
  const json = jsonIn(trimmed);
  const parts = json !== null ? jsonCredentials(json) : isUrl(trimmed) ? urlCredentials(trimmed) : headerCredentials(trimmed);
  // A part is sent, and quoted, without the spaces around it too.
  const within = parts.flatMap((part) => [part, part.trim()]).filter((part) => part.trim() !== "" && !/^(true|false)$/i.test(part.trim()));
  if (within.length === 0 && (isUrl(trimmed) || (!named && isPlainSetting(trimmed)))) return;
  const likely = named || within.length > 0 || trimmed.length >= KEY_LENGTH;
  const values = [value, trimmed, ...within];
  // Several words under a credential's name can be a key and what goes with it; under any other name they are text.
  const words = named && json === null && within.length === 0 && /\s/.test(trimmed) ? trimmed.split(/\s+/).filter((word) => word.length >= KEY_LENGTH) : [];
  readings.set(key, { engine, entry, values: [...new Set([...values, ...values.flatMap(afterScheme), ...words])], likely });
}

/**
 * The entries, as `worker_environment` keys, whose inline value looks like a
 * credential. Judged by the variable's name, and by a value long enough to
 * be a key and not a path, so that a placeholder a gateway ignores
 * (`unused`) and a pointer to a key file pass.
 */
export function inlineCredentialEntries(environment: EngineWorkerEnvironment): string[] {
  return Object.entries(environment).flatMap(([engine, variables]) =>
    Object.entries(variables)
      .filter(([name, value]) => typeof value === "string" &&
        /(KEY|TOKEN|SECRET|PASSWORD)$/i.test(name) && /^[^\s/~]\S{15,}$/.test(value))
      .map(([name]) => `worker_environment.${engine}.${name}`));
}

/** A declared value file that gives no usable value. Ensemble's own finding, recorded as any refused substrate is. */
export class ValueFileRefusedError extends SubstrateRefusedError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = SubstrateRefusedError.name;
  }
}

function readValueFile(entry: string, file: string): string {
  const refuse = (reason: string, cause?: unknown): ValueFileRefusedError =>
    new ValueFileRefusedError(`${entry} takes its value from ${file}, ${reason}`, cause === undefined ? undefined : { cause });
  const resolved = valueFilePath(file);
  if (resolved === null) throw refuse("which is neither an absolute path nor one starting with ~/");
  let content: string;
  try {
    // Reading a pipe or a terminal would wait for ever.
    if (!statSync(resolved).isFile()) throw refuse("which is not a regular file");
    content = readFileSync(resolved, "utf8");
  } catch (error) {
    if (error instanceof SubstrateRefusedError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw refuse(code === "ENOENT" ? "which does not exist" : `which cannot be read (${code ?? "unknown error"})`, error);
  }
  const value = content.replace(/[\r\n]+$/, "");
  if (value.length === 0) throw refuse("which is empty");
  // The system refuses such a value at spawn, in an error that quotes it.
  if (value.includes("\0")) throw refuse("which holds a NUL byte, so it cannot be an environment variable's value");
  return value;
}
