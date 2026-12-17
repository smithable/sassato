import assert from "node:assert/strict";
import test from "node:test";
import { foldedMarkdown, markdown } from "../web/markdown.mjs";

test("chat markdown renders blocks, emphasis, links and the speaker's line breaks", () => {
  const html = markdown([
    "# About C#",
    "",
    "First line with **bold _and italic_**.",
    "Second line with [a task](/tasks?q=T42) and [docs](https://example.test/a_(b)).",
    "",
    "> A quoted **point**",
    "> and another line",
    "",
    "3. First item",
    "   - Nested",
    "     - Deeper",
    "4. Next item",
    "",
    "| Field | Result |",
    "| --- | --- |",
    "| `a|b` | **OK** |",
    "| literal \\| | _fine_ |",
    "",
    "```html",
    "<a href=\"javascript:ignore\">literal</a>",
    "```",
    "",
    "Use `*literal*`.",
  ].join("\n"));
  assert.match(html, /<h1>About C#<\/h1>/);
  assert.match(html, /<strong>bold <em>and italic<\/em><\/strong>\.<br>\nSecond line/);
  assert.match(html, /<a href="\/tasks\?q=T42" rel="noopener noreferrer">a task<\/a>/);
  assert.match(html, /href="https:\/\/example\.test\/a_\(b\)">|href="https:\/\/example\.test\/a_\(b\)" rel="noopener noreferrer">/);
  assert.match(html, /<blockquote><p>A quoted <strong>point<\/strong><br>\nand another line<\/p><\/blockquote>/);
  assert.match(html, /<ol start="3"><li><p>First item<\/p><ul><li><p>Nested<\/p><ul><li><p>Deeper<\/p><\/li><\/ul><\/li><\/ul><\/li><li><p>Next item<\/p>/);
  assert.match(html, /<th scope="col">Field<\/th><th scope="col">Result<\/th>/);
  assert.match(html, /<td><code>a\|b<\/code><\/td><td><strong>OK<\/strong><\/td>/);
  assert.match(html, /<td>literal \|<\/td><td><em>fine<\/em><\/td>/);
  assert.match(html, /<pre><code>&lt;a href=&quot;javascript:ignore&quot;&gt;literal&lt;\/a&gt;<\/code><\/pre>/);
  assert.match(html, /Use <code>\*literal\*<\/code>/);
});

test("untrusted markup stays text, unsafe destinations stay inert, and images only show the alt text", () => {
  const html = markdown([
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "[script](javascript:alert(1)) [data](data:text/html,test)",
    "[foreign](//example.test) [backslash](/\\example.test)",
    "![picture](https://example.test/pixel)",
    "[safe](https://example.test/a?b=1&c=2) and https://example.test/plain.",
  ].join("\n"));
  assert.doesNotMatch(html, /<script|<img|href="(?:javascript:|data:|\/\/)/);
  assert.doesNotMatch(html, /example\.test\/pixel/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /\[script\]\(javascript:alert\(1\)\)/);
  assert.match(html, /href="https:\/\/example\.test\/a\?b=1&amp;c=2"/);
  assert.equal((html.match(/<a href=/g) ?? []).length, 2);
});

test("bare web addresses keep underscores without swallowing nearby emphasis", () => {
  const round = "http://localhost:8765/d/my_first_round/";
  const single = "https://example.test/a_b";
  const html = markdown(`See ${round} now.\nAlso (${single}), _then read_ \`${single}\` and [the page](${single}).`);
  assert.ok(html.includes(`<a href="${round}" rel="noopener noreferrer">${round}</a> now.`));
  assert.ok(html.includes(`(<a href="${single}" rel="noopener noreferrer">${single}</a>), <em>then read</em>`));
  assert.ok(html.includes(`<code>${single}</code>`));
  assert.ok(html.includes(`<a href="${single}" rel="noopener noreferrer">the page</a>.`));
  assert.equal((html.match(/<a href=/g) ?? []).length, 3);
});

test("folding never splits a code block or table and a long paragraph keeps its original lines", () => {
  const code = foldedMarkdown(["intro", "", "```", "code", "```", "", "tail"], 4);
  assert.match(code.before, /<pre><code>code<\/code><\/pre>/);
  assert.equal(code.after, "<p>tail</p>");
  assert.equal(code.end, 5);
  const table = foldedMarkdown(["| h |", "| --- |", "| v |", "", "tail"], 2);
  assert.match(table.before, /<td>v<\/td>/);
  assert.equal(table.after, "<p>tail</p>");
  const lines = foldedMarkdown(["one", "two", "three", "four"], 2);
  assert.equal(lines.before, "<p>one<br>\ntwo</p>");
  assert.equal(lines.after, "<p>three<br>\nfour</p>");
});
