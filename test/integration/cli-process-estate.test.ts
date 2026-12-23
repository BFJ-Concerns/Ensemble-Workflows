import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { Writable } from "node:stream";

import { programNameFor, runEnsembleCli } from "../../src/cli.js";

import { CodexAppServerTransport } from "../../src/app-server.js";
import { TurnTimeoutError } from "../../src/errors.js";
import { RunProgress } from "../../src/progress.js";
import { LEGACY_STATUS_FILENAME, StatusFileWriter, statusFileName } from "../../src/status-file.js";
import { readProcessStartTicks } from "../../src/process-owner-evidence.js";
import { assertSalvageEnvelope, executablePath, findOnlyFile, hermeticEstateEnvironment, runNode, runProcess } from "./estate-process.js";

import type { BudgetView } from "../../src/progress.js";
import type { EngineName } from "../../src/types.js";

const bundledCliPath = path.resolve("plugin/skills/ensemble-workflow/scripts/ensemble.mjs");
const turnTimeoutAcceleratorPath = path.resolve("test/fixtures/codex/accelerate-turn-timeout.mjs");
const delayedAgentWritePreloadPath = path.resolve("test/fixtures/delay-agent-record-writes.mjs");
const workflowTimeoutReleasePath = path.resolve("test/fixtures/codex/release-workflow-timeout.mjs");
// This only catches a wedged fixture process. It is not a product deadline and
// must leave room for the gate's many process estates to contend for the host.
const estateProcessHangGuardMs = 30_000;

test("hostile ambient ENSEMBLE_ and colour variables never reach an estate child", async () => {
  // The self-arming journey for the hermetic spawn environment: hostile
  // values are exported into THIS process — the ambient position — not
  // passed as overrides, so the assertion below can only hold if the
  // shared helper's strip removes them. The ENSEMBLE_ values are chosen
  // malformed on purpose: inherited by the child, each fails ambient
  // resolution loudly, replacing the exact usage stream this test pins.
  const hostile: Record<string, string> = {
    FORCE_COLOR: "3",
    NO_COLOR: "1",
    ENSEMBLE_AGENT_CEILING: "banana",
    ENSEMBLE_CONCURRENCY_CODEX: "several",
    ENSEMBLE_RUN_RECORD: "maybe"
  };
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(hostile)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    const result = await runNode([bundledCliPath]);

    assert.equal(result.code, 2, result.stderr);
    assert.equal(result.stdout, "");
    let expected = "";
    const capture = new Writable({ write(chunk, _encoding, callback) { expected += String(chunk); callback(); } });
    await runEnsembleCli([], { stderr: capture, programName: programNameFor(bundledCliPath), env: hermeticEstateEnvironment() });
    assert.equal(result.stderr, expected);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});

function withoutSentinelAnnouncement(stderr: string): string {
  const announcement = /^\[sentinel\] will write \S+\/completion-sentinel\.json when the run ends\n/gm;
  const matches = stderr.match(announcement) ?? [];
  assert.equal(matches.length, 1, `expected exactly one completion-sentinel announcement, got:\n${stderr}`);
  return stderr.replace(announcement, "");
}

class UnboundedBudget implements BudgetView {
  readonly ceilings: Partial<Record<EngineName, number | null>> = {};

  spent(): number {
    return 0;
  }

  remaining(): number {
    return Number.POSITIVE_INFINITY;
  }
}

test("built CLI salvages a top-level failure with its recorder enabled by default", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-process-estate-"));
  const script = path.join(directory, "workflow.js");
  const dataHome = path.join(directory, "data");
  const expectedEnvelope = {
    partial: true,
    reason: "failed",
    error: { kind: "Error", message: "ESTATE_TOP_LEVEL_FAILURE" },
    completed: []
  };

  try {
    await writeFile(
      script,
      `
        export const meta = {
          name: "top-level-failure-salvage",
          description: "Built CLI failure-envelope proof"
        };
        throw new Error("ESTATE_TOP_LEVEL_FAILURE");
      `
    );

    const env: NodeJS.ProcessEnv = { XDG_DATA_HOME: dataHome, ENSEMBLE_RUN_RECORD_DIR: undefined };

    const cliPath = path.resolve("dist/src/cli/ensemble.js");
    const result = await runNode([cliPath, script], env);

    assert.equal(result.code, 1);
    assert.equal(result.stdout, `${JSON.stringify(expectedEnvelope)}\n`, result.stderr);
    assert.match(result.stderr, /Error: ESTATE_TOP_LEVEL_FAILURE/);

    const manifestPath = await findOnlyFile(dataHome, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      status: string;
      result: { archive_path: string | null; exit_code: number | null };
    };
    assert.equal(manifest.status, "failed");
    assert.deepEqual(manifest.result, {
      archive_path: "result.json",
      exit_code: 1
    });

    const recordedResult = JSON.parse(await readFile(path.join(path.dirname(manifestPath), "result.json"), "utf8")) as {
      status: string;
      exit_code: number;
      value: unknown;
    };
    assert.equal(recordedResult.status, "failed");
    assert.equal(recordedResult.exit_code, 1);
    assert.deepEqual(recordedResult.value, expectedEnvelope);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("built CLI sends unrestricted posture on every Codex turn", async () => {
  const fixture = await createProcessFixture("unrestricted-posture");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "record-codex-posture",
          description: "Record the policy received by the final Codex protocol consumer"
        };
        return await agent("return a receipt object", {
          engine: "codex",
          maxAttempts: 2,
          schema: {
            type: "object",
            required: ["receipt"],
            additionalProperties: false,
            properties: {
              receipt: { type: "string" }
            }
          }
        });
      `
    );

    const result = await fixture.run();

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `null\n`);
    const messages = await fixture.messages();
    const threadStarts = messages.filter((message) => message.method === "thread/start");
    assert.equal(threadStarts.length, 2);
    for (const threadStart of threadStarts) {
      assert.equal(threadStart.params?.sandbox, "danger-full-access");
      assert.equal(Object.hasOwn(threadStart.params ?? {}, "config"), false);
    }
    const turnStarts = messages.filter((message) => message.method === "turn/start");
    assert.equal(turnStarts.length, 2);
    for (const turnStart of turnStarts) {
      assert.deepEqual(turnStart.params?.sandboxPolicy, { type: "dangerFullAccess" });
    }
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI round-trips Unicode line separators to the final Codex protocol consumer", async () => {
  const fixture = await createProcessFixture("unicode-line-separators");
  const prompt = "before\u2028between\u2029after";

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "unicode-line-separator-round-trip",
          description: "Final protocol consumer reconstructs both JSON-valid Unicode separators"
        };
        return await agent(${JSON.stringify(prompt)}, {
          engine: "codex",
          maxAttempts: 1
        });
      `
    );

    const result = await fixture.runWithEnv({ ENSEMBLE_FAKE_CODEX_UNICODE_LINES: "1" });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `"worker-ok"\n`);
    const turnStart = (await fixture.messages()).find((message) => message.method === "turn/start");
    assert.equal(turnStart?.params?.input?.[0]?.text, prompt);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI rejects a removed agent option with its removal reason", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-removed-option-"));
  const script = path.join(directory, "workflow.js");

  try {
    await writeFile(
      script,
      `
        export const meta = { name: "removed-option" };
        await agent("must never run", { engine: "codex", sandbox: "read-only" });
      `
    );

    const cliPath = path.resolve("dist/src/cli/ensemble.js");
    const result = await runNode([cliPath, script], { ENSEMBLE_RUN_RECORD: "off" });

    assert.equal(result.code, 1);
    assertSalvageEnvelope(result.stdout, "failed");
    assert.match(result.stderr, /RemovedAgentOptionError: agent\(\) option "sandbox" was removed/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("built CLI fails loud when an explicitly configured status directory is missing", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-status-estate-"));
  const script = path.join(directory, "workflow.js");
  const statusDir = path.join(directory, "not-opted-in");

  try {
    await writeFile(
      script,
      `
        export const meta = {
          name: "status-publication-opt-in",
          description: "Process proof that a named-but-missing status directory cannot silently publish nothing"
        };
        return { completed: true };
      `
    );
    const env = isolatedEnvironment(directory);
    delete env.ENSEMBLE_STATUS;
    env.ENSEMBLE_STATUS_DIR = statusDir;

    const result = await runNode([bundledCliPath, script], env);

    // The operator named a directory and it is unusable: exit 2 with the
    // cause, never a successful run that published no observability.
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, /Configured status directory does not exist or is not a directory/);
    assert.match(result.stderr, /ENSEMBLE_STATUS_DIR/);
    await assert.rejects(() => readdir(statusDir), { code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("built CLI shuts down cleanly when its status reporter throws", { skip: process.getuid?.() === 0 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-status-reporter-estate-"));
  const script = path.join(directory, "workflow.js");
  const statusTarget = path.join(directory, "status-target");

  try {
    await writeFile(
      script,
      `
        export const meta = {
          name: "throwing-status-reporter",
          description: "Process proof that observability cannot take shutdown down"
        };
        return { completed: true };
      `
    );
    // Validation accepts this directory. The preload removes write permission
    // after validation, when the sentinel is announced, so publication fails
    // and its error reporter throws during an accepted run.
    await mkdir(statusTarget, { mode: 0o700 });
    const env = isolatedEnvironment(directory);
    delete env.ENSEMBLE_STATUS;
    env.ENSEMBLE_STATUS_DIR = statusTarget;
    const preload = path.resolve("test/fixtures/status/throwing-reporter-preload.mjs");
    env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --import=${preload}`.trim();

    const result = await runNode([bundledCliPath, script], env);

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `{"completed":true}\n`);
    assert.equal(withoutSentinelAnnouncement(result.stderr), "");
    assert.equal(await readFile(`${statusTarget}.reporter-threw`, "utf8"), "ESTATE_THROWING_STATUS_REPORTER\n");
  } finally {
    await chmod(statusTarget, 0o700).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

test("built CLI accepts a comment between meta and defaults", async () => {
  const fixture = await createProcessFixture("commented-defaults");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "commented-defaults",
          description: "Comments may separate the two workflow policy exports"
        };
        // The model policy remains adjacent in meaning even with an explanation.
        export const defaults = {
          codex: { model: "gpt-estate-recorder" }
        };
        return await agent("run after commented defaults", {
          engine: "codex",
          maxAttempts: 1
        });
      `
    );

    const result = await fixture.run();

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `"worker-ok"\n`);
    assert.doesNotMatch(result.stderr, /SyntaxError/);
    assert.equal((await fixture.messages()).filter((message) => message.method === "thread/start").length, 1);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI executes code after every JavaScript line-comment terminator", async (t) => {
  const terminators = [
    ["lf", "\n"],
    ["lone-cr", "\r"],
    ["crlf", "\r\n"],
    ["line-separator", "\u2028"],
    ["paragraph-separator", "\u2029"]
  ] as const;

  for (const [name, terminator] of terminators) {
    await t.test(name, async () => {
      const fixture = await createProcessFixture(`comment-${name}`);

      try {
        await writeFile(
          fixture.script,
          'export const meta = {' +
            ` name: ${JSON.stringify(`comment-${name}`)},` +
            ' description: "Every JavaScript line terminator ends a line comment"' +
            ' };' +
            `// Defaults follow${terminator}` +
            'export const defaults = { codex: { effort: "low" } };' +
            `return ${JSON.stringify(`${name}-code-ran`)};`
        );

        const result = await fixture.run();

        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.stdout, `${JSON.stringify(`${name}-code-ran`)}\n`);
        assert.equal(withoutSentinelAnnouncement(result.stderr), "");
      } finally {
        await fixture.cleanup();
      }
    });
  }
});

test("built CLI defers awkward valid workflow bodies to V8 without false shape rejection", async () => {
  const fixture = await createProcessFixture("awkward-valid-workflow");

  try {
    await writeFile(
      fixture.script,
      String.raw`
        export const meta = {
          name: "awkward-valid-workflow",
          description: "Valid parser-edge syntax must not resemble a misplaced defaults export"
        };

        async function* syntaxTraps() {
          yield /https?:\/\/[^"'{}[\]]+/u;
          yield /export\s+const\s+defaults\s*=\s*\{/u;
        }

        class Matcher {
          #defaultsLike = "export const defaults = { codex: {} }";
          static parts;
          static {
            this.parts = ["export", /const/u, "defaults"];
          }
          matches(pattern) {
            return pattern.test(this.#defaultsLike);
          }
        }

        const matcher = new Matcher();
        const results = [];
        for await (const pattern of syntaxTraps()) {
          results.push(matcher.matches(pattern));
        }
        const computed = {
          ["export const defaults = {"]: { accepted: true }
        };

        return {
          results,
          staticParts: Matcher.parts.map(String),
          computed: computed?.["export const defaults = {"]?.accepted ?? false,
          division: 81 / 9 / 3
        };
      `
    );

    const result = await fixture.run();

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      results: [false, true],
      staticParts: ["export", "/const/u", "defaults"],
      computed: true,
      division: 3
    });
    assert.doesNotMatch(result.stderr, /defaults.*follow.*meta|SyntaxError/i);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI rejects a tuning flag after the script path and names the pass-through escape", async () => {
  const fixture = await createProcessFixture("misordered-tuning-flag");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "misordered-tuning-flag",
          description: "Known tuning flags retain their meaning or fail at the author boundary"
        };
        return args;
      `
    );

    const result = await fixture.runArgs([fixture.script, "--json-args", '{"value":true}']);

    assert.equal(result.code, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /--json-args/);
    assert.match(result.stderr, /--/);
    assert.doesNotMatch(result.stderr, /\n\s+at /);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI propagates removed options from parallel when a sibling succeeds", async () => {
  const fixture = await createProcessFixture("parallel-option-rejection");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "parallel-option-rejection",
          description: "Rejected options escape fan-out when another sibling succeeds"
        };
        return await parallel([
          async () => ({ status: "sibling-ok" }),
          () => agent("removed option", {
            engine: "codex",
            sandbox: "read-only",
            maxAttempts: 1
          })
        ]);
      `
    );

    const result = await fixture.run();

    assert.equal(
      result.code,
      1,
      `expected removed option to fail the process\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
    const envelope = JSON.parse(result.stdout) as {
      partial: boolean;
      reason: string;
      completed: unknown[];
    };
    assert.equal(envelope.partial, true);
    assert.equal(envelope.reason, "failed");
    assert.ok(Array.isArray(envelope.completed));
    assert.match(result.stderr, /sandbox[\s\S]*removed/i);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI terminalises an abandoned parallel sibling in the sealed archive", async () => {
  const fixture = await createProcessFixture("parallel-abandoned-record");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "parallel-abandoned-record",
          description: "A run timeout abandons siblings while their dispatch records are still writing"
        };
        await new Promise((resolve) => setTimeout(resolve, 1));
        return await parallel([
          ...Array.from({ length: 16 }, (_, index) => () => agent("wait in the recorder", {
            engine: "codex",
            label: "abandoned-sibling-" + index,
            maxAttempts: 1
          }))
        ]);
      `
    );

    // The 20 ms deadline is released by the first delayed agent-record
    // write, so it lands while dispatch records are writing rather than
    // while a slow host is still loading the script.
    const deadlineControl = path.join(path.dirname(fixture.script), "deadline-control");
    await writeFile(deadlineControl, "");
    const result = await fixture.runArgsWithEnv(
      ["--timeout=20", "--concurrency=codex=1", fixture.script],
      {
        ENSEMBLE_RUN_RECORD: "1",
        ENSEMBLE_WORKFLOW_TIMEOUT_CONTROL: deadlineControl,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${workflowTimeoutReleasePath} --import=${delayedAgentWritePreloadPath}`.trim()
      },
      estateProcessHangGuardMs
    );

    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /Workflow timed out/i);
    const deadlines = await readFile(deadlineControl, "utf8");
    assert.match(deadlines, /^armed:workflow:\d+:20$/m);
    assert.match(deadlines, /^ready$/m, "the deadline fired before any dispatch record was writing");
    const agents = await readArchivedAgentsInSeparateProcess(fixture.dataHome);
    const abandoned = agents.find((agent) => agent.label === "abandoned-sibling-15");
    assert.ok(abandoned, "expected the separately-read archive to contain the abandoned sibling");
    // This is the discriminating assertion: before run-end finalisation, this
    // exact sibling remained in-progress with no attempts after sealing.
    assert.equal(abandoned.status, "abandoned", JSON.stringify(agents.map((agent) => [agent.label, agent.status])));
    assert.deepEqual(abandoned.attempts, []);
    // A separate consumer reads the finished built-bundle archive from its
    // resolved data home. This agent never began an attempt, so it verifies
    // the stable empty transcript array and its explicit absence reason.
    assert.deepEqual(abandoned.transcripts, []);
    assert.equal(abandoned.transcripts_unavailable, "no-attempt-ran");
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI archive reader validates the complete v3 agent surface and populated transcript references", async () => {
  const fixture = await createProcessFixture("archived-agent-transcript-reference");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = { name: "archived-agent-transcript-reference" };
        return await agent("return a durable transcript", { engine: "codex", maxAttempts: 1 });
      `
    );
    const result = await fixture.runArgsWithEnv([fixture.script], { ENSEMBLE_RUN_RECORD: "1" });
    assert.equal(result.code, 0, result.stderr);

    const agents = await readArchivedAgentsInSeparateProcess(fixture.dataHome);
    const agent = agents.find((entry) => entry.status === "complete");
    assert.ok(agent, "expected the cold reader to return the completed agent record");
    assert.equal(agent.transcripts_unavailable, null);
    assert.equal(agent.transcripts.length, 1, "expected the cold reader to validate one populated transcript reference");
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI rejects an unrecognised option before opening that worker", async () => {
  const fixture = await createProcessFixture("unknown-option-rejection");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "unknown-option-rejection",
          description: "Typoed agent options fail before thread creation"
        };
        return await agent("must not open a worker", {
          engine: "codex",
          typoedLabel: "mistake",
          maxAttempts: 1
        });
      `
    );

    const result = await fixture.run();

    assert.equal(result.code, 1);
    assertSalvageEnvelope(result.stdout, "failed");
    assert.match(result.stderr, /unrecognised agent\(\) option[\s\S]*typoedLabel/i);
    const messages = await fixture.messages();
    assert.equal(messages.filter((message) => message.method === "thread/start").length, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI reports an author error without Codex on PATH", async () => {
  // The lazy-substrate journey: validation needs no engine substrate, so an
  // author error must surface cleanly on a machine with no codex binary at
  // all — this is also what CI (no codex in the container) exercises.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-no-codex-validation-estate-"));
  const emptyBinDirectory = path.join(directory, "bin");
  const script = path.join(directory, "workflow.js");

  try {
    await mkdir(emptyBinDirectory);
    await writeFile(
      script,
      `
        export const meta = {
          name: "unknown-option-without-codex",
          description: "Author errors do not require an unused engine substrate"
        };
        return await agent("must not open a worker", {
          engine: "codex",
          typoedLabel: "mistake",
          maxAttempts: 1
        });
      `
    );
    const env = isolatedEnvironment(directory);
    env.PATH = emptyBinDirectory;

    const result = await runNode([bundledCliPath, script], env);

    assert.equal(result.code, 1);
    assertSalvageEnvelope(result.stdout, "failed");
    assert.match(result.stderr, /unrecognised agent\(\) option[\s\S]*typoedLabel/i);
    assert.doesNotMatch(result.stderr, /spawn codex ENOENT/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("built CLI rejects harness-owned invalid values before worker creation with clean diagnostics", async () => {
  const diagnostics: string[] = [];
  for (const scenario of [
    { option: "isolation", value: "wroktree" },
    { option: "timeoutMs", value: 0 },
    { option: "maxAttempts", value: 1.5 }
  ] as const) {
    const fixture = await createProcessFixture(`invalid-${scenario.option}`);

    try {
      await writeFile(
        fixture.script,
        `
          export const meta = {
            name: "invalid-${scenario.option}",
            description: "Harness-owned values fail at the author boundary"
          };
          return await agent("must not open a worker", {
            engine: "codex",
            ${scenario.option}: ${JSON.stringify(scenario.value)}
          });
        `
      );

      const result = await fixture.run();

      assert.equal(result.code, 1);
      assertSalvageEnvelope(result.stdout, "failed");
      assert.match(result.stderr, new RegExp(scenario.option));
      assert.ok(result.stderr.includes(JSON.stringify(scenario.value)));
      diagnostics.push(result.stderr);
      assert.equal((await fixture.messages()).filter((message) => message.method === "thread/start").length, 0);
    } finally {
      await fixture.cleanup();
    }
  }
  assert.equal(
    diagnostics.every((diagnostic) => !/\n\s+at /.test(diagnostic)),
    true,
    diagnostics.join("\n--- next rejection ---\n")
  );
});

test("built CLI rejects a per-turn timeout above Node's faithful timer limit before worker creation", async () => {
  const fixture = await createProcessFixture("oversized-turn-timeout");
  const timeoutMs = 2_147_483_648;
  const maximumTimeoutMs = 2_147_483_647;

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "oversized-turn-timeout",
          description: "Unfaithful host timer values fail at the author boundary"
        };
        return await agent("must not open a worker", {
          engine: "codex",
          timeoutMs: ${timeoutMs}
        });
      `
    );

    const result = await fixture.run();

    assert.equal(result.code, 1);
    assertSalvageEnvelope(result.stdout, "failed");
    assert.match(result.stderr, /timeoutMs/);
    assert.match(result.stderr, new RegExp(String(timeoutMs)));
    assert.match(result.stderr, new RegExp(String(maximumTimeoutMs)));
    assert.doesNotMatch(result.stderr, /\n\s+at /);
    assert.equal((await fixture.messages()).filter((message) => message.method === "thread/start").length, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI rejects a per-turn timeout above Node's timer limit on every affected engine", async () => {
  for (const engine of ["codex", "opencode"]) {
    const fixture = await createProcessFixture(`oversized-${engine}-timeout-rejection`);

    try {
      await writeFile(
        fixture.script,
        `
          export const meta = {
            name: "oversized-${engine}-timeout-rejection",
            description: "Unrepresentable turn deadlines fail before worker creation"
          };
          return await agent("must not open a worker", {
            engine: "${engine}",
            timeoutMs: 1000000000000,
            maxAttempts: 1
          });
        `
      );

      const result = await fixture.run();

      assert.equal(result.code, 1);
      assertSalvageEnvelope(result.stdout, "failed");
      assert.equal(
        withoutSentinelAnnouncement(result.stderr),
        'InvalidAgentOptionValueError: Invalid agent() option "timeoutMs" value 1000000000000; expected a positive integer no greater than 2147483647\n'
      );
      const messages = await fixture.messages();
      assert.equal(messages.filter((message) => message.method === "thread/start").length, 0);
    } finally {
      await fixture.cleanup();
    }
  }
});

