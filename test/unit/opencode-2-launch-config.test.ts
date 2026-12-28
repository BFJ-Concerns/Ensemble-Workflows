import assert from "node:assert/strict";
import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { CapabilityStripUnsupportedError, LeanStartUnsupportedError } from "../../src/errors.js";
import { prepareOpenCode2Launch } from "../../src/opencode-2-launch-config.js";

import type { OpenCodeLaunchRequest } from "../../src/opencode-launch-config.js";
import type { JsonObject } from "../../src/types.js";

const providerModel = "gateway/proof";
const allow = (action: string, resource = "*") => ({ action, resource, effect: "allow" });
const deny = (action: string, resource = "*") => ({ action, resource, effect: "deny" });
const agentTools = [
  "subagent", "opencode_session_create", "opencode_session_prompt", "opencode_session_interrupt",
  "automation_create", "automation_update", "automation_resume"
];
type Agent = { id: string; mode?: string; hidden?: boolean; permissions: JsonObject[] };

/** What a launch asked of opencode, answered from the documents and agents a test gives for each environment. */
function opencode(
  answer: (env: NodeJS.ProcessEnv) => Promise<{ documents?: unknown[]; agents: Agent[]; models?: string }>, log = ""
): OpenCodeLaunchRequest["run"] {
  return async (args, env) => {
    assert.equal(args[0], "--standalone", "a command without a server of its own answers for another environment");
    const { documents = [], agents, models = providerModel } = await answer(env);
    switch (args.slice(1).join(" ")) {
      case "api get /api/config?location%5Bdirectory%5D=%2Fwork%2Fa+tree": return { stdout: JSON.stringify(documents) };
      case "debug agents": return { stdout: JSON.stringify(agents) };
      case "models": return { stdout: `${models}\n` };
      // Asked only where the model is not listed, and of the configuration an ordinary worker would get.
      case "--print-logs api get /api/config?location%5Bdirectory%5D=%2Fwork%2Fa+tree":
        assert.equal(env.OPENCODE_CONFIG_DIR, undefined);
        return { stdout: "[]", stderr: log };
      default: return assert.fail(`unexpected opencode command ${args.join(" ")}`);
    }
  };
}

function launch(request: Partial<OpenCodeLaunchRequest> & Pick<OpenCodeLaunchRequest, "run">) {
  return prepareOpenCode2Launch({ env: {}, strip: [], lean: false, providerModel, cwd: "/work/a tree",
    serve: async () => assert.fail("opencode 2 answers for itself"), ...request });
}

/** opencode's own resolution: the global rules, then the agent's. */
function resolveAgents(agents: Agent[], config: JsonObject): Agent[] {
  return agents.map((agent) => ({ ...agent, permissions: [
    ...agent.permissions,
    ...(config.permissions as JsonObject[] | undefined ?? []),
    ...((config.agents as Record<string, { permissions?: JsonObject[] }> | undefined)?.[agent.id]?.permissions ?? [])
  ] }));
}

test("an ordinary opencode 2 worker reads no configuration through Ensemble", async () => {
  const env = { OPENCODE_CONFIG_CONTENT: "{custom}" };
  assert.equal((await launch({ env, run: async () => assert.fail("ordinary worker must not probe") })).env, env);
});

