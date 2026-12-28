import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { removeTestDirectory } from "../failure-evidence.js";
import { runNode } from "../integration/estate-process.js";
import type { ProcessResult } from "../integration/estate-process.js";
import { heldProbeFollowUpPrompt, heldProbePrompt, probePaths } from "./held-worker-probes.js";
import { EndedWhileHeld, afterItsRun, archivedDepartures, assertStillHeld, assertUnlessDeparted, auditDeparture, untilProcedureFollowed, waitUntilHeld } from "./probe-departures.js";
import { runNodeWithMachineConfiguration } from "./worker-credentials.js";

import type { HeldProbe } from "./held-worker-probes.js";
import type { DepartureSource } from "./probe-departures.js";

const bundle = path.resolve("plugin/skills/ensemble-workflow/scripts/ensemble.mjs");
const consumer = path.resolve("test/consumers/read-live-agent-records.mjs");

for (const engine of ["claude", "codex"] as const) {
  test(`live ${engine} archive reader follows running, queued and held turns through settlement`, {
    skip: process.env.ENSEMBLE_LIVE !== "1" ? "ENSEMBLE_LIVE must be 1" : false, timeout: 1_200_000
  }, (t) => untilProcedureFollowed(t, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), `live-agent-records-${engine}-`));
    const processes: Array<Promise<ProcessResult>> = [];
    let failure: unknown;
    const acknowledgements = path.join(directory, "observed");
    const probes: HeldProbe[] = ["first", "queued", "held-first", "held-second"].map((name) => ({
      paths: probePaths(directory, name),
      evidence: { kind: "marker", content: `${name}_${randomUUID()}` },
      token: `RELEASED_${randomUUID()}`,
      holdLimitSeconds: 120
    }));
    const store = path.join(directory, "records");
    const departures = archivedDepartures(store);
    let testFailed = false;
    try {
      const workflow = path.join(directory, "workflow.mjs");
      await mkdir(store);
      await writeFile(acknowledgements, "");
      const prompts = probes.map((probe, index) => index === 3 ? heldProbeFollowUpPrompt(probe) : heldProbePrompt(probe));
      await writeFile(workflow, `
        export const meta = { name: "live-agent-records-${engine}" };
        const options = ${JSON.stringify({ engine, cwd: directory, timeoutMs: 240_000, maxAttempts: 1 })};
        await parallel([
          () => agent(${JSON.stringify(prompts[0])}, { ...options, label: "first" }),
          () => agent(${JSON.stringify(prompts[1])}, { ...options, label: "queued" })
        ]);
        const held = session({ ...options, label: "held" });
        try {
          await held.send(${JSON.stringify(prompts[2])});
          await held.send(${JSON.stringify(prompts[3])});
        } finally { await held.close(); }
        return "complete";
      `);
      const observation = new AbortController();
      const runProcess = runNodeWithMachineConfiguration([bundle, workflow], {
        ENSEMBLE_RUN_RECORD: "1", ENSEMBLE_RUN_RECORD_DIR: store, ENSEMBLE_STATUS: "0",
        ENSEMBLE_CONCURRENCY_CODEX: "1", ENSEMBLE_CONCURRENCY_CLAUDE: "1"
      }, 1_100_000);
      void runProcess.then(
        (result) => observation.abort(new (result.code === 0 ? EndedWhileHeld : Error)(`workflow settled while its probe was held: ${result.code}\n${result.stderr}`)),
        (error: unknown) => observation.abort(error)
      );
      const readProcess = runNode([consumer, store, "4", "1100000", acknowledgements], {}, 1_110_000);
      processes.push(runProcess, readProcess);
      void afterItsRun(readProcess, runProcess).then(
        (result) => observation.abort(new (result.code === 0 ? EndedWhileHeld : Error)(`independent reader exited while a probe was held: ${result.code}\n${result.stderr}`)),
        (error: unknown) => observation.abort(error)
      );
      for (const [index, probe] of probes.entries()) {
        // Until this probe is released, it and every later one keep the run open.
        const holding = probes.slice(index);
        // The reader sees these only while this probe's worker is in its turn.
        const acknowledged = (marker: string): Promise<void> =>
          waitForAcknowledgement(acknowledgements, marker, observation.signal, holding, departures);
        await waitUntilHeld(probe, departures, 210_000, observation.signal, holding);
        assert.equal((await readFile(probe.paths.evidence, "utf8")).trimEnd(),
          probe.evidence.kind === "marker" ? probe.evidence.content : "");
        await acknowledged(`observed:${index + 1}:1:started`);
        // Growth after the reader's first open proves a scrolling live file.
        await acknowledged(`growth:${index + 1}:1`);
        if (index === 0) await acknowledged("queued:queued");
        // Claude can append session bookkeeping after the captured turn ends.
        // Retain every byte observed while the probe is held, then release it.
        await appendFile(acknowledgements, `seal:${index + 1}:1\n`);
        await acknowledged(`sealed:${index + 1}:1`);
        await assertStillHeld(observation.signal, holding, departures);
        await writeFile(probe.paths.release, "");
      }
      const [run, read] = await Promise.all([runProcess, readProcess]);
      assert.equal(run.code, 0, run.stderr);
      assert.equal(JSON.parse(run.stdout), "complete");
      assert.equal(read.code, 0, read.stderr);
      const observations = JSON.parse(read.stdout) as Array<{
        queued: boolean; label: string; session: { id: number; turn: number } | null;
        attempts: Array<{ transcript: string; sizes: number[]; readable: boolean }>;
      }>;
      assert.equal(observations.length, 4);
      assert.equal(observations.find((agent) => agent.label === "queued")?.queued, true);
      const held = observations.filter((agent) => agent.label === "held");
      assert.equal(held.length, 2);
      assert.ok(held[0]!.session);
      assert.deepEqual(held.map((agent) => agent.session), [
        { id: held[0]!.session.id, turn: 1 }, { id: held[0]!.session.id, turn: 2 }
      ]);
      for (const observation of observations) {
        assert.equal(observation.attempts.length, 1);
        const attempt = observation.attempts[0]!;
        assert.equal(attempt.readable, true);
        assert.ok(attempt.sizes.length > 1);
        assert.equal(path.isAbsolute(attempt.transcript), engine === "claude");
      }
      if (engine === "codex") {
        assert.equal(new Set(observations.map((agent) => agent.attempts[0]!.transcript)).size, 4);
      } else {
        assert.equal(held[0]!.attempts[0]!.transcript, held[1]!.attempts[0]!.transcript);
      }
    } catch (error) {
      testFailed = true;
      failure = error;
      throw error;
    } finally {
      try {
        // Release every possible hold even when an observation fails.
        await Promise.all(probes.map((probe) => writeFile(probe.paths.release, "")));
      } finally {
        try {
          // A failed run may never create all four records the reader expects.
          await appendFile(acknowledgements, "stop\n");
        } finally {
          const ended = await Promise.allSettled(processes);
          await removeTestDirectory(directory, testFailed);
          // A departed worker makes neither the launcher nor the reader fail.
          await auditDeparture(failure, ended.map((outcome) => () => {
            if (outcome.status === "rejected") throw outcome.reason;
            assert.equal(outcome.value.code, 0, outcome.value.stderr);
          }));
        }
      }
    }
  }));
}

async function waitForAcknowledgement(
  file: string, marker: string, ended: AbortSignal, holding: readonly HeldProbe[], departures: DepartureSource
): Promise<void> {
  const limitMs = 120_000;
  const deadline = Date.now() + limitMs;
  while (!(await readFile(file, "utf8")).split("\n").includes(marker)) {
    await assertStillHeld(ended, holding, departures);
    await assertUnlessDeparted(Date.now() < deadline, `independent reader never acknowledged ${marker} within ${limitMs}ms`, holding.slice(0, 1), departures);
    await delay(100);
  }
}
