import { existsSync, readFileSync, statSync } from "node:fs";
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
  return Object.fromEntries(Object.entries(declared ?? {}).map(([name, value]) =>
    [name, typeof value === "string" ? value : readValueFile(`worker_environment.${engine}.${name}`, value.file)]));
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

/** The words that name a credential in a variable: `OPENAI_API_KEY`, `GATEWAY_AUTH`. */
const CREDENTIAL_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|AUTHORI[SZ]ATION|CREDENTIALS?|BEARER|JWT|COOKIE)(_|\d|$)/i;

/** The variables Claude Code signs its model requests with. */
const CLAUDE_CREDENTIALS: ReadonlySet<string> = new Set([
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK"
]);

/** Headers Claude Code sends beside whatever it signs with, which a gateway can read a credential from. */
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
 * variables' names. On the other engines the model provider's own
 * configuration chooses the variable and can call it anything, so every
 * declaration is returned that is not plainly some other setting. A variable
 * declared empty supplies nothing.
 */
export function declaredCredentials(
  engine: EngineName,
  declared: Readonly<Record<string, WorkerVariable>> | undefined
): DeclaredCredential[] {
  const signedWith = (name: string) => engine === "claude" && CLAUDE_CREDENTIALS.has(name);
  const named = (name: string, value: WorkerVariable) => typeof value !== "string" || CREDENTIAL_NAME.test(name);
  const found = Object.entries(declared ?? {}).filter(([name, value]) => value !== "" && (engine === "claude"
    ? signedWith(name) || name === CLAUDE_HEADERS
    : named(name, value) || !isPlainSetting(value as string)));
  return [...found.filter((entry) => named(...entry)), ...found.filter((entry) => !named(...entry))].map(([name, value]) => ({
    entry: `worker_environment.${engine}.${name}`,
    file: typeof value === "string" ? null : value.file,
    certain: signedWith(name)
  }));
}

/**
 * Whether a value is plainly a switch, a path or an address. An address can
 * carry a credential before an `@` or after a `?`, and a key can start with
 * a slash, as base64 does, so an absolute path is one that is there.
 */
function isPlainSetting(value: string): boolean {
  return /^(?:true|false|(?:~|\.{1,2})\/.*|[a-z][a-z0-9+.-]*:\/\/[^\s@?]+)$/i.test(value) || (value.startsWith("/") && existsSync(value));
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
