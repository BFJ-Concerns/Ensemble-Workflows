import { beforeEach } from "node:test";

import { beginTestEvidence, endTestEvidence, testStartMarker } from "./failure-evidence.js";

/**
 * The suite runner loads this module ahead of every test file (`--import`).
 * A hook registered here is on the file's root, so it runs for each of its
 * tests and subtests. Suites, whose context has no diagnostics, leave no
 * evidence of their own.
 */
beforeEach((t) => {
  if (!("diagnostic" in t)) return;
  const start = beginTestEvidence(t.fullName);
  if (start === undefined) return;
  t.diagnostic(testStartMarker + JSON.stringify(start));
  // A test's `after` hooks run in the order they were registered, and one
  // registered by the first runs after all the test's own, whose evidence
  // is therefore still the test's.
  t.after(() => t.after(() => endTestEvidence(start.directory, t.signal.aborted)));
});
