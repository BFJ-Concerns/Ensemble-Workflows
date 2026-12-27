import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** One model request Codex sent, as the provider answered it. */
export interface AnsweredRequest {
  /** The request's messages in order. */
  messages: { role: string; text: string }[];
  /** Whether the request asks the service to compact the conversation itself. */
  serviceCompaction: boolean;
  /** What the answer said the request spent. */
  totalTokens: number;
}

export interface AnsweringProvider {
  /** Any path under this address that ends in `/responses` is answered. */
  readonly baseUrl: string;
  requests(): readonly AnsweredRequest[];
  close(): Promise<void>;
}

const OUTPUT_TOKENS = 10;

/**
 * A loopback Responses provider that answers every request Codex sends, so
 * a real `codex` can hold a conversation with no model and no account. The
 * nth request is answered "answer n" and told it read `inputTokens(n)`; one
 * that asks the service to compact is answered with a compaction instead.
 */
export async function startAnsweringProvider(inputTokens: (request: number) => number): Promise<AnsweringProvider> {
  const answered: AnsweredRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.method !== "POST") {
        response.writeHead(404).end();
        return;
      }
      const { input } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { input: { type?: string; role?: string; content?: { text?: string }[] }[] };
      const read = inputTokens(answered.length + 1);
      const totalTokens = read + OUTPUT_TOKENS;
      const serviceCompaction = input.some(({ type }) => type === "compaction_trigger");
      answered.push({
        serviceCompaction,
        messages: input.map(({ role = "", content = [] }) => ({ role, text: content.map(({ text = "" }) => text).join("\n") })),
        totalTokens
      });
      const id = `answer-${answered.length}`;
      const send = (type: string, fields: object): void => {
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
      };
      response.writeHead(200, { "content-type": "text/event-stream" });
      send("response.created", { response: { id } });
      send("response.output_item.done", {
        item: serviceCompaction ? { type: "compaction", encrypted_content: "compacted" } : { type: "message", role: "assistant", id, content: [{ type: "output_text", text: `answer ${answered.length}` }] }
      });
      send("response.completed", { response: { id, usage: {
        input_tokens: read, input_tokens_details: { cached_tokens: 0 },
        output_tokens: OUTPUT_TOKENS, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: totalTokens
      } } });
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests: () => answered,
    close: () => new Promise((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => (error === undefined ? resolve() : reject(error)));
    })
  };
}
