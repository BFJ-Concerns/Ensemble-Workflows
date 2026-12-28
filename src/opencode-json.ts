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

/** `over` laid on `base`, as opencode lays one configuration document on another. */
export function overlay(base: JsonObject, over: JsonObject): JsonObject {
  const merged = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const existing = merged[key];
    merged[key] = isObject(existing) && isObject(value) ? overlay(existing, value)
      // A provider or a model can bear the name too.
      : key === "variants" && Array.isArray(value) ? overlayVariants(list(existing), list(value)) : value;
  }
  return merged;
}

/** A model's variants are a list whose entries opencode matches by id. */
function overlayVariants(base: unknown[], over: unknown[]): unknown[] {
  const merged = [...base];
  for (const variant of over.filter(isObject)) {
    const index = merged.findIndex((entry) => object(entry).id === variant.id);
    if (index < 0) merged.push(variant);
    else merged[index] = overlay(object(merged[index]), variant);
  }
  return merged;
}
