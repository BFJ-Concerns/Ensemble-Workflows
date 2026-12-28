import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { UNRELEASED_REPLY, holdLimitSeconds, waitForPath, type HeldProbe } from "./held-worker-probes.js";
import { findClaudeTranscript } from "./claude-transcript-path.js";
import { archivedAgents, type ArchivedAgent } from "./launcher.js";

/**
 * Tells a held probe's worker that did not follow its procedure from a fault
 * of Ensemble's.
 *
 * A model does not always do as a probe asks. `gpt-6-luna` declines one or two
 * probes in a hundred in its first response ("I can't run the requested shell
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
 *
 * A departure excuses only what it caused. A test consults it where a check
 * needs the worker to have done as it was told ({@link waitUntilHeld},
 * {@link assertStillHeld}, {@link assertUnlessDeparted}), so a failure of any
 * other check fails the test whatever its workers did.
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

/** A worker's ending its turn without following the procedure. */
export interface Departure {
  /** One sentence saying which worker, and what it did. */
  account: string;
  reply: string;
}

/** Finds the departures among the workers of `probes`. */
export type DepartureSource = (probes: readonly HeldProbe[]) => Promise<Departure[]>;

/**
 * A run that ended with nothing wrong while a probe's worker should have been
 * holding it open. An abort reason of this kind is one a departed worker
 * explains; any other reason is a failure of the run's own.
 */
export class EndedWhileHeld extends Error {}

/** How long a failed check waits for the record of a turn that has only just ended. */
const SETTLEMENT_MS = 10_000;

/**
 * Assert `condition`, a thing the workers of `probes` make false by departing
 * from their procedure, such as that one is still alive. Where it is false
 * and enough of them departed to make it so, the failure is
 * {@link ProcedureNotFollowed}. That is all of them, unless `needed` says how
 * many: one departed worker does not account for two that are missing.
 *
 * Give it only such a condition, and only the probes whose departures would
 * make it false. What Ensemble did with a worker (its scope, its record, its
 * teardown) is for a plain assertion, which no departure excuses.
 */
export async function assertUnlessDeparted(
  condition: boolean, message: string, probes: readonly HeldProbe[], departures: DepartureSource,
  { needed = probes.length, settlementMs = SETTLEMENT_MS }: { needed?: number; settlementMs?: number } = {}
): Promise<void> {
  if (condition) return;
  const deadline = Date.now() + settlementMs;
  for (;;) {
    const found = await departures(probes);
    if (found.length >= needed) throw new ProcedureNotFollowed(accounts(found), { cause: new Error(message) });
    if (Date.now() >= deadline) {
      throw new Error(`${message} (within a further ${settlementMs}ms, ${found.length} of the ${needed} departures from the probe procedure that would explain this were on record)`);
    }
    await delay(250);
  }
}

/**
 * Assert that `output`, what Ensemble gave as the reply of `probe`'s worker,
 * holds the probe's token. A worker that departed excuses its absence only
 * where the worker never wrote it: a token written and then lost is Ensemble's.
 */
export async function assertReplied(output: string, probe: HeldProbe, departures: DepartureSource, message: string, settlementMs = SETTLEMENT_MS): Promise<void> {
  const withoutToken: DepartureSource = async (probes) => (await departures(probes)).filter(({ reply }) => !reply.includes(probe.token));
  await assertUnlessDeparted(output.includes(probe.token), message, [probe], withoutToken, { settlementMs });
}

/**
 * Run checks that concern different workers side by side, each to its end. A
 * failure that no departure explains is thrown. A departure is handed back
 * with what the other checks gave (null for one that gave nothing), so that
 * the caller judges what it has collected before it throws the departure.
 */
export async function collectChecks<T>(checks: ReadonlyArray<() => Promise<T>>): Promise<{ results: (T | null)[]; departure: ProcedureNotFollowed | null }> {
  const settled = await Promise.allSettled(checks.map(async (check) => check()));
  const errors = settled.flatMap((result) => result.status === "rejected" ? [result.reason as unknown] : []);
  const fault = errors.find((error) => !(error instanceof ProcedureNotFollowed));
  if (fault !== undefined) throw fault;
  const departed = errors as ProcedureNotFollowed[];
  return {
    results: settled.map((result) => result.status === "fulfilled" ? result.value : null),
    departure: departed.length === 0 ? null
      : new ProcedureNotFollowed([...new Set(departed.map(({ message }) => message))].join(" "), { cause: departed[0]!.cause })
  };
}

