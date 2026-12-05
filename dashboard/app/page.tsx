"use client";

import { useEffect, useState } from "react";
import latency from "../public/latency.json";
import { EnsPanel } from "./ens-panel";
import { Market } from "./market";

type Cohort = "urgent" | "batch";
type Receipt = {
  index: number;
  arrival: number;
  cohort: Cohort;
  paid: number;
  founderNet: number;
  cachedTokens: number;
  question: string;
  transaction: string;
  verifiedName?: string;
};
type Demo = {
  network: string;
  inference: string;
  pool: string;
  target: number;
  receipts: Receipt[];
};

const money = (amount: number) => (amount / 1_000_000).toFixed(6);
const number = new Intl.NumberFormat("en-US");
const claim =
  "https://sepolia.basescan.org/tx/0xd861fe2bfa54636a24865d441f57b0b7d3958881e60e299ab8f2131f2c57cfa7";

export default function Page() {
  const [demo, setDemo] = useState<Demo>();
  const [error, setError] = useState(false);
  const [position, setPosition] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [filter, setFilter] = useState<Cohort | "all">("all");
  const [caseIndex, setCaseIndex] = useState(1);
  const [metric, setMetric] = useState<"p50" | "p95">("p50");

  useEffect(() => {
    let active = true;
    async function refresh() {
      try {
        const response = await fetch("/demo.json", { cache: "no-store" });
        if (!response.ok) throw new Error("Demo receipts unavailable");
        const data: Demo = await response.json();
        if (active) {
          setDemo(data);
          setError(false);
        }
      } catch {
        if (active) setError(true);
      }
    }
    void refresh();
    const timer = setInterval(refresh, 2500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  const total = demo?.receipts.length ?? 0;
  const index = Math.min(position ?? total, total);
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      if (index >= total) {
        setPlaying(false);
        return;
      }
      setPosition(index + 1);
    }, 280);
    return () => clearInterval(timer);
  }, [playing, index, total]);

  const rows = demo?.receipts.slice(0, index) ?? [];
  const visible = rows
    .filter((row) => filter === "all" || row.cohort === filter)
    .reverse();
  const latest = rows.at(-1);
  const first = rows[0];
  const rebate = latest && first ? first.paid - latest.founderNet : 0;
  const measurement = latency.cases[caseIndex];
  const gain = measurement.isolated[metric] / measurement.warm[metric];
  const cached = rows.filter((row) => row.cachedTokens > 0).length;

  function toggleReplay() {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (index >= total) setPosition(0);
    setPlaying(true);
  }

  return (
    <>
      <header className="top">
        <div className="wrap nav">
          <a className="brand" href="#overview">
            <span className="mark" aria-hidden="true">
              ≋
            </span>
            SplitFill
          </a>
          <nav aria-label="Dashboard">
            <a href="#market">Market</a>
            <a href="#ens">ENS</a>
            <a href="#receipts">Receipts</a>
            <a href="#latency">Latency</a>
          </nav>
          <span className="network">
            <span />
            {demo ? `Demo · ${demo.network}` : "Local demo"}
          </span>
        </div>
      </header>

      <main className="wrap" id="overview">
        <section className="intro">
          <div>
            <h1>SplitFill Market</h1>
            <p>Share the cost of running AI on public documents.</p>
            <div className="mechanism-strip" aria-label="How SplitFill works">
              <span>1. Founder funds one prefill</span>
              <span>2. Later readers pay C/n and share KV</span>
              <span>3. ENS names verify gateway &amp; agents</span>
            </div>
          </div>
        </section>

        <Market />

        <EnsPanel />
        <h2 className="replay-heading">30-reader demo replay</h2>
        <div className="summary">
          <section className="founder card" aria-labelledby="founder">
            <div className="founder-top">
              <h2 id="founder">First reader’s cost after rebates</h2>
              <span>TEST USDC</span>
            </div>
            <div className="price">
              {latest ? money(latest.founderNet) : "—"}
            </div>
            <p>
              {latest
                ? `Originally ${money(first.paid)} · ${money(rebate)} rebate available`
                : "Waiting for the first paid read"}
            </p>
            <div
              className="history"
              aria-label="Founder net cost by settled read"
            >
              {rows.map((row) => (
                <button
                  type="button"
                  key={row.index}
                  aria-label={`Read ${row.index}: ${money(row.founderNet)} test USDC`}
                  title={`Read ${row.index} · ${money(row.founderNet)} USDC`}
                  className={row.index === index ? "selected" : ""}
                  style={{
                    height: `${(row.founderNet / first.paid) * 100}%`,
                  }}
                  onClick={() => {
                    setPlaying(false);
                    setPosition(row.index);
                  }}
                />
              ))}
            </div>
            <div className="scale">
              <span>FIRST READ</span>
              <span>READ {index || "—"}</span>
            </div>
          </section>
          <section className="card pool" aria-labelledby="pool">
            <h2 id="pool">Demo pool activity</h2>
            <div className="pool-number">
              <strong>{index}</strong>
              <span>/ {demo?.target ?? 30} settled</span>
            </div>
            <progress
              aria-label="Settled reads"
              value={index}
              max={demo?.target ?? 30}
            />
            <dl>
              <div>
                <dt>Reads with cache hits</dt>
                <dd>{cached}</dd>
              </div>
              <div>
                <dt>Urgent reads</dt>
                <dd>{rows.filter((row) => row.cohort === "urgent").length}</dd>
              </div>
            </dl>
            <p className="detail">Anvil settlement · Mock inference</p>
          </section>
        </div>

        <div className="replay" aria-label="Demo playback">
          <button type="button" disabled={!total} onClick={toggleReplay}>
            {playing ? "Pause" : "Replay run"}
          </button>
          <input
            type="range"
            aria-label="Settled read count"
            min={0}
            max={total || 30}
            value={index}
            disabled={!total}
            onChange={(event) => {
              setPlaying(false);
              setPosition(Number(event.target.value));
            }}
          />
          <span>
            {index} / {total}
          </span>
          <button
            className="plain"
            type="button"
            onClick={() => {
              setPosition(null);
              setPlaying(false);
            }}
          >
            Latest
          </button>
        </div>
        {error && (
          <p role="status">Demo receipts are temporarily unavailable.</p>
        )}

        <section
          className="card latency"
          id="latency"
          aria-labelledby="latency-title"
        >
          <div className="section-head">
            <div>
              <h2 id="latency-title">Time to first token</h2>
              <p>
                {latency.engine} · {latency.chip} · {latency.readers} matched
                pairs per prompt length
              </p>
            </div>
            <div className="controls">
              <label>
                Prompt size{" "}
                <select
                  value={caseIndex}
                  onChange={(event) => setCaseIndex(Number(event.target.value))}
                >
                  {latency.cases.map((row, i) => (
                    <option key={row.tokens} value={i}>
                      {number.format(row.tokens)} tokens
                    </option>
                  ))}
                </select>
              </label>
              <div className="segments" aria-label="Latency percentile">
                {(["p50", "p95"] as const).map((value) => (
                  <button
                    key={value}
                    aria-pressed={metric === value}
                    onClick={() => setMetric(value)}
                  >
                    {value.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="metrics">
            <div className="bars">
              <div className="bar-row">
                <span>Isolated cache</span>
                <div className="track">
                  <span className="bar isolated" />
                </div>
                <strong>{measurement.isolated[metric].toFixed(1)} ms</strong>
              </div>
              <div className="bar-row">
                <span>Warm pooled</span>
                <div className="track">
                  <span
                    className="bar warm"
                    style={{ width: `${100 / gain}%` }}
                  />
                </div>
                <strong>{measurement.warm[metric].toFixed(1)} ms</strong>
              </div>
            </div>
            <div className="gain">
              <strong>{gain.toFixed(1)}×</strong>
              <span>lower latency</span>
            </div>
          </div>
        </section>

        <section
          className="card receipts"
          id="receipts"
          aria-labelledby="receipt-title"
        >
          <div className="section-head">
            <div>
              <h2 id="receipt-title">Demo read receipts</h2>
              <p>Urgent requests move ahead in the demo queue.</p>
            </div>
            <div className="segments" aria-label="Filter receipt cohort">
              {(["all", "urgent", "batch"] as const).map((value) => (
                <button
                  key={value}
                  aria-pressed={filter === value}
                  onClick={() => setFilter(value)}
                >
                  {value}
                </button>
              ))}
            </div>
          </div>
          <div
            className="table-wrap"
            tabIndex={0}
            role="region"
            aria-label="Scrollable read receipts"
          >
            <table role="table" aria-label="Demo read receipts">
              <thead>
                <tr role="row">
                  <th role="columnheader">Read</th>
                  <th role="columnheader">Analyst</th>
                  <th role="columnheader">Queue</th>
                  <th role="columnheader">Question</th>
                  <th role="columnheader">Cached tokens</th>
                  <th role="columnheader">Paid · USDC</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => (
                  <tr key={row.index} role="row">
                    <td role="cell" data-label="Read">
                      {row.index}
                    </td>
                    <td role="cell" data-label="Analyst">
                      {row.verifiedName ? (
                        <>
                          <span className="ens-badge">{row.verifiedName}</span>
                          <span className="analyst-id">#{row.arrival}</span>
                        </>
                      ) : (
                        row.arrival
                      )}
                    </td>
                    <td role="cell" data-label="Queue">
                      <span className={`cohort ${row.cohort}`}>
                        {row.cohort}
                      </span>
                    </td>
                    <td role="cell" data-label="Question">
                      {row.question}
                      <code title={row.transaction}>
                        {row.transaction.slice(0, 10)}…
                        {row.transaction.slice(-6)}
                      </code>
                    </td>
                    <td role="cell" data-label="Cached tokens">
                      {row.cachedTokens}
                    </td>
                    <td role="cell" data-label="Paid · USDC">
                      {money(row.paid)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!visible.length && (
              <p className="empty">No settled reads in this view.</p>
            )}
          </div>
        </section>
        <section
          className="card settlement"
          id="settlement"
          aria-labelledby="settlement-title"
        >
          <div className="section-head">
            <div>
              <h2 id="settlement-title">Base Sepolia smoke test</h2>
              <p>Two live x402 reads with simulated inference.</p>
            </div>
            <a
              className="proof-link"
              target="_blank"
              rel="noreferrer"
              href={claim}
            >
              View claim transaction ↗
            </a>
          </div>
          <dl>
            <div>
              <dt>First reader paid</dt>
              <dd>0.10 test USDC</dd>
            </div>
            <div>
              <dt>Second reader paid</dt>
              <dd>0.05 test USDC</dd>
            </div>
            <div>
              <dt>First reader claimed</dt>
              <dd>0.05 test USDC</dd>
            </div>
          </dl>
        </section>
      </main>
    </>
  );
}
