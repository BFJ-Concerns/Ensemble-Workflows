import process from "node:process";

import { machineGitConfigurationOff } from "./machine-git-configuration-off.js";
import "./without-inherited-git-variables.js";

/**
 * Imported for its effect by each gated test file that writes to a repository
 * of its own, or that needs a directory to be in none. Git, the product's and
 * every child's included, then takes nothing from the shell that started the
 * tests or from the machine's configuration, whose hooks and commit signing
 * would decide the test. The test repository's own configuration still
 * applies.
 *
 * A live test uses `initialiseLiveRepository` instead: what it starts can
 * include a Claude daemon that outlives it and serves the user's own sessions,
 * which need the user's configuration.
 */
Object.assign(process.env, machineGitConfigurationOff);
