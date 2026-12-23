import assert from "node:assert/strict";
import test from "node:test";

import { tokenUsageEventFromParams } from "../../src/budget.js";
import { attemptEnding, buildCostRollup, type RollupAgentView, type RollupAttemptView } from "../../src/cost-rollup.js";
import * as errors from "../../src/errors.js";
import * as resourcePreflight from "../../src/resource-preflight.js";
import { rollupViewOfArchivedRecord } from "../../src/run-record.js";

import type { TokenUsageEvent } from "../../src/types.js";

const usage: TokenUsageEvent = {
  threadId: "thread",
  turnId: "turn",
  last: { cachedInputTokens: 0, inputTokens: 10, outputTokens: 4, totalTokens: 14 },
  total: { cachedInputTokens: 0, inputTokens: 10, outputTokens: 4, totalTokens: 14 },
  raw: {}
};

/** The name of every error class raised before a worker spawns, read from the modules that declare them. */
const refusalClassNames = [...new Set([...Object.values(errors), ...Object.values(resourcePreflight)]
  .filter((value): value is typeof errors.PreSpawnAuthorError =>
    typeof value === "function" && (value === errors.PreSpawnAuthorError || value.prototype instanceof errors.PreSpawnAuthorError))
  .map((refusal) => refusal.name))];

function attempt(number: number, overrides: Partial<RollupAttemptView> = {}): RollupAttemptView {
  return {
    attempt: number,
    engine: "codex",
    resolvedModel: "gpt-6-luna",
    settled: true,
    failureKind: null,
    tokenUsageEvents: [usage],
    dispatched: true,
    unreadSubagents: [],
    ...overrides
  };
}

function agent(id: number, attempts: RollupAttemptView[], mayHaveUnlistedAttempt = false): RollupAgentView {
  return {
    id,
    engine: "codex",
    resolvedModel: attempts.findLast((a) => a.resolvedModel !== null)?.resolvedModel ?? null,
    attempts,
    mayHaveUnlistedAttempt
  };
}

test("provider costs need a usable amount and currency for every usage event", () => {
  const priced = { ...usage, raw: { cost: 0.25, currency: "USD" } };
  const costOf = (events: TokenUsageEvent[]) => buildCostRollup([
    agent(1, [attempt(1, { tokenUsageEvents: events })])
  ]).codex?.["gpt-6-luna"]?.cost;

  for (const raw of [
    {}, { cost: 0 }, { cost: 0.25, currency: null },
    { cost: 0.25, currency: "" }, { cost: 0.25, currency: "  " },
    { cost: -1, currency: "USD" }, { cost: Infinity, currency: "USD" },
    { cost: NaN, currency: "USD" }, { cost: "0.25", currency: "USD" }
  ]) {
    const unpriced = { ...usage, raw } as TokenUsageEvent;
    for (const events of [[unpriced], [priced, unpriced], [unpriced, priced]]) {
      assert.deepEqual(costOf(events), { unavailable: "no-provider-cost-reported" }, JSON.stringify(raw));
    }
  }
  assert.deepEqual(costOf([{ ...usage, raw: { cost: 0, currency: "USD" } }]), {
    amount: 0, currency: "USD", source: "provider-reported"
  });
  assert.deepEqual(costOf([priced, priced]), { amount: 0.5, currency: "USD", source: "provider-reported" });
  assert.deepEqual(costOf([priced, { ...usage, raw: { cost: 1, currency: "GBP" } }]), {
    unavailable: "unlike-currencies"
  });
  assert.deepEqual(costOf([priced, usage, { ...usage, raw: { cost: 1, currency: "GBP" } }]), {
    unavailable: "unlike-currencies"
  });
  assert.deepEqual(costOf(Array.from({ length: 2 }, () => ({ ...usage, raw: { cost: Number.MAX_VALUE, currency: "USD" } }))), {
    unavailable: "no-provider-cost-reported"
  });
});

