// Loopback HTTP service behind /claim-api. A wallet signs an ENSIP-28 consent in
// its own browser, this service checks it and registers <label>.<parent> owned
// by that wallet. It holds only the registrar key (see claims.ts for its limits).
//
//   GET  /claim/status?label=alice   -> { name, available }
//   POST /claim                      -> { name, account, transactions }
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { createPublicClient, createWalletClient, http as viemHttp, getAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { ClaimError, normalizeLabel, planClaim, type ClaimRequest } from "./claims.ts";
import { labelhash, registryReadAbi } from "./subnames.ts";
import type { CallSpec } from "./provision.ts";

export interface Registrar {
  address: Address;
  isAvailable(label: string): Promise<boolean>;
  send(call: CallSpec): Promise<Hex>;
}

export type ClaimRecord = { name: string; account: Address; at: number };
export interface Store {
  all(): ClaimRecord[];
  add(record: ClaimRecord): void;
}

export type ServerConfig = {
  parent: string;
  registry: Address;
  fleetResolver: Address;
  ensChainId: number;
  maxClaims: number;
};

const MAX_BODY_BYTES = 8 * 1024;

export function fileStore(path: string): Store {
  let records: ClaimRecord[] = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as ClaimRecord[]) : [];
  return {
    all: () => records,
    add(record) {
      records = [...records, record];
      writeFileSync(path, JSON.stringify(records, null, 2), { mode: 0o600 });
    },
  };
}

export function memoryStore(): Store {
  const records: ClaimRecord[] = [];
  return { all: () => records, add: (record) => void records.push(record) };
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(raw),
    "cache-control": "no-store",
  });
  res.end(raw);
}

export function createClaimServer(
  config: ServerConfig,
  registrar: Registrar,
  store: Store,
  now: () => bigint = () => BigInt(Math.floor(Date.now() / 1000)),
): http.Server {
  // Claims run one at a time: they share the registrar's nonce.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  };

  return http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://loopback");
      if (req.method === "GET" && url.pathname === "/claim/status") {
        try {
          const label = normalizeLabel(url.searchParams.get("label"));
          const taken = store.all().some((item) => item.name === `${label}.${config.parent}`);
          const available = !taken && (await registrar.isAvailable(label));
          return send(res, 200, { name: `${label}.${config.parent}`, available });
        } catch (error) {
          if (error instanceof ClaimError) return send(res, 400, { error: error.code, message: error.message });
          return send(res, 503, { error: "unavailable" });
        }
      }
      if (req.method === "POST" && url.pathname === "/claim") {
        let body: unknown;
        try {
          body = await readJson(req);
        } catch (error) {
          return send(res, 400, { error: "bad_request", message: (error as Error).message });
        }
        if (typeof body !== "object" || body === null) {
          return send(res, 400, { error: "bad_request", message: "expected a JSON object" });
        }
        try {
          const result = await serial(async () => {
            if (store.all().length >= config.maxClaims) {
              throw new ClaimError("bad_request", "the claim limit for this deployment has been reached");
            }
            const plan = await planClaim(body as ClaimRequest, { ...config, now: now() });
            if (store.all().some((item) => item.account === plan.account)) {
              throw new ClaimError("bad_request", "this account already claimed a name");
            }
            if (store.all().some((item) => item.name === plan.name) || !(await registrar.isAvailable(plan.name.split(".")[0]!))) {
              throw new ClaimError("bad_label", "this name is taken");
            }
            const transactions: Hex[] = [];
            for (const call of plan.calls) transactions.push(await registrar.send(call));
            store.add({ name: plan.name, account: plan.account, at: Number(now()) });
            return { name: plan.name, account: plan.account, transactions };
          });
          return send(res, 200, result);
        } catch (error) {
          if (error instanceof ClaimError) return send(res, 400, { error: error.code, message: error.message });
          return send(res, 503, { error: "unavailable", message: "the registration could not be completed" });
        }
      }
      res.writeHead(404);
      res.end();
    })();
  });
}

export function viemRegistrar(rpcUrl: string, key: Hex, registry: Address): Registrar {
  const account = privateKeyToAccount(key);
  const transport = viemHttp(rpcUrl);
  const publicClient = createPublicClient({ chain: sepolia, transport });
  const wallet = createWalletClient({ account, chain: sepolia, transport });
  return {
    address: account.address,
    async isAvailable(label) {
      const state = await publicClient.readContract({
        address: registry,
        abi: registryReadAbi,
        functionName: "getState",
        args: [labelhash(label)],
      });
      return state.status === 0;
    },
    async send(call) {
      const hash = await wallet.sendTransaction({ to: call.to, data: call.data });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`reverted: ${call.label}`);
      return hash;
    },
  };
}

function main(): void {
  const need = (name: string): string => {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const key = need("SPLITFILL_REGISTRAR_KEY") as Hex;
  delete process.env.SPLITFILL_REGISTRAR_KEY;
  const registry = getAddress(need("SPLITFILL_CLAIM_REGISTRY"));
  const config: ServerConfig = {
    parent: need("SPLITFILL_CLAIM_PARENT"),
    registry,
    fleetResolver: getAddress(need("SPLITFILL_CLAIM_RESOLVER")),
    ensChainId: sepolia.id,
    maxClaims: Number(process.env.SPLITFILL_CLAIM_MAX ?? "50"),
  };
  const registrar = viemRegistrar(need("SPLITFILL_ENS_RPC_URL"), key, registry);
  const store = fileStore(process.env.SPLITFILL_CLAIM_STORE ?? "/data/claims.json");
  const port = Number(process.env.SPLITFILL_CLAIM_PORT ?? "18106");
  createClaimServer(config, registrar, store).listen(port, "127.0.0.1", () => {
    console.log(`splitfill claim service for ${config.parent} listening on http://127.0.0.1:${port}`);
  });
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("claim-server.ts")) {
  main();
}