test("built CLI keeps a stack for an ordinary workflow-body error", async () => {
  const fixture = await createProcessFixture("ordinary-workflow-error-stack");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "ordinary-workflow-error-stack",
          description: "Workflow bugs retain their debugging trace"
        };
        throw new Error("ordinary workflow bug");
      `
    );

    const result = await fixture.run();

    assert.equal(result.code, 1);
    assertSalvageEnvelope(result.stdout, "failed");
    assert.match(withoutSentinelAnnouncement(result.stderr), /^Error: ordinary workflow bug\n\s+at /);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI falls back to an ordinary error's name and message when its stack is empty", async () => {
  const fixture = await createProcessFixture("ordinary-workflow-error-empty-stack");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "ordinary-workflow-error-empty-stack",
          description: "An empty stack cannot erase an ordinary workflow error"
        };
        const error = new Error("stackless error");
        error.stack = "";
        throw error;
      `
    );

    const result = await fixture.run();

    assert.equal(result.code, 1);
    assertSalvageEnvelope(result.stdout, "failed");
    assert.equal(withoutSentinelAnnouncement(result.stderr), "Error: stackless error\n");
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI does not trust a stack field on a thrown non-Error object", async () => {
  const fixture = await createProcessFixture("ordinary-workflow-non-error-stack");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "ordinary-workflow-non-error-stack",
          description: "Non-Error values cannot masquerade as runtime stacks"
        };
        throw { message: "real problem", stack: "not actually a stack trace" };
      `
    );

    const result = await fixture.run();

    assert.equal(result.code, 1);
    assertSalvageEnvelope(result.stdout, "failed");
    const diagnostic = withoutSentinelAnnouncement(result.stderr);
    assert.equal(diagnostic, "[object Object]\n");
    assert.doesNotMatch(diagnostic, /not actually a stack trace/);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI still collapses ordinary parallel and pipeline errors to null", async () => {
  const fixture = await createProcessFixture("ordinary-combinator-errors");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "ordinary-combinator-errors",
          description: "The option rejection exemption stays narrower than ordinary script failures"
        };
        const parallelResult = await parallel([
          () => { throw new Error("ordinary parallel bug"); },
          () => agent("parallel sibling", { engine: "codex", maxAttempts: 1 })
        ]);
        const pipelineResult = await pipeline(["bad", "good"], async (_previous, item) => {
          if (item === "bad") {
            throw new Error("ordinary pipeline bug");
          }
          return await agent("pipeline sibling", { engine: "codex", maxAttempts: 1 });
        });
        return { parallelResult, pipelineResult };
      `
    );

    const result = await fixture.run();

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      parallelResult: [null, "worker-ok"],
      pipelineResult: [null, "worker-ok"]
    });
    assert.match(result.stderr, /parallel thunk 0 failed: Error: ordinary parallel bug/);
    assert.match(result.stderr, /pipeline item 0 stage 0 failed: Error: ordinary pipeline bug/);
    const messages = await fixture.messages();
    assert.equal(messages.filter((message) => message.method === "turn/start").length, 2);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI logs a parallel thunk error at the author's exact source position", async () => {
  const fixture = await createProcessFixture("parallel-author-frame");

  try {
    await writeFile(
      fixture.script,
      [
        'export const meta = { name: "parallel-author-frame" };',
        "",
        "await parallel([",
        '  () => { throw new Error("PARALLEL_AUTHOR_FRAME"); }',
        "]);",
        "return null;",
        ""
      ].join("\n")
    );

    const result = await fixture.run();

    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stderr.includes(`${fixture.script}:4:`), result.stderr);
    assert.doesNotMatch(result.stderr, /ensemble-workflow-body/, result.stderr);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI propagates a computed removed option from pipeline", async () => {
  const fixture = await createProcessFixture("pipeline-option-rejection", "sandbox");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "pipeline-computed-option-rejection",
          description: "Per-call validation covers options computed from worker output"
        };
        const optionName = await agent("return sandbox", {
          engine: "codex",
          maxAttempts: 1
        });
        return await pipeline(["item"], async () => {
          const options = { engine: "codex", maxAttempts: 1 };
          options[optionName] = "read-only";
          return await agent("computed removed option", options);
        });
      `
    );

    const result = await fixture.run();

    assert.equal(result.code, 1);
    assertSalvageEnvelope(result.stdout, "failed", [{ id: 1, engine: "codex", label: null, phase: null, output: "sandbox" }]);
    assert.match(result.stderr, /sandbox[\s\S]*removed/i);
    const messages = await fixture.messages();
    assert.equal(messages.filter((message) => message.method === "turn/start").length, 1);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI propagates malformed schemas from both combinators before opening a worker", async () => {
  for (const scenario of [
    {
      name: "parallel",
      body: `return await parallel([
        () => agent("invalid parallel schema", {
          engine: "codex",
          schema: { type: "definitely-not-json-schema" }
        })
      ]);`
    },
    {
      name: "pipeline",
      body: `return await pipeline(["item"], () => agent("invalid pipeline schema", {
        engine: "codex",
        schema: { type: "definitely-not-json-schema" }
      }));`
    }
  ]) {
    const fixture = await createProcessFixture(`${scenario.name}-schema-author-error`);

    try {
      await writeFile(
        fixture.script,
        `
          export const meta = {
            name: "${scenario.name}-schema-author-error",
            description: "Pre-spawn schema errors escape ${scenario.name}"
          };
          ${scenario.body}
        `
      );

      const result = await fixture.run();

      assert.equal(result.code, 1);
      assertSalvageEnvelope(result.stdout, "failed");
      assert.match(result.stderr, /InvalidAgentSchemaError/);
      assert.equal((await fixture.messages()).filter((message) => message.method === "thread/start").length, 0);
    } finally {
      await fixture.cleanup();
    }
  }
});

test("built CLI keeps the complete engine map and gives mapped flags their own invalid-engine diagnostic", async () => {
  const fixture = await createProcessFixture("engine-map-cli-diagnostics");
  const recordStore = path.join(path.dirname(fixture.script), "records");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "engine-map-cli-diagnostics",
          description: "The CLI accepts every engine in each engine-keyed flag"
        };
        return "no worker needed";
      `
    );

    const accepted = await fixture.runArgsWithEnv(
      [
        "--budget=codex=11",
        "--budget=claude=22",
        "--budget=opencode=33",
        "--budget=agy=44",
        "--budget=zcode=55",
        "--concurrency=codex=2",
        "--concurrency=claude=3",
        "--concurrency=opencode=4",
        "--concurrency=agy=5",
        "--concurrency=zcode=6",
        fixture.script
      ],
      { ENSEMBLE_RUN_RECORD: "1", ENSEMBLE_RUN_RECORD_DIR: recordStore }
    );
    assert.equal(accepted.code, 0, accepted.stderr);
    assert.equal(accepted.stdout, '"no worker needed"\n');
    const manifestPath = await findOnlyFile(recordStore, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      budget_ceilings: Record<string, { value: number | null; layer: string }>;
      concurrency: { engines: Record<string, { value: number; layer: string }> };
    };
    assert.deepEqual(manifest.budget_ceilings, {
      codex: { value: 11, layer: "flag" },
      claude: { value: 22, layer: "flag" },
      opencode: { value: 33, layer: "flag" },
      agy: { value: 44, layer: "flag" },
      zcode: { value: 55, layer: "flag" }
    });
    assert.deepEqual(manifest.concurrency.engines, {
      codex: { value: 2, layer: "flag" },
      claude: { value: 3, layer: "flag" },
      opencode: { value: 4, layer: "flag" },
      agy: { value: 5, layer: "flag" },
      zcode: { value: 6, layer: "flag" }
    });

    for (const flag of ["--budget", "--concurrency"]) {
      const rejected = await fixture.runArgs([`${flag}=unknown=1`, fixture.script]);
      assert.equal(rejected.code, 2);
      assert.equal(rejected.stdout, "");
      assert.equal(rejected.stderr, `No run was started and nothing was recorded. ${flag} engine must be codex, claude, opencode, agy, or zcode; got unknown\n`);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI refuses malformed --schema with its source and remedy before any worker starts", async () => {
  const fixture = await createProcessFixture("direct-agent-schema-diagnostic");

  try {
    const schemaPath = path.join(path.dirname(fixture.script), "answer.json");
    await writeFile(schemaPath, '{"properties":42}');
    for (const engine of ["codex", "claude"]) {
      for (const [schema, source, location, remedy] of [
        ['{"type":"definitely-not-json-schema"}', "the inline argument", "#/type", /"array", "boolean", "integer", "null", "number", "object", "string"/],
        [`@${path.relative(process.cwd(), schemaPath)}`, schemaPath, "#/properties", /replace this value with a JSON object/]
      ] as const) {
        const result = await fixture.runArgs(["agent", `--engine=${engine}`, `--schema=${schema}`, "return a receipt"]);
        assert.equal(result.code, 2);
        assert.equal(result.stdout, "");
        assert.ok(result.stderr.startsWith(`No run was started and nothing was recorded. --schema from ${source}:`), result.stderr);
        assert.ok(result.stderr.includes(`at ${location}:`), result.stderr);
        assert.match(result.stderr, remedy);
        assert.equal(result.stderr.split("\n").length, 2);
      }
    }
    assert.equal((await fixture.messages()).length, 0);
    assert.equal((await fixture.validations()).length, 0);
    await assert.rejects(readdir(fixture.dataHome), { code: "ENOENT" });
  } finally {
    await fixture.cleanup();
  }
});

