import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, namehash, parseAbiParameters } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  buildAgentOwnedAccountCalls,
  buildGatewayRecordCalls,
} from "../src/provision.ts";
import { createVerifierServer } from "../src/server.ts";
import {
  CONSENT_TYPES,
  dnsEncode,
  encodeErc7930Address,
  verifyClaim,
  type OwnershipState,
} from "../src/verify.ts";

const OWNER = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);
const OTHER = privateKeyToAccount(
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
);

const NAME = "reader-1.splitfill.eth";
const CHAIN_ID = 1;
const NOW = 1_800_000_000;

async function makeProof(
  signer: typeof OWNER,
  expiresAt: number,
  name = NAME,
  chainId = CHAIN_ID,
): Promise<string> {
  const signature = await signer.signTypedData({
    domain: {
      name: "SplitFill ENS Consent",
      version: "1",
      chainId,
    },
    types: CONSENT_TYPES,
    primaryType: "ENSIP28Consent",
    message: {
      node: namehash(name),
      account: signer.address,
      chainId: BigInt(chainId),
      expiresAt: BigInt(expiresAt),
    },
  });
  return JSON.stringify({ chainId, expiresAt, signature });
}

test("verifies valid EIP-712 consent for owned name (mainnet default and sepolia)", async () => {
  const proof = await makeProof(OWNER, NOW + 300);
  const result = await verifyClaim(
    { name: NAME, account: OWNER.address, proof },
    {
      nowSeconds: () => NOW,
      lookupOwnership: async () => "owned",
    },
  );
  assert.deepEqual(result, { verified: true, name: NAME });

  const sepoliaProof = await makeProof(OWNER, NOW + 300, NAME, 11155111);
  const sepoliaResult = await verifyClaim(
    { name: NAME, account: OWNER.address, proof: sepoliaProof },
    {
      nowSeconds: () => NOW,
      lookupOwnership: async () => "owned",
    },
  );
  assert.deepEqual(sepoliaResult, { verified: true, name: NAME });
});

test("verifies ABI-encoded ENSIP-28 consent proof using default mainnet chainId", async () => {
  const expiresAt = NOW + 300;
  const signature = await OWNER.signTypedData({
    domain: {
      name: "SplitFill ENS Consent",
      version: "1",
      chainId: CHAIN_ID,
    },
    types: CONSENT_TYPES,
    primaryType: "ENSIP28Consent",
    message: {
      node: namehash(NAME),
      account: OWNER.address,
      chainId: BigInt(CHAIN_ID),
      expiresAt: BigInt(expiresAt),
    },
  });
  const encoded = encodeAbiParameters(
    parseAbiParameters("uint64 expiresAt, bytes signature"),
    [BigInt(expiresAt), signature],
  );
  const result = await verifyClaim(
    { name: NAME, account: OWNER.address, proof: encoded },
    {
      nowSeconds: () => NOW,
      lookupOwnership: async () => "owned",
    },
  );
  assert.deepEqual(result, { verified: true, name: NAME });
});

test("rejects expired, bad signature, not_owned, and unresolved claims", async () => {
  const expiredProof = await makeProof(OWNER, NOW - 1);
  assert.deepEqual(
    await verifyClaim(
      { name: NAME, account: OWNER.address, proof: expiredProof },
      { nowSeconds: () => NOW, lookupOwnership: async () => "owned" },
    ),
    { verified: false, reason: "expired" },
  );

  const validProof = await makeProof(OTHER, NOW + 300);
  assert.deepEqual(
    await verifyClaim(
      { name: NAME, account: OWNER.address, proof: validProof },
      { nowSeconds: () => NOW, lookupOwnership: async () => "owned" },
    ),
    { verified: false, reason: "bad_signature" },
  );

  const ownerProof = await makeProof(OWNER, NOW + 300);
  for (const state of ["not_owned", "unresolved"] satisfies OwnershipState[]) {
    assert.deepEqual(
      await verifyClaim(
        { name: NAME, account: OWNER.address, proof: ownerProof },
        { nowSeconds: () => NOW, lookupOwnership: async () => state },
      ),
      { verified: false, reason: state },
    );
  }
});

test("HTTP /verify returns 200 for verified and invalid claims", async () => {
  const server = createVerifierServer(async () => "owned");
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}`;

    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 204);

    const future = Math.floor(Date.now() / 1000) + 300;
    const proof = await makeProof(OWNER, future);
    const okRes = await fetch(`${base}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: NAME, account: OWNER.address, proof }),
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { verified: true, name: NAME });

    const badRes = await fetch(`${base}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: NAME, account: OWNER.address, proof: "bad" }),
    });
    assert.equal(badRes.status, 200);
    assert.deepEqual(await badRes.json(), {
      verified: false,
      reason: "bad_signature",
    });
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

test("provision builders emit calldata for ENSIP-24/26/28/31 records", () => {
  const gatewayCalls = buildGatewayRecordCalls({
    name: "gateway.splitfill.eth",
    resolver: OWNER.address,
    payTo: OWNER.address,
    endpoint: "https://splitfill-market.vercel.app",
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
    chainId: 84532,
  });
  assert.equal(agentCalls.length, 2);
  assert.ok(agentCalls[1].label.includes("account[0x0001000003014a3400][0]"));
});
