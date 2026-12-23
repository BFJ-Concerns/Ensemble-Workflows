import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { removeTestDirectory } from "../failure-evidence.js";
import { findClaudeTranscript } from "./claude-transcript-path.js";
import { liveOpenCodeModel } from "./live-models.js";
import { partialOutputProbePrompt, probePaths, waitForPath } from "./held-worker-probes.js";
import { assertWorkersHadCredentials } from "./worker-credentials.js";

// These destructive legs are separate from the ordinary live estate: each
// observes text from the real worker transport before terminating that worker.
const liveSkip = process.env.ENSEMBLE_LIVE !== "1"
  ? "ENSEMBLE_LIVE must be 1"
  : process.env.ENSEMBLE_LIVE_FAILURE_EVIDENCE !== "1"
    ? "ENSEMBLE_LIVE_FAILURE_EVIDENCE must be 1; these tests terminate their own real workers"
    : false;
/** How long each observation of a live worker may take. */
const OBSERVATION_MS = 150_000;
const bundledCliPath = path.resolve("plugin/skills/ensemble-workflow/scripts/ensemble.mjs");

for (const scenario of [
  { engine: "claude", model: null, kind: "claude-worker-lost", account: /worker left the roster/ },
  { engine: "opencode", model: liveOpenCodeModel, kind: "opencode-worker-lost", account: /the worker was lost/ }
] as const) {
  test(
    `live built CLI archives observed partial ${scenario.engine} text and reports its termination cause`,
    { skip: liveSkip || (scenario.engine === "opencode" && scenario.model === undefined
      ? "ENSEMBLE_LIVE_OPENCODE_MODEL is unset" : false), timeout: 300_000 },
    async (t) => {
      const directory = await mkdtemp(path.join(tmpdir(), `ensemble-live-${scenario.engine}-failure-`));
      const script = path.join(directory, "workflow.js");
      const recordStore = path.join(directory, "records");
      const token = `LIVE_${scenario.engine.toUpperCase()}_PARTIAL_${randomUUID()}`;
      const partialProbe = { paths: probePaths(directory, "partial"), announcement: token, token: `RELEASED_${randomUUID()}` };
      const model = scenario.model === null ? "" : `model: ${JSON.stringify(scenario.model)},`;
      const prompt =
        scenario.engine === "claude"
          ? `Say ${token} on its own line, then in the same turn use the Bash tool to run sleep 120. After the command returns, continue with a detailed numbered analysis.`
          : partialOutputProbePrompt(partialProbe);
      let env: NodeJS.ProcessEnv = {
        ...process.env,
        ENSEMBLE_RUN_RECORD: "1",
        ENSEMBLE_RUN_RECORD_DIR: recordStore,
        ENSEMBLE_STATUS: "0"
      };
      let terminateWorker: (signal: AbortSignal) => Promise<void>;
      let observedWorkerText = token;

      let testFailed = false;
      try {
        if (scenario.engine === "claude") {
          const existingSessions = new Set((await claudeRoster()).map((entry) => entry.sessionId));
          terminateWorker = async (signal) => stopClaudeWorkerAfterText(token, existingSessions, directory, signal);
        } else {
          const observer = path.join(directory, "opencode-stream.jsonl");
          const wrapperDirectory = path.join(directory, "bin");
          await setupOpenCodeObserver(wrapperDirectory, observer);
          env = { ...env, PATH: `${wrapperDirectory}:${env.PATH ?? ""}` };
          terminateWorker = async (signal) => {
            await waitForPath(partialProbe.paths.ready, OBSERVATION_MS, signal);
            observedWorkerText = await stopOpenCodeWorkerAfterText(observer, directory, signal);
          };
        }

        await writeFile(
          script,
          `
            export const meta = {
              name: ${JSON.stringify(`${scenario.engine}-failure-evidence`)},
              description: "Archive partial text when a live worker is stopped"
            };

            return await agent(
              ${JSON.stringify(
                prompt
              )},
              {
                engine: ${JSON.stringify(scenario.engine)},
                ${model}
                label: ${JSON.stringify(`failure-evidence-${scenario.engine}`)},
                cwd: ${JSON.stringify(directory)},
                timeoutMs: 180_000,
                maxAttempts: 1
              }
            );
          `
        );

        const result = await runNode([bundledCliPath, script], env, terminateWorker, t.signal);

        // The script returned its worker's null, so the run itself
        // completed; the failure is announced on stderr and archived.
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stderr, scenario.account);
        const agent = await recordedAgent(recordStore, `failure-evidence-${scenario.engine}`);
        assert.equal(agent.status, "failed");
        assert.equal(agent.attempts[0]?.failure?.kind, scenario.kind);
        assert.match(agent.attempts[0]?.failure?.message ?? "", scenario.account);
        // Claude's worker is stopped through its own command, which reports no signal.
        if (scenario.engine === "opencode") assert.equal(agent.attempts[0]?.worker_exit?.signal, "SIGKILL");
        assert.ok(
          (agent.attempts[0]?.raw_output ?? "").includes(observedWorkerText),
          "The archived attempt omitted text observed from the live worker"
        );
      } catch (error) {
        testFailed = true;
        throw error;
      } finally {
        await writeFile(partialProbe.paths.release, "");
        await removeTestDirectory(directory, testFailed);
      }
    }
  );
}