/** {@link collectChecks} for checks that leave nothing further to judge: throws the departure too. */
export async function everyCheck(checks: ReadonlyArray<() => Promise<void>>): Promise<void> {
  const { departure } = await collectChecks(checks);
  if (departure !== null) throw departure;
}

/**
 * Before a departure ends a test, ask what else ran alongside whether it had
 * failed: each of `audits` throws where it had. Any other `error` stands.
 */
export async function auditDeparture(error: unknown, audits: ReadonlyArray<() => void | Promise<void>>): Promise<void> {
  if (!(error instanceof ProcedureNotFollowed)) return;
  for (const audit of audits) await audit();
}

/**
 * What `reader`, which follows the archive of `run`, came to, once `run` has
 * had `settlementMs` to end as well. A failing run seals its archive before
 * its launcher exits, so the reader can give up on that archive first, and
 * whoever watches both would take the reader's complaint for the cause.
 */
export async function afterItsRun<T>(reader: Promise<T>, run: Promise<unknown>, settlementMs = SETTLEMENT_MS): Promise<T> {
  const waited = new AbortController();
  try {
    return await reader;
  } finally {
    await Promise.race([run.catch(() => undefined), delay(settlementMs, undefined, { signal: waited.signal }).catch(() => undefined)]);
    waited.abort();
  }
}

/** Throw the failure of a run that ended by failing, and nothing for one that is going on or merely ended. */
export function assertRunSound(ended: AbortSignal): void {
  if (ended.aborted && !(ended.reason instanceof EndedWhileHeld)) throw ended.reason;
}

/**
 * Assert that the run whose end aborts `ended` is still going, as it is while
 * any worker of `probes` holds it open, so only the departure of them all
 * explains its end. A run that failed throws its own failure.
 */
export async function assertStillHeld(ended: AbortSignal, probes: readonly HeldProbe[], departures: DepartureSource): Promise<void> {
  assertRunSound(ended);
  if (ended.aborted) await assertUnlessDeparted(false, (ended.reason as EndedWhileHeld).message, probes, departures);
}

/**
 * Wait for a probe's ready file as {@link waitForPath} does, and no longer
 * than its worker's turn or the run whose end aborts `ended`: a worker that
 * has ended its turn without making the file never will, though the rest of
 * its run goes on. `holding` is every probe that should be keeping the run
 * open meanwhile.
 */
export async function waitUntilHeld(
  probe: HeldProbe, departures: DepartureSource, timeoutMs: number, ended = new AbortController().signal, holding: readonly HeldProbe[] = [probe]
): Promise<void> {
  const departed = new AbortController();
  const finished = new AbortController();
  const watching = (async () => {
    while (!finished.signal.aborted) {
      const [departure] = await departures([probe]);
      if (departure !== undefined) departed.abort(new ProcedureNotFollowed(departure.account));
      await delay(1_000, undefined, { signal: finished.signal }).catch(() => undefined);
    }
  })();
  // A failure to read the evidence ends the wait with that failure.
  watching.catch((error: unknown) => departed.abort(error));
  try {
    await waitForPath(probe.paths.ready, timeoutMs, AbortSignal.any([ended, departed.signal]));
  } catch (error) {
    await assertStillHeld(ended, holding, departures);
    throw error;
  } finally {
    finished.abort();
  }
}

/** Departures among the workers of the runs archived under `recordStore`. */
export function archivedDepartures(recordStore: string): DepartureSource {
  return async (probes) => {
    // Only the archive tree: a starting run makes and removes directories beside it.
    const archives = path.join(recordStore, "runs");
    if (!(await exists(archives))) return [];
    const departures: Departure[] = [];
    for (const agent of await archivedAgents(archives)) {
      // The token is in the probe's prompt and in no other, so it finds the turn.
      const probe = probes.find(({ token }) => agent.prompt.includes(token));
      const departure = probe === undefined ? null : await departureOf(agent, probe);
      if (departure !== null) departures.push(departure);
    }
    return departures;
  };
}

/**
 * The departure of the one worker in a Claude session that a test dispatched
 * itself, outside any recorded run. Claude's transcript is all there is to
 * read, so it gives the times too.
 */
