import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import "../without-inherited-git-settings.js";
import { NoWorkerScopes } from "../../src/worker-scopes.js";
import { WorktreeCreationError } from "../../src/errors.js";
import { GitWorktreeIsolationManager } from "../../src/worktree-isolation.js";

const execFileAsync = promisify(execFile);

test("GitWorktreeIsolationManager rejects non-git cwd with a clear error", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-non-git-"));
  try {
    const manager = new GitWorktreeIsolationManager();
    await assert.rejects(() => manager.create(directory), /requires cwd to be inside a git repository/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("GitWorktreeIsolationManager does not blame git when cwd is missing", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-missing-cwd-"));
  try {
    const manager = new GitWorktreeIsolationManager();
    await assert.rejects(() => manager.create(path.join(directory, "missing")), {
      name: "WorktreePlacementRejectedError"
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("GitWorktreeIsolationManager removes unchanged worktrees and their temporary branch", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-"));
  const repo = path.join(directory, "repo");
  await mkdir(repo);
  await git(repo, ["init"]);
  await git(repo, ["config", "user.email", "ensemble-workflows@example.invalid"]);
  await git(repo, ["config", "user.name", "Ensemble Workflows Test"]);
  await writeFile(path.join(repo, "README.md"), "temporary isolation fixture\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);

  try {
    const manager = new GitWorktreeIsolationManager();
    const worktree = await manager.create(repo);
    await access(worktree.path);

    const record = await manager.finish(worktree);

    assert.equal(record.state, "unchanged");
    assert.equal(record.changed, false);
    assert.equal(record.removed, true);
    assert.equal(record.tipCommit, worktree.baseCommit);
    await assert.rejects(() => access(worktree.path), /ENOENT/);
    await assert.rejects(() => git(repo, ["rev-parse", "--verify", worktree.branch]), /unknown revision|Needed a single revision/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("GitWorktreeIsolationManager keeps a worktree whose worker committed its changes", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-"));
  const repo = path.join(directory, "repo");
  await mkdir(repo);
  await git(repo, ["init"]);
  await git(repo, ["config", "user.email", "ensemble-workflows@example.invalid"]);
  await git(repo, ["config", "user.name", "Ensemble Workflows Test"]);
  await writeFile(path.join(repo, "README.md"), "temporary isolation fixture\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);

  try {
    const manager = new GitWorktreeIsolationManager();
    const worktree = await manager.create(repo);

    // The worker commits its work: clean status, moved tip.
    await writeFile(path.join(worktree.path, "feature.txt"), "worker output\n");
    await git(worktree.path, ["add", "feature.txt"]);
    await git(worktree.path, ["config", "user.email", "ensemble-workflows@example.invalid"]);
    await git(worktree.path, ["config", "user.name", "Ensemble Workflows Test"]);
    await git(worktree.path, ["commit", "-m", "worker output"]);

    const record = await manager.finish(worktree);

    assert.equal(record.state, "committed");
    assert.equal(record.changed, true);
    assert.equal(record.removed, false);
    await access(worktree.path);
    const tip = (await git(repo, ["rev-parse", worktree.branch])).trim();
    assert.equal(record.tipCommit, tip);
    assert.notEqual(tip, worktree.baseCommit);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("GitWorktreeIsolationManager reports edits left uncommitted apart from a moved tip", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-uncommitted-"));
  const repo = path.join(directory, "repo");
  await initialiseRepo(repo);

  try {
    const manager = new GitWorktreeIsolationManager();
    const worktree = await manager.create(repo);

    // The worker stages its work and never commits it: the branch holds none of it.
    await writeFile(path.join(worktree.path, "feature.txt"), "worker output\n");
    await git(worktree.path, ["add", "feature.txt"]);

    const record = await manager.finish(worktree);

    assert.equal(record.state, "uncommitted");
    assert.equal(record.changed, true);
    assert.equal(record.removed, false);
    assert.equal(record.tipCommit, worktree.baseCommit);
    assert.equal((await git(repo, ["rev-parse", worktree.branch])).trim(), worktree.baseCommit);
    await access(path.join(worktree.path, "feature.txt"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const edits of ["staged", "unstaged", "untracked"] as const) {
  test(`GitWorktreeIsolationManager keeps committed work with ${edits} edits`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-mixed-"));
    const repo = path.join(directory, "repo");
    await initialiseRepo(repo);
    try {
      const manager = new GitWorktreeIsolationManager();
      const worktree = await manager.create(repo);
      await writeFile(path.join(worktree.path, "feature.txt"), "committed output\n");
      await git(worktree.path, ["add", "feature.txt"]);
      await git(worktree.path, ["commit", "-m", "worker output"]);
      const filename = edits === "untracked" ? "extra.txt" : "feature.txt";
      await writeFile(path.join(worktree.path, filename), "uncommitted output\n");
      if (edits === "staged") {
        await git(worktree.path, ["add", filename]);
      }

      const record = await manager.finish(worktree);

      assert.equal(record.state, "committed-and-uncommitted");
      assert.equal(record.changed, true);
      assert.equal(record.removed, false);
      assert.notEqual(record.tipCommit, worktree.baseCommit);
      assert.equal(record.tipCommit, (await git(repo, ["rev-parse", worktree.branch])).trim());
      await access(path.join(worktree.path, filename));
      assert.notEqual((await git(worktree.path, ["status", "--porcelain"])).trim(), "");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

/**
 * Run `body` with a `git` first on PATH that stalls, deaf to SIGTERM, on one
 * subcommand and passes every other on to the real one.
 */
async function withStalledGit(directory: string, subcommand: string, body: () => Promise<void>): Promise<void> {
  const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
  const bin = path.join(directory, "bin");
  await mkdir(bin);
  await writeFile(
    path.join(bin, "git"),
    `#!/bin/sh\nif [ "$1" = "${subcommand}" ]; then trap "" TERM; while :; do sleep 0.2; done; fi\nexec "${realGit}" "$@"\n`
  );
  await chmod(path.join(bin, "git"), 0o755);
  const ownPath = process.env["PATH"];
  process.env["PATH"] = `${bin}:${ownPath ?? ""}`;
  try {
    await body();
  } finally {
    process.env["PATH"] = ownPath;
  }
}

test("a finished worktree is kept when a git command stalls while it is inspected", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-stalled-"));
  const repo = path.join(directory, "repo");
  await initialiseRepo(repo);
  try {
    const worktree = await new GitWorktreeIsolationManager().create(repo);
    await withStalledGit(directory, "status", async () => {
      await assert.rejects(new GitWorktreeIsolationManager({ commandMs: 100 }).finish(worktree), /git status .*did not finish within 100ms/);
    });
    await access(worktree.path);
    assert.equal((await git(repo, ["rev-parse", worktree.branch])).trim(), worktree.baseCommit);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a worktree whose checkout or repository read stalls is not opened, and the error says git did not finish", async () => {
  for (const [subcommand, limits] of [["worktree", { checkoutMs: 100, commandMs: 2_000 }], ["rev-parse", { commandMs: 100 }]] as const) {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-stalled-"));
    const repo = path.join(directory, "repo");
    await initialiseRepo(repo);
    try {
      await withStalledGit(directory, subcommand, async () => {
        await assert.rejects(new GitWorktreeIsolationManager(limits).create(repo), (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, new RegExp(`git ${subcommand} .*did not finish within 100ms`));
          return true;
        });
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("the container directory goes with its last worktree and survives while siblings remain", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-container-"));
  const repo = path.join(directory, "repo");
  await initialiseRepo(repo);
  const container = path.join(directory, "repo.ensemble-workflows-worktrees");

  try {
    const manager = new GitWorktreeIsolationManager();
    const first = await manager.create(repo);
    const second = await manager.create(repo);

    // Finishing one of two leaves the container (a sibling still lives there)…
    await manager.finish(first);
    await access(container);

    // …and finishing the last removes it, so no empty directory persists
    // beside the user's repository.
    await manager.finish(second);
    await assert.rejects(() => access(container), /ENOENT/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a retained changed worktree keeps its container after an unchanged sibling is removed", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-retained-"));
  const repo = path.join(directory, "repo");
  await initialiseRepo(repo);
  const container = path.join(directory, "repo.ensemble-workflows-worktrees");

  try {
    const manager = new GitWorktreeIsolationManager();
    const changed = await manager.create(repo);
    const unchanged = await manager.create(repo);
    await writeFile(path.join(changed.path, "feature.txt"), "worker output\n");

    const changedRecord = await manager.finish(changed);
    assert.equal(changedRecord.removed, false);
    await manager.finish(unchanged);

    // The retained worktree is real work product; its container must stand.
    await access(container);
    await access(changed.path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a symlink to a repository subdirectory shares the physical checkout's container", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-symlink-"));
  const repo = path.join(directory, "repo");
  const subdirectory = path.join(repo, "sub");
  const alias = path.join(directory, "alias");
  await initialiseRepo(repo);
  await mkdir(subdirectory);
  await symlink(subdirectory, alias);

  try {
    const manager = new GitWorktreeIsolationManager();
    const physical = await manager.create(subdirectory);
    const symbolic = await manager.create(alias);
    try {
      assert.equal(path.dirname(symbolic.path), path.dirname(physical.path));
      assert.equal(path.dirname(symbolic.path), path.join(directory, "repo.ensemble-workflows-worktrees"));
      assert.equal(symbolic.baseCommit, physical.baseCommit);
    } finally {
      await manager.finish(physical);
      await manager.finish(symbolic);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a linked checkout creates worktrees beside the main checkout", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-linked-"));
  const repo = path.join(directory, "repo");
  const linked = path.join(directory, "linked");
  await initialiseRepo(repo);
  await git(repo, ["worktree", "add", "-b", "linked", linked]);
  await writeFile(path.join(linked, "linked-only.txt"), "a newer linked revision\n");
  await git(linked, ["add", "linked-only.txt"]);
  await git(linked, ["commit", "-m", "linked revision"]);
  const linkedHead = (await git(linked, ["rev-parse", "HEAD"])).trim();
  assert.notEqual(linkedHead, (await git(repo, ["rev-parse", "HEAD"])).trim());
  const container = path.join(directory, "repo.ensemble-workflows-worktrees");

  try {
    const manager = new GitWorktreeIsolationManager();
    const fromMain = await manager.create(repo);
    const fromLinked = await manager.create(linked);

    assert.equal(fromLinked.baseCommit, linkedHead);
    assert.equal(path.dirname(fromMain.path), container);
    assert.equal(path.dirname(fromLinked.path), container);
    await writeFile(path.join(fromLinked.path, "feature.txt"), "worker output\n");
    await manager.finish(fromMain);
    const retained = await manager.finish(fromLinked);
    assert.equal(retained.removed, false);
    await access(fromLinked.path);
    await access(container);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const sparse of [false, true]) {
  test(`submodule checkouts share the main checkout's container with sparse checkout ${sparse ? "enabled" : "disabled"}`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-submodule-"));
    const source = path.join(directory, "source");
    const superproject = path.join(directory, "superproject");
    await initialiseRepo(source);
    await initialiseRepo(superproject);
    await git(superproject, ["-c", "protocol.file.allow=always", "submodule", "add", source, "module"]);
    const module = path.join(superproject, "module");
    if (sparse) await git(module, ["sparse-checkout", "init"]);
    const linked = path.join(directory, "linked-module");
    await git(module, ["worktree", "add", "-b", "linked", linked]);

    try {
      const created = [];
      for (const checkout of [module, linked]) {
        const manager = new GitWorktreeIsolationManager();
        const worktree = await manager.create(checkout);
        created.push({ manager, worktree });
        assert.equal(path.dirname(worktree.path), path.join(superproject, "module.ensemble-workflows-worktrees"));
      }
      for (const { manager, worktree } of created) await manager.finish(worktree);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("linked checkouts of a bare repository share a container beside the repository", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-bare-"));
  const source = path.join(directory, "source");
  const bare = path.join(directory, "bare.git");
  const first = path.join(directory, "first");
  const second = path.join(directory, "second");
  await initialiseRepo(source);
  await git(directory, ["clone", "--bare", source, bare]);
  await git(bare, ["worktree", "add", "-b", "first", first]);
  await git(bare, ["worktree", "add", "-b", "second", second]);
  await writeFile(path.join(first, "first-only.txt"), "a newer first revision\n");
  await git(first, ["add", "first-only.txt"]);
  await git(first, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "first revision"]);
  const firstHead = (await git(first, ["rev-parse", "HEAD"])).trim();
  const secondHead = (await git(second, ["rev-parse", "HEAD"])).trim();
  assert.notEqual(firstHead, secondHead);
  const container = path.join(directory, "bare.git.ensemble-workflows-worktrees");

  try {
    const firstManager = new GitWorktreeIsolationManager();
    const secondManager = new GitWorktreeIsolationManager();
    const fromFirst = await firstManager.create(first);
    const fromSecond = await secondManager.create(second);
    assert.equal(path.dirname(fromFirst.path), container);
    assert.equal(path.dirname(fromSecond.path), container);
    assert.equal(fromFirst.baseCommit, firstHead);
    assert.equal(fromSecond.baseCommit, secondHead);
    await writeFile(path.join(fromFirst.path, "result.txt"), "retained output\n");
    assert.equal((await firstManager.finish(fromFirst)).removed, false);
    assert.equal((await secondManager.finish(fromSecond)).removed, true);
    await access(fromFirst.path);
    await access(container);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const gitDir of ["git-dir", "metadata/.git"]) {
  test(`checkouts with a separate git directory at ${gitDir} share one container`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-separate-git-"));
    const repo = path.join(directory, "repo");
    const common = path.join(directory, gitDir);
    await mkdir(path.dirname(common), { recursive: true });
    await initialiseRepo(repo, ["--separate-git-dir", common]);
    const first = path.join(directory, "first");
    const second = path.join(directory, "second");
    await git(repo, ["worktree", "add", "-b", "first", first]);
    await git(repo, ["worktree", "add", "-b", "second", second]);
    const container = path.join(directory, `${gitDir === "git-dir" ? "git-dir" : "metadata"}.ensemble-workflows-worktrees`);

    try {
      assert.equal((await git(repo, ["config", "--get", "--default", "", "core.worktree"])).trim(), "");
      const created = [];
      for (const checkout of [first, second, repo]) {
        const manager = new GitWorktreeIsolationManager();
        const worktree = await manager.create(checkout);
        created.push({ manager, worktree });
        assert.equal(path.dirname(worktree.path), container);
        assert.equal(worktree.baseCommit, (await git(checkout, ["rev-parse", "HEAD"])).trim());
      }
      await writeFile(path.join(created[0]!.worktree.path, "result.txt"), "retained output\n");
      for (const [index, { manager, worktree }] of created.entries()) {
        assert.equal((await manager.finish(worktree)).removed, index !== 0);
      }
      await access(created[0]!.worktree.path);
      await access(container);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test(`a recorded main checkout locates the container with a separate git directory at ${gitDir}`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-recorded-main-"));
    const repo = path.join(directory, "repo");
    await mkdir(path.dirname(path.join(directory, gitDir)), { recursive: true });
    await initialiseRepo(repo, ["--separate-git-dir", path.join(directory, gitDir)]);
    await git(repo, ["config", "core.worktree", repo]);
    const linked = path.join(directory, "linked");
    await git(repo, ["worktree", "add", "-b", "linked", linked]);

    try {
      for (const checkout of [repo, linked]) {
        const manager = new GitWorktreeIsolationManager();
        const worktree = await manager.create(checkout);
        assert.equal(path.dirname(worktree.path), path.join(directory, "repo.ensemble-workflows-worktrees"));
        await manager.finish(worktree);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("one manager creates worktrees from different repositories independently", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-multi-repo-"));
  const firstRepo = path.join(directory, "first");
  const secondRepo = path.join(directory, "second");
  await initialiseRepo(firstRepo);
  await initialiseRepo(secondRepo);
  const manager = new GitWorktreeIsolationManager();

  try {
    const first = await manager.create(firstRepo);
    const second = await manager.create(secondRepo);

    assert.match(first.path, /first\.ensemble-workflows-worktrees/);
    assert.match(second.path, /second\.ensemble-workflows-worktrees/);
    await git(firstRepo, ["rev-parse", "--verify", first.branch]);
    await git(secondRepo, ["rev-parse", "--verify", second.branch]);
    await manager.finish(first);
    await manager.finish(second);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function initialiseRepo(repo: string, initArgs: string[] = []): Promise<void> {
  await mkdir(repo);
  await git(repo, ["init", ...initArgs]);
  await git(repo, ["config", "user.email", "ensemble-workflows@example.invalid"]);
  await git(repo, ["config", "user.name", "Ensemble Workflows Test"]);
  await writeFile(path.join(repo, "README.md"), "temporary isolation fixture\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout;
}

/** What a repository shows of worktrees besides its own checkout. */
async function leftIn(repo: string): Promise<{ worktrees: number; branches: string; container: boolean }> {
  return {
    worktrees: (await git(repo, ["worktree", "list", "--porcelain"])).split("\n").filter((line) => line.startsWith("worktree ")).length - 1,
    branches: (await git(repo, ["for-each-ref", "--format=%(refname)", "refs/heads/ensemble-workflows"])).trim(),
    container: await access(`${repo}.ensemble-workflows-worktrees`).then(() => true, () => false)
  };
}

const NOTHING_LEFT = { worktrees: 0, branches: "", container: false };

async function postCheckoutHook(repo: string, lines: string[]): Promise<void> {
  const hook = path.join(repo, ".git", "hooks", "post-checkout");
  await writeFile(hook, `#!/bin/sh\n${lines.join("\n")}\n`);
  await chmod(hook, 0o755);
}

async function until(condition: () => Promise<boolean>): Promise<void> {
  while (!(await condition())) await new Promise((resolve) => setTimeout(resolve, 20));
}

test("a creation its caller stops takes away the checkout, its registration, its branch and what its hook left running", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-stopped-"));
  const repo = path.join(directory, "repo");
  const pidFile = path.join(directory, "installer-pid");
  try {
    await initialiseRepo(repo);
    // The hook's own child outlives git and the hook, and goes on writing.
    await postCheckoutHook(repo, [
      "mkdir node_modules",
      `sh -c 'echo $$ > "${pidFile}.new"; mv "${pidFile}.new" "${pidFile}"; while :; do mkdir -p "$PWD/node_modules/a"; : > "$PWD/node_modules/a/$$"; sleep 0.01; done' &`,
      "wait"
    ]);
    const ending = new AbortController();
    const creating = new GitWorktreeIsolationManager().create(repo, { signal: ending.signal });
    creating.catch(() => undefined);
    await until(() => access(pidFile).then(() => true, () => false));
    ending.abort();
    await assert.rejects(creating, (error: unknown) => {
      assert.ok(error instanceof WorktreeCreationError);
      assert.equal(error.left, null, error.message);
      return true;
    });
    assert.deepEqual(await leftIn(repo), NOTHING_LEFT);
    const installer = Number(await readFile(pidFile, "utf8"));
    assert.throws(() => process.kill(installer, 0), { code: "ESRCH" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/**
 * A process a hook starts that writes the worktree back some time after git
 * is stopped, by each way it can be hard to trace to the checkout.
 */
const LATE_WRITERS: Array<{ name: string; hook: (writer: string) => string[]; linked?: true }> = [
  { name: "the hook itself, from the parent directory", hook: (writer) => ["cd ..", `. ${writer}`] },
  { name: "a child working in the worktree through a linked container", hook: (writer) => [`sh ${writer}`], linked: true },
  { name: "a child in the background that ignores the signals", hook: (writer) => [`(trap '' INT TERM; cd /; . ${writer}) &`, "wait"] },
  { name: "a child in a session of its own", hook: (writer) => ["cd /", `setsid sh ${writer} &`, "wait"] },
  { name: "an orphan with an empty environment", hook: (writer) => ["cd /", `(env -i PATH="$PATH" wd="$wd" sh ${writer} >/dev/null 2>&1 &)`, "sleep 10"] },
  { name: "a child with an empty environment", hook: (writer) => ["cd /", `env -i PATH="$PATH" wd="$wd" sh ${writer} &`, "wait"] }
];
for (const manager of ["the machine's scope manager", "no scope manager"]) for (const { name, hook, linked } of LATE_WRITERS) {
  test(`with ${manager}, a stopped creation is not written back by ${name}`, { timeout: 30_000 }, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-late-"));
    const repo = path.join(directory, "repo");
    const container = `${repo}.ensemble-workflows-worktrees`;
    const ready = path.join(directory, "ready");
    const written = path.join(directory, "written");
    const writer = path.join(directory, "writer.sh");
    try {
      await initialiseRepo(repo);
      if (linked) {
        await mkdir(path.join(directory, "elsewhere"));
        await symlink(path.join(directory, "elsewhere"), container);
      }
      const scopes = manager === "no scope manager" ? new NoWorkerScopes() : undefined;
      await writeFile(writer, `touch ${ready}\nsleep 3\nmkdir -p "$wd/node_modules"\ntouch ${written}\n`);
      await postCheckoutHook(repo, ['wd="$PWD"', "export wd", ...hook(writer)]);
      const ending = new AbortController();
      const creating = new GitWorktreeIsolationManager({}, scopes).create(repo, { signal: ending.signal });
      creating.catch(() => undefined);
      await until(() => access(ready).then(() => true, () => false));
      const readyAt = Date.now();
      ending.abort();
      await assert.rejects(creating, (error: unknown) => {
        assert.ok(error instanceof WorktreeCreationError);
        assert.equal(error.remains, null);
        // Only a scope makes its end certain.
        if (scopes === undefined) assert.equal(error.left, null);
        else assert.match(error.unseen ?? "", /^no systemd user manager is reachable, so a process .* may still be running unseen and write .* back$/);
        return true;
      });
      // Past when the writer would have written.
      await new Promise((resolve) => setTimeout(resolve, readyAt + 3_500 - Date.now()));
      await assert.rejects(access(written), { code: "ENOENT" });
      assert.deepEqual(linked ? await readdir(container) : await leftIn(repo), linked ? [] : NOTHING_LEFT);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("what a hook started is ended when the hook fails, and left alone when the worktree is made", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-daemon-"));
  const repo = path.join(directory, "repo");
  const pidFile = path.join(directory, "daemon-pid");
  try {
    await initialiseRepo(repo);
    for (const status of [1, 0]) {
      await postCheckoutHook(repo, [`cd /; env -i sh -c 'echo $$ > "${pidFile}"; exec sleep 20' >/dev/null 2>&1 &`,
        `until [ -s "${pidFile}" ]; do :; done`, `exit ${status}`]);
      const manager = new GitWorktreeIsolationManager();
      const creating = manager.create(repo);
      if (status === 1) await assert.rejects(creating, WorktreeCreationError);
      else await manager.finish(await creating);
      const daemon = Number(await readFile(pidFile, "utf8"));
      if (status === 1) assert.throws(() => process.kill(daemon, 0), { code: "ESRCH" });
      else process.kill(daemon, "SIGKILL");
      await rm(pidFile);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a failing post-checkout hook leaves nothing of the worktree it refused", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-hook-"));
  const repo = path.join(directory, "repo");
  try {
    await initialiseRepo(repo);
    await postCheckoutHook(repo, ["touch half-installed", "echo 'no registry' >&2", "exit 1"]);
    await assert.rejects(new GitWorktreeIsolationManager().create(repo), (error: unknown) => {
      assert.ok(error instanceof WorktreeCreationError);
      assert.match(error.message, /git worktree add .* failed .*no registry/s);
      assert.doesNotMatch(error.message, /left behind/);
      return true;
    });
    assert.deepEqual(await leftIn(repo), NOTHING_LEFT);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a worktree that was not made and cannot all be removed is identified, with what remains", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-worktree-stuck-"));
  const repo = path.join(directory, "repo");
  try {
    await initialiseRepo(repo);
    const base = (await git(repo, ["rev-parse", "HEAD"])).trim();
    // A commit the hook made is somebody's work, so its branch is kept.
    await postCheckoutHook(repo, ["git commit -q --allow-empty -m hook", "exit 1"]);
    await assert.rejects(new GitWorktreeIsolationManager().create(repo), (error: unknown) => {
      assert.ok(error instanceof WorktreeCreationError);
      assert.equal(error.left?.baseCommit, base);
      assert.ok(error.remains?.startsWith(`the branch ${error.left?.branch} (`), error.remains ?? "nothing");
      assert.match(error.message, /; left behind: the branch /);
      return true;
    });
    const left = await leftIn(repo);
    assert.equal(left.worktrees, 0);
    assert.match(left.branches, /^refs\/heads\/ensemble-workflows\//);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const detached of [false, true]) {
  test(`finalisation names the worker's ${detached ? "detached commit" : "own branch"}`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-branch-record-"));
    const repo = path.join(directory, "repo");
    try {
      await initialiseRepo(repo);
      const manager = new GitWorktreeIsolationManager();
      const worktree = await manager.create(repo);
      await git(worktree.path, detached ? ["checkout", "--detach"] : ["checkout", "-b", "worker-result"]);
      await writeFile(path.join(worktree.path, "result.txt"), "worker output");
      await git(worktree.path, ["add", "."]);
      await git(worktree.path, ["commit", "-m", "worker output"]);
      const tip = (await git(worktree.path, ["rev-parse", "HEAD"])).trim();
      const record = await manager.finish(worktree);
      assert.equal(record.branch, detached ? null : "worker-result");
      assert.equal(record.tipCommit, tip);
      assert.equal(record.state, "committed");
      await access(worktree.path);
      assert.equal((await git(repo, ["rev-parse", worktree.branch])).trim(), worktree.baseCommit);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

for (const ending of ["detached", "other-branch"] as const) {
  test(`cleanup retains commits on the created ref when HEAD returns to base ${ending}`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ensemble-retain-created-ref-"));
    const repo = path.join(directory, "repo");
    try {
      await initialiseRepo(repo);
      const manager = new GitWorktreeIsolationManager();
      const worktree = await manager.create(repo);
      await writeFile(path.join(worktree.path, "result.txt"), "worker output");
      await git(worktree.path, ["add", "."]);
      await git(worktree.path, ["commit", "-m", "worker output"]);
      const committed = (await git(worktree.path, ["rev-parse", "HEAD"])).trim();
      await git(worktree.path, ending === "detached"
        ? ["checkout", "--detach", worktree.baseCommit]
        : ["checkout", "-b", "at-base", worktree.baseCommit]);
      await assert.rejects(manager.finish(worktree), (error: Error) => {
        assert.match(error.message, /retaining worktree.*holds commits absent from base/);
        assert.ok(error.message.includes(worktree.branch));
        assert.ok(error.message.includes(committed));
        return true;
      });
      await access(worktree.path);
      assert.equal((await git(repo, ["rev-parse", worktree.branch])).trim(), committed);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}