test("a leaf whose every attempt reported its usage is a complete total", () => {
  const rollup = buildCostRollup([agent(1, [attempt(1)])]);
  const leaf = rollup.codex?.["gpt-6-luna"];
  assert.equal(leaf?.complete, true);
  assert.deepEqual(leaf?.unobserved, []);
  assert.equal("totalTokens" in (leaf?.tokens ?? {}), true);
});

test("a worker cut short beside a measured one on the same model leaves a lower bound naming it", () => {
  const rollup = buildCostRollup([
    agent(1, [attempt(1)]),
    agent(2, [attempt(1, { failureKind: "run-interrupted", tokenUsageEvents: [] })])
  ]);
  const leaf = rollup.codex?.["gpt-6-luna"];
  assert.equal(leaf?.complete, false);
  assert.deepEqual(leaf?.unobserved, [{ agent: 2, attempt: 1, reason: "worker-interrupted", measured: "none" }]);
  assert.deepEqual(leaf?.tokens, buildCostRollup([agent(1, [attempt(1)])]).codex?.["gpt-6-luna"]?.tokens);
});

test("an abandoned attempt books under the model it reported and marks what it measured", () => {
  const rollup = buildCostRollup([
    agent(1, [attempt(1, { settled: false, tokenUsageEvents: [] })])
  ]);
  assert.deepEqual(rollup.codex?.["gpt-6-luna"], {
    tokens: { unavailable: "record-unsettled" },
    cost: { unavailable: "no-provider-cost-reported" },
    complete: false,
    unobserved: [{ agent: 1, attempt: 1, reason: "record-unsettled", measured: "none" }]
  });
});

test("a leaf with no figures names the least certain way its attempts ended", () => {
  const engineSaidNone = attempt(1, { failureKind: "SomeEngineFailure", tokenUsageEvents: [] });
  const mixed = buildCostRollup([
    agent(1, [engineSaidNone]),
    agent(2, [attempt(1, { settled: false, tokenUsageEvents: [] })])
  ]).codex?.["gpt-6-luna"];
  assert.deepEqual(mixed?.tokens, { unavailable: "record-unsettled" });
  assert.deepEqual(mixed?.unobserved, [
    { agent: 1, attempt: 1, reason: "engine-reported-no-usage", measured: "none" },
    { agent: 2, attempt: 1, reason: "record-unsettled", measured: "none" }
  ]);

  assert.deepEqual(
    buildCostRollup([agent(1, [engineSaidNone])]).codex?.["gpt-6-luna"]?.tokens,
    { unavailable: "engine-reported-no-usage" }
  );

  const refused = attempt(1, { failureKind: "CodexSubstrateRefusedError", resolvedModel: null, tokenUsageEvents: [] });
  assert.deepEqual(buildCostRollup([agent(1, [refused])]).codex?.unresolved, {
    tokens: { unavailable: "substrate-never-started" },
    cost: { unavailable: "no-provider-cost-reported" },
    complete: true,
    unobserved: []
  });
});

test("all pre-worker refusal kinds book complete absence on every engine", () => {
  for (const engine of ["codex", "claude", "opencode", "agy", "zcode"] as const) {
    for (const failureKind of refusalClassNames) {
      const refused = attempt(1, { engine, failureKind, resolvedModel: null, tokenUsageEvents: [] });
      const allRefused = agent(1, [refused, { ...refused, attempt: 2 }]);
      assert.deepEqual(buildCostRollup([allRefused])[engine]?.unresolved, {
        tokens: { unavailable: "substrate-never-started" },
        cost: { unavailable: "no-provider-cost-reported" }, complete: true, unobserved: []
      }, `${engine}/${failureKind}`);
      // A refusal cannot turn an earlier worker's missing usage into
      // evidence that the whole leaf spent nothing.
      const ran = { ...refused, failureKind: "WorkerFailedError" };
      const mixed = agent(1, [ran, { ...refused, attempt: 2 }]);
      assert.deepEqual(buildCostRollup([mixed])[engine]?.unresolved?.unobserved, [
        { agent: 1, attempt: 1, reason: "engine-reported-no-usage", measured: "none" }
      ]);
    }
  }
});

