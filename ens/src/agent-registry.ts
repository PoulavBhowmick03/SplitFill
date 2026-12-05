// ENSIP-25: link an ENS name to an entry in an onchain AI agent registry.
//
// The registry is ERC-8004's identity registry. The name owner attests the
// link with the text record  agent-registration[<erc7930 registry>][<agentId>]
// set to a non-empty value (https://docs.ens.domains/ensip/25). A client that
// starts from a registry entry reads that record on the claimed name.
import {
  encodeFunctionData,
  getAddress,
  namehash,
  parseAbi,
  parseEventLogs,
  zeroAddress,
  type Address,
  type Log,
} from "viem";
import { settersFor, type CallSpec } from "./provision.ts";
import { dnsEncode, encodeErc7930Address, type EnsReader } from "./verify.ts";

/** ERC-8004 identity registry on Sepolia. Checked onchain: "AgentIdentity", v2.0.0. */
export const SEPOLIA_ERC8004_IDENTITY: Address = "0x8004A818BFB912233c491871b3d84c89A494BD9e";

const REGISTRY_ABI = parseAbi([
  "function register(string agentURI) returns (uint256 agentId)",
  "function tokenURI(uint256 agentId) view returns (string)",
  "function ownerOf(uint256 agentId) view returns (address)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
]);

/** The ENSIP-25 text key for one registry entry. */
export function registrationKey(registry: Address, chainId: number, agentId: bigint | string): string {
  return `agent-registration[${encodeErc7930Address(chainId, getAddress(registry))}][${agentId}]`;
}

export type AgentCard = {
  type: string;
  name: string;
  description: string;
  services: { name: string; endpoint: string; version?: string }[];
  x402Support: boolean;
  active: boolean;
  registrations: { agentId: number; agentRegistry: string }[];
};

/** An ERC-8004 registration file that names the ENS name and the gateway endpoint. */
export function agentCard(spec: {
  name: string;
  description: string;
  endpoint: string;
  ensName: string;
}): AgentCard {
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: spec.name,
    description: spec.description,
    services: [
      { name: "web", endpoint: spec.endpoint },
      { name: "ENS", endpoint: spec.ensName, version: "v1" },
    ],
    x402Support: true,
    active: true,
    registrations: [],
  };
}

/** A self-contained agentURI, so the card needs no hosting. */
export function cardDataUri(card: AgentCard): string {
  return `data:application/json;base64,${Buffer.from(JSON.stringify(card)).toString("base64")}`;
}

export function buildRegisterAgent(agentUri: string, registry = SEPOLIA_ERC8004_IDENTITY): CallSpec {
  return {
    to: getAddress(registry),
    label: "register agent in the ERC-8004 identity registry",
    dnsName: "0x00",
    data: encodeFunctionData({ abi: REGISTRY_ABI, functionName: "register", args: [agentUri] }),
  };
}

/** The new agent's id: the ERC-721 mint in the registration receipt. */
export function agentIdFromReceipt(logs: Log[], registry = SEPOLIA_ERC8004_IDENTITY): bigint {
  const mints = parseEventLogs({ abi: REGISTRY_ABI, eventName: "Transfer", logs }).filter(
    (log) =>
      log.address.toLowerCase() === registry.toLowerCase() && log.args.from === zeroAddress,
  );
  if (mints.length !== 1) throw new Error("expected exactly one mint in the receipt");
  return mints[0].args.tokenId;
}

/** The name owner's attestation that `name` belongs to registry entry `agentId`. */
export function buildLinkAgent(spec: {
  name: string;
  resolver: Address;
  registry?: Address;
  chainId: number;
  agentId: bigint;
}): CallSpec {
  const name = spec.name.toLowerCase();
  const key = registrationKey(spec.registry ?? SEPOLIA_ERC8004_IDENTITY, spec.chainId, spec.agentId);
  const dns = dnsEncode(name);
  return {
    to: getAddress(spec.resolver),
    label: `setText(${name}, ${key})`,
    dnsName: dns,
    data: settersFor("permissioned").text(namehash(name), dns, key, "1"),
  };
}

export type LinkResult =
  | { linked: true }
  | { linked: false; reason: "no_record" | "card_names_another_name" | "card_unreadable" };

/**
 * Registry-to-ENS verification, plus a check that the registry entry itself
 * names this ENS name. `readCard` fetches the agentURI of the entry.
 */
export async function verifyAgentLink(spec: {
  reader: EnsReader;
  name: string;
  registry?: Address;
  chainId: number;
  agentId: bigint;
  readCard: (agentId: bigint) => Promise<AgentCard | null>;
}): Promise<LinkResult> {
  const name = spec.name.toLowerCase();
  const key = registrationKey(spec.registry ?? SEPOLIA_ERC8004_IDENTITY, spec.chainId, spec.agentId);
  const value = await spec.reader.text(name, namehash(name), key);
  if (!value.trim()) return { linked: false, reason: "no_record" };
  const card = await spec.readCard(spec.agentId);
  if (!card) return { linked: false, reason: "card_unreadable" };
  const claimed = card.services.find((s) => s.name === "ENS")?.endpoint?.toLowerCase();
  return claimed === name ? { linked: true } : { linked: false, reason: "card_names_another_name" };
}

/** Decode a data: agentURI produced by `cardDataUri`. */
export function parseCardUri(uri: string): AgentCard | null {
  const match = /^data:application\/json;base64,(.+)$/.exec(uri);
  if (!match) return null;
  try {
    return JSON.parse(Buffer.from(match[1], "base64").toString("utf8")) as AgentCard;
  } catch {
    return null;
  }
}

export const registryReadAbi = REGISTRY_ABI;
