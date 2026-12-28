import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

interface GeminiRequest {
  labels?: { cascade_id?: string };
  contents: Array<{ parts: Array<{ text?: string }> }>;
}

interface Answer { text: string; input: number; output: number }

/** Serve the scripted model calls in order. agy's separate title requests never consume an answer. */
export async function startGeminiGateway(script: Answer[]) {
  const calls: Array<{ session: string; text: string }> = [];
  const server = createServer((request, response) => {
    if (request.method !== "POST" || !request.url?.includes(":streamGenerateContent")) {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      let message: GeminiRequest;
      try {
        message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as GeminiRequest;
      } catch {
        response.writeHead(400).end();
        return;
      }
      const session = message.labels?.cascade_id;
      const answer = session === undefined ? { text: "Test conversation", input: 10, output: 2 } : script[calls.length];
      if (session !== undefined) {
        calls.push({ session, text: message.contents.flatMap(({ parts }) => parts.map(({ text }) => text)).join("\n") });
      }
      if (!answer) {
        response.writeHead(400).end("unexpected model call");
        return;
      }
      const { text, input, output } = answer;
      const result = {
        candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: input, candidatesTokenCount: output, totalTokenCount: input + output }
      };
      response.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify(result)}\n\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    calls,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error));
      server.closeAllConnections();
    })
  };
}
