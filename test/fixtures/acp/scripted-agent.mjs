// A scripted Agent Client Protocol agent: JSON-RPC 2.0 over stdio, one value
// per line. Its replies have the shapes Antigravity's `agy acp` 1.5.14 gave on
// 2026-11-22: string ids on its own requests, a `model` select whose choice
// decides whether a `thought_level` select is offered at all, -32602 for a
// value it does not offer and -32000 for a missing sign-in.
//
// SCRIPTED_ACP_AGENT holds the script as JSON:
//   { signedOut?: true, unanswered?: true, renewals?: string[], modelListOnce?: path, signInAfterFirstRefusal?: path,
//     protocolVersion?: number, sessionId?: string, turns?: Step[][], counter?: path,
//     record?: { bound: number | number[], modelMessage?: string },
//     skills?: path[], signedInSkills?: path[], skillsFrom?: path, unhideable?: path[], unhideableFrom?: path,
//     modelLists?: { lists: name[][], opened: path }, keyringSignIn?: true | "unanswered",
//     agentsFail?: true | "signed-in", stillOffers?: name[], hooks?: "never" | "unheeded" | "signed-out",
//     unhooked?: number[], unhookedOnce?: path, keepsNoRecord?: true,
//     commands?: name[], addsFirst?: path, launches?: path, afterReply?: Step[], onCancel?: Step[] }
// `afterReply` and `onCancel` hold `update` steps, sent 50 ms after a turn's
// custom `result` and at each session/cancel: a background command's end.
// `unanswered` leaves session/new without a reply.
// `renewals` are entries logged as the server starts: how agy's attempts to
// renew an expired sign-in ended.
// With signInAfterFirstRefusal, the first session/new across processes
// records its refusal in that file and subsequent opens succeed.
// With modelListOnce, a session opened before that file exists offers neither
// a model nor a level, as agy 1.6.3's does where it could not fetch its model
// list.
// With `modelLists`, the nth session opened across processes, counted in the
// file `opened`, lists only the models of the nth list, the last serving the
// rest, and refuses to be set to any other.
// `keyringSignIn` is a sign-in only the desktop's keyring holds: as agy 1.6.4
// does, a server started under an SSH variable reads its token file alone and
// so refuses its session. An `unanswered` keyring leaves any server signed out.
// The nth `session/prompt` plays the nth turn; a turn past the script's end
// has no steps. With `counter`, the count is kept in that file, so an agent
// started after another one exited plays on from where it stopped. A turn
// ends `end_turn` with usage unless a step ends it.
// With `record`, every prompt is first kept as agy 1.5.29 keeps it: a
// `USER_INPUT` step in $HOME/.gemini/antigravity-cli/brain/<session id>/
// .system_generated/logs/transcript_full.jsonl, its text wrapped in agy's
// sections and cut past `bound` bytes with agy's `<truncated N bytes>` mark.
// A session with an added directory keeps its record too, unless
// `keepsNoRecord`. Each turn that goes ahead adds a `PLANNER_RESPONSE` step,
// an automatic one a `SYSTEM_MESSAGE` step before it, and a subagent's turn
// a `GENERIC` step naming its conversation, whose record is its own.
// A list of bounds gives the nth turn (counted as `turns` are) the nth, the
// last serving the rest.
// It loads `--agent` and `--add-dir` as agy 1.6.2 does. A session started
// with `--add-dir` lists its commands just after it opens, a loaded agent's
// or added directory's skills among them. A named agent that cannot load is
// silently the default one: `agentsFail` makes every one fail, or only those
// of a session without a stand-in gateway; `stillOffers` are tools a loaded
// one has beyond those it names. Started with AGY_LLM_GATEWAY_URL,
// a prompt posts a title request and then one carrying its tools and the
// skills it lists, and the refusal ends the turn in a notice. `skills` are
// the skill directories the session finds, `signedInSkills` those that only
// one without a stand-in gateway finds, and `skillsFrom` a directory whose
// entries are more, as are those of `.agents/skills` in every further
// `--add-dir`; a skills.json that excludes their names hides them.
// `unhideable` ones, and the entries of `unhideableFrom`, are listed regardless.
// Skills and skills.json are read as each turn starts: at a prompt, and at a
// `turn` step. The `PreInvocation` hook of the added directory's hooks.json
// then runs, and stops the turn before any step by answering `terminate`.
// As agy 1.6.2 does, the agent starts a stopped `turn` again at once, except
// under a named agent; there, as where a prompt began the turn, it replies
// `end_turn` with no more, and the steps left are played at the next prompt.
// `hooks` makes it run none, heed none, or run none without a gateway;
// `unhooked` lists the turns, counted from 0 as this process starts them, that
// run none, and `unhookedOnce` has only the first turn across processes run
// none, which leaves that file. A cancel kills the hook a turn waits on. `addsFirst` is a skill directory a session without a
// gateway creates just before its first prompt.
// `commands` are listed just after a session opens beside those it has.
// `launches` is a file that gains one JSON line per start: its arguments, whether a
// gateway was set, and whether an SSH variable was.
//   { update: {...} }           send one session/update
//   { log: text }               add a line to the server's log under $HOME, as agy 1.6.3 names it
//   { permission: toolCallId }  ask approval, then report the answer received
//   { turn: true }              start an automatic turn in the same conversation
//   { turn: path }              start a subagent's turn, working in that directory too
//   { add: path }               create a skill directory
//   { checkpoint: text }        add the step agy records a compaction in (agy 1.6.4), holding the summary
//   { listSkills: true }        send the names of the skills listed this turn
//   { echo: true }              send the prompt's text back as a message chunk
//   { raw: "..." }              write a line as it stands
//   { stderr: "..." }           write to stderr
//   { untilCancelled: true }    wait for session/cancel, end the turn `cancelled`
//   { untilExists: path }       wait until the file exists, then go on
//   { stop: "refusal" }         end the turn with this stop reason
//   { error: { code, message } } end the turn with a JSON-RPC error
//   { result: {...} }           send a custom prompt result
//   { reply: true }             answer the prompt `end_turn` now and go on, as agy does while a command runs
//   { exit: code }              exit at once, the turn unanswered
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout } from "node:timers";
import { createInterface } from "node:readline";

