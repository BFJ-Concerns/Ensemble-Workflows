import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { tap } from "node:test/reporters";
import { inspect } from "node:util";

import { suiteEvidenceVariable, testStartMarker, type TestStart } from "./failure-evidence.js";
import { perFilePath, shownTestFile, suiteEvidenceLayout, type TestOutcome } from "./suite-evidence.js";

import type { TestEvent } from "node:test/reporters";

type ResultEvent = Extract<TestEvent, { type: "test:pass" | "test:fail" }>;
/**
 * TAP in which each result names its test file and when the test started, as
 * `ok 3 - name (dist/test/unit/a.test.js, started 2026-01-02T03:04:05.678Z)`;
 * its duration is on the line below. A test that was skipped, and a file that
 * failed as a whole, give the time their file started. The suite runner's
 * evidence directory takes each test's outcome, each failure's whole error,
 * and what each file printed, its tests' diagnostics included.
 */
export default async function* suiteReporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string, void> {
  const root = process.env[suiteEvidenceVariable];
  if (root === undefined) throw new Error(`the suite reporter needs ${suiteEvidenceVariable}, which scripts/run-test-suite.mjs sets`);
  yield* tap(annotated(source, root) as Parameters<typeof tap>[0]) as AsyncIterable<string>;
}

async function* annotated(source: AsyncIterable<TestEvent>, root: string): AsyncGenerator<TestEvent> {
  const evidence = evidenceWriter(root);
  const fileStarts = new Map<string, string>();
  const names: string[] = [];
  // A test's diagnostics follow its result, and the first of them says when
  // it started, so each result waits for the event after it.
  let waiting: { event: ResultEvent; file: string; test: string } | undefined;
  const released = (start?: TestStart): ResultEvent => {
    const { event, file, test } = waiting!;
    waiting = undefined;
    const started = start !== undefined ? `started ${start.at}` : `file started ${fileStarts.get(file) ?? "at an unknown time"}`;
    evidence.settled(event, file, test, started, start?.directory);
    return { ...event, data: { ...event.data, name: `${event.data.name} (${shownTestFile(file)}, ${started})` } } as ResultEvent;
  };
  for await (const event of source) {
    switch (event.type) {
      // These arrive as they happen, not in their place among the results.
      case "test:dequeue":
        // Node queues each file as a test of its own, and says so at once.
        if (isWholeFile(event.data)) fileStarts.set(testFile(event.data), new Date().toISOString());
        yield event;
        continue;
      case "test:enqueue":
      case "test:complete":
        yield event;
        continue;
      case "test:stdout":
      case "test:stderr":
        evidence.printed(testFile(event.data), event.data.message);
        yield event;
        continue;
      case "test:diagnostic":
        if (event.data.message.startsWith(testStartMarker)) {
          if (waiting !== undefined) yield released(JSON.parse(event.data.message.slice(testStartMarker.length)) as TestStart);
          continue;
        }
    }
    if (waiting !== undefined) yield released();
    switch (event.type) {
      case "test:start":
        names.splice(event.data.nesting, Infinity, event.data.name);
        break;
      case "test:diagnostic":
        // The run's closing totals name no file.
        if (event.data.file !== undefined) evidence.diagnosed(testFile(event.data), event.data.message);
        break;
      case "test:pass":
      case "test:fail":
        names.splice(event.data.nesting, Infinity, event.data.name);
        waiting = { event, file: testFile(event.data), test: names.join(" > ") };
        continue;
    }
    yield event;
  }
  if (waiting !== undefined) yield released();
}

function isWholeFile(test: { name: string; nesting: number; file?: string | undefined; entryFile?: string | undefined }): boolean {
  return test.nesting === 0 && path.resolve(test.name) === testFile(test);
}

/** The file Node ran, which is not always the one that defines the test. Output events give it relative. */
function testFile(event: { file?: string | undefined; entryFile?: string | undefined }): string {
  return path.resolve(event.entryFile ?? event.file ?? "unknown file");
}

function evidenceWriter(root: string) {
  const failureDirectory = path.join(root, suiteEvidenceLayout.failures);
  mkdirSync(failureDirectory, { recursive: true });
  mkdirSync(path.join(root, suiteEvidenceLayout.output), { recursive: true });
  let failures = 0;
  /** The last settled test, whose diagnostics come next, and its failure's file where it has one. */
  let last: { test: string; error: string | undefined } | undefined;
  const printed = (file: string, message: string): void =>
    appendFileSync(perFilePath(root, suiteEvidenceLayout.output, file), message);
  return {
    printed,
    diagnosed(file: string, message: string): void {
      if (last?.error !== undefined) appendFileSync(last.error, `diagnostic: ${message}\n`);
      printed(file, `diagnostic of ${JSON.stringify(last?.test)}: ${message}\n`);
    },
    settled(event: ResultEvent, file: string, test: string, started: string, directory: string | undefined): void {
      const error = event.type === "test:fail" && event.data.todo === undefined
        ? event.data.details.error as Error & { failureType?: string }
        : undefined;
      const outcome: TestOutcome = {
        file, test, directory: directory ?? null, wholeFile: isWholeFile(event.data),
        // A parent that failed only through its subtests has no error of its own to show.
        result: error === undefined ? "passed" : error.failureType === "subtestsFailed" ? "subtests-failed" : "failed"
      };
      if (outcome.result === "failed") {
        outcome.error = path.join(failureDirectory, `${++failures}.txt`);
        writeFileSync(outcome.error, [
          `test: ${test}`,
          `file: ${file}`,
          `${started}, ran for ${event.data.details.duration_ms} ms`,
          "",
          inspect(error!.cause ?? error, { depth: 12, maxStringLength: null, maxArrayLength: null }),
          ""
        ].join("\n"));
      }
      last = { test, error: outcome.error };
      appendFileSync(path.join(root, suiteEvidenceLayout.outcomes), `${JSON.stringify(outcome)}\n`);
    }
  };
}
