import {
  createPublicClient,
  decodeAbiParameters,
  getAddress,
  http,
  isAddress,
  isHex,
  namehash,
  parseAbi,
  parseAbiParameters,
  verifyTypedData,
  type Address,
  type Hex,
} from "viem";
import { mainnet, sepolia } from "viem/chains";

export const DEFAULT_ENS_REGISTRY: Address =
  "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e";
const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

const REGISTRY_ABI = parseAbi([
  "function resolver(bytes32 node) view returns (address)",
]);
const RESOLVER_ABI = parseAbi([
  "function addr(bytes32 node) view returns (address)",
  "function data(bytes32 node, string key) view returns (bytes)",
]);

export const CONSENT_TYPES = {
  ENSIP28Consent: [
    { name: "node", type: "bytes32" },
    { name: "account", type: "address" },
    { name: "chainId", type: "uint256" },
    { name: "expiresAt", type: "uint64" },
  ],
} as const;

export type VerifyReason =
  | "expired"
  | "bad_signature"
  | "not_owned"
  | "unresolved";

export type VerifyResult =
  | { verified: true; name: string }
  | { verified: false; reason: VerifyReason };

export type NameClaim = {
  name: string;
  account: string;
  proof: string;
};

export type OwnershipState = "owned" | "not_owned" | "unresolved";

export type OwnershipLookup = (
  name: string,
  node: Hex,
  account: Address,
  chainId: number,
) => Promise<OwnershipState>;

type ParsedProof = {
  chainId: number;
  expiresAt: bigint;
  signature: Hex;
};

export function dnsEncode(name: string): Hex {
  const cleaned = name.trim().replace(/\.$/, "");
  if (!cleaned) {
    return "0x00";
  }
  const chunks: number[] = [];
  for (const label of cleaned.split(".")) {
    const bytes = new TextEncoder().encode(label);
    if (bytes.length < 1 || bytes.length > 63) {
      throw new Error(`Invalid ENS label length in "${name}"`);
    }
    chunks.push(bytes.length, ...bytes);
  }
  chunks.push(0);
  return `0x${Buffer.from(chunks).toString("hex")}`;
}

export function encodeErc7930Chain(chainId: number): Hex {
  if (!Number.isInteger(chainId) || chainId <= 0) {
    throw new Error("chainId must be a positive integer");
  }
  const hex = chainId.toString(16);
  const padded = hex.length % 2 === 0 ? hex : `0${hex}`;
  const ref = Buffer.from(padded, "hex");
  return `0x${Buffer.concat([
    Buffer.from([0x00, 0x01, 0x00, 0x00, ref.length]),
    ref,
    Buffer.from([0x00]),
  ]).toString("hex")}`;
}

export function encodeErc7930Address(
  chainId: number,
  address?: Address,
): Hex {
  if (!Number.isInteger(chainId) || chainId <= 0) {
    throw new Error("chainId must be a positive integer");
  }
  const hex = chainId.toString(16);
  const padded = hex.length % 2 === 0 ? hex : `0${hex}`;
  const ref = Buffer.from(padded, "hex");
  const addrBuf = address
    ? Buffer.from(address.slice(2), "hex")
    : Buffer.alloc(0);
  return `0x${Buffer.concat([
    Buffer.from([0x00, 0x01, 0x00, 0x00, ref.length]),
    ref,
    Buffer.from([addrBuf.length]),
    addrBuf,
  ]).toString("hex")}`;
}