test("a partial-output observer failure waits for launcher cleanup before rejecting", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "failure-evidence-cleanup-"));
  const ready = path.join(directory, "ready");
  const stopping = path.join(directory, "stopping");
  const release = path.join(directory, "release");
  const cleaned = path.join(directory, "cleaned");
  const failure = new Error("fixture observation failed");
  let settled = false;
  const run = runNode(["--input-type=module", "-e", `
    import { existsSync, writeFileSync } from "node:fs";
    const idle = setInterval(() => {}, 1000);
    process.once("SIGTERM", () => {
      writeFileSync(${JSON.stringify(stopping)}, "");
      const wait = setInterval(() => {
        if (!existsSync(${JSON.stringify(release)})) return;
        writeFileSync(${JSON.stringify(cleaned)}, "");
        clearInterval(wait);
        clearInterval(idle);
      }, 10);
    });
    writeFileSync(${JSON.stringify(ready)}, "");
  `], process.env, async (signal) => {
    await waitForFile(ready, signal);
    throw failure;
  }, t.signal).then(
    () => { settled = true; return null; },
    (error: unknown) => { settled = true; return error; }
  );
  let testFailed = false;
  try {
    await waitForFile(stopping, t.signal);
    assert.equal(settled, false, "the observation rejected before its launcher finished cleanup");
    await writeFile(release, "");
    const error = await run;
    assert.ok(error instanceof Error);
    assert.equal(error.cause, failure);
    assert.match(error.message, /fixture observation failed/);
    await readFile(cleaned);
  } catch (error) {
    testFailed = true;
    throw error;
  } finally {
    await writeFile(release, "");
    await run;
    await removeTestDirectory(directory, testFailed);
  }
});

test("an opencode partial-output observer terminates the process after reading its text", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "failure-evidence-opencode-stream-"));
  const stream = path.join(directory, "stream.jsonl");
  const text = "observed partial output";
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  const closed = new Promise<NodeJS.Signals | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (_code, signal) => resolve(signal));
  });
  let testFailed = false;
  try {
    await writeFile(path.join(directory, "opencode-worker.pid"), String(child.pid));
    await writeFile(stream, [
      { type: "reasoning", part: { type: "reasoning", text: "private reasoning" } },
      { type: "tool_use", part: { type: "tool", state: { output: "started" } } },
      { type: "text", part: { type: "text", text: "  " } },
      { type: "text", part: { type: "text", text } }
    ].map(event => JSON.stringify(event) + "\n").join(""));
    assert.equal(await stopOpenCodeWorkerAfterText(stream, directory, t.signal), text);
    assert.equal(await closed, "SIGKILL");
  } catch (error) {
    testFailed = true;
    throw error;
  } finally {
    child.kill("SIGKILL");
    await closed;
    await removeTestDirectory(directory, testFailed);
  }
});

test("a launcher exit cancels and settles its unfinished partial-output observer", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "failure-evidence-early-exit-"));
  let observerSettled = false;
  let testFailed = false;
  try {
    await assert.rejects(runNode(["-e", "process.exit(0)"], process.env, async (signal) => {
      try {
        await waitForFile(path.join(directory, "never-created"), signal);
      } finally {
        observerSettled = true;
      }
    }, t.signal), /launcher exited before its worker was observed/);
    assert.equal(observerSettled, true);
  } catch (error) {
    testFailed = true;
    throw error;
  } finally {
    await removeTestDirectory(directory, testFailed);
  }
});

interface RecordedAgent {
  label: string | null;
  status: string;
  attempts: Array<{
    raw_output: string | null;
    failure: { kind: string; message: string } | null;
    worker_exit: { exit_code: number | null; signal: string | null } | null;
  }>;
}

async function recordedAgent(recordStore: string, label: string): Promise<RecordedAgent> {
  for (const entry of await readdir(recordStore, { recursive: true })) {
    if (!entry.endsWith("agent.json")) {
      continue;
    }
    const agent = JSON.parse(await readFile(path.join(recordStore, entry), "utf8")) as RecordedAgent;
    if (agent.label === label) {
      return agent;
    }
  }
  throw new Error(`No recorded agent with label ${label}`);
}

