// Print calldata that updates ONLY the gateway endpoint record.
//
//   SPLITFILL_ENS_RPC_URL=<Sepolia RPC> node set-endpoint.ts <name> <https url> > endpoint.json
//   just ens-apply endpoint.json            dry run
//   just ens-apply endpoint.json --send     real, needs SPLITFILL_SMOKE_KEY
//
// provision.ts gateway rewrites agent-context too, which would drop the ERC-8004
// link the dashboard reads from it. This changes one record and nothing else.
import { namehash, type Address } from "viem";
import { settersFor, type CallSpec } from "./provision.ts";
import { dnsEncode, findResolver } from "./verify.ts";
import { sepolia } from "viem/chains";

export function buildSetEndpoint(name: string, resolver: Address, endpoint: string): CallSpec {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("the endpoint must be a plain https URL");
  }
  const normalized = name.trim().toLowerCase();
  const dns = dnsEncode(normalized);
  return {
    to: resolver,
    label: `setText(${normalized}, agent-endpoint[http]) -> ${url.origin}`,
    dnsName: dns,
    data: settersFor("permissioned").text(namehash(normalized), dns, "agent-endpoint[http]", url.origin),
  };
}

async function main(): Promise<void> {
  const [name, endpoint] = process.argv.slice(2);
  const rpc = process.env.SPLITFILL_ENS_RPC_URL;
  if (!name || !endpoint || !rpc) {
    console.error("usage: SPLITFILL_ENS_RPC_URL=... set-endpoint.ts <name> <https url>");
    process.exit(2);
  }
  const resolver = await findResolver(rpc, name, { chainId: sepolia.id });
  if (!resolver) throw new Error(`${name} has no resolver`);
  console.log(JSON.stringify([buildSetEndpoint(name, resolver, endpoint)], null, 2));
}

if (
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("set-endpoint.ts")
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
