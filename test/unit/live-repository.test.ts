import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { promisify } from "node:util";

import { initialiseLiveRepository, liveGit } from "../live/live-repository.js";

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
    const template = path.join(home, "template");
    await mkdir(path.join(template, "info"), { recursive: true });
    await writeFile(path.join(template, "info", "exclude"), "*\n");
    await writeFile(path.join(home, "attributes"), "* text eol=crlf filter=refuse\n");
    await writeFile(path.join(home, ".gitconfig"), `
[init]
  templateDir = ${template}
[filter "refuse"]
  clean = false
  smudge = false
  required = true
[core]
  autocrlf = true
  safecrlf = true
  attributesFile = ${path.join(home, "attributes")}
  fsmonitor = ${refuse}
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

    const testsOwnHome = process.env.HOME;
    process.env.HOME = home;
    try {
      await initialiseLiveRepository(repo);
      await writeFile(path.join(repo, "file.txt"), "content\n");
      await liveGit(repo, ["add", "file.txt"]);
      await liveGit(repo, ["commit", "--quiet", "-m", "initial"]);
    } finally {
      if (testsOwnHome === undefined) delete process.env.HOME;
      else process.env.HOME = testsOwnHome;
    }
    await git(repo, "worktree", "add", "--quiet", "-b", "side", worktree);
    await writeFile(path.join(worktree, "receipt.txt"), "receipt\n");
    await git(worktree, "add", "receipt.txt");
    await git(worktree, "commit", "--quiet", "-m", "worker commit");
    assert.equal(await readFile(path.join(worktree, "file.txt"), "utf8"), "content\n");
    assert.equal(await git(worktree, "status", "--porcelain"), "");
    assert.equal(await git(repo, "show", "side:receipt.txt"), "receipt\n");
    assert.equal(await git(repo, "ls-tree", "--name-only", "side"), "file.txt\nreceipt.txt\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