test("a live retry with no served identity leaves earlier measured spend complete", () => {
  const rollup = buildCostRollup([agent(1, [
    attempt(1, { failureKind: "empty-output" }),
    attempt(2, { settled: false, resolvedModel: null, tokenUsageEvents: [] })
  ])]);
  assert.deepEqual(rollup.codex?.["gpt-6-luna"], buildCostRollup([agent(1, [attempt(1)])]).codex?.["gpt-6-luna"]);
  assert.deepEqual(rollup.codex?.unresolved, {
    tokens: { unavailable: "record-unsettled" },
    cost: { unavailable: "no-provider-cost-reported" },
    complete: false,
    unobserved: [{ agent: 1, attempt: 2, reason: "record-unsettled", measured: "none" }]
  });
});

test("an archived abandoned retry without its own identity books under unresolved", () => {
  const view = rollupViewOfArchivedRecord(archivedRecord("abandoned", [
    { ...archivedAttempt("failed"), resolved_model: "gpt-6-luna", token_usage_events: [usage] },
    { ...archivedAttempt("abandoned"), attempt: 2 }
  ], { ...sweepAbandonment, resolved_model: "gpt-6-luna" }));
  assert.notEqual(view, null);
  const rollup = buildCostRollup([view!]);
  assert.deepEqual(rollup.codex?.["gpt-6-luna"], buildCostRollup([agent(2, [attempt(1)])]).codex?.["gpt-6-luna"]);
  assert.deepEqual(rollup.codex?.unresolved?.unobserved, [
    { agent: 2, attempt: 2, reason: "record-unsettled", measured: "none" }
  ]);
});

test("a held turn with an explicit session identity keeps that model while unsettled", () => {
  const rollup = buildCostRollup([agent(1, [
    attempt(1, { failureKind: "empty-output" }),
    attempt(2, { settled: false, tokenUsageEvents: [] })
  ])]);
  assert.equal(rollup.codex?.unresolved, undefined);
  assert.deepEqual(rollup.codex?.["gpt-6-luna"]?.unobserved, [
    { agent: 1, attempt: 2, reason: "record-unsettled", measured: "none" }
  ]);
});

test("a settled same-engine attempt can still use its agent's known model", () => {
  const rollup = buildCostRollup([agent(1, [
    attempt(1, { resolvedModel: null }),
    attempt(2)
  ])]);
  assert.equal(rollup.codex?.unresolved, undefined);
  const leaf = rollup.codex?.["gpt-6-luna"];
  assert.equal(leaf?.complete, true);
  assert.equal(leaf?.tokens !== undefined && "totalTokens" in leaf.tokens ? leaf.tokens.totalTokens : null, 28);
});

test("a rejected Codex model cannot borrow a successful attempt's served identity", () => {
  for (const resolvedModel of [null, "rejected-model"]) {
    const rejected = attempt(1, { resolvedModel, failureKind: "model-not-found", tokenUsageEvents: [] });
    const successful = attempt(2);
    for (const attempts of [[rejected, successful], [successful, rejected]]) {
      const rollup = buildCostRollup([{ ...agent(1, attempts), resolvedModel: "gpt-6-luna" }]);
      assert.deepEqual(rollup.codex?.["gpt-6-luna"], buildCostRollup([agent(1, [successful])]).codex?.["gpt-6-luna"]);
      assert.equal(rollup.codex?.["rejected-model"], undefined);
      assert.deepEqual(rollup.codex?.unresolved?.unobserved, [
        { agent: 1, attempt: 1, reason: "engine-reported-no-usage", measured: "none" }
      ]);
    }
  }
  const archived = rollupViewOfArchivedRecord(archivedRecord("complete", [
    { ...archivedAttempt("failed"), failure: { kind: "model-not-found" }, resolved_model: "rejected-model" },
    { ...archivedAttempt("complete"), attempt: 2, resolved_model: "gpt-6-luna", token_usage_events: [usage] }
  ], { resolved_model: "gpt-6-luna" }));
  assert.notEqual(archived, null);
  assert.deepEqual(Object.keys(buildCostRollup([archived!]).codex ?? {}).sort(), ["gpt-6-luna", "unresolved"]);
});

