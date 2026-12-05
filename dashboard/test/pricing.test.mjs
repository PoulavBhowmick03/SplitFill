import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { payment, poolState, rebate, usdc } from "../app/pricing.ts";

const dir = new URL("../../fixtures/pricing/", import.meta.url);
const files = readdirSync(dir).filter((name) => name.endsWith(".json")).sort();

test("there are fixtures to check", () => {
  assert.ok(files.length >= 20, `found ${files.length}`);
});

for (const name of files) {
  test(`matches the shared fixture ${name}`, () => {
    const fixture = JSON.parse(readFileSync(new URL(name, dir), "utf8"));
    const cost = BigInt(fixture.C);
    const readers = fixture.expected_payments.length;
    for (let n = 1; n <= readers; n++) {
      assert.equal(payment(cost, n), BigInt(fixture.expected_payments[n - 1]), `payment ${n}`);
      const state = poolState(cost, n);
      assert.deepEqual(
        state.rebates,
        fixture.expected_claimables[n - 1].map(BigInt),
        `rebates at N=${n}`,
      );
      assert.equal(state.dust, BigInt(fixture.expected_dust[n - 1]), `dust at N=${n}`);
    }
  });
}

test("the whole pool ends up paying one prefill plus dust", () => {
  for (const cost of [1n, 37n, 99_999n, 100_000n, 1_000_000_000_000n]) {
    for (let n = 1; n <= 30; n++) {
      const state = poolState(cost, n);
      assert.equal(state.totalNet, cost + state.dust, `C=${cost} N=${n}`);
      assert.ok(state.dust >= 0n);
      if (n >= 2) assert.ok(state.dust <= BigInt(2 * n - 3), `dust bound C=${cost} N=${n}`);
    }
  }
});

test("rebates never decrease as readers join, and nobody pays more than C", () => {
  const cost = 100_000n;
  for (let i = 1; i <= 30; i++) {
    let last = 0n;
    for (let n = i; n <= 30; n++) {
      const owed = rebate(cost, i, n);
      assert.ok(owed >= last, `reader ${i} at N=${n}`);
      last = owed;
      assert.ok(payment(cost, i) - owed <= cost);
    }
  }
});

test("the first reader of thirty ends at the figure the dashboard replay shows", () => {
  assert.equal(poolState(100_000n, 30).net[0], 3_334n);
  assert.equal(usdc(3_334n), "0.003334");
});
