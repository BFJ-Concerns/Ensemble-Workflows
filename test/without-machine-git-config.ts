import process from "node:process";

/**
 * Imported for its effect by each test file that commits to a repository of
 * its own: git, the product's and every child's included, reads neither the
 * user's configuration nor the system's, whose hooks and commit signing would
 * otherwise decide the test. A repository's own configuration still applies.
 */
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
