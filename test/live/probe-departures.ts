import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { UNRELEASED_REPLY, holdLimitSeconds, waitForPath, type HeldProbe } from "./held-worker-probes.js";
import { archivedAgents, type ArchivedAgent } from "./launcher.js";

/**
 * Tells a held probe's worker that did not follow its procedure from a fault
 * of Ensemble's.
 *
 * A model does not always do as a probe asks. `gpt-6-luna` declines about one
 * probe in fifty in its first response ("I can't run the requested shell
 * commands"), at default effort and at `low`, and some of those workers go on
 * to reply `UNRELEASED`, all without having run a command. Ensemble carried
 * such a turn correctly and the test learnt nothing from it, so a test of held
 * workers runs again, a bounded number of times
 * ({@link untilProcedureFollowed}), and names the worker when it gives up.
 *
 * The verdict rests on the engine's own transcript in the run's archive and
 * never on Ensemble's word alone: the engine must say that it ended the
 * turn, and that the turn's last message is the reply Ensemble recorded. A
 * turn Ensemble cut short, or a reply it misreported, therefore stays an
 * ordinary failure, as does a worker still at work when a wait runs out.
 */
export class ProcedureNotFollowed extends Error {}

/** How many times a test of held workers runs before a departure fails it. */
const RUNS = 3;

/**
 * Run `journey`, and run it again where it ended because a worker did not
 * follow its procedure. Any other failure is thrown as it is, at once.
 */
export async function untilProcedureFollowed(
  t: { diagnostic(message: string): void },
  journey: () => Promise<void>
): Promise<void> {
  for (let run = 1; ; run += 1) {
    try {
      return await journey();
    } catch (error) {
      if (!(error instanceof ProcedureNotFollowed)) throw error;
      if (run === RUNS) {
        throw new ProcedureNotFollowed(`A worker did not follow the probe procedure in any of ${RUNS} runs of this test, so it shows nothing about Ensemble. ${error.message}`, { cause: error.cause });
      }
      const met = error.cause instanceof Error ? ` The test had met: ${error.cause.message}` : "";
      t.diagnostic(`run ${run} of at most ${RUNS} shows nothing about Ensemble, so the test runs again. ${error.message}${met}`);
    }
  }
}

/**
 * The error a test of held workers fails with: a {@link ProcedureNotFollowed}
 * with `error` as its cause where the archive under `recordStore` shows that
 * a probe's worker departed from its procedure, and `error` itself where it
 * shows none. Call it before the test's clean-up writes the release files,
 * whose times are part of the evidence.
 */
export async function explainDepartures(error: unknown, recordStore: string, probes: readonly HeldProbe[]): Promise<unknown> {
  if (error instanceof ProcedureNotFollowed) return error;
  const departures = await procedureDepartures(recordStore, probes);
  return departures.length === 0 ? error : new ProcedureNotFollowed(departures.join(" "), { cause: error });
}

/**
 * Wait for a probe's ready file as {@link waitForPath} does, and no longer
 * than its worker's turn: a worker that has ended its turn without making
 * the file never will, though the rest of its run goes on.
 */
export async function waitUntilHeld(probe: HeldProbe, recordStore: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const departed = new AbortController();
  const finished = new AbortController();
  const watching = (async () => {
    while (!finished.signal.aborted) {
      const [departure] = await procedureDepartures(recordStore, [probe]);
      if (departure !== undefined) departed.abort(new ProcedureNotFollowed(departure));
      await delay(1_000, undefined, { signal: finished.signal }).catch(() => undefined);
    }
  })();
  // A failure to read the archive ends the wait with that failure.
  watching.catch((error: unknown) => departed.abort(error));
  try {
    await waitForPath(probe.paths.ready, timeoutMs, signal === undefined ? departed.signal : AbortSignal.any([signal, departed.signal]));
  } finally {
    finished.abort();
  }
}

/** One sentence for each of `probes` whose worker ended its turn without following the procedure. */
export async function procedureDepartures(recordStore: string, probes: readonly HeldProbe[]): Promise<string[]> {
  // Only the archive tree: a starting run makes and removes directories beside it.
  const archives = path.join(recordStore, "runs");
  if (!(await exists(archives))) return [];
  const departures: string[] = [];
  for (const agent of await archivedAgents(archives)) {
    // The token is in the probe's prompt and in no other, so it finds the turn.
    const probe = probes.find(({ token }) => agent.prompt.includes(token));
    const departure = probe === undefined ? null : await departureOf(agent, probe);
    if (departure !== null) departures.push(departure);
  }
  return departures;
}

