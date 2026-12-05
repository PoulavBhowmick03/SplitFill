// The most recent reads, straight from the RebateVault's ReadRecorded events on Base Sepolia.
// Nothing here is a fixture: every row is one event and links to its transaction.

export const VAULT = "0xA30d72E7752ff6374788Ab6ebf1247591F811a71";
export const READ_RECORDED =
  "0xc8d1439bc6af9eea4dca3e7242548a9c643b31210271c96180a588c21a74ed86"; // keccak("ReadRecorded(bytes32,uint256,address,uint64,uint128)")
export const RPC = "https://base-sepolia-rpc.publicnode.com";
/** The RPC rejects ranges above 50,000 blocks. Base Sepolia makes about 5 blocks a second. */
export const WINDOW = 49_000;

export type RpcLog = {
  topics: string[];
  data: string;
  blockNumber: string;
  blockTimestamp?: string;
  transactionHash: string;
  logIndex: string;
};

export type Read = {
  poolId: string;
  epoch: number;
  reader: string;
  /** 1 for the founder, who pays the full prefill price. */
  index: number;
  /** Test USDC base units. */
  paid: bigint;
  tx: string;
  block: number;
  /** Unix seconds, when the RPC returns the block time with the log. */
  time?: number;
};

export function decodeRead(log: RpcLog): Read {
  if (log.topics[0]?.toLowerCase() !== READ_RECORDED || log.topics.length !== 4) {
    throw new Error("not a ReadRecorded log");
  }
  const data = log.data.slice(2);
  if (data.length !== 128) throw new Error("unexpected ReadRecorded data");
  return {
    poolId: log.topics[1].toLowerCase(),
    epoch: Number(BigInt(log.topics[2])),
    reader: `0x${log.topics[3].slice(-40)}`.toLowerCase(),
    index: Number(BigInt(`0x${data.slice(0, 64)}`)),
    paid: BigInt(`0x${data.slice(64, 128)}`),
    tx: log.transactionHash,
    block: Number(BigInt(log.blockNumber)),
    time: log.blockTimestamp ? Number(BigInt(log.blockTimestamp)) : undefined,
  };
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  json(): Promise<unknown>;
}>;

async function rpc<T>(call: Fetch, method: string, params: unknown[]): Promise<T> {
  const response = await call(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!response.ok) throw new Error(`RPC HTTP error for ${method}`);
  const body = (await response.json()) as { result?: T; error?: { message: string } };
  if (body.error || body.result === undefined) throw new Error(body.error?.message ?? "empty RPC reply");
  return body.result;
}

/**
 * Walk back from the latest block, one RPC window at a time, until `limit` reads are found
 * or `windows` windows are scanned. Returns newest first, plus how far back it looked.
 */
export async function fetchRecentReads(
  call: Fetch,
  { limit = 8, windows = 12 }: { limit?: number; windows?: number } = {},
): Promise<{ reads: Read[]; scannedBlocks: number }> {
  const latest = Number(BigInt(await rpc<string>(call, "eth_blockNumber", [])));
  const found: Read[] = [];
  let scanned = 0;
  for (let i = 0; i < windows && found.length < limit; i++) {
    const to = latest - i * WINDOW;
    if (to < 0) break;
    const from = Math.max(0, to - WINDOW + 1);
    const logs = await rpc<RpcLog[]>(call, "eth_getLogs", [
      {
        address: VAULT,
        topics: [READ_RECORDED],
        fromBlock: `0x${from.toString(16)}`,
        toBlock: `0x${to.toString(16)}`,
      },
    ]);
    scanned = latest - from + 1;
    found.push(...logs.map(decodeRead));
  }
  found.sort((a, b) => b.block - a.block || b.index - a.index);
  return { reads: found.slice(0, limit), scannedBlocks: scanned };
}

/** "3 min ago", "2 h ago". Block time is the only clock the viewer trusts here. */
export function ago(seconds: number): string {
  if (seconds < 90) return "just now";
  if (seconds < 5400) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 172800) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} days ago`;
}
