import assert from "node:assert/strict";

/**
 * Assert how the workers of one run share scopes, from the cgroup each one's
 * shell wrote. Grouped by run, all share one; grouped by worker, each Claude
 * worker has its own and the Codex workers share their app-server's. A null
 * is a worker that wrote none, and the rest are judged without it.
 */
export function assertScopeGrouping(groups: readonly (string | null)[], engines: readonly string[], grouping: "worker" | "run"): void {
  for (const [later, group] of groups.entries()) {
    for (const [earlier, other] of groups.slice(0, later).entries()) {
      if (group === null || other === null) continue;
      const shared = grouping === "run" || (engines[later] === "codex" && engines[earlier] === "codex");
      assert.equal(group === other, shared,
        `workers ${earlier} (${engines[earlier]}) and ${later} (${engines[later]}) should ${shared ? "share a scope" : "have scopes of their own"} grouped by ${grouping}: ${other} and ${group}`);
    }
  }
}

/** Assert that each session that wrote its cgroup in both turns ran in one scope. */
export function assertScopesKept(before: readonly (string | null)[], after: readonly (string | null)[]): void {
  for (const [index, group] of after.entries()) {
    if (group !== null && before[index] !== null) assert.equal(group, before[index], `held session ${index} changed scope between turns`);
  }
}
