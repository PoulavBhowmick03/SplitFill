"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { normalize } from "viem/ens";
import { documentTitle, useDocuments } from "./document-preview";
import { createEnsClient, readProfile, sepoliaScan } from "./ens";
import { ReadPurchase } from "./read-purchase";
import { useToast } from "./toast";
import { X402Steps } from "./x402-steps";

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

type PreviewPool = {
  pool_id: string;
  title: string;
  source: string;
  model: string;
  epoch: number;
  bytesLabel: string;
  content_hash: string;
  readers_bucket: string;
  cache_status: string;
  pooled_usdc: string;
  standalone_usdc: string;
  document: string;
};

const PREVIEW_POOLS: PreviewPool[] = [
  {
    pool_id: "0x0aa17623609833a8c74bce061feda4f1d260b5f9ac96dd667ab2525c69fd404f",
    title: "ERC-3009: Transfer With Authorization",
    source: "eips.ethereum.org/EIPS/eip-3009 · CC0",
    model: "splitfill-a",
    epoch: 1,
    bytesLabel: "1.9 KB",
    content_hash: "0x9f82c1e4a01b77d2c84e51f90c33b4d2e91f0a87c7b3d4a0e1928f44a0b12345",
    readers_bucket: "2-4",
    cache_status: "warm",
    pooled_usdc: "5000",
    standalone_usdc: "10000",
    document: `ERC-3009: Transfer With Authorization\n\n## Abstract\nA contract interface that enables transferring of fungible assets via a signed authorization. This allows third parties to submit transfers on behalf of the token holder without paying gas or holding Ether.\n\n## Motivation\nEOAs cannot natively approve and transfer ERC-20 tokens in a single atomic user action without holding native gas. By signing an EIP-712 structured message with a random 32-byte nonce, a payer authorizes a relay or facilitator (such as x402) to execute transferWithAuthorization onchain.`,
  },
  {
    pool_id: "0x298e7e8e0974139a1fe0f48059e0ef1578f66fb90ebda20343787c93dbb60751",
    title: "Auditing Prompt Caching in Language Model APIs",
    source: "arxiv.org/abs/2502.07776 · CC0",
    model: "splitfill-a",
    epoch: 1,
    bytesLabel: "1.1 KB",
    content_hash: "0x5c44e921b80f3e19d740b182e24d7788a90c1e72c98a1123456789abcdef0123",
    readers_bucket: "5-16",
    cache_status: "warm",
    pooled_usdc: "10000",
    standalone_usdc: "100000",
    document: `Auditing Prompt Caching in Language Model APIs (arXiv:2502.07776)\n\nGu, Li, Kuditipudi, Liang, Hashimoto (Stanford)\n\nPrompt caching reuses KV cache tensors across requests to reduce prefill latency and cost. Across 17 audited LLM API providers, global cache sharing across users leaks prompt information via TTFT timing variations. For public documents, SplitFill turns that shared cache into a deterministic, auditable cost-splitting pool.`,
  },
  {
    pool_id: "0x7f1a4d32c8b9011e5f7c22d4a89e33b102948576abcdef0123456789fedcba98",
    title: "BLS Employment Situation Release (Nov 2026)",
    source: "bls.gov/news.release/empsit.nr0.htm · Public Domain",
    model: "splitfill-a",
    epoch: 1,
    bytesLabel: "1.5 KB",
    content_hash: "0x3a91f7b0d2c488e9a1b5c7d0f2468ace13579bdf2468ace01928374655647382",
    readers_bucket: "1",
    cache_status: "cold",
    pooled_usdc: "100000",
    standalone_usdc: "100000",
    document: `U.S. Bureau of Labor Statistics — The Employment Situation (USDL-26-1747)\n\nPublic macro releases are read simultaneously by hundreds of financial and research agents immediately upon release. Instead of every agent paying full prefill independently, early readers warm the KV cache once and share subsequent payments back through RebateVault.`,
  },
];

