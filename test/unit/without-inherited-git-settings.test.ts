import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import "../without-inherited-git-settings.js";

const execFileAsync = promisify(execFile);

test("a test repository takes no hook, ignore rule or repository from the shell that started the tests", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-inherited-git-"));
  try {
    const callers = path.join(directory, "callers");
    const own = path.join(directory, "own");
    const hooks = path.join(directory, "hooks");
    const config = path.join(directory, "config");
    for (const made of [own, hooks, path.join(config, "git")]) await mkdir(made, { recursive: true });
    await execFileAsync("git", ["init", "--quiet", callers]);
    const callersConfig = await readFile(path.join(callers, ".git", "config"), "utf8");
    await writeFile(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n");
    await chmod(path.join(hooks, "pre-commit"), 0o755);
    await writeFile(path.join(config, "git", "ignore"), "*\n");
    await writeFile(path.join(own, "file.txt"), "content\n");

    const commit = `
      import { execFileSync } from "node:child_process";
      const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
      git("init", "--quiet");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.invalid");
      git("add", "file.txt");
      git("commit", "--quiet", "-m", "initial");
      process.stdout.write(git("ls-files"));
    `;
    const { stdout } = await execFileAsync(process.execPath, [
      `--import=${pathToFileURL(path.resolve("dist/test/without-inherited-git-settings.js")).href}`, "--input-type=module", "-e", commit
    ], {
      cwd: own,
      env: {
        ...process.env,
        XDG_CONFIG_HOME: config,
        GIT_DIR: path.join(callers, ".git"),
        GIT_WORK_TREE: callers,
        GIT_INDEX_FILE: path.join(callers, ".git", "index"),
        GIT_CONFIG_PARAMETERS: `'core.hooksPath=${hooks}'`,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: hooks
      }
    });

    assert.equal(stdout, "file.txt\n");
    assert.equal(await readFile(path.join(callers, ".git", "config"), "utf8"), callersConfig);
    await assert.rejects(readFile(path.join(callers, ".git", "index")), { code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