const script = JSON.parse(process.env.SCRIPTED_ACP_AGENT ?? "{}");
const turns = script.turns ?? [];
const LEVELS = {
  "tiered-model": ["low", "medium", "high"],
  "single-level-model": [],
  "gpt-oss-120b-medium": []
};
const USAGE = { inputTokens: 100, outputTokens: 7, cachedReadTokens: 40, cachedWriteTokens: 0, thoughtTokens: 3, totalTokens: 110 };

const DEFAULT_TOOLS = [
  "read_file", "run_command", "manage_task", "update_steps", "send_message", "schedule", "invoke_subagent", "define_subagent",
  "manage_subagents", "write_file", "edit_file", "search_web", "run_workflow", "swarm", "ask_question"
];
const gateway = process.env.AGY_LLM_GATEWAY_URL;
const overSsh = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"].some((name) => process.env[name]);
const argument = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const loadedSurface = (workspaces) => loadSurface(argument("--agent"), argument("--add-dir"), workspaces);
if (script.launches !== undefined) {
  appendFileSync(script.launches, `${JSON.stringify({ args: process.argv.slice(2), gateway: gateway !== undefined, ssh: overSsh })}\n`);
}

const entriesOf = (directory) => (directory !== undefined && existsSync(directory) ? readdirSync(directory).map((name) => path.join(directory, name)) : []);
/** The workspaces the session was started with beyond its own directory and the first it was given. */
const furtherDirectories = process.argv.filter((_, index) => process.argv[index - 1] === "--add-dir").slice(1);

