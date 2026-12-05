"use client";

import { useCallback, useEffect, useState } from "react";
import { usdc } from "./pricing";
import { ago, fetchRecentReads, type Read } from "./recent-reads";

type State =
  | { phase: "loading" }
  | { phase: "error" }
  | { phase: "ready"; reads: Read[]; hours: number };

const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;

/** Real reads from the vault's events. Every row links to its transaction. */
export function RecentReads() {
  const [state, setState] = useState<State>({ phase: "loading" });

  const load = useCallback(async () => {
    setState({ phase: "loading" });
    try {
      const { reads, scannedBlocks } = await fetchRecentReads(fetch.bind(globalThis) as never);
      // Base Sepolia makes about 5 blocks a second.
      setState({ phase: "ready", reads, hours: Math.round(scannedBlocks / 5 / 3600) });
    } catch {
      setState({ phase: "error" });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const now = Math.floor(Date.now() / 1000);

  return (
    <div className="sf-feed" aria-live="polite">
      <div className="sf-feed-head">
        <div>
          <span className="sf-pill sf-pill-accent">Live from Base Sepolia</span>
          <h2 className="sf-feed-title">Recent reads, straight from the vault</h2>
        </div>
        <button type="button" className="sf-copy-btn" onClick={() => void load()}>
          Refresh
        </button>
      </div>

      {state.phase === "loading" && (
        <div className="sf-feed-list" aria-label="Loading recent reads">
          {[0, 1, 2].map((row) => (
            <div key={row} className="skeleton" style={{ height: 40 }} />
          ))}
        </div>
      )}
      {state.phase === "error" && (
        <p className="sf-feed-empty">Base Sepolia RPC unreachable right now. Refresh to retry.</p>
      )}
      {state.phase === "ready" && state.reads.length === 0 && (
        <p className="sf-feed-empty">
          No reads in the last {state.hours} hours. The earlier ones are linked under Verified Base Sepolia pilot
          receipts on the market page.
        </p>
      )}
      {state.phase === "ready" && state.reads.length > 0 && (
        <>
          <ul className="sf-feed-list">
            {state.reads.map((read) => (
              <li key={`${read.tx}-${read.index}`} className="sf-feed-row">
                <span className="sf-feed-time">{read.time ? ago(now - read.time) : `block ${read.block}`}</span>
                <span className="sf-feed-who" title={read.reader}>
                  {short(read.reader)}
                </span>
                <span className="sf-pill">{read.index === 1 ? "founder" : `reader ${read.index}`}</span>
                <span className="sf-feed-amount">{usdc(read.paid)} USDC</span>
                <span className="sf-feed-pool" title={read.poolId}>
                  pool {short(read.poolId)}
                </span>
                <a
                  className="sf-feed-tx"
                  href={`https://sepolia.basescan.org/tx/${read.tx}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  tx ↗
                </a>
              </li>
            ))}
          </ul>
          <p className="sf-feed-note">
            Read from the vault's ReadRecorded events over the last ~{state.hours} hours. Test USDC, no value.
          </p>
        </>
      )}
    </div>
  );
}
