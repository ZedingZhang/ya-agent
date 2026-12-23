import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli";
import type { CliIo } from "../src/cli/types";
import { DeepSeekClient, SUMMARY_HEADING, type FetchLike, type ModelReply } from "../src/deepseek";
import { redactSecrets, SessionLog } from "../src/sessions";
import type { ChatMessage } from "../src/types";
import { tempHome, type TempHome } from "./helpers";

class Capture extends Writable {
  output = "";
  constructor(readonly isTTY: boolean) { super(); }
  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: () => void): void {
    this.output += chunk.toString();
    callback();
  }
}

/** Answers run out like a closed terminal: the next prompt rejects. */
function terminal(isTTY: boolean, answers: string[] = []) {
  const stdin = Object.assign(new PassThrough(), { isTTY });
  const stdout = new Capture(isTTY);
  const stderr = new Capture(isTTY);
  const io: CliIo = {
    stdin, stdout, stderr,
    prompt: async () => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error("Input closed.");
      return answer;
    },
  };
  return { io, stdout, stderr };
}

/** Records the conversation each request carries, without the system prompt and supplied context. */
function recordingClient(answer: (task: string) => string | Error) {
  const requests: ChatMessage[][] = [];
  const reply = (messages: ChatMessage[]): ModelReply => {
    requests.push(messages);
    const task = String(messages.at(-1)?.content);
    const content = answer(task);
    if (content instanceof Error) throw content;
    return { content, toolCalls: [], usage: {}, assistantMessage: { role: "assistant", content } };
  };
  const client = {
    completeStream: async (messages: ChatMessage[], _config: unknown, _tokens: number, onContent: (text: string) => void) => {
      const result = reply(messages);
      onContent(result.content);
      return result;
    },
    runWithTools: async (messages: ChatMessage[]) => reply(messages),
  } as unknown as DeepSeekClient;
  const turns = (index: number): Array<{ role: string; content: unknown }> => requests[index]!
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map(({ role, content }) => ({ role, content }));
  return { client, requests, turns };
}

/** Dates the saved sessions a minute back: Windows can give files written within some 15 ms the same time. */
function ageSessions(home: TempHome): void {
  const folder = join(home.path, "cli-conversations");
  const before = new Date(Date.now() - 60_000);
  for (const name of readdirSync(folder)) utimesSync(join(folder, name), before, before);
}

const runtime = (client: DeepSeekClient) => ({ loadApiKey: () => "key", loadAccountCredential: () => undefined, createClient: () => client });

