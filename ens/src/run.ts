// Provision the whole ENS flow, on a fork or on real Sepolia.
//
//   Fork (no key, no real transaction):
//     anvil --fork-url <Sepolia RPC> --port 8546
//     SPLITFILL_ENS_OWNER=0x... node run.ts http://127.0.0.1:8546
//
//   Live (real Sepolia transactions, testnet key only):
//     SPLITFILL_SMOKE_KEY=0x... SPLITFILL_GATEWAY_URL=https://... \
//     SPLITFILL_PAY_TO=0x... SPLITFILL_GATEWAY_WALLET=0x... \
//     node run.ts <Sepolia RPC> --live
//
// Steps: gateway records, a reader fleet with signed ENSIP-28 consents, owned
// subnames in a UserRegistry, key-scoped delegation (Enhanced Access Control),
// an ENSIP-25 link to an ERC-8004 registry entry, then verification of all of
// it through the Universal Resolver. The fork also prunes and regrows a reader.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  http,
  isAddress,
  isHex,
  namehash,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import {
  agentCard,
  agentIdFromReceipt,
  buildLinkAgent,
  buildRegisterAgent,
  cardDataUri,
  parseCardUri,
  registrationKey,
  registryReadAbi as erc8004Abi,
  SEPOLIA_ERC8004_IDENTITY,
  verifyAgentLink,
} from "./agent-registry.ts";
import { buildGrantTextKey, hasRoleCalldata } from "./delegate.ts";
import { planFleet } from "./fleet.ts";
import { buildGatewayRecordCalls, settersFor, type CallSpec } from "./provision.ts";
import {
  buildAttachSubregistry,
  buildDeployRegistry,
  buildPruneReader,
  buildRegisterReader,
  labelhash,
  registryFromReceipt,
  registryReadAbi,
  SEPOLIA_ENSV2,
} from "./subnames.ts";
import {
  createRpcEnsReader,
  createSignatureVerifier,
  dnsEncode,
  findResolver,
  verifyClaim,
} from "./verify.ts";

const args = process.argv.slice(2);
const LIVE = args.includes("--live");
const rpc = args.find((a) => !a.startsWith("--")) ?? "http://127.0.0.1:8546";
const PARENT = process.env.SPLITFILL_ENS_NAME ?? "splitfill.eth";
const FLEET = Number(process.env.SPLITFILL_FLEET ?? "5");
const PAY_CHAIN = 84532;
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const SCOPED_KEY = "splitfill.readers";

function need(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`set ${name}`);
    process.exit(2);
  }
  return value;
}

const transport = http(rpc);
const pub = createPublicClient({ chain: sepolia, transport });
const test = createTestClient({ chain: sepolia, mode: "anvil", transport });
const step = (msg: string) => console.log(`\n== ${msg}`);

// Who sends, and with what.
let liveAccount: ReturnType<typeof privateKeyToAccount> | undefined;
let owner: Address;
if (LIVE) {
  const key = need("SPLITFILL_SMOKE_KEY");
  if (!isHex(key)) {
    console.error("SPLITFILL_SMOKE_KEY must be a 0x hex testnet key");
    process.exit(2);
  }
  liveAccount = privateKeyToAccount(key);
  owner = liveAccount.address;
  const host = new URL(rpc).hostname;
  if (host === "127.0.0.1" || host === "localhost") {
    console.error("--live needs a real Sepolia RPC, not a local node");
    process.exit(2);
  }
} else {
  const value = need("SPLITFILL_ENS_OWNER");
  if (!isAddress(value)) {
    console.error("SPLITFILL_ENS_OWNER must be an address");
    process.exit(2);
  }
  owner = value;
  const host = new URL(rpc).hostname;
  if (host !== "127.0.0.1" && host !== "localhost") {
    console.error("without --live this only runs against a local fork. Refusing.");
    process.exit(2);
  }
}

