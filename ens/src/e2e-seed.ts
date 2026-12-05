// Seed ENSIP-28 consent records on a local Sepolia fork for the end-to-end test.
// Reads JSON on stdin:
//   { rpc, name, owner, accountChainId, agents: [{ name, account, expiresAt, signature }] }
// The owner is impersonated on the fork. Refuses any RPC that is not loopback.
import { readFileSync } from "node:fs";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  http,
  type Address,
  type Hex,
} from "viem";
import { sepolia } from "viem/chains";
import { buildAgentOwnedAccountCalls } from "./provision.ts";
import { findResolver } from "./verify.ts";

type Spec = {
  rpc: string;
  name: string;
  owner: Address;
  accountChainId: number;
  agents: { name: string; account: Address; expiresAt: string; signature: Hex }[];
};

async function main(): Promise<void> {
  const spec = JSON.parse(readFileSync(0, "utf8")) as Spec;
  const host = new URL(spec.rpc).hostname;
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new Error("e2e-seed only runs against a local fork");
  }
  const transport = http(spec.rpc);
  const pub = createPublicClient({ chain: sepolia, transport });
  const test = createTestClient({ chain: sepolia, mode: "anvil", transport });
  const resolver = await findResolver(spec.rpc, spec.name, { chainId: sepolia.id });
  if (!resolver) throw new Error(`${spec.name} has no resolver on the fork`);

  await test.impersonateAccount({ address: spec.owner });
  await test.setBalance({ address: spec.owner, value: 10n ** 18n });
  const wallet = createWalletClient({ account: spec.owner, chain: sepolia, transport });
  let sent = 0;
  for (const agent of spec.agents) {
    for (const call of buildAgentOwnedAccountCalls({
      name: agent.name,
      resolver,
      account: agent.account,
      accountChainId: spec.accountChainId,
      expiresAt: BigInt(agent.expiresAt),
      signature: agent.signature,
    })) {
      const hash = await wallet.sendTransaction({ to: call.to, data: call.data });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`reverted: ${call.label}`);
      sent++;
    }
  }
  await test.stopImpersonatingAccount({ address: spec.owner });
  console.log(JSON.stringify({ resolver, transactions: sent }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
