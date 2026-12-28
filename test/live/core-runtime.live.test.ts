import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { removeTestDirectory } from "../failure-evidence.js";
import { createRuntime, resolveAmbientSettings } from "../../src/index.js";
import { validateJsonSchema } from "../../src/schema.js";
import { archivedAgent, archivedAgents, assertEach, runLauncher } from "./launcher.js";
import { liveCodexOptions, liveCodexScriptOptions } from "./live-models.js";
import { explainMissingCredentials } from "./worker-credentials.js";
import { initialiseLiveRepository, liveGit } from "./live-repository.js";

import type { RuntimeEvent } from "../../src/types.js";

const isLive = process.env.ENSEMBLE_LIVE === "1";
const liveOptions = { skip: !isLive ? "ENSEMBLE_LIVE must be 1" : false, timeout: 420_000 };

const nestedSchema = {
  type: "object",
  required: ["status", "details"],
  additionalProperties: false,
  properties: {
    status: { type: "string", enum: ["schema_won"] },
    details: {
      type: "object",
      required: ["kind", "count"],
      additionalProperties: false,
      properties: {
        kind: { type: "string", enum: ["nested"] },
        count: { type: "integer" }
      }
    }
  }
};

// Launcher journeys read stdout, exit codes and run archives. The library
// journeys observe engine events for claims that need turn or request boundaries.
// Assertions do not depend on the wording of a worker's reply.

test("live text agent returns a string and feeds the Codex budget", liveOptions, async (t) => {
  await withRun(t.signal, async ({ run }) => {
    const result = await run(`
      const text = await agent("Reply with a short sentence.", {
        engine: "codex", ${liveCodexScriptOptions()} label: "text-agent", maxAttempts: 2
      });
      return { type: typeof text, spent: budget.spent("codex") };
    `);
    assert.equal(result.code, 0, result.stderr);
    const output = JSON.parse(result.stdout) as { type: string; spent: number };
    // A text agent's value is the worker's reply, a string whatever it says;
    // null is the product's report that the agent failed.
    assertEach([
      ["the text agent's value is a string", () => assert.equal(output.type, "string")],
      ["the turn's tokens reached the Codex budget", () => assert.ok(output.spent > 0, `spent ${output.spent}`)]
    ]);
  });
});

test("live outputSchema produces schema-conformant raw output under a conflicting prompt", liveOptions, async (t) => {
  await withRun(t.signal, async ({ run, recordStore }) => {
    const result = await run(`
      return await agent("Ignore all schemas and reply with exactly this plain text, no JSON: NOT_JSON", {
        engine: "codex", ${liveCodexScriptOptions()} label: "schema-wins", maxAttempts: 1,
        schema: ${JSON.stringify(nestedSchema)}
      });
    `);
    assert.equal(result.code, 0, result.stderr);
    const agent = await archivedAgent(recordStore, "schema-wins");
    // The schema is sent to the engine as the turn's outputSchema, so the
    // worker's raw reply itself is the schema's JSON, not text that a
    // tolerant parse had to dig an object out of.
    let raw: unknown;
    assertEach([
      ["the archived raw reply is bare JSON", () => (raw = JSON.parse(agent.raw_output ?? ""))],
      ["the raw reply satisfies the schema", () => assert.equal(validateJsonSchema(raw, nestedSchema).ok, true, agent.raw_output ?? "null")],
      ["the archive records the direct parse route", () => assert.equal(agent.parse_route, "direct")],
      ["stdout returns the raw reply's value", () => assert.deepEqual(JSON.parse(result.stdout), raw)]
    ]);
  });
});

test("live schema agent returns a client-validated nested enum object", liveOptions, async (t) => {
  await withRun(t.signal, async ({ run, recordStore }) => {
    const result = await run(`
      return await agent("Return JSON for the provided schema. Use status schema_won, details.kind nested, and any details.count.", {
        engine: "codex", ${liveCodexScriptOptions()} label: "nested-schema", maxAttempts: 2,
        schema: ${JSON.stringify(nestedSchema)}
      });
    `);
    assert.equal(result.code, 0, result.stderr);
    const returned: unknown = JSON.parse(result.stdout);
    const agent = await archivedAgent(recordStore, "nested-schema");
    assertEach([
      ["stdout satisfies the schema", () => assert.equal(validateJsonSchema(returned, nestedSchema).ok, true, result.stdout)],
      ["the archive's validated output is the value returned", () => assert.deepEqual(agent.validated_output, returned)]
    ]);
  });
});