/** The commands, tools and skills a session has under the agent and directory it was started with. */
function loadSurface(agent, directory, workspaces = furtherDirectories) {
  const loaded = { commands: ["goal", "swarm"], tools: DEFAULT_TOOLS, skills: [
    ...(script.skills ?? []),
    ...(gateway === undefined ? script.signedInSkills ?? [] : []),
    ...entriesOf(script.skillsFrom),
    ...workspaces.flatMap((workspace) => entriesOf(path.join(workspace, ".agents", "skills")))
  ] };
  if (directory !== undefined) {
    const root = path.join(directory, ".agents");
    if (existsSync(path.join(root, "skills"))) loaded.commands.push(...readdirSync(path.join(root, "skills")));
    if (existsSync(path.join(root, "skills.json"))) {
      const { exclude } = JSON.parse(readFileSync(path.join(root, "skills.json"), "utf8"));
      loaded.skills = loaded.skills.filter((skill) => !exclude.includes(path.basename(skill)));
    }
    const fails = script.agentsFail === true || (script.agentsFail === "signed-in" && gateway === undefined);
    if (agent !== undefined && !fails) {
      const definition = readFileSync(path.join(root, "agents", `${agent}.md`), "utf8");
      const field = (name) => JSON.parse(new RegExp(`^${name}: (.*)$`, "m").exec(definition)[1]);
      loaded.tools = [...field("tools"), ...(script.stillOffers ?? [])];
      loaded.commands = ["schedule", ...field("skills").map((skill) => path.basename(skill))];
    }
  }
  loaded.skills = [...loaded.skills, ...(script.unhideable ?? []), ...entriesOf(script.unhideableFrom)];
  return loaded;
}
const surface = loadedSurface();

/** Starts a turn: gathers its skills, then runs its hook. Returns what it gathered, or null where the hook stopped it. */
async function startTurn(conversationId, workspaces = furtherDirectories) {
  const turn = turnsStarted++;
  const gathered = loadedSurface(workspaces);
  const manifest = path.join(argument("--add-dir") ?? "", ".agents", "hooks.json");
  const once = gateway === undefined && script.unhookedOnce !== undefined && !existsSync(script.unhookedOnce);
  if (once) writeFileSync(script.unhookedOnce, "");
  const runs = !once && !(gateway === undefined && script.unhooked?.includes(turn)) && script.hooks !== "never" && !(script.hooks === "signed-out" && gateway === undefined);
  if (argument("--add-dir") === undefined || !existsSync(manifest) || !runs) return gathered;
  const [{ command }] = Object.values(JSON.parse(readFileSync(manifest, "utf8")))[0].PreInvocation;
  const child = spawn("sh", ["-c", `exec ${command}`], { stdio: ["pipe", "pipe", "ignore"] });
  const session = sessions.get(conversationId);
  if (session !== undefined) session.hook = child;
  child.stdin.end(JSON.stringify({
    hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: stepsOf(conversationId).length, conversationId, cwd: process.cwd(), workspacePaths: [process.cwd(), ...workspaces]
  }));
  let output = "";
  for await (const chunk of child.stdout) output += chunk;
  if (output === "") return null;
  return JSON.parse(output).terminationBehavior === "terminate" && script.hooks !== "unheeded" ? null : gathered;
}

/** Sends a turn's model requests to the stand-in gateway and ends the turn as its refusal does. */
async function playGatewayTurn(id, sessionId) {
  const post = (body) => globalThis.fetch(`${gateway}/v1beta/models/m:streamGenerateContent`, { method: "POST", body: JSON.stringify(body) });
  const gathered = await startTurn(sessionId);
  if (gathered === null) return send({ id, result: { stopReason: "end_turn" } });
  const { skills, tools } = gathered;
  const listing = skills.map((skill) => `- ${path.basename(skill)} (${skill}/SKILL.md): Does something.\n`).join("");
  await post({ contents: [], systemInstruction: { parts: [{ text: "Name this conversation." }] } });
  await post({
    contents: [],
    systemInstruction: { parts: [{ text: `<identity>\n</identity>\n${listing === "" ? "" : `<skills>\nAvailable skills:\n${listing}</skills>\n`}` }] },
    tools: [{ functionDeclarations: tools.map((name) => ({ name })) }]
  });
  process.stdout.write(update(sessionId, { sessionUpdate: "agent_message_chunk", messageId: "notice", content: { type: "text", text: "\n⚠ refused\n" } }));
  send({ id, result: { stopReason: "end_turn" } });
}

