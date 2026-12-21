import { existsSync, statSync, writeFileSync } from "node:fs";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli";
import { conversationPath, loadConversation, MAX_SAVED_TURNS, saveConversation } from "../src/cli/conversation";
import type { CliIo } from "../src/cli/types";
import type { DeepSeekClient, ModelReply } from "../src/deepseek";
import type { ChatMessage, ConversationMessage } from "../src/types";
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
    await run("fresh");
    expect(model.turns(2)).toEqual([{ role: "user", content: "fresh" }]);
    expect(loadConversation(process.cwd())).toEqual([
      { role: "user", content: "fresh" },
      { role: "assistant", content: "answer to fresh" },
    ]);
  });

  it("chats over several turns, starts over with /new and survives a failed turn", async () => {
    const model = recordingClient((task) => task === "broken" ? new Error("model offline") : `answer to ${task}`);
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
    expect(resumed.stderr.output).toContain("continuing 1 earlier turn");
    expect(model.turns(4)).toEqual([
      { role: "user", content: "third" },
      { role: "assistant", content: "answer to third" },
      { role: "user", content: "fourth" },
    ]);
  });

  it("refuses chat without an interactive terminal", async () => {
    const { io, stderr } = terminal(false, ["hello"]);
    expect(await main(["chat"], { io, runtime: runtime(recordingClient(() => "x").client) })).toBe(2);
    expect(stderr.output).toContain("ya ask --continue");
  });

  it("stores one private, bounded file per directory and rejects a corrupted one", () => {
    const turns: ConversationMessage[] = Array.from({ length: 2 * MAX_SAVED_TURNS + 6 }, (_, index) =>
      ({ role: index % 2 ? "assistant" : "user", content: String(index) }));
    saveConversation("/project/a", turns);
    expect(loadConversation("/project/a")).toEqual(turns.slice(-2 * MAX_SAVED_TURNS));
    expect(loadConversation("/project/b")).toEqual([]);
    expect(conversationPath("/project/a")).not.toBe(conversationPath("/project/b"));
    if (process.platform !== "win32") expect(statSync(conversationPath("/project/a")).mode & 0o777).toBe(0o600);
    saveConversation("/project/a", []);
    expect(existsSync(conversationPath("/project/a"))).toBe(false);
    saveConversation("/project/c", turns.slice(0, 2));
    writeFileSync(conversationPath("/project/c"), JSON.stringify({ messages: [{ role: "system", content: "x" }] }));
    expect(() => loadConversation("/project/c")).toThrow("unreadable");
  });
});
