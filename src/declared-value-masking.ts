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
  markers: ReadonlyMap<string, string>;
}

/** The length below which a value is replaced only in a failed attempt's evidence, being a common word anywhere else. */
const SHORTEST_IN_TRANSCRIPTS = 4;

/** The length from which a likely credential is replaced inside a longer word, and not only standing by itself. */
const DISTINCTIVE_LENGTH = 8;

/** The fields by which records are told apart and models identified. A provider does not quote a key in one. */
const STRUCTURAL_FIELDS: ReadonlySet<string> = new Set([
  "type", "subtype", "method", "status", "role", "kind", "code", "name", "reason", "model", "modelID", "providerID",
  "resolvedModel", "resolvedEffort", "engine", "source", "filename", "format"
]);

const maskings = new Map<string, { readings: number; masking: Masking | null }>();

function maskingFor(engine: EngineName, evidence: "failed" | "transcript"): Masking | null {
  const readings = credentialReadings();
  const kept = maskings.get(`${engine} ${evidence}`);
  if (kept?.readings === readings.size) return kept.masking;
  const markers = new Map<string, string>();
  const distinctive = new Set<string>();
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
          if (reading.likely && plain.length >= DISTINCTIVE_LENGTH) distinctive.add(form);
        }
      }
    }
  }
  const forms = [...markers.keys()].sort((a, b) => b.length - a.length).map((form) => {
    const literal = form.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
    return distinctive.has(form) ? literal : `(?<![A-Za-z0-9_])${literal}(?![A-Za-z0-9_])`;
  });
  const masking = forms.length === 0 ? null : { pattern: new RegExp(forms.join("|"), "g"), markers };
  maskings.set(`${engine} ${evidence}`, { readings: readings.size, masking });
  return masking;
}

function maskText(text: string, { pattern, markers }: Masking): string {
  return text.replace(pattern, (form) => markers.get(form) ?? form);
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
  for (const [key, item] of Object.entries(value)) copy[key] = maskField(key, item, masking, seen);
  return copy;
}

function maskField(key: string, value: unknown, masking: Masking, seen: Map<object, unknown>): unknown {
  return typeof value === "string" && STRUCTURAL_FIELDS.has(key) ? value : mask(value, masking, seen);
}
