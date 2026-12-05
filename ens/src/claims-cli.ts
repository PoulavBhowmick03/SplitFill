// Print calldata for the one owner step of self-service claims.
//
//   node claims-cli.ts grant <registrar address>      > grant.json
//
// The registrar then deploys its own fleet resolver (see docs/ens-identity.md).
import { getAddress } from "viem";
import { buildGrantRegistrar } from "./claims.ts";

const USER_REGISTRY = "0xccbcd8246E5f404b716d409623e7fC26Cc9844ab";
const [command, registrar] = process.argv.slice(2);
if (command !== "grant" || !registrar || !/^0x[0-9a-fA-F]{40}$/.test(registrar)) {
  console.error("usage: claims-cli.ts grant <registrar address>");
  process.exit(2);
}
console.log(JSON.stringify([buildGrantRegistrar(USER_REGISTRY, getAddress(registrar))], null, 2));