function parseProof(raw: string, defaultChainId: number): ParsedProof | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (isHex(trimmed)) {
    try {
      const [expiresAt, signature] = decodeAbiParameters(
        parseAbiParameters("uint64 expiresAt, bytes signature"),
        trimmed,
      );
      if (!isHex(signature)) {
        return null;
      }
      return { chainId: defaultChainId, expiresAt, signature };
    } catch {
      return null;
    }
  }

  let jsonText = trimmed;
  if (!trimmed.startsWith("{")) {
    try {
      jsonText = Buffer.from(trimmed, "base64").toString("utf8");
    } catch {
      return null;
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const chainId = record.chainId;
  const expiresAt = record.expiresAt;
  const signature = record.signature;
  if (
    typeof chainId !== "number" ||
    !Number.isInteger(chainId) ||
    chainId <= 0 ||
    (typeof expiresAt !== "number" && typeof expiresAt !== "string") ||
    typeof signature !== "string" ||
    !isHex(signature)
  ) {
    return null;
  }
  try {
    const expiry = BigInt(expiresAt);
    if (expiry <= 0n) {
      return null;
    }
    return { chainId, expiresAt: expiry, signature };
  } catch {
    return null;
  }
}

export function createRpcOwnershipLookup(
  rpcUrl: string,
  options?: { chainId?: number; registryAddress?: Address },
): OwnershipLookup {
  const chain = options?.chainId === sepolia.id ? sepolia : mainnet;
  const registry = options?.registryAddress ?? DEFAULT_ENS_REGISTRY;
  const client = createPublicClient({ chain, transport: http(rpcUrl) });

  return async (
    _name: string,
    node: Hex,
    account: Address,
    chainId: number,
  ): Promise<OwnershipState> => {
    const resolver = await client.readContract({
      address: registry,
      abi: REGISTRY_ABI,
      functionName: "resolver",
      args: [node],
    });
    if (resolver.toLowerCase() === ZERO_ADDRESS) {
      return "unresolved";
    }

    let resolvedAddr: Address = ZERO_ADDRESS;
    try {
      resolvedAddr = await client.readContract({
        address: resolver,
        abi: RESOLVER_ABI,
        functionName: "addr",
        args: [node],
      });
    } catch {
      resolvedAddr = ZERO_ADDRESS;
    }
    if (resolvedAddr.toLowerCase() === account.toLowerCase()) {
      return "owned";
    }

    const chainKey = encodeErc7930Chain(chainId);
    const keyedByAccount = `accounts[${chainKey}][${account.toLowerCase()}]`;
    const keyedByIndex = `account[${chainKey}][0]`;
    for (const key of [keyedByAccount, keyedByIndex]) {
      try {
        const value = await client.readContract({
          address: resolver,
          abi: RESOLVER_ABI,
          functionName: "data",
          args: [node, key],
        });
        if (value && value !== "0x") {
          if (key === keyedByAccount) {
            return "owned";
          }
          if (
            value.length === 42 &&
            value.toLowerCase() === account.toLowerCase()
          ) {
            return "owned";
          }
        }
      } catch {
        // Resolver may not implement ENSIP-24 data().
      }
    }

    return resolvedAddr.toLowerCase() === ZERO_ADDRESS
      ? "unresolved"
      : "not_owned";
  };
}

export async function verifyClaim(
  claim: NameClaim,
  options: {
    lookupOwnership: OwnershipLookup;
    nowSeconds?: () => number;
    defaultChainId?: number;
  },
): Promise<VerifyResult> {
  const name = claim.name.trim().toLowerCase();
  if (!name || !name.includes(".") || !isAddress(claim.account)) {
    return { verified: false, reason: "bad_signature" };
  }
  const account = getAddress(claim.account);
  const parsed = parseProof(claim.proof, options.defaultChainId ?? mainnet.id);
  if (!parsed) {
    return { verified: false, reason: "bad_signature" };
  }

  const now = BigInt(options.nowSeconds ? options.nowSeconds() : Math.floor(Date.now() / 1000));
  if (parsed.expiresAt <= now) {
    return { verified: false, reason: "expired" };
  }

  const node = namehash(name);
  let validSig = false;
  try {
    validSig = await verifyTypedData({
      address: account,
      domain: {
        name: "SplitFill ENS Consent",
        version: "1",
        chainId: parsed.chainId,
      },
      types: CONSENT_TYPES,
      primaryType: "ENSIP28Consent",
      message: {
        node,
        account,
        chainId: BigInt(parsed.chainId),
        expiresAt: parsed.expiresAt,
      },
      signature: parsed.signature,
    });
  } catch {
    validSig = false;
  }
  if (!validSig) {
    return { verified: false, reason: "bad_signature" };
  }

  const ownership = await options.lookupOwnership(
    name,
    node,
    account,
    parsed.chainId,
  );
  if (ownership === "unresolved") {
    return { verified: false, reason: "unresolved" };
  }
  if (ownership === "not_owned") {
    return { verified: false, reason: "not_owned" };
  }
  return { verified: true, name };
}
