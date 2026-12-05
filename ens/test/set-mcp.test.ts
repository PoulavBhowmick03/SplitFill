import assert from "node:assert/strict";
import test from "node:test";
import { mergeMcp } from "../src/set-mcp.ts";

test("keeps the ERC-8004 link and adds the MCP endpoint", () => {
  const merged = JSON.parse(
    mergeMcp('{"erc8004":{"agentId":"11688"}}', "https://www.splitfill.xyz"),
  );
  assert.equal(merged.erc8004.agentId, "11688");
  assert.deepEqual(merged.mcp, { url: "https://www.splitfill.xyz/mcp", transport: "http" });
});

test("starts from an empty record", () => {
  assert.equal(JSON.parse(mergeMcp("", "https://example.org/mcp")).mcp.url, "https://example.org/mcp");
});

test("rejects http, credentials and non-object records", () => {
  assert.throws(() => mergeMcp("{}", "http://example.org"));
  assert.throws(() => mergeMcp("{}", "https://user:pw@example.org"));
  assert.throws(() => mergeMcp("[1]", "https://example.org"));
  assert.throws(() => mergeMcp("not json", "https://example.org"));
});
