"use client";

import { useCallback, useEffect, useState } from "react";
import latency from "../../public/latency.json";
import { rebate as rebateOf, usdc } from "../pricing";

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

export default function PoolPage() {
  const [demo, setDemo] = useState<Demo>();
  const [error, setError] = useState(false);
  const [position, setPosition] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [filter, setFilter] = useState<Cohort | "all">("all");
  const [caseIndex, setCaseIndex] = useState(1);
  const [metric, setMetric] = useState<"p50" | "p95">("p50");

  const load = useCallback(async () => {
    setError(false);
    try {
      const response = await fetch("/demo.json", { cache: "no-store" });
      if (!response.ok) throw new Error("Demo receipts unavailable");
      setDemo(await response.json());
    } catch {
      setError(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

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

  // Where the payment of read `index` went: the rebate each earlier reader gained from it.
  const prefill = first ? BigInt(first.paid) : 0n;
  const gains =
    first && index >= 2
      ? Array.from({ length: index - 1 }, (_, j) => ({
          reader: j + 1,
          gain: rebateOf(prefill, j + 1, index) - rebateOf(prefill, j + 1, index - 1),
        })).reverse()
      : [];
  const split = gains.reduce((sum, g) => sum + g.gain, 0n);
  const biggest = gains.reduce((m, g) => (g.gain > m ? g.gain : m), 1n);
  const lastPaid = latest ? BigInt(latest.paid) : 0n;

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

      <main className="wrap page" id="overview">
        <div className="page-head">
          <p className="eyebrow">
            <b>Pool</b> recorded run
          </p>
          <h1>One prefill, thirty readers.</h1>
          <p>
            Replay a recorded run and watch each later reader pay less while
            earlier readers get rebates. This is a recording, not a live pool.
          </p>
        </div>

        {error && (
          <div className="notice" role="status">
            <strong>The recorded run could not be loaded.</strong>
            <p>Check your connection, then try again.</p>
            <button type="button" className="btn" onClick={() => void load()}>
              Try again
            </button>
          </div>
        )}
        {!demo && !error && (
          <div className="agent-grid" role="status" aria-busy="true" aria-label="Loading the recorded run">
            {[0, 1, 2].map((i) => (
              <div key={i} className="agent-card skeleton-card">
                <div className="skeleton" />
                <div className="skeleton short" />
              </div>
            ))}
          </div>
        )}
        {demo && (
          <>
            <div className="stats pool-stats" role="list">
              <div className="stat" role="listitem">
                <span className="chip">recorded</span>
                <strong>{latest ? money(latest.founderNet) : "–"}</strong>
                <p>what the first reader ends up paying, from {first ? money(first.paid) : "–"} test USDC</p>
              </div>
              <div className="stat" role="listitem">
                <span className="chip">recorded</span>
                <strong>
                  {index}
                  <small> / {demo.target}</small>
                </strong>
                <p>reads settled so far in the replay</p>
              </div>
              <div className="stat" role="listitem">
                <span className="chip">recorded</span>
                <strong>{cached}</strong>
                <p>reads that reused cached tokens</p>
              </div>
              <div className="stat" role="listitem">
                <span className="chip">recorded</span>
                <strong>{rows.filter((row) => row.cohort === "urgent").length}</strong>
                <p>urgent reads, queued ahead of batch reads</p>
              </div>
            </div>
          </>
        )}
        {demo && (<>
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

        <section className="card waterfall" aria-labelledby="waterfall-title">
          <div className="section-head">
            <div>
              <h2 id="waterfall-title">Where read {index || "–"} went</h2>
              <p>
                {index >= 2
                  ? `Read ${index} paid ${usdc(lastPaid)}. It was split among the ${index - 1} earlier ${index - 1 === 1 ? "reader" : "readers"}${index >= 3 ? ", and every one of them gets the same slice, C/(k×(k−1))" : ""}. ${usdc(lastPaid - split)} stayed in the vault as rounding dust.`
                  : index === 1
                    ? "The first read pays for the prefill, so there is nothing to split yet. Move the slider to see how later reads are shared."
                    : "Move the slider to a settled read to see how its payment was split."}
              </p>
            </div>
            <span className="chip">recorded, from the contract math</span>
          </div>
          {gains.length > 0 && (
            <ol className="gain-list" tabIndex={0} aria-label={`How read ${index} was split`}>
              {gains.map((g) => (
                <li key={g.reader}>
                  <span className="who">Reader {g.reader}</span>
                  <span className="bar-wrap" aria-hidden="true">
                    <span className="bar-fill" style={{ width: `${Number((g.gain * 1000n) / biggest) / 10}%` }} />
                  </span>
                  <span className="amt">+{usdc(g.gain)}</span>
                </li>
              ))}
            </ol>
          )}
        </section>
        </>)}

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
        <section className="card" id="rent" aria-labelledby="rent-title">
          <div className="section-head">
            <div>
              <h2 id="rent-title">Rent</h2>
              <p>
                Rent needs the vLLM KV event stream, which a hosted endpoint
                such as Modal does not expose. It is off in this deployment, so
                there is nothing to chart. The recorded run above shows
                settlement only.
              </p>
            </div>
            <span className="chip">not running</span>
          </div>
        </section>
        <section
          className="card settlement"
          id="settlement"
          aria-labelledby="settlement-title"
        >
          <div className="section-head">
            <div>
              <h2 id="settlement-title">Earlier Base Sepolia pilot</h2>
              <p>
                Two real x402 reads with simulated inference, on the previous
                deployment. Those contracts are read-only evidence now.
              </p>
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
