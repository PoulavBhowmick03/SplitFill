import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { isAddress, type Address } from "viem";
import {
  createRpcOwnershipLookup,
  DEFAULT_ENS_REGISTRY,
  verifyClaim,
  type NameClaim,
  type OwnershipLookup,
} from "./verify.ts";

const MAX_BODY_BYTES = 16 * 1024;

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
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

export function createVerifierServer(lookupOwnership: OwnershipLookup, defaultChainId = 1) {
  return http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "POST" && req.url === "/verify") {
      let body: unknown;
      try {
        body = await readJson(req);
      } catch {
        writeJson(res, 400, { error: "invalid JSON request" });
        return;
      }
      if (typeof body !== "object" || body === null) {
        writeJson(res, 400, { error: "expected JSON object" });
        return;
      }
      const record = body as Record<string, unknown>;
      if (
        typeof record.name !== "string" ||
        typeof record.account !== "string" ||
        typeof record.proof !== "string"
      ) {
        writeJson(res, 400, { error: "missing name, account, or proof" });
        return;
      }
      const claim: NameClaim = {
        name: record.name,
        account: record.account,
        proof: record.proof,
      };
      try {
        const outcome = await verifyClaim(claim, {
          lookupOwnership,
          defaultChainId,
        });
        writeJson(res, 200, outcome);
      } catch {
        writeJson(res, 503, { error: "ENS lookup unavailable" });
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

function main(): void {
  const rpcUrl = process.env.SPLITFILL_ENS_RPC_URL;
  if (!rpcUrl) {
    throw new Error("SPLITFILL_ENS_RPC_URL is required");
  }
  const chainId = Number(process.env.SPLITFILL_ENS_CHAIN_ID ?? "1");
  const registryRaw = process.env.SPLITFILL_ENS_REGISTRY;
  let registry: Address = DEFAULT_ENS_REGISTRY;
  if (registryRaw) {
    if (!isAddress(registryRaw)) {
      throw new Error("SPLITFILL_ENS_REGISTRY must be an address");
    }
    registry = registryRaw;
  }
  const port = Number(process.env.ENS_VERIFIER_PORT ?? "8083");
  const lookup = createRpcOwnershipLookup(rpcUrl, {
    chainId,
    registryAddress: registry,
  });
  const server = createVerifierServer(lookup, chainId);
  server.listen(port, "127.0.0.1", () => {
    console.log(`splitfill-ens verifier listening on http://127.0.0.1:${port}`);
  });
}

if (
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("server.ts")
) {
  main();
}
