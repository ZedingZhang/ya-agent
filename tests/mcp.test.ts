import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectMcp } from "../src/mcp";
import { loadMcpServers, mcpConfigPath } from "../src/mcp-config";
import { tempHome, type TempHome } from "./helpers";

describe("task-scoped MCP clients", () => {
  let home: TempHome;
  beforeEach(() => { home = tempHome(); });
  afterEach(() => { vi.unstubAllEnvs(); home.cleanup(); });
  function configure(server: Record<string, unknown>) {
    writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { fixture: server } }));
  }
  function log() { return readFileSync(join(home.path, "mcp-events.jsonl"), "utf8"); }
  const stdio = { command: process.execPath, args: [resolve("tests/mcp-server-fixture.cjs")] };

  it("loads names without starting a server and rejects ambiguous transports or unsafe endpoints", () => {
    expect(loadMcpServers().size).toBe(0);
    configure(stdio);
    expect([...loadMcpServers().keys()]).toEqual(["fixture"]);
    expect(existsSync(join(home.path, "mcp-events.jsonl"))).toBe(false);
    for (const server of [{ ...stdio, url: "https://example.com" }, { url: "http://example.com" },
      { url: "https://alice:password@example.com" }, { ...stdio, env: ["INVALID=key"] }]) {
      configure(server);
      expect(loadMcpServers).toThrow(/MCP server fixture/u);
    }
  });

  it("discovers every page, routes aliases to the original tool and closes the process", async () => {
    vi.stubEnv("YA_MCP_PRIVATE_TEST", "private");
    vi.stubEnv("YA_MCP_ENV_TEST", "allowed");
    configure({ ...stdio, env: ["YA_MCP_ENV_TEST"] });
    const confirm = vi.fn<() => boolean>().mockReturnValueOnce(false).mockReturnValue(true);
    const session = await connectMcp("fixture", confirm);
    try {
      const [first, second] = session.tools;
      expect(first!.function.name).toBe("mcp__fixture__echo_text");
      const alias = second!.function.name;
      expect(alias).toMatch(/^mcp__fixture__echo_text_[a-f0-9]{12}$/u);
      expect(second!.function.parameters.required).toEqual(["text"]);
      const call = session.handlers[alias]!;
      expect(JSON.parse(await call({ text: "denied" })).isError).toBe(true);
      expect(log()).not.toContain("denied");
      expect(JSON.parse(await call({ text: "error" }))).toEqual({ isError: true, content: ["error"], structuredContent: { tool: "echo.text" } });
      expect(confirm).toHaveBeenCalledWith("fixture", "echo.text", { text: "error" });
      expect(JSON.parse(await call({ text: "x".repeat(40_000) })).truncated).toBe(true);
      expect(log()).toContain('"inherited":false,"forwarded":"allowed"');
    } finally { await session.close(); }
    expect(log()).toContain('"closed":true');
  });

  it("closes a partially initialized server when discovery repeats a cursor", async () => {
    configure({ ...stdio, args: [...stdio.args, "--repeat-cursor"] });
    await expect(connectMcp("fixture", () => true)).rejects.toThrow("repeated a cursor");
    expect(log()).toContain('"closed":true');
  });

  it("cancels a pending approval before dispatch and interrupts an in-flight tool", async () => {
    configure(stdio);
    const approval = Promise.withResolvers<boolean>();
    const confirm = vi.fn().mockReturnValueOnce(approval.promise).mockReturnValue(true);
    const session = await connectMcp("fixture", confirm);
    try {
      const call = session.handlers.mcp__fixture__echo_text!;
      const controller = new AbortController();
      const pending = call({ text: "pending" }, controller.signal);
      controller.abort(new Error("stopped"));
      approval.resolve(true);
      await expect(pending).rejects.toThrow("stopped");
      expect(log()).not.toContain("pending");
      const next = new AbortController();
      const running = call({ text: "wait" }, next.signal);
      await vi.waitFor(() => expect(log()).toContain('"wait"'));
      next.abort();
      await expect(running).rejects.toThrow();
    } finally { await session.close(); }
    expect(log()).toContain('"closed":true');
  });

  it("uses the configured HTTP bearer token and ends the negotiated session", async () => {
    vi.stubEnv("YA_MCP_TOKEN_TEST", "test-token");
    const requests: { method?: string; auth?: string; session?: string | string[] }[] = [];
    const server = createServer(async (req, res) => {
      requests.push({ method: req.method, auth: req.headers.authorization, session: req.headers["mcp-session-id"] });
      if (req.method !== "POST") {
        res.writeHead(req.method === "DELETE" ? 200 : 405).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
      if (id === undefined) { res.writeHead(202).end(); return; }
      const result = method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "remote", version: "1" } }
        : method === "tools/list" ? { tools: [{ name: "ping", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: "pong" }] };
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": "demo-session" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing port");
      configure({ url: `http://127.0.0.1:${address.port}/mcp`, bearerTokenEnv: "YA_MCP_TOKEN_TEST" });
      const session = await connectMcp("fixture", () => true);
      try { expect(JSON.parse(await session.handlers.mcp__fixture__ping!({})).content).toEqual(["pong"]); }
      finally { await session.close(); }
      expect(requests.every((request) => request.auth === "Bearer test-token")).toBe(true);
      expect(requests.at(-1)).toMatchObject({ method: "DELETE", session: "demo-session" });
    } finally { await new Promise<void>((done) => server.close(() => done())); }
  });
});
