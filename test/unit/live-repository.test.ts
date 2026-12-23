import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { initialiseLiveRepository } from "../live/live-repository.js";

const execFileAsync = promisify(execFile);

test("a live test's repository and its worktrees take commits whatever the user's git configuration says", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-live-repository-"));
  try {
    const [home, hooks, repo, worktree] = ["home", "hooks", "repo", "worktree"].map((name) => path.join(directory, name)) as [string, string, string, string];
    for (const made of [home, hooks, repo]) await mkdir(made);
    const refuse = path.join(hooks, "pre-commit");
    await writeFile(refuse, "#!/bin/sh\nexit 1\n");
    await chmod(refuse, 0o755);
    await writeFile(path.join(home, "ignore"), "*\n");
    await writeFile(path.join(home, ".gitconfig"), `
[core]
  hooksPath = ${hooks}
  excludesFile = ${path.join(home, "ignore")}
[commit]
  gpgSign = true
[gpg]
  program = /bin/false
[hook "refuse"]
  event = pre-commit
  command = ${refuse}
`);
    // A worker's own git, which reads the user's configuration.
    const git = async (cwd: string, ...args: string[]): Promise<string> =>
      (await execFileAsync("git", args, { cwd, env: { PATH: process.env.PATH, HOME: home } })).stdout;

    await initialiseLiveRepository(repo);
    await writeFile(path.join(repo, "file.txt"), "content\n");
    await git(repo, "add", "file.txt");
    await git(repo, "commit", "--quiet", "-m", "initial");
    await git(repo, "worktree", "add", "--quiet", "-b", "side", worktree);
    await writeFile(path.join(worktree, "receipt.txt"), "receipt\n");
    await git(worktree, "add", "receipt.txt");
    await git(worktree, "commit", "--quiet", "-m", "worker commit");
    assert.equal(await git(repo, "ls-tree", "--name-only", "side"), "file.txt\nreceipt.txt\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
