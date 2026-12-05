import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  encodeAbiParameters,
  hashDomain,
  keccak256,
  namehash,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  buildAgentOwnedAccountCalls,
  buildGatewayRecordCalls,
} from "../src/provision.ts";
import {
  buildGrantTextKey,
  buildRevokeTextKey,
  keyResource,
  ROLE_SET_TEXT,
} from "../src/delegate.ts";
import {
  agentCard,
  cardDataUri,
  parseCardUri,
  registrationKey,
  verifyAgentLink,
} from "../src/agent-registry.ts";
import { planFleet } from "../src/fleet.ts";
import { buildSetEndpoint } from "../src/set-endpoint.ts";
import { createVerifierServer } from "../src/server.ts";
import {
  consentTypedData,
  createSignatureVerifier,
  dnsEncode,
  encodeErc7930Address,
  verifyClaim,
  type EnsReader,
} from "../src/verify.ts";

const OWNER = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);
const OTHER = privateKeyToAccount(
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
);

const NAME = "reader-1.splitfill.eth";
const NODE = namehash(NAME);
const ENS_CHAIN = 11155111; // Sepolia
const PAY_CHAIN = 84532; // Base Sepolia
const NOW = 1_800_000_000;

type Records = Map<string, Hex>;

function reader(records: Records, resolver = true): EnsReader {
  return {
    hasResolver: async () => resolver,
    data: async (_name, _node, key) => records.get(key) ?? "0x",
    text: async () => "",
  };
}

async function consent(
  signer: typeof OWNER,
  expiresAt: number,
  overrides: { ensChainId?: number; node?: Hex } = {},
): Promise<Hex> {
  return signer.signTypedData(
    consentTypedData({
      account: signer.address,
      accountChainId: PAY_CHAIN,
      node: overrides.node ?? NODE,
      ensChainId: overrides.ensChainId ?? ENS_CHAIN,
      expiresAt: BigInt(expiresAt),
    }),
  );
}

/** Records as the spec describes them: a listing and one proof per account. */
async function records(
  signer: typeof OWNER,
  expiresAt: number,
  listed: Address[] = [signer.address],
  proofSigner = signer,
): Promise<Records> {
  const key = `accounts[${PAY_CHAIN}]`;
  const out: Records = new Map();
  out.set(
    key,
    `0x${listed.map((a) => a.slice(2).toLowerCase().padStart(64, "0")).join("")}`,
  );
  out.set(
    `${key}[${signer.address.toLowerCase()}]`,
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "bytes" }],
      [BigInt(expiresAt), await consent(proofSigner, expiresAt)],
    ),
  );
  return out;
}

function run(recs: Records, account: Address = OWNER.address, resolver = true) {
  return verifyClaim(
    { name: NAME, account, accountChainId: PAY_CHAIN },
    {
      reader: reader(recs, resolver),
      verifySignature: createSignatureVerifier(),
      ensChainId: ENS_CHAIN,
      nowSeconds: () => NOW,
    },
  );
}

test("matches the constants published in ENSIP-28", () => {
  assert.equal(
    keccak256(
      toHex(
        "Consent(bytes32 node,uint256 accountChainId,address account,uint256 expiresAt)",
      ),
    ),
    "0x8dff32c14409d396587044aa7663b77f60b1d374ec13710f3f0acdc3a810a94d",
  );
  const separator = (chainId: number) =>
    hashDomain({
      domain: { name: "ENS Name Owned Accounts", version: "1", chainId: BigInt(chainId) },
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
        ],
      },
    });
  assert.equal(
    separator(1),
    "0xefbd5fd6831eeaf1b039217878898cb25c5afb12a1789321e1e4b870d56bdab0",
  );
  assert.equal(
    separator(11155111),
    "0x0e8de794261382cbb6e04b05bebc36d7e32e3461ee7f992d81fb7236a1419cd6",
  );
});

test("verifies a listed account with a valid onchain consent", async () => {
  assert.deepEqual(await run(await records(OWNER, NOW + 300)), {
    verified: true,
    name: NAME,
  });
});