async function runNode(
  args: string[],
  env: NodeJS.ProcessEnv,
  terminateWorker: (signal: AbortSignal) => Promise<void>,
  signal: AbortSignal
): Promise<{ code: number | null; stderr: string }> {
  signal.throwIfAborted();
  const child = spawn(process.execPath, args, { env });
  const observer = new AbortController();
  let stderr = "";
  let observerError: unknown;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  child.stdout.resume();
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const stop = (): void => {
    child.kill("SIGTERM");
    killTimer ??= setTimeout(() => child.kill("SIGKILL"), 5_000);
  };
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  const observation = terminateWorker(AbortSignal.any([signal, observer.signal])).then(
    () => true,
    (error: unknown) => {
      if (!observer.signal.aborted && !signal.aborted) {
        observerError = error;
        stop();
      }
      return false;
    }
  );
  try {
    const code = await closed;
    observer.abort();
    const observed = await observation;
    signal.throwIfAborted();
    assertWorkersHadCredentials(stderr);
    if (observerError !== undefined) {
      throw new Error(`Live worker observation failed: ${String(observerError)}\n${stderr}`, { cause: observerError });
    }
    assert.equal(observed, true, `The launcher exited before its worker was observed and terminated\n${stderr}`);
    return { code, stderr };
  } finally {
    observer.abort();
    signal.removeEventListener("abort", stop);
    clearTimeout(killTimer);
    await observation;
  }
}

interface ClaudeRosterEntry {
  id: string;
  sessionId: string;
  name: string | null;
  cwd: string | null;
}

async function stopClaudeWorkerAfterText(token: string, existingSessions: ReadonlySet<string>, cwd: string, signal: AbortSignal): Promise<void> {
  const worker = await waitForNewClaudeWorker(existingSessions, cwd, signal);
  const transcript = await waitForClaudeTranscript(worker.sessionId, signal);
  await waitForFileContaining(
    transcript,
    (events) => events.some((event) => isClaudeAssistantTextContaining(event, token)) && !isClaudeTurnComplete(events),
    signal
  );
  await execFileOutput("claude", ["stop", worker.id]);
}

async function claudeRoster(): Promise<ClaudeRosterEntry[]> {
  const roster = JSON.parse((await execFileOutput("claude", ["agents", "--json", "--all"])).stdout) as unknown;
  assert.ok(Array.isArray(roster), "Claude roster was not an array");
  return roster.flatMap((entry): ClaudeRosterEntry[] => {
    if (typeof entry !== "object" || entry === null || !("sessionId" in entry) || typeof entry.sessionId !== "string") {
      return [];
    }
    const id = "id" in entry && typeof entry.id === "string" && entry.id.length > 0 ? entry.id : entry.sessionId;
    const name = "name" in entry && typeof entry.name === "string" ? entry.name : null;
    const cwd = "cwd" in entry && typeof entry.cwd === "string" ? entry.cwd : null;
    return [{ id, sessionId: entry.sessionId, name, cwd }];
  });
}

async function waitForNewClaudeWorker(existingSessions: ReadonlySet<string>, cwd: string, signal: AbortSignal): Promise<ClaudeRosterEntry> {
  const deadline = Date.now() + OBSERVATION_MS;
  while (Date.now() < deadline) {
    const worker = (await claudeRoster()).find(
      (entry) =>
        !existingSessions.has(entry.sessionId) && entry.name?.startsWith("ensemble-") === true && entry.cwd === cwd
    );
    if (worker !== undefined) {
      return worker;
    }
    await observationPoll(500, signal);
  }
  throw new Error(`No new live Claude worker registered within ${OBSERVATION_MS}ms`);
}

async function waitForClaudeTranscript(sessionId: string, signal: AbortSignal): Promise<string> {
  const projectsRoot = path.join(homedir(), ".claude", "projects");
  const deadline = Date.now() + OBSERVATION_MS;
  while (Date.now() < deadline) {
    const transcript = await findClaudeTranscript(projectsRoot, sessionId);
    if (transcript !== null) {
      return transcript;
    }
    await observationPoll(250, signal);
  }
  throw new Error(`No transcript appeared for live Claude worker ${sessionId} within ${OBSERVATION_MS}ms`);
}