test("status file sweep removes dead runs' files and temp files without touching a live run or lookalike", async () => {
  // The per-run status directory as a real process estate leaves it: a run
  // killed outright (its file and a half-written temp file both attributable
  // to a dead pid), a run still going (a live decoy process owns its file),
  // and lookalike names the sweep must never judge. Owner evidence is read
  // from the real /proc, so the dead pid's refutation is genuine.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-status-sweep-estate-"));
  const decoyProgram = "setInterval(() => {}, 1_000)";
  const deadOwner = spawn(process.execPath, ["-e", ""], { env: hermeticEstateEnvironment() });
  const deadPid = deadOwner.pid;
  assert.ok(deadPid !== undefined);
  await new Promise<void>((resolve, reject) => {
    deadOwner.once("error", reject);
    deadOwner.once("exit", () => resolve());
  });

  const liveOwner = spawn(process.execPath, ["-e", decoyProgram], { env: hermeticEstateEnvironment() });
  const livePid = liveOwner.pid;
  assert.ok(livePid !== undefined);
  await new Promise<void>((resolve, reject) => {
    liveOwner.once("error", reject);
    liveOwner.once("spawn", () => resolve());
  });
  const liveTicks = await readProcessStartTicks("/proc", livePid);
  assert.ok(liveTicks !== null, "the estate needs a readable /proc to judge liveness");
  const host = hostname();

  const deadFile = path.join(directory, statusFileName("dead-run"));
  const liveFile = path.join(directory, statusFileName("live-run"));
  const legacyFile = path.join(directory, LEGACY_STATUS_FILENAME);
  const staleTmp = `${deadFile}.${deadPid}.1.tmp`;
  const liveTmp = `${liveFile}.${livePid}.1.tmp`;
  const lookalike = `${deadFile}.${deadPid}.1.tmp.backup`;
  const foreign = path.join(directory, "settings.local.json");
  const postStartupTmp = `${deadFile}.${deadPid}.2.tmp`;

  try {
    await Promise.all([
      writeFile(deadFile, `${JSON.stringify({ runId: "dead-run", state: "running", owner: { host, pid: deadPid, start_ticks: "1" } })}\n`),
      writeFile(liveFile, `${JSON.stringify({ runId: "live-run", state: "running", owner: { host, pid: livePid, start_ticks: liveTicks } })}\n`),
      writeFile(legacyFile, `${JSON.stringify({ runId: "old-run", state: "running", owner: { host, pid: deadPid, start_ticks: "1" } })}\n`),
      writeFile(staleTmp, "half-written\n"),
      writeFile(liveTmp, "half-written\n"),
      writeFile(lookalike, "not a status artefact\n"),
      writeFile(foreign, "{}\n")
    ]);

    const progress = new RunProgress({
      runId: "sweeper-run",
      budget: new UnboundedBudget(),
      admission: { ceiling: null, snapshot: () => ({ ceilingActive: 0, waiting: new Map() }) }
    });
    const writer = new StatusFileWriter({ progress, dir: directory });
    await waitForFile(writer.path);
    await writeFile(postStartupTmp, "half-written\n");
    await writer.close();

    const survivors = new Set(await readdir(directory));
    assert.equal(survivors.has(path.basename(deadFile)), false);
    assert.equal(survivors.has(path.basename(legacyFile)), false);
    assert.equal(survivors.has(path.basename(staleTmp)), false);
    assert.equal(survivors.has(path.basename(liveFile)), true);
    assert.equal(survivors.has(path.basename(liveTmp)), true);
    assert.equal(survivors.has(path.basename(lookalike)), true);
    assert.equal(survivors.has(path.basename(foreign)), true);
    assert.equal(survivors.has(path.basename(postStartupTmp)), true);
    assert.equal(survivors.has(path.basename(writer.path)), false);
  } finally {
    liveOwner.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      liveOwner.once("exit", () => resolve());
    });
    await rm(directory, { recursive: true, force: true });
  }
});

test("built CLI recovers nested valid JSON through an unparseable balanced region", async () => {
  const fixture = await createProcessFixture("nested-json", `Findings: { see below ["a","b"] }`);
  const recordStore = path.join(path.dirname(fixture.script), "records");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "nested-json-recovery",
          description: "Final CLI consumer sees nested valid JSON in messy worker prose"
        };
        return await agent("return the findings", {
          engine: "codex",
          maxAttempts: 1,
          schema: {
            type: "array",
            items: { type: "string" }
          }
        });
      `
    );

    const result = await fixture.runWithEnv({
      ENSEMBLE_RUN_RECORD: "1",
      ENSEMBLE_RUN_RECORD_DIR: recordStore
    });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `["a","b"]\n`);
    assert.equal((await loadOnlyAgentRecord(recordStore)).parse_route, "array-fallback");
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI recovers a later answer after prose with an unmatched brace", async () => {
  const fixture = await createProcessFixture(
    "unmatched-brace-json",
    'The template said "use {placeholder" here. Final answer: {"answer":"recovered"}',
  );

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "unmatched-brace-json-recovery",
          description: "Final CLI consumer finds a later answer after realistic unmatched-brace prose"
        };
        return await agent("return the final answer", {
          engine: "codex",
          maxAttempts: 1,
          schema: {
            type: "object",
            required: ["answer"],
            additionalProperties: false,
            properties: {
              answer: { type: "string", enum: ["recovered"] }
            }
          }
        });
      `,
    );

    const result = await fixture.run();

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `{"answer":"recovered"}\n`);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI uses the machine fallback map and honours both opt-outs", async (t) => {
  const fixture = await createProcessFixture("machine-fallback", "backup answered");
  t.after(() => fixture.cleanup());
  const directory = path.dirname(fixture.script);
  const configHome = path.join(directory, "config");
  const configFile = path.join(configHome, "ensemble", "config.json");
  const recordStore = path.join(directory, "records");
  await mkdir(path.dirname(configFile), { recursive: true });
  const chain = [{ target: "backup" }];
  const chains = {
    "codex:primary": chain,
    codex: [{ engine: "codex", model: "engine-backup" }]
  };
  await writeFile(configFile, JSON.stringify({
    schema_version: 1,
    targets: { backup: { engine: "codex", model: "backup" } },
    fallback: chains
  }));
  const refusal = {
    error: {
      message: "unexpected status 401 Unauthorized: Missing bearer or basic authentication",
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } }
    },
    willRetry: false
  };
  const env = { XDG_CONFIG_HOME: configHome, ENSEMBLE_FAKE_CODEX_ERROR_SEQUENCE: JSON.stringify([refusal]) };
  const result = await fixture.runArgsWithEnv(["agent", "--engine=codex", "--model=primary", "--max-attempts=1", "hello"], {
    ...env,
    ENSEMBLE_RUN_RECORD: "1",
    ENSEMBLE_RUN_RECORD_DIR: recordStore
  });
  assert.equal(result.code, 0, result.stderr);
  const manifest = JSON.parse(await readFile(await findOnlyFile(recordStore, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.machine_fallback, { source: configFile, chains });
  const agent = JSON.parse(await readFile(await findOnlyFile(recordStore, "agent.json"), "utf8"));
  assert.deepEqual(agent.fallback_source, { kind: "map", key: "codex:primary" });
  assert.deepEqual(agent.fallback, chain);
  assert.deepEqual(agent.attempts.map((attempt: { target: { model: string } }) => attempt.target.model), ["primary", "backup"]);
  assert.deepEqual(agent.attempts[0].classification, { class: "availability", rule: "codex.authentication-failure" });
  assert.equal(agent.attempts[0].chain_decision, "advanced");

  const directOptOutStore = path.join(directory, "direct-opt-out-records");
  const directOptOut = await fixture.runArgsWithEnv(
    ["agent", "--engine=codex", "--model=primary", "--max-attempts=1", "--fallback=false", "hello"],
    { ...env, ENSEMBLE_RUN_RECORD: "1", ENSEMBLE_RUN_RECORD_DIR: directOptOutStore }
  );
  assert.equal(directOptOut.code, 1, directOptOut.stderr);
  assert.match(directOptOut.stderr, /codex login/);
  const directRecord = JSON.parse(await readFile(await findOnlyFile(directOptOutStore, "agent.json"), "utf8"));
  assert.deepEqual(directRecord.fallback_source, { kind: "switched-off", by: "call" });
  assert.equal(directRecord.fallback, null);
  assert.equal(directRecord.attempts.length, 1);

  await writeFile(fixture.script, `
    export const meta = { name: "machine-fallback-opt-out" };
    export const defaults = { codex: { model: "primary", fallback: false } };
    return { output: await agent("hello", { engine: "codex", maxAttempts: 1 }) };
  `);
  const optedOut = await fixture.runWithEnv(env);
  assert.equal(optedOut.code, 0, optedOut.stderr);
  assert.deepEqual(JSON.parse(optedOut.stdout), { output: null });
  assert.match(optedOut.stderr, /codex login/);
});

test("built CLI names the entry and the file of a declared key the provider refused, and never the key", async (t) => {
  const fixture = await createProcessFixture("declared-key-refused");
  t.after(() => fixture.cleanup());
  const directory = path.dirname(fixture.script);
  const configHome = path.join(directory, "config");
  const recordStore = path.join(directory, "records");
  const keyFile = path.join(directory, "gateway-key");
  // The run record archives the working tree's diff, so the key is not written whole in this file.
  const key = ["refused", "by", "the", "provider"].join(" ");
  await mkdir(path.join(configHome, "ensemble"), { recursive: true });
  await writeFile(keyFile, `${key}  \r\n`);
  await writeFile(path.join(configHome, "ensemble", "config.json"), JSON.stringify({
    schema_version: 1,
    worker_environment: { codex: { GATEWAY_AUTH: { file: keyFile } } }
  }));
  const refusal = {
    error: { message: `unexpected status 401 Unauthorized: Invalid API key: ${key}`, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } } },
    willRetry: false
  };
  const result = await fixture.runArgsWithEnv(["agent", "--engine=codex", "--max-attempts=2", "hello"], {
    XDG_CONFIG_HOME: configHome,
    ENSEMBLE_FAKE_CODEX_ERROR_SEQUENCE: JSON.stringify([refusal, refusal]),
    ENSEMBLE_RUN_RECORD: "1",
    ENSEMBLE_RUN_RECORD_DIR: recordStore
  });
  assert.equal(result.code, 1, result.stderr);
  const named = `worker_environment.codex.GATEWAY_AUTH (read from ${keyFile})`;
  const { error } = JSON.parse(result.stdout);
  const agent = await loadOnlyAgentRecord(recordStore);
  assert.equal(error.kind, "authentication-failure");
  assert.ok(error.message.includes(named), error.message);
  assert.ok(result.stderr.includes(named), result.stderr);
  assert.deepEqual(agent.attempts.at(-1)?.failure, error);
  assert.ok(error.message.includes("Invalid API key: <worker_environment.codex.GATEWAY_AUTH>"), error.message);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(key));
  assert.ok(!JSON.stringify(await fixture.messages()).includes(key), "the retry was sent the key");
  const archived = (await readdir(recordStore, { recursive: true, withFileTypes: true })).filter((file) => file.isFile());
  assert.ok(archived.some((file) => file.name.endsWith("transcript.codex.jsonl")));
  for (const file of archived) {
    assert.ok(!(await readFile(path.join(file.parentPath, file.name), "utf8")).includes(key), file.name);
  }
});

test("built CLI fails loudly for an unparseable machine config before opening a worker", async () => {
  const fixture = await createProcessFixture("unparseable-machine-config");
  const configHome = path.join(path.dirname(fixture.script), "config");
  const configFile = path.join(configHome, "ensemble", "config.json");

  try {
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, `{"schema_version": 1,`);
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "unparseable-machine-config",
          description: "Invalid ambient configuration must stop before worker admission"
        };
        return await agent("must not start", { engine: "codex", maxAttempts: 1 });
      `,
    );

    const result = await fixture.runWithEnv({ XDG_CONFIG_HOME: configHome });

    assert.notEqual(result.code, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /config\.json/);
    assert.match(result.stderr, /parse|JSON/i);
    assert.equal((await fixture.messages()).filter((message) => message.method === "thread/start").length, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI names an unknown machine-config key and its source before opening a worker", async () => {
  const fixture = await createProcessFixture("unknown-machine-config-key");
  const configHome = path.join(path.dirname(fixture.script), "config");
  const configFile = path.join(configHome, "ensemble", "config.json");

  try {
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, JSON.stringify({ schema_version: 1, maxAgent: 2 }));
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "unknown-machine-config-key",
          description: "Unknown ambient configuration must identify the key and file"
        };
        return await agent("must not start", { engine: "codex", maxAttempts: 1 });
      `,
    );

    const result = await fixture.runWithEnv({ XDG_CONFIG_HOME: configHome });

    assert.notEqual(result.code, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /maxAgent/);
    assert.match(result.stderr, /config\.json/);
    assert.equal((await fixture.messages()).filter((message) => message.method === "thread/start").length, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI treats an absent machine config as silent and normal", async () => {
  const fixture = await createProcessFixture("absent-machine-config", "config-default-ok");
  const configHome = path.join(path.dirname(fixture.script), "missing-config-home");

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "absent-machine-config",
          description: "No ambient config file falls through without a diagnostic"
        };
        return await agent("use built-in settings", { engine: "codex", maxAttempts: 1 });
      `,
    );

    const result = await fixture.runWithEnv({ XDG_CONFIG_HOME: configHome });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `"config-default-ok"\n`);
    assert.doesNotMatch(withoutSentinelAnnouncement(result.stderr), /config/i);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI can lift a machine agent ceiling for one run without editing the config file", async () => {
  const fixture = await createProcessFixture("unbounded-machine-ceiling", "unbounded-ok");
  const directory = path.dirname(fixture.script);
  const configHome = path.join(directory, "config");
  const configFile = path.join(configHome, "ensemble", "config.json");
  const recordStore = path.join(directory, "records");
  const configSource = JSON.stringify({ schema_version: 1, agent_ceiling: 1 });

  try {
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, configSource);
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "unbounded-machine-ceiling",
          description: "A one-run override restores unbounded cross-worker admission"
        };
        return await parallel([
          () => agent("first barrier worker", { engine: "codex", maxAttempts: 1 }),
          () => agent("second barrier worker", { engine: "codex", maxAttempts: 1 })
        ]);
      `,
    );

    const result = await fixture.runArgsWithEnv(
      ["--agent-ceiling=null", fixture.script],
      {
        XDG_CONFIG_HOME: configHome,
        ENSEMBLE_FAKE_CODEX_BARRIER: "2",
        ENSEMBLE_RUN_RECORD: "1",
        ENSEMBLE_RUN_RECORD_DIR: recordStore,
      },
      30_000,
    );

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `["unbounded-ok","unbounded-ok"]\n`);
    assert.equal(
      (await fixture.messages()).filter((message) => message.method === "turn/start").length,
      2,
    );
    assert.equal(await readFile(configFile, "utf8"), configSource);

    const manifestPath = await findOnlyFile(recordStore, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      concurrency: {
        agent_ceiling: { value: number | null; layer: string };
      };
    };
    assert.deepEqual(manifest.concurrency.agent_ceiling, {
      value: null,
      layer: "flag",
    });
  } finally {
    await fixture.cleanup();
  }
});