test("rejects every way the consent can be wrong", async () => {
  const reason = async (recs: Records, account?: Address, resolver = true) =>
    (await run(recs, account, resolver)) as { verified: false; reason: string };

  assert.equal((await reason(await records(OWNER, NOW - 1))).reason, "expired");
  assert.equal((await reason(await records(OWNER, NOW))).reason, "expired");
  assert.equal(
    (await reason(await records(OWNER, NOW + 3 * 366 * 86_400))).reason,
    "bad_signature",
  );
  // Signed by another key.
  assert.equal(
    (await reason(await records(OWNER, NOW + 300, [OWNER.address], OTHER))).reason,
    "bad_signature",
  );
  // Listed but no proof record.
  const noProof = await records(OWNER, NOW + 300);
  noProof.delete(`accounts[${PAY_CHAIN}][${OWNER.address.toLowerCase()}]`);
  assert.equal((await reason(noProof)).reason, "not_owned");
  // Proof exists but the name does not list the account.
  assert.equal(
    (await reason(await records(OWNER, NOW + 300, [OTHER.address]))).reason,
    "not_owned",
  );
  // The name resolving to the account is not consent.
  assert.equal((await reason(new Map())).reason, "not_owned");
  assert.equal(
    (await reason(await records(OWNER, NOW + 300), undefined, false)).reason,
    "unresolved",
  );
});

test("a proof does not carry to another name or ENS deployment", async () => {
  const otherName = await records(OWNER, NOW + 300);
  const key = `accounts[${PAY_CHAIN}][${OWNER.address.toLowerCase()}]`;
  otherName.set(
    key,
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "bytes" }],
      [
        BigInt(NOW + 300),
        await consent(OWNER, NOW + 300, { node: namehash("other.splitfill.eth") }),
      ],
    ),
  );
  assert.equal(((await run(otherName)) as { reason: string }).reason, "bad_signature");

  const mainnetProof = await records(OWNER, NOW + 300);
  mainnetProof.set(
    key,
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "bytes" }],
      [BigInt(NOW + 300), await consent(OWNER, NOW + 300, { ensChainId: 1 })],
    ),
  );
  assert.equal(((await run(mainnetProof)) as { reason: string }).reason, "bad_signature");
});