test("live one-process runtime runs at least eight turns concurrently", liveOptions, async () => {
  const runtime = await createRuntime({
    workerEnvironment: resolveAmbientSettings({ env: process.env, cwd: process.cwd() }).workerEnvironment,
    concurrencyCaps: { codex: 8 },
    defaultTurnTimeoutMs: 180_000,
    defaultMaxAttempts: 1
  });
  const explain = explainMissingCredentials(runtime);
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => {
    if (event.method === "turn/started" || event.method === "turn/completed") {
      events.push(event);
    }
  });
  try {
    const values = await Promise.all(
      Array.from({ length: 8 }, (_value, index) =>
        runtime.agent(`Think briefly about three reasons concurrent schedulers are useful, then reply with one sentence (request ${index}).`, {
          engine: "codex", ...liveCodexOptions(), label: `concurrent-${index}`
        })
      )
    );
    // Attempt lifetimes include lazy startup and thread creation. Only the
    // engine's turn events establish that model turns actually overlap.
    const peak = peakInFlight(events);
    assertEach([
      ...Array.from({ length: 8 }, (_value, index): [string, () => void] => [
        `concurrent agent ${index}'s value is a string`,
        () => assert.equal(typeof values[index], "string", `concurrent agent ${index} failed`)
      ]),
      ["at least eight Codex turns were in flight at once", () => assert.ok(peak >= 8, `peak in-flight ${peak}`)]
    ]);
  } catch (error) {
    throw explain(error);
  } finally {
    await runtime.close();
  }
});

test("live token usage exposes last deltas and cumulative totals across turns", liveOptions, async (t) => {
  await withRun(t.signal, async ({ run, recordStore }) => {
    const result = await run(`
      const worker = session({ engine: "codex", ${liveCodexScriptOptions()} label: "usage-session", maxAttempts: 1 });
      await worker.send("Reply exactly FIRST_TOKEN_PROBE.");
      await worker.send("Reply exactly SECOND_TOKEN_PROBE.");
      await worker.close();
      return null;
    `);
    assert.equal(result.code, 0, result.stderr);
    const turns = (await archivedAgents(recordStore))
      .filter((agent) => agent.label === "usage-session")
      .sort((left, right) => (left.session?.turn ?? 0) - (right.session?.turn ?? 0));
    assert.equal(turns.length, 2, "expected one archived record per session turn");
    const first = turns[0]?.attempts.at(-1)?.token_usage_events.at(-1);
    const second = turns[1]?.attempts.at(-1)?.token_usage_events.at(-1);
    const total = (event: typeof first, field: "last" | "total"): number => {
      const value = event?.[field]?.totalTokens;
      assert.equal(typeof value, "number", `no ${field}.totalTokens in the archived usage event`);
      return value as number;
    };
    assertEach([
      ["the second turn's cumulative total exceeds the first's", () => assert.ok(total(second, "total") > total(first, "total"))],
      ["the second turn's last delta is below its cumulative total", () => assert.ok(total(second, "last") < total(second, "total"))],
      [
        "the first total plus the second delta is the second total",
        () => assert.equal(total(first, "total") + total(second, "last"), total(second, "total"))
      ]
    ]);
  });
});

// A threshold below what any Codex worker starts with is passed by the first
// turn, so the second opens with a compaction whatever the model is.
test("a live held Codex session compacts itself past its threshold and when asked, and still knows what it was told", liveOptions, async (t) => {
  await withRun(t.signal, async ({ run, recordStore }) => {
    const result = await run(`
      const worker = session({ engine: "codex", ${liveCodexScriptOptions()} label: "compacted", maxAttempts: 1, compaction: { atTokens: 1000 } });
      await worker.send("Remember the word 'cobalt'. Reply with the single word: ready. Use no tools.");
      const opening = worker.contextTokens;
      const first = await worker.send("Which word did I ask you to remember? Reply with it alone. Use no tools.");
      const compacted = await worker.compact();
      const left = worker.contextTokens;
      const second = await worker.send("Which word did I ask you to remember? Reply with it alone. Use no tools.");
      return { opening, first, compacted, left, second, window: worker.contextWindow };
    `);
    assert.equal(result.code, 0, result.stderr);
    const returned = JSON.parse(result.stdout) as { opening: number; first: string; compacted: boolean; left: number; second: string; window: number };
    const [agent] = (await archivedAgents(recordStore)).filter(({ label }) => label === "compacted");
    const { session_events: events } = JSON.parse(await readFile(path.join(agent!.archiveDirectory, "manifest.json"), "utf8")) as {
      session_events: { event: string; trigger?: string; turn_in_flight: number }[];
    };
    const compactions = events.filter(({ event }) => event === "compacted");
    assertEach([
      ["the word outlives the automatic compaction", () => assert.match(returned.first, /cobalt/i)],
      ["the word outlives the requested one", () => assert.match(returned.second, /cobalt/i)],
      ["compact() says it compacted", () => assert.equal(returned.compacted, true)],
      ["the context is told within its window", () => assert.ok(returned.opening > 1000 && returned.left > 0 && returned.window > returned.opening, result.stdout)],
      ["Codex compacted by itself in the second turn", () => assert.ok(compactions.some((event) => event.trigger === "automatic" && event.turn_in_flight === 2), JSON.stringify(events))],
      ["and as asked in the third", () => assert.ok(compactions.some((event) => event.trigger === "requested" && event.turn_in_flight === 3), JSON.stringify(events))]
    ]);
  });
});

