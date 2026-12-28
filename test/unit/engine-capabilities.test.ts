import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import test from "node:test";

import { AgyEngineAdapter } from "../../src/agy-engine.js";
import { STRIPPABLE_CAPABILITIES } from "../../src/capability-stripping.js";
import { runEnsembleCli } from "../../src/cli.js";
import { ENGINE_SUPPORT, engineSupportRows } from "../../src/engine-capabilities.js";
import { ClaudeEngineAdapter, CodexEngineAdapter, OpenCodeEngineAdapter } from "../../src/engines.js";
import { ZCodeEngineAdapter } from "../../src/zcode-engine.js";

import type { ClaudeControlPlane } from "../../src/claude-control-plane.js";
import type { EngineAdapter } from "../../src/engines.js";
import type { EngineName, RuntimeTransport } from "../../src/types.js";

const engines = Object.keys(ENGINE_SUPPORT) as EngineName[];

/** What a written table says: each row's label, and whether each engine's cell says yes. */
type Support = Map<string, Partial<Record<EngineName, boolean>>>;

const supported = (cell: string): boolean => !/^\[?(No\b|Not supported)/i.test(cell);
const cellsOf = (line: string): string[] => line.split("|").slice(1, -1).map((cell) => cell.trim().replaceAll("`", ""));

/** The tables of a Markdown page whose head row names an engine in every column, or in its first column under `engine`. */
function supportIn(file: string): Support {
  const support: Support = new Map();
  const say = (label: string, engine: string, cell: string): void => {
    support.set(label, { ...support.get(label), [engine.toLowerCase()]: supported(cell) });
  };
  let head: string[] | null = null;
  for (const written of readFileSync(file, "utf8").split("\n")) {
    const line = written.trim();
    if (!line.startsWith("|")) { head = null; continue; }
    const cells = cellsOf(line);
    if (head === null) { head = cells; continue; }
    if (cells.every((cell) => /^-+$/.test(cell))) continue;
    if (engines.every((engine) => head!.slice(1).some((name) => name.toLowerCase() === engine))) {
      cells.slice(1).forEach((cell, index) => say(cells[0]!, head![index + 1]!, cell));
    } else if (head[0]?.toLowerCase() === "engine") {
      cells.slice(1).forEach((cell, index) => say(head![index + 1]!, cells[0]!, cell));
    }
  }
  return support;
}

async function help(argv: string[]): Promise<string> {
  let text = "";
  const stdout = new Writable({ write: (chunk, _encoding, done) => { text += String(chunk); done(); } });
  assert.equal(await runEnsembleCli(argv, { stdout, stderr: new Writable({ write: (_chunk, _encoding, done) => done() }) }), 0);
  return text;
}

test("each shipped adapter declares the support the table gives its engine", async () => {
  const adapters: Record<EngineName, EngineAdapter> = {
    codex: new CodexEngineAdapter({ concurrency: 1, transport: { cwd: process.cwd(), close: async () => {} } as unknown as RuntimeTransport }),
    claude: new ClaudeEngineAdapter({ controlPlane: { close: async () => {} } as unknown as ClaudeControlPlane }),
    opencode: new OpenCodeEngineAdapter(),
    agy: new AgyEngineAdapter(),
    zcode: new ZCodeEngineAdapter()
  };
  for (const [name, adapter] of Object.entries(adapters) as Array<[EngineName, EngineAdapter]>) {
    assert.equal(adapter.name, name);
    for (const capability of STRIPPABLE_CAPABILITIES) {
      assert.equal(adapter.capabilities?.[capability].route, ENGINE_SUPPORT[name].strip[capability].route, `${name} strip ${capability}`);
    }
    assert.equal(adapter.leanStart?.route, ENGINE_SUPPORT[name].lean.route, `${name} lean`);
    assert.deepEqual(adapter.compactionGaps, ENGINE_SUPPORT[name].compaction, `${name} compaction`);
    await adapter.close();
  }
});

test("both help answers print every engine's support for every option they can be asked for", async () => {
  for (const argv of [["--help"], ["agent", "--help"]]) {
    const lines = (await help(argv)).split("\n");
    const head = lines.find((line) => line.trim().split(/\s+/).join() === engines.join());
    assert.ok(head !== undefined, `${argv.join(" ")} names the engines at the head of a table`);
    for (const { option, sessionOnly, supported: has } of engineSupportRows()) {
      const row = lines.find((line) => line.startsWith(`  ${option}  `));
      if (sessionOnly && argv[0] === "agent") {
        assert.equal(row, undefined, `a single agent has no session to ask for ${option}`);
        continue;
      }
      assert.ok(row !== undefined, `${argv.join(" ")} has a row for ${option}`);
      for (const engine of engines) {
        assert.equal(row.slice(head.indexOf(engine)).split(/\s/)[0], has[engine] ? "yes" : "no", `${argv.join(" ")}: ${option} on ${engine}`);
      }
    }
  }
});

test("the tables in the documentation and the skill give the support the runtime has", () => {
  const rows = engineSupportRows();
  const documented = supportIn("docs/workflow-scripts.md");
  for (const { option, supported: has } of rows) assert.deepEqual(documented.get(option), has, `docs: ${option}`);
  // The page's own table of compaction heads each column with the setting's name in a script.
  for (const [column, option] of [["atTokens", "compaction.atTokens"], ["prompt", "compaction.prompt"], ["compact()", "compact()"], ["focus", "compact(focus)"]]) {
    assert.deepEqual(documented.get(column!), rows.find((row) => row.option === option)?.supported, `docs: ${option} beside what it does`);
  }

  const strip = Object.fromEntries(engines.map((engine) =>
    [engine, rows.filter(({ option }) => option.startsWith("strip ")).every(({ supported: has }) => has[engine])]));
  const lean = rows.find(({ option }) => option === "lean")?.supported;
  const variants = rows.find(({ option }) => option === "effort variants")?.supported;
  for (const page of ["SKILL.md", "references/engines.md"]) {
    const taught = supportIn(`plugin/skills/ensemble-workflow/${page}`);
    assert.deepEqual(taught.get("strip"), strip, `${page}: strip`);
    assert.deepEqual(taught.get("lean"), lean, `${page}: lean`);
    assert.deepEqual(taught.get("effort variants"), variants, `${page}: effort variants`);
  }
});
