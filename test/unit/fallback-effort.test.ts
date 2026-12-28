import assert from "node:assert/strict";
import test from "node:test";

import { DispatchRemap } from "../../src/dispatch-remap.js";
import { EngineRegistry, OpenCodeEngineAdapter } from "../../src/engines.js";
import { InvalidAgentOptionValueError, SubstrateRefusedError } from "../../src/errors.js";
import { createOpenCodeModelRegistry } from "../../src/opencode-model-registry.js";
import { EnsembleRuntime } from "../../src/runtime.js";
import { runWorkflowScript } from "../../src/script-runner.js";
import { ChainEngine, claudeRefusal } from "./chain-engine-fakes.js";

import type { EffortPolicy, EngineEffortReport } from "../../src/effort-resolution.js";
import type { EngineAttemptResult, EngineTurnOptions, EngineWorkerSession } from "../../src/engines.js";
import type { FallbackMap } from "../../src/fallback-source.js";
import type { NamedTargetBinding } from "../../src/named-targets.js";
import type { RunRecordWriter, RuntimeAgentRecord } from "../../src/run-record.js";
import type { AgentOptions, FallbackTarget, RuntimeEvent } from "../../src/types.js";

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
  return { runtime, claude, codex, agy, variants, ...observed(runtime) };
}

/** One engine that answers, behind an opencode with no allowance left. */
function answering(engine: "claude" | "codex" | "agy" | "zcode", { bindings, map }: Pick<Scene, "bindings" | "map">) {
  const answers = new ListingEngine(engine, [answer("done")]);
  const spent = new ListingEngine("opencode", [notStarted]);
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([answers, spent]), defaultMaxAttempts: 1,
    ...(map === undefined ? {} : { machineFallback: { chains: map, source: "machine.json" } }),
    ...(bindings === undefined ? {} : { namedTargets: { bindings, source: "machine.json" } })
  });
  return { runtime, dispatched: () => answers.dispatches.map(({ effort }) => effort), ...observed(runtime) };
}

/** What a run says of itself: its agent records as they are written, and its events. */
function observed(runtime: EnsembleRuntime) {
  const records: RuntimeAgentRecord[] = [];
  runtime.setRunRecorder({
    recordAttemptStart: async () => {}, recordAttemptEnd: async () => {},
    recordAgent: async (record: RuntimeAgentRecord) => { records.push(structuredClone(record)); }
  } as unknown as RunRecordWriter);
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => { events.push(event); });
  return { records, paramsOf: (method: string) => events.filter((event) => event.method === method).map(({ params }) => params) };
}

const opencode = (model: string, effort?: string): FallbackTarget => ({ engine: "opencode", model, ...(effort === undefined ? {} : { effort }) });
const ceiling: EffortPolicy = { source: "machine.json", section: { opencode: { ceiling: "high" }, agy: { ceiling: "high" } } };
const unhonoured = (record: RuntimeAgentRecord | null | undefined): unknown[] =>
  (record?.unhonouredOptions ?? []).map(({ option, requested, entry, engine, model }) => ({ option, requested, entry, engine, model }));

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
      const notices = paramsOf("dispatch/optionUnhonoured");
      if (variant !== undefined) assert.deepEqual(notices, []);
      else {
        assert.deepEqual(notices, [{ agentId: 1, label: null, ...records.at(-1)?.unhonouredOptions?.[0] }]);
        assert.deepEqual(unhonoured(records.at(-1)), [{ option: "effort", requested: effort, entry: 0, engine: "opencode", model }]);
        assert.equal(records.at(-1)?.effort, effort, "the record keeps what the call asked for");
        assert.equal(records.at(-1)?.attempts.at(-1)?.effortResolution, null);
      }
    } finally { await runtime.close(); }
  }
});

test("an entry that names an effort its model does not take answers at the model's default", async () => {
  for (const [model, effort] of [["plain", "low"], ["plain", "think"], ["levelled", "think"]] as const) {
    const { runtime, variants, records } = scene({ claude: [overloaded] });
    try {
      assert.equal(await runtime.agent("go", { engine: "claude", fallback: [opencode(model, effort)] }), "from opencode");
      assert.deepEqual(variants, [undefined]);
      assert.deepEqual(unhonoured(records.at(-1)), [{ option: "effort", requested: effort, entry: 0, engine: "opencode", model }]);
    } finally { await runtime.close(); }
  }
});

