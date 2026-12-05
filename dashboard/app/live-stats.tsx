"use client";

import { useEffect, useState } from "react";
import latency from "../public/latency.json";
import { createEnsClient, readFleet, type ReaderStatus } from "./ens";
import { poolState, usdc } from "./pricing";

type Fleet = { phase: "loading" } | { phase: "error" } | { phase: "ready"; readers: ReaderStatus[] };

export function LiveStats() {
  const [fleet, setFleet] = useState<Fleet>({ phase: "loading" });

  useEffect(() => {
    let active = true;
    readFleet(createEnsClient(), "splitfill.eth")
      .then((readers) => active && setFleet({ phase: "ready", readers }))
      .catch(() => active && setFleet({ phase: "error" }));
    return () => {
      active = false;
    };
  }, []);

  const measured = latency.cases[1];
  const gain = measured.isolated.p50 / measured.warm.p50;
  const first = poolState(100_000n, 30).net[0];
  const verified = fleet.phase === "ready" ? fleet.readers.filter((r) => r.verified).length : 0;
  const total = fleet.phase === "ready" ? fleet.readers.length : 0;

  return (
    <div className="sf-stats-grid" role="list">
      <div className="sf-stat-card" role="listitem">
        <span className="sf-pill sf-pill-accent">Live from Sepolia</span>
        {fleet.phase === "loading" && <div className="skeleton" aria-label="Loading ENS readers" />}
        {fleet.phase === "error" && (
          <>
            <strong>–</strong>
            <p>Sepolia RPC unreachable right now. Open Agents to retry.</p>
          </>
        )}
        {fleet.phase === "ready" && (
          <>
            <strong>
              {verified}
              <small> / {total}</small>
            </strong>
            <p>reader agents with browser-verified ENSIP-28 consent</p>
          </>
        )}
      </div>

      <div className="sf-stat-card" role="listitem">
        <span className="sf-pill">Measured benchmark</span>
        <strong>{gain.toFixed(1)}×</strong>
        <p>faster TTFT with warm pooled KV cache ({measured.warm.p50.toFixed(1)} ms vs {measured.isolated.p50.toFixed(1)} ms)</p>
      </div>

      <div className="sf-stat-card" role="listitem">
        <span className="sf-pill">Contract math</span>
        <strong>{usdc(first)}</strong>
        <p>final net test USDC for reader 1 of 30 on a 0.100000 pool</p>
      </div>

      <div className="sf-stat-card" role="listitem">
        <span className="sf-pill sf-pill-accent">Verified source</span>
        <strong>2</strong>
        <p>
          contracts on Base Sepolia,{" "}
          <a
            href="https://repo.sourcify.dev/84532/0xA30d72E7752ff6374788Ab6ebf1247591F811a71"
            target="_blank"
            rel="noreferrer"
          >
            exact match on Sourcify ↗
          </a>
        </p>
      </div>
    </div>
  );
}
