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
 *
 * A `failed` attempt's evidence loses every declared value that may be a
 * credential. Elsewhere a value that may well be an ordinary setting stays,
 * since a transcript of good work would otherwise lose a common word.
 *
 * Mask what has already been classified: a declared value can be a word the
 * classifier reads.
 */
export function maskDeclaredValues<T>(engine: EngineName, value: T, evidence: "failed" | "transcript"): T {
  const masking = maskingFor(engine, evidence);
  return masking === null ? value : mask(value, masking, new Map()) as T;
}

interface Masking {
  pattern: RegExp;
  /** The values no ordinary identifier would hold, which are replaced inside one too; null where there are none. */
  unmistakable: RegExp | null;
  markers: ReadonlyMap<string, string>;
}

/** The length below which a value is replaced only in a failed attempt's evidence, being a common word anywhere else. */
const SHORTEST_IN_TRANSCRIPTS = 4;

/** The length from which a likely credential is replaced inside a longer word, and not only standing by itself. */
const DISTINCTIVE_LENGTH = 8;

/** The length from which a likely credential is unmistakable though it holds no digit. */
const UNMISTAKABLE_LENGTH = 16;

/**
 * The fields by which records are told apart. A declared value can be the
 * very word one holds (`result`), so an identifier there loses only an
 * unmistakable key. Anything else in one is a provider's text.
 */
const STRUCTURAL_FIELDS: ReadonlySet<string> = new Set([
  "type", "subtype", "method", "status", "role", "kind", "code", "name", "reason", "source"
]);

/** The fields that say what ran, whose value can also be a declared setting, such as a model's name. */
const IDENTITY_FIELDS: ReadonlySet<string> = new Set([
  "model", "modelID", "providerID", "resolvedModel", "resolvedEffort", "engine", "filename", "format"
]);

const maskings = new Map<string, { readings: number; masking: Masking | null }>();

function maskingFor(engine: EngineName, evidence: "failed" | "transcript"): Masking | null {
  const readings = credentialReadings();
  const kept = maskings.get(`${engine} ${evidence}`);
  if (kept?.readings === readings.size) return kept.masking;
  const markers = new Map<string, string>();
  const distinctive = new Set<string>();
  const unmistakable = new Set<string>();
  // The engine's own entries last, so that its entry names a value several engines share.
  for (const own of [false, true]) {
    for (const reading of readings.values()) {
      if ((reading.engine === engine) !== own || (evidence === "transcript" && !reading.likely)) continue;
      for (const plain of reading.values) {
        if (evidence === "transcript" && plain.length < SHORTEST_IN_TRANSCRIPTS) continue;
        // A diagnostic can carry JSON inside a JSON string.
        const once = JSON.stringify(plain).slice(1, -1);
        for (const form of [plain, once, JSON.stringify(once).slice(1, -1)]) {
          markers.set(form, `<${reading.entry}>`);
          if (!reading.likely || plain.length < DISTINCTIVE_LENGTH) continue;
          distinctive.add(form);
          if (plain.length >= UNMISTAKABLE_LENGTH || /\d/.test(plain)) unmistakable.add(form);
        }
      }
    }
  }
  const longestFirst = [...markers.keys()].sort((a, b) => b.length - a.length);
  const literalOf = (form: string) => form.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
  const forms = longestFirst.map((form) => {
    const literal = literalOf(form);
    return distinctive.has(form) ? literal : `(?<![A-Za-z0-9_])${literal}(?![A-Za-z0-9_])`;
  });
  const masking = forms.length === 0 ? null : {
    pattern: new RegExp(forms.join("|"), "g"),
    unmistakable: unmistakable.size === 0 ? null :
      new RegExp(longestFirst.filter((form) => unmistakable.has(form)).map(literalOf).join("|"), "g"),
    markers
  };
  maskings.set(`${engine} ${evidence}`, { readings: readings.size, masking });
  return masking;
}

function maskText(text: string, { pattern, markers }: Masking): string {
  return text.replace(pattern, (form) => markers.get(form) ?? form);
}

/** An identifier loses only a key that cannot be the identifier itself. */
function maskIdentifier(text: string, { unmistakable, markers }: Masking): string {
  return unmistakable === null ? text : text.replace(unmistakable, (form) => markers.get(form) ?? form);
}

/** JSON, whole or one value to a line, is masked as data, so that its structure survives. */
function maskString(text: string, masking: Masking): string {
  const masked = maskText(text, masking);
  if (masked === text) return text;
  const lines = text.split("\n");
  return [text, ...lines].some(isJsonContainer)
    ? isJsonContainer(text) ? maskJson(text, masking) : lines.map((line) => isJsonContainer(line) ? maskJson(line, masking) : maskText(line, masking)).join("\n")
    : masked;
}

function isJsonContainer(text: string): boolean {
  if (!/^\s*[{[]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function maskJson(text: string, masking: Masking): string {
  return JSON.stringify(mask(JSON.parse(text), masking, new Map()));
}

function mask(value: unknown, masking: Masking, seen: Map<object, unknown>): unknown {
  if (typeof value === "string") return maskString(value, masking);
  if (typeof value !== "object" || value === null) return value;
  const done = seen.get(value);
  if (done !== undefined) return done;
  if (value instanceof Error) {
    seen.set(value, value);
    // `message`, `stack` and `cause` are own properties, though not enumerable ones.
    for (const key of Object.getOwnPropertyNames(value)) {
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (property?.writable !== true) continue;
      const masked = maskField(key, property.value, masking, seen);
      if (masked !== property.value) Object.defineProperty(value, key, { ...property, value: masked });
    }
    return value;
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(mask(item, masking, seen));
    return copy;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) copy[maskIdentifier(key, masking)] = maskField(key, item, masking, seen);
  return copy;
}

function maskField(key: string, value: unknown, masking: Masking, seen: Map<object, unknown>): unknown {
  if (typeof value === "string") {
    if (IDENTITY_FIELDS.has(key) && !/\s/.test(value)) return value;
    if (STRUCTURAL_FIELDS.has(key) && /^[\w./@-]*$/.test(value)) return maskIdentifier(value, masking);
  }
  return mask(value, masking, seen);
}
