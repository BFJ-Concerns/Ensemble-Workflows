import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CALLER_IDENTITY_ENV, resolveAmbientSettings, withoutRunScopedVariables } from "../../src/ambient-settings.js";

test("caller identity has a named environment route without widening ambient settings", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ensemble-caller-identity-env-"));
  try {
    const settings = resolveAmbientSettings({
      env: { XDG_CONFIG_HOME: path.join(cwd, "missing"), [CALLER_IDENTITY_ENV]: "session:ambient-test" },
      cwd
    });
    assert.equal(CALLER_IDENTITY_ENV, "ENSEMBLE_CALLER_IDENTITY");
    assert.equal("callerIdentity" in settings, false);
    assert.deepEqual(settings.machineFallback, { chains: {}, source: settings.configFile });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("ambient settings resolve every setting independently through all layers", async () => {
  const fixture = await configFixture({
    schema_version: 1,
    agent_ceiling: 2,
    concurrency: { codex: 3, claude: 4, opencode: 5 },
    run_record: { enabled: true, dir: "/file/records" },
    status: { enabled: false }
  });
  try {
    const settings = resolveAmbientSettings({
      env: {
        XDG_CONFIG_HOME: fixture.configHome,
        ENSEMBLE_AGENT_CEILING: "6",
        ENSEMBLE_CONCURRENCY_CLAUDE: "7",
        ENSEMBLE_RUN_RECORD_DIR: "/env/records"
      },
      cwd: fixture.cwd,
      flags: {
        concurrencyCaps: { codex: 8 }
      }
    });

    assert.deepEqual(settings.agentCeiling, { value: 6, layer: "env" });
    assert.deepEqual(settings.concurrencyCaps.codex, { value: 8, layer: "flag" });
    assert.deepEqual(settings.concurrencyCaps.claude, { value: 7, layer: "env" });
    assert.deepEqual(settings.concurrencyCaps.opencode, { value: 5, layer: "config-file" });
    assert.deepEqual(settings.runRecordDir, { value: "/env/records", layer: "env" });
    assert.deepEqual(settings.statusDir, { value: null, layer: "config-file" });
  } finally {
    await fixture.cleanup();
  }
});

test("a higher layer can explicitly restore an unbounded agent ceiling", async () => {
  const fixture = await configFixture({ schema_version: 1, agent_ceiling: 2 });
  try {
    const fromEnvironment = resolveAmbientSettings({
      env: {
        XDG_CONFIG_HOME: fixture.configHome,
        ENSEMBLE_AGENT_CEILING: "null"
      },
      cwd: fixture.cwd
    });
    assert.deepEqual(fromEnvironment.agentCeiling, { value: null, layer: "env" });

    const fromFlag = resolveAmbientSettings({
      env: {
        XDG_CONFIG_HOME: fixture.configHome,
        ENSEMBLE_AGENT_CEILING: "6"
      },
      cwd: fixture.cwd,
      flags: { agentCeiling: null }
    });
    assert.deepEqual(fromFlag.agentCeiling, { value: null, layer: "flag" });
  } finally {
    await fixture.cleanup();
  }
});

test("an absent machine config is silent and resolves built-in defaults", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ensemble-ambient-"));
  const configHome = path.join(cwd, "missing-config-home");
  const settings = resolveAmbientSettings({
    env: { XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: path.join(cwd, "data") },
    cwd
  });

  assert.deepEqual(settings.agentCeiling, { value: null, layer: "default" });
  assert.equal(settings.concurrencyCaps.claude.value, 12);
  assert.equal(settings.concurrencyCaps.claude.layer, "default");
  assert.equal(settings.concurrencyCaps.codex.value, 12);
  assert.equal(settings.concurrencyCaps.codex.layer, "default");
  assert.deepEqual(settings.runRecordDir, {
    value: path.join(cwd, "data", "ensemble"),
    layer: "default"
  });
  assert.deepEqual(settings.statusDir, { value: path.join(cwd, "data", "ensemble", "status"), layer: "default" });
  await rm(cwd, { recursive: true, force: true });
});

test("machine config rejects parse errors, unknown keys, invalid values, zero, and schema skew", async () => {
  const cases: Array<{ source: string; pattern: RegExp }> = [
    { source: '{"schema_version":1,', pattern: /parse.*config\.json/i },
    { source: '{"schema_verison":1,"agent_ceiling":2}', pattern: /schema_verison.*config\.json/ },
    { source: '{"schema_version":"1"}', pattern: /schema_version "1".*config\.json/ },
    { source: '{"schema_version":1,"maxAgent":2}', pattern: /maxAgent.*config\.json/ },
    { source: '{"schema_version":1,"agent_ceiling":"2"}', pattern: /agent_ceiling.*config\.json/ },
    { source: '{"schema_version":1,"concurrency":{"codex":0}}', pattern: /concurrency\.codex.*config\.json/ },
    { source: '{"schema_version":999,"future_key":true}', pattern: /schema_version 999.*config\.json.*newer Ensemble.*Upgrade Ensemble/ },
    { source: '{"schema_version":2}', pattern: /schema_version 2.*config\.json.*newer Ensemble.*Upgrade Ensemble/ }
  ];

  for (const entry of cases) {
    const fixture = await rawConfigFixture(entry.source);
    try {
      assert.throws(
        () => resolveAmbientSettings({ env: { XDG_CONFIG_HOME: fixture.configHome }, cwd: fixture.cwd }),
        entry.pattern
      );
    } finally {
      await fixture.cleanup();
    }
  }
});

test("malformed environment values fail naming the variable", () => {
  assert.throws(
    () =>
      resolveAmbientSettings({
        env: { XDG_CONFIG_HOME: "/definitely/absent", ENSEMBLE_AGENT_CEILING: "two" },
        cwd: "/tmp"
      }),
    /ENSEMBLE_AGENT_CEILING/
  );
  assert.throws(
    () =>
      resolveAmbientSettings({
        env: { XDG_CONFIG_HOME: "/definitely/absent", ENSEMBLE_CONCURRENCY_CODEX: "0" },
        cwd: "/tmp"
      }),
    /ENSEMBLE_CONCURRENCY_CODEX/
  );
  assert.throws(
    () =>
      resolveAmbientSettings({
        env: { XDG_CONFIG_HOME: "/definitely/absent", ENSEMBLE_STATUS: "perhaps" },
        cwd: "/tmp"
      }),
    /ENSEMBLE_STATUS/
  );
});

test("every environment-variable refusal quotes the offending value", () => {
  const cases: Array<[string, string]> = [
    ["ENSEMBLE_AGENT_CEILING", "two"],
    ["ENSEMBLE_CONCURRENCY_CODEX", "0"],
    ["ENSEMBLE_CONCURRENCY_CLAUDE", "-3"],
    ["ENSEMBLE_STATUS", "perhaps"],
    ["ENSEMBLE_RUN_RECORD", "maybe"],
    ["ENSEMBLE_STATUS_DIR", "  "],
    ["ENSEMBLE_RUN_RECORD_DIR", ""],
    ["ENSEMBLE_RUN_RECORD_RETENTION_DAYS", "0"],
    ["ENSEMBLE_RUN_RECORD_RETENTION_DAYS", "1.5"],
    ["ENSEMBLE_RUN_RECORD_RETENTION_DAYS", ""],
    ["ENSEMBLE_AGENT_CEILING", "9".repeat(400)],
    ["ENSEMBLE_CONCURRENCY_OPENCODE", "9007199254740993"]
  ];
  for (const [key, value] of cases) {
    assert.throws(
      () => resolveAmbientSettings({ env: { XDG_CONFIG_HOME: "/definitely/absent", [key]: value }, cwd: "/tmp" }),
      (error: Error) => error.message.startsWith(`Invalid value for ${key}:`) && error.message.endsWith(`; got ${JSON.stringify(value)}`),
      `${key}=${JSON.stringify(value)}`
    );
  }
});

test("run record retention resolves from the variable, the file, then a bounded default", async () => {
  const retention = async (runRecord: Record<string, unknown>, variable?: string): Promise<unknown> => {
    const fixture = await configFixture({ schema_version: 1, run_record: runRecord });
    try {
      return resolveAmbientSettings({
        env: {
          XDG_CONFIG_HOME: fixture.configHome,
          ...(variable === undefined ? {} : { ENSEMBLE_RUN_RECORD_RETENTION_DAYS: variable })
        },
        cwd: fixture.cwd
      }).runRecordRetentionDays;
    } finally {
      await fixture.cleanup();
    }
  };

  assert.deepEqual(await retention({}), { value: 30, layer: "default" });
  assert.deepEqual(await retention({ retention_days: 90 }), { value: 90, layer: "config-file" });
  assert.deepEqual(await retention({ retention_days: "off" }), { value: null, layer: "config-file" });
  assert.deepEqual(await retention({ retention_days: "off" }, "7"), { value: 7, layer: "env" });
  assert.deepEqual(await retention({ retention_days: 90 }, "off"), { value: null, layer: "env" });
  for (const refused of [0, 1.5, "30", null, false]) {
    await assert.rejects(retention({ retention_days: refused }), /run_record\.retention_days/, JSON.stringify(refused));
  }
});

test("worker_environment resolves per engine from the config file alone", async () => {
  const fixture = await configFixture({
    schema_version: 1,
    worker_environment: {
      claude: { ANTHROPIC_BASE_URL: "https://gateway.local", ANTHROPIC_AUTH_TOKEN: "tok" },
      codex: { OPENAI_BASE_URL: "https://codex-gateway.local" }
    }
  });
  try {
    const settings = resolveAmbientSettings({
      env: { XDG_CONFIG_HOME: fixture.configHome },
      cwd: fixture.cwd
    });

    assert.deepEqual(settings.workerEnvironment, {
      claude: { ANTHROPIC_BASE_URL: "https://gateway.local", ANTHROPIC_AUTH_TOKEN: "tok" },
      codex: { OPENAI_BASE_URL: "https://codex-gateway.local" }
    });
    // Config-file only: there is deliberately no
    // ENSEMBLE_WORKER_ENVIRONMENT variable and no CLI flag, so nothing else
    // to assert layers against — an absent section is simply empty.
  } finally {
    await fixture.cleanup();
  }
});

test("a worker_environment entry may name the file that holds its value, and resolving never opens it", async () => {
  const entries = {
    claude: { ANTHROPIC_AUTH_TOKEN: { file: "~/keys/no-such-file" }, ANTHROPIC_BASE_URL: "https://gateway.local" },
    codex: { GATEWAY_KEY: { file: "/no/such/file" } }
  };
  const fixture = await configFixture({ schema_version: 1, worker_environment: entries });
  try {
    const settings = resolveAmbientSettings({ env: { XDG_CONFIG_HOME: fixture.configHome }, cwd: fixture.cwd });
    assert.deepEqual(settings.workerEnvironment, entries);
  } finally {
    await fixture.cleanup();
  }
});

test("a malformed worker_environment file entry stops the run by its key", async () => {
  for (const [entry, pattern] of [
    [{ file: "keys/relative" }, /worker_environment\.claude\.K\.file .*must be an absolute path, or one starting with ~\//],
    [{ file: "" }, /worker_environment\.claude\.K\.file .*must be an absolute path/],
    [{ file: 3 }, /worker_environment\.claude\.K\.file .*must be an absolute path/],
    [{}, /worker_environment\.claude\.K\.file .*must be an absolute path/],
    [{ file: "/a", command: "b" }, /Unknown machine configuration key worker_environment\.claude\.K\.command/],
    [["/a"], /worker_environment\.claude\.K .*must be a string, or \{ "file": "<path>" \}/],
    [null, /worker_environment\.claude\.K .*must be a string, or/]
  ] as const) {
    const fixture = await configFixture({ schema_version: 1, worker_environment: { claude: { K: entry } } });
    try {
      assert.throws(() => resolveAmbientSettings({ env: { XDG_CONFIG_HOME: fixture.configHome }, cwd: fixture.cwd }), pattern);
    } finally {
      await fixture.cleanup();
    }
  }
});

test("a configuration that is not JSON is refused without quoting what it holds", async () => {
  for (const source of [
    '{"schema_version":1,"k":"sentinel"x}',
    '{"schema_version":1,"worker_environment":{"claude":{"TOKEN":sentinel-value-of-some-length}}}',
    'sentinel'
  ]) {
    const fixture = await rawConfigFixture(source);
    try {
      assert.throws(() => resolveAmbientSettings({ env: { XDG_CONFIG_HOME: fixture.configHome }, cwd: fixture.cwd }), (error: Error) => {
        assert.match(error.message, /^Cannot parse JSON machine configuration .*config\.json: /);
        assert.doesNotMatch(error.message, /sentin|entinel/);
        return true;
      });
    } finally {
      await fixture.cleanup();
    }
  }
});

test("an absent worker_environment section resolves empty, changing nothing", async () => {
  const fixture = await configFixture({ schema_version: 1 });
  try {
    const settings = resolveAmbientSettings({
      env: { XDG_CONFIG_HOME: fixture.configHome },
      cwd: fixture.cwd
    });
    assert.deepEqual(settings.workerEnvironment, {});
  } finally {
    await fixture.cleanup();
  }
});

test("worker_environment fails loud on unknown engines and non-string values", async () => {
  const cases: Array<{ source: string; pattern: RegExp }> = [
    {
      source: '{"schema_version":1,"worker_environment":{"gemini":{"K":"v"}}}',
      pattern: /worker_environment\.gemini.*config\.json/
    },
    {
      source: '{"schema_version":1,"worker_environment":{"claude":{"K":1}}}',
      pattern: /worker_environment\.claude\.K.*must be a string/
    },
    {
      source: '{"schema_version":1,"worker_environment":{"claude":["K"]}}',
      pattern: /worker_environment\.claude.*JSON object/
    },
    {
      source: '{"schema_version":1,"worker_environment":{"claude":{" ":"v"}}}',
      pattern: /worker_environment\.claude.*non-empty/
    },
    {
      source: '{"schema_version":1,"worker_environment":[]}',
      pattern: /worker_environment.*JSON object/
    }
  ];

  for (const entry of cases) {
    const fixture = await rawConfigFixture(entry.source);
    try {
      assert.throws(
        () => resolveAmbientSettings({ env: { XDG_CONFIG_HOME: fixture.configHome }, cwd: fixture.cwd }),
        entry.pattern
      );
    } finally {
      await fixture.cleanup();
    }
  }
});

test("opencode_models declares the opencode catalogue from the config file alone", async () => {
  const fixture = await configFixture({
    schema_version: 1,
    opencode_models: {
      "hosted-model": {
        provider_model: "router/vendor/hosted-model",
        display_name: "Hosted Model",
        family: "vendor",
        vision: true,
        billing: "pay-as-you-go",
        variants: ["fast", "thorough"],
        stale_after_minutes: 5
      },
      "bare-model": { provider_model: "local/Bare-Model" }
    }
  });
  try {
    const settings = resolveAmbientSettings({
      env: { XDG_CONFIG_HOME: fixture.configHome },
      cwd: fixture.cwd
    });

    assert.deepEqual(settings.openCodeModels, [
      {
        key: "hosted-model",
        providerModel: "router/vendor/hosted-model",
        displayName: "Hosted Model",
        provider: "router",
        family: "vendor",
        capabilities: { vision: true },
        billing: { mode: "pay-as-you-go" },
        variants: ["fast", "thorough"],
        staleAfterMs: 300_000
      },
      // Only the route is required: the display name falls back to the key,
      // and undeclared metadata stays absent rather than guessed.
      {
        key: "bare-model",
        providerModel: "local/Bare-Model",
        displayName: "bare-model",
        provider: "local",
        capabilities: { vision: false },
        variants: []
      }
    ]);
  } finally {
    await fixture.cleanup();
  }
});

test("an absent opencode_models section declares no opencode models", async () => {
  const fixture = await configFixture({ schema_version: 1 });
  try {
    const settings = resolveAmbientSettings({
      env: { XDG_CONFIG_HOME: fixture.configHome },
      cwd: fixture.cwd
    });
    assert.deepEqual(settings.openCodeModels, []);
  } finally {
    await fixture.cleanup();
  }
});

test("opencode_models fails loud on malformed declarations", async () => {
  const cases: Array<{ models: unknown; pattern: RegExp }> = [
    { models: [], pattern: /opencode_models.*JSON object of model keys/ },
    { models: { " ": { provider_model: "a/b" } }, pattern: /opencode_models.*model keys must be non-empty/ },
    { models: { m: "a/b" }, pattern: /opencode_models\.m .*must be a JSON object/ },
    { models: { m: {} }, pattern: /opencode_models\.m\.provider_model.*provider\/model route/ },
    { models: { m: { provider_model: "no-provider" } }, pattern: /opencode_models\.m\.provider_model/ },
    { models: { m: { provider_model: "/model" } }, pattern: /opencode_models\.m\.provider_model/ },
    { models: { m: { provider_model: "a/b", tier: "x" } }, pattern: /Unknown machine configuration key opencode_models\.m\.tier/ },
    { models: { m: { provider_model: "a/b", family: "" } }, pattern: /opencode_models\.m\.family.*non-empty string/ },
    { models: { m: { provider_model: "a/b", vision: "yes" } }, pattern: /opencode_models\.m\.vision.*boolean/ },
    { models: { m: { provider_model: "a/b", billing: "free" } }, pattern: /opencode_models\.m\.billing.*pay-as-you-go \| self-hosted/ },
    { models: { m: { provider_model: "a/b", variants: ["x", "x"] } }, pattern: /opencode_models\.m\.variants.*distinct/ },
    { models: { m: { provider_model: "a/b", stale_after_minutes: 0 } }, pattern: /opencode_models\.m\.stale_after_minutes .*at least 1/ },
    {
      models: { first: { provider_model: "a/shared" }, second: { provider_model: "a/shared" } },
      pattern: /opencode_models.*"a\/shared" names both "first" and "second"/
    }
  ];

  for (const entry of cases) {
    const fixture = await configFixture({ schema_version: 1, opencode_models: entry.models });
    try {
      assert.throws(
        () => resolveAmbientSettings({ env: { XDG_CONFIG_HOME: fixture.configHome }, cwd: fixture.cwd }),
        entry.pattern
      );
    } finally {
      await fixture.cleanup();
    }
  }
});

test("model_families and single_family_notice resolve from the file, defaulting to no assignments and the notice on", async () => {
  const empty = await configFixture({ schema_version: 1 });
  const declared = await configFixture({
    schema_version: 1,
    model_families: { "house-model": "glm", "claude-opus-5-5": "house" },
    single_family_notice: false
  });
  try {
    const defaults = resolveAmbientSettings({ env: { XDG_CONFIG_HOME: empty.configHome }, cwd: empty.cwd });
    assert.deepEqual(defaults.modelFamilies, {});
    assert.equal(defaults.singleFamilyNotice, true);
    const settings = resolveAmbientSettings({ env: { XDG_CONFIG_HOME: declared.configHome }, cwd: declared.cwd });
    assert.deepEqual(settings.modelFamilies, { "house-model": "glm", "claude-opus-5-5": "house" });
    assert.equal(settings.singleFamilyNotice, false);
  } finally {
    await empty.cleanup();
    await declared.cleanup();
  }
});

test("model_families and single_family_notice fail loud on malformed values", async () => {
  const cases: Array<{ config: Record<string, unknown>; pattern: RegExp }> = [
    { config: { model_families: [] }, pattern: /model_families.*JSON object of model names to family names/ },
    { config: { model_families: { " ": "glm" } }, pattern: /model_families.*model names must be non-empty/ },
    { config: { model_families: { m: "" } }, pattern: /model_families\.m .*non-empty string/ },
    { config: { model_families: { m: 1 } }, pattern: /model_families\.m .*non-empty string/ },
    { config: { single_family_notice: "off" }, pattern: /single_family_notice.*must be a boolean/ }
  ];
  for (const entry of cases) {
    const fixture = await configFixture({ schema_version: 1, ...entry.config });
    try {
      assert.throws(
        () => resolveAmbientSettings({ env: { XDG_CONFIG_HOME: fixture.configHome }, cwd: fixture.cwd }),
        entry.pattern
      );
    } finally {
      await fixture.cleanup();
    }
  }
});

test("zcode_providers declares each provider's staleness threshold in minutes, and none by default", async () => {
  const empty = await configFixture({ schema_version: 1 });
  const declared = await configFixture({
    schema_version: 1,
    zcode_providers: { gateway: { stale_after_minutes: 60 }, nanogpt: {} },
    concurrency: { zcode: 4 }
  });
  try {
    const defaults = resolveAmbientSettings({ env: { XDG_CONFIG_HOME: empty.configHome }, cwd: empty.cwd });
    assert.deepEqual(defaults.zcodeSessionStaleAfterMs, {});
    assert.deepEqual(defaults.concurrencyCaps.zcode, { value: 12, layer: "default" });
    const settings = resolveAmbientSettings({ env: { XDG_CONFIG_HOME: declared.configHome }, cwd: declared.cwd });
    assert.deepEqual(settings.zcodeSessionStaleAfterMs, { gateway: 3_600_000 });
    assert.deepEqual(settings.concurrencyCaps.zcode, { value: 4, layer: "config-file" });
  } finally {
    await empty.cleanup();
    await declared.cleanup();
  }
});

test("zcode_providers fails loud on malformed values", async () => {
  const cases: Array<{ config: Record<string, unknown>; pattern: RegExp }> = [
    { config: { zcode_providers: [] }, pattern: /zcode_providers.*JSON object of zcode provider ids/ },
    { config: { zcode_providers: { "a/b": {} } }, pattern: /zcode_providers.*hold no "\/"/ },
    { config: { zcode_providers: { gateway: 5 } }, pattern: /zcode_providers\.gateway .*JSON object/ },
    { config: { zcode_providers: { gateway: { stale_after_minutes: 0 } } }, pattern: /zcode_providers\.gateway\.stale_after_minutes .*at least 1/ },
    { config: { zcode_providers: { gateway: { stale_after: 5 } } }, pattern: /Unknown machine configuration key zcode_providers\.gateway\.stale_after/ }
  ];
  for (const entry of cases) {
    const fixture = await configFixture({ schema_version: 1, ...entry.config });
    try {
      assert.throws(
        () => resolveAmbientSettings({ env: { XDG_CONFIG_HOME: fixture.configHome }, cwd: fixture.cwd }),
        entry.pattern
      );
    } finally {
      await fixture.cleanup();
    }
  }
});

test("the record store directory resolves even when recording is disabled", async () => {
  // The completion sentinel lands under the store whether or not the archive
  // is written, so the store path must survive `run_record.enabled: false`.
  const fixture = await configFixture({
    schema_version: 1,
    run_record: { enabled: false, dir: "/file/records" }
  });
  try {
    const settings = resolveAmbientSettings({
      env: { XDG_CONFIG_HOME: fixture.configHome },
      cwd: fixture.cwd
    });
    assert.deepEqual(settings.runRecordDir, { value: null, layer: "config-file" });
    assert.deepEqual(settings.runRecordStoreDir, { value: "/file/records", layer: "config-file" });
  } finally {
    await fixture.cleanup();
  }
});

async function configFixture(value: unknown): Promise<{
  cwd: string;
  configHome: string;
  cleanup(): Promise<void>;
}> {
  return rawConfigFixture(JSON.stringify(value));
}

async function rawConfigFixture(source: string): Promise<{
  cwd: string;
  configHome: string;
  cleanup(): Promise<void>;
}> {
  const cwd = await mkdtemp(path.join(tmpdir(), "ensemble-ambient-"));
  const configHome = path.join(cwd, "config");
  const configFile = path.join(configHome, "ensemble", "config.json");
  await mkdir(path.dirname(configFile), { recursive: true });
  await writeFile(configFile, source);
  return {
    cwd,
    configHome,
    cleanup: async () => rm(cwd, { recursive: true, force: true })
  };
}

test("a configured status directory that does not exist is refused quoting the path", () => {
  const missing = "/definitely/absent/status dir";
  assert.throws(
    () => resolveAmbientSettings({ env: { XDG_CONFIG_HOME: "/definitely/absent", ENSEMBLE_STATUS_DIR: missing }, cwd: "/tmp" }),
    (error: Error) => {
      assert.match(error.message, /Configured status directory does not exist or is not a directory/);
      assert.ok(error.message.includes(`ENSEMBLE_STATUS_DIR, path ${JSON.stringify(missing)}, resolved ${JSON.stringify(missing)}`));
      assert.match(error.message, /create the directory.*ENSEMBLE_STATUS=off/);
      assert.equal(error.message.split("\n").length, 1);
      return true;
    }
  );
});

test("status uses the data home despite a project directory and honours disablement", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ensemble-status-default-"));
  const env = { XDG_CONFIG_HOME: path.join(cwd, "config"), XDG_DATA_HOME: path.join(cwd, "data") };
  try {
    await mkdir(path.join(cwd, ".claude"));
    assert.equal(resolveAmbientSettings({ env, cwd }).statusDir.value, path.join(cwd, "data", "ensemble", "status"));
    assert.deepEqual(resolveAmbientSettings({ env: { ...env, ENSEMBLE_STATUS: "off", ENSEMBLE_STATUS_DIR: "" }, cwd }).statusDir, { value: null, layer: "env" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the status directory environment overrides machine configuration", async () => {
  const fixture = await configFixture({ schema_version: 1, status: { dir: "missing-configured-directory" } });
  try {
    const configured = path.join(fixture.cwd, "configured");
    await mkdir(configured);
    const settings = resolveAmbientSettings({ cwd: fixture.cwd, env: { XDG_CONFIG_HOME: fixture.configHome, ENSEMBLE_STATUS_DIR: configured } });
    assert.deepEqual(settings.statusDir, { value: configured, layer: "env" });
  } finally {
    await fixture.cleanup();
  }
});

test("worker scope grouping resolves and validates every setting layer", async () => {
  const fixture = await configFixture({ schema_version: 1, worker_scope: "run" });
  const env = { XDG_CONFIG_HOME: fixture.configHome };
  try {
    assert.deepEqual(resolveAmbientSettings({ cwd: fixture.cwd, env }).workerScope, { value: "run", layer: "config-file" });
    assert.deepEqual(resolveAmbientSettings({ cwd: fixture.cwd, env: { ...env, ENSEMBLE_WORKER_SCOPE: "worker" } }).workerScope,
      { value: "worker", layer: "env" });
    assert.deepEqual(resolveAmbientSettings({ cwd: fixture.cwd, env: { ...env, ENSEMBLE_WORKER_SCOPE: "worker" }, flags: { workerScope: "run" } }).workerScope,
      { value: "run", layer: "flag" });
    assert.deepEqual(resolveAmbientSettings({ cwd: fixture.cwd, env: { XDG_CONFIG_HOME: path.join(fixture.cwd, "absent") } }).workerScope,
      { value: "worker", layer: "default" });
    assert.throws(() => resolveAmbientSettings({ cwd: fixture.cwd, env: { ...env, ENSEMBLE_WORKER_SCOPE: "other" } }), /ENSEMBLE_WORKER_SCOPE.*worker or run/);
    assert.deepEqual(withoutRunScopedVariables({ ENSEMBLE_WORKER_SCOPE: "run", PATH: "kept" }), { PATH: "kept" });
    await writeFile(path.join(fixture.configHome, "ensemble", "config.json"), JSON.stringify({ schema_version: 1, worker_scope: false }));
    assert.throws(() => resolveAmbientSettings({ cwd: fixture.cwd, env }), /worker_scope.*worker or run/);
  } finally {
    await fixture.cleanup();
  }
});


test("explicit status paths resolve against the caller cwd and name config and permission remedies", async (t) => {
  const fixture = await configFixture({ schema_version: 1, status: { dir: "status space" } });
  const resolved = path.join(fixture.cwd, "status space");
  const resolve = () => resolveAmbientSettings({ env: { XDG_CONFIG_HOME: fixture.configHome }, cwd: fixture.cwd });
  try {
    assert.throws(resolve, (error: Error) => {
      assert.ok(error.message.includes("status.dir in "));
      assert.ok(error.message.includes('path "status space"'));
      assert.ok(error.message.includes(`resolved ${JSON.stringify(resolved)}`));
      assert.match(error.message, /create the directory.*disable status/);
      return true;
    });
    await mkdir(resolved);
    assert.equal(resolve().statusDir.value, "status space");
    await t.test("an unwritable directory names the permission remedy", { skip: process.getuid?.() === 0 }, async () => {
      await chmod(resolved, 0o500);
      assert.throws(resolve, /is not writable and searchable: status.dir.*grant write and search permission/);
    });
  } finally {
    await chmod(resolved, 0o700).catch(() => undefined);
    await fixture.cleanup();
  }
});
