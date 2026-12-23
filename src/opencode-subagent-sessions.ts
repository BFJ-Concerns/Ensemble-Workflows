import type { OpenCodeAnswer } from "./opencode-launch-config.js";
import { isObject, parseList, parseObject } from "./opencode-json.js";
import type { JsonObject } from "./types.js";

/**
 * The sessions of a worker's subagents, and of theirs, as opencode describes
 * them (each with its `model`, `tokens` and `cost`). One listed in a form
 * that names no session is kept as it stands, so that a subagent nothing can
 * be read of is still known to have run. `failure` says why the list may lack
 * some: what opencode did answer is kept beside it.
 */
export interface SubagentSessions {
  sessions: JsonObject[];
  failure?: string;
}

/**
 * What an attempt records, as `diagnostics.opencode.subagent_sessions`, of
 * whether its usage takes in its subagents' sessions; absent where opencode
 * shows it started none. `sessions` is how many there were, and `unread`
 * those whose spend is missing from the usage, in whole or in part. `error`
 * is why there may be more than were found.
 */
export type SubagentUsageDiagnostic =
  | { status: "counted"; sessions: number }
  | { status: "incomplete"; sessions: number; unread: { session_id: string | null; model: string | null }[]; error?: string }
  | { status: "unavailable"; error: string };

/**
 * The served model of each subagent whose spend an attempt's diagnostics say
 * was not read: null where opencode did not name it, and one null for all of
 * those that could not be listed.
 */
export function unreadSubagentModels(diagnostics: unknown): (string | null)[] {
  const opencode = isObject(diagnostics) ? diagnostics.opencode : undefined;
  const account = isObject(opencode) ? opencode.subagent_sessions : undefined;
  if (!isObject(account)) return [];
  if (account.status === "unavailable") return [null];
  if (account.status !== "incomplete" || !Array.isArray(account.unread)) return [];
  return [
    ...account.unread.map((session) => isObject(session) && typeof session.model === "string" ? session.model : null),
    ...(account.error === undefined ? [] : [null])
  ];
}

/** Asks opencode's API for one path. */
type OpenCodeRequest = (path: string) => Promise<OpenCodeAnswer>;

/** opencode 1 lists the children of one session at a time. */
export async function openCode1SubagentSessions(sessionId: string, get: OpenCodeRequest): Promise<SubagentSessions> {
  const sessions = new Map<string, JsonObject>();
  const unnamed: JsonObject[] = [];
  const parents = [sessionId];
  let failure: string | undefined;
  for (let parent = parents.shift(); parent !== undefined; parent = parents.shift()) {
    const request = `/session/${encodeURIComponent(parent)}/children`;
    const answer = await get(request);
    const children = "failure" in answer ? null : parseList(answer.stdout);
    if (children === null) {
      // The other sessions' children may still be told.
      failure ??= "failure" in answer ? answer.failure : `opencode's answer to ${request} is not a JSON list`;
      continue;
    }
    for (const child of children) {
      if (!isObject(child) || typeof child.id !== "string") {
        unnamed.push(isObject(child) ? child : {});
        continue;
      }
      if (child.id === sessionId || sessions.has(child.id)) continue;
      sessions.set(child.id, child);
      parents.push(child.id);
    }
  }
  return { sessions: [...sessions.values(), ...unnamed], ...(failure === undefined ? {} : { failure }) };
}

const SESSIONS_PER_PAGE = 1_000;

/**
 * opencode 2 lists every session, the last updated first, each naming its
 * parent. Each request is a command of its own there, so the list is read
 * back only as far as the worker's own start, before which none of its
 * subagents can have been updated.
 */
export async function openCode2SubagentSessions(sessionId: string, get: OpenCodeRequest): Promise<SubagentSessions> {
  const sessions: JsonObject[] = [];
  let query: Record<string, string> = { order: "desc" };
  let failure: string | undefined;
  while (true) {
    const answer = await get(`/api/session?${new URLSearchParams({ limit: String(SESSIONS_PER_PAGE), ...query })}`);
    if ("failure" in answer) {
      failure = answer.failure;
      break;
    }
    const page = parseObject(answer.stdout);
    if (page === null || !Array.isArray(page.data)) {
      failure = "opencode's answer to /api/session holds no list of sessions";
      break;
    }
    const listed = page.data.filter(isObject);
    sessions.push(...listed);
    // One that does not say whose subagent it is may be this worker's.
    if (listed.length < page.data.length || listed.some(({ parentID }) => parentID !== undefined && parentID !== null && typeof parentID !== "string")) {
      failure ??= "opencode listed a session in a form that cannot be read";
    }
    const worker = sessions.find(({ id }) => id === sessionId);
    const started = timeOf(worker, "created");
    const oldest = timeOf(listed.at(-1), "updated");
    if (started !== null && oldest !== null && oldest < started) break;
    const next = isObject(page.cursor) ? page.cursor.next : undefined;
    // A page with room to spare is the last, whatever its cursor says.
    if (page.data.length < SESSIONS_PER_PAGE || typeof next !== "string") {
      if (worker === undefined) failure ??= `opencode does not list the worker's session ${sessionId}`;
      else if (page.data.length >= SESSIONS_PER_PAGE) failure ??= "opencode's list of sessions stopped short of the worker's start";
      break;
    }
    query = { cursor: next };
  }
  const family = new Set([sessionId]);
  // Adding to a set while iterating it visits the additions too.
  for (const parent of family) {
    for (const { id, parentID } of sessions) if (parentID === parent && typeof id === "string") family.add(id);
  }
  const descendants = sessions.filter(({ id, parentID }) => id !== sessionId && family.has(parentID as string));
  // A session updated between two pages is listed on both.
  return {
    sessions: [...new Map(descendants.map((session) => [session.id ?? session, session])).values()],
    ...(failure === undefined ? {} : { failure })
  };
}

function timeOf(session: JsonObject | undefined, moment: "created" | "updated"): number | null {
  const time = isObject(session?.time) ? session.time[moment] : undefined;
  return typeof time === "number" ? time : null;
}
