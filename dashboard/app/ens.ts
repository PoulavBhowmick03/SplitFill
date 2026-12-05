// Live ENS reads for the dashboard. Everything here comes from chain at view
// time: nothing about a name, a reader or a link is stored in the page.
import {
  bytesToHex,
  createPublicClient,
  decodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  isAddress,
  keccak256,
  namehash,
  toHex,
  parseAbi,
  verifyTypedData,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { sepolia } from "viem/chains";
import { packetToBytes } from "viem/ens";

// Canonical ENS entry point on mainnet and testnets. It serves ENSv2 resolvers.
const UNIVERSAL_RESOLVER: Address = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
export const ENS_RPC =
  process.env.NEXT_PUBLIC_ENS_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
export const ENS_NAME = process.env.NEXT_PUBLIC_ENS_NAME ?? "splitfill.eth";
/** Chain the readers pay from. */
export const PAY_CHAIN = Number(process.env.NEXT_PUBLIC_PAY_CHAIN_ID ?? "84532");
const MAX_READERS = 12;

const UR_ABI = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes result, address resolver)",
]);
const PROFILE_ABI = parseAbi([
  "function addr(bytes32 node) view returns (address)",
  "function text(bytes32 node, string key) view returns (string)",
  "function data(bytes32 node, string key) view returns (bytes)",
]);
const REGISTRY_ABI = parseAbi(["function tokenURI(uint256 agentId) view returns (string)"]);
// ENSv2 on Sepolia: the .eth registry, and the subregistry each parent name attaches.
const ETH_REGISTRY: Address = "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4";
const ETH_REGISTRY_ABI = parseAbi(["function getSubregistry(string label) view returns (address)"]);
const USER_REGISTRY_ABI = parseAbi([
  "function getState(uint256 anyId) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource))",
]);

export type EnsClient = PublicClient;
export const createEnsClient = (rpc = ENS_RPC): EnsClient =>
  createPublicClient({ chain: sepolia, transport: http(rpc) });

/** One profile call through the Universal Resolver. null when it cannot answer. */
async function ur(client: EnsClient, name: string, calldata: Hex): Promise<Hex | null> {
  try {
    const [result] = await client.readContract({
      address: UNIVERSAL_RESOLVER,
      abi: UR_ABI,
      functionName: "resolve",
      args: [bytesToHex(packetToBytes(name)), calldata],
    });
    return result;
  } catch {
    return null;
  }
}

async function addrOf(client: EnsClient, name: string): Promise<Address | null> {
  const raw = await ur(
    client,
    name,
    encodeFunctionData({ abi: PROFILE_ABI, functionName: "addr", args: [namehash(name)] }),
  );
  if (!raw) return null;
  const [value] = decodeAbiParameters([{ type: "address" }], raw);
  return /^0x0+$/.test(value) ? null : getAddress(value);
}

async function textOf(client: EnsClient, name: string, key: string): Promise<string> {
  const raw = await ur(
    client,
    name,
    encodeFunctionData({ abi: PROFILE_ABI, functionName: "text", args: [namehash(name), key] }),
  );
  if (!raw) return "";
  try {
    return decodeAbiParameters([{ type: "string" }], raw)[0];
  } catch {
    return "";
  }
}

async function dataOf(client: EnsClient, name: string, key: string): Promise<Hex> {
  const raw = await ur(
    client,
    name,
    encodeFunctionData({ abi: PROFILE_ABI, functionName: "data", args: [namehash(name), key] }),
  );
  if (!raw) return "0x";
  try {
    return decodeAbiParameters([{ type: "bytes" }], raw)[0];
  } catch {
    return "0x";
  }
}

export type Erc8004Ref = { registry: Address; chainId: number; agentId: string };
export type Profile = {
  name: string;
  address: Address;
  endpoint?: string;
  hasPaymentPreference: boolean;
  erc8004?: Erc8004Ref;
};

