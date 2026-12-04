import {
  createPublicClient,
  decodeAbiParameters,
  encodeFunctionData,
  getAddress,
  hashTypedData,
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
const WILDCARD_ABI = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes)",
]);
const RESOLVER_ABI = parseAbi([
  "function addr(bytes32 node) view returns (address)",
  "function data(bytes32 node, string key) view returns (bytes)",
]);

// ENSIP-28 consent message. See https://docs.ens.domains/ensip/28.
export const CONSENT_DOMAIN_NAME = "ENS Name Owned Accounts";
export const CONSENT_TYPES = {
  Consent: [
    { name: "node", type: "bytes32" },
    { name: "accountChainId", type: "uint256" },
    { name: "account", type: "address" },
    { name: "expiresAt", type: "uint256" },
  ],
} as const;

// "valid for at most the two years preceding" expiresAt. 366-day years keep
// the check from rejecting a proof by a day.
const MAX_PROOF_SECONDS = 2n * 366n * 86_400n;
const ERC1271_MAGIC = "0x1626ba7e";
const ERC1271_ABI = parseAbi([
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
]);

export type VerifyReason =
  | "expired"
  | "bad_signature"
  | "not_owned"
  | "unresolved";

export type VerifyResult =
  | { verified: true; name: string }
  | { verified: false; reason: VerifyReason };

/** A payer's claim. The proof is read from the name's records, not sent. */
export type NameClaim = {
  name: string;
  account: string;
  /** Chain the listed account pays from, for example 84532. */
  accountChainId: number;
};

/** Reads the name's ENS records on the chain the name lives on. */
export type EnsReader = {
  hasResolver(node: Hex): Promise<boolean>;
  /** ENSIP-24 data record. "0x" when absent or unsupported. */
  data(name: string, node: Hex, key: string): Promise<Hex>;
};

export type ConsentCheck = {
  account: Address;
  accountChainId: number;
  node: Hex;
  ensChainId: number;
  expiresAt: bigint;
  signature: Hex;
};

/** Validates a consent signature on the account's own chain. */
export type SignatureVerifier = (check: ConsentCheck) => Promise<boolean>;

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

export function consentTypedData(check: Omit<ConsentCheck, "signature">) {
  return {
    domain: {
      name: CONSENT_DOMAIN_NAME,
      version: "1",
      chainId: check.ensChainId,
    },
    types: CONSENT_TYPES,
    primaryType: "Consent",
    message: {
      node: check.node,
      accountChainId: BigInt(check.accountChainId),
      account: check.account,
      expiresAt: check.expiresAt,
    },
  } as const;
}

export function createRpcEnsReader(
  rpcUrl: string,
  options?: { chainId?: number; registryAddress?: Address },
): EnsReader {
  const chain = options?.chainId === sepolia.id ? sepolia : mainnet;
  const registry = options?.registryAddress ?? DEFAULT_ENS_REGISTRY;
  const client = createPublicClient({ chain, transport: http(rpcUrl) });
  const resolverOf = (node: Hex) =>
    client.readContract({
      address: registry,
      abi: REGISTRY_ABI,
      functionName: "resolver",
      args: [node],
    });
  return {
    async hasResolver(node) {
      return (await resolverOf(node)).toLowerCase() !== ZERO_ADDRESS;
    },
    async data(name, node, key) {
      const resolver = await resolverOf(node);
      if (resolver.toLowerCase() === ZERO_ADDRESS) {
        return "0x";
      }
      try {
        return await client.readContract({
          address: resolver,
          abi: RESOLVER_ABI,
          functionName: "data",
          args: [node, key],
        });
      } catch {
        // An ENSv2 PermissionedResolver has no standalone getters and
        // answers the same profile call through ENSIP-10 `resolve`.
      }
      try {
        const calldata = encodeFunctionData({
          abi: RESOLVER_ABI,
          functionName: "data",
          args: [node, key],
        });
        const answer = await client.readContract({
          address: resolver,
          abi: WILDCARD_ABI,
          functionName: "resolve",
          args: [dnsEncode(name), calldata],
        });
        const [value] = decodeAbiParameters([{ type: "bytes" }], answer);
        return value;
      } catch {
        // Neither path is implemented: treat the record as absent.
        return "0x";
      }
    },
  };
}

