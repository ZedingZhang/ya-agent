import { createHash } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { abortable } from "./cancellation";
import type { FetchLike } from "./deepseek";
import { dataHome } from "./config";
import { loadMcpServers, mcpConfigPath, type McpServer } from "./mcp-config";
import { isApproved, refusal, type ApprovalDecision } from "./local-tools";
import type { ToolArguments, ToolDefinition, ToolHandler } from "./types";
import { VERSION } from "./version";

export interface McpToolSet {
  tools: ToolDefinition[];
  handlers: Record<string, ToolHandler>;
}
/** "task" also approves later calls of the same tool in this task. */
export type ConfirmMcpCall = (server: string, tool: string, args: ToolArguments) => ApprovalDecision | Promise<ApprovalDecision>;

class CatalogError extends Error {}

function envValue(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set the MCP server's environment variable ${name}.`);
  return value;
}

function transportFor(server: McpServer, fetcher: FetchLike) {
  if ("url" in server) {
    const { StreamableHTTPClientTransport }: typeof import("@modelcontextprotocol/sdk/client/streamableHttp.js") = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const headers = server.bearerTokenEnv ? { Authorization: `Bearer ${envValue(server.bearerTokenEnv)}` } : undefined;
    return new StreamableHTTPClientTransport(server.url, {
      requestInit: { headers },
      fetch: (input, init) => fetcher(input, { ...init, credentials: "omit", redirect: "error" }),
    });
  }
  const { StdioClientTransport }: typeof import("@modelcontextprotocol/sdk/client/stdio.js") = require("@modelcontextprotocol/sdk/client/stdio.js");
  return new StdioClientTransport({
    command: server.command, args: server.args, cwd: dataHome(), stderr: "ignore",
    env: Object.fromEntries(server.env.map((key) => [key, envValue(key)])),
  });
}

function modelToolName(server: string, tool: string): string {
  const name = `mcp__${server}__${tool}`;
  if (/^[A-Za-z0-9_-]{1,64}$/u.test(name)) return name;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 12);
  return `${name.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 51)}_${hash}`;
}

function formatResult(result: CallToolResult): string {
  const content = result.content.map((part) => {
    if (part.type === "text") return part.text;
    if (part.type === "resource_link") return { uri: part.uri, name: part.name };
    if (part.type === "resource" && "text" in part.resource) return { uri: part.resource.uri, text: part.resource.text };
    return { omitted: part.type };
  });
  const isError = result.isError === true;
  const text = JSON.stringify({ isError, content, structuredContent: result.structuredContent });
  return text.length <= 32_768 ? text : JSON.stringify({ isError, truncated: true, preview: text.slice(0, 32_768) });
}

export async function connectMcp(
  name: string, confirm: ConfirmMcpCall, signal?: AbortSignal, fetcher: FetchLike = fetch,
): Promise<McpToolSet & { close(): Promise<void> }> {
  signal?.throwIfAborted();
  const server = loadMcpServers().get(name);
  if (!server) throw new Error(`Unknown MCP server. Check ya mcp list or ${mcpConfigPath()}.`);
  const { Client }: typeof import("@modelcontextprotocol/sdk/client/index.js") = require("@modelcontextprotocol/sdk/client/index.js");
  const { CallToolResultSchema }: typeof import("@modelcontextprotocol/sdk/types.js") = require("@modelcontextprotocol/sdk/types.js");
  const transport = transportFor(server, fetcher);
  const client = new Client({ name: "ya-agent", version: VERSION });
  const close = async (): Promise<void> => {
    try {
      if ("terminateSession" in transport && transport.sessionId) {
        await abortable(transport.terminateSession(), AbortSignal.timeout(2_000));
      }
    } catch { /* Some servers do not support session deletion. Always close the local transport. */ }
    finally { await client.close(); }
  };
  const timeout = AbortSignal.timeout(15_000);
  const startup = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let phase = "initialize";
  const tools: ToolDefinition[] = [];
  const handlers: Record<string, ToolHandler> = Object.create(null);
  const allowedForTask = new Set<string>();
  try {
    await abortable(client.connect(transport, { signal: startup }), startup);
    phase = "list tools";
    if (!client.getServerCapabilities()?.tools) throw new CatalogError("Server does not advertise tools.");
    let cursor: string | undefined;
    const cursors = new Set<string>();
    do {
      const page = await client.listTools({ cursor }, { signal: startup });
      for (const tool of page.tools) {
        if (tool.execution?.taskSupport === "required") continue;
        const alias = modelToolName(name, tool.name);
        if (Object.hasOwn(handlers, alias)) throw new CatalogError("Duplicate tool name in MCP catalog.");
        if (tools.length >= 128) throw new CatalogError("MCP catalog exceeds the model's 128-tool limit.");
        const parameters = { ...tool.inputSchema, properties: tool.inputSchema.properties ?? {} };
        tools.push({ type: "function", function: { name: alias, description: tool.description ?? tool.name, parameters } });
        handlers[alias] = async (args, callSignal) => {
          const active = signal && callSignal ? AbortSignal.any([signal, callSignal]) : callSignal ?? signal;
          active?.throwIfAborted();
          const approved = allowedForTask.has(tool.name) || await abortable(Promise.resolve(confirm(name, tool.name, args)), active);
          active?.throwIfAborted();
          if (approved === "task") allowedForTask.add(tool.name);
          if (!isApproved(approved)) return JSON.stringify({ isError: true, content: [refusal(approved, "MCP call denied by user.")] });
          const result = await client.request({ method: "tools/call", params: { name: tool.name, arguments: args } },
            CallToolResultSchema, { signal: active, timeout: 60_000 });
          return formatResult(result);
        };
      }
      cursor = page.nextCursor;
      if (cursor !== undefined && cursors.has(cursor)) throw new CatalogError("MCP catalog repeated a cursor.");
      if (cursor !== undefined) cursors.add(cursor);
    } while (cursor !== undefined);
    if (!tools.length) throw new CatalogError("Server has no callable tools.");
    return { tools, handlers, close };
  } catch (error) {
    await close();
    signal?.throwIfAborted();
    // Transport errors can contain response bodies or URLs with credentials.
    const reason = timeout.aborted ? "Startup exceeded 15 seconds." : error instanceof CatalogError ? error.message : "Check the server configuration and availability.";
    throw new Error(`Could not ${phase} on MCP server ${name}. ${reason}`, { cause: error });
  }
}

/** Connects every named server at once. If any fails, the others are closed and its error is thrown. */
export async function connectMcpServers(
  names: readonly string[], confirm: ConfirmMcpCall, signal?: AbortSignal, fetcher: FetchLike = fetch,
): Promise<McpToolSet & { close(): Promise<void> }> {
  const settled = await Promise.allSettled(names.map((name) => connectMcp(name, confirm, signal, fetcher)));
  const sessions = settled.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
  const close = async (): Promise<void> => { await Promise.allSettled(sessions.map((session) => session.close())); };
  try {
    const failure = settled.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
    const tools = sessions.flatMap((session) => session.tools);
    if (tools.length > 128) throw new Error("The selected MCP servers together exceed the model's 128-tool limit.");
    const handlers: Record<string, ToolHandler> = Object.create(null);
    for (const [alias, handler] of sessions.flatMap((session) => Object.entries(session.handlers))) {
      if (Object.hasOwn(handlers, alias)) throw new Error(`Two MCP servers expose the same tool name ${alias}.`);
      handlers[alias] = handler;
    }
    return { tools, handlers, close };
  } catch (error) {
    await close();
    throw error;
  }
}
