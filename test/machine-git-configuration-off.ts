/** The variables under which git reads no configuration, ignore or attributes file of the user's or the system's. */
export const machineGitConfigurationOff = {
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
} as const;
