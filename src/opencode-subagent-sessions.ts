import type { OpenCodeAnswer } from "./opencode-launch-config.js";
import { isObject, parseList, parseObject } from "./opencode-json.js";
import type { JsonObject } from "./types.js";

/**
 * The sessions of a worker's subagents, and of theirs, as opencode describes
 * them (each with its `tokens` and `cost`), or why they could not be read.
 */
export type SubagentSessions = { sessions: JsonObject[] } | { failure: string };

/** Asks opencode's API for one path. */
type OpenCodeRequest = (path: string) => Promise<OpenCodeAnswer>;

/** opencode 1 lists the children of one session at a time. */
export async function openCode1SubagentSessions(sessionId: string, get: OpenCodeRequest): Promise<SubagentSessions> {
  const sessions = new Map<string, JsonObject>();
  const parents = [sessionId];
  for (let parent = parents.shift(); parent !== undefined; parent = parents.shift()) {
    const request = `/session/${encodeURIComponent(parent)}/children`;
    const answer = await get(request);
    if ("failure" in answer) return answer;
    const children = parseList(answer.stdout);
    if (children === null) return { failure: `opencode's answer to ${request} is not a JSON list` };
    for (const child of children.filter(isObject)) {
      if (typeof child.id !== "string" || child.id === sessionId || sessions.has(child.id)) continue;
      sessions.set(child.id, child);
      parents.push(child.id);
    }
  }
  return { sessions: [...sessions.values()] };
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
  while (true) {
    const answer = await get(`/api/session?${new URLSearchParams({ limit: String(SESSIONS_PER_PAGE), ...query })}`);
    if ("failure" in answer) return answer;
    const page = parseObject(answer.stdout);
    if (page === null || !Array.isArray(page.data)) return { failure: "opencode's answer to /api/session holds no list of sessions" };
    const listed = page.data.filter(isObject);
    sessions.push(...listed);
    const worker = sessions.find(({ id }) => id === sessionId);
    const started = timeOf(worker, "created");
    const oldest = timeOf(listed.at(-1), "updated");
    if (started !== null && oldest !== null && oldest < started) break;
    const next = isObject(page.cursor) ? page.cursor.next : undefined;
    if (listed.length < SESSIONS_PER_PAGE || typeof next !== "string") {
      if (worker === undefined) return { failure: `opencode does not list the worker's session ${sessionId}` };
      break;
    }
    query = { cursor: next };
  }
  const family = new Set([sessionId]);
  // Adding to a set while iterating it visits the additions too.
  for (const parent of family) {
    for (const { id, parentID } of sessions) if (parentID === parent && typeof id === "string") family.add(id);
  }
  family.delete(sessionId);
  // A session updated between two pages is listed on both.
  return { sessions: [...new Map(sessions.map((session) => [session.id, session])).values()].filter(({ id }) => family.has(id as string)) };
}

function timeOf(session: JsonObject | undefined, moment: "created" | "updated"): number | null {
  const time = isObject(session?.time) ? session.time[moment] : undefined;
  return typeof time === "number" ? time : null;
}
