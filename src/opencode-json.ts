import type { JsonObject } from "./types.js";

/** Readers for the JSON opencode prints, whose shape nothing guarantees. */

export function parseObject(text: string): JsonObject | null {
  const parsed = parseJson(text);
  return isObject(parsed) ? parsed : null;
}

export function parseList(text: string): unknown[] | null {
  const parsed = parseJson(text);
  return Array.isArray(parsed) ? parsed : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function object(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** The plain JSON in a JSONC text, as opencode's configuration may be: its strings kept, its comments and trailing commas gone. */
export function withoutJsonComments(text: string): string {
  const string = /"(?:[^"\\]|\\.)*"/g.source;
  const comments = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g.source;
  const uncommented = text.replace(new RegExp(`(${string})|${comments}`, "g"), (_match, quoted?: string) => quoted ?? "");
  return uncommented.replace(new RegExp(`(${string})|,(?=\\s*[}\\]])`, "g"), (_match, quoted?: string) => quoted ?? "");
}