test("an effort name an engine has no use for is dropped wherever it was given, and the worker answers at the model's default", async () => {
  const models = { claude: "opus", codex: "gpt-6-luna", agy: "plain", zcode: "z/glm" };
  for (const [engine, model] of Object.entries(models) as Array<[keyof typeof models, string]>) {
    const target = { engine, model, effort: "thinking" };
    const own = { option: "effort", requested: "thinking", entry: -1, engine, model };
    const chained = { ...own, entry: 0 };
    const doer: Record<string, NamedTargetBinding> = { doer: { engine, model } };
    const runs: Array<{ via: string; bindings?: Record<string, NamedTargetBinding>; map?: FallbackMap; expected: typeof own; ask: (runtime: EnsembleRuntime) => Promise<unknown> }> = [
      { via: "a call", expected: own, ask: (runtime) => runtime.agent("go", target) },
      { via: "a session", expected: own, ask: (runtime) => runtime.createWorkerSession(target).send("go") },
      { via: "defaults", expected: own, ask: async (runtime) => (await runWorkflowScript({ filename: "w.js", runtime, log: () => {},
        source: `export const meta = { name: "w" };\nexport const defaults = ${JSON.stringify({ [engine]: { model, effort: "thinking" } })};\nreturn await agent("go", { engine: "${engine}" });` })) },
      { via: "a named target", bindings: doer, expected: own, ask: async (runtime) => (await runWorkflowScript({ filename: "w.js", runtime, log: () => {},
        source: 'export const meta = { name: "w" };\nreturn await agent("go", { target: "doer", effort: "thinking" });' })) },
      { via: "a chain entry", expected: chained, ask: (runtime) => runtime.agent("go", { engine: "opencode", model: "raw", fallback: [target] }) },
      { via: "an entry naming a target", bindings: doer, expected: chained,
        ask: (runtime) => runtime.agent("go", { engine: "opencode", model: "raw", fallback: [{ target: "doer", effort: "thinking" }] }) },
      { via: "the machine's chain", map: { opencode: [target] }, expected: chained, ask: (runtime) => runtime.agent("go", { engine: "opencode", model: "raw" }) }
    ];
    for (const { via, expected, ask, ...machine } of runs) {
      const { runtime, records, paramsOf, dispatched } = answering(engine, machine);
      try {
        await ask(runtime);
        assert.deepEqual(dispatched(), [undefined], `${engine}, ${via}`);
        assert.equal(records.at(-1)?.status, "complete", `${engine}, ${via}`);
        assert.deepEqual(unhonoured(records.at(-1)), [expected], `${engine}, ${via}`);
        assert.equal(paramsOf("dispatch/optionUnhonoured").length, 1, `${engine}, ${via}`);
      } finally { await runtime.close(); }
    }
  }
});