const explorer = (hash: string) => `https://sepolia.basescan.org/tx/${hash}`;
const short = (value: string) =>
  value.length > 20 ? `${value.slice(0, 10)}…${value.slice(-8)}` : value;
const usdc = (units: string) => {
  const amount = units.padStart(7, "0");
  return `${amount.slice(0, -6)}.${amount.slice(-6)}`;
};

export function Market() {
  const toast = useToast();
  const [pools, setPools] = useState<Pool[]>([]);
  const { documents, retry } = useDocuments(pools);
  const [isLocal, setIsLocal] = useState(false);
  const [gatewayState, setGatewayState] = useState<"checking" | "live" | "offline">("checking");
  const [selected, setSelected] = useState("");
  const [previewSelected, setPreviewSelected] = useState(PREVIEW_POOLS[0].pool_id);
  const [quote, setQuote] = useState<Quote>();
  const [quoteError, setQuoteError] = useState("");
  const [quoting, setQuoting] = useState(false);
  const [proof, setProof] = useState<Proof>();
  const [copiedKey, setCopiedKey] = useState("");
  const [ensInput, setEnsInput] = useState("");
  const [ensGateway, setEnsGateway] = useState<EnsGateway>();
  const [ensError, setEnsError] = useState("");
  const [ensChecking, setEnsChecking] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/v1/pools", { cache: "no-store" });
      if (!response.ok) {
        setGatewayState("offline");
        return;
      }
      const data: { pools: Pool[] } = await response.json();
      setPools(data.pools);
      setGatewayState(data.pools.length > 0 ? "live" : "offline");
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
      setGatewayState("offline");
    }
  }, []);

  useEffect(() => {
    let active = true;
    void refresh();
    if (location.hostname === "127.0.0.1" || location.hostname === "localhost") {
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
      setCopiedKey(label);
      toast({ tone: "success", title: `${label} copied`, body: value });
      setTimeout(() => setCopiedKey(""), 1200);
    } catch {
      toast({ tone: "error", title: "Could not copy", body: "Select the text and copy it manually." });
    }
  }

  async function fetchQuote(current: Pool) {
    setQuoting(true);
    setQuoteError("");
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
        setQuoteError(
          response.status === 503
            ? "A payment is pending in this pool. Try again after it settles."
            : "This pool cannot quote a new read right now.",
        );
        return;
      }
      setQuote(await response.json());
    } catch {
      setQuoteError("Could not reach the gateway for a quote.");
    } finally {
      setQuoting(false);
    }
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
      setEnsGateway({ name: normalized, address: profile.address, endpoint: profile.endpoint });
    } catch {
      setEnsError("ENS lookup failed.");
    } finally {
      setEnsChecking(false);
    }
  }

  const livePool = pools.find((item) => item.pool_id === selected);
  const liveDocEntry = livePool ? documents[livePool.pool_id] : undefined;
  const loadedLiveDoc = liveDocEntry && liveDocEntry !== "error" ? liveDocEntry : undefined;

  const previewPool = PREVIEW_POOLS.find((item) => item.pool_id === previewSelected) ?? PREVIEW_POOLS[0];

  const activeTitle = livePool
    ? loadedLiveDoc
      ? documentTitle(loadedLiveDoc.document)
      : `Pool ${livePool.pool_id.slice(0, 12)}…`
    : previewPool.title;
  const activeSource = livePool
    ? `${livePool.model} · Epoch ${livePool.epoch}${livePool.readers_bucket ? ` · ${livePool.readers_bucket} readers` : ""}`
    : previewPool.source;
  const activeHash = loadedLiveDoc?.content_hash ?? livePool?.content_hash ?? previewPool.content_hash;
  const activePoolId = livePool?.pool_id ?? previewPool.pool_id;
  const activeHashOk = livePool ? (loadedLiveDoc ? loadedLiveDoc.hashMatches : true) : true;
  const activeBody = livePool
    ? loadedLiveDoc?.document ?? "Loading public document text from gateway…"
    : previewPool.document;

  const pooledUnits = quote ? quote.prefix_price : previewPool.pooled_usdc;
  const standaloneUnits = quote ? quote.standalone_prefix_price : previewPool.standalone_usdc;
  // A live pool shows no price until a real quote arrives. The sample numbers belong to the preview only.
  const awaitingQuote = Boolean(livePool) && !quote;
  const savingsPct =
    !awaitingQuote && BigInt(standaloneUnits) > 0n && BigInt(pooledUnits) < BigInt(standaloneUnits)
      ? Number(((BigInt(standaloneUnits) - BigInt(pooledUnits)) * 100n) / BigInt(standaloneUnits))
      : 0;

  return (
    <div className="sf-market-shell">
      <div className="sf-market-topbar">
        <div>
          <h1 className="sf-market-title">Shared Document Market</h1>
          <p className="sf-market-sub">
            Verify the canonical document hash in your browser, compare pooled vs standalone prefill, and settle over x402.
          </p>
        </div>

        <div className="sf-market-status-bar">
          <span className={`sf-pill ${gatewayState === "live" ? "sf-pill-accent" : "sf-pill-warn"}`}>
            <span className={`sf-dot${gatewayState === "live" ? "" : " warn"}`} aria-hidden="true" />
            <span>
              {gatewayState === "live"
                ? `${isLocal ? "Local Anvil" : "Live Gateway"} · ${pools.length} ${pools.length === 1 ? "pool" : "pools"}`
                : gatewayState === "checking"
                  ? "Checking gateway…"
                  : "Gateway offline · Fixture preview"}
            </span>
          </span>
          <button type="button" className="sf-copy-btn" onClick={() => void refresh()}>
            Refresh
          </button>
          <a
            href="https://docs.base.org/get-started/get-funds"
            target="_blank"
            rel="noreferrer"
            className="sf-copy-btn"
          >
            Get test USDC ↗
          </a>
        </div>
      </div>

      {/* Pool Selector Cards */}
      <div className="sf-pool-cards" role="tablist" aria-label="Available document pools">
        {livePool
          ? pools.map((item) => {
              const doc = documents[item.pool_id];
              const title =
                doc && doc !== "error" ? documentTitle(doc.document) : `${item.model} · ${item.pool_id.slice(0, 12)}…`;
              const isSelected = item.pool_id === selected;
              return (
                <button
                  key={item.pool_id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`sf-pool-tab${isSelected ? " active" : ""}`}
                  onClick={() => {
                    setSelected(item.pool_id);
                    setQuote(undefined);
                    setQuoteError("");
                    void fetchQuote(item);
                  }}
                >
                  <div className="sf-pool-tab-title truncate">{title}</div>
                  {item.published_by && <div className="sf-pool-tab-meta"><span className="sf-pill sf-pill-warn">Unreviewed</span></div>}
                  <div className="sf-pool-tab-meta">
                    <span>
                      {item.model} · Ep {item.epoch}
                    </span>
                    <span className={`sf-pill ${item.cache_status === "warm" ? "sf-pill-accent" : ""}`}>
                      {item.cache_status ?? "active"} · {item.readers_bucket ?? "0"} readers
                    </span>
                  </div>
                </button>
              );
            })
          : PREVIEW_POOLS.map((item) => {
              const isSelected = item.pool_id === previewSelected;
              return (
                <button
                  key={item.pool_id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`sf-pool-tab${isSelected ? " active" : ""}`}
                  onClick={() => setPreviewSelected(item.pool_id)}
                >
                  <div className="sf-pool-tab-title truncate">{item.title}</div>
                  <div className="sf-pool-tab-meta">
                    <span>{usdc(item.pooled_usdc)} USDC</span>
                    <span className={`sf-pill ${item.cache_status === "warm" ? "sf-pill-accent" : ""}`}>
                      {item.cache_status} · {item.readers_bucket} readers
                    </span>
                  </div>
                </button>
              );
            })}
      </div>

      {/* Desktop 2-Column Workspace */}
      <section className="sf-market-grid">
        {/* Left: Document Inspector */}
        <article className="sf-doc-panel">
          <header className="sf-doc-header">
            <div className="sf-doc-title-row">
              <h2 className="sf-doc-title">{activeTitle}</h2>
              <span className={`sf-pill ${activeHashOk ? "sf-pill-accent" : "sf-pill-warn"}`}>
                {livePool ? (activeHashOk ? "Keccak hash verified" : "Hash mismatch") : "Fixture sample"}
              </span>
            </div>
            {livePool?.published_by && <PublishedBy publisher={livePool.published_by} />}

            <div className="sf-doc-meta-row">
              <span style={{ color: "var(--muted)" }}>{activeSource}</span>
              {loadedLiveDoc && (
                <span style={{ color: "var(--subtle)" }}>{loadedLiveDoc.bytes.toLocaleString()} bytes</span>
              )}
            </div>

            <div className="sf-doc-meta-row">
              <div className="sf-doc-hash-group">
                <span style={{ color: "var(--subtle)" }}>Hash:</span>
                <code style={{ color: "var(--ink)" }} title={activeHash}>
                  {short(activeHash)}
                </code>
                <button
                  type="button"
                  className="sf-copy-btn"
                  onClick={() => void copy("Content hash", activeHash)}
                >
                  {copiedKey === "Content hash" ? "Copied" : "Copy"}
                </button>
              </div>
              <div className="sf-doc-hash-group">
                <span style={{ color: "var(--subtle)" }}>Pool:</span>
                <code style={{ color: "var(--ink)" }} title={activePoolId}>
                  {short(activePoolId)}
                </code>
                <button
                  type="button"
                  className="sf-copy-btn"
                  onClick={() => void copy("Pool ID", activePoolId)}
                >
                  {copiedKey === "Pool ID" ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
          </header>

          {livePool && liveDocEntry === "error" ? (
            <div className="notice" role="status">
              <p>The gateway did not return this document&apos;s text.</p>
              <div className="notice-actions">
                <button type="button" className="sf-btn sf-btn-sm" onClick={() => void retry(livePool)}>
                  Retry document fetch
                </button>
              </div>
            </div>
          ) : (
            <div className="doc-scroll" tabIndex={0} role="region" aria-label="Document text preview">
              {activeBody}
            </div>
          )}

          <p className="sf-doc-note">
            Public context only. The gateway injects this verified text as the shared KV-cache prefix before your
            private question.
          </p>
        </article>

        {/* Right: Purchase & Settlement Console */}
        <article className="sf-purchase-panel">
          <div className="sf-quote-compare">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px" }}>
              <span className="sf-label-sm">
                {livePool ? "Live pool quote" : "Sample pool quote (preview)"}
              </span>
              {livePool && (
                <button
                  type="button"
                  className="sf-copy-btn"
                  disabled={quoting}
                  onClick={() => void fetchQuote(livePool)}
                >
                  {quoting ? "Checking…" : "Check price"}
                </button>
              )}
            </div>

            <div className="sf-quote-boxes">
              <div className="sf-quote-box pooled">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                  <span className="sf-mono-sm" style={{ color: "var(--muted)" }}>
                    Your pooled price
                  </span>
                  {savingsPct > 0 && <span className="sf-pill sf-pill-accent">Save {savingsPct}%</span>}
                </div>
                <strong>{awaitingQuote ? "—" : usdc(pooledUnits)}</strong>
                <small>test USDC · x402 exact</small>
              </div>

              <div className="sf-quote-box solo">
                <span className="sf-mono-sm" style={{ color: "var(--muted)" }}>
                  Standalone prefill
                </span>
                <strong>{awaitingQuote ? "—" : usdc(standaloneUnits)}</strong>
                <small>test USDC · isolated read</small>
              </div>
            </div>
            {awaitingQuote && !quoteError && (
              <p className="sf-hint">Press Check price for this pool's live quote. Nothing is charged.</p>
            )}

            {quoteError && <p className="sf-status-warn">{quoteError}</p>}
            {quote && (
              <p className="sf-hint">
                Epoch {quote.epoch} · Cache {quote.cache_status} · Expires{" "}
                {new Date(quote.quote_expires_at * 1000).toLocaleTimeString()}
              </p>
            )}
          </div>

          <div className="sf-section-pad">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
              <label htmlFor="gateway-ens-name" className="sf-label-sm">
                Verify gateway ENS (Sepolia)
              </label>
              <button
                type="button"
                className="sf-copy-btn"
                disabled={ensChecking}
                onClick={() => {
                  setEnsInput("splitfill.eth");
                  void verifyEnsGateway("splitfill.eth");
                }}
              >
                Use splitfill.eth
              </button>
            </div>
            <form
              className="sf-inline-row"
              onSubmit={(event) => {
                event.preventDefault();
                void verifyEnsGateway();
              }}
            >
              <input
                id="gateway-ens-name"
                className="sf-input"
                style={{ flex: 1, minWidth: "160px" }}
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
              <button type="submit" className="sf-btn sf-btn-sm" disabled={ensChecking || !ensInput.trim()}>
                {ensChecking ? "Resolving…" : "Resolve ENS"}
              </button>
            </form>
            {ensError && <p className="sf-status-warn">{ensError}</p>}
            {ensGateway && (
              <div className="wallet-box" role="status">
                <div className="wallet-top">
                  <div className="wallet-meta">
                    <span className="sf-pill sf-pill-accent">Verified payTo</span>
                    <strong>{ensGateway.name}</strong>
                  </div>
                  <button
                    type="button"
                    className="sf-copy-btn"
                    onClick={() => {
                      setEnsGateway(undefined);
                      setEnsError("");
                    }}
                  >
                    Clear lock
                  </button>
                </div>
                <p className="sf-hint">
                  Locked to{" "}
                  <a href={sepoliaScan.address(ensGateway.address)} target="_blank" rel="noreferrer">
                    {short(ensGateway.address)} ↗
                  </a>
                </p>
              </div>
            )}
          </div>

          <div className="sf-section-pad">
            {livePool ? (
              <ReadPurchase pool={livePool} verifiedPayTo={ensGateway?.address} />
            ) : (
              <div className="purchase-section">
                <div className="purchase-section-head">
                  <h3>x402 Checkout Preview</h3>
                  <p>
                    No live gateway is connected to this static build. Start the local stack with{" "}
                    <code>just market-local</code> to quote, sign EIP-3009 authorizations, and claim rebates.
                  </p>
                </div>
                <X402Steps offer={false} purchase={false} result={false} busy={false} />
                <div className="purchase-form-actions">
                  <Link className="sf-btn sf-btn-primary" href="/pool/">
                    Replay 30-reader run
                  </Link>
                  <Link className="sf-btn" href="/docs/">
                    Run locally / SDK docs
                  </Link>
                </div>
              </div>
            )}
          </div>

          {!isLocal && proof && (
            <div className="sf-section-pad">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                <span className="sf-label-sm">Verified Base Sepolia pilot receipts</span>
                <span className="sf-pill sf-pill-accent">Onchain evidence</span>
              </div>
              <dl className="market-facts">
                {proof.reads.map((read, index) => (
                  <div key={read.transfer}>
                    <dt>
                      Read {index + 1} · {usdc(read.paid)} USDC
                    </dt>
                    <dd>
                      <a href={explorer(read.transfer)} target="_blank" rel="noreferrer">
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
                  <dt>Rebate claimed · {usdc(proof.received_units)} USDC</dt>
                  <dd>
                    <a href={explorer(proof.claim)} target="_blank" rel="noreferrer">
                      Claim transaction ↗
                    </a>
                  </dd>
                </div>
              </dl>
            </div>
          )}
        </article>
      </section>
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