test("only the attempt the run's close cut short reads interrupted; a refusal spent nothing", () => {
  const rollup = buildCostRollup([
    agent(1, [
      attempt(1, { failureKind: "CodexSubstrateRefusedError", resolvedModel: null, tokenUsageEvents: [] }),
      attempt(2, { failureKind: "SomeEngineFailure", tokenUsageEvents: [] }),
      attempt(3, { failureKind: "run-interrupted" })
    ])
  ]);
  assert.deepEqual(rollup.codex?.["gpt-6-luna"]?.unobserved, [
    { agent: 1, attempt: 2, reason: "engine-reported-no-usage", measured: "none" },
    { agent: 1, attempt: 3, reason: "worker-interrupted", measured: "partial" }
  ]);
});

test("an attempt that settled before the run ended keeps its spend complete, whatever the agent's status", () => {
  // The witness: the run was interrupted while the call waited for
  // re-admission on its next fallback target, after this attempt settled
  // on its own account. Its 14 tokens are the whole of its spend.
  const rollup = buildCostRollup([
    agent(1, [attempt(1, { failureKind: "upstream-unavailable" })])
  ]);
  const leaf = rollup.codex?.["gpt-6-luna"];
  assert.equal(leaf?.tokens !== undefined && "totalTokens" in leaf.tokens ? leaf.tokens.totalTokens : null, 14);
  assert.equal(leaf?.complete, true);
  assert.deepEqual(leaf?.unobserved, []);
});

test("a body that failed with the attempt in flight cut it short as an interrupt does", () => {
  const rollup = buildCostRollup([agent(1, [attempt(1, { failureKind: "run-failed" })])]);
  assert.deepEqual(rollup.codex?.["gpt-6-luna"]?.unobserved, [
    { agent: 1, attempt: 1, reason: "worker-interrupted", measured: "partial" }
  ]);
});

test("a timed-out attempt the runtime retried keeps its partial spend marked, though the agent completed", () => {
  const rollup = buildCostRollup([
    agent(1, [attempt(1, { failureKind: "TurnTimeoutError" }), attempt(2)])
  ]);
  const leaf = rollup.codex?.["gpt-6-luna"];
  assert.equal(leaf?.tokens !== undefined && "totalTokens" in leaf.tokens ? leaf.tokens.totalTokens : null, 28);
  assert.equal(leaf?.complete, false);
  assert.deepEqual(leaf?.unobserved, [{ agent: 1, attempt: 1, reason: "worker-timed-out", measured: "partial" }]);
});

test("a retried attempt that timed out before reporting usage measured none of its spend", () => {
  const rollup = buildCostRollup([
    agent(1, [attempt(1, { failureKind: "TurnTimeoutError", tokenUsageEvents: [] }), attempt(2)])
  ]);
  assert.deepEqual(rollup.codex?.["gpt-6-luna"]?.unobserved, [
    { agent: 1, attempt: 1, reason: "worker-timed-out", measured: "none" }
  ]);
});

test("every recorded deadline spelling ends its own attempt as timed out", () => {
  for (const failureKind of ["TurnTimeoutError", "AppServerFirstOutputTimeoutError", "agy-background-silence", "claude-poll-timeout"]) {
    const rollup = buildCostRollup([
      agent(1, [
        attempt(1, { failureKind, tokenUsageEvents: [] }),
        attempt(2, { failureKind: "SomeEngineFailure" })
      ])
    ]);
    assert.deepEqual(
      rollup.codex?.["gpt-6-luna"]?.unobserved,
      [{ agent: 1, attempt: 1, reason: "worker-timed-out", measured: "none" }],
      failureKind
    );
  }
});

