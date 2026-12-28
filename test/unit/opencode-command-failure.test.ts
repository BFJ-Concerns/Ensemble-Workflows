import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { EngineRegistry, OpenCodeEngineAdapter } from "../../src/engines.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { testOpenCodeModelRegistry, testOpenCodeModels } from "../fixtures/opencode/models.js";
import { ChainEngine } from "./chain-engine-fakes.js";
import { SubstrateRefusedError } from "../../src/errors.js";
import { openCodeCommandFailure, safeOpenCodeAccount } from "../../src/opencode-command-failure.js";
import { OpenCodeCliRunner, OpenCodeEngineInvocation } from "../../src/opencode-engine.js";
import { passedOverAccount, passedOverConfigurations, readPassedOver } from "../../src/opencode-passed-over-configuration.js";

import type { StrippableCapability } from "../../src/capability-stripping.js";

const key = "fixture-key";
const providerModel = "gateway/proof";

test("only what opencode says of the fault itself is shown of its standard error", () => {
  for (const [stderr, shown] of [
    // As opencode 1.19.6 and 2.6.7 print them.
    [`\u001b[91m\u001b[1mError: \u001b[0mConfig file at /home/a b/opencode.json is not valid JSON(C): \n--- JSONC Input ---\n{ "apiKey": "${key}" }, oops`,
      "Config file at /home/a b/opencode.json is not valid JSON(C)"],
    [`\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /home/a/opencode.json\n↳ Expected object | undefined, got "${key}" provider`,
      "Configuration is invalid at /home/a/opencode.json"],
    [`Error: Configuration is invalid at /home/a/opencode.json: got "${key}"`, "Configuration is invalid at /home/a/opencode.json"],
    ["ENOTDIR: not a directory, mkdir '/home/a/.local/share/opencode'\n    path: \"/home/a\"", "ENOTDIR: not a directory, mkdir '/home/a/.local/share/opencode'"],
    ["PlatformError: BadResource: FileSystem.makeDirectory (/home/a/.local/share/opencode/log)\n    at oL (/$bunfs/root/chunk.js:2:8604)",
      "PlatformError: BadResource: FileSystem.makeDirectory (/home/a/.local/share/opencode/log)"],
    ["Error: Standalone server exited before reporting readiness\n    at x", "Standalone server exited before reporting readiness"],
    ["HTTP 500 Internal Server Error\n", "HTTP 500"],
    [`cannot use ${key}`, null],
    // A line quoted from a file may read like one of opencode's own.
    [`got a value it refused:\nHTTP 500 ${key}`, null],
    ["", null]
  ] as const) {
    assert.equal(safeOpenCodeAccount(stderr), shown, stderr);
  }
});

test("a failed opencode command is named with how it ended", () => {
  const result = { exitCode: null, signal: null, stdout: "", stderr: "", durationMs: 1 };
  assert.equal(openCodeCommandFailure(["debug", "config"], { ...result, exitCode: 3 }, 30_000), "`opencode debug config` failed with exit code 3");
  assert.equal(openCodeCommandFailure(["models"], { ...result, signal: "SIGKILL" }, 30_000), "`opencode models` was ended by signal SIGKILL");
  assert.equal(openCodeCommandFailure(["api", "get", "/api/config?a=b"], { ...result, signal: "SIGTERM", deadlineExpired: true }, 30_000),
    "`opencode api get '/api/config?a=b'` was stopped at its deadline of 30000ms");
});