async function sendAs(from: Address, calls: CallSpec[]) {
  const receipts = [];
  if (LIVE) {
    if (from.toLowerCase() !== owner.toLowerCase()) throw new Error("live mode sends only as the owner key");
    const wallet = createWalletClient({ account: liveAccount!, chain: sepolia, transport });
    for (const call of calls) {
      const hash = await wallet.sendTransaction({ to: call.to, data: call.data });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`reverted: ${call.label} ${hash}`);
      console.log(`  sent   ${call.label}  ${hash}`);
      receipts.push(receipt);
    }
    return receipts;
  }
  await test.impersonateAccount({ address: from });
  await test.setBalance({ address: from, value: 10n ** 18n });
  const wallet = createWalletClient({ account: from, chain: sepolia, transport });
  for (const call of calls) {
    const hash = await wallet.sendTransaction({ to: call.to, data: call.data });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`reverted: ${call.label}`);
    console.log(`  sent   ${call.label}`);
    receipts.push(receipt);
  }
  await test.stopImpersonatingAccount({ address: from });
  return receipts;
}

async function simulateAs(from: Address, call: CallSpec): Promise<boolean> {
  try {
    await pub.call({ account: from, to: call.to, data: call.data });
    return true;
  } catch {
    return false;
  }
}

function fleetKeys(count: number): Hex[] {
  if (!LIVE) return Array.from({ length: count }, () => generatePrivateKey());
  // Live readers need wallets that persist, so the demo agents can pay later.
  const file = new URL("../.fleet/keys.json", import.meta.url).pathname;
  const keys: Hex[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  while (keys.length < count) keys.push(generatePrivateKey());
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600 });
  return keys.slice(0, count);
}