test("a Claude worker that never registered or came to life was not cut short by a deadline", () => {
  for (const failureKind of ["claude-registration-timeout", "claude-first-life-timeout"]) {
    const rollup = buildCostRollup([
      agent(1, [
        attempt(1, { failureKind, tokenUsageEvents: [] }),
        attempt(2, { failureKind: "SomeEngineFailure" })
      ])
    ]);
    assert.deepEqual(
      rollup.codex?.["gpt-6-luna"]?.unobserved,
      [{ agent: 1, attempt: 1, reason: "engine-reported-no-usage", measured: "none" }],
      failureKind
    );
  }
});

test("every error class raised before a worker spawns reads as refused before a worker existed", () => {
  for (const name of ["ClaudeDispatchError", "ResourcePreflightRefusedError", "LeanStartUnsupportedError", "CapabilityStripUnsupportedError"]) {
    assert.ok(refusalClassNames.includes(name), name);
  }
  for (const name of refusalClassNames) {
    assert.equal(attemptEnding(attempt(1, { failureKind: name })), "refused", name);
  }
  assert.equal(attemptEnding(attempt(1, { failureKind: "CodexSchemaSubsetUnsupportedError" })), "settled");
});

test("every engine's lost worker reads as lost", () => {
  for (const engine of ["codex", "claude", "opencode", "agy", "zcode"]) {
    assert.equal(attemptEnding(attempt(1, { failureKind: `${engine}-worker-lost` })), "lost", engine);
  }
  assert.equal(attemptEnding(attempt(1, { failureKind: "session-lost" })), "lost");
});

test("a lost worker has unobserved spend even when it reported partial usage", () => {
  const rollup = buildCostRollup([agent(1, [
    attempt(1, { failureKind: "claude-worker-lost", tokenUsageEvents: [] }),
    attempt(2, { failureKind: "session-lost" })
  ])]);
  const leaf = rollup.codex?.["gpt-6-luna"];
  assert.equal(leaf?.complete, false);
  assert.deepEqual(leaf?.unobserved, [
    { agent: 1, attempt: 1, reason: "worker-lost", measured: "none" },
    { agent: 1, attempt: 2, reason: "worker-lost", measured: "partial" }
  ]);
});

test("a whitespace stop leaves spend incomplete with or without usage", () => {
  for (const failureKind of ["WhitespaceStreamError", "ClaudeHeldWhitespaceStreamError"]) {
    for (const measured of ["partial", "none"] as const) {
      const events = measured === "partial" ? [usage] : [];
      const rollup = buildCostRollup([agent(1, [
        attempt(1, { failureKind, tokenUsageEvents: events })
      ])]);
      const leaf = rollup.codex?.["gpt-6-luna"];
      assert.equal(leaf?.complete, false);
      assert.deepEqual(leaf?.unobserved, [
        { agent: 1, attempt: 1, reason: "whitespace-stream-stopped", measured }
      ]);
      if (measured === "none") {
        assert.deepEqual(leaf?.tokens, { unavailable: "whitespace-stream-stopped" });
      } else {
        assert.equal(leaf?.tokens && "totalTokens" in leaf.tokens ? leaf.tokens.totalTokens : null, 14);
      }
    }
  }
});

test("a run deadline marks only the attempt it cut short timed out", () => {
  const rollup = buildCostRollup([
    agent(1, [
      attempt(1, { failureKind: "SomeEngineFailure", tokenUsageEvents: [] }),
      attempt(2, { failureKind: "run-timed-out" })
    ])
  ]);
  assert.deepEqual(rollup.codex?.["gpt-6-luna"]?.unobserved, [
    { agent: 1, attempt: 1, reason: "engine-reported-no-usage", measured: "none" },
    { agent: 1, attempt: 2, reason: "worker-timed-out", measured: "partial" }
  ]);
});

test("an agent known to have started nothing books no leaf", () => {
  const rollup = buildCostRollup([agent(2, [])]);
  assert.deepEqual(rollup, {});
});