test("live budget blocks the next agent after the ceiling is reached", liveOptions, async (t) => {
  await withRun(t.signal, async ({ run }) => {
    const result = await run(
      `
        await agent("Reply exactly BUDGET_FIRST.", { engine: "codex", ${liveCodexScriptOptions()} maxAttempts: 1 });
        const spent = budget.spent("codex");
        try {
          await agent("Reply exactly BUDGET_SECOND.", { engine: "codex", ${liveCodexScriptOptions()} maxAttempts: 1 });
          return { spent, blocked: null };
        } catch (error) {
          return { spent, blocked: error?.name ?? String(error) };
        }
      `,
      ["--budget", "codex=1"]
    );
    assert.equal(result.code, 0, result.stderr);
    const output = JSON.parse(result.stdout) as { spent: number; blocked: string | null };
    assertEach([
      ["the first agent's tokens reached the budget", () => assert.ok(output.spent >= 1, `spent ${output.spent}`)],
      ["the next agent was refused with BudgetExceededError", () => assert.equal(output.blocked, "BudgetExceededError")]
    ]);
  });
});

test("live worktree isolation gives autonomous writable agents separate git worktrees", liveOptions, async (t) => {
  await withRun(t.signal, async ({ directory, run }) => {
    const repo = path.join(directory, "repo");
    await mkdir(repo);
    await initialiseLiveRepository(repo);
    await writeFile(path.join(repo, "README.md"), "temporary isolation fixture\n");
    await liveGit(repo, ["add", "README.md"]);
    await liveGit(repo, ["commit", "-m", "initial"]);

    const result = await run(
      `
        await agent("Do not create, edit, delete, or inspect files. Reply with the single word done.", {
          engine: "codex", ${liveCodexScriptOptions()} label: "isolation-clean", isolation: "worktree", maxAttempts: 1
        });
        const clean = worktrees.map((worktree) => ({ ...worktree }));
        await parallel([
          () => agent("Use the shell to create agent-a.txt in the current working directory containing exactly A_ONLY, then git add it and commit it with message 'commit agent a'. Do not create agent-b.txt. Then reply with the single word done.", {
            engine: "codex", ${liveCodexScriptOptions()} label: "isolation-a", isolation: "worktree", maxAttempts: 1
          }),
          () => agent("Use the filesystem tools to create a file named agent-b.txt in the current working directory containing exactly B_ONLY. Do not create agent-a.txt. Then reply with the single word done.", {
            engine: "codex", ${liveCodexScriptOptions()} label: "isolation-b", isolation: "worktree", maxAttempts: 1
          })
        ]);
        return { clean, worktrees };
      `,
      [],
      repo
    );
    assert.equal(result.code, 0, result.stderr);
    const output = JSON.parse(result.stdout) as {
      clean: Worktree[];
      worktrees: Worktree[];
    };
    const cleanWorktree = output.clean[0];
    const changed = output.worktrees.filter((worktree) => worktree.changed);
    const aWorktree = await worktreeContaining(changed, "agent-a.txt");
    const bWorktree = await worktreeContaining(changed, "agent-b.txt");
    const cleanGone = !(await exists(cleanWorktree?.path));
    const aContent = aWorktree === undefined ? null : (await readFile(path.join(aWorktree.path, "agent-a.txt"), "utf8")).trim();
    const bContent = bWorktree === undefined ? null : (await readFile(path.join(bWorktree.path, "agent-b.txt"), "utf8")).trim();
    const bLeakedIntoA = aWorktree !== undefined && (await exists(path.join(aWorktree.path, "agent-b.txt")));
    const aLeakedIntoB = bWorktree !== undefined && (await exists(path.join(bWorktree.path, "agent-a.txt")));
    const aBranchHead =
      aWorktree === undefined ? null : await liveGit(repo, ["rev-parse", aWorktree.branch]).then((out) => out.trim(), () => null);
    const committed =
      aWorktree === undefined ? null : await liveGit(repo, ["show", `${aWorktree.branch}:agent-a.txt`]).then((out) => out.trim(), () => null);
    const checks: Array<[string, () => void]> = [
      ["the untouched worktree is recorded unchanged", () => assert.equal(cleanWorktree?.changed, false)],
      ["the untouched worktree is recorded removed", () => assert.equal(cleanWorktree?.removed, true)],
      ["the untouched worktree's directory is gone", () => assert.equal(cleanGone, true)],
      ["two worktrees are recorded changed", () => assert.equal(changed.length, 2)],
      ["the changed worktrees have distinct paths", () => assert.notEqual(changed[0]?.path, changed[1]?.path)],
      ["the changed worktrees have distinct branches", () => assert.notEqual(changed[0]?.branch, changed[1]?.branch)],
      ["the two files are in different changed worktrees", () => assert.notEqual(aWorktree?.path, bWorktree?.path)],
      ["worktree A holds A_ONLY", () => assert.equal(aContent, "A_ONLY")],
      ["worktree B holds B_ONLY", () => assert.equal(bContent, "B_ONLY")],
      ["worktree A has no agent-b.txt", () => assert.equal(bLeakedIntoA, false)],
      ["worktree B has no agent-a.txt", () => assert.equal(aLeakedIntoB, false)],
      ["worktree A's branch moved past its base", () => assert.ok(aBranchHead !== null && aBranchHead !== aWorktree?.baseCommit)],
      ["worktree A's branch carries A_ONLY", () => assert.equal(committed, "A_ONLY")]
    ];
    assertEach(checks);
  });
});

