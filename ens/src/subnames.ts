// Owned subnames for the reader fleet, on the Sepolia ENSv2 deployment.
//
// The parent name keeps a UserRegistry (a proxy from the VerifiableFactory) as
// its subregistry. Each reader is registered there and owned by its own
// wallet, so the fleet is a real subtree of the parent: spawn readers under it,
// and prune a weak one by unregistering it and revoking its consent records.
//
// Addresses are the Sepolia ENSv2 deployment from https://docs.ens.domains/learn/deployments
import {
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseAbi,
  parseEventLogs,
  stringToHex,
  namehash,
  toHex,
  type Address,
  type Hex,
  type Log,
} from "viem";
import { dnsEncode } from "./verify.ts";
import { settersFor, type CallSpec } from "./provision.ts";

export const SEPOLIA_ENSV2 = {
  ethRegistry: "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4",
  userRegistryImpl: "0x0822d199699f0a9d378617817a1439663234a126",
  verifiableFactory: "0xda70306c98e97ece36f997a21368e53298572991",
} as const;

/** Grants every role and its admin counterpart. */
export const ALL_ROLES =
  0x1111111111111111111111111111111111111111111111111111111111111111n;
export const ROLE_SET_RESOLVER = 1n << 24n;

const FACTORY_ABI = parseAbi([
  "function deployProxy(address implementation, uint256 salt, bytes data)",
]);
const INIT_ABI = parseAbi([
  "function initialize((address account, uint256 roleBitmap)[] grants)",
]);
const REGISTRY_ABI = parseAbi([
  "function register(string label, address owner, address subregistry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
  "function unregister(uint256 anyId)",
  "function setSubregistry(uint256 anyId, address subregistry)",
  "function getState(uint256 anyId) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource))",
]);

export const labelhash = (label: string): bigint => BigInt(keccak256(toHex(label)));

/** Salt scheme from the docs: keccak256("UserRegistry", namehash, version). */
export function userRegistrySalt(parent: string, version = 0n): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }],
        [keccak256(stringToHex("UserRegistry")), namehash(parent), version],
      ),
    ),
  );
}

const PROXY_DEPLOYED_ABI = parseAbi([
  "event ProxyDeployed(address indexed sender, address indexed proxyAddress, uint256 salt, address implementation)",
]);

/** The deployed registry, read from the factory's ProxyDeployed event. */
export function registryFromReceipt(logs: Log[]): Address {
  const [event] = parseEventLogs({ abi: PROXY_DEPLOYED_ABI, eventName: "ProxyDeployed", logs });
  if (!event) throw new Error("no ProxyDeployed event in the receipt");
  return event.args.proxyAddress;
}

const call = (to: Address, label: string, data: Hex): CallSpec => ({
  to: getAddress(to),
  label,
  dnsName: "0x00",
  data,
});

export function buildDeployRegistry(parent: string, owner: Address, version = 0n): CallSpec {
  const init = encodeFunctionData({
    abi: INIT_ABI,
    functionName: "initialize",
    args: [[{ account: getAddress(owner), roleBitmap: ALL_ROLES }]],
  });
  return call(
    SEPOLIA_ENSV2.verifiableFactory,
    `deploy UserRegistry for ${parent}`,
    encodeFunctionData({
      abi: FACTORY_ABI,
      functionName: "deployProxy",
      args: [SEPOLIA_ENSV2.userRegistryImpl, userRegistrySalt(parent, version), init],
    }),
  );
}

/** Points a second-level .eth name at its subregistry. */
export function buildAttachSubregistry(parentLabel: string, registry: Address): CallSpec {
  return call(
    SEPOLIA_ENSV2.ethRegistry,
    `attach ${parentLabel}.eth -> ${registry}`,
    encodeFunctionData({
      abi: REGISTRY_ABI,
      functionName: "setSubregistry",
      args: [labelhash(parentLabel), getAddress(registry)],
    }),
  );
}

export function buildRegisterReader(spec: {
  registry: Address;
  label: string;
  parent: string;
  owner: Address;
  resolver: Address;
  expiresAt: bigint;
  roleBitmap?: bigint;
}): CallSpec {
  return call(
    spec.registry,
    `register ${spec.label}.${spec.parent} owned by ${spec.owner}`,
    encodeFunctionData({
      abi: REGISTRY_ABI,
      functionName: "register",
      args: [
        spec.label,
        getAddress(spec.owner),
        "0x0000000000000000000000000000000000000000",
        getAddress(spec.resolver),
        spec.roleBitmap ?? ROLE_SET_RESOLVER,
        spec.expiresAt,
      ],
    }),
  );
}

/**
 * Prune a reader: unregister the subname and blank its consent records, so a
 * pruned reader no longer verifies. Unregistering alone would leave the
 * records on the shared resolver, where the parent's resolver still serves them.
 */
export function buildPruneReader(spec: {
  registry: Address;
  label: string;
  parent: string;
  resolver: Address;
  account: Address;
  accountChainId: number;
}): CallSpec[] {
  const name = `${spec.label}.${spec.parent}`;
  const node = namehash(name);
  const dns = dnsEncode(name);
  const set = settersFor("permissioned");
  const listing = `accounts[${spec.accountChainId}]`;
  const proof = `${listing}[${getAddress(spec.account).toLowerCase()}]`;
  const blank = (key: string): CallSpec => ({
    to: getAddress(spec.resolver),
    label: `clear setData(${name}, ${key})`,
    dnsName: dns,
    data: set.data(node, dns, key, "0x"),
  });
  return [
    call(
      spec.registry,
      `unregister ${name}`,
      encodeFunctionData({
        abi: REGISTRY_ABI,
        functionName: "unregister",
        args: [labelhash(spec.label)],
      }),
    ),
    blank(listing),
    blank(proof),
  ];
}

export const registryReadAbi = REGISTRY_ABI;
