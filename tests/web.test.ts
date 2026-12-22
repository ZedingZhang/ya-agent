import { describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/version";
import { parseSearchResults, search, SEARCH_API_URL, type FetchLike } from "../src/web";

describe("web search", () => {
  it("parses DuckDuckGo result links and redirect targets", () => {
    const html = `
      <a class="result__a result__url" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1%26y%3D2">
        Example <b>result</b> &amp; details
      </a>
      <a class="other" href="https://ignored.example">Ignored</a>
      <a class="result__a" href="javascript:alert(1)">Unsafe</a>
    `;
    expect(parseSearchResults(html)).toEqual([
      { title: "Example result & details", url: "https://example.com/a?x=1&y=2" },
    ]);
  });

  it("decodes valid named, decimal, and hexadecimal entities in titles and URLs", () => {
    expect(parseSearchResults('<a class="result__a" href="https://example.com/?a=1&amp;b=2">&AMP; &#20320; &#x1F642; &#X597D;</a>'))
      .toEqual([{ title: "& 你 🙂 好", url: "https://example.com/?a=1&b=2" }]);
  });

  it.each(["&#face;", "&#12abc;", "&#x110000;", "&#999999999999999999999;", "&#xD800;", "&constructor;", "&unknown;"])(
    "preserves invalid or unknown entity %s without losing other search results", async (entity) => {
      const html = `<a class="result__a" href="https://example.com">Result ${entity}</a>` +
        '<a class="result__a" href="https://valid.example">Valid</a>';
      const fetcher = vi.fn<FetchLike>(async () => new Response(html));
      const sleep = vi.fn(async () => undefined);
      expect(JSON.parse(await search({ query: "test" }, fetcher, sleep))).toEqual([
        { title: `Result ${entity}`, url: "https://example.com/" },
        { title: "Valid", url: "https://valid.example/" },
      ]);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    },
  );

  it("returns at most five JSON results with an encoded query", async () => {
    let requestUrl = "";
    let userAgent = "";
    const anchors = Array.from({ length: 7 }, (_, index) =>
      `<a href="https://example.com/${index}" class="result__a">Result ${index}</a>`,
    ).join("");
    const fetcher: FetchLike = async (url, init) => {
      requestUrl = String(url);
      userAgent = new Headers(init?.headers).get("user-agent") ?? "";
      return new Response(anchors, { status: 200 });
    };
    const results = JSON.parse(await search({ query: "Ya agent" }, fetcher)) as unknown[];
    expect(requestUrl).toContain("q=Ya+agent");
    expect(userAgent).toBe(`Ya/${VERSION} research agent`);
    expect(results).toHaveLength(5);
  });

  it("retries temporary failures", async () => {
    let attempts = 0;
    const fetcher: FetchLike = async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("temporary");
      return new Response('<a class="result__a" href="https://example.com">Example</a>');
    };
    const sleep = vi.fn(async () => undefined);
    expect(JSON.parse(await search({ query: "test" }, fetcher, sleep))).toHaveLength(1);
    expect(attempts).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("reports a bot check instead of claiming there are no results", async () => {
    const fetcher = vi.fn<FetchLike>(async () => new Response("Please complete the following challenge", { status: 202 }));
    expect(JSON.parse(await search({ query: "test" }, fetcher))).toEqual({ error: expect.stringContaining("human check") });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("uses DeepSeek's search API with an API key", async () => {
    const result = { title: "Release", url: "https://example.com/", date: "2026-12-14T00:00:00+00:00", snippet: "Short", summary: "Long summary", rerank_score: 2, content: "" };
    const fetcher = vi.fn<FetchLike>(async () => Response.json({ results: [result, { ...result, date: null, summary: "" }] }));
    expect(JSON.parse(await search({ query: " Ya agent " }, fetcher, undefined, undefined, "test-key"))).toEqual([
      { title: "Release", url: "https://example.com/", date: "2026-12-14T00:00:00+00:00", summary: "Long summary" },
      { title: "Release", url: "https://example.com/", summary: "Short" },
    ]);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe(SEARCH_API_URL);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(new Headers(init!.headers).get("authorization")).toBe("Bearer test-key");
    expect(JSON.parse(String(init!.body))).toEqual({ query: "Ya agent", count: 5 });
  });

  it.each([[402, 1], [401, 1], [429, 3], [500, 3]])("handles HTTP %i from the search API with %i request(s)", async (status, requests) => {
    const fetcher = vi.fn<FetchLike>(async () => new Response("{}", { status }));
    const outcome = await search({ query: "test" }, fetcher, async () => undefined, undefined, "test-key").catch((error: Error) => error.message);
    expect(outcome).toContain(`HTTP ${status}`);
    expect(outcome).not.toContain("test-key");
    expect(fetcher).toHaveBeenCalledTimes(requests);
  });

  it("does not send an account token to a search service", async () => {
    const fetcher = vi.fn<FetchLike>(async () => new Response(""));
    await search({ query: "test" }, fetcher, undefined, undefined, { token: "account-token" } as Parameters<typeof search>[4]);
    expect(String(fetcher.mock.calls[0]![0])).toContain("duckduckgo.com");
    expect(JSON.stringify(fetcher.mock.calls[0]![1])).not.toContain("account-token");
  });

  it("requires a non-empty query", async () => {
    await expect(search({ query: " " })).rejects.toThrow(/requires a query/u);
  });
});