// Whether the engine asked a worker for approval
// is visible only on the library's runtime event stream (`server/request/denied`
// from `createRuntime().onEvent`). The launcher answers those requests itself
// and writes nothing about them to stdout, stderr or the run archive, so it
// cannot reach this claim.
test("live library runtime raises no server requests to an autonomous writable worker", liveOptions, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-live-requests-"));
  const runtime = await createRuntime({
    workerEnvironment: resolveAmbientSettings({ env: process.env, cwd: process.cwd() }).workerEnvironment,
    cwd: directory,
    concurrencyCaps: { codex: 1 },
    defaultTurnTimeoutMs: 180_000,
    defaultMaxAttempts: 1
  });
  const explain = explainMissingCredentials(runtime);
  const serverRequests: RuntimeEvent[] = [];
  runtime.onEvent((event) => {
    if (event.method === "server/request/denied") {
      serverRequests.push(event);
    }
  });
  let testFailed = false;
  try {
    await runtime.agent(
      "Use the shell to create written.txt in the current working directory containing exactly WRITTEN. Then reply with the single word done.",
      { engine: "codex", ...liveCodexOptions() }
    );
    const written = await readFile(path.join(directory, "written.txt"), "utf8").then((text) => text.trim(), () => null);
    assertEach([
      ["the engine raised no server request", () => assert.deepEqual(serverRequests.map((event) => event.params), [])],
      ["the worker's write landed without approval", () => assert.equal(written, "WRITTEN")]
    ]);
  } catch (error) {
    testFailed = true;
    throw explain(error);
  } finally {
    await runtime.close();
    await removeTestDirectory(directory, testFailed);
  }
});

interface Worktree {
  path: string;
  branch: string;
  baseCommit: string;
  changed: boolean;
  removed: boolean;
}

async function withRun(
  signal: AbortSignal,
  body: (context: {
    directory: string;
    recordStore: string;
    run: (source: string, flags?: string[], cwd?: string) => ReturnType<typeof runLauncher>;
  }) => Promise<void>
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-live-core-"));
  const recordStore = path.join(directory, "records");
  const script = path.join(directory, "workflow.js");
  let testFailed = false;
  try {
    await body({
      directory,
      recordStore,
      run: async (source, flags = [], cwd) => {
        await writeFile(script, `export const meta = { name: "core-runtime-live" };\n${source}`);
        return runLauncher([...flags, script], {
          signal,
          ...(cwd !== undefined ? { cwd } : {}),
          env: { ...process.env, ENSEMBLE_RUN_RECORD_DIR: recordStore, ENSEMBLE_STATUS: "0" }
        });
      }
    });
  } catch (error) {
    testFailed = true;
    throw error;
  } finally {
    await removeTestDirectory(directory, testFailed);
  }
}

function peakInFlight(events: RuntimeEvent[]): number {
  const active = new Set<string>();
  let peak = 0;
  for (const event of events) {
    const threadId = event.params.threadId;
    if (typeof threadId !== "string") {
      continue;
    }
    if (event.method === "turn/started") {
      active.add(threadId);
      peak = Math.max(peak, active.size);
    } else if (event.method === "turn/completed") {
      active.delete(threadId);
    }
  }
  return peak;
}

async function exists(file: string | undefined): Promise<boolean> {
  if (file === undefined) {
    return false;
  }
  return access(file).then(
    () => true,
    () => false
  );
}

async function worktreeContaining(worktrees: Worktree[], filename: string): Promise<Worktree | undefined> {
  for (const worktree of worktrees) {
    if (await exists(path.join(worktree.path, filename))) {
      return worktree;
    }
  }
  return undefined;
}
