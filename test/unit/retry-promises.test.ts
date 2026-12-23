import assert from "node:assert/strict";
import test from "node:test";

import { RetryPromiseWatch, type RetryPromiseSign } from "../../src/retry-promises.js";

test("the silence clock runs only while a retry promise is a command's last word, and starts again on any output", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const broken: string[] = [];
  const watch = new RetryPromiseWatch({
    silenceTimeoutMs: 1_000, maxConsecutive: 2, readLine: (line) => line === "other" ? null : line as RetryPromiseSign
  }, (how) => broken.push(how));

  t.mock.timers.tick(5_000);
  watch.observeLine("promise");
  t.mock.timers.tick(900);
  // Output that is no part of the turn, or not yet a whole line, is still not silence.
  watch.observeOutput();
  watch.observeLine("other");
  t.mock.timers.tick(900);
  watch.observeOutput();
  watch.observeLine("progress");
  t.mock.timers.tick(5_000);
  assert.deepEqual(broken, []);

  watch.observeLine("promise");
  t.mock.timers.tick(1_000);
  assert.deepEqual(broken, ["was silent for 1000ms after a promised retry"]);
  watch.clear();
  t.mock.timers.tick(5_000);
  assert.equal(broken.length, 1);
});

test("only progress resets the count of promises in a row", () => {
  const broken: string[] = [];
  const watch = new RetryPromiseWatch({
    silenceTimeoutMs: 1_000, maxConsecutive: 2, readLine: (line) => line === "other" ? null : line as RetryPromiseSign
  }, (how) => broken.push(how));
  for (const line of ["promise", "promise", "progress", "promise", "other", "promise"]) watch.observeLine(line);
  assert.deepEqual(broken, []);
  watch.observeLine("promise");
  assert.deepEqual(broken, ["promised 3 retries in a row without progress"]);
  watch.clear();
});
