import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { tap } from "node:test/reporters";
import { inspect } from "node:util";

import { perFilePath, suiteEvidenceVariable, testEvidenceLayout } from "./failure-evidence.js";
import { shownTestFile, suiteEvidenceLayout, type TestOutcome } from "./suite-evidence.js";

import type { TestEvent } from "node:test/reporters";

type ResultEvent = Extract<TestEvent, { type: "test:pass" | "test:fail" }>;
/**
 * TAP in which each result names its test file and when the test started, as
 * `ok 3 - name (dist/test/unit/a.test.js, started 2026-01-02T03:04:05.678Z)`;
 * its duration is on the line below. A test that was skipped, and a file that
 * failed as a whole, give the time their file started. The suite runner's
 * evidence directory takes each test's outcome, each failure's whole error,
 * and what each file printed.
 */
export default async function* suiteReporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string, void> {
  const root = process.env[suiteEvidenceVariable];
  if (root === undefined) throw new Error(`the suite reporter needs ${suiteEvidenceVariable}, which scripts/run-test-suite.mjs sets`);
  yield* tap(annotated(source, root) as Parameters<typeof tap>[0]) as AsyncIterable<string>;
}

async function* annotated(source: AsyncIterable<TestEvent>, root: string): AsyncGenerator<TestEvent> {
  const evidence = evidenceWriter(root);
  const startOf = testStarts(root);
  const fileStarts = new Map<string, string>();
  const names: string[] = [];
  for await (const event of source) {
    switch (event.type) {
      case "test:dequeue":
        // Node queues each file as a test of its own, and says so at once.
        if (isWholeFile(event.data)) fileStarts.set(testFile(event.data), new Date().toISOString());
        break;
      case "test:start":
        names.splice(event.data.nesting, Infinity, event.data.name);
        break;
      case "test:stdout":
      case "test:stderr":
        evidence.printed(testFile(event.data), event.data.message);
        break;
      case "test:pass":
      case "test:fail": {
        const file = testFile(event.data);
        names.splice(event.data.nesting, Infinity, event.data.name);
        const test = names.join(" > ");
        const own = startOf(file, test);
        const started = own !== undefined ? `started ${own}` : `file started ${fileStarts.get(file) ?? "at an unknown time"}`;
        evidence.settled(event, file, test, started);
        yield { ...event, data: { ...event.data, name: `${event.data.name} (${shownTestFile(file)}, ${started})` } } as ResultEvent;
        continue;
      }
    }
    yield event;
  }
}

/** Reads when a test began. Tests of one name are answered in the order they ran. */
function testStarts(root: string): (file: string, test: string) => string | undefined {
  const files = new Map<string, { read: number; waiting: Map<string, string[]> }>();
  return (file, test) => {
    const known = files.get(file) ?? { read: 0, waiting: new Map<string, string[]>() };
    files.set(file, known);
    if ((known.waiting.get(test)?.length ?? 0) === 0) {
      const source = perFilePath(root, testEvidenceLayout.starts, file);
      const lines = existsSync(source) ? readFileSync(source, "utf8").split("\n").slice(0, -1) : [];
      for (const line of lines.slice(known.read)) {
        const start = JSON.parse(line) as { test: string; at: string };
        known.waiting.set(start.test, [...(known.waiting.get(start.test) ?? []), start.at]);
      }
      known.read = lines.length;
    }
    return known.waiting.get(test)?.shift();
  };
}

function isWholeFile(test: { name: string; nesting: number; file?: string | undefined; entryFile?: string | undefined }): boolean {
  return test.nesting === 0 && path.resolve(test.name) === testFile(test);
}

/** The file Node ran, which is not always the one that defines the test. Output events give it relative. */
function testFile(event: { file?: string | undefined; entryFile?: string | undefined }): string {
  return path.resolve(event.entryFile ?? event.file ?? "unknown file");
}

function evidenceWriter(root: string) {
  const failures = path.join(root, suiteEvidenceLayout.failures);
  mkdirSync(failures, { recursive: true });
  mkdirSync(path.join(root, suiteEvidenceLayout.output), { recursive: true });
  let failed = 0;
  return {
    printed(file: string, message: string): void {
      appendFileSync(perFilePath(root, suiteEvidenceLayout.output, file), message);
    },
    settled(event: ResultEvent, file: string, test: string, started: string): void {
      const outcome: TestOutcome = { file, test, wholeFile: isWholeFile(event.data), failed: false };
      if (event.type === "test:fail" && event.data.todo === undefined) {
        const error = event.data.details.error as Error & { failureType?: string };
        // A parent that failed only through its subtests has nothing of its own to show.
        if (error.failureType === "subtestsFailed") return;
        outcome.failed = true;
        outcome.error = path.join(failures, `${++failed}.txt`);
        writeFileSync(outcome.error, [
          `test: ${test}`,
          `file: ${file}`,
          `${started}, ran for ${event.data.details.duration_ms} ms`,
          "",
          inspect(error.cause ?? error, { depth: 12, maxStringLength: null, maxArrayLength: null }),
          ""
        ].join("\n"));
      }
      appendFileSync(path.join(root, suiteEvidenceLayout.outcomes), `${JSON.stringify(outcome)}\n`);
    }
  };
}
