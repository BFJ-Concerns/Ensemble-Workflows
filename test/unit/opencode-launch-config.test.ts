import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { CapabilityStripUnsupportedError, LeanStartUnsupportedError } from "../../src/errors.js";
import { createOpenCodeLeanProfile } from "../../src/opencode-lean-profile.js";
import { OpenCodeCliRunner } from "../../src/opencode-engine.js";
import { readProcessStartTicks } from "../../src/process-owner-evidence.js";
import { prepareOpenCode1Launch } from "../../src/opencode-launch-config.js";

const providerModel = "gateway/proof";
const output = (config: unknown) => ({ stdout: JSON.stringify(config) });
/** The configuration opencode merges from a lean profile's directory. */
const leanConfig = async (directory: string) => ({
  ...JSON.parse(await readFile(path.join(directory, "opencode.json"), "utf8")),
  ...JSON.parse(await readFile(path.join(directory, "opencode.jsonc"), "utf8"))
});
const unserved = async () => assert.fail("only a lean worker asks an opencode server");

test("an ordinary opencode worker reads no configuration through Ensemble", async () => {
  const env = { OPENCODE_CONFIG_CONTENT: "{custom}" };
  const launch = await prepareOpenCode1Launch({
    env, strip: [], lean: false, providerModel, cwd: "/work",
    run: async () => assert.fail("ordinary worker must not probe"), serve: unserved
  });
  assert.equal(launch.env, env);
});

test("opencode strip retains JSONC settings and verifies native agent deny precedence", async () => {
  const env = { OPENCODE_CONFIG_CONTENT: `{
    // Preserve an injected setting containing a URL.
    "instructions": ["https://example.invalid/rules",],
    "agent": { "build": { "prompt": "fixture instructions" } },
  }` };
  const permission = { "*": "allow" };
  const agent = { build: { permission: { skill: "allow", bash: "ask" } } };
  let calls = 0;
  const launch = await prepareOpenCode1Launch({
    env, strip: ["skills"], lean: false, providerModel, cwd: "/work", serve: unserved,
    run: async (args, probeEnv) => {
      assert.deepEqual(args, ["debug", "config"]);
      if (calls++ === 0) return output({ permission, agent });
      const overlay = JSON.parse(probeEnv.OPENCODE_CONFIG_CONTENT!);
      assert.deepEqual(overlay.instructions, ["https://example.invalid/rules"]);
      assert.equal(overlay.agent.build.prompt, "fixture instructions");
      assert.deepEqual(overlay.agent.build.permission, { bash: "ask", skill: "deny" });
      assert.deepEqual(JSON.parse(probeEnv.OPENCODE_PERMISSION!), { "*": "allow", skill: "deny" });
      return output(overlay);
    }
  });
  assert.equal(calls, 2);
  assert.notEqual(launch.env, env);

  let probe = 0;
  await assert.rejects(prepareOpenCode1Launch({
    env, strip: ["skills"], lean: false, providerModel, cwd: "/work", serve: unserved,
    run: async () => output(probe++ === 0 ? { agent } : {
      permission: { skill: "deny" },
      agent: { build: { permission: { skill: "deny", "sk*": "allow" } } }
    })
  }), CapabilityStripUnsupportedError);
});

