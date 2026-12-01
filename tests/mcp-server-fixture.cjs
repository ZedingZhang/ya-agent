const { appendFileSync } = require("node:fs");
const { createInterface } = require("node:readline");

const lines = createInterface({ input: process.stdin });
const log = (event) => appendFileSync("mcp-events.jsonl", JSON.stringify(event) + "\n");
const tool = (name) => ({
  name,
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
});
lines.on("close", () => log({ closed: true }));
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let result;
  if (method === "initialize") {
    log({ started: true, inherited: Boolean(process.env.YA_MCP_PRIVATE_TEST), forwarded: process.env.YA_MCP_ENV_TEST });
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
  } else if (method === "tools/list") {
    if (process.argv.includes("--repeat-cursor")) {
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [], nextCursor: "same" } }));
      return;
    }
    result = params.cursor ? { tools: [tool("echo.text")] } : { tools: [tool("echo_text")], nextCursor: "more" };
  } else if (method === "tools/call") {
    log({ tool: params.name, args: params.arguments });
    if (params.arguments.text === "wait") return;
    result = {
      content: [{ type: "text", text: params.arguments.text }],
      structuredContent: { tool: params.name },
      isError: params.arguments.text === "error",
    };
  } else {
    throw new Error("Unexpected method " + method);
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});