const sessions = new Map();
const awaitingClient = new Map();
let nextRequestId = 0;
let turnsPlayed = 0;
let turnsStarted = 0;
/** The index in `turns` of the turn being played. */
let turnIndex = 0;

function nextTurn() {
  if (script.counter === undefined) {
    turnIndex = turnsPlayed++;
  } else {
    turnIndex = existsSync(script.counter) ? Number(readFileSync(script.counter, "utf8")) : 0;
    writeFileSync(script.counter, String(turnIndex + 1));
  }
  return turns[turnIndex] ?? [];
}

/** Adds an entry to the server's log. */
function serverLog(text) {
  const logs = path.join(process.env.HOME || homedir(), ".gemini", "antigravity-cli", "log");
  mkdirSync(logs, { recursive: true });
  appendFileSync(path.join(logs, `acp-server-20261223_183151-${process.pid}.log`), `E1223 18:31:52.459176     339 errorreport.go:271] ${text}\n`);
}
for (const renewal of script.renewals ?? []) serverLog(renewal);

const frame = (value) => `${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`;
const send = (value) => process.stdout.write(frame(value));
const update = (sessionId, body) => frame({ method: "session/update", params: { sessionId, update: body } });

/** The models the session being opened lists. */
function listedModels() {
  if (script.modelLists === undefined) return Object.keys(LEVELS);
  const { lists, opened } = script.modelLists;
  appendFileSync(opened, ".");
  return lists[Math.min(readFileSync(opened, "utf8").length, lists.length) - 1];
}

function configOptions(session) {
  const select = (id, currentValue, values) => ({
    id, name: id, category: id, type: "select", currentValue, options: values.map((value) => ({ value, name: value }))
  });
  if (script.modelListOnce !== undefined && !existsSync(script.modelListOnce)) return [select("mode", "default", ["default", "plan"])];
  const levels = LEVELS[session.model];
  return [
    select("model", session.model, session.offered),
    ...(levels.length > 0 ? [select("thought_level", session.level, levels)] : []),
    select("mode", "default", ["default", "plan"])
  ];
}

function setConfigOption(id, session, { configId, value }) {
  if (configId === "model" && session.offered.includes(value)) {
    session.model = value;
    session.level = LEVELS[value].includes(session.level) ? session.level : LEVELS[value].at(-1);
  } else if (configId === "model") {
    return send({ id, error: { code: -32602, message: `Unknown model ID: ${value}` } });
  } else if (configId === "thought_level" && LEVELS[session.model].includes(value)) {
    session.level = value;
  } else {
    return send({ id, error: { code: -32602, message: `Thinking level "${value}" is not offered for model "${session.model}"` } });
  }
  send({ id, result: { configOptions: configOptions(session) } });
}

const recordPath = (conversationId) =>
  path.join(process.env.HOME || homedir(), ".gemini", "antigravity-cli", "brain", conversationId, ".system_generated", "logs", "transcript_full.jsonl");
const stepsOf = (conversationId) => (existsSync(recordPath(conversationId)) ? readFileSync(recordPath(conversationId), "utf8").split("\n").filter(Boolean) : []);
const keepsRecord = script.record !== undefined || (argument("--add-dir") !== undefined && gateway === undefined && script.keepsNoRecord !== true);

/** Adds a step to agy's record of a conversation, where the session keeps one. */
function record(conversationId, source, type, content) {
  if (!keepsRecord) return;
  mkdirSync(path.dirname(recordPath(conversationId)), { recursive: true });
  const step = { step_index: stepsOf(conversationId).length, source, type, status: "DONE", created_at: new Date().toISOString(), content };
  appendFileSync(recordPath(conversationId), `${JSON.stringify(step)}\n`);
}
const recordResponse = (conversationId) => record(conversationId, "MODEL", "PLANNER_RESPONSE", script.record?.modelMessage ?? "Planned.");

