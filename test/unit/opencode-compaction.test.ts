import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { OpenCodeCliRunner } from "../../src/opencode-engine.js";

import type { JsonObject } from "../../src/types.js";

type Release = 1 | 2;
interface Command { args: string[]; config: JsonObject; disabled: string | null; request?: string; body?: JsonObject; system?: string[] }

const OWN_PROMPT = "opencode's own summary instructions";
const PROMPT = "Keep the plan's \"open\" questions, {env:HOME}, {file:notes.md} and ${this}.\n- every file changed";

/**
 * An opencode as far as compaction meets it: it lists its models' limits and
 * its summary agent's prompt, shows its configuration (the operator's own
 * files, `configured`, under what is injected), serves, and logs what each
 * command was started with. Release 1 expands the injected text's references
 * before it parses it. Release 2 loads the plugins of its configuration when
 * it writes a summary, unless `pluginsRefused`.
 */
const OPENCODE = `
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
const { release, limits, injected, configured, pluginsRefused, answers } = JSON.parse(readFileSync(new URL("setup.json", import.meta.url), "utf8"));
const args = process.argv.slice(2);
const command = args.filter((arg) => arg !== "--standalone").join(" ");
const content = process.env.OPENCODE_CONFIG_CONTENT ?? "{}";
const expanded = release === 1 ? content.replace(/\\{env:([^}]+)\\}/g, (_, name) => process.env[name] ?? "") : content;
const config = (() => { try { return JSON.parse(expanded); } catch { return {}; } })();
const documents = [{ type: "directory", path: "/operator" }, { type: "document", path: "/operator/opencode.json", info: configured }, { type: "document", info: injected }];
const log = (more) => appendFileSync(new URL("log", import.meta.url), JSON.stringify({ args, config, disabled: process.env.OPENCODE_DISABLE_AUTOCOMPACT ?? null, ...more }) + "\\n");
const summarise = async () => {
  const system = [${JSON.stringify(OWN_PROMPT)}];
  if (release === 1) system[0] = config.agent?.compaction?.prompt ?? system[0];
  else if (!pluginsRefused) for (const directory of config.plugins ?? []) {
    const { main } = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
    const plugin = (await import(path.join(directory, main))).default;
    await plugin.setup({ session: { hook: async (name, hook) => {
      if (name !== "compaction") return;
      const request = { system: [] };
      await hook(request);
      system.push(...request.system.map(({ text }) => text));
    } } });
  }
  return system;
};
if (command === "--version") console.log(release === 1 ? "1.19.6" : "opencode v2.6.7");
else if (command === "models gateway --verbose") {
  log();
  console.log("gateway/other\\n" + JSON.stringify({ limit: { context: 1, output: 1 } }, null, 2) + "\\ngateway/pro/of\\n" + JSON.stringify({ id: "pro/of", limit: limits }, null, 2));
} else if (command === "debug agent compaction") console.log(JSON.stringify({ name: "compaction", prompt: ${JSON.stringify(OWN_PROMPT)} }));
else if (command === "debug config") console.log(JSON.stringify({ ...configured, ...config }));
else if (command.startsWith("api get /api/config")) console.log(JSON.stringify(documents));
else if (command.startsWith("run ")) log({ system: await summarise() });
else if (command.startsWith("serve ")) {
  const authorised = "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_SERVER_PASSWORD).toString("base64");
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    if (request.headers.authorization !== authorised) { response.writeHead(401).end(); return; }
    const url = new URL(request.url, "http://opencode");
    const compacts = /summarize$|wait$/.test(url.pathname);
    log({ request: request.method + " " + url.pathname, ...(text === "" ? {} : { body: JSON.parse(text) }), ...(compacts ? { system: await summarise() } : {}) });
    const status = answers?.[url.pathname] ?? 200;
    response.writeHead(status, { "content-type": "application/json" });
    response.end(url.pathname === "/api/model" ? JSON.stringify({ data: [{ id: "pro/of", providerID: "gateway", limit: limits }] })
      : url.pathname === "/api/config" ? JSON.stringify(documents) : "true");
  });
  server.listen(0, "127.0.0.1", () => console.log("opencode server listening on http://127.0.0.1:" + server.address().port));
}
`;

