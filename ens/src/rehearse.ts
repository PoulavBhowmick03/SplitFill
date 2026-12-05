// Rehearse the whole ENS flow with no key and no real transaction.
//
//   anvil --fork-url <Sepolia RPC> --port 8546      (separate terminal)
//   SPLITFILL_ENS_OWNER=0x... node rehearse.ts [http://127.0.0.1:8546]
//
// The owner is impersonated on the local fork. Every transaction lands on the
// fork only. The real run is the same steps on Sepolia with the owner's key.
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  http,
  type Address,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { buildGrantTextKey, hasRoleCalldata } from "./delegate.ts";
import { planFleet } from "./fleet.ts";
import { buildGatewayRecordCalls, settersFor, type CallSpec } from "./provision.ts";
import {
  createRpcEnsReader,
  createSignatureVerifier,
  dnsEncode,
  findResolver,
  verifyClaim,
} from "./verify.ts";
import { namehash } from "viem";

const rpc = process.argv[2] ?? "http://127.0.0.1:8546";
const owner = process.env.SPLITFILL_ENS_OWNER as Address | undefined;
const PARENT = process.env.SPLITFILL_ENS_NAME ?? "splitfill.eth";
const FLEET = Number(process.env.SPLITFILL_FLEET ?? "5");
const PAY_CHAIN = 84532;
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const SCOPED_KEY = "splitfill.readers";

if (!owner || !/^0x[0-9a-fA-F]{40}$/.test(owner)) {
  console.error("set SPLITFILL_ENS_OWNER to the address that owns the name");
  process.exit(2);
}
const host = new URL(rpc).hostname;
if (host !== "127.0.0.1" && host !== "localhost") {
  console.error("rehearse only runs against a local fork. Refusing.");
  process.exit(2);
}

const transport = http(rpc);
const pub = createPublicClient({ chain: sepolia, transport });
const test = createTestClient({ chain: sepolia, mode: "anvil", transport });
const step = (msg: string) => console.log(`\n== ${msg}`);

async function sendAs(from: Address, calls: CallSpec[]): Promise<void> {
  await test.impersonateAccount({ address: from });
  await test.setBalance({ address: from, value: 10n ** 18n });
  const wallet = createWalletClient({ account: from, chain: sepolia, transport });
  for (const call of calls) {
    const hash = await wallet.sendTransaction({ to: call.to, data: call.data });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`reverted: ${call.label}`);
    console.log(`  sent   ${call.label}`);
  }
  await test.stopImpersonatingAccount({ address: from });
}

async function simulateAs(from: Address, call: CallSpec): Promise<boolean> {
  try {
    await pub.call({ account: from, to: call.to, data: call.data });
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const resolver = (await findResolver(rpc, PARENT, { chainId: sepolia.id }))!;
  console.log(`name ${PARENT}, resolver ${resolver}, owner ${owner}`);

  step("1. gateway records (endpoint, payTo, payment preference, context)");
  const gatewayCalls = buildGatewayRecordCalls({
    name: PARENT,
    resolver,
    payTo: owner!,
    endpoint: "https://gateway.rehearsal.example",
    paymentChainId: PAY_CHAIN,
    paymentAsset: USDC,
    context: JSON.stringify({ role: "kv-cache-gateway", protocol: "x402" }),
  });
  await sendAs(owner!, gatewayCalls);

  step(`2. reader fleet: ${FLEET} record-only subnames, each with a signed ENSIP-28 consent`);
  const keys = Array.from({ length: FLEET }, () => generatePrivateKey());
  const fleet = await planFleet({
    parent: PARENT,
    keys,
    resolver,
    accountChainId: PAY_CHAIN,
    ensChainId: sepolia.id,
    expiresAt: BigInt(Math.floor(Date.now() / 1000)) + 30n * 86_400n,
  });
  await sendAs(owner!, fleet.flatMap((agent) => agent.calls));

  step("3. delegate one text key to the gateway wallet (Enhanced Access Control)");
  const gatewayWallet = privateKeyToAccount(generatePrivateKey()).address;
  const set = settersFor("permissioned");
  const node = namehash(PARENT);
  const dns = dnsEncode(PARENT);
  const write = (key: string, value: string): CallSpec => ({
    to: resolver,
    label: `setText(${PARENT}, ${key})`,
    dnsName: dns,
    data: set.text(node, dns, key, value),
  });
  const before = await simulateAs(gatewayWallet, write(SCOPED_KEY, "3"));
  await sendAs(owner!, [buildGrantTextKey(resolver, gatewayWallet, SCOPED_KEY)]);
  const allowed = await simulateAs(gatewayWallet, write(SCOPED_KEY, "3"));
  const rejected = await simulateAs(gatewayWallet, write("agent-endpoint[http]", "https://evil.example"));
  const hasRole = await pub.call({ to: resolver, data: hasRoleCalldata(gatewayWallet, SCOPED_KEY) });
  console.log(`  before grant, write "${SCOPED_KEY}": ${before ? "allowed" : "rejected"}`);
  console.log(`  after grant,  write "${SCOPED_KEY}": ${allowed ? "ALLOWED" : "rejected"}`);
  console.log(`  after grant,  write "agent-endpoint[http]": ${rejected ? "allowed" : "REJECTED"}`);
  console.log(`  hasRoles(...) -> ${hasRole.data}`);
  await sendAs(gatewayWallet, [write(SCOPED_KEY, "3")]);

  step("4. read it back through the Universal Resolver and verify every reader");
  const reader = createRpcEnsReader(rpc, { chainId: sepolia.id });
  const verifySignature = createSignatureVerifier();
  const readers = await reader.data(PARENT, node, "payment-preference");
  console.log(`  payment-preference record: ${readers.length > 2 ? "present" : "MISSING"}`);
  let verified = 0;
  for (const agent of fleet) {
    const result = await verifyClaim(
      { name: agent.name, account: agent.account, accountChainId: PAY_CHAIN },
      { reader, verifySignature, ensChainId: sepolia.id },
    );
    console.log(`  ${agent.name} ${result.verified ? "verified" : `NOT verified (${result.reason})`}`);
    if (result.verified) verified++;
  }
  const stranger = await verifyClaim(
    { name: fleet[0].name, account: privateKeyToAccount(generatePrivateKey()).address, accountChainId: PAY_CHAIN },
    { reader, verifySignature, ensChainId: sepolia.id },
  );
  console.log(`  stranger claiming ${fleet[0].name}: ${stranger.verified ? "VERIFIED (bug)" : `rejected (${stranger.reason})`}`);

  const ok =
    verified === FLEET && !before && allowed && !rejected && !stranger.verified;
  console.log(`\n${ok ? "REHEARSAL PASSED" : "REHEARSAL FAILED"}: ${verified}/${FLEET} readers verified`);
  process.exit(ok ? 0 : 1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