export function claudeSessionDepartures(projectsRoot: string, sessionId: string): DepartureSource {
  return async (probes) => {
    const transcript = await findClaudeTranscript(projectsRoot, sessionId);
    if (transcript === null) return [];
    // Claude is still writing the file, so its last line may be unfinished.
    const lines = (await readFile(transcript, "utf8")).split("\n").slice(0, -1).filter((line) => line.trim() !== "");
    const entries = lines.map((line) => JSON.parse(line) as ClaudeEntry);
    const turn = claudeTurn(entries);
    const times = entries.flatMap(({ timestamp }) => timestamp === undefined ? [] : Date.parse(timestamp));
    if (turn === null || turn.endedAt === null) return [];
    const [probe, ...others] = probes;
    if (probe === undefined || others.length > 0) throw new Error("a session dispatched by the test holds one probe");
    const departure = await describeDeparture(probe, {
      worker: "claude worker outside the run", startedAt: Math.min(...times), endedAt: turn.endedAt, reply: turn.reply, commands: turn.commands
    });
    return departure === null ? [] : [departure];
  };
}

async function departureOf(agent: ArchivedAgent, probe: HeldProbe): Promise<Departure | null> {
  const attempt = agent.attempts.at(-1);
  if (agent.status !== "complete" || agent.raw_output === null || attempt?.started_at == null || attempt.ended_at === null) return null;
  const turn = await engineTurn(agent);
  if (turn === null || turn.reply.trim() !== agent.raw_output.trim()) return null;
  return describeDeparture(probe, {
    worker: `${agent.engine} worker ${agent.label ?? "without a label"}`,
    startedAt: Date.parse(attempt.started_at), endedAt: Date.parse(attempt.ended_at), reply: agent.raw_output, commands: turn.commands
  });
}

/** Judge a turn its engine ended by the probe's files: null where the worker did as it was told. */
async function describeDeparture(
  probe: HeldProbe,
  turn: { worker: string; startedAt: number; endedAt: number; reply: string; commands: number }
): Promise<Departure | null> {
  const { startedAt, endedAt, reply, commands } = turn;
  const readyAt = await modifiedAt(probe.paths.ready);
  const releasedAt = await modifiedAt(probe.paths.release);
  const releasedInTurn = releasedAt !== null && releasedAt <= endedAt;
  if (readyAt !== null) {
    if (releasedInTurn && reply.includes(probe.token)) return null;
    // Held past the limit its prompt names, the worker was right to stop.
    if (reply.includes(UNRELEASED_REPLY) && (releasedInTurn ? releasedAt : endedAt) - readyAt >= holdLimitSeconds(probe) * 1000) return null;
  }
  const did = readyAt === null ? "without making its ready file"
    : releasedInTurn ? "without the reply it was told to give once released"
      : "before it was released";
  const account = `The ${turn.worker} did not follow the probe procedure: ` +
    `it ended its own turn after ${Math.round((endedAt - startedAt) / 1000)}s ${did}, ` +
    `having run ${commands === 0 ? "no command" : `${commands} command${commands === 1 ? "" : "s"}`}, and replied ${JSON.stringify(reply)}.`;
  return { account, reply };
}

function accounts(departures: readonly Departure[]): string {
  return departures.map(({ account }) => account).join(" ");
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
  timestamp?: string;
  message?: { content?: string | Array<{ type: string; text?: string }>; stop_reason?: string | null };
}

/** Claude's transcript is the session's, so the turn is what follows the last prompt in it. */
function claudeTurn(entries: ClaudeEntry[]): (EngineTurn & { endedAt: number | null }) | null {
  const main = entries.filter(({ isSidechain }) => isSidechain !== true);
  const prompt = main.findLastIndex(({ type, message }) =>
    type === "user" && (typeof message?.content === "string" || message?.content?.some((block) => block.type === "text") === true));
  const answers = main.slice(prompt + 1).filter(({ type, message }) => type === "assistant" && message !== undefined);
  const messages = answers.flatMap(({ message }) => message ?? []);
  const endedAt = answers.at(-1)?.timestamp;
  const last = messages.at(-1);
  if (last?.stop_reason !== "end_turn" || !Array.isArray(last.content)) return null;
  const blocks = messages.flatMap(({ content }) => Array.isArray(content) ? content : []);
  return {
    reply: last.content.flatMap(({ type, text }) => type === "text" ? text ?? "" : []).join(""),
    commands: blocks.filter(({ type }) => type === "tool_use").length,
    endedAt: endedAt === undefined ? null : Date.parse(endedAt)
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
