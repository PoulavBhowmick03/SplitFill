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

// Legacy resolvers take a node. An ENSv2 PermissionedResolver takes the
// DNS-encoded name instead, and sets addresses by coin type.
const LEGACY_ABI = parseAbi([
  "function setAddr(bytes32 node, address a)",
  "function setText(bytes32 node, string key, string value)",
  "function setData(bytes32 node, string key, bytes value)",
]);
const PERMISSIONED_ABI = parseAbi([
  "function setAddress(bytes name, uint256 coinType, bytes value)",
  "function setText(bytes name, string key, string value)",
  "function setData(bytes name, string key, bytes value)",
]);

export type ResolverStyle = "permissioned" | "legacy";

type Setters = {
  addr(node: Hex, dnsName: Hex, address: Address): Hex;
  text(node: Hex, dnsName: Hex, key: string, value: string): Hex;
  data(node: Hex, dnsName: Hex, key: string, value: Hex): Hex;
};

const ETH_COIN_TYPE = 60n;

export function settersFor(style: ResolverStyle): Setters {
  if (style === "legacy") {
    return {
      addr: (node, _dns, a) =>
        encodeFunctionData({ abi: LEGACY_ABI, functionName: "setAddr", args: [node, a] }),
      text: (node, _dns, key, value) =>
        encodeFunctionData({ abi: LEGACY_ABI, functionName: "setText", args: [node, key, value] }),
      data: (node, _dns, key, value) =>
        encodeFunctionData({ abi: LEGACY_ABI, functionName: "setData", args: [node, key, value] }),
    };
  }
  return {
    addr: (_node, dns, a) =>
      encodeFunctionData({
        abi: PERMISSIONED_ABI,
        functionName: "setAddress",
        args: [dns, ETH_COIN_TYPE, a],
      }),
    text: (_node, dns, key, value) =>
      encodeFunctionData({ abi: PERMISSIONED_ABI, functionName: "setText", args: [dns, key, value] }),
    data: (_node, dns, key, value) =>
      encodeFunctionData({ abi: PERMISSIONED_ABI, functionName: "setData", args: [dns, key, value] }),
  };
}

export type GatewayRecordSpec = {
  name: string;
  resolver: Address;
  payTo: Address;
  endpoint: string;
  context?: string;
  paymentChainId: number;
  paymentAsset: Address;
  style?: ResolverStyle;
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
  style?: ResolverStyle;
};

export type CallSpec = {
  to: Address;
  label: string;
  dnsName: Hex;
  data: Hex;
};

function call(
  resolver: Address,
  dnsName: Hex,
  label: string,
  data: Hex,
): CallSpec {
  return { to: resolver, label, dnsName, data };
}

export function buildGatewayRecordCalls(spec: GatewayRecordSpec): CallSpec[] {
  const normalized = spec.name.trim().toLowerCase();
  const node = namehash(normalized);
  const dns = dnsEncode(normalized);
  const resolver = getAddress(spec.resolver);
  const set = settersFor(spec.style ?? "permissioned");

  const calls: CallSpec[] = [
    call(resolver, dns, `setAddress(${normalized})`, set.addr(node, dns, getAddress(spec.payTo))),
    call(
      resolver,
      dns,
      `setText(${normalized}, agent-endpoint[http])`,
      set.text(node, dns, "agent-endpoint[http]", spec.endpoint),
    ),
    call(
      resolver,
      dns,
      `setData(${normalized}, payment-preference)`,
      set.data(
        node,
        dns,
        "payment-preference",
        encodeErc7930Address(spec.paymentChainId, getAddress(spec.paymentAsset)),
      ),
    ),
  ];
  if (spec.context) {
    calls.push(
      call(
        resolver,
        dns,
        `setText(${normalized}, agent-context)`,
        set.text(node, dns, "agent-context", spec.context),
      ),
    );
  }
  return calls;
}

/** The two ENSIP-28 data records for one owned account: listing and proof. */
export function ownedAccountRecords(
  spec: Pick<AgentAccountSpec, "account" | "accountChainId" | "expiresAt" | "signature">,
): { key: string; value: Hex }[] {
  const account = getAddress(spec.account);
  const listingKey = `accounts[${spec.accountChainId}]`;
  return [
    { key: listingKey, value: encodeAbiParameters([{ type: "address" }], [account]) },
    {
      key: `${listingKey}[${account.toLowerCase()}]`,
      value: encodeAbiParameters(
        [{ type: "uint256" }, { type: "bytes" }],
        [spec.expiresAt, spec.signature],
      ),
    },
  ];
}

/**
 * Lists one owned account under the name and stores its consent proof, as
 * ENSIP-28 describes. `accounts[<chainId>]` is overwritten, so a name with
 * several accounts on one chain needs one combined listing.
 */
export function buildAgentOwnedAccountCalls(spec: AgentAccountSpec): CallSpec[] {
  const normalized = spec.name.trim().toLowerCase();
  const node = namehash(normalized);
  const dns = dnsEncode(normalized);
  const resolver = getAddress(spec.resolver);
  const set = settersFor(spec.style ?? "permissioned");
  return ownedAccountRecords(spec).map(({ key, value }) =>
    call(resolver, dns, `setData(${normalized}, ${key})`, set.data(node, dns, key, value)),
  );
}

function main(): void {
  const mode = process.argv[2];
  const style: ResolverStyle =
    process.env.SPLITFILL_RESOLVER_STYLE === "legacy" ? "legacy" : "permissioned";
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
      style,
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
      style,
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
