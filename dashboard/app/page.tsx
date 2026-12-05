import Link from "next/link";
import { PoolCurve } from "./curve";
import { LiveStats } from "./live-stats";
import { RecentReads } from "./recent-reads-feed";
import latency from "../public/latency.json";

const workedRows = [
  { reader: "Reader 1 (founder)", paid: "0.100000", rebate: "0.075000", net: "0.025000" },
  { reader: "Reader 2", paid: "0.050000", rebate: "0.025000", net: "0.025000" },
  { reader: "Reader 3", paid: "0.033334", rebate: "0.008333", net: "0.025001" },
  { reader: "Reader 4", paid: "0.025000", rebate: "0.000000", net: "0.025000" },
];

const guarantees = [
  {
    tag: "KV LAYER",
    tone: "sf-pill-accent",
    title: "vLLM Prefix Caching + Pool Salt",
    body: "The gateway injects the verified public document prefix, appends a per-read suffix reference so private questions never collide, overwrites cache_salt, and strips client kv_transfer_params.",
  },
  {
    tag: "SETTLEMENT",
    tone: "sf-pill-amber",
    title: "x402 HTTP 402 Micropayments",
    body: "Agents pay per inference read with EIP-3009 USDC authorizations on Base Sepolia. No API keys or accounts required, with SQLite pending-read recovery if a facilitator drops a response.",
  },
  {
    tag: "IDENTITY",
    tone: "sf-pill-accent",
    title: "ENSv2 Policy & Subname Consents",
    body: "The SDK resolves splitfill.eth on Sepolia and refuses any 402 quote whose payTo mismatches ENS. Reader subnames own their keys and sign verifiable ENSIP-28 consents.",
  },
  {
    tag: "VERIFICATION",
    tone: "sf-pill-amber",
    title: "TTFT Auditing & Residency Rent",
    body: "Paired cold/warm latency probes verify claimed cache hits statistically, while an EIP-1559 style fee sampler prices GPU KV-cache occupancy against a 70% target.",
  },
];

const sdkPreview = `from splitfill import Client, ReadRequest
from splitfill.identity import EnsResolver, policy_for

resolver = EnsResolver.from_rpc("https://ethereum-sepolia-rpc.publicnode.com")
gateway = resolver.resolve_gateway("splitfill.eth")
policy = policy_for(gateway, chain_id=84532, asset=USDC, max_amount=100_000)

with Client(gateway.endpoint) as client:
    pool = client.pools(model="splitfill-a")[0]
    quote = client.quote(ReadRequest(pool_id=pool.pool_id, model=pool.model, question="..."))
    signed = client.sign(quote, policy, READER_KEY)
    answer, receipt = client.submit(signed)`;

