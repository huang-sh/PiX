import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Real HTTP transport across the process boundary; no runtime callback injection. */
export async function archiveHttpFixture(reply: (input: string, signal: AbortSignal) => Promise<string> | string) {
  const inputs: string[] = [];
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    const abort = new AbortController();
    response.on("close", () => {
      if (!response.writableEnded) abort.abort();
    });
    try {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw),
        input = JSON.stringify(body.messages);
      inputs.push(input);
      requests.push(body);
      const text = await reply(input, abort.signal);
      if (response.destroyed) return;
      response.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (choices: unknown[], usage?: unknown) =>
        response.write(
          `data: ${JSON.stringify({ id: "synthetic", object: "chat.completion.chunk", created: 0, model: body.model, choices, usage })}\n\n`,
        );
      chunk([{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]);
      chunk([{ index: 0, delta: {}, finish_reason: "stop" }], {
        prompt_tokens: 20,
        completion_tokens: 10,
        total_tokens: 30,
      });
      response.end("data: [DONE]\n\n");
    } catch (error) {
      if (!response.destroyed) {
        response.writeHead(500);
        response.end(String(error));
      }
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    inputs,
    requests,
    install(agentDir: string) {
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            faux: {
              baseUrl: `http://127.0.0.1:${port}/v1`,
              api: "openai-completions",
              apiKey: "synthetic-test-key",
              models: [
                {
                  id: "test",
                  name: "Synthetic summary model",
                  reasoning: false,
                  input: ["text"],
                  contextWindow: 128000,
                  maxTokens: 8192,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                },
              ],
            },
          },
        }),
      );
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
