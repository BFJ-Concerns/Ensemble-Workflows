import { beforeEach } from "node:test";

import { beginTestEvidence, recordTestStart } from "./failure-evidence.js";

/**
 * The suite runner loads this module ahead of every test file (`--import`).
 * A hook registered here is on the file's root, so it runs before each test.
 */
beforeEach((t) => {
  // Suites have a context without the test's own fields; only tests leave evidence.
  if (!("fullName" in t)) return;
  recordTestStart(t.fullName);
  beginTestEvidence(t.fullName);
});
