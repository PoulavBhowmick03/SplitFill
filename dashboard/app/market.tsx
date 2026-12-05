"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { normalize } from "viem/ens";
import { DocumentPreview, documentTitle, useDocuments } from "./document-preview";
import { createEnsClient, readProfile, sepoliaScan } from "./ens";
import { ReadPurchase } from "./read-purchase";
import { useToast } from "./toast";

type Pool = {
  pool_id: string;
  content_hash?: string;
  model: string;
  template_version?: string;
  epoch: number;
  readers_bucket?: string;
  cache_status?: string;
  /** Present only for pools a user published through POST /v1/pools. */
  published_by?: Publisher;
};
type Publisher = {
  address: string;
  name?: string | null;
  source?: string | null;
  label: string;
  reviewed: false;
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

const explorer = (hash: string) => `https://sepolia.basescan.org/tx/${hash}`;
const usdc = (units: string) => {
  const amount = units.padStart(7, "0");
  return `${amount.slice(0, -6)}.${amount.slice(-6)}`;
};

export function Market() {
  const toast = useToast();
  const [pools, setPools] = useState<Pool[]>([]);
  const { documents, retry } = useDocuments(pools);
  const [isLocal, setIsLocal] = useState(false);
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

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/v1/pools", { cache: "no-store" });
      if (!response.ok) {
        setAvailability("unavailable");
        return;
      }
      const data: { pools: Pool[] } = await response.json();
      setAvailability(data.pools.length ? undefined : "empty");
      setPools(data.pools);
      setSelected((id) => {
        // /market/?pool=<id> opens that pool first, for example after /publish.
        const wanted =
          id ||
          new URLSearchParams(location.search).get("pool")?.toLowerCase() ||
          "";
        return data.pools.some((pool) => pool.pool_id === wanted)
          ? wanted
          : (data.pools[0]?.pool_id ?? "");
      });
    } catch {
      setAvailability("unavailable");
    }
  }, []);

  useEffect(() => {
    let active = true;
    void refresh();
    if (
      location.hostname === "127.0.0.1" ||
      location.hostname === "localhost"
    ) {
      fetch("/local-market.json", { cache: "no-store" })
        .then((response) => (response.ok ? response.json() : null))
        .then((config) => {
          if (active && config?.dashboard === location.origin) setIsLocal(true);
        })
        .catch(() => {});
    }
    fetch("/market-proof.json", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : undefined))
      .then((data: Proof | undefined) => {
        if (active) setProof(data);
      })
      .catch(() => {});
    const interval = setInterval(() => void refresh(), 5000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [refresh]);

  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast({ tone: "success", title: `${label} copied`, body: value });
    } catch {
      toast({
        tone: "error",
        title: "Could not copy",
        body: "Select the text and copy it by hand.",
      });
    }
  }

  const pool = pools.find((item) => item.pool_id === selected);
  const label = (item: Pool) => {
    const entry = documents[item.pool_id];
    if (entry && entry !== "error") return documentTitle(entry.document);
    return item.content_hash
      ? `Document ${item.content_hash.slice(0, 12)}…`
      : item.model;
  };
  if (!pool) {
    if (availability === "loading") {
      return (
        <div className="market-stack">
          <div
            className="skeleton-grid"
            role="status"
            aria-busy="true"
            aria-label="Checking the live market"
          >
            {[0, 1].map((i) => (
              <div key={i} className="agent-card skeleton-card">
                <div className="skeleton" />
                <div className="skeleton short" />
              </div>
            ))}
          </div>
        </div>
      );
    }
    return availability ? (
      <div className="market-stack">
        <div className="notice" id="market" role="status">
          <strong>
            {availability === "empty"
              ? "There are no published pools yet."
              : "Live market gateway is unreachable."}
          </strong>
          <p>
            {availability === "empty"
              ? "Waiting for a pool operator to publish an epoch. You can replay the recorded 30-reader run or run the stack locally."
              : "Live purchases are unavailable while the market API is offline. Open the Pool page to inspect a recorded run or start a local stack."}
          </p>
          <div className="notice-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void refresh()}
            >
              Try again
            </button>
            <Link className="btn" href="/pool/">
              Replay recorded run
            </Link>
            <Link className="btn" href="/docs/">
              Run locally
            </Link>
          </div>
        </div>
      </div>
    ) : null;
  }

  async function verifyEnsGateway(override?: string) {
    const raw = (override ?? ensInput).trim();
    if (!raw || !raw.includes(".")) {
      setEnsError("Enter an ENS name such as splitfill.eth.");
      return;
    }
    setEnsChecking(true);
    setEnsError("");
    setEnsGateway(undefined);
    try {
      const normalized = normalize(raw);
      const profile = await readProfile(createEnsClient(), normalized);
      if (!profile) {
        setEnsError(`No address record resolves for ${normalized} on Sepolia.`);
        return;
      }
      setEnsGateway({
        name: normalized,
        address: profile.address,
        endpoint: profile.endpoint,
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

  const pooledUnits = quote ? BigInt(quote.prefix_price) : 0n;
  const standaloneUnits = quote ? BigInt(quote.standalone_prefix_price) : 0n;
  const savingsPct =
    quote && standaloneUnits > 0n && pooledUnits < standaloneUnits
      ? Number(((standaloneUnits - pooledUnits) * 100n) / standaloneUnits)
      : 0;

  return (
    <div className="market-stack">
      <section
        className="panel market-panel"
        id="market"
        aria-labelledby="market-title"
      >
        <div className="row-head">
          <div>
            <h2 id="market-title">
              {isLocal
                ? "Local market · Anvil"
                : "Live testnet market"}
            </h2>
            <p className="muted">
              Pick a document and read it. Checking the price is free and
              costs nothing until you sign.
            </p>
          </div>
          <div className="market-head-actions">
            <span className="badge">
              {pools.length} {pools.length === 1 ? "pool" : "pools"}
            </span>
            <button
              className="btn"
              type="button"
              disabled={loading}
              onClick={() => void getQuote(pool)}
            >
              {loading ? "Checking price…" : "Check price"}
            </button>
          </div>
        </div>

        <div className="market-field">
          <label htmlFor="pool-selection">Public document</label>
          <select
            id="pool-selection"
            className="market-select-input"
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
                {label(item)} · Epoch {item.epoch}
                {item.published_by ? " · unreviewed" : ""}
              </option>
            ))}
          </select>
          <div className="market-meta">
            {pool.published_by && <span className="badge warn">Unreviewed</span>}
            <span className="badge">Epoch {pool.epoch}</span>
            {pool.readers_bucket && (
              <span className="badge">{pool.readers_bucket} readers</span>
            )}
            {pool.cache_status && (
              <span
                className={`badge${pool.cache_status === "warm" ? " ok" : ""}`}
              >
                cache {pool.cache_status}
              </span>
            )}
          </div>
          {pool.published_by && <PublishedBy publisher={pool.published_by} />}
        </div>

        <DocumentPreview
          pool={pool}
          entry={documents[pool.pool_id]}
          onRetry={() => void retry(pool)}
          onCopy={(name, value) => void copy(name, value)}
        />

        {error && (
          <p className="purchase-status warn" role="status">
            {error}
          </p>
        )}

        {quote && (
          <div className="market-panel" aria-live="polite">
            <div className="quote-compare">
              <div className="quote-stat pooled">
                <div className="quote-stat-top">
                  <span className="k">Your price now</span>
                  {savingsPct > 0 && (
                    <span className="badge ok">Save {savingsPct}% vs solo</span>
                  )}
                </div>
                <strong>{usdc(quote.prefix_price)}</strong>
                <small>test USDC</small>
              </div>
              <div className="quote-stat">
                <div className="quote-stat-top">
                  <span className="k">Price if you read alone</span>
                </div>
                <strong>{usdc(quote.standalone_prefix_price)}</strong>
                <small>test USDC</small>
              </div>
            </div>
            <dl className="market-facts">
              <div>
                <dt>Epoch &amp; cache</dt>
                <dd>
                  Epoch {quote.epoch} ·{" "}
                  <span
                    className={`badge${quote.cache_status === "warm" ? " ok" : ""}`}
                  >
                    {quote.cache_status}
                  </span>
                </dd>
              </div>
              <div>
                <dt>Quote expires</dt>
                <dd>
                  {new Date(quote.quote_expires_at * 1000).toLocaleTimeString()}
                </dd>
              </div>
            </dl>
          </div>
        )}

        <hr className="market-divider" />

        <div className="market-field">
          <label htmlFor="gateway-ens-name">
            Verify gateway ENS (Sepolia)
          </label>
          <p className="field-hint">
            Optional. Locks <code>Authorize payment</code> to the address
            published under the gateway&apos;s ENS name.
          </p>
          <form
            className="market-ens-form"
            onSubmit={(event) => {
              event.preventDefault();
              void verifyEnsGateway();
            }}
          >
            <input
              id="gateway-ens-name"
              type="text"
              placeholder="splitfill.eth"
              value={ensInput}
              disabled={ensChecking}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => {
                setEnsInput(event.target.value);
                setEnsGateway(undefined);
                setEnsError("");
              }}
            />
            <button
              className="btn"
              type="submit"
              disabled={ensChecking || !ensInput.trim()}
            >
              {ensChecking ? "Resolving…" : "Resolve ENS"}
            </button>
            <button
              className="mini"
              type="button"
              disabled={ensChecking}
              onClick={() => {
                setEnsInput("splitfill.eth");
                void verifyEnsGateway("splitfill.eth");
              }}
            >
              Use splitfill.eth
            </button>
          </form>
          {ensError && (
            <p className="purchase-status warn" role="status">
              {ensError}
            </p>
          )}
          {ensGateway && (
            <div className="market-ens-box" role="status">
              <div className="market-ens-box-head">
                <div className="wallet-meta">
                  <span className="badge ok">Verified payTo</span>
                  <strong>{ensGateway.name}</strong>
                </div>
                <button
                  type="button"
                  className="mini"
                  onClick={() => {
                    setEnsGateway(undefined);
                    setEnsError("");
                  }}
                >
                  Clear lock
                </button>
              </div>
              <div className="wallet-meta">
                <a
                  href={sepoliaScan.address(ensGateway.address)}
                  target="_blank"
                  rel="noreferrer"
                >
                  <code>{ensGateway.address}</code> ↗
                </a>
                <button
                  type="button"
                  className="mini"
                  onClick={() =>
                    void copy("Gateway ENS address", ensGateway.address)
                  }
                >
                  Copy
                </button>
              </div>
              {ensGateway.endpoint && (
                <p className="field-hint">
                  Endpoint <code>{ensGateway.endpoint}</code> ·{" "}
                  <a
                    href={sepoliaScan.ensApp(ensGateway.name)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    View on ENS app ↗
                  </a>
                </p>
              )}
            </div>
          )}
        </div>

        <ReadPurchase pool={pool} verifiedPayTo={ensGateway?.address} />
      </section>

      {!isLocal && proof?.pool === pool.pool_id && (
        <section className="panel" aria-labelledby="pilot-proof-title">
          <div className="row-head">
            <div>
              <h2 id="pilot-proof-title">Verified pilot receipts</h2>
              <p className="muted">
                Settled on Base Sepolia for this pool, with first-reader rebate
                claimed onchain.
              </p>
            </div>
            <span className="badge ok">Onchain evidence</span>
          </div>
          <dl className="market-facts">
            {proof.reads.map((read, index) => (
              <div key={read.transfer}>
                <dt>
                  Read {index + 1} · {usdc(read.paid)} test USDC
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
                  <a
                    href={explorer(read.vault)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Vault record ↗
                  </a>
                </dd>
              </div>
            ))}
            <div>
              <dt>Rebate claimed · {usdc(proof.received_units)} test USDC</dt>
              <dd>
                <a
                  href={explorer(proof.claim)}
                  target="_blank"
                  rel="noreferrer"
                >
                  Claim transaction ↗
                </a>
              </dd>
            </div>
          </dl>
        </section>
      )}
    </div>
  );
}

/** User-published pools say who published them and that nobody reviewed the text. */
function PublishedBy({ publisher }: { publisher: Publisher }) {
  const who =
    publisher.name ??
    `${publisher.address.slice(0, 6)}…${publisher.address.slice(-4)}`;
  return (
    <p className="field-hint publisher-note">
      Published by <code title={publisher.address}>{who}</code>, unreviewed.
      The publisher signed that this text is public. Nothing checks that.
      {publisher.source && (
        <>
          {" "}
          Source given by the publisher, not checked:{" "}
          <span className="publisher-source">{publisher.source}</span>
        </>
      )}
    </p>
  );
}
