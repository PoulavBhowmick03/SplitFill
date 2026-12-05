// Simulate, then optionally send, the calldata printed by provision.ts.
//
//   node apply.ts calls.json            dry run: simulate every call, send nothing
//   node apply.ts calls.json --send     simulate all, then send them in order
//
//   SPLITFILL_ENS_RPC_URL=...   Sepolia RPC
//   SPLITFILL_ENS_OWNER=0x...   sender address for a dry run (no key needed)
//   SPLITFILL_SMOKE_KEY=0x...   testnet key, required only for --send
//
// Refuses any chain but Sepolia. Nothing is sent unless --send is given.
import { readFileSync } from "node:fs";
import {
  createPublicClient,
  createWalletClient,
  http,
  isAddress,
  isHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import type { CallSpec } from "./provision.ts";

async function main(): Promise<void> {
  const [file, flag] = process.argv.slice(2);
  const rpc = process.env.SPLITFILL_ENS_RPC_URL;
  const key = process.env.SPLITFILL_SMOKE_KEY;
  const send = flag === "--send";
  if (!file || !rpc || (flag && !send)) {
    console.error("usage: apply.ts <calls.json> [--send], with SPLITFILL_ENS_RPC_URL set");
    process.exit(2);
  }
  if (send && !(key && isHex(key))) {
    console.error("--send needs SPLITFILL_SMOKE_KEY (a testnet key)");
    process.exit(2);
  }
  const account = key && isHex(key) ? privateKeyToAccount(key) : undefined;
  const sender = (account?.address ?? process.env.SPLITFILL_ENS_OWNER) as Address;
  if (!sender || !isAddress(sender)) {
    console.error("set SPLITFILL_ENS_OWNER (address) or SPLITFILL_SMOKE_KEY");
    process.exit(2);
  }

  const transport = http(rpc);
  const publicClient = createPublicClient({ chain: sepolia, transport });
  if ((await publicClient.getChainId()) !== sepolia.id) {
    console.error("RPC is not Sepolia. Refusing.");
    process.exit(2);
  }
  const calls = JSON.parse(readFileSync(file, "utf8")) as CallSpec[];

  let failed = 0;
  for (const call of calls) {
    try {
      await publicClient.call({ account: sender, to: call.to, data: call.data });
      console.log(`ok      ${call.label}`);
    } catch {
      failed++;
      console.log(`REVERT  ${call.label}`);
    }
  }
  if (failed) {
    console.error(`${failed} call(s) would revert from ${sender}. Nothing sent.`);
    process.exit(1);
  }
  if (!send || !account) {
    console.log(`dry run only: all ${calls.length} call(s) would succeed from ${sender}`);
    return;
  }
  const wallet = createWalletClient({ account, chain: sepolia, transport });
  for (const call of calls) {
    const hash: Hex = await wallet.sendTransaction({ to: call.to, data: call.data });
    await publicClient.waitForTransactionReceipt({ hash });
    console.log(`sent    ${call.label} ${hash}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
