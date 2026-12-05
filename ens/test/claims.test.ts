import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { namehash, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ClaimError, buildDeployFleetResolver, buildGrantRegistrar, normalizeLabel, planClaim } from "../src/claims.ts";
import { createClaimServer, memoryStore, type Registrar } from "../src/claim-server.ts";
import { consentTypedData } from "../src/verify.ts";

const REGISTRY: Address = "0xccbcd8246E5f404b716d409623e7fC26Cc9844ab";
const RESOLVER: Address = "0x1111111111111111111111111111111111111111";
const NOW = 1_800_000_000n;
const config = { parent: "splitfill.eth", registry: REGISTRY, fleetResolver: RESOLVER, ensChainId: 11155111, maxClaims: 2 };

async function claim(label: string, key: Hex = generatePrivateKey(), expiresAt = NOW + 86_400n) {
  const signer = privateKeyToAccount(key);
  const signature = await signer.signTypedData(
    consentTypedData({
      account: signer.address,
      accountChainId: 84532,
      node: namehash(`${label}.splitfill.eth`),
      ensChainId: config.ensChainId,
      expiresAt,
    }),
  );
  return { label, account: signer.address, accountChainId: 84532, expiresAt: expiresAt.toString(), signature };
}

test("labels are lowercase letters, digits and inner hyphens", () => {
  assert.equal(normalizeLabel(" Alice-1 "), "alice-1");
  for (const bad of ["ab", "-abc", "abc-", "a b c", "ünï", "x".repeat(33), 5, "a.b.c"]) {
    assert.throws(() => normalizeLabel(bad), ClaimError);
  }
});

test("a valid claim plans a registration plus the consent records", async () => {
  const plan = await planClaim(await claim("alice"), { ...config, now: NOW });
  assert.equal(plan.name, "alice.splitfill.eth");
  assert.equal(plan.calls[0]!.to, REGISTRY);
  assert.ok(plan.calls.slice(1).every((call) => call.to === RESOLVER));
  assert.ok(plan.calls.length >= 4); // register, addr, listing, proof
});

test("a signature from another wallet, a changed label or a changed account is refused", async () => {
  const good = await claim("alice");
  const other = await claim("alice");
  await assert.rejects(planClaim({ ...good, signature: other.signature }, { ...config, now: NOW }), /signature/);
  await assert.rejects(planClaim({ ...good, label: "bob" }, { ...config, now: NOW }), /signature/);
  await assert.rejects(planClaim({ ...good, accountChainId: 1 }, { ...config, now: NOW }), /signature/);
});

test("expired and far-future consents are refused", async () => {
  await assert.rejects(planClaim(await claim("alice", undefined, NOW - 1n), { ...config, now: NOW }), /expired/);
  await assert.rejects(
    planClaim(await claim("alice", undefined, NOW + 400n * 86_400n), { ...config, now: NOW }),
    /one year/,
  );
});

test("owner and registrar calls are built for the right contracts", () => {
  const grant = buildGrantRegistrar(REGISTRY, RESOLVER);
  assert.equal(grant.to, REGISTRY);
  assert.ok(grant.data.startsWith("0x"));
  const deploy = buildDeployFleetResolver(RESOLVER);
  assert.equal(deploy.to.toLowerCase(), "0xda70306c98e97ece36f997a21368e53298572991");
});

function fakeRegistrar(taken = new Set<string>()): Registrar & { sent: string[] } {
  const sent: string[] = [];
  return {
    address: RESOLVER,
    sent,
    isAvailable: async (label) => !taken.has(label),
    send: async (call) => {
      sent.push(call.label);
      return `0x${sent.length.toString(16).padStart(64, "0")}` as Hex;
    },
  };
}

async function withServer(registrar: Registrar, run: (post: (b: unknown) => Promise<Response>, base: string) => Promise<void>) {
  const server = createClaimServer(config, registrar, memoryStore(), () => NOW);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(
      (body) => fetch(`${base}/claim`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      base,
    );
  } finally {
    server.close();
  }
}

test("the service registers once per account and per name, and enforces the cap", async () => {
  const registrar = fakeRegistrar(new Set(["taken"]));
  await withServer(registrar, async (post, base) => {
    const key = generatePrivateKey();
    const first = await post(await claim("alice", key));
    assert.equal(first.status, 200);
    assert.equal(((await first.json()) as { name: string }).name, "alice.splitfill.eth");
    assert.ok(registrar.sent.length >= 4);

    const again = await post(await claim("alice2", key));
    assert.equal(again.status, 400);
    assert.match(((await again.json()) as { message: string }).message, /already claimed/);

    const taken = await post(await claim("taken"));
    assert.equal(taken.status, 400);
    assert.match(((await taken.json()) as { message: string }).message, /taken/);

    const second = await post(await claim("bob"));
    assert.equal(second.status, 200);
    const capped = await post(await claim("carol"));
    assert.equal(capped.status, 400);
    assert.match(((await capped.json()) as { message: string }).message, /limit/);

    const status = (await (await fetch(`${base}/claim/status?label=alice`)).json()) as { available: boolean };
    assert.equal(status.available, false);
    const free = (await (await fetch(`${base}/claim/status?label=zed`)).json()) as { available: boolean };
    assert.equal(free.available, true);
  });
});

test("a bad request sends nothing", async () => {
  const registrar = fakeRegistrar();
  await withServer(registrar, async (post) => {
    const forged = { ...(await claim("alice")), signature: `0x${"11".repeat(65)}` };
    assert.equal((await post(forged)).status, 400);
    assert.equal((await post("not an object")).status, 400);
    assert.equal(registrar.sent.length, 0);
  });
});