/** Gateway profile: payTo, endpoint, payment preference, registry entry. */
export async function readProfile(client: EnsClient, name: string): Promise<Profile | null> {
  const address = await addrOf(client, name);
  if (!address) return null;
  const endpoint =
    (await textOf(client, name, "agent-endpoint[http]")) ||
    (await textOf(client, name, "agent-endpoint"));
  const pref = await dataOf(client, name, "payment-preference");
  let erc8004: Erc8004Ref | undefined;
  try {
    const ctx = JSON.parse((await textOf(client, name, "agent-context")) || "{}") as {
      erc8004?: { registry?: string; chainId?: number; agentId?: string };
    };
    const ref = ctx.erc8004;
    if (ref?.registry && isAddress(ref.registry) && ref.chainId && ref.agentId) {
      erc8004 = { registry: getAddress(ref.registry), chainId: ref.chainId, agentId: ref.agentId };
    }
  } catch {
    // agent-context is free-form. Ignore anything that is not our JSON.
  }
  return {
    name,
    address,
    endpoint: endpoint || undefined,
    hasPaymentPreference: pref !== "0x",
    erc8004,
  };
}

export type ReaderStatus =
  | {
      name: string;
      account: Address;
      verified: true;
      expiresAt: number;
      listingKey: string;
      proofKey: string;
    }
  | { name: string; account: Address; verified: false; reason: string };

const CONSENT_TYPES = {
  Consent: [
    { name: "node", type: "bytes32" },
    { name: "accountChainId", type: "uint256" },
    { name: "account", type: "address" },
    { name: "expiresAt", type: "uint256" },
  ],
} as const;
const MAX_PROOF_SECONDS = 2 * 366 * 86_400;

/** ENSIP-28 check, run in the browser from the name's own records. */
export async function readReader(client: EnsClient, name: string): Promise<ReaderStatus | null> {
  const account = await addrOf(client, name);
  if (!account) return null;
  const fail = (reason: string): ReaderStatus => ({ name, account, verified: false, reason });
  const listing = await dataOf(client, name, `accounts[${PAY_CHAIN}]`);
  const listed: string[] = [];
  for (let i = 2; i + 64 <= listing.length; i += 64) {
    listed.push(`0x${listing.slice(i + 24, i + 64)}`.toLowerCase());
  }
  if (!listed.length) return fail("no consent published, or it was revoked");
  if (!listed.includes(account.toLowerCase())) return fail("not listed by the name");
  const proof = await dataOf(client, name, `accounts[${PAY_CHAIN}][${account.toLowerCase()}]`);
  if (proof === "0x") return fail("no consent record");
  let expiresAt: bigint;
  let signature: Hex;
  try {
    [expiresAt, signature] = decodeAbiParameters(
      [{ type: "uint256" }, { type: "bytes" }],
      proof,
    );
  } catch {
    return fail("unreadable consent");
  }
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (expiresAt === 0n || signature === "0x") return fail("empty consent");
  if (now >= expiresAt) return fail("consent expired");
  if (expiresAt > now + BigInt(MAX_PROOF_SECONDS)) return fail("consent lasts too long");
  const ok = await verifyTypedData({
    address: account,
    domain: { name: "ENS Name Owned Accounts", version: "1", chainId: sepolia.id },
    types: CONSENT_TYPES,
    primaryType: "Consent",
    message: {
      node: namehash(name),
      accountChainId: BigInt(PAY_CHAIN),
      account,
      expiresAt,
    },
    signature,
  }).catch(() => false);
  return ok
    ? {
        name,
        account,
        verified: true,
        expiresAt: Number(expiresAt),
        listingKey: `accounts[${PAY_CHAIN}]`,
        proofKey: `accounts[${PAY_CHAIN}][${account.toLowerCase()}]`,
      }
    : fail("signature does not match");
}

