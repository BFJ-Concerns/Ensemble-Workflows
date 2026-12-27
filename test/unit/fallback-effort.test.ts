import assert from "node:assert/strict";
import test from "node:test";

import { EngineRegistry, OpenCodeEngineAdapter } from "../../src/engines.js";
import { FallbackTargetRejectedError, InvalidAgentOptionValueError, SubstrateRefusedError } from "../../src/errors.js";
import { createOpenCodeModelRegistry } from "../../src/opencode-model-registry.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { runWorkflowScript } from "../../src/script-runner.js";
import { ChainEngine, claudeRefusal } from "./chain-engine-fakes.js";

import type { EffortPolicy, EngineEffortReport } from "../../src/effort-resolution.js";
import type { EngineAttemptResult, EngineTurnOptions, EngineWorkerSession } from "../../src/engines.js";
import type { FallbackMap } from "../../src/fallback-source.js";
import type { NamedTargetBinding } from "../../src/named-targets.js";
import type { RunRecordWriter, RuntimeAgentRecord } from "../../src/run-record.js";
import type { FallbackTarget, RuntimeEvent } from "../../src/types.js";

type Step = () => Promise<EngineAttemptResult>;

const answer = (text: string): Step => async () =>
  ({ text, deltaText: text, durationMs: 1, firstDeltaMs: 1, items: {}, tokenUsageEvents: [] });
const overloaded = claudeRefusal(429, "rate_limit_error");
const notStarted: Step = async () => { throw new SubstrateRefusedError("no worker could be started"); };

/** An engine that, like agy, can say what a model serves only once it is asked, and refuses a level the model lacks. */
class ListingEngine extends ChainEngine {
  report: EngineEffortReport | null = null;

  async effortReport(): Promise<EngineEffortReport | null> {
    return this.report;
  }

  override createInvocation(prompt: string, options: EngineTurnOptions): ReturnType<ChainEngine["createInvocation"]> {
    const invocation = super.createInvocation(prompt, options);
    if (this.report?.levels !== null || options.effort === undefined) return invocation;
    return { runAttempt: async () => { throw new InvalidAgentOptionValueError("effort", options.effort, "absent"); } };
  }

  createSession(options: EngineTurnOptions): EngineWorkerSession {
    return { beginTurn: (prompt) => this.createInvocation(prompt, options), close: async () => {} };
  }
}

interface Scene {
  claude?: Step[];
  codex?: Step[];
  agy?: Step[];
  effortPolicy?: EffortPolicy;
  map?: FallbackMap;
  bindings?: Record<string, NamedTargetBinding>;
}

function scene(options: Scene) {
  const claude = new ListingEngine("claude", options.claude ?? []);
  const codex = new ListingEngine("codex", options.codex ?? []);
  const agy = new ListingEngine("agy", options.agy ?? []);
  agy.report = { identity: "plain", levels: null };
  const variants: Array<string | undefined> = [];
  const opencode = new OpenCodeEngineAdapter({
    modelRegistry: createOpenCodeModelRegistry([
      { key: "plain", variants: [] }, { key: "raw", variants: ["think"] }, { key: "levelled", variants: ["low", "high"] }
    ].map((model) => ({ ...model, provider: "p", providerModel: `p/${model.key}`, displayName: model.key, capabilities: { vision: false } }))),
    runner: {
      run: async ({ variant }) => {
        variants.push(variant);
        return { exitCode: 0, signal: null, durationMs: 1, stderr: "", stdout: JSON.stringify({ type: "text", part: { type: "text", text: "from opencode" } }) + "\n" };
      },
      subagentSessions: async () => ({ sessions: [] }),
      exportSession: async () => ({ status: "command-failed", exitCode: 1, signal: null, stderr: "no session" }),
      deleteSession: async () => null
    }
  });
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([claude, codex, agy, opencode]), defaultMaxAttempts: 3,
    ...(options.effortPolicy === undefined ? {} : { effortPolicy: options.effortPolicy }),
    ...(options.map === undefined ? {} : { machineFallback: { chains: options.map, source: "machine.json" } }),
    ...(options.bindings === undefined ? {} : { namedTargets: { bindings: options.bindings, source: "machine.json" } })
  });
  const records: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: async () => {}, recordAttemptEnd: async () => {},
    recordAgent: async (record: RuntimeAgentRecord) => { records.push(structuredClone(record)); }
  } as unknown as RunRecordWriter);
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => { events.push(event); });
  const paramsOf = (method: string) => events.filter((event) => event.method === method).map(({ params }) => params);
  return { runtime, claude, codex, agy, variants, records, paramsOf };
}

