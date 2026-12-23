import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { EnsembleRuntime } from "../../src/runtime.js";
import { WORKER_STANDING_INSTRUCTIONS } from "../../src/worker-instructions.js";
import { seedCodexHome } from "../fixtures/codex/provider-wire.js";
import { startCaptureProvider } from "../fixtures/provider-capture.js";
import { runProcess } from "./estate-process.js";

/**
 * What the installed `codex` CLI shows its model of the standing
 * instructions, read off the provider wire. The capture provider refuses
 * every request, so no model is called and no account is needed.
 */

const OPERATORS = "Operator's own instruction.";
const PROJECTS = "Project's own instruction.";

test("a held Codex worker is shown the standing instructions once, apart from every prompt, on each turn and retry", async (t) => {
  const requests = await workerRequests(t, { attempts: 2, prompts: ["task-one", "task-two"] });
  assert.equal(requests.length, 4);
  for (const { developer, user } of requests) {
    assert.equal(developer.split(WORKER_STANDING_INSTRUCTIONS).length - 1, 1);
    assert.ok(!user.includes(WORKER_STANDING_INSTRUCTIONS));
    assert.equal(user.split("task-one").length - 1, 1);
  }
});

test("the standing instructions follow the operator's own developer instructions", async (t) => {
  const [request] = await workerRequests(t, { operators: OPERATORS });
  assert.ok(request?.developer.includes(`${OPERATORS}\n\n${WORKER_STANDING_INSTRUCTIONS}`), request?.developer);
});

test("a project's own developer instructions hold from the first worker Codex runs there", async (t) => {
  // Codex takes a project's configuration only once a thread has started in it.
  const requests = await workerRequests(t, { operators: OPERATORS, projects: PROJECTS, prompts: ["first", "second"], separately: true });
  assert.equal(requests.length, 2);
  for (const { developer } of requests) {
    assert.ok(developer.includes(`${PROJECTS}\n\n${WORKER_STANDING_INSTRUCTIONS}`), developer);
    assert.equal(developer.split(WORKER_STANDING_INSTRUCTIONS).length - 1, 1);
  }
});

interface WorkerSetup {
  /** `developer_instructions` in the operator's Codex configuration. */
  operators?: string;
  /** `developer_instructions` in the configuration of the project the worker runs in. */
  projects?: string;
  prompts?: readonly string[];
  attempts?: number;
  /** A worker for each prompt, in place of one held session. */
  separately?: boolean;
}

/** The developer and user text of each model request that Codex workers sent. */
async function workerRequests(
  t: TestContext,
  { operators, projects, prompts = ["go"], attempts = 1, separately = false }: WorkerSetup
): Promise<{ developer: string; user: string }[]> {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-codex-standing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const provider = await startCaptureProvider();
  t.after(() => provider.close());
  const seeded = await seedCodexHome(root, provider.baseUrl);
  if (operators !== undefined) {
    const file = path.join(seeded.codexHome, "config.toml");
    await writeFile(file, `developer_instructions = ${JSON.stringify(operators)}\n${await readFile(file, "utf8")}`);
  }
  const cwd = path.join(root, "work");
  await mkdir(path.join(cwd, ".codex"), { recursive: true });
  if (projects !== undefined) {
    const made = await runProcess("git", ["init", "--quiet", cwd]);
    assert.equal(made.code, 0, made.stderr);
    await writeFile(path.join(cwd, ".codex", "config.toml"), `developer_instructions = ${JSON.stringify(projects)}\n`);
  }
  const runtime = await EnsembleRuntime.create({ cwd, workerEnvironment: { codex: { HOME: seeded.home, CODEX_HOME: seeded.codexHome } } });
  try {
    const call = { engine: "codex", maxAttempts: attempts } as const;
    const session = separately ? null : runtime.createWorkerSession(call);
    for (const prompt of prompts) assert.equal(await (session === null ? runtime.agent(prompt, call) : session.send(prompt)), null);
  } finally {
    await runtime.close();
  }
  return provider.requests().map(({ body }) => {
    const { input } = body as { input: { role?: string; content?: { text?: string }[] }[] };
    const said = (role: string) => input.filter((item) => item.role === role)
      .flatMap((item) => (item.content ?? []).map((part) => part.text ?? "")).join("\n");
    return { developer: said("developer"), user: said("user") };
  });
}
