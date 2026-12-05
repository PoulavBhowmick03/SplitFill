// Display-only mirror of the pool pricing math, for the landing-page curve.
// The authority is the vault (Solidity) and the gateway (Rust). This copy is
// checked against the same fixtures in fixtures/pricing/*.json (see test/).
//
//   reader n pays            ceil(C / n)            (the first reader pays C)
//   reader i's rebate at N   floor(C * (N - i) / (i * N))
//   dust                     vault inflow - sum of rebates
//
// All amounts are integer base units (6 decimals for USDC). BigInt keeps the
// maths exact for any C.

export type PoolState = {
  /** Price reader n pays when joining, 1-indexed in `payments[n - 1]`. */
  payments: bigint[];
  /** Rebate reader i is owed once N readers have joined. */
  rebates: bigint[];
  /** What reader i has paid minus what it gets back, once N readers joined. */
  net: bigint[];
  /** Money the vault holds beyond what it owes. Never negative. */
  dust: bigint;
  /** What all readers together pay in the end: one prefill plus dust. */
  totalNet: bigint;
};

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

export function payment(cost: bigint, n: number): bigint {
  if (!Number.isInteger(n) || n < 1) throw new RangeError("n must be 1 or more");
  return ceilDiv(cost, BigInt(n));
}

export function rebate(cost: bigint, i: number, total: number): bigint {
  if (i < 1 || i > total) throw new RangeError("reader out of range");
  return (cost * BigInt(total - i)) / (BigInt(i) * BigInt(total));
}

export function poolState(cost: bigint, total: number): PoolState {
  if (cost < 0n) throw new RangeError("cost must not be negative");
  const payments: bigint[] = [];
  const rebates: bigint[] = [];
  const net: bigint[] = [];
  let inflow = 0n;
  let liabilities = 0n;
  for (let i = 1; i <= total; i++) {
    const paid = payment(cost, i);
    const owed = rebate(cost, i, total);
    payments.push(paid);
    rebates.push(owed);
    net.push(paid - owed);
    // The first reader pays the provider directly. Later payments fund the vault.
    if (i >= 2) inflow += paid;
    liabilities += owed;
  }
  const dust = inflow - liabilities;
  return { payments, rebates, net, dust, totalNet: net.reduce((a, b) => a + b, 0n) };
}

/** Test USDC with six decimals, for display. */
export function usdc(amount: bigint, digits = 6): string {
  const whole = amount / 1_000_000n;
  const frac = (amount % 1_000_000n).toString().padStart(6, "0").slice(0, digits);
  return digits === 0 ? whole.toString() : `${whole}.${frac}`;
}
