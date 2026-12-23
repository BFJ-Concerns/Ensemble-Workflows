import { randomUUID } from "node:crypto";
import net from "node:net";

/** A model call agy is about to make, in a sent message's turn, an automatic follow-up or a subagent's own turn. */
export interface AgyModelCall {
  conversation: string;
  /** Which call of its turn this is: 0 starts the turn. */
  invocation: number;
  /** How many steps agy's record of the conversation holds as the call begins, so its response is at this index or later. */
  steps: number;
  /** The directories the turn works in, which are where its project skills come from. */
  workspaces: string[];
}

/**
 * Whether a turn may call its model, asked as it starts. A judge that rejects
 * stops the turn. It is told of the turn's later calls too, which its answer
 * does not stop. `gone` aborts where the hook goes before it is answered: agy
 * ends a hook's process at once when the turn it holds is cancelled.
 */
export type AgyTurnJudge = (call: AgyModelCall, gone: AbortSignal) => Promise<boolean>;

/** One agy process's place at the gate. */
export interface AgyGatePass {
  /** The variable that process is started with, which its hook asks by. */
  env: Record<string, string>;
  /** Stops every later turn of that process. */
  close(): void;
}

const PASS_VARIABLE = "AGY_TURN_GATE";
/**
 * Decided: how long the hook waits for its answer. It is longer than a strip
 * may take to confirm and shorter than agy's own bound on the hook, because
 * agy lets the turn go ahead when a hook times out.
 */
const ANSWER_MS = 90_000;
const HOOK_TIMEOUT_S = 120;

/**
 * agy runs this before every model call of a session, and `terminate` stops
 * the turn before the model is called. agy lets the turn go ahead on output
 * it cannot read, so the script answers whatever happens to it, and stops
 * the turn unless told otherwise. agy gathers its skills once, as the turn
 * starts, so a later call goes on whatever the answer: it is reported, so
 * that agy's record can be read for a call that ran without the hook.
 */
const HOOK_SCRIPT = `import net from "node:net";
let answer = { terminationBehavior: "terminate" };
try {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const { invocationNum, initialNumSteps, conversationId, cwd, workspacePaths } = JSON.parse(input);
  if (invocationNum > 0) answer = {};
  const [port, pass] = process.env.${PASS_VARIABLE}.split(":");
  const socket = net.connect(Number(port), "127.0.0.1");
  socket.setTimeout(${ANSWER_MS}, () => socket.destroy(new Error("no answer")));
  const workspaces = [cwd, ...(workspacePaths ?? [])].filter((directory) => typeof directory === "string");
  const call = { conversation: conversationId, invocation: invocationNum, steps: initialNumSteps, workspaces };
  socket.write(JSON.stringify({ pass, ...call }) + "\\n");
  let reply = "";
  for await (const chunk of socket) reply += chunk;
  if (reply === "go") answer = {};
} catch {
  // Nobody answered, so a turn that was starting stops.
}
process.stdout.write(JSON.stringify(answer) + "\\n");
`;

/** The file agy reads its hooks from, and the script the hook runs, for a directory agy loads. */
export function gateHook(scriptPath: string): { script: string; hooks: string } {
  const command = [process.execPath, scriptPath].map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
  return {
    script: HOOK_SCRIPT,
    hooks: JSON.stringify({ "ensemble-turn-gate": { PreInvocation: [{ type: "command", command, timeout: HOOK_TIMEOUT_S }] } })
  };
}

/**
 * Where the hooks of this run's agy processes ask whether a turn may start:
 * a listener on this machine's loopback address, opened with the first pass.
 */
export class AgyTurnGate {
  /** Each pass's judge. */
  #judges = new Map<string, AgyTurnJudge>();
  #sockets = new Set<net.Socket>();
  #listening: Promise<net.Server> | null = null;

  async admit(judge: AgyTurnJudge): Promise<AgyGatePass> {
    const { port } = (await (this.#listening ??= this.#listen())).address() as net.AddressInfo;
    const pass = randomUUID();
    this.#judges.set(pass, judge);
    return { env: { [PASS_VARIABLE]: `${port}:${pass}` }, close: () => { this.#judges.delete(pass); } };
  }

  async close(): Promise<void> {
    this.#judges.clear();
    const server = await this.#listening?.catch(() => undefined);
    if (server === undefined) return;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const socket of this.#sockets) socket.destroy();
    await closed;
  }

  async #listen(): Promise<net.Server> {
    const server = net.createServer((socket) => this.#serve(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    }).catch((error: unknown) => {
      // The next pass tries again.
      this.#listening = null;
      throw error;
    });
    // The run's own work decides how long the process lives.
    server.unref();
    return server;
  }

  #serve(socket: net.Socket): void {
    this.#sockets.add(socket);
    const gone = new AbortController();
    let answered = false;
    socket.on("close", () => {
      this.#sockets.delete(socket);
      if (!answered) gone.abort();
    });
    // A hook whose agy was stopped is gone before its answer.
    socket.on("error", () => undefined);
    socket.setEncoding("utf8");
    let question = "";
    socket.on("data", (chunk) => {
      const complete = question.includes("\n");
      question += chunk;
      if (!complete && question.includes("\n")) {
        void this.#answer(question, gone.signal).then((go) => {
          answered = true;
          socket.end(go ? "go" : "stop");
        });
      }
    });
  }

  async #answer(question: string, gone: AbortSignal): Promise<boolean> {
    try {
      const { pass, ...call } = JSON.parse(question) as AgyModelCall & { pass: string };
      return await this.#judges.get(pass)?.(call, gone) ?? false;
    } catch {
      return false;
    }
  }
}