interface Setup { limits?: JsonObject | null; injected?: JsonObject; configured?: JsonObject; pluginsRefused?: boolean; answers?: Record<string, number> }

async function withOpenCode(
  release: Release, setup: Setup, body: (opencode: { runner: OpenCodeCliRunner; directory: string; logged: () => Promise<Command[]> }) => Promise<void>
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-compaction-"));
  try {
    const bin = path.join(directory, "opencode");
    await writeFile(path.join(directory, "opencode.mjs"), OPENCODE);
    await writeFile(bin, `#!/bin/sh\nexec '${process.execPath}' '${directory}/opencode.mjs' "$@"\n`, { mode: 0o700 });
    await writeFile(path.join(directory, "setup.json"), JSON.stringify({ release, limits: { context: 200_000, output: 32_000 }, injected: {}, configured: {}, ...setup }));
    await body({
      directory, runner: new OpenCodeCliRunner(bin),
      logged: async () => (await readFile(path.join(directory, "log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Command)
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Sets variables of the launching shell's for one test. */
async function withVariables(variables: Record<string, string>, body: () => Promise<void>): Promise<void> {
  const before = Object.keys(variables).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, variables);
  try { await body(); } finally {
    for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}

const providerModel = "gateway/pro/of";
const object = (value: unknown): JsonObject => (value ?? {}) as JsonObject;

/** How full a context opencode lets get under `config`, by the arithmetic of opencode 1.19.6 and 2.6.6. */
function compactsAt(release: Release, config: JsonObject, limits: { context: number; output: number; input?: number }): number {
  const compaction = object(config.compaction);
  const providers = object(release === 1 ? config.provider : config.providers);
  const set = object(object(object(object(providers.gateway).models)["pro/of"]).limit) as typeof limits;
  const { context, output, input } = { ...limits, ...set };
  if (release === 1) {
    const reply = Math.min(output, 32_000);
    return input === undefined ? context - reply : input - ((compaction.reserved as number | undefined) ?? Math.min(20_000, reply));
  }
  const limit = Math.min(input ?? Infinity, context);
  const buffer = compaction.buffer as number | string | undefined;
  if (typeof buffer === "string") return limit - limit * Number(buffer.replace("%", "")) / 100;
  return limit - (buffer ?? Math.max(limit * 0.15, 16_000));
}

for (const release of [1, 2] as const) {
  test(`an opencode ${release} worker compacts at the threshold it is given, or as before where its model allows less`, async () => {
    await withVariables({ OPENCODE_DISABLE_AUTOCOMPACT: "1" }, async () => {
      const reserve = release === 1 ? "reserved" : "buffer";
      const models: Array<{ limits: Parameters<typeof compactsAt>[2]; compaction?: JsonObject }> = [
        { limits: { context: 200_000, output: 32_000 } },
        { limits: { context: 400_000, output: 128_000 } },
        { limits: { context: 200_000, output: 32_000, input: 160_000 } },
        { limits: { context: 200_000, output: 8_000, input: 160_000 } },
        { limits: { context: 200_000, output: 32_000, input: 160_000 }, compaction: { [reserve]: 5_000 } },
        { limits: { context: 200_000, output: 32_000, input: 160_000 }, compaction: { [reserve]: release === 1 ? 38_000 : "24%" } }
      ];
      await Promise.all(models.map(async ({ limits, compaction }) => {
        const configured: JsonObject = compaction === undefined ? {} : { compaction };
        const byItself = compactsAt(release, configured, limits);
        /** Where the worker compacts, its launch's settings over the operator's own. */
        const under = ({ config }: Command) => compactsAt(release, { ...config, compaction: { ...compaction, ...object(config.compaction) } }, limits);
        await withOpenCode(release, { limits, configured }, async ({ runner, directory, logged }) => {
          const run = (atTokens?: number) => runner.run({
            prompt: "one", cwd: directory, providerModel, ...(atTokens === undefined ? {} : { compaction: { atTokens } })
          });
          for (const atTokens of [50_000, byItself - 1_000, byItself + 1_000, 500_000]) {
            assert.equal((await run(atTokens)).compactionUnapplied, undefined);
          }
          await run();
          const [low, high, past, beyond, unset] = (await logged()).filter(({ args }) => args[0] === "run") as [Command, Command, Command, Command, Command];
          assert.deepEqual([low, high, past, beyond].map(under), [50_000, byItself - 1_000, byItself, byItself],
            `a threshold never puts compaction off: ${JSON.stringify({ limits, compaction })}`);
          for (const { config, disabled } of [low, high, past, beyond]) {
            assert.equal(object(config.compaction).auto, true);
            if (release === 1) assert.equal(disabled, null, "opencode 1 takes the switch over its configuration");
          }
          assert.deepEqual([unset.config, unset.disabled], [{}, "1"], "a worker that sets nothing is launched as it was");
        });
      }));
    });
  });

  test(`an opencode ${release} worker's compaction settings join the configuration the operator injects`, async () => {
    const own = release === 1
      ? { provider: { gateway: { models: { "pro/of": { name: "Proof" } } } }, agent: { build: { prompt: "the operator's" } } }
      : { providers: { gateway: { models: { "pro/of": { name: "Proof" } } } }, plugins: ["/operator/plugin"] };
    await withVariables({ OPENCODE_CONFIG_CONTENT: JSON.stringify(own) }, async () => {
      await withOpenCode(release, { injected: own, pluginsRefused: true }, async ({ runner, directory, logged }) => {
        await runner.run({ prompt: "one", cwd: directory, providerModel, compaction: { atTokens: 50_000, prompt: PROMPT } });
        const { config } = (await logged()).find(({ args }) => args[0] === "run")!;
        const model = object(object(object(object(release === 1 ? config.provider : config.providers).gateway).models)["pro/of"]);
        assert.equal(model.name, "Proof");
        assert.equal(compactsAt(release, config, { context: 200_000, output: 32_000 }), 50_000);
        if (release === 1) assert.deepEqual(object(config.agent).build, { prompt: "the operator's" });
        else assert.equal((config.plugins as string[])[0], "/operator/plugin");
      });
    });
  });

  test(`an opencode ${release} session is compacted to the worker's prompt and the focus asked for, and nothing is left behind`, async () => {
    await withOpenCode(release, {}, async ({ runner, directory, logged }) => {
      const scratch = await mkdtemp(path.join(directory, "tmp-"));
      const compact = (focus?: string, prompt?: string) => runner.compactSession({
        sessionId: "ses_a", cwd: directory, providerModel, ...(focus === undefined ? {} : { focus }), ...(prompt === undefined ? {} : { compaction: { prompt } })
      });
      await withVariables({ TMPDIR: scratch }, async () => {
        for (const outcome of [await compact("the plan", PROMPT), await compact("the plan"), await compact(undefined, PROMPT), await compact()]) {
          assert.equal(outcome.failure, null);
          assert.notEqual(outcome.compactionInstructed, false);
        }
        assert.deepEqual(await readdir(scratch), []);
      });
      const requests = (await logged()).filter(({ request }) => request?.startsWith("POST "));
      if (release === 1) {
        assert.deepEqual([requests[0]?.request, requests[0]?.body], ["POST /session/ses_a/summarize", { providerID: "gateway", modelID: "pro/of" }]);
      } else {
        assert.deepEqual(requests.slice(0, 2).map(({ request }) => request), ["POST /api/session/ses_a/compact", "POST /api/experimental/session/ses_a/wait"]);
      }
      const given = requests.flatMap(({ system }) => system === undefined ? [] : [system.join("\n")]);
      // opencode expands a reference it reads in its configuration, so a literal one has to be hidden from it there.
      assert.deepEqual(given.map((text) => [text.includes(PROMPT), text.includes("the plan\n") || text.endsWith("the plan"), text.includes(OWN_PROMPT)]), [
        [true, true, release === 2], [false, true, true], [true, false, release === 2], [false, false, true]
      ]);
    });
  });
}

test("a prompt's own braces reach opencode 1 as they are written, not as references for it to expand", async () => {
  await withOpenCode(1, {}, async ({ runner, directory }) => {
    const bin = path.join(directory, "opencode");
    await writeFile(bin, `#!/bin/sh
[ "$1" = --version ] && { echo 1.19.6; exit 0; }
printf %s "$OPENCODE_CONFIG_CONTENT" > '${directory}/content'
`);
    await runner.run({ prompt: "one", cwd: directory, providerModel, compaction: { prompt: PROMPT } });
    const content = await readFile(path.join(directory, "content"), "utf8");
    assert.doesNotMatch(content, /\{(env|file):/);
    assert.equal(object(object((JSON.parse(content) as JsonObject).agent).compaction).prompt, PROMPT);
  });
});

test("what opencode could not be given of a worker's compaction settings is told with the reason", async () => {
  for (const [release, setup] of [[1, { limits: null }], [2, { limits: null }], [2, { answers: { "/api/model": 503 } }], [2, { answers: { "/api/config": 503 } }]] as const) {
    await withOpenCode(release, setup, async ({ runner, directory, logged }) => {
      const { compactionUnapplied } = await runner.run({ prompt: "one", cwd: directory, providerModel, compaction: { atTokens: 50_000, prompt: PROMPT } });
      assert.deepEqual(Object.keys(compactionUnapplied ?? {}), ["atTokens"]);
      const { config, system } = (await logged()).find(({ args }) => args.includes("run"))!;
      assert.deepEqual([config.provider, config.providers], [undefined, undefined], "the model keeps its own limits");
      assert.ok(system!.some((text) => text.includes(PROMPT)), "the prompt is applied without it");
    });
  }
  await withOpenCode(2, { pluginsRefused: true }, async ({ runner, directory }) => {
    const compacted = await runner.compactSession({ sessionId: "ses_a", cwd: directory, providerModel, compaction: { prompt: PROMPT } });
    assert.deepEqual([compacted.failure, compacted.compactionInstructed], [null, false]);
  });
});

test("an opencode 1 worker keeps a configuration that parses only once its references are expanded, and is said to go without its settings", async () => {
  await withVariables({ RESERVED: "10000", OPENCODE_CONFIG_CONTENT: '{"compaction":{"reserved":{env:RESERVED}}}' }, async () => {
    await withOpenCode(1, {}, async ({ runner, directory, logged }) => {
      const compaction = { atTokens: 50_000, prompt: PROMPT };
      const { compactionUnapplied } = await runner.run({ prompt: "one", cwd: directory, providerModel, compaction });
      assert.deepEqual(Object.keys(compactionUnapplied ?? {}), ["atTokens", "prompt"]);
      assert.deepEqual((await logged()).at(-1)!.config, { compaction: { reserved: 10_000 } });
      const compact = (focus?: string) => runner.compactSession({ sessionId: "ses_a", cwd: directory, providerModel, compaction, ...(focus === undefined ? {} : { focus }) });
      const bare = await compact();
      assert.deepEqual([bare.failure, Object.keys(bare.compactionUnapplied ?? {})], [null, ["prompt"]]);
      const focused = await compact("the plan");
      assert.match(focused.failure ?? "", /focus could not be given.*OPENCODE_CONFIG_CONTENT/);
      assert.deepEqual(Object.keys(focused.compactionUnapplied ?? {}).sort(), ["focus", "prompt"]);
    });
  });
});

test("a compaction opencode's server refuses is a failure that says so", async () => {
  for (const [release, refused] of [[1, "/session/ses_a/summarize"], [2, "/api/session/ses_a/compact"], [2, "/api/experimental/session/ses_a/wait"]] as const) {
    await withOpenCode(release, { answers: { [refused]: 503 } }, async ({ runner, directory }) => {
      const { failure, deadlineExpired, turnLeftOpen } = await runner.compactSession({ sessionId: "ses_a", cwd: directory, providerModel });
      assert.equal(turnLeftOpen === true, refused.endsWith("/wait"), "only an accepted request can be left running");
      assert.match(failure ?? "", new RegExp(`${refused} with HTTP 503`));
      assert.equal(deadlineExpired, false);
    });
  }
});