async function main(): Promise<void> {
  if ((await pub.getChainId()) !== sepolia.id) {
    console.error("RPC is not on Sepolia (11155111). Refusing.");
    process.exit(2);
  }
  if (LIVE) {
    const balance = await pub.getBalance({ address: owner });
    console.log(`sender ${owner} has ${balance} wei on Sepolia`);
    if (balance === 0n) {
      console.error("the sender has no Sepolia ETH. Fund it from a faucet first.");
      process.exit(2);
    }
  }
  const resolver = (await findResolver(rpc, PARENT, { chainId: sepolia.id }))!;
  const endpoint = LIVE ? need("SPLITFILL_GATEWAY_URL") : "https://gateway.rehearsal.example";
  const payTo = (LIVE ? need("SPLITFILL_PAY_TO") : owner) as Address;
  console.log(`${LIVE ? "LIVE on Sepolia" : "fork"}: name ${PARENT}, resolver ${resolver}, sender ${owner}`);

  step("1. gateway records (endpoint, payTo, payment preference, context)");
  await sendAs(
    owner,
    buildGatewayRecordCalls({
      name: PARENT,
      resolver,
      payTo,
      endpoint,
      paymentChainId: PAY_CHAIN,
      paymentAsset: USDC,
      context: JSON.stringify({ role: "kv-cache-gateway", protocol: "x402" }),
    }),
  );

  step(`2. reader fleet: ${FLEET} readers, each with a signed ENSIP-28 consent`);
  const expiresAt = BigInt(Math.floor(Date.now() / 1000)) + 30n * 86_400n;
  const fleet = await planFleet({
    parent: PARENT,
    keys: fleetKeys(FLEET),
    resolver,
    accountChainId: PAY_CHAIN,
    ensChainId: sepolia.id,
    expiresAt,
  });
  await sendAs(owner, fleet.flatMap((agent) => agent.calls));

  step("2b. owned subnames: a UserRegistry under the parent, each reader owned by its own wallet");
  const parentLabel = PARENT.replace(/\.eth$/, "");
  const existing = await pub.readContract({
    address: SEPOLIA_ENSV2.ethRegistry,
    abi: [
      {
        type: "function",
        name: "getSubregistry",
        stateMutability: "view",
        inputs: [{ name: "label", type: "string" }],
        outputs: [{ type: "address" }],
      },
    ],
    functionName: "getSubregistry",
    args: [parentLabel],
  });
  let registry: Address;
  if (/^0x0+$/.test(existing)) {
    const version = LIVE ? BigInt(process.env.SPLITFILL_REGISTRY_VERSION ?? "0") : BigInt(Date.now());
    const [deployed] = await sendAs(owner, [buildDeployRegistry(PARENT, owner, version)]);
    registry = registryFromReceipt(deployed.logs);
    await sendAs(owner, [buildAttachSubregistry(parentLabel, registry)]);
  } else {
    registry = existing;
    console.log(`  reusing the attached registry ${registry}`);
  }
  const stateOf = async (label: string) =>
    pub.readContract({ address: registry, abi: registryReadAbi, functionName: "getState", args: [labelhash(label)] });
  const registerCalls: CallSpec[] = [];
  for (const [i, agent] of fleet.entries()) {
    const label = `reader-${i + 1}`;
    if ((await stateOf(label)).status === 2) {
      // A rerun: free the label first, as a regrow would.
      registerCalls.push(
        buildPruneReader({ registry, label, parent: PARENT, resolver, account: agent.account, accountChainId: PAY_CHAIN })[0],
      );
    }
    registerCalls.push(buildRegisterReader({ registry, label, parent: PARENT, owner: agent.account, resolver, expiresAt }));
  }
  await sendAs(owner, registerCalls);
  let ownedByAgent = 0;
  for (const [i, agent] of fleet.entries()) {
    const state = await stateOf(`reader-${i + 1}`);
    if (state.status === 2 && state.latestOwner.toLowerCase() === agent.account.toLowerCase()) ownedByAgent++;
  }
  console.log(`  registry ${registry}`);
  console.log(`  readers owned by their own wallet: ${ownedByAgent}/${FLEET}`);

  step("3. delegate one text key to the gateway wallet (Enhanced Access Control)");
  const gatewayWallet = (LIVE ? need("SPLITFILL_GATEWAY_WALLET") : privateKeyToAccount(generatePrivateKey()).address) as Address;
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
  await sendAs(owner, [buildGrantTextKey(resolver, gatewayWallet, SCOPED_KEY)]);
  const allowed = await simulateAs(gatewayWallet, write(SCOPED_KEY, "3"));
  const rejected = await simulateAs(gatewayWallet, write("agent-endpoint[http]", "https://evil.example"));
  const hasRole = await pub.call({ to: resolver, data: hasRoleCalldata(gatewayWallet, SCOPED_KEY) });
  console.log(`  before grant, write "${SCOPED_KEY}": ${before ? "allowed" : "rejected"}`);
  console.log(`  after grant,  write "${SCOPED_KEY}": ${allowed ? "ALLOWED" : "rejected"}`);
  console.log(`  after grant,  write "agent-endpoint[http]": ${rejected ? "allowed" : "REJECTED"}`);
  console.log(`  hasRoles(...) -> ${hasRole.data}`);
  if (!LIVE) await sendAs(gatewayWallet, [write(SCOPED_KEY, "3")]);

  step("4. read it back through the Universal Resolver and verify every reader");
  const reader = createRpcEnsReader(rpc, { chainId: sepolia.id });
  const verifySignature = createSignatureVerifier();
  const preference = await reader.data(PARENT, node, "payment-preference");
  console.log(`  payment-preference record: ${preference.length > 2 ? "present" : "MISSING"}`);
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

  let prunedOk = true;
  let regrownOk = true;
  if (!LIVE) {
    step("5. prune the weakest reader, then regrow the fleet with a new one");
    const weak = fleet[fleet.length - 1];
    const weakLabel = `reader-${FLEET}`;
    await sendAs(
      owner,
      buildPruneReader({ registry, label: weakLabel, parent: PARENT, resolver, account: weak.account, accountChainId: PAY_CHAIN }),
    );
    const pruned = await verifyClaim(
      { name: weak.name, account: weak.account, accountChainId: PAY_CHAIN },
      { reader, verifySignature, ensChainId: sepolia.id },
    );
    const prunedState = await stateOf(weakLabel);
    prunedOk = !pruned.verified && prunedState.status === 0;
    console.log(`  ${weak.name}: registry status ${prunedState.status === 0 ? "AVAILABLE" : prunedState.status}, claim ${pruned.verified ? "STILL VERIFIED (bug)" : `rejected (${pruned.reason})`}`);
    const [fresh] = await planFleet({
      parent: PARENT,
      keys: [generatePrivateKey()],
      resolver,
      accountChainId: PAY_CHAIN,
      ensChainId: sepolia.id,
      expiresAt,
      firstIndex: FLEET + 1,
    });
    await sendAs(owner, [
      buildRegisterReader({ registry, label: `reader-${FLEET + 1}`, parent: PARENT, owner: fresh.account, resolver, expiresAt }),
      ...fresh.calls,
    ]);
    const regrown = await verifyClaim(
      { name: fresh.name, account: fresh.account, accountChainId: PAY_CHAIN },
      { reader, verifySignature, ensChainId: sepolia.id },
    );
    regrownOk = regrown.verified;
    console.log(`  ${fresh.name}: ${regrown.verified ? "verified" : `NOT verified (${regrown.reason})`}`);
  }

  step("6. link the name to an ERC-8004 registry entry (ENSIP-25)");
  let agentId: bigint;
  if (process.env.SPLITFILL_AGENT_ID) {
    agentId = BigInt(process.env.SPLITFILL_AGENT_ID);
    console.log(`  using the existing registry entry #${agentId}`);
  } else {
    const card = agentCard({
      name: "SplitFill gateway",
      description: "Shared KV-cache market. Later readers pay C/n and rebate earlier ones.",
      endpoint,
      ensName: PARENT,
    });
    const [registered] = await sendAs(owner, [buildRegisterAgent(cardDataUri(card))]);
    agentId = agentIdFromReceipt(registered.logs);
  }
  // The context record also tells clients which registry entry to check, so a
  // dashboard can find it from the name alone instead of a stored id.
  const context = JSON.stringify({
    role: "kv-cache-gateway",
    protocol: "x402",
    erc8004: { registry: SEPOLIA_ERC8004_IDENTITY, chainId: sepolia.id, agentId: agentId.toString() },
  });
  await sendAs(owner, [
    buildLinkAgent({ name: PARENT, resolver, chainId: sepolia.id, agentId }),
    write("agent-context", context),
  ]);
  const readCard = async (id: bigint) =>
    parseCardUri(
      await pub.readContract({ address: SEPOLIA_ERC8004_IDENTITY, abi: erc8004Abi, functionName: "tokenURI", args: [id] }),
    );
  const link = await verifyAgentLink({ reader, name: PARENT, chainId: sepolia.id, agentId, readCard });
  const wrongEntry = await verifyAgentLink({ reader, name: PARENT, chainId: sepolia.id, agentId: agentId + 1n, readCard });
  console.log(`  agent #${agentId}, key ${registrationKey(SEPOLIA_ERC8004_IDENTITY, sepolia.id, agentId).slice(0, 60)}...`);
  console.log(`  registry entry -> name: ${link.linked ? "LINKED" : `not linked (${link.reason})`}`);
  console.log(`  another entry (#${agentId + 1n}): ${wrongEntry.linked ? "LINKED (bug)" : `rejected (${wrongEntry.reason})`}`);

  const ok =
    verified === FLEET &&
    ownedByAgent === FLEET &&
    !before &&
    allowed &&
    !rejected &&
    !stranger.verified &&
    prunedOk &&
    regrownOk &&
    link.linked &&
    !wrongEntry.linked;
  console.log(`\n${ok ? "PASSED" : "FAILED"} (${LIVE ? "live" : "fork"}): ${verified}/${FLEET} readers verified`);
  process.exit(ok ? 0 : 1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
