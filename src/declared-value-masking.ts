import { credentialReadings } from "./worker-variables.js";

import type { EngineName } from "./types.js";

/**
 * A value from `engine`'s attempt with every declared credential Ensemble
 * has given a worker replaced by the name of its declaration,
 * `<worker_environment.…>`. A provider, a gateway or an engine can quote the
 * key it refuses, and what an attempt leaves behind is printed, archived and
 * repeated to the next worker. Text and plain data are copied. An error is
 * masked in place, with its cause and the evidence attached to it, because
 * its identity decides how the runtime handles it.
 */
export function maskDeclaredValues<T>(engine: EngineName, value: T): T {
  const replacements = maskedForms(engine);
  return replacements.length === 0 ? value : mask(value, replacements, new Map()) as T;
}

type Replacement = readonly [form: string, marker: string];

/** The part of a value with spaces in it that is long enough to be the key, as in `Bearer <key>`. */
const KEY_LENGTH = 16;

/** Each value as it can appear in a diagnostic, longest first so that no form leaves the end of a longer one. */
function maskedForms(engine: EngineName): Replacement[] {
  const forms = new Map<string, string>();
  for (const { value, entry } of credentialReadings(engine)) {
    const parts = /\s/.test(value) ? value.split(/\s+/).filter((part) => part.length >= KEY_LENGTH) : [];
    for (const plain of [value, ...parts]) {
      // A diagnostic can carry JSON inside a JSON string.
      const once = JSON.stringify(plain).slice(1, -1);
      for (const form of [plain, once, JSON.stringify(once).slice(1, -1)]) forms.set(form, `<${entry}>`);
    }
  }
  return [...forms].sort(([a], [b]) => b.length - a.length);
}

function mask(value: unknown, replacements: readonly Replacement[], seen: Map<object, unknown>): unknown {
  if (typeof value === "string") {
    return replacements.reduce((text, [form, marker]) => text.replaceAll(form, marker), value);
  }
  if (typeof value !== "object" || value === null) return value;
  const done = seen.get(value);
  if (done !== undefined) return done;
  if (value instanceof Error) {
    seen.set(value, value);
    // `message`, `stack` and `cause` are own properties, though not enumerable ones.
    for (const key of Object.getOwnPropertyNames(value)) {
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (property?.writable !== true) continue;
      const masked = mask(property.value, replacements, seen);
      if (masked !== property.value) Object.defineProperty(value, key, { ...property, value: masked });
    }
    return value;
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(mask(item, replacements, seen));
    return copy;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) copy[key] = mask(item, replacements, seen);
  return copy;
}