describe("CLI conversations", () => {
  let home: TempHome;
  beforeEach(() => { home = tempHome(); });
  afterEach(() => home.cleanup());

  it("continues the saved conversation with -c and starts over without it", async () => {
    const model = recordingClient((task) => `answer to ${task}`);
    const run = async (...argv: string[]) => {
      const { io, stderr } = terminal(false);
      expect(await main(["ask", "--no-feedback", "--web", "off", ...argv], { io, runtime: runtime(model.client) })).toBe(0);
      return stderr.output;
    };
    expect(await run("-c", "first")).toContain("No earlier conversation in this directory");
    await run("--continue", "second");
    expect(model.turns(1)).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: "answer to first" },
      { role: "user", content: "second" },
    ]);
    ageSessions(home);
    await run("fresh");
    expect(model.turns(2)).toEqual([{ role: "user", content: "fresh" }]);
    expect(SessionLog.latest(process.cwd())!.messages).toEqual([
      { role: "user", content: "fresh" },
      { role: "assistant", content: "answer to fresh" },
    ]);
  });

  it("chats over several turns, starts over with /new and survives a failed turn", async () => {
    const model = recordingClient((task) => {
      if (task === "third") ageSessions(home);
      return task === "broken" ? new Error("model offline") : `answer to ${task}`;
    });
    const { io, stderr } = terminal(true, ["first", "", "second", "broken", "/new", "third", "/exit", "never"]);
    expect(await main(["chat", "--web", "off"], { io, runtime: runtime(model.client) })).toBe(0);
    expect(model.turns(1)).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: "answer to first" },
      { role: "user", content: "second" },
    ]);
    expect(stderr.output).toContain("Ya error: model offline");
    expect(model.turns(3)).toEqual([{ role: "user", content: "third" }]);
    expect(model.requests).toHaveLength(4);

    const resumed = terminal(true, ["fourth"]);
    expect(await main(["chat", "-c", "--web", "off"], { io: resumed.io, runtime: runtime(model.client) })).toBe(0);
    expect(resumed.stderr.output).toContain("continuing the last conversation");
    expect(model.turns(4)).toEqual([
      { role: "user", content: "third" },
      { role: "assistant", content: "answer to third" },
      { role: "user", content: "fourth" },
    ]);
  });

  it("keeps tool calls, results and read files for later chat turns, also after a failed one", async () => {
    writeFileSync(join(home.path, "notes.txt"), "alpha");
    const requests: ChatMessage[][] = [];
    const tool = (name: string, args: unknown) => ({ content: "", tool_calls: [{ id: `call-${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
    const replies: Array<() => object> = [
      () => tool("local_read", { path: "notes.txt" }),
      () => { throw new Error("connection lost"); },
      () => tool("local_edit", { path: "notes.txt", edits: [{ old_text: "alpha", new_text: "beta" }] }),
      () => ({ content: "Edited." }),
    ];
    const fetcher: FetchLike = async (_url, init) => {
      requests.push((JSON.parse(String(init?.body)) as { messages: ChatMessage[] }).messages);
      const message = replies.shift()!();
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", ...message } }] }), { headers: { "Content-Type": "application/json" } });
    };
    // Give up at once instead of retrying a lost connection.
    const client = new DeepSeekClient("key", fetcher, async () => { throw new Error("offline"); });
    const { io, stderr } = terminal(true, ["read it", "continue", "/exit"]);
    expect(await main(["chat", "--web", "off", "--local", "--approve", "--workspace", home.path], { io, runtime: runtime(client) })).toBe(0);
    expect(stderr.output).toContain("offline");
    const second = requests[2]!;
    expect(second.slice(1).map((message) => message.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(second.at(-2)!.content).toContain("alpha");
    // The next request extends the earlier one, so the provider can reuse its cache.
    expect(second.slice(0, requests[1]!.length)).toEqual(requests[1]);
    expect(readFileSync(join(home.path, "notes.txt"), "utf8")).toBe("beta");
    // The next session starts with everything this one saw.
    replies.push(() => ({ content: "Resumed." }));
    expect(await main(["ask", "-c", "--no-feedback", "--web", "off", "--local", "--workspace", home.path, "go on"], { io: terminal(false).io, runtime: runtime(client) })).toBe(0);
    expect(requests.at(-1)!.slice(0, requests.at(-2)!.length)).toEqual(requests.at(-2));
    expect(requests.at(-1)!.at(-1)).toEqual({ role: "user", content: "go on" });
  });

  it("refuses chat without an interactive terminal", async () => {
    const { io, stderr } = terminal(false, ["hello"]);
    expect(await main(["chat"], { io, runtime: runtime(recordingClient(() => "x").client) })).toBe(2);
    expect(stderr.output).toContain("ya ask --continue");
  });

  it("appends each turn to a private log, starts from the last summary and survives a cut line", () => {
    const sessions = join(home.path, "cli-conversations");
    const turn = (text: string): ChatMessage[] => [{ role: "user", content: text }, { role: "assistant", content: `re: ${text}` }];
    expect(SessionLog.latest("/project/a")).toBeUndefined();
    const log = new SessionLog("/project/a");
    log.append(turn("one"));
    const [name] = readdirSync(sessions);
    const path = join(sessions, name!);
    const before = readFileSync(path, "utf8");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    appendFileSync(path, '\n{"messages":[{"role":"us');
    log.append(turn("two"));
    expect(readFileSync(path, "utf8").startsWith(before)).toBe(true);
    expect(SessionLog.latest("/project/a")!.messages).toEqual([...turn("one"), ...turn("two")]);
    expect(SessionLog.latest("/project/b")).toBeUndefined();

    const summary: ChatMessage[] = [{ role: "user", content: `${SUMMARY_HEADING}\nEarlier work` }, ...turn("three")];
    log.append(summary);
    expect(log.messages).toEqual(summary);
    expect(SessionLog.latest("/project/a")!.messages).toEqual(summary);

    const other = new SessionLog("/project/a");
    other.append(turn("other"));
    utimesSync(path, new Date(2020, 1, 1), new Date(2020, 1, 1));
    expect(SessionLog.latest("/project/a")!.messages).toEqual(turn("other"));
    for (const file of readdirSync(sessions)) writeFileSync(join(sessions, file), "{}");
    expect(() => SessionLog.latest("/project/a")).toThrow("unreadable");
  });

  it("continues a conversation that an earlier version saved", () => {
    const sessions = join(home.path, "cli-conversations");
    const messages: ChatMessage[] = [{ role: "user", content: "old" }, { role: "assistant", content: "answer" }];
    mkdirSync(sessions);
    const path = join(sessions, `${createHash("sha256").update("/project/a").digest("hex").slice(0, 32)}.json`);
    writeFileSync(path, `${JSON.stringify({ directory: "/project/a", updatedAt: new Date().toISOString(), messages })}\n`);
    const log = SessionLog.latest("/project/a")!;
    expect(log.messages).toEqual(messages);
    log.append([{ role: "user", content: "new" }]);
    expect(SessionLog.latest("/project/a")!.messages).toEqual([...messages, { role: "user", content: "new" }]);
  });

  it("keeps credentials out of the log and saved tool calls valid", () => {
    const token = "abcdefghij.0123456789";
    const log = new SessionLog("/project/a");
    const command = `curl -H 'Authorization: Bearer ${token}' -H "x-dsh-auth-token: ${token}" https://example.com`;
    log.append([
      { role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "local_run", arguments: JSON.stringify({ command }) } }] },
      { role: "tool", tool_call_id: "1", content: "DEEPSEEK_API_KEY=secret-key" },
    ], "secret-key");
    const [call, result] = SessionLog.latest("/project/a")!.messages;
    expect(JSON.parse(call!.tool_calls![0]!.function.arguments!)).toEqual({ command: command.replaceAll(token, "[redacted]") });
    expect(result!.content).toBe("DEEPSEEK_API_KEY=[redacted]");
    expect(redactSecrets("Bearer authentication", { kind: "account", token: "x" })).toBe("Bearer authentication");
  });
});
