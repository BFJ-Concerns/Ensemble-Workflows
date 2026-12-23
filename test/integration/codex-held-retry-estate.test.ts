import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { EnsembleRuntime } from "../../src/runtime.js";
import { codexModelSurface, seedCodexHome } from "../fixtures/codex/provider-wire.js";
import { startCaptureProvider } from "../fixtures/provider-capture.js";

/**
 * What a held Codex session's retries show the model, read off the provider
 * wire of the installed `codex` CLI. The capture provider refuses every
 * request, so each attempt fails after Codex has recorded its prompt: the
 * retry must leave the prompt out, and the thread's own history must still
 * show it to the model. No model is called and no account is needed.
 */
test("a held Codex session's retry shows the model each turn's prompt exactly once", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-codex-held-retry-"));
  const provider = await startCaptureProvider();
  try {
    const seeded = await seedCodexHome(root, provider.baseUrl);
    const cwd = path.join(root, "work");
    await mkdir(cwd);
    const runtime = await EnsembleRuntime.create({
      cwd,
      workerEnvironment: { codex: { HOME: seeded.home, CODEX_HOME: seeded.codexHome } }
    });
    try {
      const session = runtime.createWorkerSession({ engine: "codex", maxAttempts: 2 });
      assert.equal(await session.send("held-task-one"), null);
      assert.equal(await session.send("held-task-two"), null);
    } finally {
      await runtime.close();
    }
    const surfaces = provider.requests().map(codexModelSurface);
    assert.equal(new Set(surfaces.map((surface) => surface.threadId)).size, 1);
    const shown = surfaces.map(({ inputText }) => ({
      one: occurrences(inputText, "held-task-one"),
      two: occurrences(inputText, "held-task-two"),
      corrections: occurrences(inputText, "Your last turn did not complete (")
    }));
    assert.deepEqual(shown, [
      { one: 1, two: 0, corrections: 0 },
      { one: 1, two: 0, corrections: 1 },
      { one: 1, two: 1, corrections: 1 },
      { one: 1, two: 1, corrections: 2 }
    ]);
  } finally {
    await provider.close();
    await rm(root, { recursive: true, force: true });
  }
});

function occurrences(text: string, part: string): number {
  return text.split(part).length - 1;
}