const opencode = (model: string, effort?: string): FallbackTarget => ({ engine: "opencode", model, ...(effort === undefined ? {} : { effort }) });
const ceiling: EffortPolicy = { source: "machine.json", section: { opencode: { ceiling: "high" } } };

test("an entry whose model has no level for the call's effort answers at its model's default", async () => {
  const cases = [
    { model: "plain", effort: "low", variant: undefined },
    { model: "raw", effort: "low", variant: undefined },
    { model: "levelled", effort: "medium", variant: "low" }
  ];
  for (const { model, effort, variant } of cases) {
    const { runtime, variants, records, paramsOf } = scene({ claude: [overloaded] });
    try {
      assert.equal(await runtime.agent("go", { engine: "claude", effort, fallback: [opencode(model)] }), "from opencode");
      assert.deepEqual(variants, [variant]);
      const notices = paramsOf("dispatch/effortNotCarried");
      if (variant !== undefined) assert.deepEqual(notices, []);
      else {
        assert.deepEqual(notices, [{ agentId: 1, label: null, entry: 0, engine: "opencode", model, effort }]);
        assert.equal(records.at(-1)?.effort, effort, "the record keeps what the call asked for");
        assert.equal(records.at(-1)?.attempts.at(-1)?.effortResolution, null);
      }
    } finally { await runtime.close(); }
  }
});

test("a raw variant another opencode entry lacks is not carried to it", async () => {
  const { runtime } = scene({});
  try {
    const target = { engine: "opencode", model: "raw", effort: "think" } as const;
    assert.equal(runtime.lookupDispatch({ ...target, fallback: [opencode("plain")] }).model, "raw");
    assert.throws(() => runtime.lookupDispatch({ ...target, fallback: [opencode("plain", "think")] }), /entry 0 \(opencode "plain"\)/);
  } finally { await runtime.close(); }
});

test("a session's creating turn moves to an entry whose model has no level for its effort", async () => {
  const { runtime, agy } = scene({ claude: [overloaded], agy: [answer("one"), answer("two")] });
  try {
    const session = runtime.createWorkerSession({ engine: "claude", effort: "low", fallback: [{ engine: "agy", model: "plain" }] });
    assert.equal(await session.send("first"), "one");
    assert.equal(await session.send("second"), "two");
    assert.deepEqual(agy.dispatches.map(({ effort }) => effort), [undefined, undefined]);
    await session.close();
  } finally { await runtime.close(); }
});