test("an agent whose start evidence may be missing books an unnumbered unobserved attempt", () => {
  // The witness: an abandoned record with no attempts, whose start write
  // may have failed while its worker ran.
  const rollup = buildCostRollup([agent(2, [], true)]);
  assert.deepEqual(rollup.codex?.unresolved, {
    tokens: { unavailable: "record-unsettled" },
    cost: { unavailable: "no-provider-cost-reported" },
    complete: false,
    unobserved: [{ agent: 2, attempt: null, reason: "record-unsettled", measured: "none" }]
  });
});

function archivedRecord(status: string, attempts: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { schema_version: 7, kind: "agent_record", id: 2, engine: "codex", status, resolved_model: null, attempts, ...extra };
}

function archivedAttempt(status: string): Record<string, unknown> {
  return { attempt: 1, status, target: { engine: "codex", model: null }, failure: null, resolved_model: null, token_usage_events: [] };
}

const sweepAbandonment = { abandonment: { observed_at: "2026-11-10T00:00:00.000Z", reason: "owner-gone", observed_by: { pid: 1, run_uuid: "next" } } };

test("an archived record its writer never settled may have run an attempt it does not list", () => {
  for (const [label, record] of [
    ["swept with no attempts", archivedRecord("abandoned", [], sweepAbandonment)],
    ["swept after a settled attempt", archivedRecord("abandoned", [archivedAttempt("failed")], sweepAbandonment)],
    ["still in progress", archivedRecord("in-progress", [])]
  ] as const) {
    assert.equal(rollupViewOfArchivedRecord(record)?.mayHaveUnlistedAttempt, true, label);
  }
});

test("an archived record that lists its unsettled attempt, or that its writer settled, lists every attempt", () => {
  for (const [label, record] of [
    ["swept with its abandoned attempt listed", archivedRecord("abandoned", [archivedAttempt("abandoned")], sweepAbandonment)],
    ["abandoned by the run's own close during dispatch", archivedRecord("abandoned", [])],
    ["settled with no attempts", archivedRecord("failed", [])],
    ["settled interrupted", archivedRecord("interrupted", [archivedAttempt("failed")])]
  ] as const) {
    assert.equal(rollupViewOfArchivedRecord(record)?.mayHaveUnlistedAttempt, false, label);
  }
});

test("an attempt the record may not list books under the call's engine, leaving its listed attempts' leaf alone", () => {
  const rollup = buildCostRollup([agent(3, [attempt(1, { failureKind: "SomeEngineFailure" })], true)]);
  assert.equal(rollup.codex?.["gpt-6-luna"]?.complete, true);
  assert.deepEqual(rollup.codex?.unresolved?.unobserved, [
    { agent: 3, attempt: null, reason: "record-unsettled", measured: "none" }
  ]);
});

const spentBy = (model: string | null): TokenUsageEvent => ({ ...usage, subagent: { model } });
const totalOf = (leaf: { tokens: object } | undefined) => leaf !== undefined && "totalTokens" in leaf.tokens ? leaf.tokens.totalTokens : null;

test("a subagent's spend books under the model that spent it, and beside its worker's where that is the same", () => {
  const leaves = buildCostRollup([agent(1, [
    attempt(1, { tokenUsageEvents: [usage, spentBy("claude-haiku-5-5"), spentBy("gpt-6-luna")] })
  ])]).codex;
  assert.deepEqual(Object.keys(leaves ?? {}).sort(), ["claude-haiku-5-5", "gpt-6-luna"]);
  assert.equal(totalOf(leaves?.["gpt-6-luna"]), 28);
  assert.equal(totalOf(leaves?.["claude-haiku-5-5"]), 14);
  for (const leaf of Object.values(leaves ?? {})) {
    assert.equal(leaf.complete, true);
    assert.equal("unnamed_subagent_models" in leaf, false);
  }
});

test("a subagent whose model is not named books under its worker's, and the leaf says so", () => {
  const leaf = buildCostRollup([agent(1, [
    attempt(1, { tokenUsageEvents: [usage, spentBy(null), spentBy(null)] })
  ])]).codex?.["gpt-6-luna"];
  assert.equal(totalOf(leaf), 42);
  assert.equal(leaf?.complete, true);
  assert.deepEqual(leaf?.unnamed_subagent_models, [{ agent: 1, attempt: 1 }]);
});

