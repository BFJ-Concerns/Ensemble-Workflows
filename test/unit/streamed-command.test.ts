import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { CommandContainment, type CommandStop } from "../../src/contained-command.js";
import { AgentPromptRejectedError, SubstrateRefusedError } from "../../src/errors.js";
import { OpenCodeCliRunner } from "../../src/opencode-engine.js";
import { OPENCODE_1, OPENCODE_2 } from "../../src/opencode-release.js";
import { MAX_ARGUMENT_BYTES, runStreamedCommand, type StreamedCommandOptions } from "../../src/streamed-command.js";
import { NoWorkerScopes } from "../../src/worker-scopes.js";
import { waitForRunListeners } from "../fixtures/opencode/runner.js";

function options(commands: CommandContainment, overrides: Partial<StreamedCommandOptions>): StreamedCommandOptions {
  return {
    label: "fixture run", file: "/bin/true", args: [], cwd: process.cwd(), env: process.env,
    commands, timeoutMs: 10_000, killGraceMs: 100, signal: undefined, ...overrides
  };
}

test("a command that cannot be started is its substrate refusing, not a raw process error", async () => {
  const commands = new CommandContainment(new NoWorkerScopes());
  try {
    await assert.rejects(
      runStreamedCommand(options(commands, { file: "/nonexistent/zcode" })),
      (error: unknown) => error instanceof SubstrateRefusedError && /^fixture run could not be started \(ENOENT\)/.test(error.message)
    );
  } finally {
    await commands.close();
  }
});

test("a non-spawn errno from command containment reaches the caller unchanged", async (t) => {
  const commands = new CommandContainment(new NoWorkerScopes());
  const failure = Object.assign(new Error("could not read command placement"), {
    code: "ENOENT", errno: -2, syscall: "open"
  });
  t.mock.method(commands, "contain", async () => { throw failure; });
  try {
    await assert.rejects(runStreamedCommand(options(commands, {})), (error: unknown) => error === failure);
  } finally {
    await commands.close();
  }
});

test("Node rejecting a NUL in a command argument is not a substrate refusal", async () => {
  const commands = new CommandContainment(new NoWorkerScopes());
  try {
    await assert.rejects(
      runStreamedCommand(options(commands, { args: ["invalid\0prompt"] })),
      { code: "ERR_INVALID_ARG_VALUE" }
    );
  } finally {
    await commands.close();
  }
});

test("an argument longer than Linux passes is refused before anything spawns, naming the limit", async (t) => {
  const commands = new CommandContainment(new NoWorkerScopes());
  const contain = t.mock.method(commands, "contain");
  try {
    await assert.rejects(
      runStreamedCommand(options(commands, { args: ["x".repeat(MAX_ARGUMENT_BYTES)] })),
      (error: unknown) => error instanceof AgentPromptRejectedError && /at most 131072 bytes \(128 KiB\)/.test(error.message)
    );
    assert.equal(contain.mock.callCount(), 0);
  } finally {
    await commands.close();
  }
});

test("a command is given its stdin and reads it to the end", async () => {
  const commands = new CommandContainment(new NoWorkerScopes());
  try {
    const result = await runStreamedCommand(options(commands, { file: "/bin/cat", stdin: "carried on stdin" }));
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "carried on stdin");
  } finally {
    await commands.close();
  }
});

test("an opencode prompt reaches opencode on its stdin, whatever its length or first character", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-stdin-"));
  const bin = path.join(dir, "opencode");
  // Prints its last argument, then what arrived on stdin.
  await writeFile(bin, '#!/bin/sh\nfor last; do :; done\nprintf "%s\\n" "$last"\ncat\n');
  await chmod(bin, 0o755);
  const commands = new CommandContainment(new NoWorkerScopes());
  try {
    for (const release of [OPENCODE_1, OPENCODE_2]) {
      const runner = new OpenCodeCliRunner(bin, { commands, release });
      for (const prompt of ["p".repeat(200 * 1024), "- a list opens this prompt"]) {
        const { stdout } = await runner.run({ prompt, cwd: dir, providerModel: "fixture/model" });
        assert.equal(stdout, `ensemble-worker\n${prompt}`);
      }
    }
  } finally {
    await commands.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a command waiting on its promised retry is not silent while either of its streams carries anything", async (t) => {
  const child = new ChildProcess();
  const started = waitForRunListeners(child);
  Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough() });
  const commands = new CommandContainment(new NoWorkerScopes());
  const stop = t.mock.fn(async (): Promise<CommandStop> => ({ outcome: { kind: "stopped" }, attemptAccount: null }));
  t.mock.method(commands, "contain", async () => ({ child, reach: { kind: "scope", unit: "fixture.scope" }, stop }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = runStreamedCommand(options(commands, {
    timeoutMs: undefined,
    retryPromises: { silenceTimeoutMs: 1_000, maxConsecutive: 5, readLine: (line) => line === "retry" ? "promise" : null }
  }));
  await started;
  child.stdout!.emit("data", "retry\n");
  for (const stream of [child.stderr!, child.stdout!]) {
    t.mock.timers.tick(900);
    stream.emit("data", "part of a line");
  }
  t.mock.timers.tick(999);
  assert.equal(stop.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(stop.mock.callCount(), 1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1_000);
  assert.equal((await pending).brokenRetryPromise, "was silent for 1000ms after a promised retry");
  t.mock.timers.reset();
  await commands.close();
});