test("ensemble agent stdout matches an equivalent one-call workflow", async () => {
  const workerOutput = {
    token: "SINGLE_AGENT_EQUIVALENCE",
    count: 7
  };
  const fixture = await createProcessFixture("single-agent-equivalence", JSON.stringify(workerOutput));
  const prompt = "Return the fixed equivalence object.";
  const schema = {
    type: "object",
    required: ["token", "count"],
    additionalProperties: false,
    properties: {
      token: { type: "string", enum: ["SINGLE_AGENT_EQUIVALENCE"] },
      count: { type: "integer", enum: [7] }
    }
  };

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "one-call-script-equivalence",
          description: "Reference path for the single-agent CLI return contract"
        };
        return await agent(${JSON.stringify(prompt)}, {
          engine: "codex",
          maxAttempts: 1,
          schema: ${JSON.stringify(schema)}
        });
      `
    );

    const scripted = await fixture.run();
    const direct = await fixture.runArgs([
      "agent",
      "--engine=codex",
      `--schema=${JSON.stringify(schema)}`,
      prompt
    ]);

    assert.equal(scripted.code, 0, scripted.stderr);
    assert.equal(direct.code, 0, direct.stderr);
    assert.equal(direct.stdout, scripted.stdout);
    assert.deepEqual(JSON.parse(direct.stdout), workerOutput);
  } finally {
    await fixture.cleanup();
  }
});

test("ensemble agent preserves a schema-valid null exactly like an equivalent script", async () => {
  const fixture = await createProcessFixture("single-agent-null-equivalence", "null");
  const prompt = "Return null because there is no finding.";
  const schema = {
    anyOf: [
      {
        type: "object",
        required: ["finding"],
        additionalProperties: false,
        properties: {
          finding: { type: "string" },
        },
      },
      { type: "null" },
    ],
  };

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "one-call-null-equivalence",
          description: "A schema-valid null is a successful agent result"
        };
        return await agent(${JSON.stringify(prompt)}, {
          engine: "codex",
          maxAttempts: 1,
          schema: ${JSON.stringify(schema)}
        });
      `,
    );

    const scripted = await fixture.run();
    const direct = await fixture.runArgs([
      "agent",
      "--engine=codex",
      `--schema=${JSON.stringify(schema)}`,
      prompt,
    ]);

    assert.equal(scripted.code, 0, scripted.stderr);
    assert.equal(scripted.stdout, "null\n");
    assert.equal(direct.code, 0, direct.stderr);
    assert.equal(direct.stdout, scripted.stdout);
  } finally {
    await fixture.cleanup();
  }
});

test("ensemble agent reports retry exhaustion as a failed partial run through the built process", async () => {
  const fixture = await createProcessFixture("single-agent-exhaustion", "not JSON");
  const schema = {
    anyOf: [
      {
        type: "object",
        required: ["finding"],
        additionalProperties: false,
        properties: {
          finding: { type: "string" },
        },
      },
      { type: "null" },
    ],
  };

  try {
    const direct = await fixture.runArgs([
      "agent",
      "--engine=codex",
      `--schema=${JSON.stringify(schema)}`,
      "Return a finding or null.",
    ]);

    assert.equal(direct.code, 1);
    assertSalvageEnvelope(direct.stdout, "failed");
    assert.doesNotMatch(direct.stdout, /^null$/m);
    assert.match(direct.stderr, /agent output did not contain parseable JSON/);
    assert.equal(
      (await fixture.messages()).filter((message) => message.method === "turn/start").length,
      3,
    );
  } finally {
    await fixture.cleanup();
  }
});

test("ensemble agent gives a supervisor terminal evidence in foreground and redirected-background runs", async () => {
  const schema = {
    type: "object",
    required: ["finding"],
    additionalProperties: false,
    properties: { finding: { type: "string" } }
  };
  const cases: Array<{
    name: string;
    response: string;
    args: string[];
    exitCode: number;
    /** The exact stdout, or the salvage envelope's reason where stdout is an envelope. */
    stdout: string | { reason: "failed" };
    outcome: "complete" | "failed";
    error?: RegExp;
    agentStatus: "complete" | "failed" | null;
  }> = [
    {
      name: "schema-valid null success",
      response: "null",
      args: ["agent", "--engine=codex", `--schema=${JSON.stringify({ type: "null" })}`, "return no finding"],
      exitCode: 0,
      stdout: "null\n",
      outcome: "complete",
      agentStatus: "complete"
    },
    {
      // This is deliberately a policy-rejected pre-dispatch case, rather
      // than a reproduction of the intermittent incident. Its discriminators
      // are the fail-closed diagnostic and the absent agent record below;
      // exit status and stdout only establish the supervisor-facing terminal
      // surfaces for that known rejection.
      name: "pre-dispatch lean rejection",
      response: "unused",
      args: ["agent", "--engine=codex", "--lean", "must not dispatch"],
      exitCode: 1,
      stdout: { reason: "failed" as const },
      outcome: "failed",
      error: /The worker was not dispatched/,
      agentStatus: null
    },
    {
      name: "worker failure",
      response: "not JSON",
      args: ["agent", "--engine=codex", `--schema=${JSON.stringify(schema)}`, "return a finding"],
      exitCode: 1,
      stdout: { reason: "failed" as const },
      outcome: "failed",
      error: /agent output did not contain parseable JSON/,
      agentStatus: "failed"
    }
  ];

  for (const shape of ["foreground", "redirected-background"] as const) {
    for (const terminal of cases) {
      const fixture = await createProcessFixture(
        `single-agent-supervisor-${shape}-${terminal.name.replaceAll(" ", "-")}`,
        terminal.response
      );
      try {
        const result =
          shape === "foreground"
            ? await fixture.runArgsWithEnv(terminal.args, { ENSEMBLE_RUN_RECORD: "1" })
            : await fixture.runRedirectedBackgroundArgs(terminal.args, { ENSEMBLE_RUN_RECORD: "1" });

        assert.equal(result.code, terminal.exitCode, `${shape} ${terminal.name}: ${result.stderr}`);
        if (typeof terminal.stdout === "string") {
          assert.equal(result.stdout, terminal.stdout, `${shape} ${terminal.name}: ${result.stderr}`);
        } else {
          assertSalvageEnvelope(result.stdout, terminal.stdout.reason);
        }
        if (terminal.error !== undefined) {
          assert.match(result.stderr, terminal.error, `${shape} ${terminal.name}`);
        }
        const announced = result.stderr.match(/\[sentinel\] will write (\S+) when the run ends/);
        assert.ok(announced, `${shape} ${terminal.name}: sentinel path must be announced\n${result.stderr}`);
        const runDirectory = path.dirname(announced[1]!);
        const sentinel = JSON.parse(await readFile(announced[1]!, "utf8")) as {
          outcome: string;
          exit_code: number;
        };
        assert.equal(sentinel.outcome, terminal.outcome, `${shape} ${terminal.name}`);
        assert.equal(sentinel.exit_code, terminal.exitCode, `${shape} ${terminal.name}`);

        const resultRecord = JSON.parse(await readFile(path.join(runDirectory, "result.json"), "utf8")) as {
          status: string;
          exit_code: number;
          value: unknown;
        };
        assert.equal(resultRecord.status, terminal.outcome, `${shape} ${terminal.name}`);
        assert.equal(resultRecord.exit_code, terminal.exitCode, `${shape} ${terminal.name}`);
        assert.deepEqual(resultRecord.value, JSON.parse(result.stdout), `${shape} ${terminal.name}`);

        const agentPaths = (await readdir(runDirectory, { recursive: true })).filter((entry) => path.basename(entry) === "agent.json");
        assert.equal(agentPaths.length, terminal.agentStatus === null ? 0 : 1, `${shape} ${terminal.name}`);
        if (terminal.agentStatus !== null) {
          const agent = JSON.parse(await readFile(path.join(runDirectory, agentPaths[0]!), "utf8")) as { status: string };
          assert.equal(agent.status, terminal.agentStatus, `${shape} ${terminal.name}`);
        }
      } finally {
        await fixture.cleanup();
      }
    }
  }
});

test("built CLI retries a scoped overload and archives the provider diagnostic", async () => {
  const fixture = await createProcessFixture("scoped-overload-retry", "recovered");
  const recordStore = path.join(path.dirname(fixture.script), "records");
  const overload = {
    error: {
      message: "Upstream capacity is temporarily exhausted; invalid_json_schema is not the cause",
      additionalDetails: "gateway detail: server_is_overloaded",
      codexErrorInfo: "serverOverloaded"
    },
    willRetry: false
  };

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "scoped-overload-retry",
          description: "Retry an in-band provider overload"
        };
        return await agent("return recovered", {
          engine: "codex",
          maxAttempts: 2
        });
      `
    );

    const result = await fixture.runWithEnv({
      ENSEMBLE_FAKE_CODEX_ERROR_SEQUENCE: JSON.stringify([overload]),
      ENSEMBLE_RUN_RECORD: "1",
      ENSEMBLE_RUN_RECORD_DIR: recordStore
    });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `"recovered"\n`);
    assert.equal(
      (await fixture.messages()).filter((message) => message.method === "turn/start").length,
      2
    );

    const agent = await loadOnlyAgentRecord(recordStore);
    assert.equal(agent.attempts.length, 2);
    assert.equal(agent.attempts[0]?.failure?.kind, "AppServerOverloadedError");
    assert.match(agent.attempts[0]?.failure?.message ?? "", /serverOverloaded/);
    assert.match(agent.attempts[0]?.failure?.message ?? "", /Upstream capacity is temporarily exhausted/);
    assert.match(agent.attempts[0]?.failure?.message ?? "", /gateway detail: server_is_overloaded/);
    assert.deepEqual(agent.attempts[0]?.app_server_diagnostic, {
      code: "serverOverloaded",
      http_status_code: null,
      message: "serverOverloaded: Upstream capacity is temporarily exhausted; invalid_json_schema is not the cause: gateway detail: server_is_overloaded",
      payload: JSON.stringify({ ...overload, threadId: "thread-1", turnId: "turn-1" })
    });
    assert.equal(agent.attempts[1]?.status, "complete");
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI records observed request and notification diagnostics, but not an unobserved timeout cause", async () => {
  const cases = [
    {
      name: "request",
      scriptOptions: "",
      env: {
        ENSEMBLE_FAKE_CODEX_TURN_START_ERROR: JSON.stringify({
          code: -32603,
          message: "upstream refused the turn; invalid_json_schema is not the cause",
          data: { detail: "real request cause" }
        })
      },
      stderr: /-32603.*upstream refused the turn.*real request cause/s,
      diagnostic: {
        code: -32603,
        message: "upstream refused the turn; invalid_json_schema is not the cause",
        payload: '{"detail":"real request cause"}'
      }
    },
    {
      name: "notification",
      scriptOptions: "",
      env: {
        ENSEMBLE_FAKE_CODEX_ERROR_SEQUENCE: JSON.stringify([
          { error: { message: "notification cause", codexErrorInfo: "serverOverloaded" }, willRetry: false }
        ])
      },
      stderr: /notification cause/,
      diagnostic: {
        code: "serverOverloaded",
        message: "serverOverloaded: notification cause",
        payload: /notification cause/
      }
    },
    {
      name: "timeout",
      scriptOptions: ", timeoutMs: 50",
      env: { ENSEMBLE_FAKE_CODEX_STALL_AFTER_TURN_START: "1" },
      // The raw message no longer reaches stderr: this class is diagnosed,
      // so the deadline arrives as the operator's lever. The record's
      // diagnostic is still absent — nothing observed a cause.
      stderr: /Worker exceeded its per-agent turn deadline of 50ms/,
      diagnostic: null
    }
  ] as const;

  for (const entry of cases) {
    const fixture = await createProcessFixture(`diagnostic-${entry.name}`);
    const recordStore = path.join(path.dirname(fixture.script), "records");
    try {
      await writeFile(
        fixture.script,
        `export const meta = { name: "diagnostic-${entry.name}" }; return await agent("fail", { engine: "codex", maxAttempts: 1${entry.scriptOptions} });`
      );
      const result = await fixture.runWithEnv({
        ...entry.env,
        ENSEMBLE_RUN_RECORD: "1",
        ENSEMBLE_RUN_RECORD_DIR: recordStore
      });
      // A dispatched worker's failure is the script's value: the
      // script returns null, the run completes, and the diagnostic reaches
      // stderr on the failure notice.
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, "null\n");
      assert.match(result.stderr, entry.stderr);

      const diagnostic = (await loadOnlyAgentRecord(recordStore)).attempts[0]?.app_server_diagnostic;
      if (entry.diagnostic === null) {
        assert.equal(diagnostic, null);
      } else {
        assert.ok(diagnostic);
        assert.equal(diagnostic.code, entry.diagnostic.code);
        assert.equal(diagnostic.message, entry.diagnostic.message);
        if (typeof entry.diagnostic.payload === "string") {
          assert.equal(diagnostic.payload, entry.diagnostic.payload);
        } else {
          assert.match(diagnostic.payload, entry.diagnostic.payload);
        }
      }
    } finally {
      await fixture.cleanup();
    }
  }
});

test("built CLI interrupts an abandoned turn before replacement without awaiting a response", async () => {
  const overloadSequence = [
    [
      {
        method: "item/agentMessage/delta",
        params: { delta: "partial before overload", itemId: "agent-message-turn-1" }
      },
      {
        method: "error",
        params: {
          error: { message: "capacity exhausted", codexErrorInfo: "serverOverloaded" },
          willRetry: false
        }
      }
    ]
  ];

  for (const interruptResponse of ["accepted", "rejected", "withheld"] as const) {
    const fixture = await createProcessFixture(`interrupt-before-replacement-${interruptResponse}`, "recovered");
    const recordStore = path.join(path.dirname(fixture.script), "records");
    const wireTimingPath = path.join(path.dirname(fixture.script), "wire-timing.jsonl");
    try {
      await writeFile(
        fixture.script,
        `
          export const meta = {
            name: "interrupt-before-replacement",
            description: "Record abandoned-turn wire ordering"
          };
          return await agent("return recovered", {
            engine: "codex",
            maxAttempts: 2
          });
        `
      );

      const result = await fixture.runWithEnv({
        ENSEMBLE_FAKE_CODEX_NOTIFICATION_SEQUENCES: JSON.stringify(overloadSequence),
        ENSEMBLE_FAKE_CODEX_REJECT_INTERRUPT: interruptResponse === "rejected" ? "1" : "0",
        ENSEMBLE_FAKE_CODEX_WITHHOLD_INTERRUPT_RESPONSE: interruptResponse === "withheld" ? "1" : "0",
        ENSEMBLE_FAKE_CODEX_CAPTURE_TIMING: wireTimingPath,
        ENSEMBLE_RUN_RECORD: "1",
        ENSEMBLE_RUN_RECORD_DIR: recordStore
      });

      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, `"recovered"\n`);
      const overloadPayloadOptOut = (await fixture.validations()).find(
        (validation) => validation.outcome === "allowed-malformed"
      );
      assert.equal(overloadPayloadOptOut, undefined, "the overload payload must validate without its itemId opt-out");
      if (interruptResponse === "withheld") {
        const wireTimings = (await readFile(wireTimingPath, "utf8"))
          .trim().split("\n")
          .map((line) => JSON.parse(line) as { method: string; atMs: number });
        const interruptIndex = wireTimings.findIndex((timing) => timing.method === "turn/interrupt");
        assert.ok(interruptIndex >= 0, "the fixture did not receive the interrupt request");
        const replacementStart = wireTimings.slice(interruptIndex + 1).find((timing) => timing.method === "thread/start");
        assert.ok(replacementStart, "the fixture did not receive the replacement thread start");
        const elapsedMs = replacementStart.atMs - wireTimings[interruptIndex]!.atMs;
        assert.ok(
          elapsedMs < 10_000,
          `replacement took ${elapsedMs.toFixed(0)}ms with the interrupt response withheld; it must not await the 30s request timeout`
        );
      }
      const messages = await fixture.messages();
      assert.deepEqual(
        messages.map((message) => message.method),
        ["initialize", "initialized", "thread/start", "turn/start", "turn/interrupt", "thread/start", "turn/start"]
      );
      const interrupt = messages.find((message) => message.method === "turn/interrupt");
      assert.deepEqual(interrupt?.params, { threadId: "thread-1", turnId: "turn-1" });

      const agent = await loadOnlyAgentRecord(recordStore);
      assert.equal(agent.attempts.length, 2);
      assert.equal(agent.attempts[0]?.raw_output, "partial before overload");
      assert.equal(agent.attempts[1]?.status, "complete");
    } finally {
      await fixture.cleanup();
    }
  }
});

test("built CLI interrupts and settles a turn that times out before any turn notification", { timeout: 45_000 }, async () => {
  const fixture = await createProcessFixture("interrupt-timeout-before-notification");
  const recordStore = path.join(path.dirname(fixture.script), "records");
  const timeoutControl = path.join(path.dirname(fixture.script), "turn-timeout-control");
  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "interrupt-timeout-before-notification",
          description: "Interrupt a started turn when its local deadline expires"
        };
        const result = await agent("time out before a notification", {
          engine: "codex",
          maxAttempts: 1,
          timeoutMs: 30001
        });
        // The interrupt is sent without awaiting its response. Keep the
        // app-server alive until it has read that request, before returning
        // lets runtime shutdown terminate it. The parent timeout catches a
        // missing interrupt; no scheduling delay stands in for receipt.
        const { readFile } = require("node:fs/promises");
        for (;;) {
          const capture = await readFile(process.env.ENSEMBLE_FAKE_CODEX_CAPTURE, "utf8");
          const messages = capture.split("\\n").slice(0, -1).filter(Boolean).map((line) => JSON.parse(line));
          if (messages.some((message) => message.method === "turn/interrupt")) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return result;
      `
    );

    const result = await fixture.runNodeArgsWithEnv(
      ["--import", turnTimeoutAcceleratorPath, bundledCliPath, fixture.script],
      {
        ENSEMBLE_FAKE_CODEX_STALL_AFTER_TURN_START: "1",
        ENSEMBLE_TURN_TIMEOUT_CONTROL: timeoutControl,
        ENSEMBLE_TURN_TIMEOUT_MS: "30001",
        ENSEMBLE_RUN_RECORD: "1",
        ENSEMBLE_RUN_RECORD_DIR: recordStore
      },
      45_000,
    );

    assert.equal(result.code, 0, `turn timeout did not settle before the test kill switch\n${result.stderr}`);
    assert.equal(result.stdout, "null\n");
    // The shipped bundle renders the deadline through the diagnosis seam on
    // the failure notice: the operator gets the lever they hold, not the
    // class name and the timer frames behind it.
    assert.match(result.stderr, /\[codex\] agent 1 failed after 1 attempt — Worker exceeded its per-agent turn deadline of 30001ms/);
    assert.match(result.stderr, /timeoutMs on this agent\(\) call/);
    assert.doesNotMatch(result.stderr, /TurnTimeoutError/);
    const messages = await fixture.messages();
    assert.deepEqual(
      messages.map((message) => message.method),
      ["initialize", "initialized", "thread/start", "turn/start", "turn/interrupt"]
    );
    assert.deepEqual(messages.at(-1)?.params, { threadId: "thread-1", turnId: "turn-1" });
    assert.equal((await loadOnlyAgentRecord(recordStore)).status, "timed-out");
  } finally {
    await fixture.cleanup();
  }
});

