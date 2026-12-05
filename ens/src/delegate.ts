// Delegate edits of ONE text key to another account, with ENSv2 Enhanced Access
// Control. A PermissionedResolver role is held on a resource. For a text key
// the resource is keccak256(key), so ROLE_SET_TEXT on that resource lets the
// delegate write that key and nothing else. The scope covers every name the
// resolver instance serves; use a separate instance to scope to specific names.
//
//   node delegate.ts grant|revoke <resolver> <delegate> <textKey>   print calldata
//
// Pipe the output to `apply.ts`. See docs/ens-identity.md.
import {
  encodeFunctionData,
  getAddress,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from "viem";
import type { CallSpec } from "./provision.ts";

export const ROLE_SET_TEXT = 1n << 4n;
export const ROLE_SET_DATA = 1n << 24n;

// Plain grantRoles is disabled on a PermissionedResolver and always reverts.
// A scoped grant goes through grantSetterRoles, which derives the resource and
// role from the setter calldata. Revoking uses revokeRoles with the resource.
const EAC_ABI = parseAbi([
  "function grantSetterRoles(bytes setter, address account) returns (bool)",
  "function revokeRoles(uint256 resource, uint256 roleBitmap, address account) returns (bool)",
  "function hasRoles(uint256 resource, uint256 roleBitmap, address account) view returns (bool)",
]);
const SETTER_ABI = parseAbi(["function setText(bytes name, string key, string value)"]);

/** The EAC resource of a string argument such as a text key. */
export function keyResource(key: string): bigint {
  return BigInt(keccak256(toHex(key)));
}

export function buildGrantTextKey(resolver: Address, delegate: Address, key: string): CallSpec {
  // Only the selector and the key matter. The name and value are ignored.
  const setter = encodeFunctionData({
    abi: SETTER_ABI,
    functionName: "setText",
    args: ["0x", key, ""],
  });
  return {
    to: getAddress(resolver),
    label: `grant ROLE_SET_TEXT on "${key}" to ${delegate}`,
    dnsName: "0x00",
    data: encodeFunctionData({
      abi: EAC_ABI,
      functionName: "grantSetterRoles",
      args: [setter, getAddress(delegate)],
    }),
  };
}

export function buildRevokeTextKey(resolver: Address, delegate: Address, key: string): CallSpec {
  return {
    to: getAddress(resolver),
    label: `revoke ROLE_SET_TEXT on "${key}" from ${delegate}`,
    dnsName: "0x00",
    data: encodeFunctionData({
      abi: EAC_ABI,
      functionName: "revokeRoles",
      args: [keyResource(key), ROLE_SET_TEXT, getAddress(delegate)],
    }),
  };
}

export function hasRoleCalldata(delegate: Address, key: string, role = ROLE_SET_TEXT): Hex {
  return encodeFunctionData({
    abi: EAC_ABI,
    functionName: "hasRoles",
    args: [keyResource(key), role, getAddress(delegate)],
  });
}

function main(): void {
  const [mode, resolver, delegate, key] = process.argv.slice(2);
  if ((mode !== "grant" && mode !== "revoke") || !resolver || !delegate || !key) {
    console.error("usage: delegate.ts grant|revoke <resolver> <delegate> <textKey>");
    process.exit(2);
  }
  const build = mode === "grant" ? buildGrantTextKey : buildRevokeTextKey;
  console.log(JSON.stringify([build(resolver as Address, delegate as Address, key)], null, 2));
}

if (
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("delegate.ts")
) {
  main();
}
