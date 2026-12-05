// Plan record-only reader subnames for a demo fleet.
//
//   node fleet.ts <parent> <count> <resolver> <accountChainId> <keysFile> [days]
//
// Prints calldata for `apply.ts`. Each reader gets its own wallet and signs its
// own ENSIP-28 consent. Keys are testnet-only. <keysFile> is created if missing
// and must stay out of git (see .gitignore: ens/.fleet/).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getAddress, namehash, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  buildAgentOwnedAccountCalls,
  settersFor,
  type CallSpec,
} from "./provision.ts";
import { consentTypedData, dnsEncode } from "./verify.ts";

export type FleetAgent = {
  name: string;
  account: Address;
  expiresAt: bigint;
  signature: Hex;
  calls: CallSpec[];
};

export async function planFleet(spec: {
  parent: string;
  keys: Hex[];
  resolver: Address;
  accountChainId: number;
  ensChainId: number;
  expiresAt: bigint;
  /** Number of the first reader. Use it to regrow readers after pruning. */
  firstIndex?: number;
}): Promise<FleetAgent[]> {
  const agents: FleetAgent[] = [];
  for (const [i, key] of spec.keys.entries()) {
    const signer = privateKeyToAccount(key);
    const name = `reader-${i + (spec.firstIndex ?? 1)}.${spec.parent}`.toLowerCase();
    const node = namehash(name);
    const signature = await signer.signTypedData(
      consentTypedData({
        account: signer.address,
        accountChainId: spec.accountChainId,
        node,
        ensChainId: spec.ensChainId,
        expiresAt: spec.expiresAt,
      }),
    );
    const resolver = getAddress(spec.resolver);
    const dns = dnsEncode(name);
    const addrCall: CallSpec = {
      to: resolver,
      label: `setAddress(${name})`,
      dnsName: dns,
      data: settersFor("permissioned").addr(node, dns, signer.address),
    };
    agents.push({
      name,
      account: signer.address,
      expiresAt: spec.expiresAt,
      signature,
      calls: [
        addrCall,
        ...buildAgentOwnedAccountCalls({
          name,
          resolver,
          account: signer.address,
          accountChainId: spec.accountChainId,
          expiresAt: spec.expiresAt,
          signature,
        }),
      ],
    });
  }
  return agents;
}

function loadOrCreateKeys(file: string, count: number): Hex[] {
  const keys: Hex[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  while (keys.length < count) {
    keys.push(generatePrivateKey());
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600 });
  return keys.slice(0, count);
}

async function main(): Promise<void> {
  const [parent, countRaw, resolver, chainRaw, keysFile, daysRaw] = process.argv.slice(2);
  if (!parent || !countRaw || !resolver || !chainRaw || !keysFile) {
    console.error(
      "usage: fleet.ts <parent> <count> <resolver> <accountChainId> <keysFile> [days]",
    );
    process.exit(2);
  }
  const days = BigInt(daysRaw ?? "30");
  const agents = await planFleet({
    parent,
    keys: loadOrCreateKeys(keysFile, Number(countRaw)),
    resolver: resolver as Address,
    accountChainId: Number(chainRaw),
    ensChainId: 11155111,
    expiresAt: BigInt(Math.floor(Date.now() / 1000)) + days * 86_400n,
  });
  console.log(JSON.stringify(agents.flatMap((agent) => agent.calls), null, 2));
  for (const agent of agents) {
    console.error(`${agent.name} ${agent.account}`);
  }
}

if (
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("fleet.ts")
) {
  void main();
}