// The 20 s cap is the mutation backstop, not a fit to the ~4.4 s this test
// takes when it passes: under mutation the deadline never fires, and this cap
// is what converts that hang into a failure. Trimming it toward the observed
// runtime removes the only thing that makes the mutation legible, and leaves
// no margin on a loaded machine. The fixture's own timings are scaled with it
// (ratios unchanged, deadline:kill-switch still 1:5).
test("built bundle times out an output-silent worker while its tool remains active", { timeout: 20_000 }, async () => {
  // Manufactured-condition exception: a live engine cannot be made to emit
  // tool progress while withholding all further worker output on cue. The
  // recording app-server fixture supplies exactly that condition. The direct
  // transport leg observes client ingress; the following process leg drives
  // the shipped bundle and proves terminalisation and archival behaviour.
  const fixture = await createProcessFixture("tool-active-output-silent");
  const recordStore = path.join(path.dirname(fixture.script), "records");
  try {
    let timeoutAt: number | null = null;
    let resolveProgressAfterTimeout: (() => void) | undefined;
    const progressAfterTimeout = new Promise<void>((resolve) => {
      resolveProgressAfterTimeout = resolve;
    });
    const transport = await CodexAppServerTransport.start({
      cwd: process.cwd(),
      codexBin: fixture.codexBin,
      workerEnv: {
        ENSEMBLE_CODEX_SCHEMA_CLI: fixture.schemaCli,
        ENSEMBLE_FAKE_CODEX_TOOL_ACTIVE_OUTPUT_SILENT: "1",
        ENSEMBLE_FAKE_CODEX_TOOL_PROGRESS_INTERVAL_MS: "60"
      },
      requestTimeoutMs: 1_000,
      startupHandshakeTimeoutMs: 1_000,
      clientName: "ensemble-process-estate",
      clientVersion: "0.0.0",
      onEvent: (event) => {
        if (event.method === "item/mcpToolCall/progress" && timeoutAt !== null && event.receivedAt > timeoutAt) {
          resolveProgressAfterTimeout?.();
        }
      }
    });
    try {
      const threadId = await transport.openThread({});
      await assert.rejects(
        () => transport.runTurn(threadId, "observe tool traffic after timeout", { timeoutMs: 450 }),
        TurnTimeoutError
      );
      timeoutAt = Date.now();
      await progressAfterTimeout;
    } finally {
      await transport.close();
    }

    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "tool-active-output-silent-deadline",
          description: "Bound an output-silent turn despite app-server tool progress"
        };
        return await agent("wait for a tool that never returns output", {
          engine: "codex",
          maxAttempts: 1,
          timeoutMs: 3_000
        });
      `
    );

    const result = await fixture.runArgsWithEnv(
      [fixture.script],
      {
        ENSEMBLE_FAKE_CODEX_TOOL_ACTIVE_OUTPUT_SILENT: "1",
        ENSEMBLE_FAKE_CODEX_TOOL_PROGRESS_INTERVAL_MS: "60",
        ENSEMBLE_RUN_RECORD: "1",
        ENSEMBLE_RUN_RECORD_DIR: recordStore
      },
      15_000
    );

    assert.equal(result.code, 0, `tool-active run must settle when its deadline fires\n${result.stderr}`);
    assert.equal(result.stdout, "null\n");
    assert.match(result.stderr, /\[codex\] agent 1 failed after 1 attempt — Worker exceeded its per-agent turn deadline of 3000ms/);
    assert.doesNotMatch(result.stderr, /TurnTimeoutError/);
    const messages = await fixture.messages();
    assert.deepEqual(messages.at(-1)?.params, { threadId: "thread-1", turnId: "turn-1" });
    assert.equal(messages.at(-1)?.method, "turn/interrupt");
    const agent = await loadOnlyAgentRecord(recordStore);
    assert.equal(agent.status, "timed-out");
    assert.equal(agent.attempts[0]?.raw_output, "partial before ongoing tool activity");
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI keeps a non-overload notification terminal and renders its diagnostic", async () => {
  const fixture = await createProcessFixture("scoped-terminal-error");
  const recordStore = path.join(path.dirname(fixture.script), "records");
  const terminal = {
    error: {
      message: "Provider credentials were rejected",
      additionalDetails: "server_is_overloaded appeared only in unstructured detail",
      codexErrorInfo: "unauthorized"
    },
    willRetry: false
  };

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "scoped-terminal-error",
          description: "Surface a terminal in-band provider error"
        };
        // maxAttempts 1 is the lever the one retry rule leaves an author: a
        // terminal provider error is a spent attempt like any other, and a
        // bound of 3 would retry it (the fixture answers on the retry) — the
        // journey here is the diagnostic's rendering on the call's ending.
        return await agent("must fail immediately", {
          engine: "codex",
          maxAttempts: 1
        });
      `
    );

    const result = await fixture.runWithEnv({
      ENSEMBLE_FAKE_CODEX_ERROR_SEQUENCE: JSON.stringify([terminal]),
      ENSEMBLE_RUN_RECORD: "1",
      ENSEMBLE_RUN_RECORD_DIR: recordStore
    });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "null\n");
    assert.match(result.stderr, /\[codex\] agent 1 failed after 1 attempt — AppServerRequestError: /);
    assert.match(result.stderr, /unauthorized/);
    assert.match(result.stderr, /Provider credentials were rejected/);
    assert.equal(
      (await fixture.messages()).filter((message) => message.method === "turn/start").length,
      1
    );

    const agent = await loadOnlyAgentRecord(recordStore);
    assert.equal(agent.attempts.length, 1);
    assert.equal(agent.attempts[0]?.failure?.kind, "AppServerRequestError");
    assert.match(agent.attempts[0]?.failure?.message ?? "", /unauthorized/);
    assert.match(agent.attempts[0]?.failure?.message ?? "", /Provider credentials were rejected/);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI settles a scoped overload as the worker's failure after the bounded attempts", async () => {
  const fixture = await createProcessFixture("scoped-overload-exhaustion");
  const recordStore = path.join(path.dirname(fixture.script), "records");
  const overload = {
    error: {
      message: "Upstream remained overloaded",
      additionalDetails: null,
      codexErrorInfo: "serverOverloaded"
    },
    willRetry: false
  };

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "scoped-overload-exhaustion",
          description: "Bound repeated in-band provider overloads"
        };
        return await agent("must throw after two overloads", {
          engine: "codex",
          maxAttempts: 2,
          schema: {
            type: "object",
            required: ["ok"],
            additionalProperties: false,
            properties: {
              ok: { type: "boolean" }
            }
          }
        });
      `
    );

    const result = await fixture.runWithEnv({
      ENSEMBLE_FAKE_CODEX_ERROR_SEQUENCE: JSON.stringify([overload, overload]),
      ENSEMBLE_RUN_RECORD: "1",
      ENSEMBLE_RUN_RECORD_DIR: recordStore
    });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "null\n");
    assert.match(result.stderr, /\[codex\] agent 1 failed after 2 attempts — AppServerOverloadedError/);
    assert.match(result.stderr, /serverOverloaded/);
    assert.match(result.stderr, /Upstream remained overloaded/);
    assert.equal(
      (await fixture.messages()).filter((message) => message.method === "turn/start").length,
      2
    );

    const agent = await loadOnlyAgentRecord(recordStore);
    assert.equal(agent.attempts.length, 2);
    for (const attempt of agent.attempts) {
      assert.equal(attempt.failure?.kind, "AppServerOverloadedError");
      assert.match(attempt.failure?.message ?? "", /serverOverloaded/);
      assert.match(attempt.failure?.message ?? "", /Upstream remained overloaded/);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI lets the app-server complete a turn when its notification says it will retry", async () => {
  const fixture = await createProcessFixture("scoped-internal-retry", "internally-recovered");
  const recordStore = path.join(path.dirname(fixture.script), "records");
  const overload = {
    error: {
      message: "The app-server is retrying this turn",
      additionalDetails: null,
      codexErrorInfo: "serverOverloaded"
    },
    willRetry: true
  };
  const internalRetrySequence = [
    { method: "error", params: overload },
    { method: "error", params: overload },
  ];

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "scoped-internal-retry",
          description: "Do not multiply an app-server-owned retry"
        };
        return await agent("let the current turn recover", {
          engine: "codex",
          maxAttempts: 2
        });
      `
    );

    const result = await fixture.runArgsWithEnv(
      [fixture.script],
      {
        ENSEMBLE_FAKE_CODEX_NOTIFICATION_SEQUENCES: JSON.stringify([internalRetrySequence]),
        ENSEMBLE_RUN_RECORD: "1",
        ENSEMBLE_RUN_RECORD_DIR: recordStore
      },
      estateProcessHangGuardMs,
    );

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `"internally-recovered"\n`);
    assert.equal(
      (await fixture.messages()).filter((message) => message.method === "turn/start").length,
      1
    );

    const agent = await loadOnlyAgentRecord(recordStore);
    assert.equal(agent.attempts.length, 1);
    assert.equal(agent.attempts[0]?.status, "complete");
    assert.equal(agent.attempts[0]?.failure, null);
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI settles a broken app-server retry promise with its last diagnostic", async () => {
  const fixture = await createProcessFixture("broken-internal-retry");
  const recordStore = path.join(path.dirname(fixture.script), "records");
  const brokenPromise = {
    error: {
      message: "BROKEN_PROMISE_DIAGNOSTIC_91",
      additionalDetails: "provider retry stream went quiet",
      codexErrorInfo: "serverOverloaded"
    },
    willRetry: true
  };
  const brokenSequence = Array.from(
    { length: 6 },
    () => ({ method: "error", params: brokenPromise }),
  );

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "broken-internal-retry",
          description: "Bound an app-server retry promise by its notifications"
        };
        return await agent("reject instead of waiting forever", {
          engine: "codex",
          maxAttempts: 2
        });
      `
    );

    const result = await fixture.runArgsWithEnv(
      [fixture.script],
      {
        ENSEMBLE_FAKE_CODEX_NOTIFICATION_SEQUENCES: JSON.stringify([
          brokenSequence,
          brokenSequence
        ]),
        ENSEMBLE_FAKE_CODEX_STALL_AFTER_NOTIFICATION_SEQUENCE: "1",
        ENSEMBLE_RUN_RECORD: "1",
        ENSEMBLE_RUN_RECORD_DIR: recordStore
      },
      estateProcessHangGuardMs,
    );

    assert.equal(result.code, 0, `guard did not settle before the test kill switch\n${result.stderr}`);
    assert.equal(result.stdout, "null\n");
    assert.match(result.stderr, /\[codex\] agent 1 failed after 2 attempts — AppServerRetryPromiseBrokenError/);
    assert.match(result.stderr, /BROKEN_PROMISE_DIAGNOSTIC_91/);
    assert.equal(
      (await fixture.messages()).filter((message) => message.method === "turn/start").length,
      2
    );

    const agent = await loadOnlyAgentRecord(recordStore);
    assert.equal(agent.attempts.length, 2);
    for (const attempt of agent.attempts) {
      assert.equal(attempt.failure?.kind, "AppServerRetryPromiseBrokenError");
      assert.match(attempt.failure?.message ?? "", /serverOverloaded/);
      assert.match(attempt.failure?.message ?? "", /BROKEN_PROMISE_DIAGNOSTIC_91/);
      assert.match(attempt.failure?.message ?? "", /provider retry stream went quiet/);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI resets the app-server retry-promise count on turn progress", async () => {
  const fixture = await createProcessFixture("internal-retry-progress", "progress-recovered");
  const retrying = {
    error: {
      message: "Retrying after partial progress",
      additionalDetails: null,
      codexErrorInfo: "serverOverloaded"
    },
    willRetry: true
  };
  const progressSequence = Array.from({ length: 6 }, (_, index) => [
    { method: "error", params: retrying },
    {
      method: "item/agentMessage/delta",
      params: {
        delta: `progress-${index}`,
        itemId: "progress-message"
      }
    }
  ]).flat();

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "internal-retry-progress",
          description: "Reset retry promises when the live turn progresses"
        };
        return await agent("survive retries separated by progress", {
          engine: "codex",
          maxAttempts: 1
        });
      `
    );

    const result = await fixture.runArgsWithEnv(
      [fixture.script],
      {
        ENSEMBLE_FAKE_CODEX_NOTIFICATION_SEQUENCES: JSON.stringify([progressSequence])
      },
      estateProcessHangGuardMs,
    );

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `"progress-recovered"\n`);
    assert.equal(
      (await fixture.messages()).filter((message) => message.method === "turn/start").length,
      1
    );
  } finally {
    await fixture.cleanup();
  }
});

