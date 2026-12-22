import { describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/version";
import { parseSearchResults, search, type FetchLike } from "../src/web";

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

  it("requires a non-empty query", async () => {
    await expect(search({ query: " " })).rejects.toThrow(/requires a query/u);
  });
});
