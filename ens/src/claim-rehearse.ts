// Rehearse self-service claims on a Sepolia fork. Sends nothing to real Sepolia.
//
//   anvil --fork-url <Sepolia RPC> --port 8547 &
//   SPLITFILL_ENS_OWNER=<owner address> node claim-rehearse.ts http://127.0.0.1:8547
//
// The owner is impersonated on the fork for the one grant a real deployment needs.
// Then it proves: the registrar can register and write fleet records, a claimer's
// consent verifies through the same code the gateway uses, and the registrar can
// NOT write the parent's own records.
import type { AddressInfo } from "node:net";
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  namehash,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { buildDeployFleetResolver, buildGrantRegistrar } from "./claims.ts";
import { createClaimServer, memoryStore, viemRegistrar } from "./claim-server.ts";
import { settersFor } from "./provision.ts";
import { registryFromReceipt } from "./subnames.ts";
import { consentTypedData, createRpcEnsReader, createSignatureVerifier, dnsEncode, findResolver, verifyClaim } from "./verify.ts";

const PARENT = "splitfill.eth";
const USER_REGISTRY: Address = "0xccbcd8246E5f404b716d409623e7fC26Cc9844ab";

let failed = 0;
const check = (ok: boolean, text: string): void => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${text}`);
  if (!ok) failed += 1;
};

async function main(): Promise<void> {
  const rpc = process.argv[2];
  const owner = process.env.SPLITFILL_ENS_OWNER;
  if (!rpc || !owner || !/^http:\/\/(127\.0\.0\.1|localhost)/.test(rpc)) {
    console.error("usage: SPLITFILL_ENS_OWNER=0x.. node claim-rehearse.ts http://127.0.0.1:<fork port>");
    process.exit(2);
  }
  const transport = http(rpc);
  const client = createPublicClient({ chain: sepolia, transport });
  const raw = (method: string, params: unknown[]) =>
    fetch(rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }).then((r) => r.json());

  const registrarKey = generatePrivateKey();
  const registrarAccount = privateKeyToAccount(registrarKey);
  await raw("anvil_setBalance", [registrarAccount.address, "0x56bc75e2d63100000"]);
  await raw("anvil_setBalance", [owner, "0x56bc75e2d63100000"]);
  await raw("anvil_impersonateAccount", [owner]);

  console.log("1. owner grants ROLE_REGISTRAR to the registrar (the only owner transaction)");
  const grant = buildGrantRegistrar(USER_REGISTRY, registrarAccount.address);
  const ownerWallet = createWalletClient({ account: getAddress(owner), chain: sepolia, transport });
  const grantHash = await ownerWallet.sendTransaction({ to: grant.to, data: grant.data });
  check((await client.waitForTransactionReceipt({ hash: grantHash })).status === "success", grant.label);

  console.log("2. registrar deploys its own fleet resolver");
  const registrarWallet = createWalletClient({ account: registrarAccount, chain: sepolia, transport });
  const deploy = buildDeployFleetResolver(registrarAccount.address);
  const deployHash = await registrarWallet.sendTransaction({ to: deploy.to, data: deploy.data });
  const deployReceipt = await client.waitForTransactionReceipt({ hash: deployHash });
  const fleetResolver = registryFromReceipt(deployReceipt.logs);
  check(deployReceipt.status === "success", `fleet resolver at ${fleetResolver}`);

  console.log("3. a wallet claims a name through the service");
  const claimer = privateKeyToAccount(generatePrivateKey());
  const label = `claim-${Date.now().toString(36)}`;
  const name = `${label}.${PARENT}`;
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 30 * 24 * 3600);
  const signature = await claimer.signTypedData(
    consentTypedData({ account: claimer.address, accountChainId: 84532, node: namehash(name), ensChainId: sepolia.id, expiresAt }),
  );
  const server = createClaimServer(
    { parent: PARENT, registry: USER_REGISTRY, fleetResolver, ensChainId: sepolia.id, maxClaims: 5 },
    viemRegistrar(rpc, registrarKey, USER_REGISTRY),
    memoryStore(),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const res = await fetch(`${base}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label, account: claimer.address, accountChainId: 84532, expiresAt: expiresAt.toString(), signature }),
  });
  const body = (await res.json()) as { name?: string; transactions?: Hex[]; message?: string };
  check(res.status === 200 && body.name === name, `claimed ${name} (${body.transactions?.length ?? 0} transactions) ${body.message ?? ""}`);
  const status = (await (await fetch(`${base}/claim/status?label=${label}`)).json()) as { available: boolean };
  check(status.available === false, "status now reports the name as taken");
  server.close();

  console.log("4. the gateway's verifier accepts the new name");
  const reader = createRpcEnsReader(rpc, { chainId: sepolia.id });
  const outcome = await verifyClaim(
    { name, account: claimer.address, accountChainId: 84532 },
    { reader, verifySignature: createSignatureVerifier({}), ensChainId: sepolia.id },
  );
  check(outcome.verified === true, `verifyClaim(${name}) -> ${JSON.stringify(outcome)}`);
  const stranger = privateKeyToAccount(generatePrivateKey()).address;
  const wrong = await verifyClaim(
    { name, account: stranger, accountChainId: 84532 },
    { reader, verifySignature: createSignatureVerifier({}), ensChainId: sepolia.id },
  );
  check(wrong.verified === false, `another account is not verified (${JSON.stringify(wrong)})`);

  console.log("5. least privilege: the registrar cannot write the parent's own records");
  const parentResolver = await findResolver(rpc, PARENT, { chainId: sepolia.id });
  const dns = dnsEncode(PARENT);
  let reverted = false;
  try {
    await client.call({
      account: registrarAccount.address,
      to: parentResolver as Address,
      data: settersFor("permissioned").addr(namehash(PARENT), dns, registrarAccount.address),
    });
  } catch {
    reverted = true;
  }
  check(reverted, `setAddress(${PARENT}) from the registrar reverts on ${parentResolver}`);

  console.log(failed ? `\nFAILED: ${failed} check(s)` : "\nPASSED");
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
