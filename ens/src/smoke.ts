// Manual Sepolia check: write one ENSIP-24 data record to a name you own, then
// read it back through the same reader the verifier uses.
//
//   SPLITFILL_SMOKE_KEY=0x...  testnet key that may write the name's records
//   SPLITFILL_SMOKE_NAME=...   a Sepolia name with a resolver
//   SPLITFILL_ENS_RPC_URL=...  Sepolia RPC
//
// This sends a transaction. It never runs in CI and refuses any chain but Sepolia.
import {
  createPublicClient,
  createWalletClient,
  http,
  isHex,
  namehash,
  parseAbi,
  toHex,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { settersFor } from "./provision.ts";
import {
  createRpcEnsReader,
  dnsEncode,
  DEFAULT_ENS_REGISTRY,
} from "./verify.ts";

const KEY = "splitfill-smoke";

async function main(): Promise<void> {
  const { SPLITFILL_SMOKE_KEY: key, SPLITFILL_SMOKE_NAME: name, SPLITFILL_ENS_RPC_URL: rpc } =
    process.env;
  if (!key || !name || !rpc || !isHex(key)) {
    console.error(
      "set SPLITFILL_SMOKE_KEY (testnet key), SPLITFILL_SMOKE_NAME and SPLITFILL_ENS_RPC_URL",
    );
    process.exit(2);
  }
  const transport = http(rpc);
  const publicClient = createPublicClient({ chain: sepolia, transport });
  if ((await publicClient.getChainId()) !== sepolia.id) {
    console.error("RPC is not Sepolia. Refusing to send a transaction.");
    process.exit(2);
  }
  const node = namehash(name);
  const resolver = await publicClient.readContract({
    address: DEFAULT_ENS_REGISTRY,
    abi: parseAbi(["function resolver(bytes32) view returns (address)"]),
    functionName: "resolver",
    args: [node],
  });
  if (/^0x0+$/.test(resolver)) {
    console.error(`${name} has no resolver. Set one before writing records.`);
    process.exit(1);
  }

  // setData(bytes,string,bytes) is the ENSv2 PermissionedResolver setter.
  let style: "permissioned" | "legacy" = "legacy";
  try {
    const v2 = await publicClient.readContract({
      address: resolver,
      abi: parseAbi(["function supportsInterface(bytes4) view returns (bool)"]),
      functionName: "supportsInterface",
      args: ["0xeb4b73bb"],
    });
    style = v2 ? "permissioned" : "legacy";
  } catch {
    // keep legacy
  }
  console.log(`resolver ${resolver} (${style})`);

  const value = toHex(`smoke ${new Date().toISOString()}`);
  const data: Hex = settersFor(style).data(node, dnsEncode(name), KEY, value);
  const account = privateKeyToAccount(key);
  const wallet = createWalletClient({ account, chain: sepolia, transport });
  const hash = await wallet.sendTransaction({ to: resolver, data });
  console.log(`sent ${hash}`);
  await publicClient.waitForTransactionReceipt({ hash });

  const reader = createRpcEnsReader(rpc, { chainId: sepolia.id });
  const read = await reader.data(name, node, KEY);
  if (read !== value) {
    console.error(`read back ${read}, expected ${value}`);
    process.exit(1);
  }
  console.log("ok: wrote and read back one ENSIP-24 data record");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
