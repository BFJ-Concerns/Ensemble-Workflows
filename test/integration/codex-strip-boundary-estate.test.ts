import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { EnsembleRuntime } from "../../src/runtime.js";
import { codexAgentTools, codexModelSurface, SEEDED_CODEX_SKILL, seedCodexHome, type CodexModelSurface } from "../fixtures/codex/provider-wire.js";
import { startCaptureProvider } from "../fixtures/provider-capture.js";
import { executablePath, runNode, runProcess } from "./estate-process.js";

/**
 * The Codex capability strip witnessed at the worker boundary: what the
 * installed `codex` CLI showed its model, captured on the provider wire,
 * for real workers dispatched through the built launcher.
 *
 * Each run dispatches its workers in sequence on one app-server: an
 * unstripped control, the stripped workers, and a second unstripped control,
 * each prompted to invoke the seeded skill. The controls prove the witness
 * can see every capability the strip removes, on this Codex version and
 * fixture; the control after the strips proves none reached beyond its own
 * thread. One run uses Codex's default configuration and strips each
 * capability alone and both together, so a missing tool is traced to the
 * strip that took it. The other turns on Codex's `multi_agent_v2` feature,
 * which presents a different set of agent tools and overrides
 * `agents.enabled`. Each captured request is attributed to its worker by the
 * thread and turn the run record holds, never by order or by a worker's
 * reply.
 *
 * A further run is driven through the library, so the test can act between
 * two workers: it adds a skill after one stripped worker and before the next.
 *
 * Nothing calls a model and no account is needed: the capture provider
 * stops every turn at its first request. The workers live in a fresh home
 * and an empty directory, so no operator context reaches them.
 */

const bundledCliPath = path.resolve("plugin/skills/ensemble-workflow/scripts/ensemble.mjs");
const skill = SEEDED_CODEX_SKILL;

const DEFAULT_ARMS = {
  "control-before": [],
  "stripped-agents": ["agents"],
  "stripped-skills": ["skills"],
  "stripped-both": ["agents", "skills"],
  "control-after": []
} as const;

const MULTI_AGENT_V2_ARMS = {
  "control-before": [],
  "stripped-agents": ["agents"],
  "control-after": []
} as const;

/**
 * One run's retained evidence: per arm, the surface its one captured
 * request showed the model.
 */
interface ProbeEvidence<Arm extends string> {
  codexVersion: string;
  arms: Record<Arm, { strip: readonly string[]; surface: CodexModelSurface }>;
}

let directory: string;
let byDefault: ProbeEvidence<keyof typeof DEFAULT_ARMS>;
let withMultiAgentV2: ProbeEvidence<keyof typeof MULTI_AGENT_V2_ARMS>;
let withSkillAdded: SkillAddedEvidence;

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "ensemble-codex-strip-boundary-"));
  [byDefault, withMultiAgentV2, withSkillAdded] = await Promise.all([
    probe(path.join(directory, "default"), DEFAULT_ARMS),
    probe(path.join(directory, "multi-agent-v2"), MULTI_AGENT_V2_ARMS, ["multi_agent_v2"]),
    probeSkillAddedDuringRun(path.join(directory, "skill-added"))
  ]);
});