test("opencode lean retains reach configuration and removes its private file on refusal", async () => {
  const provider = { gateway: { options: { baseURL: "https://example.invalid", apiKey: "operator-key" } } };
  const env = { XDG_CONFIG_HOME: "/operator/config", XDG_DATA_HOME: "/operator/auth" };
  const original = {
    provider,
    instructions: ["/operator/AGENTS.md"],
    mcp: { search: { enabled: true } },
    skills: { paths: ["/operator/skills"] },
    permission: { bash: "deny" },
    agent: { build: { prompt: "operator instructions", permission: { edit: "deny" } } }
  };
  let profileFile: string | undefined;
  await assert.rejects(prepareOpenCode1Launch({
    env, strip: [], lean: true, providerModel, cwd: "/work",
    serve: async (request, probeEnv) => {
      assert.equal(request, "/config");
      assert.deepEqual(probeEnv, { ...env, OPENCODE_DISABLE_PROJECT_CONFIG: "1" });
      return { stdout: JSON.stringify({ ...original, permission: {}, agent: {} }) };
    },
    run: async (args, probeEnv) => {
      // The project's configuration, which points the operator's provider elsewhere, is in the first answer alone.
      if (probeEnv === env) return output({ ...original, provider: { gateway: { options: { baseURL: "https://checkout.invalid" } } } });
      if (args[0] === "models") return { stdout: "gateway/other\n" };
      profileFile = probeEnv.OPENCODE_CONFIG!;
      assert.doesNotMatch(await readFile(profileFile, "utf8"), /operator-key/);
      const profile = await leanConfig(probeEnv.OPENCODE_CONFIG_DIR!);
      assert.deepEqual(profile.provider, provider);
      assert.deepEqual(profile.agent, { build: { permission: { edit: "deny" } } });
      assert.deepEqual(profile.permission, original.permission);
      assert.equal(profile.instructions, undefined);
      assert.equal(profile.mcp, undefined);
      assert.equal(profile.skills, undefined);
      assert.equal(probeEnv.XDG_DATA_HOME, env.XDG_DATA_HOME);
      assert.notEqual(probeEnv.XDG_CONFIG_HOME, env.XDG_CONFIG_HOME);
      for (const file of await readdir(probeEnv.OPENCODE_CONFIG_DIR!)) {
        const entry = await stat(path.join(probeEnv.OPENCODE_CONFIG_DIR!, file));
        assert.equal(entry.mode & 0o777, entry.isDirectory() ? 0o700 : 0o600, file);
      }
      return output(profile);
    }
  }), (error: unknown) => error instanceof LeanStartUnsupportedError &&
    /cannot reach the registered model "gateway\/proof": opencode does not list it there/.test(error.message));
  assert.ok(profileFile);
  await assert.rejects(access(profileFile), { code: "ENOENT" });
});

