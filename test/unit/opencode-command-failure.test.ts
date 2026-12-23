import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { openCodeCommandFailure, safeOpenCodeAccount } from "../../src/opencode-command-failure.js";
import { OpenCodeCliRunner } from "../../src/opencode-engine.js";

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
      ["echo \"ENOTDIR: not a directory, mkdir '/data'\" >&2; exit 1", `\`opencode ${shown}\` failed with exit code 1: ENOTDIR: not a directory, mkdir '/data'.`],
      ["kill -KILL $$", `\`opencode ${shown}\` was ended by signal SIGKILL.`],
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

test("a lean opencode refusal tells a model that is not listed from a listing that failed", async () => {
  const served = `serve*) exec "${process.execPath}" --input-type=module --eval 'import { createServer } from "node:http";
    const server = createServer((request, response) => response.end("{}"));
    server.listen(0, "127.0.0.1", () => console.log("listening on http://127.0.0.1:" + server.address().port));';;`;
  const releases = [
    ["1.19.6", `"debug config"|"own-debug config") echo '{}';;\n${served}`, "models"],
    ["v2.6.7", `"debug agents"|"own-debug agents") echo '[{"id":"build","permissions":[]}]';;
"api get"*) echo '[]';;
"own-api get"*) echo '[{"type":"document","info":{"policies":[{"action":"skill.use","resource":"*","effect":"deny"}]}}]';;`, "--standalone models"]
  ] as const;
  for (const [version, cases, shown] of releases) {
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

test("a lean opencode 1 refusal says how the server it asked failed", async () => {
  const refusing = `exec "${process.execPath}" --input-type=module --eval 'import { createServer } from "node:http";
    const server = createServer((request, response) => response.writeHead(500).end("${key}"));
    server.listen(0, "127.0.0.1", () => console.log("listening on http://127.0.0.1:" + server.address().port));'`;
  for (const [behaviour, expected] of [
    ["exit 6", /`opencode serve [^`]+` failed with exit code 6\./],
    [refusing, /`opencode serve` answered \/config with HTTP 500\./]
  ] as const) {
    await withOpenCode("1.19.6", `"debug config") echo '{}';;\nserve*) ${behaviour};;`, async (runner, directory) => {
      assert.match(await refusal(runner, directory, { lean: true }), expected);
    });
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
});