after(async () => {
  if (directory !== undefined) {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a Codex worker stripped of agents loses every agent tool and no other, while unstripped siblings before and after it keep them", (context) => {
  context.diagnostic(evidenceSummary(byDefault));
  assertAgentStrip(byDefault, "stripped-agents");
  assertAgentStrip(byDefault, "stripped-both");
});

test("a Codex worker stripped of agents loses every agent tool where the operator's configuration turns multi_agent_v2 on", (context) => {
  context.diagnostic(evidenceSummary(withMultiAgentV2));
  // The feature's own tool, by name: another set of agent tools here would leave this strip unproved.
  const offered = withMultiAgentV2.arms["control-before"].surface.tools;
  assert.ok(offered.includes("collaboration.spawn_agent"), `positive control: multi_agent_v2 offered no collaboration.spawn_agent\n${evidenceSummary(withMultiAgentV2)}`);
  assertAgentStrip(withMultiAgentV2, "stripped-agents");
});

test("a Codex worker stripped of skills is shown neither the seeded skill's listing nor its invoked body and keeps every tool, while unstripped siblings are shown both", () => {
  const detail = evidenceSummary(byDefault);
  for (const arm of ["control-before", "stripped-agents", "control-after"] as const) {
    const surface = byDefault.arms[arm].surface;
    assert.ok(surface.listedSkills.includes(skill.name), `${arm}: the seeded skill was not listed\n${detail}`);
    assert.ok(surface.injectedSkills.includes(skill.name), `${arm}: the named skill was not invoked\n${detail}`);
    assert.ok(surface.inputText.includes(skill.bodyToken), `${arm}: the invoked skill body was not supplied\n${detail}`);
  }
  for (const arm of ["stripped-skills", "stripped-both"] as const) {
    const stripped = byDefault.arms[arm].surface;
    assert.deepEqual(stripped.listedSkills, [], `${arm}: the worker was shown a skill listing\n${detail}`);
    assert.deepEqual(stripped.injectedSkills, [], `${arm}: the worker received an invoked skill\n${detail}`);
    assert.ok(!stripped.inputText.includes(skill.bodyToken), `${arm}: the worker received the seeded body token\n${detail}`);
  }
  assert.deepEqual(
    byDefault.arms["stripped-skills"].surface.tools,
    byDefault.arms["control-before"].surface.tools,
    `the skills strip removed or added tools\n${detail}`
  );
});

test("a Codex worker stripped of skills is shown nothing of a skill added after an earlier stripped worker, while an unstripped sibling is shown it", () => {
  const { stripped, control } = withSkillAdded;
  assert.ok(control.listedSkills.includes(ADDED_SKILL.name), "positive control: the added skill was not listed");
  assert.ok(control.inputText.includes(ADDED_SKILL.bodyToken), "positive control: the added skill's body was not supplied");
  assert.deepEqual(stripped.listedSkills, []);
  assert.deepEqual(stripped.injectedSkills, []);
  assert.ok(!stripped.inputText.includes(ADDED_SKILL.bodyToken), "the worker received the added skill's body token");
});

/** Asserts that one arm's worker was shown its unstripped siblings' tools less the agent tools, and nothing else changed. */
function assertAgentStrip<Arm extends string>(evidence: ProbeEvidence<Arm | "control-before" | "control-after">, arm: Arm): void {
  const detail = evidenceSummary(evidence);
  const offered = evidence.arms["control-before"].surface.tools;
  const agentTools = codexAgentTools(offered);
  assert.ok(
    agentTools.some((tool) => tool.endsWith(".spawn_agent")),
    `positive control: the unstripped worker was shown no spawn_agent tool, so the witness cannot see agents\n${detail}`
  );
  assert.deepEqual(evidence.arms["control-after"].surface.tools, offered, `a strip reached the later unstripped sibling\n${detail}`);
  assert.deepEqual(
    evidence.arms[arm].surface.tools,
    offered.filter((tool) => !agentTools.includes(tool)),
    `${arm}: the strip left an agent tool, or removed or added a tool that has nothing to do with agents\n${detail}`
  );
}

/** Runs one workflow, an agent per arm, against its own capture provider and Codex home under `root`. */
async function probe<Arm extends string>(
  root: string,
  strips: Record<Arm, readonly string[]>,
  features: readonly string[] = []
): Promise<ProbeEvidence<Arm>> {
  const provider = await startCaptureProvider();
  try {
    const seeded = await seedCodexHome(root, provider.baseUrl, features);
    const workDirectory = path.join(root, "work");
    const recordStore = path.join(root, "records");
    const workflow = path.join(root, "workflow.js");
    await mkdir(workDirectory);

    const version = await runProcess(await executablePath("codex"), ["--version"]);
    assert.equal(version.code, 0, version.stderr);

    const armNames = Object.keys(strips) as Arm[];
    const dispatches = armNames.map(
      (arm) =>
        `await agent(${JSON.stringify(`Provider-wire probe, arm ${arm}: use $${skill.name} now.`)}, ${JSON.stringify({
          engine: "codex",
          label: arm,
          cwd: workDirectory,
          maxAttempts: 1,
          ...(strips[arm].length > 0 ? { strip: strips[arm] } : {})
        })});`
    );
    await writeFile(workflow, [`export const meta = { name: "codex-strip-boundary" };`, ...dispatches, `return "probed";`, ``].join("\n"));

    const run = await runNode(
      [bundledCliPath, workflow],
      {
        HOME: seeded.home,
        CODEX_HOME: seeded.codexHome,
        XDG_CONFIG_HOME: path.join(seeded.home, ".config"),
        XDG_DATA_HOME: path.join(seeded.home, ".local", "share"),
        ENSEMBLE_RUN_RECORD: "1",
        ENSEMBLE_RUN_RECORD_DIR: recordStore,
        ENSEMBLE_STATUS: "0"
      },
      120_000
    );
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout, '"probed"\n', run.stderr);

    const surfaces = provider.requests().map(codexModelSurface);
    const recorded = await recordedTurns(recordStore);
    const arms = {} as ProbeEvidence<Arm>["arms"];
    for (const arm of armNames) {
      const strip = strips[arm];
      const turn = recorded.get(arm);
      assert.ok(turn !== undefined, `the run record holds no ${arm} worker`);
      assert.deepEqual(turn.strip, strip, `the ${arm} worker recorded a different strip than it was dispatched with`);
      const own = surfaces.filter((surface) => surface.threadId === turn.threadId);
      assert.equal(own.length, 1, `expected one provider request on the ${arm} thread ${turn.threadId}, captured ${own.length}`);
      assert.equal(own[0]!.turnId, turn.turnId, `the ${arm} request belongs to a different turn than the worker's`);
      arms[arm] = { strip, surface: own[0]! };
    }
    assert.equal(surfaces.length, armNames.length, "the provider saw requests no worker accounts for");
    return { codexVersion: version.stdout.trim(), arms };
  } finally {
    await provider.close();
  }
}