function isClaudeAssistantTextContaining(entry: unknown, token: string): boolean {
  if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "assistant") {
    return false;
  }
  if (!("message" in entry) || typeof entry.message !== "object" || entry.message === null) {
    return false;
  }
  const message = entry.message;
  if (!("content" in message) || !Array.isArray(message.content)) {
    return false;
  }
  return message.content.some(
    (part) =>
      typeof part === "object" &&
      part !== null &&
      "type" in part &&
      part.type === "text" &&
      "text" in part &&
      typeof part.text === "string" &&
      part.text.includes(token)
  );
}

function isClaudeTurnComplete(entries: unknown[]): boolean {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "assistant") {
      continue;
    }
    if (!("message" in entry) || typeof entry.message !== "object" || entry.message === null) {
      return false;
    }
    const message = entry.message;
    const stopReason = "stop_reason" in message ? message.stop_reason : null;
    return typeof stopReason === "string" && stopReason !== "tool_use";
  }
  return false;
}

function parsedJsonLines(text: string): unknown[] {
  const values: unknown[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) {
      continue;
    }
    try {
      values.push(JSON.parse(line) as unknown);
    } catch {
      // Ignore a line observed while it is still being appended.
    }
  }
  return values;
}

async function setupOpenCodeObserver(wrapperDirectory: string, observer: string): Promise<void> {
  const realOpenCode = (await execFileOutput("which", ["opencode"])).stdout.trim();
  assert.ok(realOpenCode.length > 0, "opencode was not found on PATH");
  await mkdir(wrapperDirectory, { recursive: true });
  const wrapper = path.join(wrapperDirectory, "opencode");
  await writeFile(
    wrapper,
    `#!${process.execPath}
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
const child = spawn(${JSON.stringify(realOpenCode)}, process.argv.slice(2), { stdio: ["inherit", "pipe", "inherit"] });
child.on("error", error => { console.error(error); process.exitCode = 1; });
if (child.pid !== undefined) writeFileSync(${JSON.stringify(path.join(path.dirname(observer), "opencode-worker.pid"))}, String(child.pid));
child.stdout.on("data", chunk => {
  appendFileSync(${JSON.stringify(observer)}, chunk);
  process.stdout.write(chunk);
});
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
child.on("close", (code, signal) => {
  if (signal !== null) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  }
  else process.exitCode = code ?? 1;
});
`
  );
  await chmod(wrapper, 0o755);
}

async function stopOpenCodeWorkerAfterText(observer: string, directory: string, signal: AbortSignal): Promise<string> {
  let observedText = "";
  await waitForFileContaining(observer, (events) => {
    return events.some((event) => {
      const text = openCodeTextOf(event);
      if (text === null) {
        return false;
      }
      observedText = text;
      return true;
    });
  }, signal);
  // The caller has witnessed readiness: this text belongs to a worker
  // held by the test, rather than one asked to write for a fixed duration.
  signal.throwIfAborted();
  const pid = Number(await readFile(path.join(directory, "opencode-worker.pid"), "utf8"));
  assert.ok(Number.isInteger(pid) && pid > 0, "the observer did not record an opencode worker PID");
  process.kill(pid, "SIGKILL");
  return observedText;
}

async function waitForFile(file: string, signal: AbortSignal): Promise<void> {
  const limitMs = 5_000;
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    try {
      await readFile(file, "utf8");
      return;
    } catch {
      await observationPoll(25, signal);
    }
  }
  throw new Error(`Expected live-worker signal file ${file} did not appear within ${limitMs}ms`);
}

async function waitForFileContaining(file: string, matches: (events: unknown[]) => boolean, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + OBSERVATION_MS;
  while (Date.now() < deadline) {
    try {
      if (matches(parsedJsonLines(await readFile(file, "utf8")))) {
        return;
      }
    } catch {
      // Observer files and live transcripts appear asynchronously.
    }
    await observationPoll(100, signal);
  }
  throw new Error(`Live worker output in ${file} did not reach the required pre-completion state within ${OBSERVATION_MS}ms`);
}

function openCodeTextOf(event: unknown): string | null {
  if (
    typeof event !== "object" ||
    event === null ||
    !("type" in event) ||
    event.type !== "text" ||
    !("part" in event) ||
    typeof event.part !== "object" ||
    event.part === null ||
    !("type" in event.part) ||
    event.part.type !== "text" ||
    !("text" in event.part) ||
    typeof event.part.text !== "string" ||
    event.part.text.trim().length === 0
  ) {
    return null;
  }
  return event.part.text;
}

function execFileOutput(file: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, (error, stdout, stderr) => {
      if (error !== null) {
        reject(new Error(`${file} ${args.join(" ")} failed: ${stderr.trim() || error.message}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/** Abort wakes the poll for one final read of evidence left by an exiting launcher. */
async function observationPoll(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  try {
    await delay(milliseconds, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}
