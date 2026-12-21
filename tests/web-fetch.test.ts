import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchPage, htmlToText, isBlockedAddress, MAX_FETCH_BYTES, MAX_FETCH_CHARS } from "../src/web-fetch";

describe("web_fetch address policy", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
    "::1", "::", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "fd00::1", "fe80::1", "localhost", "example.com"])("blocks %s", (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(["93.184.216.34", "1.1.1.1", "::ffff:1.1.1.1", "2606:4700:4700::1111"])("allows public %s", (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });
});

describe("web_fetch text extraction", () => {
  it("keeps the title and main content and drops scripts, styles and comments", () => {
    const article = "Useful paragraph. ".repeat(20);
    const page = htmlToText(`<!doctype html><html><head><title>A &amp; B</title><style>p{}</style></head><body>
      <nav>Menu</nav><!-- hidden --><script>alert("x")</script>
      <main><h1>Heading</h1><p>${article}</p><ul><li>One</li><li>Two&nbsp;items</li></ul></main><footer>Footer</footer></body></html>`);
    expect(page.title).toBe("A & B");
    expect(page.text).toContain("Heading\n");
    expect(page.text).toContain("- One\n- Two items");
    expect(page.text).not.toMatch(/Menu|Footer|alert|hidden|p\{\}/u);
  });

  it("drops the rest of an unclosed script and stays linear on hostile markup", () => {
    expect(htmlToText("<p>Kept</p><SCRIPT>never closed <p>gone</p>").text).toBe("Kept");
    const started = Date.now();
    htmlToText("<svg <!-- <".repeat(100_000) + "<".repeat(500_000));
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("web_fetch requests", () => {
  let server: Server;
  let base: string;
  let hops = 0;
  beforeAll(async () => {
    server = createServer((request, response) => {
      const path = request.url ?? "/";
      if (path === "/redirect") { response.writeHead(302, { Location: "/page" }).end(); return; }
      if (path === "/loop") { hops += 1; response.writeHead(301, { Location: "/loop" }).end(); return; }
      if (path === "/page") {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Encoding": "gzip" });
        response.end(gzipSync("<html><head><title>Docs</title></head><body><p>Hello from the page.</p></body></html>"));
        return;
      }
      if (path === "/long") { response.writeHead(200, { "Content-Type": "text/plain" }).end("a".repeat(MAX_FETCH_CHARS + 10)); return; }
      if (path === "/huge") { response.writeHead(200, { "Content-Type": "text/plain" }).end("b".repeat(MAX_FETCH_BYTES + 1_000)); return; }
      if (path === "/image") { response.writeHead(200, { "Content-Type": "image/png" }).end("png"); return; }
      response.writeHead(404, { "Content-Type": "text/plain" }).end("missing");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const local = { allowPrivateAddresses: true };

  it("refuses local addresses by IP literal and by name before sending anything", async () => {
    await expect(fetchPage({ url: `${base}/page` })).rejects.toThrow("refuses local and private network addresses");
    const port = new URL(base).port;
    await expect(fetchPage({ url: `http://localhost:${port}/page` })).rejects.toThrow("refuses local and private network addresses");
    await expect(fetchPage({ url: `http://[::1]:${port}/page` })).rejects.toThrow("refuses local and private network addresses");
  });

  it("rejects non-web URLs, URL credentials and bad offsets", async () => {
    await expect(fetchPage({ url: "file:///etc/passwd" })).rejects.toThrow("only fetches http and https");
    await expect(fetchPage({ url: "not a url" })).rejects.toThrow("absolute http or https URL");
    await expect(fetchPage({ url: "https://user:pass@example.com/" })).rejects.toThrow("credentials");
    await expect(fetchPage({ url: "https://example.com/", offset: -1 })).rejects.toThrow("offset");
  });

  it("follows redirects and decodes compressed HTML", async () => {
    const result = JSON.parse(await fetchPage({ url: `${base}/redirect` }, undefined, local));
    expect(result).toEqual({ url: `${base}/page`, title: "Docs", content: "Hello from the page.", totalChars: 20 });
  });

  it("pages long text with nextOffset and marks a body cut at the byte limit", async () => {
    const first = JSON.parse(await fetchPage({ url: `${base}/long` }, undefined, local));
    expect(first).toMatchObject({ truncated: true, nextOffset: MAX_FETCH_CHARS, totalChars: MAX_FETCH_CHARS + 10 });
    expect(first.content).toHaveLength(MAX_FETCH_CHARS);
    const rest = JSON.parse(await fetchPage({ url: `${base}/long`, offset: first.nextOffset }, undefined, local));
    expect(rest).toMatchObject({ content: "a".repeat(10), offset: MAX_FETCH_CHARS });
    expect(rest).not.toHaveProperty("truncated");
    const huge = JSON.parse(await fetchPage({ url: `${base}/huge` }, undefined, local));
    expect(huge).toMatchObject({ bodyLimited: true, totalChars: MAX_FETCH_BYTES });
  });

  it("reports HTTP errors, binary content and redirect loops", async () => {
    await expect(fetchPage({ url: `${base}/missing` }, undefined, local)).rejects.toThrow("HTTP 404");
    await expect(fetchPage({ url: `${base}/image` }, undefined, local)).rejects.toThrow("text pages only, not image/png");
    hops = 0;
    await expect(fetchPage({ url: `${base}/loop` }, undefined, local)).rejects.toThrow("after 5 redirects");
    expect(hops).toBe(6);
  });

  it("stops when the task is cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(fetchPage({ url: `${base}/page` }, controller.signal, local)).rejects.toThrow();
  });
});