test("HTTP /verify returns 200 for verified and rejected claims", async () => {
  const future = Math.floor(Date.now() / 1000) + 300;
  const recs = await records(OWNER, future);
  const server = createVerifierServer(
    reader(recs),
    createSignatureVerifier(),
    ENS_CHAIN,
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}`;
    assert.equal((await fetch(`${base}/healthz`)).status, 204);

    const post = (body: unknown) =>
      fetch(`${base}/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const ok = await post({ name: NAME, account: OWNER.address, accountChainId: PAY_CHAIN });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { verified: true, name: NAME });

    const stranger = await post({ name: NAME, account: OTHER.address, accountChainId: PAY_CHAIN });
    assert.equal(stranger.status, 200);
    assert.deepEqual(await stranger.json(), { verified: false, reason: "not_owned" });

    assert.equal((await post({ name: NAME, account: OWNER.address })).status, 400);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

test("dnsEncode and ERC-7930 encoding match spec", () => {
  assert.equal(dnsEncode("a.splitfill.eth"), "0x01610973706c697466696c6c0365746800");
  assert.equal(
    encodeErc7930Address(8453, "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"),
    "0x0001000002210514d8da6bf26964af9d7eed9e03e53415d37aa96045",
  );
});

test("provision builders emit calldata for gateway and ENSIP-28 records", async () => {
  const gatewayCalls = buildGatewayRecordCalls({
    name: "gateway.splitfill.eth",
    resolver: OWNER.address,
    payTo: OWNER.address,
    endpoint: "https://split-fill.vercel.app",
    paymentChainId: 84532,
    paymentAsset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    context: "shared KV cache market",
  });
  assert.equal(gatewayCalls.length, 4);
  assert.ok(gatewayCalls.every((call) => call.data.startsWith("0x")));

  const agentCalls = buildAgentOwnedAccountCalls({
    name: NAME,
    resolver: OWNER.address,
    account: OTHER.address,
    accountChainId: PAY_CHAIN,
    expiresAt: BigInt(NOW + 300),
    signature: await consent(OTHER, NOW + 300),
  });
  assert.equal(agentCalls.length, 2);
  assert.ok(agentCalls[0].label.endsWith(`accounts[${PAY_CHAIN}])`));
  assert.ok(
    agentCalls[1].label.includes(
      `accounts[${PAY_CHAIN}][${OTHER.address.toLowerCase()}]`,
    ),
  );
});

test("verifies the consent signed by the Python SDK (shared fixture)", async () => {
  const fixture = JSON.parse(
    readFileSync(new URL("../../fixtures/ens/consent.json", import.meta.url), "utf8"),
  );
  const listing = `accounts[${fixture.accountChainId}]`;
  const recs: Records = new Map([
    [
      listing,
      `0x${fixture.account.slice(2).toLowerCase().padStart(64, "0")}` as Hex,
    ],
    [fixture.recordKey, fixture.recordValue as Hex],
  ]);
  const claim = {
    name: fixture.name,
    account: fixture.account,
    accountChainId: fixture.accountChainId,
  };
  const options = {
    reader: reader(recs),
    verifySignature: createSignatureVerifier(),
    ensChainId: fixture.ensChainId,
    nowSeconds: () => fixture.now,
  };
  assert.deepEqual(await verifyClaim(claim, options), {
    verified: true,
    name: fixture.name,
  });
  // The same record read against another ENS deployment must fail.
  assert.deepEqual(await verifyClaim(claim, { ...options, ensChainId: 1 }), {
    verified: false,
    reason: "bad_signature",
  });
});

test("provisioner encodes ENSv2 name-based setters, or legacy node-based ones", () => {
  const spec = {
    name: NAME,
    resolver: OWNER.address,
    account: OTHER.address,
    accountChainId: PAY_CHAIN,
    expiresAt: BigInt(NOW + 300),
    signature: "0x1234" as Hex,
  };
  const v2 = buildAgentOwnedAccountCalls(spec)[0].data;
  const legacy = buildAgentOwnedAccountCalls({ ...spec, style: "legacy" })[0].data;
  // setData(bytes,string,bytes) is 0xeb4b73bb in the ENSv2 docs.
  assert.equal(v2.slice(0, 10), "0xeb4b73bb");
  assert.notEqual(legacy.slice(0, 10), v2.slice(0, 10));
  assert.ok(v2.includes(dnsEncode(NAME).slice(2)));
  const gateway = buildGatewayRecordCalls({
    name: "gateway.splitfill.eth",
    resolver: OWNER.address,
    payTo: OWNER.address,
    endpoint: "https://example.com",
    paymentChainId: 84532,
    paymentAsset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  });
  // setAddress(bytes,uint256,bytes) is 0xb4436dde.
  assert.equal(gateway[0].data.slice(0, 10), "0xb4436dde");
});

test("fleet plan: every reader signs a consent the verifier accepts", async () => {
  const keys = [OWNER, OTHER].map((_, i) =>
    (i === 0
      ? "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
      : "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a") as Hex,
  );
  const agents = await planFleet({
    parent: "splitfill.eth",
    keys,
    resolver: OWNER.address,
    accountChainId: PAY_CHAIN,
    ensChainId: ENS_CHAIN,
    expiresAt: BigInt(NOW + 86_400),
  });
  assert.deepEqual(
    agents.map((a) => a.name),
    ["reader-1.splitfill.eth", "reader-2.splitfill.eth"],
  );
  for (const agent of agents) {
    assert.equal(agent.calls.length, 3); // address, listing, proof
    const recs: Records = new Map([
      [
        `accounts[${PAY_CHAIN}]`,
        `0x${agent.account.slice(2).toLowerCase().padStart(64, "0")}` as Hex,
      ],
      [
        `accounts[${PAY_CHAIN}][${agent.account.toLowerCase()}]`,
        encodeAbiParameters(
          [{ type: "uint256" }, { type: "bytes" }],
          [agent.expiresAt, agent.signature],
        ),
      ],
    ]);
    const result = await verifyClaim(
      { name: agent.name, account: agent.account, accountChainId: PAY_CHAIN },
      {
        reader: reader(recs),
        verifySignature: createSignatureVerifier(),
        ensChainId: ENS_CHAIN,
        nowSeconds: () => NOW,
      },
    );
    assert.deepEqual(result, { verified: true, name: agent.name });
  }
});

test("delegation grants one text key through grantSetterRoles, revokes by resource", () => {
  const grant = buildGrantTextKey(OWNER.address, OTHER.address, "splitfill.readers");
  // grantSetterRoles(bytes,address): plain grantRoles is disabled on resolvers.
  assert.equal(grant.data.slice(0, 10), keccak256(toHex("grantSetterRoles(bytes,address)")).slice(0, 10));
  assert.ok(grant.data.includes(toHex("splitfill.readers").slice(2)));
  const revoke = buildRevokeTextKey(OWNER.address, OTHER.address, "splitfill.readers");
  assert.equal(
    revoke.data.slice(0, 10),
    keccak256(toHex("revokeRoles(uint256,uint256,address)")).slice(0, 10),
  );
  // The resource of a text key is keccak256 of its bytes, per the ENSv2 docs.
  assert.equal(keyResource("avatar"), BigInt(keccak256(toHex("avatar"))));
  assert.equal(ROLE_SET_TEXT, 1n << 4n);
});

test("ENSIP-25 key matches the spec's own example", () => {
  assert.equal(
    registrationKey("0x8004A169FB4a3325136EB29fA0ceB6D2e539a432", 1, 167n),
    "agent-registration[0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432][167]",
  );
});

test("agent link: record present and registry entry names the same ENS name", async () => {
  const registry = "0x8004A818BFB912233c491871b3d84c89A494BD9e";
  const name = "splitfill.eth";
  const key = registrationKey(registry, ENS_CHAIN, 11681n);
  const card = agentCard({ name: "SplitFill gateway", description: "d", endpoint: "https://e.example", ensName: name });
  const withText = (texts: Record<string, string>): EnsReader => ({
    hasResolver: async () => true,
    data: async () => "0x",
    text: async (_n, _node, k) => texts[k] ?? "",
  });
  const base = { name, chainId: ENS_CHAIN, agentId: 11681n, readCard: async () => card };

  assert.deepEqual(await verifyAgentLink({ ...base, reader: withText({ [key]: "1" }) }), { linked: true });
  assert.deepEqual(await verifyAgentLink({ ...base, reader: withText({}) }), { linked: false, reason: "no_record" });
  // A record for a different agent id does not link this one.
  assert.deepEqual(
    await verifyAgentLink({ ...base, reader: withText({ [registrationKey(registry, ENS_CHAIN, 1n)]: "1" }) }),
    { linked: false, reason: "no_record" },
  );
  const other = agentCard({ name: "x", description: "d", endpoint: "https://e.example", ensName: "evil.eth" });
  assert.deepEqual(
    await verifyAgentLink({ ...base, reader: withText({ [key]: "1" }), readCard: async () => other }),
    { linked: false, reason: "card_names_another_name" },
  );
  assert.deepEqual(parseCardUri(cardDataUri(card)), card);
  assert.equal(parseCardUri("https://example.com/a.json"), null);
});

test("set-endpoint changes one text record and accepts only a plain https origin", () => {
  const call = buildSetEndpoint("splitfill.eth", OWNER.address, "https://split-fill.vercel.app/");
  assert.ok(call.label.includes("https://split-fill.vercel.app"));
  // setText(bytes,string,string) is 0xc7279f88 in the ENSv2 docs.
  assert.equal(call.data.slice(0, 10), "0xc7279f88");
  for (const bad of ["http://x.example", "https://u:p@x.example", "https://x.example/?q=1", "ftp://x"]) {
    assert.throws(() => buildSetEndpoint("splitfill.eth", OWNER.address, bad), bad);
  }
});