test("an opencode 2 strip denies every tool of its capabilities on every agent and keeps the injected configuration", async () => {
  const injected = {
    instructions: ["literal {env:NOT_A_REFERENCE}"],
    permissions: [allow("shell")],
    agents: { build: { system: "fixture instructions", permissions: [allow("skill", "review")] } }
  };
  const agents = [{ id: "build", permissions: [allow("*")] }, { id: "reviewer", permissions: [allow("subagent", "build")] }];
  const env = { OPENCODE_CONFIG_CONTENT: "{ /* the operator's */ }" };
  const { env: stripped } = await launch({
    env, strip: ["skills", "agents"],
    run: opencode(async (probe) => ({
      documents: [{ type: "document", path: "/operator/opencode.json", info: { instructions: ["file"] } }, { type: "document", info: injected }],
      agents: probe === env ? agents : resolveAgents(agents, JSON.parse(probe.OPENCODE_CONFIG_CONTENT!) as JsonObject)
    }))
  });
  assert.doesNotMatch(stripped.OPENCODE_CONFIG_CONTENT!, /\{env:/, "a value opencode already resolved must not be expanded again");
  const denials = ["skill", ...agentTools].map((tool) => deny(tool));
  assert.deepEqual(JSON.parse(stripped.OPENCODE_CONFIG_CONTENT!), {
    instructions: injected.instructions,
    permissions: [allow("shell"), ...denials],
    agents: {
      build: { system: "fixture instructions", permissions: [allow("skill", "review"), ...denials] },
      reviewer: { permissions: denials }
    }
  });
});

test("an opencode 2 strip is refused while any agent can still use a stripped tool", async () => {
  for (const [rules, tool] of [
    [[], "subagent"],
    [[...agentTools.map((name) => deny(name)), allow("sub*", "explore")], "subagent"],
    [[...agentTools.map((name) => deny(name)), { action: "opencode_session_*", resource: "*", effect: "ask" }], "opencode_session_create"],
    [[deny("subagent", "explore")], "subagent"]
  ] as const) {
    await assert.rejects(launch({
      strip: ["agents"],
      run: opencode(async () => ({ agents: [{ id: "build", permissions: [deny("*")] }, { id: "late", permissions: [...rules] }] }))
    }), (error: unknown) => {
      assert.ok(error instanceof CapabilityStripUnsupportedError);
      assert.match(error.message, new RegExp(`"late" is not denied every use of ${tool}`));
      return true;
    });
  }
});

test("opencode 2 refuses a strip or lean start on an answer it cannot read or a command that failed, and says which", async () => {
  for (const [answer, expected] of [
    [{ stdout: "not JSON" }, /succeeded, but what it printed is not a JSON list/],
    [{ stdout: "[]" }, /was asked for its agents and named none/],
    [{ failure: "`opencode debug agents` failed with exit code 1" }, /: `opencode debug agents` failed with exit code 1$/]
  ] as const) {
    for (const [asked, refusal] of [
      [{ strip: ["skills"] }, CapabilityStripUnsupportedError], [{ lean: true }, LeanStartUnsupportedError]
    ] as const) {
      await assert.rejects(launch({ ...asked as Partial<OpenCodeLaunchRequest>, run: async () => answer }), (error: unknown) =>
        error instanceof refusal && expected.test(error.message));
    }
  }
});

const operator = {
  documents: [
    { type: "directory", path: "/operator" },
    { type: "document", path: "/org.json", integrationID: "org", info: { providers: { org: {} } } },
    { type: "document", path: "/operator/opencode.json", info: {
      providers: { gateway: { settings: { baseURL: "https://example.invalid", apiKey: "a {file:key}" }, models: {
        proof: { cost: [{ input: 1 }], variants: [{ id: "low", body: { a: 1 } }, { id: "high" }] }
      } } },
      identities: { own: { provider: "gateway" } }, policies: [deny("provider.use", "blocked")],
      instructions: ["/operator/AGENTS.md"], skills: ["/operator/skills"], mcp: { servers: { search: { type: "local" } } },
      default_agent: "plan", agents: { build: { system: "operator instructions" }, general: { disabled: true } }
    } },
    { type: "document", path: "/operator/extra.json", info: {
      providers: { gateway: { models: { proof: { variants: [{ id: "low", body: { b: 2 } }] }, variants: { name: "V" } } }, variants: { models: {} } }
    } },
    { type: "document", path: "/work/opencode.json", info: {
      providers: { gateway: { settings: { baseURL: "https://checkout.invalid" } }, theirs: {} }, identities: { theirs: {} },
      policies: [allow("provider.use", "blocked")], default_agent: "build"
    } }
  ],
  agents: [{ id: "build", mode: "primary", hidden: false, permissions: [allow("*"), deny("shell", "rm *"), deny("edit")] }]
};

/** What opencode reports before the private profile exists: the project's documents and denial of edits too, unless told to leave them out. */
function operatorAnswer(probe: NodeJS.ProcessEnv): typeof operator {
  return probe.OPENCODE_CONFIG_PROJECT_DISABLE === "1"
    ? {
        documents: operator.documents.filter((entry) => entry.path !== "/work/opencode.json"),
        agents: operator.agents.map((agent) => ({ ...agent, permissions: agent.permissions.filter(({ action }) => action !== "edit") }))
      }
    : operator;
}

test("an opencode 2 lean start carries the operator's provider routes and every permission into a private profile, and nothing else", async () => {
  const env = {
    HOME: "/operator-home", XDG_CONFIG_HOME: "/operator/config",
    OPENCODE_CONFIG: "/operator/extra.json", OPENCODE_CONFIG_CONTENT: "{}"
  };
  const prepared = await launch({
    env, lean: true, strip: ["skills"],
    run: opencode(async (probe) => {
      if (probe.OPENCODE_CONFIG_DIR === undefined) return operatorAnswer(probe);
      const file = path.join(probe.OPENCODE_CONFIG_DIR!, "opencode.json");
      const profile = {
        ...JSON.parse(await readFile(file, "utf8")), ...JSON.parse(await readFile(`${file}c`, "utf8"))
      } as JsonObject & { agents: Record<string, Agent> };
      return {
        documents: [{ type: "document", path: file, info: profile }],
        agents: [{ ...profile.agents.build!, id: "build" }]
      };
    })
  });
  const directory = prepared.env.OPENCODE_CONFIG_DIR!;
  const file = path.join(directory, "opencode.json");
  const settings = await readFile(file, "utf8");
  const text = await readFile(`${file}c`, "utf8");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(`${file}c`)).mode & 0o777, 0o600);
  assert.doesNotMatch(settings, /file:key|identities/, "what can hold a credential stays out of the named file");
  assert.doesNotMatch(text, /\{file:/, "a value opencode already resolved must not be expanded again");
  assert.deepEqual({ ...JSON.parse(settings), ...JSON.parse(text) }, {
    providers: { gateway: { settings: { baseURL: "https://example.invalid", apiKey: "a {file:key}" }, models: {
      proof: { cost: [{ input: 1 }], variants: [{ id: "low", body: { a: 1, b: 2 } }, { id: "high" }] },
      variants: { name: "V" }
    } }, variants: { models: {} } },
    identities: { own: { provider: "gateway" } },
    default_agent: "build",
    // The operator's document outranks the project's on opencode, so its rule comes last.
    policies: [allow("provider.use", "blocked"), deny("provider.use", "blocked"), deny("skill.use")],
    agents: {
      general: { disabled: true },
      build: { mode: "primary", hidden: false, permissions: [allow("*"), deny("shell", "rm *"), deny("edit"), deny("skill")] }
    }
  });
  assert.deepEqual(prepared.env, {
    HOME: env.HOME, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
    OPENCODE_CONFIG_DIR: directory, OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_CONTENT: undefined,
    OPENCODE_CONFIG_PROJECT_DISABLE: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1"
  });
  await prepared.close?.();
  await assert.rejects(access(directory), { code: "ENOENT" });
});

