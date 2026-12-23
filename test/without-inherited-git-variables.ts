import process from "node:process";

/**
 * Imported for its effect: git takes no variable from the shell that started
 * the tests. An inherited GIT_DIR, as a git hook or alias has, would send a
 * test's writes into the caller's repository.
 */
for (const name of Object.keys(process.env)) {
  if (name.startsWith("GIT_")) delete process.env[name];
}
