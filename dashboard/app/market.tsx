"use client";

import { useEffect, useState } from "react";
import { createPublicClient, http } from "viem";
import { mainnet } from "viem/chains";
import { normalize } from "viem/ens";
import { ReadPurchase } from "./read-purchase";

type Pool = {
  pool_id: string;
  content_hash: string;
  model: string;
  epoch: number;
};
type Quote = {
  prefix_price: string;
  standalone_prefix_price: string;
  epoch: number;
  cache_status: string;
  quote_expires_at: number;
};

type Proof = {
  pool: string;
  claim: string;
  received_units: string;
  reads: { paid: string; transfer: string; vault: string }[];
};

type EnsGateway = {
  name: string;
  address: string;
  endpoint?: string;
};

const ENS_RPC =
  process.env.NEXT_PUBLIC_ENS_RPC_URL ?? "https://ethereum-rpc.publicnode.com";
const explorer = (hash: string) => `https://sepolia.basescan.org/tx/${hash}`;
const usdc = (units: string) => {
  const amount = units.padStart(7, "0");
  return `${amount.slice(0, -6)}.${amount.slice(-6)}`;
};

export function Market() {
  const [pools, setPools] = useState<Pool[]>([]);
  const [documents, setDocuments] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState("");
  const [quote, setQuote] = useState<Quote>();
  const [proof, setProof] = useState<Proof>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [ensInput, setEnsInput] = useState("");
  const [ensGateway, setEnsGateway] = useState<EnsGateway>();
  const [ensError, setEnsError] = useState("");
  const [ensChecking, setEnsChecking] = useState(false);
  const [availability, setAvailability] = useState<
    "loading" | "unavailable" | "empty" | undefined
  >("loading");

  useEffect(() => {
    let active = true;
    async function refresh() {
      try {
        const response = await fetch("/v1/pools", { cache: "no-store" });
        if (!response.ok) {
          if (active) setAvailability("unavailable");
          return;
        }
        const data: { pools: Pool[] } = await response.json();
        if (!active) return;
        setAvailability(data.pools.length ? undefined : "empty");
        setPools(data.pools);
        setSelected((id) =>
          data.pools.some((pool) => pool.pool_id === id)
            ? id
            : (data.pools[0]?.pool_id ?? ""),
        );
      } catch {
        if (active) setAvailability("unavailable");
      }
    }
    void refresh();
    if (
      location.hostname === "127.0.0.1" ||
      location.hostname === "localhost"
    ) {
      fetch("/local-market.json", { cache: "no-store" })
        .then((response) => (response.ok ? response.json() : null))
        .then((config) => {
          if (
            active &&
            config?.dashboard === location.origin &&
            config.documents
          ) {
            setDocuments(config.documents);
          }
        })
        .catch(() => {});
    }
    fetch("/market-proof.json", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : undefined))
      .then((data: Proof | undefined) => {
        if (active) setProof(data);
      })
      .catch(() => {});
    const interval = setInterval(refresh, 5000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, []);

  const pool = pools.find((item) => item.pool_id === selected);
  if (!pool) {
    return availability ? (
      <section
        className="card settlement market-card"
        id="market"
        aria-labelledby="market-title"
      >
        <h2 id="market-title">Live testnet market</h2>
        <p role="status">
          {availability === "loading"
            ? "Checking the live market…"
            : availability === "empty"
              ? "There are no published pools yet."
              : "Live purchases are unavailable. The demo replay is available below."}
        </p>
      </section>
    ) : null;
  }

  async function verifyEnsGateway() {
    const raw = ensInput.trim();
    if (!raw || !raw.includes(".")) {
      setEnsError("Enter an ENS name such as gateway.splitfill.eth.");
      return;
    }
    setEnsChecking(true);
    setEnsError("");
    setEnsGateway(undefined);
    try {
      const normalized = normalize(raw);
      const client = createPublicClient({
        chain: mainnet,
        transport: http(ENS_RPC),
      });
      const address = await client.getEnsAddress({ name: normalized });
      if (!address) {
        setEnsError(`No address record resolves for ${normalized} on Ethereum.`);
        return;
      }
      const endpoint =
        (await client.getEnsText({
          name: normalized,
          key: "agent-endpoint[http]",
        })) ??
        (await client.getEnsText({
          name: normalized,
          key: "agent-endpoint",
        })) ??
        undefined;
      setEnsGateway({
        name: normalized,
        address,
        endpoint: endpoint || undefined,
      });
    } catch {
      setEnsError("ENS lookup failed.");
    } finally {
      setEnsChecking(false);
    }
  }

  async function getQuote(current: Pool) {
    setLoading(true);
    setError("");
    setQuote(undefined);
    try {
      const response = await fetch("/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-SplitFill-Pool": current.pool_id,
        },
        body: JSON.stringify({
          model: current.model,
          messages: [{ role: "user", content: "Summarize the public report." }],
        }),
      });
      if (response.status !== 402) {
        setError(
          response.status === 503
            ? "A payment is pending in this pool. Try again after it settles."
            : "This pool cannot quote a new read.",
        );
        return;
      }
      setQuote(await response.json());
    } catch {
      setError("Could not reach the gateway.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <section
      className="card settlement market-card"
      id="market"
      aria-labelledby="market-title"
    >
      <div className="section-head">
        <div>
          <h2 id="market-title">
            {documents[pool.pool_id]
              ? "Local market · Anvil"
              : "Live testnet market"}
          </h2>
          <p>
            Compare the cost of a shared prefix with a standalone read.
            Previewing a quote is free.
          </p>
        </div>
        <button
          className="proof-link"
          type="button"
          disabled={loading}
          onClick={() => void getQuote(pool)}
        >
          {loading ? "Requesting quote…" : "Get quote"}
        </button>
      </div>
      <div className="market-select">
        <label htmlFor="pool-selection">Public document pool</label>
        <select
          id="pool-selection"
          value={selected}
          disabled={loading}
          onChange={(event) => {
            setSelected(event.target.value);
            setQuote(undefined);
            setError("");
          }}
        >
          {pools.map((item) => (
            <option key={item.pool_id} value={item.pool_id}>
              {documents[item.pool_id] ?? item.model} ·{" "}
              {item.content_hash?.slice(0, 12)}… · Epoch {item.epoch}
            </option>
          ))}
        </select>
      </div>
      <div className="market-select">
        <label htmlFor="gateway-ens-name">Verify gateway ENS (Ethereum)</label>
        <input
          id="gateway-ens-name"
          type="text"
          placeholder="gateway.splitfill.eth"
          value={ensInput}
          disabled={ensChecking}
          onChange={(event) => setEnsInput(event.target.value)}
        />
        <button
          className="proof-link"
          type="button"
          disabled={ensChecking}
          onClick={() => void verifyEnsGateway()}
        >
          {ensChecking ? "Resolving…" : "Resolve ENS"}
        </button>
      </div>
      {ensError && <p role="status">{ensError}</p>}
      {ensGateway && (
        <p className="ens-verified">
          ENS <strong>{ensGateway.name}</strong> resolves{" "}
          <code>{ensGateway.address}</code>
          {ensGateway.endpoint ? ` · ${ensGateway.endpoint}` : ""}
        </p>
      )}
      {error && <p role="status">{error}</p>}
      {quote && (
        <dl aria-live="polite">
          <div>
            <dt>Standalone prefix reference</dt>
            <dd>{usdc(quote.standalone_prefix_price)} test USDC</dd>
          </div>
          <div>
            <dt>Next pooled prefix charge</dt>
            <dd>{usdc(quote.prefix_price)} test USDC</dd>
          </div>
          <div>
            <dt>Epoch and cache observation</dt>
            <dd>
              {quote.epoch} · {quote.cache_status}
            </dd>
          </div>
          <div>
            <dt>Quote expiry</dt>
            <dd>
              {new Date(quote.quote_expires_at * 1000).toLocaleTimeString()}
            </dd>
          </div>
        </dl>
      )}
      {!documents[pool.pool_id] && proof?.pool === pool.pool_id && (
        <dl>
          {proof.reads.map((read, index) => (
            <div key={read.transfer}>
              <dt>
                Live read {index + 1} · {usdc(read.paid)} test USDC
              </dt>
              <dd>
                <a
                  href={explorer(read.transfer)}
                  target="_blank"
                  rel="noreferrer"
                >
                  Payment ↗
                </a>{" "}
                ·{" "}
                <a href={explorer(read.vault)} target="_blank" rel="noreferrer">
                  Vault record ↗
                </a>
              </dd>
            </div>
          ))}
          <div>
            <dt>Rebate claimed · {usdc(proof.received_units)} test USDC</dt>
            <dd>
              <a href={explorer(proof.claim)} target="_blank" rel="noreferrer">
                Claim ↗
              </a>
            </dd>
          </div>
        </dl>
      )}
      <ReadPurchase pool={pool} verifiedPayTo={ensGateway?.address} />
    </section>
  );
}