/** Keeps the prompt as agy's record of the conversation keeps it. */
function recordUserInput(sessionId, prompt, bound) {
  const text = (prompt ?? []).map((block) => block.text ?? block.resource?.text ?? "").join("");
  const wrapped = Buffer.from(
    `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${new Date().toISOString().slice(0, 19)}Z.\n</ADDITIONAL_METADATA>`
  );
  const content = wrapped.length <= bound ? wrapped.toString() :
    `${wrapped.subarray(0, bound).toString()}\n<truncated ${wrapped.length - bound} bytes>\n\n` +
    "NOTE: The output was truncated because it was too long. Use a more targeted query or a smaller range to get the information you need.";
  record(sessionId, "USER_EXPLICIT", "USER_INPUT", content);
}

const sendUpdates = (sessionId, steps) => steps.forEach((step) => process.stdout.write(update(sessionId, step.update)));

async function playTurn(id, sessionId, prompt, steps) {
  const session = sessions.get(sessionId);
  let stopReason = "end_turn";
  let replied = false;
  const leave = (left, usage) => {
    session.left = left;
    if (!replied) send({ id, result: { stopReason: session.cancelRequested ? "cancelled" : "end_turn", ...usage } });
  };
  let gathered = await startTurn(sessionId);
  if (gathered === null) return leave(steps);
  // agy 1.6.4 ends a bare /compact with no response of its model's.
  if (!(prompt?.length === 1 && prompt[0].text === "/compact")) recordResponse(sessionId);
  for (const [index, step] of steps.entries()) {
    if (step.add !== undefined) mkdirSync(step.add, { recursive: true });
    if (step.turn !== undefined) {
      const conversation = step.turn === true ? sessionId : `${sessionId}-subagent`;
      if (step.turn !== true) {
        record(sessionId, "MODEL", "GENERIC", "Created At: 2026-12-23T06:10:56Z\nCompleted At: 2026-12-23T06:10:56Z\n" +
          `Created the following subagent:\n{\n  "conversationId": "${conversation}",\n  "workspaceUris": []\n}`);
      }
      const start = () => (step.turn === true ? startTurn(conversation) : startTurn(conversation, [step.turn]));
      do gathered = await start(); while (gathered === null && argument("--agent") === undefined && !session.cancelRequested);
      if (gathered === null) return leave(steps.slice(index + 1), { usage: USAGE });
      record(conversation, "SYSTEM", "SYSTEM_MESSAGE", "The following is a <SYSTEM_MESSAGE> not actually sent by the user.");
      recordResponse(conversation);
    }
    if (step.checkpoint !== undefined) record(sessionId, "SYSTEM", "CHECKPOINT", step.checkpoint);
    if (step.log !== undefined) {
      serverLog(step.log);
    }
    if (step.update !== undefined) process.stdout.write(update(sessionId, step.update));
    if (step.listSkills === true) {
      const text = `skills: ${gathered.skills.map((skill) => path.basename(skill)).join(" ")}`;
      process.stdout.write(update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
    }
    if (step.echo === true) {
      const text = (prompt ?? []).map((block) => block.text ?? "").join("");
      process.stdout.write(update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
    }
    if (step.raw !== undefined) process.stdout.write(`${step.raw}\n`);
    if (step.stderr !== undefined) process.stderr.write(`${step.stderr}\n`);
    if (step.exit !== undefined) process.exit(step.exit);
    if (step.reply === true) {
      replied = true;
      send({ id, result: { stopReason, usage: USAGE } });
    }
    if (step.stop !== undefined) stopReason = step.stop;
    if (step.error !== undefined) return send({ id, error: step.error });
    if (step.result !== undefined) {
      send({ id, result: step.result });
      if (script.afterReply !== undefined) setTimeout(() => sendUpdates(sessionId, script.afterReply), 50);
      return;
    }
    if (step.permission !== undefined) {
      const requestId = String(++nextRequestId);
      const answered = new Promise((resolve) => awaitingClient.set(requestId, resolve));
      send({
        id: requestId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: step.permission, kind: "execute", status: "pending" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      });
      const answer = await answered;
      const allowed = answer.result?.outcome?.optionId === "allow";
      process.stdout.write(update(sessionId, {
        sessionUpdate: "tool_call_update", toolCallId: step.permission, status: allowed ? "completed" : "failed", rawOutput: { answer }
      }));
    }
    if (step.untilExists !== undefined) {
      while (!existsSync(step.untilExists)) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (step.untilCancelled === true) {
      await new Promise((resolve) => (session.cancelled = resolve));
      stopReason = "cancelled";
    }
  }
  if (!replied) send({ id, result: { stopReason, usage: USAGE } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, ...answer } = JSON.parse(line);
  if (method === undefined) return awaitingClient.get(id)?.(answer);
  if (method === "initialize") {
    return send({ id, result: { protocolVersion: script.protocolVersion ?? 1, agentCapabilities: {}, agentInfo: { name: "Scripted ACP agent", version: "0" }, authMethods: [] } });
  }
  if (method === "session/new") {
    if (script.unanswered === true) return;
    if (script.signedOut === true || (script.signInAfterFirstRefusal !== undefined && !existsSync(script.signInAfterFirstRefusal))) {
      if (script.signInAfterFirstRefusal !== undefined) writeFileSync(script.signInAfterFirstRefusal, "");
      return send({ id, error: { code: -32000, message: "Authentication required" } });
    }
    if (script.keyringSignIn !== undefined && (overSsh || script.keyringSignIn === "unanswered")) {
      serverLog(overSsh ? "Using file-based token storage because SSH session detected" : "Keyring LoadStoredToken timed out after 5s, falling back to file storage");
      return send({ id, error: { code: -32000, message: "Authentication required" } });
    }
    // agy names a session by a UUID; with a record, ids differ across agents as agy's do.
    const sessionId = script.sessionId ?? (!keepsRecord ? `session-${sessions.size + 1}` : `session-${process.pid}-${sessions.size + 1}`);
    const session = { model: "tiered-model", level: "high", cancelled: undefined, offered: listedModels() };
    sessions.set(sessionId, session);
    // One write, so the update can reach the client in the same read as the reply.
    return process.stdout.write(
      frame({ id, result: { sessionId, configOptions: configOptions(session), _meta: { scripted: { cwd: params.cwd } } } }) +
      update(sessionId, { sessionUpdate: "usage_update", used: 0, size: 1000 }) +
      (argument("--add-dir") === undefined && script.commands === undefined ? "" :
        update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [...surface.commands, ...(script.commands ?? [])].map((name) => ({ name, description: name })) }))
    );
  }
  const session = sessions.get(params?.sessionId);
  if (method === "session/set_config_option") return setConfigOption(id, session, params);
  if (method === "session/prompt" && gateway !== undefined) return void playGatewayTurn(id, params.sessionId);
  if (method === "session/prompt") {
    if (script.addsFirst !== undefined && turnsPlayed === 0) mkdirSync(script.addsFirst, { recursive: true });
    if (session !== undefined) session.cancelRequested = false;
    const steps = session?.left ?? nextTurn();
    if (session !== undefined) session.left = undefined;
    if (keepsRecord) {
      const bounds = [script.record?.bound ?? Infinity].flat();
      recordUserInput(params.sessionId, params.prompt, bounds[Math.min(turnIndex, bounds.length - 1)]);
    }
    return void playTurn(id, params.sessionId, params.prompt, steps);
  }
  if (method === "session/cancel") {
    if (session !== undefined) session.cancelRequested = true;
    session?.hook?.kill("SIGKILL");
    sendUpdates(params.sessionId, script.onCancel ?? []);
    return session?.cancelled?.();
  }
  send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
});