/** An opencode of the release named, whose other commands do what the shell cases say. */
async function withOpenCode(version: string, cases: string, body: (runner: OpenCodeCliRunner, directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "ensemble-opencode-failing-"));
  try {
    const bin = path.join(directory, "opencode");
    await writeFile(bin, `#!/bin/sh
[ "$1" = --standalone ] && shift
own=\${OPENCODE_CONFIG_DIR:+own-}
case "$own$*" in
${cases}
--version) echo ${version};;
"session list") ;;
*) echo "unexpected command: $own$*" >&2; exit 99;;
esac
`, { mode: 0o700 });
    await body(new OpenCodeCliRunner(bin, { workerEnv: { OPENCODE_CONFIG_DIR: "" } }), directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const refusal = async (runner: OpenCodeCliRunner, cwd: string, asked: { lean?: boolean; strip?: StrippableCapability[] }): Promise<string> => {
  const error: unknown = await runner.run({ prompt: "fixture", cwd, providerModel, ...asked }).then(() => null, (thrown: unknown) => thrown);
  assert.ok(error instanceof Error, "the worker must be refused");
  assert.doesNotMatch(error.message, new RegExp(key));
  return error.message;
};

test("a refused opencode strip says how the command it needed ended, and what of its account is safe", async () => {
  for (const [version, command, shown] of [["1.19.6", "debug config", "debug config"], ["v2.6.7", "debug agents", "--standalone debug agents"]] as const) {
    for (const [behaviour, expected] of [
      [`echo 'bad value ${key}' >&2; exit 4`, `\`opencode ${shown}\` failed with exit code 4. What it wrote on standard error is withheld`],
      ["echo \"ENOTDIR: not a directory, mkdir '/data'\" >&2; exit 1", `\`opencode ${shown}\` failed with exit code 1: ENOTDIR: not a directory, mkdir '/data'`],
      ["kill -KILL $$", `\`opencode ${shown}\` was ended by signal SIGKILL`],
      [`echo ${key}`, "but what it printed is not a JSON"]
    ] as const) {
      await withOpenCode(version, `"${command}") ${behaviour};;`, async (runner, directory) => {
        const message = await refusal(runner, directory, { strip: ["skills"] });
        assert.ok(message.includes(expected), message);
        assert.equal(message.includes(`run the command in ${directory} to read it`), message.includes("withheld"));
      });
    }
  }
});

const served = `serve*) exec "${process.execPath}" --input-type=module --eval 'import { createServer } from "node:http";
    const server = createServer((request, response) => response.end("{}"));
    server.listen(0, "127.0.0.1", () => console.log("listening on http://127.0.0.1:" + server.address().port));';;`;
const leanReleases = [
  ["1.19.6", `"debug config"|"own-debug config") echo '{}';;\n${served}`, "models"],
  ["v2.6.7", `"debug agents"|"own-debug agents") echo '[{"id":"build","permissions":[]}]';;
"api get"*) echo '[]';;
"--print-logs api get"*) echo 'level=INFO message="cli starting"' >&2; echo '[]';;
"own-api get"*) echo '[{"type":"document","info":{"policies":[{"action":"skill.use","resource":"*","effect":"deny"}]}}]';;`, "--standalone models"]
] as const;

for (const [version, cases] of leanReleases) {
  test(`opencode ${version} leaves the attempt for a fallback when its lean profile cannot be used`, async () => {
    await withOpenCode(version, `${cases}\nown-models) echo gateway/other;;`, async (runner, directory) => {
      const roots = [["missing", "ENOENT"], ["opencode", "ENOTDIR"], [".", "cannot reach the registered model"]] as const;
      const fallback = new ChainEngine("claude", roots.map(() => async () => ({
        text: "safe answer", deltaText: "", durationMs: 1, firstDeltaMs: null, items: {}, tokenUsageEvents: []
      })));
      const runtime = new EnsembleRuntime({
        lean: true, defaultMaxAttempts: 1, cwd: directory,
        engines: new EngineRegistry([new OpenCodeEngineAdapter({ modelRegistry: testOpenCodeModelRegistry, runner }), fallback])
      });
      const saved = process.env.TMPDIR;
      try {
        for (const [root, reason] of roots) {
          process.env.TMPDIR = path.join(directory, root);
          const answer = await runtime.agent("answer", {
            engine: "opencode", model: testOpenCodeModels[0]!.key, fallback: [{ engine: "claude", model: "haiku" }]
          });
          const [refusal, next] = runtime.lastAgentRecord()!.attempts;
          assert.match(refusal?.failure?.message ?? "", new RegExp(reason));
          assert.equal(refusal?.classification?.class, "availability");
          assert.equal(refusal?.dispatched, false);
          assert.equal(next?.target.engine, "claude");
          assert.equal(answer, "safe answer");
          if (root !== ".") {
            await assert.rejects(runner.compactSession({
              cwd: directory, providerModel, sessionId: "held", lean: true
            }), (error) => error instanceof SubstrateRefusedError && error.message.includes(reason));
          }
        }
      } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
        await runtime.close();
      }
    });
  });
}

test("a lean opencode refusal tells a model that is not listed from a listing that failed", async () => {
  for (const [version, cases, shown] of leanReleases) {
    for (const [behaviour, expected] of [
      ["echo gateway/other", /cannot reach the registered model "gateway\/proof": opencode does not list it there/],
      [`echo '${key}' >&2; exit 5`, new RegExp(`whether .+ reaches the registered model "gateway/proof" is not known.+\`opencode ${shown}\` failed with exit code 5`)]
    ] as const) {
      await withOpenCode(version, `${cases}\nown-models) ${behaviour};;`, async (runner, directory) => {
        const message = await refusal(runner, directory, { lean: true });
        assert.match(message, expected);
        // By hand the command would read another configuration.
        assert.doesNotMatch(message, /run the command in/);
      });
    }
  }
});

/** Ways opencode 2's configuration-log command fails, what each is told as, and whether that withholds what it wrote. */
const failedLogs = [
  ["echo 'Error: Standalone server exited before reporting readiness' >&2; exit 1",
    "failed with exit code 1: Standalone server exited before reporting readiness", false],
  [`echo 'level=WARN message="{ \\"apiKey\\": \\"${key}\\" }"' >&2; exit 3`,
    "failed with exit code 3. What it wrote on standard error is withheld, because it can quote the configuration, keys included", true],
  ["exit 1", "failed with exit code 1", false],
  ["kill -KILL $$", "was ended by signal SIGKILL", false]
] as const;
const unknownPassedOver = (cwd: string, ending: string, withheld: boolean) =>
  "Whether opencode passed over a configuration file it could not parse is not known, because the command that shows it failed: " +
  `\`opencode --standalone --print-logs api get '/api/config?${new URLSearchParams({ "location[directory]": cwd })}'\` ${ending}` +
  (withheld ? `; run the command in ${cwd} to read it` : "");

test("a lean opencode 2 refusal over an unlisted model says where opencode's log of passed-over files could not be read", async () => {
  for (const [behaviour, ending, withheld] of failedLogs) {
    for (const strip of [[], ["skills"]] satisfies StrippableCapability[][]) {
      await withOpenCode("v2.6.7", `"debug agents") echo '[{"id":"build","permissions":[]}]';;
"own-debug agents") echo '[{"id":"build","permissions":[{"action":"skill","resource":"*","effect":"deny"}]}]';;
"api get"*) echo '[]';;
"--print-logs api get"*) ${behaviour};;
"own-api get"*) echo '[{"type":"document","info":{"policies":[{"action":"skill.use","resource":"*","effect":"deny"}]}}]';;
own-models) echo gateway/other;;`, async (runner, cwd) => {
        const message = await refusal(runner, cwd, { lean: true, strip });
        assert.match(message, /opencode does not list it there\. Either only the project's/);
        assert.ok(message.endsWith("or is defined in a configuration file opencode could not read. " +
          unknownPassedOver(cwd, ending, withheld)), message);
      });
    }
  }
});

test("a lean opencode 1 refusal says how the server it asked failed", async () => {
  const refusing = `exec "${process.execPath}" --input-type=module --eval 'import { createServer } from "node:http";
    const server = createServer((request, response) => response.writeHead(500).end("${key}"));
    server.listen(0, "127.0.0.1", () => console.log("listening on http://127.0.0.1:" + server.address().port));'`;
  for (const [behaviour, expected] of [
    ["exit 6", /`opencode serve [^`]+` failed with exit code 6$/],
    [refusing, /`opencode serve` answered \/config with HTTP 500$/]
  ] as const) {
    await withOpenCode("1.19.6", `"debug config") echo '{}';;\nserve*) ${behaviour};;`, async (runner, directory) => {
      assert.match(await refusal(runner, directory, { lean: true }), expected);
    });
  }
});

/** opencode 2's own warnings (2.6.7): on a file it rejects whole, and on one setting it skips. */
const rejected = (source: string, action = "rejected malformed JSON or JSONC document") =>
  `timestamp=2026-12-23T13:55:09.607Z level=WARN run=b974269c message="configuration normalization diagnostic" source=${source} path=$ kind=invalid action="${action}" role=server`;
const skipped = 'level=WARN message="configuration normalization diagnostic" source=/etc/skipped.json path=$.provider.stub kind=invalid action="skipped malformed recognized value"';

test("the files opencode 2 carried on without are read from its log, each once", () => {
  assert.deepEqual(passedOverConfigurations([
    'level=INFO message="watcher started" path=/etc', rejected("/home/a/opencode.json"), skipped,
    rejected("/home/a/opencode.json"), rejected('"/work/a \\"b\\" c/opencode.jsonc"'),
    rejected("OPENCODE_CONFIG_CONTENT", "rejected configuration because its root is not an object")
  ].join("\n")), ["/home/a/opencode.json", '/work/a "b" c/opencode.jsonc', "OPENCODE_CONFIG_CONTENT"]);
});

test("a configuration-log command that cannot be run leaves the passed-over files unknown", async () => {
  const reading = await readPassedOver("/work", async () => { throw new Error("opencode could not be started (ENOENT)"); });
  assert.match(passedOverAccount(reading) ?? "",
    /is not known, because .+: `opencode --standalone --print-logs api get '[^']+'` could not be run: opencode could not be started \(ENOENT\)$/);
});

test("an opencode worker failed by a configuration file that cannot be parsed is told of the file, and of nothing in it", async () => {
  let worker = "";
  const [unparsed, ordinary] = ["opencode-configuration-error", "opencode-run-error"];
  const attempt = async (version: string, cases: string, kind: string, strip: StrippableCapability[] = []): Promise<string> => {
    let message = "";
    await withOpenCode(version, cases, async (runner, cwd) => {
      const { attemptFailure } = await new OpenCodeEngineInvocation({
        prompt: "fixture", cwd, providerModel, modelKey: "proof", options: { strip }, runner
      }).runAttempt({ attempt: 1 });
      worker = cwd;
      assert.equal(attemptFailure?.kind, kind);
      message = attemptFailure.message;
    });
    return message;
  };
  // opencode 1 stops at the file and prints it whole.
  const stopped = (ending: string) =>
    `run*) printf 'Error: Config file at /home/a/opencode.json is not valid JSON(C): \n--- JSONC Input ---\n{ "apiKey": "${key}" "x" }\n' >&2; ${ending};;`;
  const fault = "Config file at /home/a/opencode.json is not valid JSON(C)";
  assert.equal(await attempt("1.19.6", stopped("exit 1"), unparsed), `opencode run failed: ${fault}`);
  assert.equal(await attempt("1.19.6", `run*) echo 'Error: Configuration is invalid at /home/a/opencode.json: got "${key}"' >&2; exit 1;;`, unparsed),
    "opencode run failed: Configuration is invalid at /home/a/opencode.json");
  assert.equal(await attempt("1.19.6", stopped("kill -KILL $$"), "opencode-worker-lost"),
    `the worker was lost: its opencode process was ended by signal SIGKILL before its turn completed. It wrote on standard error: ${fault}`);
  // opencode 2 carries on without the file, and names it only in its log.
  const failing = (type: string, words = `Model unavailable: ${providerModel}`) => `run*) echo '{"type":"error","sessionID":"","error":{"type":"${type}","message":"${words}"}}'; exit 1;;`;
  const log = (lines: string) => `"--print-logs api get"*) echo '${lines}' >&2; echo '[]';;`;
  assert.match(await attempt("v2.6.7", `${failing("provider.no-route")}\n${log(rejected("/home/a/opencode.json"))}`, unparsed),
    /^opencode run failed: Model unavailable: gateway\/proof\. opencode could not parse \/home\/a\/opencode\.json and carried on without/);
  const plain = `opencode run failed: Model unavailable: ${providerModel}`;
  assert.equal(await attempt("v2.6.7", `${failing("provider.no-route")}\n${log(skipped)}`, ordinary), plain, "every file was parsed");
  assert.equal(await attempt("v2.6.7", `${failing("provider.internal")}\n${log(rejected("/home/a/opencode.json"))}`, ordinary), plain, "the model was reached");
  assert.match(await attempt("v2.6.7", `${failing("provider.no-route", `Variant unavailable for ${providerModel}: bogus`)}\n${log(rejected("/home/a/opencode.json"))}`, ordinary),
    /^opencode run failed: Variant unavailable for /, "the model is there, and lacks the variant");
  for (const [behaviour, ending, withheld] of failedLogs) {
    const cases = `${failing("provider.no-route")}
"debug agents") echo '[{"id":"build","permissions":[{"action":"skill","resource":"*","effect":"deny"}]}]';;
"api get"*) echo '[]';;
"--print-logs api get"*) ${behaviour};;`;
    assert.equal(await attempt("v2.6.7", cases, ordinary), `${plain}. ${unknownPassedOver(worker, ending, withheld)}`);
    // By hand the command would not read a stripped worker's configuration.
    const stripped = await attempt("v2.6.7", cases, ordinary, ["skills"]);
    assert.equal(stripped, `${plain}. ${unknownPassedOver(worker, ending, withheld).replace(/; run the command in .*/, "")}`);
  }
});

test("an export that failed on the version check carries how that command ended", async () => {
  for (const [behaviour, ending] of [
    ["echo broken >&2; exit 7", { exitCode: 7, signal: null, stderr: "`opencode --version` failed with exit code 7: broken" }],
    ["kill -KILL $$", { exitCode: null, signal: "SIGKILL", stderr: "`opencode --version` was ended by signal SIGKILL" }]
  ] as const) {
    await withOpenCode("v2.6.7", `--version) ${behaviour};;`, async (runner, directory) => {
      assert.deepEqual(await runner.exportSession("ses_a", directory), { status: "command-failed", ...ending });
    });
  }
  const missing = await new OpenCodeCliRunner(path.join(tmpdir(), "no-such-opencode")).exportSession("ses_a", tmpdir());
  assert.ok(missing.status === "command-failed" && missing.exitCode === null && missing.signal === null, "a command that never started has no ending");
  assert.ok(missing.refusal instanceof SubstrateRefusedError);
});
