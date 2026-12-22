import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isSensitive } from "../src/local-files";

describe("sensitive paths", () => {
  it.each([
    "secrets.json", "secrets.yaml", "Secrets.YML", "client_secret.json", "app-secrets.toml", "clientSecret.json",
    "secrets.prod.yaml", "secret_key.txt", "secret-keys.json", ".secrets", ".secrets.json", "secrets", "secret",
    "db.secret", "prod.secrets", "secrets.json.bak", ".env", ".env.local", "id_rsa", "server.key", "mcp.json", "command-rules.json", "ya-hooks.json",
  ])("blocks %s", (name) => {
    expect(isSensitive(join("repo", "config", name))).toBe(true);
  });

  it.each([
    "secrets.ts", "secret-manager.go", "SecretStore.java", "secret_scanning.yml", "secret-scanning.yaml",
    "secretary.md", "secrets_test.py", "rotate-secrets.sh", "secret-manager", "secrets.yaml.example",
  ])("allows %s", (name) => {
    expect(isSensitive(join("repo", "src", name))).toBe(false);
  });

  it("still blocks every path inside .git", () => {
    expect(isSensitive(join("repo", ".git", "config"))).toBe(true);
  });
});
