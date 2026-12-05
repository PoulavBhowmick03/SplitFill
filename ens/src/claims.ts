// Self-service subnames: a wallet claims <label>.<parent> and owns it.
//
// The registrar wallet is NOT the name owner. It holds two narrow powers:
//   1. ROLE_REGISTRAR on the parent's UserRegistry (one grant by the owner), and
//   2. admin of its own "fleet" PermissionedResolver, where claimed names point.
// A compromised registrar can register names and write fleet records. It cannot
// touch the parent's own records (payTo, endpoint), because those live on the
// parent's resolver, where it holds no role.
//
// The claimer signs an ENSIP-28 consent in its own wallet. The registrar checks
// that signature before it spends gas, then writes the records the verifier reads.
import {
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  namehash,
  parseAbi,
  stringToHex,
  verifyTypedData,
  type Address,
  type Hex,
} from "viem";
import { buildAgentOwnedAccountCalls, settersFor, type CallSpec } from "./provision.ts";
import { ALL_ROLES, buildRegisterReader, ROLE_SET_RESOLVER, SEPOLIA_ENSV2 } from "./subnames.ts";
import { consentTypedData, dnsEncode } from "./verify.ts";

/** PermissionedResolverImpl on Sepolia, read from the live parent resolver's implementation slot. */
export const PERMISSIONED_RESOLVER_IMPL: Address = "0x115eb53f0c60696633855f90b138178fb40b2b2c";
export const ROLE_REGISTRAR = 1n << 0n;

const MIN_LABEL = 3;
const MAX_LABEL = 32;
const MAX_VALIDITY_SECONDS = 366n * 24n * 3600n;

const FACTORY_ABI = parseAbi(["function deployProxy(address implementation, uint256 salt, bytes data)"]);
const RESOLVER_INIT_ABI = parseAbi([
  "function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)",
]);
const EAC_ABI = parseAbi(["function grantRootRoles(uint256 roleBitmap, address account) returns (bool)"]);

export type ClaimCode = "bad_label" | "bad_request" | "bad_signature" | "expired" | "expiry_too_far";

export class ClaimError extends Error {
  code: ClaimCode;
  constructor(code: ClaimCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Lowercase letters, digits and hyphens, no leading or trailing hyphen, 3 to 32 characters. */
export function normalizeLabel(label: unknown): string {
  if (typeof label !== "string") throw new ClaimError("bad_label", "label must be a string");
  const value = label.trim().toLowerCase();
  if (value.length < MIN_LABEL || value.length > MAX_LABEL) {
    throw new ClaimError("bad_label", `label must be ${MIN_LABEL} to ${MAX_LABEL} characters`);
  }
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value)) {
    throw new ClaimError("bad_label", "label may use a-z, 0-9 and hyphens, not at the ends");
  }
  return value;
}

/** Owner transaction: let the registrar register names in the parent's UserRegistry. */
export function buildGrantRegistrar(registry: Address, registrar: Address): CallSpec {
  return {
    to: getAddress(registry),
    label: `grant ROLE_REGISTRAR on ${registry} to ${registrar}`,
    dnsName: "0x00",
    data: encodeFunctionData({
      abi: EAC_ABI,
      functionName: "grantRootRoles",
      args: [ROLE_REGISTRAR, getAddress(registrar)],
    }),
  };
}

/** Registrar transaction: deploy the fleet resolver, administered by the registrar only. */
export function buildDeployFleetResolver(registrar: Address, version = 0n): CallSpec {
  const salt = BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "address" }, { type: "uint256" }],
        [keccak256(stringToHex("OwnedResolver")), getAddress(registrar), version],
      ),
    ),
  );
  const init = encodeFunctionData({
    abi: RESOLVER_INIT_ABI,
    functionName: "initialize",
    args: [[{ account: getAddress(registrar), roleBitmap: ALL_ROLES }], []],
  });
  return {
    to: SEPOLIA_ENSV2.verifiableFactory,
    label: `deploy fleet resolver for ${registrar}`,
    dnsName: "0x00",
    data: encodeFunctionData({
      abi: FACTORY_ABI,
      functionName: "deployProxy",
      args: [PERMISSIONED_RESOLVER_IMPL, salt, init],
    }),
  };
}

export type ClaimRequest = {
  label: unknown;
  account: unknown;
  accountChainId: unknown;
  expiresAt: unknown;
  signature: unknown;
};

export type ClaimPlan = {
  name: string;
  account: Address;
  calls: CallSpec[];
};

/**
 * Validate a claim and build the registrar's calls. Pure: it touches no network.
 * The consent signature is checked here, so an unsigned or forged claim costs no gas.
 */
export async function planClaim(
  request: ClaimRequest,
  config: {
    parent: string;
    registry: Address;
    fleetResolver: Address;
    ensChainId: number;
    now: bigint;
  },
): Promise<ClaimPlan> {
  const label = normalizeLabel(request.label);
  const { account, accountChainId, expiresAt, signature } = request;
  if (typeof account !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(account)) {
    throw new ClaimError("bad_request", "account must be an address");
  }
  if (!Number.isInteger(accountChainId) || (accountChainId as number) <= 0) {
    throw new ClaimError("bad_request", "accountChainId must be a positive integer");
  }
  if (typeof expiresAt !== "string" && typeof expiresAt !== "number") {
    throw new ClaimError("bad_request", "expiresAt must be unix seconds");
  }
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw new ClaimError("bad_signature", "signature must be a 65-byte hex string");
  }
  let expiry: bigint;
  try {
    expiry = BigInt(expiresAt);
  } catch {
    throw new ClaimError("bad_request", "expiresAt must be unix seconds");
  }
  if (expiry <= config.now) throw new ClaimError("expired", "the consent has already expired");
  if (expiry > config.now + MAX_VALIDITY_SECONDS) {
    throw new ClaimError("expiry_too_far", "the consent may last at most one year");
  }

  const name = `${label}.${config.parent}`.toLowerCase();
  const node = namehash(name);
  const owner = getAddress(account);
  const valid = await verifyTypedData({
    address: owner,
    signature: signature as Hex,
    ...consentTypedData({
      account: owner,
      accountChainId: accountChainId as number,
      node,
      ensChainId: config.ensChainId,
      expiresAt: expiry,
    }),
  }).catch(() => false);
  if (!valid) throw new ClaimError("bad_signature", "the consent signature does not match the account");

  const dns = dnsEncode(name);
  const resolver = getAddress(config.fleetResolver);
  return {
    name,
    account: owner,
    calls: [
      buildRegisterReader({
        registry: config.registry,
        label,
        parent: config.parent,
        owner,
        resolver,
        expiresAt: expiry,
        roleBitmap: ROLE_SET_RESOLVER,
      }),
      {
        to: resolver,
        label: `setAddress(${name})`,
        dnsName: dns,
        data: settersFor("permissioned").addr(node, dns, owner),
      },
      ...buildAgentOwnedAccountCalls({
        name,
        resolver,
        account: owner,
        accountChainId: accountChainId as number,
        expiresAt: expiry,
        signature: signature as Hex,
      }),
    ],
  };
}