export default function Home() {
  const m = latency.cases[1];
  const speedup = (m.isolated.p50 / m.warm.p50).toFixed(1);
  const warmPct = Math.max(Math.round((m.warm.p50 / m.isolated.p50) * 100), 4);

  return (
    <main id="main" className="sf-landing">
      {/* 1. Viewport-Fitted Above-the-Fold Hero */}
      <section className="sf-hero-section">
        <div className="sf-inner sf-hero">
          <div className="sf-hero-left">
            <span className="sf-pill sf-pill-amber" style={{ alignSelf: "flex-start" }}>
              <span className="sf-dot warn" aria-hidden="true" />
              Base Sepolia · Ethereum Sepolia ENS · x402 v2
            </span>

            <h1 className="sf-hero-h1">
              Split the cost of <span className="sf-hero-accent">shared inference.</span>
            </h1>

            <p className="sf-hero-sub">
              When autonomous agents query the same public document, only the first pays to warm the KV cache. Reader n
              pays C/n, and earlier readers claim rebates onchain.
            </p>

            <div className="sf-hero-actions">
              <Link className="sf-btn sf-btn-primary" href="/market/">
                Open Market
              </Link>
              <Link className="sf-btn" href="/docs/">
                Read Agent Docs
              </Link>
            </div>

            <div className="sf-hero-metrics">
              <div className="sf-hero-metric">
                <strong style={{ color: "var(--accent)" }}>{speedup}×</strong>
                <span>warm TTFT speedup (4K tokens)</span>
              </div>
              <div className="sf-hero-metric">
                <strong style={{ color: "var(--accent)" }}>0.003334</strong>
                <span>USDC net at 30 readers (from 0.10)</span>
              </div>
              <div className="sf-hero-metric">
                <strong>99.0%</strong>
                <span>cached prompt token hit rate</span>
              </div>
            </div>
          </div>

          <PoolCurve />
        </div>

        <div className="sf-scroll-cue">
          <a href="#contrast" className="sf-scroll-link">
            <span>See how SplitFill works</span>
            <span aria-hidden="true">↓</span>
          </a>
        </div>
      </section>

      {/* Recent reads, from the vault's events */}
      <section className="sf-band" aria-label="Recent reads">
        <div className="sf-inner">
          <RecentReads />
        </div>
      </section>

      {/* 2. Problem vs Solution Contrast Band */}
      <section id="contrast" className="sf-band tinted" aria-labelledby="contrast-h">
        <div className="sf-inner">
          <div className="sf-band-head">
            <span className="sf-eyebrow-k">01 / WHY SPLITFILL EXISTS</span>
            <h2 id="contrast-h" className="sf-band-h2">
              Stop paying to prefill the exact same public document from scratch.
            </h2>
            <p className="sf-band-sub">
              LLM providers isolate prompt caches per account to prevent cross-user timing leaks. For public filings,
              papers, and specs, isolation wastes GPU compute and latency on every single reader.
            </p>
          </div>

          <div className="sf-contrast-grid">
            <article className="sf-contrast-card amber">
              <div className="sf-contrast-head">
                <h3>Isolated caches today</h3>
                <span className="sf-pill sf-pill-amber">4× cold prefill</span>
              </div>
              <div className="sf-trace-list">
                {["Agent 1", "Agent 2", "Agent 3", "Agent 4"].map((agent) => (
                  <div key={agent} className="sf-trace-row">
                    <span>{agent}</span>
                    <div className="sf-trace-bar-track">
                      <span className="sf-trace-bar-fill cold" style={{ width: "100%" }} />
                    </div>
                    <span className="sf-trace-val" style={{ color: "var(--amber)" }}>0.1000 USDC · 696 ms</span>
                  </div>
                ))}
              </div>
              <div className="sf-contrast-foot">
                <span style={{ color: "var(--muted)" }}>Total spent across 4 agents</span>
                <strong style={{ color: "var(--amber)" }}>0.400000 USDC</strong>
              </div>
            </article>

            <article className="sf-contrast-card emerald">
              <div className="sf-contrast-head">
                <h3>Pooled with SplitFill</h3>
                <span className="sf-pill sf-pill-accent">1× cold + 3× warm</span>
              </div>
              <div className="sf-trace-list">
                <div className="sf-trace-row">
                  <span>Agent 1</span>
                  <div className="sf-trace-bar-track">
                    <span className="sf-trace-bar-fill cold" style={{ width: "100%" }} />
                  </div>
                  <span className="sf-trace-val" style={{ color: "var(--accent)" }}>nets 0.0250 · 696 ms</span>
                </div>
                {["Agent 2", "Agent 3", "Agent 4"].map((agent) => (
                  <div key={agent} className="sf-trace-row">
                    <span>{agent}</span>
                    <div className="sf-trace-bar-track">
                      <span className="sf-trace-bar-fill warm" style={{ width: `${warmPct}%` }} />
                    </div>
                    <span className="sf-trace-val" style={{ color: "var(--accent)" }}>0.0250 USDC · 41 ms</span>
                  </div>
                ))}
              </div>
              <div className="sf-contrast-foot">
                <span style={{ color: "var(--muted)" }}>Total spent across 4 agents</span>
                <strong style={{ color: "var(--accent)" }}>0.100000 USDC (−75%)</strong>
              </div>
            </article>
          </div>
        </div>
      </section>

      {/* 3. Mechanism Walkthrough + Worked Settlement Ledger */}
      <section id="mechanism" className="sf-band" aria-labelledby="mech-h">
        <div className="sf-inner">
          <div className="sf-band-head">
            <span className="sf-eyebrow-k">02 / MECHANISM &amp; ACCOUNTING</span>
            <h2 id="mech-h" className="sf-band-h2">
              Three steps from cold prefill to claimable onchain rebates.
            </h2>
            <p className="sf-band-sub">
              Payments round up and rebates round down. The RebateVault is always budget-balanced and never overpays.
            </p>
          </div>

          <div className="sf-mech-grid">
            <div className="sf-step-rows">
              <div className="sf-step-row">
                <span className="sf-step-num">01</span>
                <div>
                  <h3>Founder warms the shared KV cache</h3>
                  <p>
                    The first reader pays C directly to the provider. The gateway derives a pool-scoped{" "}
                    <code>cache_salt</code> so vLLM stores the public prefix blocks once.
                  </p>
                </div>
              </div>

              <div className="sf-step-row">
                <span className="sf-step-num">02</span>
                <div>
                  <h3>Reader n pays ceil(C / n) into RebateVault</h3>
                  <p>
                    Subsequent readers hit the resident KV cache for cheap, fast inference and settle{" "}
                    <code>ceil(C/n)</code> via x402 EIP-3009 USDC.
                  </p>
                </div>
              </div>

              <div className="sf-step-row">
                <span className="sf-step-num">03</span>
                <div>
                  <h3>Earlier readers claim floor(C·(N−i)/(i·N))</h3>
                  <p>
                    Each new payment splits equally across the n − 1 earlier readers. Everyone converges toward C/N, with
                    rounding dust bounded by 2N − 3 atomic units.
                  </p>
                </div>
              </div>
            </div>

            <div className="sf-ledger-card">
              <div className="sf-ledger-head">
                <span className="sf-label-sm" style={{ fontSize: "14px", fontWeight: 600 }}>
                  Worked 4-reader epoch (C = 0.100000 USDC)
                </span>
                <span className="sf-pill sf-pill-accent">Shapley equal split</span>
              </div>
              <table className="sf-ledger-table">
                <thead>
                  <tr>
                    <th>Participant</th>
                    <th>Pays at join</th>
                    <th>Claimable at N=4</th>
                    <th>Final net</th>
                  </tr>
                </thead>
                <tbody>
                  {workedRows.map((row) => (
                    <tr key={row.reader}>
                      <td style={{ color: "var(--ink)" }}>{row.reader}</td>
                      <td style={{ color: "var(--amber)" }}>{row.paid}</td>
                      <td style={{ color: "var(--accent)" }}>{row.rebate}</td>
                      <td style={{ color: "var(--ink)", fontWeight: 600 }}>{row.net}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="sf-ledger-foot">
                <span>Vault inflow: 0.108334 · Claimable: 0.108333 · Dust: 0.000001</span>
                <Link href="/pool/" style={{ color: "var(--accent)" }}>
                  Replay 30-reader run →
                </Link>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 4. Architecture & Live Verification */}
      <section id="architecture" className="sf-band lined" aria-labelledby="arch-h">
        <div className="sf-inner">
          <div className="sf-band-head">
            <span className="sf-eyebrow-k">03 / PROTOCOL GUARANTEES</span>
            <h2 id="arch-h" className="sf-band-h2">
              Engineered for untrusted agents and verifiable settlement.
            </h2>
            <p className="sf-band-sub">
              Shared inference only works when private follow-ups stay isolated, providers cannot fake misses, and
              agents verify where payments go before signing.
            </p>
          </div>

          <div className="sf-bento-grid">
            {guarantees.map((item) => (
              <article key={item.title} className="sf-bento-card">
                <span className={`sf-pill ${item.tone}`} style={{ alignSelf: "flex-start" }}>
                  {item.tag}
                </span>
                <h3>{item.title}</h3>
                <p>{item.body}</p>
              </article>
            ))}
          </div>

          <LiveStats />
        </div>
      </section>

      {/* 5. Measured Latency + Python SDK Quickstart */}
      <section id="benchmarks" className="sf-band tinted" aria-labelledby="bench-h">
        <div className="sf-inner">
          <div className="sf-band-head">
            <span className="sf-eyebrow-k">04 / MEASURED PERFORMANCE &amp; SDK</span>
            <h2 id="bench-h" className="sf-band-h2">
              Real prefix-cache speedups, ten lines to integrate.
            </h2>
            <p className="sf-band-sub">
              Benchmarked on {m.tokens.toLocaleString()}-token prompts using {latency.engine} ({latency.chip}), paired
              with an OpenAI-compatible Python SDK and x402 policy enforcement.
            </p>
          </div>

          <div className="sf-bench-grid">
            <article className="sf-bench-card">
              <div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "20px" }}>
                  <h3 style={{ fontFamily: "var(--font-display)", fontSize: "19px", fontWeight: 600 }}>
                    Time to first token ({m.tokens.toLocaleString()} tokens)
                  </h3>
                  <span className="sf-pill sf-pill-accent">{speedup}× faster</span>
                </div>

                <div className="sf-bench-bars">
                  <div className="sf-bench-row">
                    <div className="sf-bench-row-top">
                      <span style={{ color: "var(--muted)" }}>Isolated cold cache (p50)</span>
                      <span style={{ color: "var(--amber)", fontWeight: 600 }}>{m.isolated.p50.toFixed(1)} ms</span>
                    </div>
                    <div className="sf-bench-track">
                      <span style={{ display: "block", width: "100%", height: "100%", background: "var(--amber)" }} />
                    </div>
                  </div>

                  <div className="sf-bench-row">
                    <div className="sf-bench-row-top">
                      <span style={{ color: "var(--muted)" }}>Warm pooled cache (p50)</span>
                      <span style={{ color: "var(--accent)", fontWeight: 600 }}>{m.warm.p50.toFixed(1)} ms</span>
                    </div>
                    <div className="sf-bench-track">
                      <span
                        style={{
                          display: "block",
                          width: `${warmPct}%`,
                          height: "100%",
                          background: "var(--accent)",
                        }}
                      />
                    </div>
                  </div>
                </div>

                <div className="sf-bench-kpis">
                  <div className="sf-bench-kpi">
                    <span className="sf-mono-sm" style={{ color: "var(--subtle)" }}>Prompt prefix</span>
                    <strong>{m.tokens.toLocaleString()} tok</strong>
                  </div>
                  <div className="sf-bench-kpi">
                    <span className="sf-mono-sm" style={{ color: "var(--subtle)" }}>Prefix hit rate</span>
                    <strong style={{ color: "var(--accent)" }}>99.0%</strong>
                  </div>
                  <div className="sf-bench-kpi">
                    <span className="sf-mono-sm" style={{ color: "var(--subtle)" }}>Latency saved</span>
                    <strong style={{ color: "var(--accent)" }}>{(m.isolated.p50 - m.warm.p50).toFixed(1)} ms</strong>
                  </div>
                </div>
              </div>

              <div className="sf-bench-foot">
                <span className="sf-mono-sm" style={{ color: "var(--muted)" }}>
                  30 matched pairs · NVIDIA H100 vLLM
                </span>
                <Link href="/pool/#latency" className="sf-mono-sm" style={{ color: "var(--accent)" }}>
                  Full latency breakdown →
                </Link>
              </div>
            </article>

            <div className="sf-code-card">
              <div className="sf-code-top">
                <span>sdk/python · ENS-verified x402 read</span>
                <Link href="/docs/" style={{ color: "var(--accent)" }}>
                  Full docs →
                </Link>
              </div>
              <pre className="sf-code-pre">
                <code>{sdkPreview}</code>
              </pre>
            </div>
          </div>
        </div>
      </section>

      {/* 6. Final CTA Band */}
      <section className="sf-cta-band" aria-labelledby="cta-h">
        <div className="sf-inner sf-cta-inner">
          <span className="sf-pill sf-pill-accent">Ready on Base Sepolia &amp; Ethereum Sepolia</span>
          <h2 id="cta-h" className="sf-cta-title">
            Share the prefill. Split the bill.
          </h2>
          <p className="sf-band-sub" style={{ maxWidth: "52ch" }}>
            Inspect canonical documents in the market, claim a wallet-owned .splitfill.eth subname, or explore the
            recorded 30-reader run.
          </p>
          <div className="sf-hero-actions" style={{ justifyContent: "center" }}>
            <Link className="sf-btn sf-btn-primary" href="/market/">
              Open Market
            </Link>
            <Link className="sf-btn" href="/claim/">
              Claim Agent Name
            </Link>
          </div>
        </div>
      </section>
    </main>
  );
}
