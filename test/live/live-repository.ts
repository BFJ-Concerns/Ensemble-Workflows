import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import { machineGitConfigurationOff } from "../machine-git-configuration-off.js";
import "../without-inherited-git-variables.js";

const execFileAsync = promisify(execFile);

/** The hooks git can run while a test's workers commit, switch branches, merge or make worktrees. */
const HOOK_EVENTS = [
  "pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "pre-merge-commit", "post-merge",
  "post-checkout", "post-rewrite", "post-index-change", "reference-transaction", "pre-auto-gc"
];

/** A live test's own git command, which reads none of the machine's configuration. Returns what it printed. */
export async function liveGit(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd, env: { ...process.env, ...machineGitConfigurationOff } })).stdout;
}

/**
 * Make a repository in `directory`, on `main`, for a live test's workers.
 *
 * The product's git and the workers' read the user's configuration: a Claude
 * worker runs under a daemon, where no variable this test sets would reach
 * it. So what would refuse or alter their commits is overruled here, in the
 * repository's own settings, which outrank the user's in it and in every
 * worktree of it.
 */
export async function initialiseLiveRepository(directory: string): Promise<void> {
  await liveGit(directory, ["init", "--quiet", "--initial-branch=main"]);
  for (const [name, value] of [
    ["user.name", "Ensemble Workflows Test"],
    ["user.email", "ensemble-workflows@example.invalid"],
    ["commit.gpgSign", "false"],
    ["core.excludesFile", "/dev/null"],
    ["core.fsmonitor", "false"],
    // Hooks kept in a directory, then those the configuration names.
    ["core.hooksPath", "/dev/null"],
    ...HOOK_EVENTS.map((event) => [`hook.${event}.enabled`, "false"])
  ]) await liveGit(directory, ["config", name!, value!]);
  // Files are stored and checked out byte for byte, whatever line endings,
  // encodings or filters the machine's settings and attributes ask for.
  const info = path.join(directory, ".git", "info");
  await mkdir(info, { recursive: true });
  await writeFile(path.join(info, "attributes"), "* -text !eol !filter !ident !working-tree-encoding\n");
}