/** reader-1..reader-N under the parent that currently resolve. */
export async function readFleet(client: EnsClient, parent: string): Promise<ReaderStatus[]> {
  const labels = Array.from({ length: MAX_READERS }, (_, i) => `reader-${i + 1}.${parent}`);
  const all = await Promise.all(labels.map((name) => readReader(client, name)));
  return all.filter((r): r is ReaderStatus => r !== null);
}

export type AgentLink =
  | { linked: true; agentId: string; registry: Address }
  | { linked: false; reason: string };

function erc7930(chainId: number, address: Address): string {
  const hex = chainId.toString(16);
  const ref = hex.length % 2 ? `0${hex}` : hex;
  const len = (ref.length / 2).toString(16).padStart(2, "0");
  return `0x00010000${len}${ref}14${address.slice(2).toLowerCase()}`;
}

/** ENSIP-25: the record on the name, and the registry entry naming it back. */
export async function readAgentLink(client: EnsClient, profile: Profile): Promise<AgentLink> {
  const ref = profile.erc8004;
  if (!ref) return { linked: false, reason: "the name does not point at a registry entry" };
  const key = `agent-registration[${erc7930(ref.chainId, ref.registry)}][${ref.agentId}]`;
  if (!(await textOf(client, profile.name, key)).trim()) {
    return { linked: false, reason: "no agent-registration record on the name" };
  }
  try {
    const uri = await client.readContract({
      address: ref.registry,
      abi: REGISTRY_ABI,
      functionName: "tokenURI",
      args: [BigInt(ref.agentId)],
    });
    const match = /^data:application\/json;base64,(.+)$/.exec(uri);
    const card = match ? (JSON.parse(atob(match[1])) as { services?: { name: string; endpoint: string }[] }) : null;
    const claimed = card?.services?.find((s) => s.name === "ENS")?.endpoint?.toLowerCase();
    return claimed === profile.name.toLowerCase()
      ? { linked: true, agentId: ref.agentId, registry: ref.registry }
      : { linked: false, reason: "the registry entry names a different ENS name" };
  } catch {
    return { linked: false, reason: "the registry entry could not be read" };
  }
}


export type Registration = {
  registry: Address;
  /** 0 available, 1 reserved, 2 registered. */
  status: number;
  owner: Address;
  expiresAt: number;
};

/** Who owns `name` in the parent's subregistry. Only second-level .eth parents. */
export async function readRegistration(
  client: EnsClient,
  parent: string,
  name: string,
): Promise<Registration | null> {
  const parentLabel = parent.replace(/\.eth$/, "");
  const suffix = `.${parent}`;
  if (!name.endsWith(suffix) || parentLabel.includes(".")) return null;
  const label = name.slice(0, -suffix.length);
  if (!label || label.includes(".")) return null;
  try {
    const registry = await client.readContract({
      address: ETH_REGISTRY,
      abi: ETH_REGISTRY_ABI,
      functionName: "getSubregistry",
      args: [parentLabel],
    });
    if (/^0x0+$/.test(registry)) return null;
    const state = await client.readContract({
      address: registry,
      abi: USER_REGISTRY_ABI,
      functionName: "getState",
      args: [BigInt(keccak256(toHex(label)))],
    });
    return {
      registry,
      status: state.status,
      owner: state.latestOwner,
      expiresAt: Number(state.expiry),
    };
  } catch {
    return null;
  }
}

/** The resolver contract serving `name`, as the Universal Resolver reports it. */
export async function readResolver(client: EnsClient, name: string): Promise<Address | null> {
  try {
    const [, resolver] = await client.readContract({
      address: UNIVERSAL_RESOLVER,
      abi: UR_ABI,
      functionName: "resolve",
      args: [
        bytesToHex(packetToBytes(name)),
        encodeFunctionData({ abi: PROFILE_ABI, functionName: "addr", args: [namehash(name)] }),
      ],
    });
    return resolver;
  } catch {
    return null;
  }
}

export const sepoliaScan = {
  address: (address: string) => `https://sepolia.etherscan.io/address/${address}`,
  ensApp: (name: string) => `https://sepolia.app.ens.domains/${name}`,
};
