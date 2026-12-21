import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dataHome } from "./config";
import { isRecord } from "./guards";

export type McpServer = { command: string; args: string[]; env: string[] } | { url: URL; bearerTokenEnv?: string };

export function isMcpServerName(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,32}$/u.test(value);
}

export const MAX_MCP_SERVERS = 8;

/** A non-empty list of distinct server names, as one task may connect. */
export function isMcpServerList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_MCP_SERVERS
    && value.every(isMcpServerName) && new Set(value).size === value.length;
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function envName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(value);
}

export function mcpConfigPath(): string {
  return join(dataHome(), "mcp.json");
}

export function loadMcpServers(): Map<string, McpServer> {
  const path = mcpConfigPath();
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw new Error(`Could not read ${path}.`, { cause: error });
  }
  let config: unknown;
  try { config = JSON.parse(raw); }
  catch { throw new Error(`Invalid JSON in ${path}.`); }
  if (!isRecord(config) || !isRecord(config.mcpServers)) throw new Error(`Expected an mcpServers object in ${path}.`);
  const servers = new Map<string, McpServer>();
  for (const [name, entry] of Object.entries(config.mcpServers)) {
    if (!isMcpServerName(name)) throw new Error("MCP server names must use 1–32 letters, digits, hyphens or underscores.");
    if (!isRecord(entry)) throw new Error(`Invalid configuration for MCP server ${name}.`);
    const { command, args = [], env = [], url, bearerTokenEnv } = entry;
    if (typeof command === "string" && command.trim() && stringList(args) && stringList(env) && env.every(envName)
      && Object.keys(entry).every((key) => ["command", "args", "env"].includes(key))) {
      servers.set(name, { command, args, env });
    } else if (typeof url === "string" && URL.canParse(url) && (bearerTokenEnv === undefined || envName(bearerTokenEnv))
      && Object.keys(entry).every((key) => ["url", "bearerTokenEnv"].includes(key))) {
      const endpoint = new URL(url);
      const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
      if (endpoint.username || endpoint.password || endpoint.hash || !(endpoint.protocol === "https:" || (loopback && endpoint.protocol === "http:"))) {
        throw new Error(`MCP server ${name} requires HTTPS or loopback HTTP, without embedded credentials or fragments.`);
      }
      servers.set(name, { url: endpoint, bearerTokenEnv });
    } else {
      throw new Error(`Check the transport settings for MCP server ${name} in ${path}.`);
    }
  }
  return servers;
}