test("an author's entry that cannot run at its effort is refused before the first worker, naming the entry", async () => {
  const cases: Array<{ entry: FallbackTarget; effortPolicy?: EffortPolicy; reason: RegExp }> = [
    { entry: opencode("plain", "low"), reason: /declares no served variants/ },
    { entry: opencode("levelled", "think"), reason: /one of low \| high/ },
    { entry: opencode("plain"), effortPolicy: ceiling, reason: /declares no served variants/ },
    { entry: { engine: "codex", model: "gpt-6.1-sol" }, effortPolicy: { source: "machine.json", section: { "codex:gpt-6.1-sol": { ceiling: "minimal" } } }, reason: /"codex:gpt-6\.1-sol"/ }
  ];
  for (const { entry, effortPolicy, reason } of cases) {
    const { runtime, codex } = scene({ codex: [answer("unwanted")], ...(effortPolicy === undefined ? {} : { effortPolicy }) });
    const options = { engine: "codex", model: "gpt-6-luna", effort: "low", fallback: [opencode("levelled", "high"), entry] } as const;
    const refusal = (error: unknown): boolean => {
      assert.ok(error instanceof FallbackTargetRejectedError);
      assert.match(error.message, /entry 1 \(/);
      assert.match(error.message, reason);
      return true;
    };
    try {
      await assert.rejects(runtime.agent("go", { ...options, fallback: [...options.fallback] }), refusal);
      assert.throws(() => runtime.createWorkerSession({ ...options, fallback: [...options.fallback] }), refusal);
      assert.throws(() => runtime.lookupDispatch({ ...options, fallback: [...options.fallback] }), refusal);
      assert.equal(codex.dispatches.length, 0);
    } finally { await runtime.close(); }
  }
});

test("a defaults chain whose entry cannot run at its own effort fails before the body runs", async () => {
  const { runtime } = scene({});
  try {
    await assert.rejects(runWorkflowScript({
      filename: "chain.js", runtime, log: () => assert.fail("the body ran"),
      source: `export const meta = { name: "chain" };
        export const defaults = { claude: { fallback: [{ engine: "opencode", model: "plain", effort: "low" }] } };
        log("ran");`
    }), /defaults\.claude\.fallback: .*entry 0 \(opencode "plain"\)/);
  } finally { await runtime.close(); }
});

test("a machine chain's entry that cannot run leaves the first target the attempts it would have had alone", async () => {
  const chain = [opencode("plain", "low")];
  for (const [source, options] of [
    [{ map: { claude: chain } }, { engine: "claude" }],
    [{ bindings: { doer: { engine: "claude", fallback: chain } } }, { target: "doer" }]
  ] as const) {
    const { runtime, claude, records, paramsOf } = scene({ ...source, claude: [overloaded, answer("second try"), answer("again")] });
    try {
      assert.equal(await runtime.agent("go", { ...options, effort: "low" }), "second try");
      assert.equal(claude.dispatches.length, 1);
      const [left, ...others] = records.at(-1)?.fallbackLeftOut ?? [];
      assert.deepEqual(others, []);
      assert.deepEqual({ ...left, reason: "" }, { entry: 0, engine: "opencode", model: "plain", reason: "" });
      assert.match(left!.reason, /declares no served variants/);
      assert.equal(await runtime.agent("go", { ...options, effort: "low" }), "again");
      assert.equal(paramsOf("fallback/entryLeftOut").length, 1, "said once a run");
    } finally { await runtime.close(); }
  }
});

test("the entries after one left out keep their declared positions", async () => {
  const { runtime, records } = scene({ claude: [overloaded], codex: [answer("from codex")],
    map: { claude: [opencode("plain", "low"), { engine: "codex", model: "gpt-6-luna" }] } });
  try {
    assert.equal(await runtime.agent("go", { engine: "claude", effort: "low" }), "from codex");
    assert.equal(records.at(-1)?.answeredBy?.entry, 1);
  } finally { await runtime.close(); }
});

test("an entry only its engine could rule out is passed over for the one after it", async () => {
  for (const first of [overloaded, notStarted]) {
    const { runtime, agy, records } = scene({ claude: [first], codex: [answer("from codex")] });
    try {
      assert.equal(await runtime.agent("go", { engine: "claude", maxAttempts: 1,
        fallback: [{ engine: "agy", model: "plain", effort: "low" }, { engine: "codex", model: "gpt-6-luna" }] }), "from codex");
      assert.equal(agy.dispatches.length, 1);
      assert.deepEqual(records.at(-1)?.attempts.map(({ chainDecision }) => chainDecision), ["advanced", "advanced", null]);
    } finally { await runtime.close(); }
  }
});

test("a last entry only its engine could rule out settles the call as null once a worker has existed", async () => {
  const { runtime, records } = scene({ claude: [overloaded] });
  try {
    assert.equal(await runtime.agent("go", { engine: "claude", fallback: [{ engine: "agy", model: "plain", effort: "low" }] }), null);
    assert.equal(records.at(-1)?.attempts.at(-1)?.chainDecision, "exhausted");
  } finally { await runtime.close(); }
});

test("the call's own effort is refused by its own target, whatever its chain", async () => {
  const { runtime, codex } = scene({ codex: [answer("unwanted")] });
  try {
    await assert.rejects(runtime.agent("go", { engine: "opencode", model: "plain", effort: "low", fallback: [{ engine: "codex", model: "gpt-6-luna" }] }), InvalidAgentOptionValueError);
    assert.equal(codex.dispatches.length, 0);
  } finally { await runtime.close(); }
});