/**
 * ENSIP-28 order: an account with code is validated with ERC-1271, any other
 * account with ecrecover. Without an RPC for the account's chain only
 * externally owned accounts can be verified.
 */
export function createSignatureVerifier(
  rpcUrls: Record<number, string> = {},
): SignatureVerifier {
  return async (check) => {
    const typed = consentTypedData(check);
    const rpc = rpcUrls[check.accountChainId];
    if (rpc) {
      const client = createPublicClient({ transport: http(rpc) });
      const code = await client.getCode({ address: check.account });
      if (code && code !== "0x") {
        try {
          const result = await client.readContract({
            address: check.account,
            abi: ERC1271_ABI,
            functionName: "isValidSignature",
            args: [hashTypedData(typed), check.signature],
          });
          return result.toLowerCase() === ERC1271_MAGIC;
        } catch {
          return false;
        }
      }
    }
    try {
      return await verifyTypedData({
        address: check.account,
        ...typed,
        signature: check.signature,
      });
    } catch {
      return false;
    }
  };
}

function listedAccounts(value: Hex): Address[] {
  const bytes = (value.length - 2) / 2;
  if (bytes === 0 || bytes % 32 !== 0) {
    return [];
  }
  const out: Address[] = [];
  for (let i = 0; i < bytes / 32; i++) {
    const word = value.slice(2 + i * 64, 2 + (i + 1) * 64);
    if (/^0{24}[0-9a-fA-F]{40}$/.test(word)) {
      out.push(getAddress(`0x${word.slice(24)}`));
    }
  }
  return out;
}

export async function verifyClaim(
  claim: NameClaim,
  options: {
    reader: EnsReader;
    verifySignature: SignatureVerifier;
    ensChainId: number;
    nowSeconds?: () => number;
  },
): Promise<VerifyResult> {
  const name = claim.name.trim().toLowerCase();
  if (
    !name ||
    !name.includes(".") ||
    !isAddress(claim.account) ||
    !Number.isInteger(claim.accountChainId) ||
    claim.accountChainId <= 0
  ) {
    return { verified: false, reason: "not_owned" };
  }
  const account = getAddress(claim.account);
  const node = namehash(name);
  if (!(await options.reader.hasResolver(node))) {
    return { verified: false, reason: "unresolved" };
  }

  const chain = claim.accountChainId;
  const listing = await options.reader.data(name, node, `accounts[${chain}]`);
  if (!listedAccounts(listing).some((listed) => listed === account)) {
    return { verified: false, reason: "not_owned" };
  }

  const record = await options.reader.data(
    name,
    node,
    `accounts[${chain}][${account.toLowerCase()}]`,
  );
  if (!isHex(record) || record === "0x") {
    return { verified: false, reason: "not_owned" };
  }
  let expiresAt: bigint;
  let signature: Hex;
  try {
    [expiresAt, signature] = decodeAbiParameters(
      parseAbiParameters("uint256 expiresAt, bytes signature"),
      record,
    );
  } catch {
    return { verified: false, reason: "bad_signature" };
  }
  if (expiresAt === 0n || signature === "0x") {
    return { verified: false, reason: "bad_signature" };
  }
  const now = BigInt(
    options.nowSeconds ? options.nowSeconds() : Math.floor(Date.now() / 1000),
  );
  if (now >= expiresAt) {
    return { verified: false, reason: "expired" };
  }
  if (expiresAt > now + MAX_PROOF_SECONDS) {
    return { verified: false, reason: "bad_signature" };
  }

  const valid = await options.verifySignature({
    account,
    accountChainId: chain,
    node,
    ensChainId: options.ensChainId,
    expiresAt,
    signature,
  });
  return valid
    ? { verified: true, name }
    : { verified: false, reason: "bad_signature" };
}
