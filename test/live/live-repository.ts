import { execFile } from "node:child_process";
import { promisify } from "node:util";

import "../without-inherited-git-variables.js";

const execFileAsync = promisify(execFile);

/** The hooks git can run while a test or its workers commit, switch branches, merge or make worktrees. */
const HOOK_EVENTS = [
  "pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "pre-merge-commit", "post-merge",
  "post-checkout", "post-rewrite", "post-index-change", "reference-transaction", "pre-auto-gc"
];

/**
 * Make a repository in `directory` whose commits do not depend on the user's
 * git configuration. The settings are the repository's own, which outrank the
 * user's for every process that works in it or in a worktree of it: a Claude
 * worker runs under a daemon, where no variable this test sets would reach it.
 */
export async function initialiseLiveRepository(directory: string): Promise<void> {
  const git = (...args: string[]): Promise<unknown> => execFileAsync("git", args, { cwd: directory });
  await git("init", "--quiet", "--initial-branch=main");
  for (const [name, value] of [
    ["user.name", "Ensemble Workflows Test"],
    ["user.email", "ensemble-workflows@example.invalid"],
    ["commit.gpgSign", "false"],
    ["core.excludesFile", "/dev/null"],
    ["core.attributesFile", "/dev/null"],
    // Hooks kept in a directory, then those the configuration names.
    ["core.hooksPath", "/dev/null"],
    ...HOOK_EVENTS.map((event) => [`hook.${event}.enabled`, "false"])
  ]) await git("config", name!, value!);
}
