// Read-only check of the live ENS state on Sepolia. Sends nothing, needs no key.
//
//   node check.ts [name] [rpc]        defaults: splitfill.eth, a public Sepolia RPC
//
// Exits 0 only if the gateway records, every reader found, the registry link
// and the subname ownership all check out.
import {
  bytesToHex,
  createPublicClient,
  decodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  namehash,
  parseAbi,
  type Address,
} from "viem";
import { packetToBytes } from "viem/ens";
import { sepolia } from "viem/chains";
import { parseCardUri, registryReadAbi as erc8004Abi, verifyAgentLink } from "./agent-registry.ts";
import { SEPOLIA_ENSV2, labelhash, registryReadAbi } from "./subnames.ts";
import {
  createRpcEnsReader,
  createSignatureVerifier,
  findResolver,
  verifyClaim,
} from "./verify.ts";

const name = process.argv[2] ?? "splitfill.eth";
const rpc = process.argv[3] ?? "https://ethereum-sepolia-rpc.publicnode.com";
const PAY_CHAIN = 84532;
const MAX_READERS = 12;

const pub = createPublicClient({ chain: sepolia, transport: http(rpc) });
const reader = createRpcEnsReader(rpc, { chainId: sepolia.id });
const verifySignature = createSignatureVerifier();
let failed = 0;
const line = (ok: boolean, text: string) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${text}`);
};

const UR = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
const UR_ABI = parseAbi(["function resolve(bytes name, bytes data) view returns (bytes, address)"]);
const ADDR_ABI = parseAbi(["function addr(bytes32) view returns (address)"]);

async function addrOf(n: string): Promise<Address | null> {
  try {
    const [result] = await pub.readContract({
      address: UR,
      abi: UR_ABI,
      functionName: "resolve",
      args: [
        bytesToHex(packetToBytes(n)),
        encodeFunctionData({ abi: ADDR_ABI, functionName: "addr", args: [namehash(n)] }),
      ],
    });
    const [a] = decodeAbiParameters([{ type: "address" }], result);
    return /^0x0+$/.test(a) ? null : getAddress(a);
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  console.log(`checking ${name} on Sepolia via ${new URL(rpc).host}\n`);
  const node = namehash(name);
  const resolver = await findResolver(rpc, name, { chainId: sepolia.id });
  line(!!resolver, `resolver found: ${resolver}`);

  const payTo = await addrOf(name);
  line(!!payTo, `pay-to address record: ${payTo}`);
  const endpoint =
    (await reader.text(name, node, "agent-endpoint[http]")) || (await reader.text(name, node, "agent-endpoint"));
  line(!!endpoint, `gateway endpoint: ${endpoint || "missing"}`);
  if (endpoint) {
    // A record that points nowhere is not discovery. Ask the host for its pools.
    let served = "";
    try {
      const res = await fetch(new URL("/v1/pools", endpoint), { signal: AbortSignal.timeout(10_000) });
      const body = (await res.json()) as { pools?: unknown[] };
      served = res.ok && Array.isArray(body.pools) ? `${body.pools.length} pool(s)` : `HTTP ${res.status}`;
      line(res.ok && Array.isArray(body.pools), `endpoint serves the gateway API: ${served}`);
    } catch (error) {
      line(false, `endpoint serves the gateway API: unreachable (${(error as Error).message})`);
    }
  }
  const pref = await reader.data(name, node, "payment-preference");
  line(pref !== "0x", `payment preference (ENSIP-31): ${pref !== "0x" ? "published" : "missing"}`);

  // The registry entry is found from the name's own context record.
  let agentId: bigint | undefined;
  try {
    const ctx = JSON.parse((await reader.text(name, node, "agent-context")) || "{}") as {
      erc8004?: { agentId?: string };
    };
    if (ctx.erc8004?.agentId) agentId = BigInt(ctx.erc8004.agentId);
  } catch {
    // free-form record
  }
  if (agentId === undefined) {
    line(false, "ENSIP-25 link: no erc8004 entry in agent-context");
  } else {
    const link = await verifyAgentLink({
      reader,
      name,
      chainId: sepolia.id,
      agentId,
      readCard: async (id) =>
        parseCardUri(
          await pub.readContract({
            address: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
            abi: erc8004Abi,
            functionName: "tokenURI",
            args: [id],
          }),
        ),
    });
    line(link.linked, `ENSIP-25 link to ERC-8004 agent #${agentId}: ${link.linked ? "linked" : link.reason}`);
  }

  const label = name.replace(/\.eth$/, "");
  const registry = await pub.readContract({
    address: SEPOLIA_ENSV2.ethRegistry,
    abi: [
      { type: "function", name: "getSubregistry", stateMutability: "view", inputs: [{ name: "l", type: "string" }], outputs: [{ type: "address" }] },
    ],
    functionName: "getSubregistry",
    args: [label],
  });
  const hasRegistry = !/^0x0+$/.test(registry);
  line(hasRegistry, `subregistry attached: ${registry}`);

  let found = 0;
  let verified = 0;
  let owned = 0;
  for (let i = 1; i <= MAX_READERS; i++) {
    const readerName = `reader-${i}.${name}`;
    const account = await addrOf(readerName);
    if (!account) continue;
    found++;
    const result = await verifyClaim(
      { name: readerName, account, accountChainId: PAY_CHAIN },
      { reader, verifySignature, ensChainId: sepolia.id },
    );
    let own = "n/a";
    if (hasRegistry) {
      const state = await pub.readContract({
        address: registry,
        abi: registryReadAbi,
        functionName: "getState",
        args: [labelhash(`reader-${i}`)],
      });
      const mine = state.status === 2 && state.latestOwner.toLowerCase() === account.toLowerCase();
      own = mine ? "owned by its own wallet" : state.status === 2 ? "registered, other owner" : "not registered";
      if (mine) owned++;
    }
    if (result.verified) verified++;
    console.log(`      ${readerName}  ${account.slice(0, 8)}…  consent ${result.verified ? "verified" : `NOT verified (${result.reason})`}  ${own}`);
  }
  line(found > 0, `readers found: ${found}`);
  line(found > 0 && verified === found, `readers with a valid consent: ${verified}/${found}`);
  line(!hasRegistry || owned === found, `readers owned by their own wallet: ${owned}/${found}`);

  console.log(`\n${failed ? `FAILED (${failed} check${failed > 1 ? "s" : ""})` : "ALL CHECKS PASSED"}`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
