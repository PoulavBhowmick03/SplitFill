import {
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  namehash,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { dnsEncode, encodeErc7930Address } from "./verify.ts";

const SETTER_ABI = parseAbi([
  "function setAddr(bytes32 node, address a)",
  "function setText(bytes32 node, string key, string value)",
  "function setData(bytes32 node, string key, bytes value)",
]);

export type GatewayRecordSpec = {
  name: string;
  resolver: Address;
  payTo: Address;
  endpoint: string;
  context?: string;
  paymentChainId: number;
  paymentAsset: Address;
};

export type AgentAccountSpec = {
  name: string;
  resolver: Address;
  account: Address;
  /** Chain the account pays from. */
  accountChainId: number;
  /** The account's own signed ENSIP-28 consent for this name. */
  expiresAt: bigint;
  signature: Hex;
};

export type CallSpec = {
  to: Address;
  label: string;
  dnsName: Hex;
  data: Hex;
};

export function buildGatewayRecordCalls(spec: GatewayRecordSpec): CallSpec[] {
  const normalized = spec.name.trim().toLowerCase();
  const node = namehash(normalized);
  const dnsName = dnsEncode(normalized);
  const resolver = getAddress(spec.resolver);
  const payTo = getAddress(spec.payTo);
  const paymentAsset = getAddress(spec.paymentAsset);

  const calls: CallSpec[] = [
    {
      to: resolver,
      label: `setAddr(${normalized})`,
      dnsName,
      data: encodeFunctionData({
        abi: SETTER_ABI,
        functionName: "setAddr",
        args: [node, payTo],
      }),
    },
    {
      to: resolver,
      label: `setText(${normalized}, agent-endpoint[http])`,
      dnsName,
      data: encodeFunctionData({
        abi: SETTER_ABI,
        functionName: "setText",
        args: [node, "agent-endpoint[http]", spec.endpoint],
      }),
    },
    {
      to: resolver,
      label: `setData(${normalized}, payment-preference)`,
      dnsName,
      data: encodeFunctionData({
        abi: SETTER_ABI,
        functionName: "setData",
        args: [
          node,
          "payment-preference",
          encodeErc7930Address(spec.paymentChainId, paymentAsset),
        ],
      }),
    },
  ];

  if (spec.context) {
    calls.push({
      to: resolver,
      label: `setText(${normalized}, agent-context)`,
      dnsName,
      data: encodeFunctionData({
        abi: SETTER_ABI,
        functionName: "setText",
        args: [node, "agent-context", spec.context],
      }),
    });
  }
  return calls;
}

/**
 * Lists one owned account under the name and stores its consent proof, as
 * ENSIP-28 describes. `accounts[<chainId>]` is overwritten, so a name with
 * several accounts needs one combined listing.
 */
export function buildAgentOwnedAccountCalls(spec: AgentAccountSpec): CallSpec[] {
  const normalized = spec.name.trim().toLowerCase();
  const node = namehash(normalized);
  const dnsName = dnsEncode(normalized);
  const resolver = getAddress(spec.resolver);
  const account = getAddress(spec.account);
  const listingKey = `accounts[${spec.accountChainId}]`;
  const proofKey = `${listingKey}[${account.toLowerCase()}]`;
  const setData = (key: string, value: Hex): CallSpec => ({
    to: resolver,
    label: `setData(${normalized}, ${key})`,
    dnsName,
    data: encodeFunctionData({
      abi: SETTER_ABI,
      functionName: "setData",
      args: [node, key, value],
    }),
  });

  return [
    setData(listingKey, encodeAbiParameters([{ type: "address" }], [account])),
    setData(
      proofKey,
      encodeAbiParameters(
        [{ type: "uint256" }, { type: "bytes" }],
        [spec.expiresAt, spec.signature],
      ),
    ),
  ];
}

function main(): void {
  const mode = process.argv[2];
  if (mode === "gateway") {
    const [, , , name, resolver, payTo, endpoint, chainId, asset, context] =
      process.argv;
    if (!name || !resolver || !payTo || !endpoint || !chainId || !asset) {
      console.error(
        "usage: provision.ts gateway <name> <resolver> <payTo> <endpoint> <chainId> <asset> [context]",
      );
      process.exit(2);
    }
    const calls = buildGatewayRecordCalls({
      name,
      resolver: resolver as Address,
      payTo: payTo as Address,
      endpoint,
      paymentChainId: Number(chainId),
      paymentAsset: asset as Address,
      context,
    });
    console.log(JSON.stringify(calls, null, 2));
    return;
  }
  if (mode === "agent") {
    const [, , , name, resolver, account, chainId, expiresAt, signature] =
      process.argv;
    if (!name || !resolver || !account || !chainId || !expiresAt || !signature) {
      console.error(
        "usage: provision.ts agent <name> <resolver> <account> <accountChainId> <expiresAt> <signature>",
      );
      process.exit(2);
    }
    const calls = buildAgentOwnedAccountCalls({
      name,
      resolver: resolver as Address,
      account: account as Address,
      accountChainId: Number(chainId),
      expiresAt: BigInt(expiresAt),
      signature: signature as Hex,
    });
    console.log(JSON.stringify(calls, null, 2));
    return;
  }
  console.error("usage: provision.ts <gateway|agent> ...");
  process.exit(2);
}

if (
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("provision.ts")
) {
  main();
}
