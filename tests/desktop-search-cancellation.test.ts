import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelConfig } from "../src/config";
import { DeepSeekClient, type FetchLike } from "../src/deepseek";
import type { TaskRunner } from "../src/gui/controller";
import { createDesktopController } from "../src/gui/main/runtime";
import { toaAgent } from "../src/orchestrator";
import { runTask } from "../src/service";
import type { ToolHandler } from "../src/types";

vi.mock("electron", () => ({ app: {}, net: {} }));
vi.mock("../src/gui/controller", () => ({ GuiController: class {
  constructor(readonly runner: TaskRunner) {}
} }));
vi.mock("../src/service", () => ({ runTask: vi.fn(async () => ({})) }));

async function desktopSearch(fetcher: FetchLike, signal?: AbortSignal): Promise<ToolHandler> {
  const controller = createDesktopController(fetcher) as unknown as { runner: TaskRunner };
  await controller.runner("key", "task", new ModelConfig(), { signal });
  return vi.mocked(runTask).mock.calls.at(-1)![3]!.webSearch!;
}

describe("desktop search cancellation", () => {
  afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

  it.each(["fetch", "backoff"])("stops a worker during search %s without stopping synthesis", async (stage) => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const observed: AbortSignal[] = [];
    const searchFetcher = vi.fn<FetchLike>(async (_url, init) => {
      const signal = init!.signal!;
      observed.push(signal);
      if (stage === "backoff") return new Response("busy", { status: 503 });
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const webSearch = await desktopSearch(searchFetcher, parent.signal);
    const model = vi.fn<FetchLike>(async (_url, init) => {
      const system = String(JSON.parse(String(init?.body)).messages[0]?.content);
      if (system.includes("strongest available evidence")) {
        await new Promise((resolve) => setTimeout(resolve, 29_900));
        return Response.json({ choices: [{ message: { content: "", tool_calls: [
          { id: "search", type: "function", function: { name: "web_search", arguments: '{"query":"evidence"}' } },
        ] } }] });
      }
      if (system.includes("skeptical reviewer")) {
        return Response.json({ choices: [{ message: { content: "risk report" } }] });
      }
      return Response.json({ choices: [{ message: { content: "partial synthesis" } }] });
    });
    const running = toaAgent(new DeepSeekClient("key", model), "Compare options", new ModelConfig({ toaTimeout: 30 }), 2, webSearch, [], [], parent.signal);
    await vi.advanceTimersByTimeAsync(29_900);
    expect(searchFetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(await running).toMatchObject({ content: "partial synthesis", partial: true,
      workers: expect.arrayContaining([{ role: "risk", status: "completed" }, { role: "evidence", status: "timed_out" }]) });
    expect(parent.signal.aborted).toBe(false);
    if (stage === "fetch") expect(observed[0]!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(searchFetcher).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("cancels with the task signal (combined per-call signal: %s)", async (combined) => {
    const parent = new AbortController();
    const worker = new AbortController();
    const fetcher = vi.fn<FetchLike>(async (_url, init) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
    }));
    const webSearch = await desktopSearch(fetcher, parent.signal);
    const signal = combined ? AbortSignal.any([parent.signal, worker.signal]) : undefined;
    const running = webSearch({ query: "test" }, signal);
    const rejected = expect(running).rejects.toThrow("Stop task");
    parent.abort(new Error("Stop task"));
    await rejected;
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