const ADDED_SKILL = { name: "added-during-run", bodyToken: "added-during-run-body-token" };

/** What two workers were shown after a skill was added to a run that had already stripped one. */
interface SkillAddedEvidence {
  stripped: CodexModelSurface;
  control: CodexModelSurface;
}

async function probeSkillAddedDuringRun(root: string): Promise<SkillAddedEvidence> {
  const provider = await startCaptureProvider();
  try {
    const seeded = await seedCodexHome(root, provider.baseUrl);
    const workDirectory = path.join(root, "work");
    await mkdir(workDirectory);
    const runtime = await EnsembleRuntime.create({
      cwd: workDirectory,
      defaultMaxAttempts: 1,
      workerEnvironment: { codex: { HOME: seeded.home, CODEX_HOME: seeded.codexHome } }
    });
    const surfaceOf = async (strip: "skills"[]): Promise<CodexModelSurface> => {
      const before = provider.requests().length;
      await runtime.agent(`Provider-wire probe: use $${ADDED_SKILL.name} now.`, {
        engine: "codex",
        ...(strip.length > 0 ? { strip } : {})
      });
      const requests = provider.requests().slice(before);
      assert.equal(requests.length, 1, `expected one provider request from the worker, captured ${requests.length}`);
      return codexModelSurface(requests[0]!);
    };
    try {
      await surfaceOf(["skills"]);
      const added = path.join(workDirectory, ".agents", "skills", ADDED_SKILL.name);
      await mkdir(added, { recursive: true });
      await writeFile(
        path.join(added, "SKILL.md"),
        [
          "---",
          `name: ${ADDED_SKILL.name}`,
          "description: Added while the run was under way.",
          "---",
          "",
          `Reply with ${ADDED_SKILL.bodyToken}.`,
          ""
        ].join("\n")
      );
      return { stripped: await surfaceOf(["skills"]), control: await surfaceOf([]) };
    } finally {
      await runtime.close();
    }
  } finally {
    await provider.close();
  }
}

/** One run's evidence as JSON, without input text, credentials or temporary fixture paths. */
function evidenceSummary<Arm extends string>(evidence: ProbeEvidence<Arm>): string {
  return JSON.stringify(evidence, (key, value: unknown) => (key === "inputText" ? undefined : value), 2);
}

interface RecordedTurn {
  strip: readonly string[];
  threadId: string;
  turnId: string;
}

/**
 * Each labelled worker's strip, thread and turn, read from the run's
 * archived record: the thread from the agent record, the turn from the
 * `turn/started` notification archived in that worker's transcript.
 */
async function recordedTurns(recordStore: string): Promise<Map<string, RecordedTurn>> {
  const entries = await readdir(recordStore, { recursive: true });
  const manifests = entries.filter((entry) => path.basename(entry) === "manifest.json");
  assert.equal(manifests.length, 1, `expected one archived run, found ${manifests.length}`);
  const archive = path.dirname(path.join(recordStore, manifests[0]!));
  const turns = new Map<string, RecordedTurn>();
  for (const agentDirectory of await readdir(path.join(archive, "agents"))) {
    const agent = JSON.parse(await readFile(path.join(archive, "agents", agentDirectory, "agent.json"), "utf8")) as {
      label: string;
      strip: { requested: string[] } | null;
      transcripts: { path: string; thread_id: string }[];
    };
    assert.equal(agent.transcripts.length, 1, `the ${agent.label} worker archived ${agent.transcripts.length} transcripts`);
    const transcript = agent.transcripts[0]!;
    const rows = (await readFile(path.join(archive, transcript.path), "utf8"))
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { direction: string; method?: string; params?: { turn?: { id?: string } } });
    const turnIds = rows.flatMap((row) =>
      row.direction === "server" && row.method === "turn/started" && typeof row.params?.turn?.id === "string" ? [row.params.turn.id] : []
    );
    assert.equal(turnIds.length, 1, `the ${agent.label} transcript records ${turnIds.length} started turns`);
    turns.set(agent.label, { strip: agent.strip?.requested ?? [], threadId: transcript.thread_id, turnId: turnIds[0]! });
  }
  return turns;
}
