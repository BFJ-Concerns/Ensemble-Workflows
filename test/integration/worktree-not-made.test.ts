import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { runNode } from "./estate-process.js";

const execFileAsync = promisify(execFile);
const launcher = path.resolve("plugin/skills/ensemble-workflow/scripts/ensemble.mjs");

const FAN_OUTS = {
  parallel: (call: string) => `parallel([() => ${call}, () => ${call}])`,
  pipeline: (call: string) => `pipeline(["one", "two"], () => ${call})`
};

for (const fault of ["a failing checkout hook", "a repository with no commit"] as const) {
  for (const [combinator, fanOut] of Object.entries(FAN_OUTS)) {
    test(`${fault} stops a run that fans isolated workers out through ${combinator}()`, async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-not-made-"));
      try {
        const repo = path.join(directory, "repo");
        await execFileAsync("git", ["init", "-q", repo]);
        if (fault === "a failing checkout hook") {
          await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base"], { cwd: repo });
          const hook = path.join(repo, ".git", "hooks", "post-checkout");
          await writeFile(hook, "#!/bin/sh\necho 'no registry' >&2\nexit 1\n");
          await chmod(hook, 0o755);
        }
        const workflow = path.join(directory, "workflow.js");
        const call = `agent("hello", ${JSON.stringify({ engine: "codex", isolation: "worktree", cwd: repo })})`;
        await writeFile(workflow, `export const meta = { name: "not-made" };\nreturn await ${fanOut(call)};\n`);
        const records = path.join(directory, "records");
        const run = await runNode([launcher, workflow], { ENSEMBLE_STATUS: "0", ENSEMBLE_RUN_RECORD_DIR: records }, 30_000);

        assert.equal(run.code, 1, run.stderr);
        const envelope = JSON.parse(run.stdout) as { reason: string; error: { kind: string; message: string } };
        assert.equal(envelope.reason, "failed");
        assert.equal(envelope.error.kind, "WorktreeCreationError");
        assert.match(envelope.error.message, fault === "a failing checkout hook" ? /no registry/ : /rev-parse --verify HEAD/);
        assert.doesNotMatch(run.stderr, /^\s+at .*ensemble\.mjs/m, "an error the caller mends is told without a stack");

        const announced = /^\[run-record-archive\] (.+)$/m.exec(run.stderr)?.[1];
        assert.ok(announced, run.stderr);
        const { archive_path: archive } = JSON.parse(announced) as { archive_path: string };
        const agents = await Promise.all(["000001", "000002"].map(async (id) =>
          JSON.parse(await readFile(path.join(archive, "agents", id, "agent.json"), "utf8")) as {
            termination_cause: { kind: string }; attempts: unknown[];
          }));
        // Either may fail first, and the run's end can cut the other short.
        assert.ok(agents.some((agent) => agent.termination_cause.kind === "WorktreeCreationError"), JSON.stringify(agents));
        assert.deepEqual(agents.map((agent) => agent.attempts), [[], []]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
}