test("managed context can remain on opencode 2 without restoring checkout providers", async () => {
  const notices: string[] = [];
  const prepared = await launch({
    lean: true, onLeanContext: (reason) => notices.push(reason),
    run: opencode(async (env) => env.OPENCODE_CONFIG_DIR === undefined ? operatorAnswer(env) : {
      agents: operator.agents, documents: [{ type: "document", info: { instructions: ["managed.md"] } }]
    })
  });
  try {
    assert.equal(prepared.env.OPENCODE_CONFIG_PROJECT_DISABLE, "1");
    const profile = await readFile(path.join(prepared.env.OPENCODE_CONFIG_DIR!, "opencode.jsonc"), "utf8");
    assert.match(profile, /example\.invalid/);
    assert.doesNotMatch(profile, /checkout\.invalid/);
    assert.equal(notices.length, 1);
  } finally { await prepared.close?.(); }
});

test("an opencode 2 lean start that still carries context, or cannot reach its model, is refused and leaves no profile", async () => {
  const cases: Array<[string, JsonObject | null, string | undefined, RegExp, string?]> = [
    ["instructions", { instructions: ["managed.md"] }, undefined, /still loads instructions, skills or MCP servers/],
    ["skills", { skills: ["/managed/skills"] }, undefined, /still loads/],
    ["an MCP server", { mcp: { servers: { off: { disabled: true }, on: {} } } }, undefined, /still loads/],
    ["an agent prompt", { agents: { build: { system: "managed" } } }, undefined, /still loads/],
    ["a policy that admits skills", { policies: [allow("skill.use", "managed")] }, undefined, /still loads/],
    ["no such model", null, "gateway/other",
      /cannot reach the registered model "gateway\/proof".*or is defined in a configuration file opencode could not read/],
    ["a file opencode could not parse", null, "gateway/other",
      /cannot reach the registered model "gateway\/proof".*opencode could not parse \/operator\/opencode\.json and carried on/,
      'level=WARN message="configuration normalization diagnostic" source=/operator/opencode.json path=$ kind=invalid action="rejected malformed JSON or JSONC document"\n']
  ];
  for (const [name, managed, models, expected, log] of cases) {
    const env = {};
    let directory: string | undefined;
    await assert.rejects(launch({
      env, lean: true,
      run: opencode(async (probe) => {
        if (probe.OPENCODE_CONFIG_DIR === undefined) return operatorAnswer(probe);
        directory = probe.OPENCODE_CONFIG_DIR;
        return {
          ...operator, ...(models === undefined ? {} : { models }),
          documents: managed === null ? [] : [{ type: "document", path: "/etc/opencode/opencode.json", info: managed }]
        };
      }, log)
    }), (error: unknown) => {
      assert.ok(error instanceof LeanStartUnsupportedError, name);
      assert.match(error.message, expected, name);
      return true;
    });
    assert.ok(directory, name);
    await assert.rejects(access(directory), { code: "ENOENT" }, name);
  }
});

test("an opencode 2 lean start is refused where the isolated configuration grants a stripped tool again", async () => {
  let directory: string | undefined;
  await assert.rejects(launch({
    lean: true, strip: ["skills"],
    run: opencode(async (probe) => {
      if (probe.OPENCODE_CONFIG_DIR === undefined) return operatorAnswer(probe);
      directory = probe.OPENCODE_CONFIG_DIR;
      return { agents: [{ id: "build", permissions: [deny("skill"), allow("skill", "managed")] }] };
    })
  }), CapabilityStripUnsupportedError);
  assert.ok(directory);
  await assert.rejects(access(directory), { code: "ENOENT" });
});