test("a settled attempt with an unread subagent leaves the leaf that lacks its spend incomplete", () => {
  const unlisted = buildCostRollup([agent(1, [attempt(1, { unreadSubagents: [null] })])]).codex;
  assert.equal(unlisted?.["gpt-6-luna"]?.complete, false);
  assert.deepEqual(unlisted?.["gpt-6-luna"]?.unobserved, [
    { agent: 1, attempt: 1, reason: "subagents-unread", measured: "partial" }
  ]);

  const named = buildCostRollup([agent(1, [attempt(1, { unreadSubagents: ["claude-haiku-5-5"] })])]).codex;
  assert.equal(named?.["gpt-6-luna"]?.complete, true);
  assert.deepEqual(named?.["claude-haiku-5-5"], {
    tokens: { unavailable: "subagents-unread" }, cost: { unavailable: "no-provider-cost-reported" }, complete: false,
    unobserved: [{ agent: 1, attempt: 1, reason: "subagents-unread", measured: "none" }]
  });
});

test("a worker that reported nothing is not covered by what its subagents reported", () => {
  const leaves = buildCostRollup([agent(1, [
    attempt(1, { tokenUsageEvents: [spentBy("claude-haiku-5-5")], unreadSubagents: [null] })
  ])]).codex;
  assert.equal(leaves?.["claude-haiku-5-5"]?.complete, true);
  assert.deepEqual(leaves?.["gpt-6-luna"]?.unobserved, [
    { agent: 1, attempt: 1, reason: "engine-reported-no-usage", measured: "none" }
  ]);
});

test("an attempt cut short leaves its subagents' leaves incomplete with its own", () => {
  const leaves = buildCostRollup([agent(1, [
    attempt(1, { failureKind: "TurnTimeoutError", tokenUsageEvents: [usage, spentBy("claude-haiku-5-5")] })
  ])]).codex;
  for (const model of ["gpt-6-luna", "claude-haiku-5-5"]) {
    assert.deepEqual(leaves?.[model]?.unobserved, [
      { agent: 1, attempt: 1, reason: "worker-timed-out", measured: "partial" }
    ], model);
  }
});

test("an attempt cut short says beside that where a subagent's spend was not read", () => {
  const [cut, unread] = [{ agent: 1, attempt: 1, reason: "worker-interrupted" }, { agent: 1, attempt: 1, reason: "subagents-unread" }];
  const leaves = (overrides: Partial<RollupAttemptView>) =>
    buildCostRollup([agent(1, [attempt(1, { failureKind: "run-interrupted", ...overrides })])]).codex;
  const unnamed = leaves({ tokenUsageEvents: [], unreadSubagents: [null, null] });
  assert.deepEqual(unnamed?.["gpt-6-luna"]?.unobserved, [{ ...cut, measured: "none" }, { ...unread, measured: "none" }]);
  assert.deepEqual(unnamed?.["gpt-6-luna"]?.tokens, { unavailable: "worker-interrupted" });
  const named = leaves({ unreadSubagents: ["claude-haiku-5-5"] });
  assert.deepEqual(named?.["gpt-6-luna"]?.unobserved, [{ ...cut, measured: "partial" }]);
  assert.deepEqual(named?.["claude-haiku-5-5"]?.unobserved, [{ ...cut, measured: "none" }, { ...unread, measured: "none" }]);
});

