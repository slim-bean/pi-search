import assert from "node:assert/strict";
import { test } from "node:test";
import { extractFromHtml, fetchReadable } from "../src/fetch/fetch";

// Keep malformed UTF-16 in a tag name: UTF-8 Response(html) would replace
// lone surrogates before JSDOM sees them. The gateway JSON path preserves them.
test("browser gateway extraction survives consecutive low surrogates in markup", async () => {
  const original = globalThis.fetch;
  const env = { ...process.env };
  const calls: string[] = [];
  const html = '<html><head><title>Parser fixture</title></head><body><article>' +
    '<a\uDC00\uDC00\uD83D\uDE00\uDFFF>malformed tag</a>' +
    '<h1>Following content</h1><p>Still readable 😀.</p>' +
    '<a href="/next">Next page</a><pre>retained code</pre></article></body></html>';
  try {
    process.env.PI_SEARCH_BROWSER_URL = "http://127.0.0.1:19377";
    delete process.env.PI_SEARCH_BROWSER_TOKEN_FILE;
    delete process.env.PI_SEARCH_BROWSER_TOKEN;
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      return Response.json({ url: "https://parser.example/article", title: "Parser fixture", html, status: 200 });
    };
    for (const format of ["markdown", "text"] as const) {
      const result = await fetchReadable("https://parser.example/article", { mode: "browser-only", format });
      assert.match(result.content, /Following content/);
      assert.match(result.content, /Still readable 😀/);
      assert.match(result.content, /retained code/);
      assert.equal(result.llmsTxt, null);
      if (format === "markdown") assert.match(result.content, /https:\/\/parser\.example\/next/);
    }
    assert.deepEqual(calls, Array(2).fill("http://127.0.0.1:19377/fetch"));
  } finally {
    globalThis.fetch = original;
    process.env = env;
  }
});

test("HTML extraction retains content across formatting repair and deep element stacks", () => {
  const html = '<html><body><article><h1>Stack fixture</h1>' +
    '<b>bold<i>nested</b>after</i><table><tr><td>Cell value</td></tr></table>' +
    '<div>'.repeat(80) + '<pre>deep code</pre><a href="/after">after stack</a>' +
    '</div>'.repeat(80) + '</article></body></html>';
  const result = extractFromHtml(html, "https://parser.example/", "markdown");
  assert.match(result.content, /Cell value/);
  assert.match(result.content, /deep code/);
  assert.match(result.content, /https:\/\/parser\.example\/after/);
});
