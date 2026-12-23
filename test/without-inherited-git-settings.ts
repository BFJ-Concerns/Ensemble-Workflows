import process from "node:process";

/**
 * Imported for its effect by each test file that writes to a repository of
 * its own, or that needs a directory to be in none. Git, the product's and every child's included, then takes nothing
 * from the shell that started the tests or from the machine's configuration:
 * a hook or commit signing set there would decide the test, and an inherited
 * GIT_DIR would send the test's writes into the caller's repository. The
 * test repository's own configuration still applies.
 */
for (const name of Object.keys(process.env)) {
  if (name.startsWith("GIT_")) delete process.env[name];
}
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  // Git reads the user's ignore and attributes files from their default
  // places even with no user configuration.
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "core.excludesFile",
  GIT_CONFIG_VALUE_0: "/dev/null",
  GIT_CONFIG_KEY_1: "core.attributesFile",
  GIT_CONFIG_VALUE_1: "/dev/null"
});
