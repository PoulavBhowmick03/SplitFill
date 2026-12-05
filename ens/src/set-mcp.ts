// Print calldata that adds the MCP endpoint to the name's agent-context record.
//
//   SPLITFILL_ENS_RPC_URL=<Sepolia RPC> node set-mcp.ts <name> <https url> > mcp.json
//   just ens-apply mcp.json            dry run
//   just ens-apply mcp.json --send     real, needs SPLITFILL_SMOKE_KEY
//
// The record is read first and merged, so the ERC-8004 link the dashboard and
// ens-check read from it stays. Only the "mcp" key changes.
import { namehash, type Address } from "viem";
import { sepolia } from "viem/chains";
import { settersFor, type CallSpec } from "./provision.ts";
import { createRpcEnsReader, dnsEncode, findResolver } from "./verify.ts";

export function mergeMcp(current: string, endpoint: string): string {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("the MCP endpoint must be a plain https URL");
  }
  let context: Record<string, unknown> = {};
  if (current.trim()) {
    const parsed: unknown = JSON.parse(current);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("agent-context is not a JSON object, so it cannot be merged");
    }
    context = parsed as Record<string, unknown>;
  }
  context.mcp = { url: `${url.origin}${url.pathname === "/" ? "/mcp" : url.pathname}`, transport: "http" };
  return JSON.stringify(context);
}

export function buildSetContext(name: string, resolver: Address, merged: string): CallSpec {
  const normalized = name.trim().toLowerCase();
  const dns = dnsEncode(normalized);
  return {
    to: resolver,
    label: `setText(${normalized}, agent-context) with mcp`,
    dnsName: dns,
    data: settersFor("permissioned").text(namehash(normalized), dns, "agent-context", merged),
  };
}

async function main(): Promise<void> {
  const [name, endpoint] = process.argv.slice(2);
  const rpc = process.env.SPLITFILL_ENS_RPC_URL;
  if (!name || !endpoint || !rpc) {
    console.error("usage: SPLITFILL_ENS_RPC_URL=... set-mcp.ts <name> <https url>");
    process.exit(2);
  }
  const resolver = await findResolver(rpc, name, { chainId: sepolia.id });
  if (!resolver) throw new Error(`${name} has no resolver`);
  const reader = createRpcEnsReader(rpc, { chainId: sepolia.id });
  const current = await reader.text(name, namehash(name.trim().toLowerCase()), "agent-context");
  console.log(JSON.stringify([buildSetContext(name, resolver, mergeMcp(current ?? "", endpoint))], null, 2));
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("set-mcp.ts")) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
