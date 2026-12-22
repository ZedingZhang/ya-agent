import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelConfig } from "../src/config";
import type { FetchLike } from "../src/deepseek";
import type { TaskRunner } from "../src/gui/controller";
import { createDesktopController } from "../src/gui/main/runtime";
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

  it.each(["fetch", "backoff"])("stops one search during %s without cancelling the task", async (stage) => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const search = new AbortController();
    const fetcher = vi.fn<FetchLike>(async (_url, init) => stage === "backoff" ? new Response("busy", { status: 503 })
      : new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
      }));
    const webSearch = await desktopSearch(fetcher, parent.signal);
    const rejected = expect(webSearch({ query: "test" }, search.signal)).rejects.toThrow("Stop search");
    await vi.advanceTimersByTimeAsync(0);
    search.abort(new Error("Stop search"));
    await rejected;
    expect(parent.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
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
