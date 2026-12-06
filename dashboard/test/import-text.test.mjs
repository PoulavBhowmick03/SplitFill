import assert from "node:assert/strict";
import test from "node:test";
import {
  ImportError,
  byteLength,
  checkUrl,
  htmlToText,
  importFromFile,
  importFromUrl,
  looksBinary,
  splitSections,
  trimToBytes,
} from "../app/import-text.ts";

test("htmlToText keeps the article, drops the furniture, and decodes entities", () => {
  const html = `<html><head><style>p{}</style><script>alert(1)</script></head><body>
    <nav>Home</nav><main><h1>Title &amp; more</h1><p>First   paragraph.</p><p>Second<br>line &#8212; done.</p></main>
    <footer>copyright</footer></body></html>`;
  const text = htmlToText(html);
  assert.equal(text, "# Title & more\n\nFirst paragraph.\n\nSecond\nline — done.");
  assert.ok(!text.includes("alert") && !text.includes("Home") && !text.includes("copyright"));
});

test("binary content is recognised", () => {
  assert.ok(looksBinary("%PDF-1.7\u0000\u0001"));
  assert.ok(looksBinary("�".repeat(200) + "abc"));
  assert.ok(!looksBinary("Plain text, with ünïcode."));
});

test("only https links work, plus localhost for the local stack", () => {
  assert.equal(checkUrl("https://example.com/a#frag").ok, true);
  assert.equal(checkUrl("https://example.com/a#frag").url.hash, "");
  assert.equal(checkUrl("http://example.com").ok, false);
  assert.equal(checkUrl("http://127.0.0.1:8080/x").ok, true);
  assert.equal(checkUrl("javascript:alert(1)").ok, false);
  assert.equal(checkUrl("file:///etc/passwd").ok, false);
  assert.equal(checkUrl("https://user:pw@example.com").ok, false);
  assert.equal(checkUrl("not a url").ok, false);
});

test("trimToBytes stays under the limit and prefers a paragraph break", () => {
  const text = "One sentence here.\n\nTwo sentences here.\n\nThree sentences here and more words.";
  const cut = trimToBytes(text, 45);
  assert.ok(byteLength(cut) <= 45);
  assert.ok(text.startsWith(cut));
  assert.equal(trimToBytes("short", 100), "short");
  const emoji = "é".repeat(100);
  assert.ok(byteLength(trimToBytes(emoji, 51)) <= 51, "never splits a character");
});

const reply = (body, type = "text/plain", status = 200) => async () => ({
  ok: status < 400,
  status,
  headers: { get: (name) => (name.toLowerCase() === "content-type" ? type : null) },
  text: async () => body,
});

test("a link to text or html becomes text with the link as its source", async () => {
  const plain = await importFromUrl("https://example.com/a.txt", reply("Line one\r\nLine two"));
  assert.deepEqual(plain, { text: "Line one\nLine two", source: "https://example.com/a.txt", extracted: false });
  const page = await importFromUrl("https://example.com/p", reply("<main><p>Hello</p></main>", "text/html; charset=utf-8"));
  assert.equal(page.text, "Hello");
  assert.equal(page.extracted, true);
});

test("a link that the browser cannot read, or that is not text, says what to do", async () => {
  await assert.rejects(() => importFromUrl("https://example.com", async () => { throw new TypeError("x"); }), /copy the text and paste it/);
  await assert.rejects(
    () => importFromUrl("https://example.com", async () => { throw new DOMException("t", "TimeoutError"); }),
    /took too long/,
  );
  await assert.rejects(() => importFromUrl("https://example.com", reply("", "text/plain", 404)), /HTTP 404/);
  await assert.rejects(() => importFromUrl("https://example.com/a.pdf", reply("%PDF\u0000", "application/pdf")), /not text/);
  await assert.rejects(() => importFromUrl("http://example.com", reply("x")), ImportError);
});

test("an uploaded file is read as text, and a binary or huge file is refused", async () => {
  const file = (name, body, size = body.length) => ({ name, size, text: async () => body });
  assert.deepEqual(await importFromFile(file("notes.md", "# Hi\r\nthere")), { text: "# Hi\nthere", source: "notes.md", extracted: false });
  assert.equal((await importFromFile(file("page.html", "<p>x</p>"))).extracted, true);
  await assert.rejects(() => importFromFile(file("a.pdf", "%PDF\u0000")), /not text/);
  await assert.rejects(() => importFromFile(file("big.txt", "x", 2_000_000)), /over 1 MB/);
  await assert.rejects(() => importFromFile(file("empty.txt", "   ")), /no readable text/);
});

test("splitSections cuts at the main headings and skips code", () => {
  const doc = "---\neip: 1\n---\n\n# Title\n\n## Abstract\nShort.\n\n## Specification\n```\n# not a heading\n```\n### Detail\nMore.\n\n## Security\nCare.";
  const sections = splitSections(doc);
  assert.deepEqual(sections.map((s) => s.title), ["Opening", "Abstract", "Specification", "Security"]);
  assert.ok(sections[0].text.includes("# Title"));
  assert.ok(sections[2].text.includes("# not a heading") && sections[2].text.includes("### Detail"));
  assert.equal(sections[3].bytes, byteLength("## Security\nCare."));
  assert.deepEqual(splitSections("No headings at all."), []);
  assert.deepEqual(splitSections("# Only one\ntext"), []);
});

test("htmlToText keeps headings so a page can be split", () => {
  const text = htmlToText("<main><h1>EIP</h1><h2 id=a>\n  <a href=#a>Abstract</a>\n</h2><p>A.</p><h2>Motivation</h2><p>B.</p></main>");
  assert.deepEqual(splitSections(text).map((s) => s.title), ["Opening", "Abstract", "Motivation"]);
});

test("htmlToText fences code so its comments are not headings", () => {
  const text = htmlToText("<main><h2>A</h2><pre><code># comment\n  x = 1 &lt; 2</code></pre><h2>B</h2><p>b</p></main>");
  assert.ok(text.includes("```\n# comment\n  x = 1 < 2\n```"));
  assert.deepEqual(splitSections(text).map((s) => s.title), ["A", "B"]);
});
