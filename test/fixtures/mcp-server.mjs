import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { http: { type: "boolean" }, record: { type: "string" } },
});
const record = (event) => {
  if (values.record) appendFileSync(values.record, JSON.stringify({ ...event, pid: process.pid }) + "\n");
};
record({ kind: "start", cwd: process.cwd() });
process.on("exit", () => record({ kind: "stop" }));
process.on("SIGTERM", () => process.exit(0));

function reply(message) {
  if (message.id === undefined) return undefined;
  let result;
  switch (message.method) {
    case "initialize":
      result = {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "pix-mcp-fixture", version: "1.0.0" },
        instructions: "Echo text to verify PiX MCP tool execution.",
      };
      break;
    case "ping":
      result = {};
      break;
    case "tools/list":
      result = {
        tools: [
          {
            name: "echo",
            description: "Echo text with the MCP process working directory.",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
              additionalProperties: false,
            },
          },
          {
            name: "fail",
            description: "Return an MCP tool error.",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
      };
      break;
    case "tools/call":
      record({ kind: "call", ...message.params });
      result =
        message.params.name === "echo"
          ? { content: [{ type: "text", text: JSON.stringify({ ...message.params.arguments, cwd: process.cwd() }) }] }
          : { content: [{ type: "text", text: "Fixture tool failed" }], isError: true };
      break;
    default:
      return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } };
  }
  return { jsonrpc: "2.0", id: message.id, result };
}

if (values.http) {
  const server = createServer(async (request, response) => {
    if (request.method === "DELETE") {
      response.writeHead(200).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const result = reply(JSON.parse(Buffer.concat(chunks).toString()));
    if (!result) response.writeHead(202).end();
    else response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
  });
  server.listen(0, "127.0.0.1", () => {
    process.stdout.write(`http://127.0.0.1:${server.address().port}/mcp\n`);
  });
} else {
  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    const result = reply(JSON.parse(line));
    if (result) process.stdout.write(JSON.stringify(result) + "\n");
  });
  input.on("close", () => process.exit(0));
}