test("an effort name that cannot be compared with the machine's bound is refused on the engine the bound names", async () => {
  const { runtime, codex } = scene({ codex: [answer("unwanted")], effortPolicy: { source: "machine.json", section: { codex: { ceiling: "high" } } } });
  try {
    await assert.rejects(runtime.agent("go", { engine: "codex", model: "gpt-6-luna", effort: "thinking" }), InvalidAgentOptionValueError);
    assert.equal(codex.dispatches.length, 0);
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

test("an author's entry the machine's bounds rule out is left out of the chain, and the rest of the call goes on", async () => {
  const cases: Array<{ entry: FallbackTarget; effortPolicy: EffortPolicy; reason: RegExp }> = [
    { entry: opencode("plain", "low"), effortPolicy: ceiling, reason: /declares no served variants/ },
    { entry: opencode("plain"), effortPolicy: ceiling, reason: /declares no served variants/ },
    { entry: opencode("levelled", "think"), effortPolicy: ceiling, reason: /explicit canonical level/ },
    { entry: { engine: "codex", model: "gpt-6.1-sol" }, effortPolicy: { source: "machine.json", section: { "codex:gpt-6.1-sol": { ceiling: "minimal" } } }, reason: /"codex:gpt-6\.1-sol"/ }
  ];
  for (const { entry, effortPolicy, reason } of cases) {
    const { runtime, codex, records, paramsOf } = scene({ codex: [answer("one"), answer("two"), answer("three")], effortPolicy });
    const options = { engine: "codex", model: "gpt-6-luna", effort: "low" } as const;
    const fallback = (): FallbackTarget[] => [opencode("levelled", "high"), entry];
    const leftOut = (): void => {
      const [left, ...others] = records.at(-1)?.fallbackLeftOut ?? [];
      assert.deepEqual([left?.entry, left?.engine, others], [1, entry.engine, []]);
      assert.match(left?.reason ?? "", reason);
    };
    try {
      assert.equal(await runtime.agent("go", { ...options, fallback: fallback() }), "one");
      leftOut();
      assert.equal(await runtime.agent("again", { ...options, fallback: fallback() }), "two");
      assert.deepEqual(paramsOf("fallback/entryLeftOut").map(({ agentId }) => agentId), [1, 2], "each call's own chain is told of");
      const session = runtime.createWorkerSession({ ...options, fallback: fallback() });
      assert.equal(await session.send("go"), "three");
      leftOut();
      await session.close();
      assert.equal(runtime.lookupDispatch({ ...options, fallback: fallback() }).model, "gpt-6-luna");
      assert.equal(codex.dispatches.length, 3);
    } finally { await runtime.close(); }
  }
});

test("a defaults chain whose entry its model cannot take the effort of still runs the body", async () => {
  const { runtime, variants } = scene({ claude: [overloaded] });
  try {
    const { result } = await runWorkflowScript({
      filename: "chain.js", runtime, log: () => {},
      source: `export const meta = { name: "chain" };
        export const defaults = { claude: { fallback: [{ engine: "opencode", model: "plain", effort: "low" }] } };
        return await agent("go", { engine: "claude" });`
    });
    assert.equal(result, "from opencode");
    assert.deepEqual(variants, [undefined]);
  } finally { await runtime.close(); }
});

test("a machine chain's entry the machine's bounds rule out leaves the first target the attempts it would have had alone", async () => {
  const chain = [opencode("plain", "low")];
  for (const [source, options] of [
    [{ map: { claude: chain } }, { engine: "claude" }],
    [{ bindings: { doer: { engine: "claude", fallback: chain } } }, { target: "doer" }]
  ] as const) {
    const { runtime, claude, records, paramsOf } = scene({ ...source, effortPolicy: ceiling, claude: [overloaded, answer("second try"), answer("again")] });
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
    effortPolicy: ceiling, map: { claude: [opencode("plain", "low"), { engine: "codex", model: "gpt-6-luna" }] } });
  try {
    assert.equal(await runtime.agent("go", { engine: "claude", effort: "low" }), "from codex");
    assert.equal(records.at(-1)?.answeredBy?.entry, 1);
  } finally { await runtime.close(); }
});

test("an entry the machine's bounds rule out, as only its engine could say, is passed over for the one after it", async () => {
  for (const first of [overloaded, notStarted]) {
    const { runtime, records } = scene({ claude: [first], codex: [answer("from codex")], effortPolicy: ceiling });
    try {
      assert.equal(await runtime.agent("go", { engine: "claude", maxAttempts: 1,
        fallback: [{ engine: "agy", model: "plain", effort: "low" }, { engine: "codex", model: "gpt-6-luna" }] }), "from codex");
      assert.deepEqual(records.at(-1)?.attempts.map(({ chainDecision }) => chainDecision), ["advanced", "advanced", null]);
    } finally { await runtime.close(); }
  }
});

test("a last entry the machine's bounds rule out, as only its engine could say, settles the call as null once a worker has existed", async () => {
  const { runtime, records } = scene({ claude: [overloaded], effortPolicy: ceiling });
  try {
    assert.equal(await runtime.agent("go", { engine: "claude", fallback: [{ engine: "agy", model: "plain", effort: "low" }] }), null);
    assert.equal(records.at(-1)?.attempts.at(-1)?.chainDecision, "exhausted");
  } finally { await runtime.close(); }
});

test("an effort only its engine could refuse is dropped, and the worker answers at the model's default", async () => {
  const { runtime, agy, records } = scene({ agy: [answer("one"), answer("two")] });
  agy.report = { identity: "plain", levels: { high: "high" } };
  const refusing = agy.createInvocation.bind(agy);
  agy.createInvocation = (prompt, options) => options.effort === undefined ? refusing(prompt, options)
    : { runAttempt: async () => { throw new InvalidAgentOptionValueError("effort", options.effort, "a level the account has"); } };
  try {
    assert.equal(await runtime.agent("go", { engine: "agy", model: "plain", effort: "high", maxAttempts: 1 }), "one");
    const session = runtime.createWorkerSession({ engine: "agy", model: "plain", effort: "high", maxAttempts: 1 });
    assert.equal(await session.send("go"), "two");
    for (const record of new Map(records.map((record) => [record.id, record])).values()) {
      assert.deepEqual(unhonoured(record), [{ option: "effort", requested: "high", entry: -1, engine: "agy", model: "plain" }]);
      assert.equal(record.effort, "high");
      assert.equal(record.effortResolution, null);
      assert.equal(record.attempts.length, 1);
    }
    await session.close();
  } finally { await runtime.close(); }
});

test("options frozen by the script run at the model's default where the effort is dropped", async () => {
  const { runtime, codex } = scene({ codex: [answer("one"), answer("two")] });
  const options = Object.freeze({ engine: "codex", model: "gpt-6-luna", effort: "thinking" } as const);
  try {
    assert.equal(await runtime.agent("go", options), "one");
    const session = runtime.createWorkerSession(options);
    assert.equal(await session.send("go"), "two");
    assert.deepEqual(codex.dispatches.map(({ effort }) => effort), [undefined, undefined]);
    assert.deepEqual(unhonoured(runtime.lastAgentRecord()), [{ option: "effort", requested: "thinking", entry: -1, engine: "codex", model: "gpt-6-luna" }]);
  } finally { await runtime.close(); }
});

test("an opencode variant a remap carries to another engine is dropped, and the worker answers at the model's default", async () => {
  const codex = new ListingEngine("codex", [answer("from codex")]);
  const runtime = new EnsembleRuntime({
    engines: new EngineRegistry([codex]), defaultMaxAttempts: 1,
    dispatchRemap: new DispatchRemap(["opencode=codex:gpt-6-luna"])
  });
  try {
    assert.equal(await runtime.agent("go", { engine: "opencode", model: "raw", effort: "think" }), "from codex");
    assert.deepEqual(codex.dispatches.map(({ effort }) => effort), [undefined]);
    assert.deepEqual(unhonoured(runtime.lastAgentRecord()), [{ option: "effort", requested: "think", entry: -1, engine: "codex", model: "gpt-6-luna" }]);
  } finally { await runtime.close(); }
});

test("the call's own target runs at its model's default where the model does not take the call's effort, and is refused where the machine bounds it", async () => {
  const options = { engine: "opencode", model: "plain", effort: "low", fallback: [{ engine: "codex", model: "gpt-6-luna" }] };
  const unbounded = scene({ codex: [answer("unwanted")] });
  try {
    assert.equal(await unbounded.runtime.agent("go", structuredClone(options) as AgentOptions), "from opencode");
    assert.deepEqual(unbounded.variants, [undefined]);
    assert.deepEqual(unhonoured(unbounded.records.at(-1)), [{ option: "effort", requested: "low", entry: -1, engine: "opencode", model: "plain" }]);
  } finally { await unbounded.runtime.close(); }
  const bounded = scene({ codex: [answer("unwanted")], effortPolicy: ceiling });
  try {
    await assert.rejects(bounded.runtime.agent("go", structuredClone(options) as AgentOptions), InvalidAgentOptionValueError);
    assert.deepEqual([bounded.variants, bounded.codex.dispatches.length], [[], 0]);
  } finally { await bounded.runtime.close(); }
});
