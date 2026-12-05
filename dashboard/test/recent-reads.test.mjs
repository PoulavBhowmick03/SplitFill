import assert from "node:assert/strict";
import test from "node:test";
import { READ_RECORDED, WINDOW, ago, decodeRead, fetchRecentReads } from "../app/recent-reads.ts";

// A real ReadRecorded log from the Base Sepolia vault: reader 2 paid 50000 units (C/2).
const real = {
  topics: [
    READ_RECORDED,
    "0x5a8027f2d938ee0e32db58d2bb193daa33fc8257ff3c44bb8cfb221f6d368fb9",
    "0x0000000000000000000000000000000000000000000000000000000000000001",
    "0x000000000000000000000000f4a0189228ddf65e958a9e0c610e036bc39521ee",
  ],
  data:
    "0x0000000000000000000000000000000000000000000000000000000000000002" +
    "000000000000000000000000000000000000000000000000000000000000c350",
  blockNumber: "0x40b9770",
  blockTimestamp: "0x6b1458d6",
  transactionHash: "0x20a8f739ff104aa3dd8383766c74e3c0818d5ba2f2f649d3c1d1028367ea0df5",
  logIndex: "0x19",
};

test("decodes a real vault event", () => {
  const read = decodeRead(real);
  assert.equal(read.index, 2);
  assert.equal(read.paid, 50000n);
  assert.equal(read.epoch, 1);
  assert.equal(read.reader, "0xf4a0189228ddf65e958a9e0c610e036bc39521ee");
  assert.equal(read.poolId, real.topics[1]);
  assert.equal(read.block, 0x40b9770);
  assert.equal(read.time, 0x6b1458d6);
});

test("refuses logs that are not ReadRecorded", () => {
  assert.throws(() => decodeRead({ ...real, topics: ["0x00", ...real.topics.slice(1)] }));
  assert.throws(() => decodeRead({ ...real, data: "0x00" }));
});

function fakeRpc(logsByWindow, latest = 1_000_000) {
  const calls = [];
  const fetch = async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push(method);
    if (method === "eth_blockNumber") return { ok: true, json: async () => ({ result: `0x${latest.toString(16)}` }) };
    const from = Number(BigInt(params[0].fromBlock));
    const to = Number(BigInt(params[0].toBlock));
    assert.ok(to - from + 1 <= WINDOW, "window stays inside the RPC limit");
    return { ok: true, json: async () => ({ result: logsByWindow(from, to) }) };
  };
  return { fetch, calls };
}

test("walks back window by window and stops once it has enough reads", async () => {
  const log = (block) => ({ ...real, blockNumber: `0x${block.toString(16)}` });
  const { fetch, calls } = fakeRpc((from, to) => [log(to - 5), log(to - 9)]);
  const { reads, scannedBlocks } = await fetchRecentReads(fetch, { limit: 3, windows: 12 });
  assert.equal(reads.length, 3);
  assert.ok(reads[0].block >= reads[1].block, "newest first");
  assert.equal(calls.filter((c) => c === "eth_getLogs").length, 2, "two windows were enough");
  assert.ok(scannedBlocks <= 2 * WINDOW);
});

test("reports an empty vault without failing", async () => {
  const { fetch } = fakeRpc(() => []);
  const { reads } = await fetchRecentReads(fetch, { limit: 5, windows: 3 });
  assert.deepEqual(reads, []);
});

test("an RPC error is an error, not an empty list", async () => {
  const fetch = async () => ({ ok: true, json: async () => ({ error: { message: "limited" } }) });
  await assert.rejects(() => fetchRecentReads(fetch));
});

test("ago", () => {
  assert.equal(ago(30), "just now");
  assert.equal(ago(600), "10 min ago");
  assert.equal(ago(7200), "2 h ago");
  assert.equal(ago(3 * 86400), "3 days ago");
});