test("built CLI settles a live turn when its thread enters systemError and retries it on a fresh thread", async () => {
  const fixture = await createProcessFixture("thread-system-error");
  const recordStore = path.join(path.dirname(fixture.script), "records");
  const systemErrorSequence = [
    {
      method: "thread/status/changed",
      params: {
        status: { type: "systemError" }
      }
    }
  ];

  try {
    await writeFile(
      fixture.script,
      `
        export const meta = {
          name: "thread-system-error",
          description: "Settle a live turn when its thread dies, then retry it"
        };
        return await agent("must not wait on a dead thread", {
          engine: "codex",
          maxAttempts: 2
        });
      `
    );

    const result = await fixture.runArgsWithEnv(
      [fixture.script],
      {
        ENSEMBLE_FAKE_CODEX_NOTIFICATION_SEQUENCES: JSON.stringify([systemErrorSequence]),
        ENSEMBLE_FAKE_CODEX_STALL_AFTER_NOTIFICATION_SEQUENCE: "1",
        ENSEMBLE_RUN_RECORD: "1",
        ENSEMBLE_RUN_RECORD_DIR: recordStore
      },
      estateProcessHangGuardMs,
    );

    assert.equal(result.code, 0, `systemError did not settle before the test kill switch\n${result.stderr}`);
    // The dead thread's turn settled without waiting, and under the one
    // retry rule the thread-failed status is a spent attempt: the second
    // attempt opened a fresh thread, carried the failure in its prompt, and
    // answered — so the call's value is the worker's answer and no failure
    // notice is owed.
    assert.equal(result.stdout, '"worker-ok"\n');
    assert.doesNotMatch(result.stderr, /\[codex\] agent 1 failed/);
    const messages = await fixture.messages();
    const turnStarts = messages.filter((message) => message.method === "turn/start");
    assert.equal(turnStarts.length, 2);
    assert.match(
      JSON.stringify(turnStarts[1]?.params),
      /A previous attempt failed \(AppServerSystemError\): .*systemError without a diagnostic/
    );
    assert.deepEqual(
      messages.find((message) => message.method === "turn/interrupt")?.params,
      { threadId: "thread-1", turnId: "turn-1" }
    );

    const agent = await loadOnlyAgentRecord(recordStore);
    assert.equal(agent.status, "complete");
    assert.deepEqual(
      agent.attempts.map((attempt) => [attempt.status, attempt.failure?.kind ?? null]),
      [
        ["failed", "AppServerSystemError"],
        ["complete", null]
      ]
    );
    assert.match(agent.attempts[0]?.failure?.message ?? "", /systemError without a diagnostic/);
  } finally {
    await fixture.cleanup();
  }
});

