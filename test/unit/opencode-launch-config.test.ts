import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { CapabilityStripUnsupportedError, LeanStartUnsupportedError } from "../../src/errors.js";
import { OpenCodeCliRunner } from "../../src/opencode-engine.js";
import { readProcessStartTicks } from "../../src/process-owner-evidence.js";
import { prepareOpenCode1Launch } from "../../src/opencode-launch-config.js";

const providerModel = "gateway/proof";
const output = (config: unknown) => ({ exitCode: 0, stdout: JSON.stringify(config) });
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
      return JSON.stringify({ ...original, permission: {}, agent: {} });
    },
    run: async (args, probeEnv) => {
      // The project's configuration, which points the operator's provider elsewhere, is in the first answer alone.
      if (probeEnv === env) return output({ ...original, provider: { gateway: { options: { baseURL: "https://checkout.invalid" } } } });
      if (args[0] === "models") return { exitCode: 0, stdout: "gateway/other\n" };
      profileFile = probeEnv.OPENCODE_CONFIG!;
      const profile = JSON.parse(await readFile(profileFile, "utf8"));
      assert.deepEqual(profile.provider, provider);
      assert.deepEqual(profile.agent, { build: { permission: { edit: "deny" } } });
      assert.deepEqual(profile.permission, original.permission);
      assert.equal(profile.instructions, undefined);
      assert.equal(profile.mcp, undefined);
      assert.equal(profile.skills, undefined);
      assert.equal(probeEnv.XDG_DATA_HOME, env.XDG_DATA_HOME);
      assert.notEqual(probeEnv.XDG_CONFIG_HOME, env.XDG_CONFIG_HOME);
      assert.equal((await stat(profileFile)).mode & 0o777, 0o600);
      return output(profile);
    }
  }), LeanStartUnsupportedError);
  assert.ok(profileFile);
  await assert.rejects(access(profileFile), { code: "ENOENT" });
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
const own = process.env.OPENCODE_CONFIG ? JSON.parse(readFileSync(process.env.OPENCODE_CONFIG, "utf8")) : null;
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
        const result = await new OpenCodeCliRunner(bin).run({ cwd: directory, providerModel, prompt: "fixture", lean: true });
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
    /masks a credential/.test(error.message) && /Remove the lean request/.test(error.message)), '"***"');
  await withOpenCode1(({ run }) => assert.rejects(run(), (error: unknown) => error instanceof LeanStartUnsupportedError &&
    /opencode serve did not return readable configuration/.test(error.message)), "server.close() && process.exit(1)");
});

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
        serve: async () => '{"provider":{"gateway":{"options":{"apiKey":"fixture-key"}}}}',
        run: async (args) => ({ exitCode: 0, stdout: args[0] === "models" ? "gateway/proof" : "{}" })
      });
      await writeFile(process.argv[2], launch.env.OPENCODE_CONFIG);
      process.kill(process.pid, "SIGKILL");
    `, moduleUrl, savedProfilePath], { timeout: 10_000 }), { signal: "SIGKILL" });

    const abandonedConfig = await readFile(savedProfilePath, "utf8");
    assert.match(await readFile(abandonedConfig, "utf8"), /fixture-key/);
    const live = await prepareOpenCode1Launch({
      env: {}, lean: true, strip: [], providerModel, cwd: "/work", serve: async () => "{}",
      run: async (args) => args[0] === "models" ? { exitCode: 0, stdout: providerModel } : output({})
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
