import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseInline, parseMarkdown, slug } from "../app/docs/markdown.ts";

const openapi = JSON.parse(readFileSync(new URL("../public/openapi.json", import.meta.url), "utf8"));
const agents = readFileSync(new URL("../../AGENTS.md", import.meta.url), "utf8");
const docs = readFileSync(new URL("../public/docs.md", import.meta.url), "utf8");
const pythonSnippets = Object.fromEntries(
  parseMarkdown(docs)
    .filter((block) => block.kind === "code" && block.lang === "python")
    .map((block) => [block.label, block.code]),
);

test("openapi.json covers every implemented endpoint in AGENTS.md", () => {
  // The "Gateway HTTP" section. Lines that say "Planned" list endpoints that do not exist yet.
  const start = agents.indexOf("Gateway HTTP:");
  const end = agents.indexOf("Contracts:", start);
  assert.ok(start > 0 && end > start, "could not find the Gateway HTTP section in AGENTS.md");
  const lines = agents
    .slice(start, end)
    .split("\n")
    .filter((line) => line.startsWith("- ") && !/planned/i.test(line));
  const found = new Set();
  for (const line of lines) {
    for (const [, method, path] of line.matchAll(/`(GET|POST) (\/[^\s`?]*)/g)) {
      found.add(`${method} ${path}`);
    }
  }
  assert.ok(found.size >= 8, `expected at least 8 endpoints in AGENTS.md, found ${[...found]}`);
  for (const entry of found) {
    const [method, path] = entry.split(" ");
    assert.ok(openapi.paths[path]?.[method.toLowerCase()], `${entry} is missing from openapi.json`);
  }
});

test("openapi.json does not advertise endpoints that are only planned", () => {
  assert.equal(openapi.paths["/metrics"], undefined);
});

test("every operation has a summary and at least one response", () => {
  for (const [path, item] of Object.entries(openapi.paths)) {
    for (const [method, op] of Object.entries(item)) {
      assert.ok(op.summary, `${method} ${path} needs a summary`);
      assert.ok(Object.keys(op.responses ?? {}).length, `${method} ${path} needs responses`);
    }
  }
});

const script = `
import ast, sys
tree = ast.parse(sys.stdin.read())
for node in ast.walk(tree):
    if isinstance(node, ast.ImportFrom) and node.module and node.module.startswith("splitfill"):
        module = __import__(node.module, fromlist=["x"])
        for alias in node.names:
            assert hasattr(module, alias.name), f"{node.module} has no {alias.name}"
print("ok")
`;

for (const [name, code] of Object.entries(pythonSnippets)) {
  test(`the ${name} snippet parses and only imports names the SDK has`, () => {
    const run = spawnSync("uv", ["run", "--project", "../sdk/python", "--locked", "python", "-c", script], {
      input: code,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /ok/);
  });
}

test("docs.md has the python snippets the page promises", () => {
  assert.ok(Object.keys(pythonSnippets).length >= 3, `found ${Object.keys(pythonSnippets)}`);
});

test("docs.md lists every endpoint that AGENTS.md says exists", () => {
  const start = agents.indexOf("Gateway HTTP:");
  const end = agents.indexOf("Contracts:", start);
  const paths = new Set();
  for (const line of agents.slice(start, end).split("\n")) {
    if (!line.startsWith("- ") || /planned/i.test(line)) continue;
    for (const [, method, path] of line.matchAll(/`(GET|POST) (\/[^\s`?]*)/g)) paths.add(`${method} ${path}`);
  }
  assert.ok(paths.size >= 8);
  for (const entry of paths) {
    assert.ok(docs.includes(`\`${entry}`), `docs.md is missing ${entry}`);
  }
});

test("docs.md does not repeat the old claim that a read takes minutes", () => {
  assert.ok(!/several minutes to confirm/i.test(docs));
});

test("the markdown reader handles headings, tables, lists, fences and links", () => {
  const blocks = parseMarkdown(
    "# Title\n\nA line with `code`, **bold** and [a link](https://x.test).\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n1. one\n2. two\n\n```bash Say hi\necho hi\n```\n",
  );
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ["heading", "paragraph", "table", "list", "code"],
  );
  assert.equal(blocks[0].id, "title");
  assert.deepEqual(blocks[2].rows, [["1", "2"]]);
  assert.equal(blocks[3].ordered, true);
  assert.deepEqual([blocks[4].lang, blocks[4].label, blocks[4].code], ["bash", "Say hi", "echo hi"]);
  assert.deepEqual(
    parseInline("`c` **b** [l](https://x.test) t").map((part) => part.kind),
    ["code", "text", "bold", "text", "link", "text"],
  );
  assert.equal(slug("Pick your path"), "pick-your-path");
});