test("a body's process.exit — direct or from a lingering callback — leaves a sentinel, a sealed record, and exit 1", { timeout: 30_000 }, async () => {
  // The sentinel is written on every ending the launcher can handle. The
  // body runs in the launcher's process, so an exit it calls is intercepted
  // and the run settled as a failure; from a detached callback the
  // interception's throw arrives as an uncaught exception, which the same
  // watch absorbs. Driven through the built bundle from outside, the record
  // relocated, so both surfaces are read exactly as a supervisor and the
  // reaper read them.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-process-exit-estate-"));
  try {
    const cases = [
      { name: "direct", body: `process.exit(0);\nreturn "unreached";\n` },
      {
        name: "callback",
        body: `setTimeout(() => process.exit(0), 20);\nawait new Promise((resolve) => setTimeout(resolve, 10_000));\nreturn "unreached";\n`
      }
    ] as const;
    for (const ending of cases) {
      const recordStore = path.join(directory, `${ending.name}-records`);
      const script = path.join(directory, `${ending.name}.js`);
      await writeFile(script, `export const meta = { name: "process-exit-${ending.name}" };\n${ending.body}`);
      const started = Date.now();
      const result = await runNode(
        [bundledCliPath, script],
        { ENSEMBLE_RUN_RECORD: "1", ENSEMBLE_RUN_RECORD_DIR: recordStore, ENSEMBLE_STATUS: "0" },
        20_000
      );
      assert.ok(Date.now() - started < 8_000, `${ending.name}: the run must end at the exit, not at the body's own timer`);
      assert.equal(result.code, 1, `${ending.name}: ${result.stderr}`);
      const envelope = assertSalvageEnvelope(result.stdout, "failed");
      assert.equal(envelope.error.kind, "WorkflowProcessExitError", ending.name);
      const announced = result.stderr.match(/\[sentinel\] will write (\S+) when the run ends/);
      assert.ok(announced, `${ending.name}: ${result.stderr}`);
      const sentinel = JSON.parse(await readFile(announced[1]!, "utf8")) as {
        outcome: string;
        exit_code: number;
        error: { kind: string } | null;
        manifest: { sha256?: string };
      };
      assert.equal(sentinel.outcome, "failed", ending.name);
      assert.equal(sentinel.exit_code, 1, ending.name);
      assert.equal(sentinel.error?.kind, "WorkflowProcessExitError", ending.name);
      const manifest = JSON.parse(await readFile(path.join(path.dirname(announced[1]!), "manifest.json"), "utf8")) as {
        status: string;
        ended_at: string | null;
        result: { exit_code: number | null };
        error: { kind: string } | null;
        integrity: { manifest_sha256: string };
      };
      assert.equal(manifest.status, "failed", ending.name);
      assert.equal(manifest.result.exit_code, 1, ending.name);
      assert.equal(manifest.error?.kind, "WorkflowProcessExitError", ending.name);
      assert.ok(manifest.ended_at !== null, `${ending.name}: the record is sealed before the process exits`);
      assert.equal(sentinel.manifest.sha256, manifest.integrity.manifest_sha256, ending.name);
      assert.equal(result.stderr.split("\n").filter((line) => /^\s+at /.test(line)).length, 0, `${ending.name}:\n${result.stderr}`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("unawaited combinators report literal preflight and dynamic author errors", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-unawaited-author-error-"));
  try {
    for (const cli of [path.resolve("dist/src/cli/ensemble.js"), bundledCliPath]) {
      for (const combinator of ["parallel", "pipeline"]) {
        for (const reference of [
          { name: "literal", call: 'workflow("./does-not-exist.js")', errorKind: "WorkflowResolutionError" },
          { name: "dynamic", call: "workflow(args[0])", errorKind: "WorkflowUncaughtExceptionError" }
        ]) {
          const script = path.join(directory, `${combinator}-${reference.name}.js`);
          // Literal names fail before the body runs. A name supplied through
          // args reaches the unawaited combinator and must still fail the run.
          await writeFile(script, `
            export const meta = { name: "unawaited-author-error" };
            ${combinator === "parallel" ? `parallel([() => ${reference.call}])` : `pipeline(["item"], () => ${reference.call})`};
            await new Promise((resolve) => setTimeout(resolve, 250));
            return "must not succeed";
          `);
          const result = await runNode([cli, script, "./does-not-exist.js"], {
            ENSEMBLE_RUN_RECORD: "0",
            ENSEMBLE_RUN_RECORD_DIR: path.join(directory, "records"),
            ENSEMBLE_STATUS: "0"
          });
          const context = `${combinator}/${reference.name}: ${result.stderr}`;
          assert.equal(result.code, 1, context);
          const envelope = assertSalvageEnvelope(result.stdout, "failed");
          assert.equal(envelope.error.kind, reference.errorKind, context);
          assert.match(envelope.error.message, /does-not-exist/, context);
        }
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an ending that lands after the body settled is absorbed for process.exit and degrades the run for an uncaught exception", { timeout: 60_000 }, async () => {
  // The body has returned; a lingering callback then ends the process. A
  // late `process.exit` changes nothing (the run's own code stands, one
  // line says it was ignored); a late uncaught exception is the run failing
  // to end cleanly — the sentinel and the exit code say so, never
  // `complete` published over it. Two moments are driven for each: a
  // callback armed on the result reaching stdout — deterministically
  // during teardown — and a zero-delay timer armed before `return`, which
  // fires while the runner is still settling the body's return (the
  // earliest a late ending can land).
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-late-ending-estate-"));
  const afterResultPrinted = (callback: string): string =>
    `const write = process.stdout.write.bind(process.stdout);\n` +
    `process.stdout.write = (chunk, ...rest) => { const written = write(chunk, ...rest); if (String(chunk).includes('"returned"')) setImmediate(() => { ${callback} }); return written; };\n` +
    `return "returned";\n`;
  const zeroDelayBeforeReturn = (callback: string): string => `setTimeout(() => { ${callback} }, 0);\nreturn "returned";\n`;
  try {
    const cases = [
      {
        name: "late-exit",
        body: afterResultPrinted("process.exit(0);"),
        code: 0,
        outcome: "complete",
        errorKind: null as string | null,
        line: /^\[teardown\] a process\.exit\(0\) after the script returned was ignored; the run's result stands$/m
      },
      {
        name: "late-throw",
        body: afterResultPrinted('throw new Error("late callback");'),
        code: 1,
        outcome: "failed",
        errorKind: "WorkflowUncaughtExceptionError" as string | null,
        line: /^\[teardown\] the run failed to end cleanly: Uncaught exception ended the run: late callback$/m
      },
      {
        name: "zero-delay-exit",
        body: zeroDelayBeforeReturn("process.exit(7);"),
        code: 0,
        outcome: "complete",
        errorKind: null as string | null,
        line: /^\[teardown\] a process\.exit\(7\) after the script returned was ignored; the run's result stands$/m
      },
      {
        name: "zero-delay-throw",
        body: zeroDelayBeforeReturn('throw new Error("late callback");'),
        code: 1,
        outcome: "failed",
        errorKind: "WorkflowUncaughtExceptionError" as string | null,
        line: /^\[teardown\] the run failed to end cleanly: Uncaught exception ended the run: late callback$/m
      },
      {
        // An absorbed exit first, then the exception: the exception is the
        // ending that counts.
        name: "late-exit-then-throw",
        body: afterResultPrinted('try { process.exit(0); } catch {} setImmediate(() => { throw new Error("late callback"); });'),
        code: 1,
        outcome: "failed",
        errorKind: "WorkflowUncaughtExceptionError" as string | null,
        line: /^\[teardown\] the run failed to end cleanly: Uncaught exception ended the run: late callback$/m
      }
    ] as const;
    for (const ending of cases) {
      const recordStore = path.join(directory, `${ending.name}-records`);
      const script = path.join(directory, `${ending.name}.js`);
      await writeFile(script, `export const meta = { name: "${ending.name}" };\n${ending.body}`);
      const result = await runNode(
        [bundledCliPath, script],
        { ENSEMBLE_RUN_RECORD: "1", ENSEMBLE_RUN_RECORD_DIR: recordStore, ENSEMBLE_STATUS: "0" },
        20_000
      );
      assert.equal(result.code, ending.code, `${ending.name}: ${result.stderr}`);
      assert.equal(result.stdout, `"returned"\n`, `${ending.name}: the result already printed stands`);
      // Reported once, though the late ending is judged twice (after the
      // worker teardown and after the archive's seal).
      assert.equal(result.stderr.split("\n").filter((line) => ending.line.test(line)).length, 1, `${ending.name}: ${result.stderr}`);
      // The exception outranks the exit that fired before it: the run fails
      // to end cleanly, and the absorbed exit is not reported in its place
      // (both land before the first judgement, so only the exception is).
      if (ending.name === "late-exit-then-throw") {
        assert.doesNotMatch(result.stderr, /after the script returned was ignored/, `${ending.name}: ${result.stderr}`);
      }
      const announced = result.stderr.match(/\[sentinel\] will write (\S+) when the run ends/);
      assert.ok(announced, `${ending.name}: ${result.stderr}`);
      const sentinel = JSON.parse(await readFile(announced[1]!, "utf8")) as {
        outcome: string;
        exit_code: number;
        error: { kind: string } | null;
      };
      assert.equal(sentinel.outcome, ending.outcome, ending.name);
      assert.equal(sentinel.exit_code, ending.code, ending.name);
      assert.equal(sentinel.error?.kind ?? null, ending.errorKind, ending.name);
      const manifest = JSON.parse(await readFile(path.join(path.dirname(announced[1]!), "manifest.json"), "utf8")) as {
        status: string;
        ended_at: string | null;
      };
      // The callback lands during the worker teardown or during the
      // archive's own seal (its git reads yield to the event loop); a
      // late exception that lands mid-seal is judged after it, so the
      // manifest may already read `complete` while the sentinel and the
      // exit code — the supervisor's surfaces — say the run failed to end
      // cleanly. The result envelope and sentinel never disagree with
      // each other.
      assert.ok(
        manifest.status === ending.outcome || (ending.errorKind === "WorkflowUncaughtExceptionError" && manifest.status === "complete"),
        `${ending.name}: manifest status ${manifest.status}`
      );
      assert.ok(manifest.ended_at !== null, `${ending.name}: the record is sealed`);
      assert.equal(result.stderr.split("\n").filter((line) => /^\s+at /.test(line)).length, 0, `${ending.name}:\n${result.stderr}`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an uncaught exception the body raises after the whole-workflow timeout is judged as a late ending, never dropped", { timeout: 30_000 }, async () => {
  // The timeout ends the race while the body is still running; the body is
  // settled at that moment too, so a callback it throws from during
  // teardown is a failure to end cleanly on every surface — not an ending
  // recorded against a race that had already settled.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-timed-out-late-ending-estate-"));
  try {
    const recordStore = path.join(directory, "records");
    const script = path.join(directory, "timed-out-then-throw.js");
    await writeFile(
      script,
      `export const meta = { name: "timed-out-then-throw" };\n` +
        `const write = process.stdout.write.bind(process.stdout);\n` +
        `process.stdout.write = (chunk, ...rest) => { const written = write(chunk, ...rest); if (String(chunk).includes('"timed-out"')) setImmediate(() => { throw new Error("late callback"); }); return written; };\n` +
        `await new Promise((resolve) => setTimeout(resolve, 10_000));\n` +
        `return "unreached";\n`
    );
    const result = await runNode(
      [bundledCliPath, "--timeout=100", script],
      { ENSEMBLE_RUN_RECORD: "1", ENSEMBLE_RUN_RECORD_DIR: recordStore, ENSEMBLE_STATUS: "0" },
      20_000
    );
    assert.equal(result.code, 1, result.stderr);
    const envelope = JSON.parse(result.stdout) as { partial: boolean; reason: string };
    assert.equal(envelope.reason, "timed-out");
    assert.equal(
      result.stderr.split("\n").filter((line) => /^\[teardown\] the run failed to end cleanly: Uncaught exception ended the run: late callback$/.test(line)).length,
      1,
      result.stderr
    );
    const announced = result.stderr.match(/\[sentinel\] will write (\S+) when the run ends/);
    assert.ok(announced, result.stderr);
    const sentinel = JSON.parse(await readFile(announced[1]!, "utf8")) as { outcome: string; exit_code: number };
    assert.equal(sentinel.outcome, "failed");
    assert.equal(sentinel.exit_code, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a body that returns with a worker in flight ends complete on its own account: the worker is cut short and named once, every surface agreeing", { timeout: 30_000 }, async () => {
  // The script starts a worker and returns without awaiting it. The
  // launcher tears the worker's substrate down — the call's promise rejects
  // with the run's own ending, which nothing is awaiting — and that
  // rejection is the launcher's own teardown, never an uncaught exception
  // ending the run as failed. Driven through the built bundle against a
  // Codex app-server whose turn never completes, the record relocated, and
  // read as a supervisor reads it: exit code, stdout, stderr, sentinel,
  // manifest, and the worker's own record tell one story.
  const fixture = await createProcessFixture("return-with-worker-in-flight");
  const recordStore = path.join(path.dirname(fixture.script), "records");
  // The worker must be on the wire when the body returns, not merely
  // queued: the fixture writes a marker at turn start and the body waits
  // for it before returning.
  const turnStarted = path.join(path.dirname(fixture.script), "turn-started");
  try {
    await writeFile(
      fixture.script,
      `export const meta = { name: "return-with-worker-in-flight" };\n` +
        `const { existsSync } = require("node:fs");\n` +
        `agent("hang", { engine: "codex", label: "straggler", maxAttempts: 1 });\n` +
        `while (!existsSync(${JSON.stringify(turnStarted)})) await new Promise((resolve) => setTimeout(resolve, 20));\n` +
        `return "returned";\n`
    );
    const result = await fixture.runWithEnv({
      ENSEMBLE_FAKE_CODEX_STALL_AFTER_TURN_START: "1",
      ENSEMBLE_FAKE_CODEX_TURN_START_MARKER: turnStarted,
      ENSEMBLE_RUN_RECORD: "1",
      ENSEMBLE_RUN_RECORD_DIR: recordStore,
      ENSEMBLE_STATUS: "0"
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `"returned"\n`);
    assert.deepEqual(
      result.stderr.split("\n").filter((line) => line.startsWith("[teardown]")),
      [
        "[teardown] stopping workers and their commands",
        "[teardown] the script returned without awaiting agent 1 (straggler): cut short, its answer lost — await the call to keep it"
      ],
      result.stderr
    );
    const announced = result.stderr.match(/\[sentinel\] will write (\S+) when the run ends/);
    assert.ok(announced, result.stderr);
    const sentinel = JSON.parse(await readFile(announced[1]!, "utf8")) as {
      outcome: string;
      exit_code: number;
      error: unknown;
      workers: { done: number; failed: number; cut_short: number; unsettled: number } | null;
    };
    assert.equal(sentinel.outcome, "complete");
    assert.equal(sentinel.exit_code, 0);
    assert.equal(sentinel.error, null);
    assert.deepEqual(sentinel.workers, { done: 0, failed: 0, cut_short: 1, unsettled: 0 });
    const archive = path.dirname(announced[1]!);
    const manifest = JSON.parse(await readFile(path.join(archive, "manifest.json"), "utf8")) as {
      status: string;
      result: { exit_code: number | null };
      error: unknown;
    };
    assert.equal(manifest.status, "complete");
    assert.equal(manifest.result.exit_code, 0);
    assert.equal(manifest.error, null);
    const resultRecord = JSON.parse(await readFile(path.join(archive, "result.json"), "utf8")) as {
      status: string;
      exit_code: number;
      value: unknown;
    };
    assert.deepEqual({ status: resultRecord.status, exit_code: resultRecord.exit_code, value: resultRecord.value }, { status: "complete", exit_code: 0, value: "returned" });
    const worker = JSON.parse(await readFile(path.join(archive, "agents", "000001", "agent.json"), "utf8")) as {
      status: string;
      termination_cause: { kind: string; message: string } | null;
    };
    assert.equal(worker.status, "interrupted");
    assert.equal(worker.termination_cause?.kind, "run-interrupted");
    // The turn was on the wire — the app-server's teardown is what reached
    // it — and the record names the return, agreeing with the `complete`
    // manifest beside it.
    assert.equal(worker.termination_cause?.message, "the script returned without awaiting this worker; its turn was cut short in flight");
  } finally {
    await fixture.cleanup();
  }
});

test("the launcher exits once its terminal work is done, whatever the script body left pending", { timeout: 30_000 }, async () => {
  // The body is ordinary Node, so a timer it forgets would hold the event
  // loop open for its whole duration. Both endings — a clean return and a
  // handled SIGINT — must end the process as soon as the result or envelope
  // is printed, the archive sealed, and the sentinel written; the 60 s timer
  // below is what makes a linger measurable (the estate's hang guard is far
  // shorter than it). The recorded exit code must be the code the process
  // exits with — 130 for SIGINT, by the shell convention.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-launcher-exit-estate-"));
  const dataHome = path.join(directory, "data");
  const returning = path.join(directory, "returning.js");
  const interrupted = path.join(directory, "interrupted.js");
  const readyMarker = path.join(directory, "interrupted.ready");
  try {
    await writeFile(
      returning,
      `export const meta = { name: "pending-timer-return" };\nsetTimeout(() => {}, 60_000);\nreturn { returned: true };\n`
    );
    await writeFile(
      interrupted,
      `export const meta = { name: "pending-timer-interrupt" };\nsetTimeout(() => {}, 60_000);\nrequire("node:fs").writeFileSync(${JSON.stringify(readyMarker)}, "ready");\nawait new Promise((resolve) => setTimeout(resolve, 60_000));\nreturn "unreached";\n`
    );
    const env: NodeJS.ProcessEnv = { XDG_DATA_HOME: dataHome, ENSEMBLE_RUN_RECORD_DIR: undefined, ENSEMBLE_STATUS: "0" };

    const startedReturn = Date.now();
    const returned = await runNode([bundledCliPath, returning], env, 20_000);
    assert.equal(returned.code, 0, returned.stderr);
    assert.equal(returned.stdout, `{"returned":true}\n`);
    assert.ok(Date.now() - startedReturn < 15_000, "a returned run must not outlive the script's pending timer");

    const child = spawn(process.execPath, [bundledCliPath, interrupted], {
      env: hermeticEstateEnvironment(env),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    // `close`, not `exit`: the streams are read to their end before the
    // accumulated stdout and stderr are inspected below.
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    const deadline = Date.now() + 15_000;
    while (!(await exists(readyMarker))) {
      assert.ok(Date.now() < deadline, `the interrupted script never signalled readiness\n${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const signalledAt = Date.now();
    child.kill("SIGINT");
    const ended = await exit;
    assert.ok(Date.now() - signalledAt < 15_000, `an interrupted run must not outlive the script's pending timer\n${stderr}`);
    assert.equal(ended.signal, null, "the launcher exits on its own account, not by the signal's default");
    assert.equal(ended.code, 130, stderr);
    const envelope = assertSalvageEnvelope(stdout, "interrupted");
    assert.equal(envelope.error.kind, "WorkflowInterruptedError");

    // Every durable surface records the code the process exited with.
    const announced = stderr.match(/\[sentinel\] will write (\S+) when the run ends/);
    assert.ok(announced, stderr);
    const sentinel = JSON.parse(await readFile(announced[1]!, "utf8")) as { outcome: string; exit_code: number };
    assert.deepEqual({ outcome: sentinel.outcome, exit_code: sentinel.exit_code }, { outcome: "interrupted", exit_code: 130 });
    const runDirectory = path.dirname(announced[1]!);
    const manifest = JSON.parse(await readFile(path.join(runDirectory, "manifest.json"), "utf8")) as {
      status: string;
      result: { exit_code: number | null };
    };
    assert.equal(manifest.status, "interrupted");
    assert.equal(manifest.result.exit_code, 130);
    const recorded = JSON.parse(await readFile(path.join(runDirectory, "result.json"), "utf8")) as { exit_code: number };
    assert.equal(recorded.exit_code, 130);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a second interrupt during the handled shutdown leaves the run ended once, with sentinel, manifest and result on disk", { timeout: 60_000 }, async () => {
  // The impatient operator's double Ctrl-C, with a real worker mid-turn:
  // the second signal lands while the launcher is tearing the worker down.
  // A launcher that hands that signal to Node's default dies by signal
  // (exit by SIGINT, no sentinel, manifest left in-progress, no
  // result.json), leaving the reported interruption stranded until some
  // later run's sweep rewrites it abandoned. The finding reproduced twice,
  // so the journey runs twice, and no other run starts in between.
  const fixture = await createProcessFixture("double-interrupt");
  try {
    await writeFile(
      fixture.script,
      `export const meta = { name: "double-interrupt" };\nawait agent("hang", { engine: "codex" });\nreturn "unreached";\n`
    );
    // The archive seal calls git during teardown; the delaying shim keeps
    // the launcher inside its handled shutdown for long enough that the
    // second signal — sent the moment the hand-off line shows the first
    // was handled — cannot arrive at a process that has already exited.
    const shimBin = await delayingGitShim(path.dirname(fixture.script));
    for (const round of [1, 2]) {
      const turnStarted = path.join(path.dirname(fixture.script), `turn-started-${round}`);
      const child = spawn(process.execPath, [bundledCliPath, fixture.script], {
        env: hermeticEstateEnvironment({
          ...fixture.env,
          PATH: `${shimBin}${path.delimiter}${fixture.env.PATH ?? ""}`,
          ENSEMBLE_RUN_RECORD: "1",
          ENSEMBLE_FAKE_CODEX_STALL_AFTER_TURN_START: "1",
          ENSEMBLE_FAKE_CODEX_TURN_START_MARKER: turnStarted
        }),
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      // `kill` reports whether the signal was delivered: a second signal
      // that only reached an already-exited process would prove nothing.
      let secondSignalDelivered: boolean | null = null;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => (stdout += chunk));
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
        if (secondSignalDelivered === null && /Interrupted \(SIGINT\) — partial result on stdout/.test(stderr)) {
          secondSignalDelivered = child.kill("SIGINT");
        }
      });
      const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
      const deadline = Date.now() + 20_000;
      while (!(await exists(turnStarted))) {
        assert.ok(Date.now() < deadline, `round ${round}: the worker's turn never started\n${stderr}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      child.kill("SIGINT");
      const ended = await exit;

      assert.equal(secondSignalDelivered, true, `round ${round}: the second signal must reach the live launcher\n${stderr}`);

      assert.equal(ended.signal, null, `round ${round}: the launcher must exit on its own account, never by the second signal\n${stderr}`);
      assert.equal(ended.code, 130, `round ${round}\n${stderr}`);
      const envelope = assertSalvageEnvelope(stdout, "interrupted");
      assert.equal(envelope.error.kind, "WorkflowInterruptedError");
      const announced = stderr.match(/\[sentinel\] will write (\S+) when the run ends/);
      assert.ok(announced, stderr);
      const sentinel = JSON.parse(await readFile(announced[1]!, "utf8")) as { outcome: string; exit_code: number };
      assert.deepEqual({ outcome: sentinel.outcome, exit_code: sentinel.exit_code }, { outcome: "interrupted", exit_code: 130 });
      const runDirectory = path.dirname(announced[1]!);
      const manifest = JSON.parse(await readFile(path.join(runDirectory, "manifest.json"), "utf8")) as {
        status: string;
        ended_at: string | null;
        result: { exit_code: number | null };
      };
      assert.equal(manifest.status, "interrupted", `round ${round}: the manifest is sealed by the launcher, not left for a later sweep`);
      assert.equal(typeof manifest.ended_at, "string");
      assert.equal(manifest.result.exit_code, 130);
      const recorded = JSON.parse(await readFile(path.join(runDirectory, "result.json"), "utf8")) as { exit_code: number };
      assert.equal(recorded.exit_code, 130);
      assert.match(stderr, /Interrupted \(SIGINT\) — partial result on stdout; record: /);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("an interrupt that lands before the script body starts ends the run with nothing of the body's on stderr", { timeout: 60_000 }, async () => {
  // The sentinel is announced before source loading and archive setup. The
  // signal can land during either. A delaying git shim keeps archive setup
  // pending if source loading finishes before the signal is delivered. The
  // body announces itself with a file and a progress line; neither may
  // appear, and the hand-off line must be stderr's last.
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-early-interrupt-estate-"));
  const script = path.join(directory, "workflow.js");
  const startedMarker = path.join(directory, "body.started");
  try {
    const binDirectory = await delayingGitShim(directory);
    await writeFile(
      script,
      `export const meta = { name: "early-interrupt" };\nrequire("node:fs").writeFileSync(${JSON.stringify(startedMarker)}, "started");\nlog("[phase] waiting");\nreturn "unreached";\n`
    );
    const child = spawn(process.execPath, [bundledCliPath, script], {
      // Keep recording enabled so the git shim holds the archive setup
      // window open if source loading finishes before the signal arrives.
      env: hermeticEstateEnvironment({
        XDG_DATA_HOME: path.join(directory, "data"),
        ENSEMBLE_RUN_RECORD: "1",
        ENSEMBLE_RUN_RECORD_DIR: undefined,
        ENSEMBLE_STATUS: "0",
        PATH: `${binDirectory}${path.delimiter}${process.env.PATH ?? ""}`
      }),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let signalled = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (!signalled && /\[sentinel\] will write \S+ when the run ends/.test(stderr)) {
        signalled = true;
        child.kill("SIGINT");
      }
    });
    const ended = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });

    assert.ok(signalled, `the sentinel announcement never appeared\n${stderr}`);
    assert.equal(ended.signal, null, stderr);
    assert.equal(ended.code, 130, stderr);
    assert.equal(await exists(startedMarker), false, "the script body must not start once the run is declared interrupted");
    assert.doesNotMatch(stderr, /\[phase\] waiting/);
    const lines = stderr.trimEnd().split("\n");
    const archiveLine = lines.find((line) => line.startsWith("[run-record-archive] "));
    const archive = archiveLine === undefined ? null : JSON.parse(archiveLine.slice("[run-record-archive] ".length)) as { archive_path: string };
    const expectedHandoff = `Interrupted (SIGINT) — partial result on stdout${archive === null ? "" : `; record: ${archive.archive_path}`}`;
    assert.equal(lines.at(-1), expectedHandoff, `the hand-off line is stderr's last line\n${stderr}`);
    const envelope = assertSalvageEnvelope(stdout, "interrupted");
    assert.equal(envelope.error.kind, "WorkflowInterruptedError");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/**
 * A `git` on PATH that sleeps before delegating to the real one. The
 * launcher calls git while opening and sealing the archive, so the shim
 * widens those windows to a deterministic width for a journey that must
 * land a signal inside one of them.
 */
async function delayingGitShim(directory: string): Promise<string> {
  const binDirectory = path.join(directory, "git-shim-bin");
  await mkdir(binDirectory);
  const realGit = await executablePath("git");
  await writeFile(path.join(binDirectory, "git"), `#!/bin/sh\nsleep 0.3\nexec ${JSON.stringify(realGit)} "$@"\n`);
  await chmod(path.join(binDirectory, "git"), 0o755);
  return binDirectory;
}

async function exists(file: string): Promise<boolean> {
  try {
    await readFile(file);
    return true;
  } catch {
    return false;
  }
}

interface RecordedMessage {
  method?: string;
  params?: {
    sandbox?: unknown;
    sandboxPolicy?: unknown;
    input?: Array<{ text?: unknown }>;
    threadId?: unknown;
    turnId?: unknown;
  };
}

interface RecordedAgent {
  resolved_model: string | null;
  status: "in-progress" | "complete" | "failed" | "timed-out" | "interrupted" | "abandoned";
  parse_route: "direct" | "object-fallback" | "array-fallback" | "scalar-line" | null;
  attempts: Array<{
    resolved_model: string | null;
    status: "complete" | "failed";
    failure: { kind: string; message: string } | null;
    classification: { class: string; rule: string | null } | null;
    app_server_diagnostic: { code: number | string | null; http_status_code: number | null; message: string; payload: string } | null;
    raw_output: string | null;
  }>;
}

interface ProcessFixture {
  script: string;
  dataHome: string;
  codexBin: string;
  schemaCli: string;
  /** The declared overrides every `run*` method spawns with — for a journey that must drive the child process itself. */
  env: NodeJS.ProcessEnv;
  run: () => Promise<{ code: number | null; stdout: string; stderr: string }>;
  runArgs: (args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  runArgsWithEnv: (
    args: string[],
    overrides: NodeJS.ProcessEnv,
    timeoutMs?: number,
  ) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  runRedirectedBackgroundArgs: (
    args: string[],
    overrides: NodeJS.ProcessEnv,
  ) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  runNodeArgsWithEnv: (
    args: string[],
    overrides: NodeJS.ProcessEnv,
    timeoutMs?: number,
  ) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  runWithEnv: (overrides: NodeJS.ProcessEnv) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  messages: () => Promise<RecordedMessage[]>;
  validations: () => Promise<ValidationRecord[]>;
  cleanup: () => Promise<void>;
}

interface ValidationRecord {
  outcome: "valid" | "allowed-malformed";
  reason?: string;
  schemaPath: string;
}

async function createProcessFixture(name: string, response = "worker-ok"): Promise<ProcessFixture> {
  const directory = await mkdtemp(path.join(tmpdir(), `ensemble-${name}-estate-`));
  const binDirectory = path.join(directory, "bin");
  const fakeCodex = path.join(binDirectory, "codex");
  const capturePath = path.join(directory, "codex-input.jsonl");
  const validationCapturePath = path.join(directory, "codex-validation.jsonl");
  const script = path.join(directory, "workflow.js");
  await mkdir(binDirectory);
  await writeFile(capturePath, "");
  await writeFile(validationCapturePath, "");
  await writeFile(
    fakeCodex,
    `#!/usr/bin/env node\nimport ${JSON.stringify(path.resolve("test/fixtures/codex/recording-app-server.mjs"))};\n`
  );
  await chmod(fakeCodex, 0o755);

  const env = isolatedEnvironment(directory);
  env.PATH = `${binDirectory}${path.delimiter}${process.env.PATH ?? ""}`;
  env.ENSEMBLE_FAKE_CODEX_CAPTURE = capturePath;
  env.ENSEMBLE_FAKE_CODEX_VALIDATION_CAPTURE = validationCapturePath;
  env.ENSEMBLE_FAKE_CODEX_RESPONSE = response;
  const schemaCli = await executablePath("codex");
  env.ENSEMBLE_CODEX_SCHEMA_CLI = schemaCli;

  return {
    script,
    dataHome: path.join(directory, "data"),
    codexBin: fakeCodex,
    schemaCli,
    env,
    run: () => runNode([bundledCliPath, script], env),
    runArgs: (args) => runNode([bundledCliPath, ...args], env),
    runArgsWithEnv: (args, overrides, timeoutMs) =>
      runNode([bundledCliPath, ...args], { ...env, ...overrides }, timeoutMs),
    runRedirectedBackgroundArgs: async (args, overrides) => {
      const stdoutPath = path.join(directory, "redirected-stdout.txt");
      const stderrPath = path.join(directory, "redirected-stderr.txt");
      const result = await runProcess(
        "bash",
        [
          "-c",
          'node_path=$1; cli_path=$2; stdout_path=$3; stderr_path=$4; shift 4; "$node_path" "$cli_path" "$@" >"$stdout_path" 2>"$stderr_path" & child=$!; wait "$child"',
          "ensemble-redirected-background",
          process.execPath,
          bundledCliPath,
          stdoutPath,
          stderrPath,
          ...args
        ],
        { ...env, ...overrides }
      );
      return {
        code: result.code,
        stdout: await readFile(stdoutPath, "utf8"),
        stderr: await readFile(stderrPath, "utf8")
      };
    },
    runNodeArgsWithEnv: (args, overrides, timeoutMs) =>
      runNode(args, { ...env, ...overrides }, timeoutMs),
    runWithEnv: (overrides) => runNode([bundledCliPath, script], { ...env, ...overrides }),
    messages: async () =>
      (await readFile(capturePath, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as RecordedMessage),
    validations: async () =>
      (await readFile(validationCapturePath, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ValidationRecord),
    cleanup: () => rm(directory, { recursive: true, force: true })
  };
}

async function readArchivedAgentsInSeparateProcess(dataHome: string): Promise<Array<{
  label: string | null;
  status: string;
  attempts: unknown[];
  transcripts: Array<{ attempt: number; path: string; format: "jsonl" | "text"; source: string; thread_id: string | null; session_id: string | null }>;
  transcripts_unavailable: string | null;
}>> {
  const result = await runNode([path.resolve("test/consumers/read-archived-agents.mjs"), dataHome]);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout) as Array<{
    label: string | null;
    status: string;
    attempts: unknown[];
    transcripts: Array<{ attempt: number; path: string; format: "jsonl" | "text"; source: string; thread_id: string | null; session_id: string | null }>;
    transcripts_unavailable: string | null;
  }>;
}

function isolatedEnvironment(directory: string): NodeJS.ProcessEnv {
  // Declared overrides only — the hermetic base in runProcess supplies the
  // rest of the environment with every ambient ENSEMBLE_ key stripped.
  return {
    ENSEMBLE_RUN_RECORD: "0",
    ENSEMBLE_STATUS: "0",
    XDG_DATA_HOME: path.join(directory, "data"),
    // Isolation here is by data home: the suite runner's own per-run store
    // redirection (a named pass-through in the hermetic base) would
    // silently win over it, so remove it explicitly.
    ENSEMBLE_RUN_RECORD_DIR: undefined
  };
}

async function loadOnlyAgentRecord(recordStore: string): Promise<RecordedAgent> {
  const agentPath = await findOnlyFile(recordStore, "agent.json");
  return JSON.parse(await readFile(agentPath, "utf8")) as RecordedAgent;
}

async function waitForFile(file: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await readFile(file);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  throw new Error(`file never appeared: ${file}`);
}


test("the built launcher archives worker grouping with its winning setting layer", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-scope-provenance-"));
  try {
    const script = path.join(root, "workflow.js");
    await writeFile(script, 'export const meta = { name: "scope-provenance" }; return "done";');
    for (const entry of [
      { name: "default", file: undefined, env: undefined, flag: undefined, value: "worker", layer: "default" },
      { name: "file", file: "run", env: undefined, flag: undefined, value: "run", layer: "config-file" },
      { name: "env", file: "run", env: "worker", flag: undefined, value: "worker", layer: "env" },
      { name: "flag", file: "worker", env: "worker", flag: "run", value: "run", layer: "flag" }
    ]) {
      const dir = path.join(root, entry.name);
      const xdg = path.join(dir, "config");
      const store = path.join(dir, "records");
      await mkdir(path.join(xdg, "ensemble"), { recursive: true });
      await writeFile(path.join(xdg, "ensemble", "config.json"), JSON.stringify({ schema_version: 1, ...(entry.file ? { worker_scope: entry.file } : {}) }));
      const result = await runNode([bundledCliPath, ...(entry.flag ? [`--worker-scope=${entry.flag}`] : []), script], {
        XDG_CONFIG_HOME: xdg, ENSEMBLE_WORKER_SCOPE: entry.env, ENSEMBLE_RUN_RECORD_DIR: store
      }, 120_000);
      assert.equal(result.code, 0, result.stderr);
      const manifest = JSON.parse(await readFile(await findOnlyFile(store, "manifest.json"), "utf8"));
      assert.deepEqual(manifest.worker_scope, { value: entry.value, layer: entry.layer }, `grouping provenance lost for ${entry.name}`);
      assert.equal(manifest.cli_flags.workerScope, entry.flag);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const diagnostic of [
  { name: "credentials", info: { responseStreamDisconnected: { httpStatusCode: 401 } }, message: "unexpected status 401 Unauthorized: Missing bearer or basic authentication", kind: "authentication-failure", remedy: /codex login/, attempts: 3 },
  { name: "retrying-credentials", info: { responseStreamDisconnected: { httpStatusCode: 401 } }, message: "Reconnecting... 2/5: unexpected status 401 Unauthorized: Missing bearer or basic authentication", kind: "authentication-failure", remedy: /codex login/, attempts: 2 },
  { name: "unknown-model", info: "modelNotFound", message: "The model missing-model does not exist", kind: "model-not-found", remedy: /choose a model.*\/model/, attempts: 3 }
]) {
  test(`built single agent surfaces ${diagnostic.name} in stderr, envelope and archive`, async () => {
    const fixture = await createProcessFixture(`engine-diagnosis-${diagnostic.name}`, "unused");
    const recordStore = path.join(path.dirname(fixture.script), "records");
    const error = { error: { message: diagnostic.message, codexErrorInfo: diagnostic.info }, willRetry: diagnostic.name === "retrying-credentials" };
    try {
      const result = await fixture.runArgsWithEnv(
        ["agent", "--engine=codex", "--model=missing-model", `--max-attempts=${diagnostic.attempts}`, "hello"],
        {
          ...(diagnostic.name === "unknown-model" ? {
            // The captured modelNotFound diagnostic is newer than CI's Codex
            // 0.160.0 schema; exercise it as an explicit forward-compatibility frame.
            ENSEMBLE_FAKE_CODEX_NOTIFICATION_SEQUENCES: JSON.stringify(Array.from({ length: 3 }, () => [{
              method: "error", params: error,
              allowMalformed: "modelNotFound is absent from the Codex 0.160.0 notification schema"
            }]))
          } : diagnostic.name === "retrying-credentials" ? {
            ENSEMBLE_FAKE_CODEX_NOTIFICATION_SEQUENCES: JSON.stringify(Array.from({ length: 2 }, () =>
              Array.from({ length: 6 }, () => ({ method: "error", params: error })))),
            ENSEMBLE_FAKE_CODEX_STALL_AFTER_NOTIFICATION_SEQUENCE: "1"
          } : { ENSEMBLE_FAKE_CODEX_ERROR_SEQUENCE: JSON.stringify([error, error, error]) }),
          ENSEMBLE_RUN_RECORD: "1",
          ENSEMBLE_RUN_RECORD_DIR: recordStore
        }
      );
      assert.equal(result.code, 1, result.stderr);
      const envelope = JSON.parse(result.stdout);
      assert.equal(envelope.error.kind, diagnostic.kind);
      assert.match(envelope.error.message, diagnostic.remedy);
      assert.ok(envelope.error.message.includes(diagnostic.message));
      assert.match(result.stderr, diagnostic.remedy);
      assert.doesNotMatch(result.stdout + result.stderr, /Agent exhausted its attempts/);
      const agent = await loadOnlyAgentRecord(recordStore);
      assert.equal(agent.attempts.length, diagnostic.attempts);
      assert.deepEqual(envelope.error, agent.attempts.at(-1)?.failure);
      if (diagnostic.name === "unknown-model") {
        assert.equal(agent.resolved_model, null);
        assert.deepEqual(agent.attempts.map(attempt => attempt.resolved_model), [null, null, null]);
        const manifest = JSON.parse(await readFile(await findOnlyFile(recordStore, "manifest.json"), "utf8"));
        assert.deepEqual(Object.keys(manifest.cost_rollup.codex), ["unresolved"]);
        assert.deepEqual(manifest.cost_rollup.codex.unresolved.tokens, { unavailable: "engine-reported-no-usage" });
      }
      if (diagnostic.name === "retrying-credentials") {
        for (const attempt of agent.attempts) {
          assert.equal(attempt.failure?.kind, "authentication-failure");
          assert.deepEqual(attempt.classification, { class: "availability", rule: "codex.authentication-failure" });
          assert.equal(attempt.app_server_diagnostic?.http_status_code, 401);
        }
      }
      assert.equal((await fixture.messages()).filter(message => message.method === "turn/start").length, diagnostic.attempts);
    } finally {
      await fixture.cleanup();
    }
  });
}


test("built CLI refuses unwritable status paths with one actionable line before executing", { skip: process.getuid?.() === 0 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-status-denied-"));
  const denied = path.join(directory, "denied");
  const script = path.join(directory, "workflow.js");
  try {
    await mkdir(denied);
    await chmod(denied, 0o500);
    await writeFile(script, 'export const meta = { name: "must-not-run" }; throw new Error("BODY RAN");');
    for (const written of [denied, path.relative(process.cwd(), denied)]) {
      const env = isolatedEnvironment(directory);
      delete env.ENSEMBLE_STATUS;
      env.ENSEMBLE_STATUS_DIR = written;
      const result = await runNode([bundledCliPath, script], env);
      assert.equal(result.code, 2, result.stderr);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr.trim().split("\n").length, 1, result.stderr);
      assert.match(result.stderr, /ENSEMBLE_STATUS_DIR/);
      assert.ok(result.stderr.includes(`path ${JSON.stringify(written)}, resolved ${JSON.stringify(denied)}`));
      assert.match(result.stderr, /create the directory.*grant write and search permission.*ENSEMBLE_STATUS=off/);
      assert.doesNotMatch(result.stderr, /BODY RAN|EACCES|\[status-file\]|\[sentinel\]/);
    }
  } finally {
    await chmod(denied, 0o700).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});
