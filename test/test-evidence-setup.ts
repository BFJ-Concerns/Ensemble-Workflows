import { afterEach, beforeEach } from "node:test";

import { beginTestEvidence, endTestEvidence, testStartMarker } from "./failure-evidence.js";

/**
 * The suite runner loads this module ahead of every test file (`--import`).
 * Hooks registered here are on the file's root, so they run for each of its
 * tests and subtests. Suites, whose context has no diagnostics, leave no
 * evidence of their own.
 */
const directories = new WeakMap<object, string>();

beforeEach((t) => {
  if (!("diagnostic" in t)) return;
  const start = beginTestEvidence(t.fullName);
  if (start === undefined) return;
  directories.set(t, start.directory);
  t.diagnostic(testStartMarker + JSON.stringify(start));
});

afterEach((t) => {
  const directory = directories.get(t);
  if (directory === undefined || !("after" in t)) return;
  // Node runs a test's own `after` hooks next, in the order they were
  // registered. This one is last, so theirs still count as the test's.
  t.after(() => endTestEvidence(directory));
});