test("an archived attempt's subagents are read from its usage events and diagnostics", () => {
  const read = (subagent_sessions: unknown) => rollupViewOfArchivedRecord(archivedRecord("complete", [{
    ...archivedAttempt("complete"), token_usage_events: [usage, spentBy("claude-haiku-5-5")],
    diagnostics: { opencode: { subagent_sessions } }
  }]))?.attempts[0];
  assert.deepEqual(read({ status: "counted", sessions: 1 })?.unreadSubagents, []);
  assert.deepEqual(read({ status: "unavailable", error: "no answer" })?.unreadSubagents, [null]);
  assert.deepEqual(read({
    status: "incomplete", sessions: 2, unread: [{ session_id: "ses_b", model: "gateway/a" }, { session_id: null, model: null }]
  })?.unreadSubagents, ["gateway/a", null]);
  assert.deepEqual(read({ status: "incomplete", sessions: 1, unread: [], error: "no answer" })?.unreadSubagents, [null]);
  assert.deepEqual(read(undefined)?.tokenUsageEvents[1]?.subagent, { model: "claude-haiku-5-5" });
});

test("an attempt recorded as sending nothing spent nothing, whatever its failure, unless the run's ending cut it short", () => {
  const ending = (failureKind: string) => attemptEnding(attempt(1, { failureKind, dispatched: false }));
  assert.equal(ending("Error"), "refused");
  assert.equal(ending("TurnTimeoutError"), "refused");
  assert.equal(ending("run-interrupted"), "interrupted");
  assert.equal(attemptEnding(attempt(1, { failureKind: "Error" })), "settled");
  assert.equal(attemptEnding(attempt(1, { failureKind: "agy-message-too-long" })), "refused");
  const archived = rollupViewOfArchivedRecord(archivedRecord("failed", [
    { ...archivedAttempt("failed"), failure: { kind: "Error" }, dispatched: false }
  ]));
  assert.equal(buildCostRollup([archived!]).codex?.unresolved?.complete, true);
});

test("usage that could not be read whole is a lower bound on its worker's leaf", () => {
  const partial = { ...usage, last: { ...usage.last, unreadable: 1 } };
  const leaf = (overrides: Partial<RollupAttemptView>) =>
    buildCostRollup([agent(1, [attempt(1, { tokenUsageEvents: [usage, partial], ...overrides })])]).codex?.["gpt-6-luna"];
  assert.deepEqual(leaf({})?.unobserved, [{ agent: 1, attempt: 1, reason: "usage-unreadable", measured: "partial" }]);
  assert.equal(leaf({})?.complete, false);
  // Usage of which nothing could be read is no figure at all, and never a zero one.
  const nothing = { ...usage, last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, unreadable: 1 } };
  assert.equal(leaf({ tokenUsageEvents: [usage, nothing] })?.unobserved[0]?.reason, "usage-unreadable");
  const alone = leaf({ tokenUsageEvents: [nothing] });
  assert.deepEqual(alone?.tokens, { unavailable: "engine-reported-no-usage" });
  assert.deepEqual(alone?.unobserved, [{ agent: 1, attempt: 1, reason: "engine-reported-no-usage", measured: "none" }]);
  assert.equal(leaf({ unreadSubagents: [null] })?.unobserved[0]?.reason, "subagents-unread");
  assert.equal(leaf({ failureKind: "TurnTimeoutError" })?.unobserved[0]?.reason, "worker-timed-out");
});

test("a count codex gives unreadably or not at all never lowers its spend, and marks the usage", () => {
  const counts = { cachedInputTokens: 0, inputTokens: 10, outputTokens: 4, totalTokens: 14 };
  const read = (last: object) => tokenUsageEventFromParams({ threadId: "t", turnId: "u", tokenUsage: { last, total: counts } })?.last;
  assert.deepEqual(read(counts), counts);
  assert.deepEqual(read({ ...counts, inputTokens: -10, totalTokens: -6 }), { ...counts, inputTokens: 0, totalTokens: 4, unreadable: 1 });
  assert.deepEqual(read({ ...counts, inputTokens: "10" }), { ...counts, inputTokens: 0, unreadable: 1 });
  assert.deepEqual(read({ ...counts, inputTokens: undefined }), { ...counts, inputTokens: 0, unreadable: 1 });
  assert.deepEqual(read([]), { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, unreadable: 1 });
  assert.equal(tokenUsageEventFromParams({ threadId: "t", turnId: "u" })?.last.unreadable, 1);
});