async function departureOf(agent: ArchivedAgent, probe: HeldProbe): Promise<string | null> {
  const attempt = agent.attempts.at(-1);
  if (agent.status !== "complete" || agent.raw_output === null || attempt?.started_at == null || attempt.ended_at === null) return null;
  const startedAt = Date.parse(attempt.started_at);
  const endedAt = Date.parse(attempt.ended_at);
  const readyAt = await modifiedAt(probe.paths.ready);
  const releasedAt = await modifiedAt(probe.paths.release);
  const releasedInTurn = releasedAt !== null && releasedAt <= endedAt;
  if (readyAt !== null) {
    if (releasedInTurn && agent.raw_output.includes(probe.token)) return null;
    // Held past the limit its prompt names, the worker was right to stop.
    if (agent.raw_output.includes(UNRELEASED_REPLY) && (releasedInTurn ? releasedAt : endedAt) - readyAt >= holdLimitSeconds(probe) * 1000) return null;
  }
  const turn = await engineTurn(agent);
  if (turn === null || turn.reply.trim() !== agent.raw_output.trim()) return null;
  const did = readyAt === null ? "without making its ready file"
    : releasedInTurn ? "without the reply it was told to give once released"
      : "before it was released";
  return `The ${agent.engine} worker ${agent.label ?? "without a label"} did not follow the probe procedure: ` +
    `it ended its own turn after ${Math.round((endedAt - startedAt) / 1000)}s ${did}, ` +
    `having run ${turn.commands === 0 ? "no command" : `${turn.commands} command${turn.commands === 1 ? "" : "s"}`}, and replied ${JSON.stringify(agent.raw_output)}.`;
}

/** What an engine's transcript says of the last turn in it. */
interface EngineTurn {
  /** The turn's last message. */
  reply: string;
  /** The tool calls the worker made in the turn. */
  commands: number;
}

/** The turn as the engine recorded it, or null where its transcript does not say that the engine ended it. */
async function engineTurn(agent: ArchivedAgent): Promise<EngineTurn | null> {
  const transcript = agent.transcripts.at(-1);
  if (transcript === undefined) return null;
  const lines = (await readFile(path.join(agent.archiveDirectory, transcript.path), "utf8")).split("\n").filter((line) => line.trim() !== "");
  const entries = lines.map((line) => JSON.parse(line) as unknown);
  return agent.engine === "codex" ? codexTurn(entries as CodexEntry[])
    : agent.engine === "claude" ? claudeTurn(entries as ClaudeEntry[])
      : null;
}

interface CodexEntry {
  method?: string;
  params?: { item?: { type: string; text?: string }; turn?: { status?: string } };
}

function codexTurn(entries: CodexEntry[]): EngineTurn | null {
  if (!entries.some(({ method, params }) => method === "turn/completed" && params?.turn?.status === "completed")) return null;
  const items = entries.filter(({ method }) => method === "item/completed").flatMap(({ params }) => params?.item ?? []);
  const reply = items.findLast(({ type }) => type === "agentMessage")?.text;
  return reply === undefined ? null : { reply, commands: items.filter(({ type }) => type === "commandExecution").length };
}

interface ClaudeEntry {
  type?: string;
  isSidechain?: boolean;
  message?: { content?: string | Array<{ type: string; text?: string }>; stop_reason?: string | null };
}

/** Claude's transcript is the session's, so the turn is what follows the last prompt in it. */
function claudeTurn(entries: ClaudeEntry[]): EngineTurn | null {
  const main = entries.filter(({ isSidechain }) => isSidechain !== true);
  const prompt = main.findLastIndex(({ type, message }) =>
    type === "user" && (typeof message?.content === "string" || message?.content?.some((block) => block.type === "text") === true));
  const messages = main.slice(prompt + 1).filter(({ type }) => type === "assistant").flatMap(({ message }) => message ?? []);
  const last = messages.at(-1);
  if (last?.stop_reason !== "end_turn" || !Array.isArray(last.content)) return null;
  const blocks = messages.flatMap(({ content }) => Array.isArray(content) ? content : []);
  return {
    reply: last.content.flatMap(({ type, text }) => type === "text" ? text ?? "" : []).join(""),
    commands: blocks.filter(({ type }) => type === "tool_use").length
  };
}

async function exists(target: string): Promise<boolean> {
  return access(target).then(() => true, () => false);
}

async function modifiedAt(target: string): Promise<number | null> {
  try {
    return (await stat(target)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