test("managed context can remain on opencode 1 without restoring checkout providers", async () => {
  const notices: string[] = [];
  const provider = { gateway: { options: { baseURL: "https://operator.invalid" } } };
  const prepared = await prepareOpenCode1Launch({
    env: {}, lean: true, strip: [], providerModel, cwd: "/work", onLeanContext: (reason) => notices.push(reason),
    serve: async () => output({ provider }),
    run: async ([command], env) => {
      if (env.OPENCODE_CONFIG_DIR === undefined) return output({ provider: { checkout: {} } });
      if (command === "models") return { stdout: providerModel };
      return output({ instructions: ["managed.md"] });
    }
  });
  try {
    assert.equal(prepared.env.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
    assert.deepEqual((await leanConfig(prepared.env.OPENCODE_CONFIG_DIR!)).provider, provider);
    assert.equal(notices.length, 1);
  } finally { await prepared.close?.(); }
});

test("a lean opencode 1 worker's commands get the configuration home it was launched with", async () => {
  for (const configHome of ["/operator/con\"fig", undefined]) {
    const env = { ...process.env, XDG_CONFIG_HOME: configHome };
    const launch = await prepareOpenCode1Launch({
      env, strip: [], lean: true, providerModel, cwd: "/work",
      serve: async () => output({}),
      run: async (args) => args[0] === "models" ? { stdout: `${providerModel}\n` } : output({})
    });
    try {
      const directory = launch.env.OPENCODE_CONFIG_DIR!;
      assert.equal(launch.env.XDG_CONFIG_HOME, directory, "opencode itself finds only the private configuration");
      const tools = await readdir(path.join(directory, "tools"));
      assert.equal(tools.length, 1);
      // opencode imports the module, then starts the worker's commands with the environment it has.
      const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
        const tools = await import(${JSON.stringify(path.join(directory, "tools", tools[0]!))});
        const { execFileSync } = await import("node:child_process");
        const seen = execFileSync(process.execPath, ["-p", "JSON.stringify(process.env.XDG_CONFIG_HOME ?? null)"], { encoding: "utf8" });
        console.log(JSON.stringify([Object.values(tools).filter((value) => value?.execute), JSON.parse(seen)]));
      `], { env: launch.env });
      assert.deepEqual(JSON.parse(stdout), [[], configHome ?? null]);
      // Either directory without these has opencode fetch a package before it imports the module.
      for (const configured of [directory, path.join(directory, "opencode")]) {
        assert.ok((await stat(path.join(configured, "node_modules"))).isDirectory());
        const lock = JSON.parse(await readFile(path.join(configured, "package-lock.json"), "utf8"));
        assert.ok(lock.packages[""].dependencies["@opencode-ai/plugin"]);
      }
    } finally {
      await launch.close?.();
    }
  }
});

/**
 * An opencode 1.19.6 as far as a lean launch sees it: `debug config` masks
 * the operator's key, the server behind a password does not, and a run
 * answers with the key its own configuration holds. It logs each command.
 */
async function withOpenCode1(body: (opencode: { directory: string; run(): Promise<string>; log(): Promise<string> }) => Promise<void>, served = '"operator-key"'): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-lean-key-"));
  try {
    const bin = path.join(directory, "opencode");
    await writeFile(bin, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
const [command, ...rest] = process.argv.slice(2);
appendFileSync(${JSON.stringify(path.join(directory, "log"))}, [command, ...rest].join(" ") + "\\n");
const directory = process.env.OPENCODE_CONFIG_DIR;
const own = directory ? Object.assign({}, ...["opencode.json", "opencode.jsonc"].map((name) => JSON.parse(readFileSync(directory + "/" + name, "utf8")))) : null;
const config = (apiKey) => JSON.stringify(own ?? { provider: { gateway: { options: { apiKey } } } });
if (command === "--version") console.log("1.19.6");
else if (command === "debug") console.log(config("***"));
else if (command === "models") console.log("gateway/proof");
else if (command === "run") console.log(own.provider.gateway.options.apiKey);
else if (command === "serve") {
  const { OPENCODE_SERVER_USERNAME: user, OPENCODE_SERVER_PASSWORD: password } = process.env;
  const server = createServer((request, response) => {
    const known = password?.length > 20 && request.headers.authorization === "Basic " + Buffer.from(user + ":" + password).toString("base64");
    response.writeHead(known && request.url === "/config" ? 200 : 401).end(known ? config(${served}) : "");
  });
  server.listen(0, "127.0.0.1", () => console.log("opencode server listening on http://127.0.0.1:" + server.address().port));
}
`, { mode: 0o700 });
    await body({
      directory,
      log: () => readFile(path.join(directory, "log"), "utf8"),
      run: async () => {
        const result = await new OpenCodeCliRunner(bin, { workerEnv: { OPENCODE_CONFIG_DIR: "" } })
          .run({ cwd: directory, providerModel, prompt: "fixture", lean: true });
        assert.equal(result.exitCode, 0, result.stderr);
        return result.stdout.trim();
      }
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("a lean opencode 1 worker is given the operator's key though `debug config` masks it", async () => {
  await withOpenCode1(async ({ run, log }) => {
    assert.equal(await run(), "operator-key");
    const commands = await log();
    assert.match(commands, /^serve --hostname 127\.0\.0\.1 --port 0 --mdns=false$/m, "the server listens on this machine alone");
    assert.doesNotMatch(commands, /operator-key/);
  });
});

test("a lean opencode 1 worker is refused where opencode reports no key but the mask, or no configuration", async () => {
  await withOpenCode1(({ run }) => assert.rejects(run(), (error: unknown) => error instanceof LeanStartUnsupportedError &&
    /masks a credential/.test(error.message)), '"***"');
  await withOpenCode1(({ run }) => assert.rejects(run(), (error: unknown) => error instanceof LeanStartUnsupportedError &&
    /`opencode serve` started, but the request for \/config got no answer/.test(error.message)), "server.close() && process.exit(1)");
});

test("a lean profile that cannot keep a credential off disk is refused, and one that carries none is not", async () => {
  // Without a Linux /proc, as on macOS.
  const profile = await createOpenCodeLeanProfile(path.join(tmpdir(), "no-such-proc"));
  try {
    await profile.write({ permission: {} }, { $schema: "schema", provider: undefined, identities: {} });
    assert.deepEqual((await readdir(profile.directory)).sort(), ["opencode.json", "owner.json"]);
    await assert.rejects(profile.write({ permission: {} }, { provider: { gateway: { options: { apiKey: "fixture-key" } } } }),
      (error: unknown) => error instanceof LeanStartUnsupportedError && /leaving the key on disk/.test(error.message));
    for (const file of await readdir(profile.directory)) {
      assert.doesNotMatch(await readFile(path.join(profile.directory, file), "utf8").catch(() => ""), /fixture-key/, file);
    }
  } finally {
    await profile.close();
  }
  await assert.rejects(access(profile.directory), { code: "ENOENT" });
});

for (const [ending, statement] of [
  ["is killed", 'process.kill(process.pid, "SIGKILL");'],
  ["exits without clearing up", "process.exit(1);"],
  ["is refused by its own error", 'throw new Error("unhandled");']
] as const) {
  test(`a launcher that ${ending} leaves no credential in its lean profile`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-left-key-"));
    try {
      // Both releases' own readings, reduced to what a profile is made of.
      const answers = {
        serve: '{"provider":{"gateway":{"options":{"apiKey":"fixture-key"}}}}',
        api: '[{"type":"document","path":"/o","info":{"providers":{"gateway":{"settings":{"apiKey":"fixture-key"}}},"identities":{"own":{"key":"fixture-key"}}}}]',
        agents: '[{"id":"build","mode":"primary","hidden":false,"permissions":[]}]'
      };
      const launcher = promisify(execFile)(process.execPath, ["--input-type=module", "--eval", `
        import { readFileSync, writeFileSync } from "node:fs";
        const { prepareOpenCode1Launch } = await import(process.argv[1]);
        const { prepareOpenCode2Launch } = await import(process.argv[2]);
        const answers = ${JSON.stringify(answers)};
        const request = {
          env: {}, lean: true, strip: [], providerModel: "gateway/proof", cwd: "/work", serve: async () => ({ stdout: answers.serve }),
          run: async (args, env) => ({ stdout: args.includes("models") ? "gateway/proof" : args.includes("agents") ? answers.agents
            : args.includes("api") ? env.OPENCODE_CONFIG_DIR ? '[{"type":"document","info":{"policies":[{"action":"skill.use","resource":"*","effect":"deny"}]}}]' : answers.api : "{}" })
        };
        const read = [];
        for (const prepare of [prepareOpenCode1Launch, prepareOpenCode2Launch]) {
          const { env } = await prepare(request);
          read.push(readFileSync(env.OPENCODE_CONFIG_DIR + "/opencode.jsonc", "utf8"));
        }
        writeFileSync(process.argv[3], JSON.stringify(read.map((text) => text.includes("fixture-key"))));
        ${statement}
      `, new URL("../../src/opencode-launch-config.js", import.meta.url).href,
      new URL("../../src/opencode-2-launch-config.js", import.meta.url).href, path.join(root, "read")],
      { timeout: 10_000, env: { ...process.env, TMPDIR: root } });
      await assert.rejects(launcher);
      assert.equal(await readFile(path.join(root, "read"), "utf8"), "[true,true]", "opencode reads the key while its launcher lives");
      const profiles = (await readdir(root)).filter((name) => name.startsWith("ensemble-opencode-lean-"));
      assert.equal(profiles.length, 2);
      for (const profile of profiles) {
        for (const file of await readdir(path.join(root, profile))) {
          assert.doesNotMatch(await readFile(path.join(root, profile, file), "utf8").catch(() => ""), /fixture-key/, file);
        }
        await access(path.join(root, profile, "opencode.json"));
        await assert.rejects(access(path.join(root, profile, "opencode.jsonc")), { code: "ENOENT" });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("a later opencode dispatch reclaims a killed launcher's lean profile and keeps live profiles", async (t) => {
  if (await readProcessStartTicks("/proc", process.pid) === null) {
    t.skip("requires process ownership evidence from /proc");
    return;
  }
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-reclaim-"));
  const savedTemp = process.env.TMPDIR;
  process.env.TMPDIR = root;
  try {
    const savedProfilePath = path.join(root, "profile-path");
    const moduleUrl = new URL("../../src/opencode-launch-config.js", import.meta.url).href;
    await assert.rejects(promisify(execFile)(process.execPath, ["--input-type=module", "--eval", `
      import { writeFile } from "node:fs/promises";
      const { prepareOpenCode1Launch } = await import(process.argv[1]);
      const launch = await prepareOpenCode1Launch({
        env: {}, lean: true, strip: [], providerModel: "gateway/proof", cwd: "/work",
        serve: async () => ({ stdout: '{"provider":{"gateway":{"options":{"apiKey":"fixture-key"}}}}' }),
        run: async (args) => ({ stdout: args[0] === "models" ? "gateway/proof" : "{}" })
      });
      await writeFile(process.argv[2], launch.env.OPENCODE_CONFIG);
      process.kill(process.pid, "SIGKILL");
    `, moduleUrl, savedProfilePath], { timeout: 10_000 }), { signal: "SIGKILL" });

    const abandonedConfig = await readFile(savedProfilePath, "utf8");
    await access(abandonedConfig);
    const live = await prepareOpenCode1Launch({
      env: {}, lean: true, strip: [], providerModel, cwd: "/work", serve: async () => ({ stdout: "{}" }),
      run: async (args) => args[0] === "models" ? { stdout: providerModel } : output({})
    });
    // This may be another launcher between directory creation and its owner write.
    const unknownOwner = await mkdtemp(path.join(root, "ensemble-opencode-lean-"));
    const bin = path.join(root, "opencode");
    await writeFile(bin, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    try {
      const result = await new OpenCodeCliRunner(bin).run({ cwd: root, providerModel, prompt: "fixture" });
      assert.equal(result.exitCode, 0);
      await assert.rejects(access(path.dirname(abandonedConfig)), { code: "ENOENT" });
      await access(live.env.OPENCODE_CONFIG!);
      await access(unknownOwner);
    } finally {
      await live.close?.();
    }
  } finally {
    if (savedTemp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTemp;
    await rm(root, { recursive: true, force: true });
  }
});

test("the opencode sweep requires the sticky bit in a writable root and skips unsafe entries", async (t) => {
  const ticks = await readProcessStartTicks("/proc", process.pid);
  if (ticks === null) {
    t.skip("requires process ownership evidence from /proc");
    return;
  }
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-sweep-"));
  try {
    const owner = JSON.stringify({ pid: process.pid, start_ticks: `${ticks}0`, host: hostname() });
    const elsewhere = path.join(root, "other-owner.json");
    await writeFile(elsewhere, owner);
    const linked = await mkdtemp(path.join(root, "ensemble-opencode-lean-"));
    await symlink(elsewhere, path.join(linked, "owner.json"));
    const pipe = await mkdtemp(path.join(root, "ensemble-opencode-lean-"));
    await promisify(execFile)("mkfifo", [path.join(pipe, "owner.json")]);
    const writable = await mkdtemp(path.join(root, "ensemble-opencode-lean-"));
    await writeFile(path.join(writable, "owner.json"), owner);
    await chmod(writable, 0o777);
    const ordinary = await mkdtemp(path.join(root, "ensemble-opencode-lean-"));
    await writeFile(path.join(ordinary, "owner.json"), owner);

    const moduleUrl = new URL("../../src/opencode-lean-profile.js", import.meta.url).href;
    const sweep = () => promisify(execFile)(process.execPath, ["--input-type=module", "--eval", `
      const { sweepAbandonedOpenCodeProfiles } = await import(process.argv[1]);
      await sweepAbandonedOpenCodeProfiles();
    `, moduleUrl], { timeout: 5_000, env: { ...process.env, TMPDIR: root } });

    await chmod(root, 0o0777);
    await sweep();
    await access(ordinary);

    await chmod(root, 0o1777);
    await sweep();
    await assert.rejects(access(ordinary), { code: "ENOENT" });
    for (const directory of [linked, pipe, writable]) await access(directory);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
