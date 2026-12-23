import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { SubstrateRefusedError } from "./errors.js";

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

/** The words that name a credential's variable, on any engine: `OPENAI_API_KEY`, `GATEWAY_AUTH`, `APITOKEN_2`. */
const CREDENTIAL_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|AUTHORI[SZ]ATION|CREDENTIALS?|BEARER|JWT)(_|\d|$)/i;

/** An inline value that shows itself to be an address, a path, a number or a switch, and so no key. */
const PLAIN_SETTING = /^([a-z][a-z0-9+.-]*:\/\/.*|(~|\.{0,2})\/.*|[\d.]+|true|false)$/i;

/** The length at which a value under a name that says nothing is taken for a key. */
const KEY_LENGTH = 16;

/** The length below which a value is too ordinary a string to replace wherever it appears. */
const MASKED_LENGTH = 8;

/** The variables Claude Code signs its model requests with. Any other credential a Claude worker is given is for its tools. */
const CLAUDE_CREDENTIALS: ReadonlySet<string> = new Set([
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK"
]);

/** A credential declared for an engine's workers: where it is kept, and never its value. */
export interface DeclaredCredential {
  /** The declaration, as a `worker_environment` key. */
  entry: string;
  /** The file the value is read from, as declared; null for a value written inline. */
  file: string | null;
}

/**
 * The declarations that may be the credential an engine's workers sign their
 * model requests with. Claude Code fixes those variables' names, and also
 * sends whatever headers `ANTHROPIC_CUSTOM_HEADERS` holds. On the other
 * engines the model provider's own configuration chooses the name, which can
 * be anything, so every declaration that could be a credential is returned
 * (`mayBeCredential`), and one of them may serve a worker's tools instead. A
 * variable declared empty supplies nothing.
 */
export function declaredCredentials(
  engine: EngineName,
  declared: Readonly<Record<string, WorkerVariable>> | undefined
): DeclaredCredential[] {
  return Object.entries(declared ?? {})
    .filter(([name, value]) => value !== "" && (engine === "claude" ? isClaudeCredential(name, value) : mayBeCredential(name, value)))
    .map(([name, value]) => ({ entry: entryOf(engine, name), file: typeof value === "string" ? null : value.file }));
}

function isClaudeCredential(name: string, value: WorkerVariable): boolean {
  return CLAUDE_CREDENTIALS.has(name) ||
    (name === "ANTHROPIC_CUSTOM_HEADERS" && (typeof value !== "string" || /^\s*[\w-]*(authorization|api-?key|token)\s*:/im.test(value)));
}

/**
 * Whether a declaration could hold a credential: its name says so, its value
 * is kept in a file, or its value is as long as a key and is not plainly
 * some other setting.
 */
function mayBeCredential(name: string, value: WorkerVariable): boolean {
  return typeof value !== "string" || CREDENTIAL_NAME.test(name) || (value.length >= KEY_LENGTH && !PLAIN_SETTING.test(value));
}

function entryOf(engine: EngineName, name: string): string {
  return `worker_environment.${engine}.${name}`;
}

/** A credential value a worker has been given, and the `worker_environment` key that declares it. */
interface CredentialReading {
  engine: EngineName;
  entry: string;
  value: string;
}

/**
 * Every credential value this process has given a worker. A key file can be
 * replaced while a worker still holds the key it was started with, so the
 * values are remembered as they are read.
 */
const readings = new Map<string, CredentialReading>();

/** The credential values given to workers so far, `engine`'s own last, so that its entry names a value several engines share. */
export function credentialReadings(engine: EngineName): CredentialReading[] {
  const all = [...readings.values()];
  return [...all.filter((reading) => reading.engine !== engine), ...all.filter((reading) => reading.engine === engine)];
}

function rememberCredential(engine: EngineName, name: string, declared: WorkerVariable, value: string): void {
  if (value.length >= MASKED_LENGTH && !PLAIN_SETTING.test(value) &&
      (mayBeCredential(name, declared) || (engine === "claude" && isClaudeCredential(name, declared)))) {
    const entry = entryOf(engine, name);
    readings.set(`${entry}\0${value}`, { engine, entry, value });
  }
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

function readValueFile(entry: string, file: string): string {
  const refuse = (reason: string, cause?: unknown): SubstrateRefusedError =>
    new SubstrateRefusedError(`${entry} takes its value from ${file}, ${reason}`, cause === undefined ? undefined : { cause });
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
