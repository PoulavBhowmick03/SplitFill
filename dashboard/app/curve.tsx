"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { payment, poolState, usdc } from "./pricing";

const SLOTS = 30;
const COSTS = [
  { label: "0.05", units: 50_000n },
  { label: "0.10", units: 100_000n },
  { label: "0.50", units: 500_000n },
];
const PAD = { left: 8, right: 8, top: 14, bottom: 26 };

export function PoolCurve() {
  const [cost, setCost] = useState(COSTS[1]);
  const [readers, setReaders] = useState(8);
  const [focus, setFocus] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [touched, setTouched] = useState(false);
  const [canPlay, setCanPlay] = useState(true);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  // Draw at the real width so text stays readable on a phone.
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(Math.max(Math.round(entry.contentRect.width), 260)),
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const W = width;
  const H = width < 520 ? 230 : 260;

  useEffect(() => {
    setCanPlay(!window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }, []);

  useEffect(() => {
    if (!playing) return;
    timer.current = setInterval(() => {
      setReaders((n) => {
        if (n >= SLOTS) {
          setPlaying(false);
          return n;
        }
        return n + 1;
      });
    }, 260);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [playing]);

  const state = useMemo(() => poolState(cost.units, readers), [cost, readers]);
  const reader = Math.min(focus, readers);
  const c = Number(cost.units);
  const slot = (W - PAD.left - PAD.right) / SLOTS;
  const barW = Math.max(slot - 4, 4);
  const plotH = H - PAD.top - PAD.bottom;
  const y = (amount: number) => PAD.top + plotH * (1 - amount / c);
  const fair = Number(cost.units) / readers;

  const solo = cost.units * BigInt(readers);
  const saved = readers > 1 ? Number(((solo - state.totalNet) * 1000n) / solo) / 10 : 0;
  const paid = state.payments[reader - 1];
  const back = state.rebates[reader - 1];
  const net = state.net[reader - 1];

  function play() {
    setTouched(true);
    if (playing) {
      setPlaying(false);
      return;
    }
    if (readers >= SLOTS) setReaders(1);
    setPlaying(true);
  }

  return (
    <div className="curve">
      <div className="curve-controls">
        <div className="control">
          <label htmlFor="curve-readers">
            Readers who joined <b>{readers}</b>
          </label>
          <input
            id="curve-readers"
            type="range"
            min={1}
            max={SLOTS}
            value={readers}
            onChange={(e) => {
              setTouched(true);
              setPlaying(false);
              setReaders(Number(e.target.value));
            }}
          />
        </div>
        <div className="control">
          <label htmlFor="curve-focus">
            Inspect reader <b>{reader}</b>
          </label>
          <input
            id="curve-focus"
            type="range"
            min={1}
            max={readers}
            value={reader}
            onChange={(e) => setFocus(Number(e.target.value))}
          />
        </div>
        <div className="control narrow">
          <label htmlFor="curve-cost">Prefill cost (test USDC)</label>
          <select
            id="curve-cost"
            value={cost.label}
            onChange={(e) => (setTouched(true), setCost(COSTS.find((o) => o.label === e.target.value) ?? COSTS[1]))}
          >
            {COSTS.map((o) => (
              <option key={o.label} value={o.label}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
        {canPlay && (
          <button type="button" className="btn" onClick={play}>
            {playing ? "Pause" : readers >= SLOTS ? "Replay" : "Play"}
          </button>
        )}
      </div>

      <div ref={frame}>
      <svg
        className={`curve-chart${touched ? " animate" : ""}`}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`With ${readers} readers sharing a ${cost.label} test USDC prefill, reader 1 ends at ${usdc(
          state.net[0],
        )} and every reader ends near ${usdc(BigInt(Math.round(fair)))}.`}
      >
        <defs>
          <pattern id="rebate-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="6" stroke="var(--accent)" strokeWidth="2" opacity="0.55" />
          </pattern>
        </defs>
        {[0, 0.5, 1].map((t) => (
          <g key={t}>
            <line className="grid-line" x1={PAD.left} x2={W - PAD.right} y1={y(c * t)} y2={y(c * t)} />
            <text className="axis" x={W - PAD.right} y={y(c * t) - 4} textAnchor="end">
              {usdc(BigInt(Math.round(c * t)), 3)}
            </text>
          </g>
        ))}
        {Array.from({ length: SLOTS }, (_, k) => {
          const i = k + 1;
          const x = PAD.left + k * slot + (slot - barW) / 2;
          const joined = i <= readers;
          // A reader who has not joined yet is drawn as an outline of what they would pay.
          const paidNow = Number(joined ? state.payments[k] : payment(cost.units, i));
          const netNow = joined ? Number(state.net[k]) : paidNow;
          const active = i === reader && joined;
          return (
            <g
              key={i}
              className={`bar-group${joined ? "" : " ghost"}${active ? " active" : ""}`}
              onClick={() => joined && setFocus(i)}
              aria-hidden="true"
            >
              <rect
                className="bar-paid"
                x={x}
                width={barW}
                y={y(paidNow)}
                height={Math.max(PAD.top + plotH - y(paidNow), 0)}
                rx="2"
              />
              {joined && (
                <>
                  <rect
                    className="bar-rebate"
                    x={x}
                    width={barW}
                    y={y(paidNow)}
                    height={Math.max(y(netNow) - y(paidNow), 0)}
                    rx="2"
                    fill="url(#rebate-hatch)"
                  />
                  <rect
                    className="bar-net"
                    x={x}
                    width={barW}
                    y={y(netNow)}
                    height={Math.max(PAD.top + plotH - y(netNow), 0)}
                    rx="2"
                  />
                </>
              )}
            </g>
          );
        })}
        {[1, 5, 10, 15, 20, 25, 30].map((i) => (
          <text
            key={i}
            className="axis"
            x={PAD.left + (i - 1) * slot + slot / 2}
            y={H - 8}
            textAnchor="middle"
          >
            {i}
          </text>
        ))}
        <line className="fair-line" x1={PAD.left} x2={W - PAD.right} y1={y(fair)} y2={y(fair)} />
        <text
          className="fair-label"
          x={readers > 16 ? W - PAD.right : PAD.left + readers * slot + 10}
          y={readers <= 2 ? y(fair) + 14 : y(fair) - 6}
          textAnchor={readers > 16 ? "end" : "start"}
        >
          fair share C/{readers}
        </text>
      </svg>
      </div>

      <ul className="legend" aria-hidden="true">
        <li>
          <i className="sw paid" /> Paid when joining
        </li>
        <li>
          <i className="sw rebate" /> Rebates received
        </li>
        <li>
          <i className="sw net" /> Ends up paying
        </li>
      </ul>

      <div className="readouts" aria-live="polite" aria-atomic="true">
        <div className="readout">
          <span className="k">Reader {reader}</span>
          <strong>{usdc(net)}</strong>
          <span className="s">
            paid {usdc(paid)}, gets back {usdc(back)}
          </span>
        </div>
        <div className="readout">
          <span className="k">First reader</span>
          <strong className="accent">{usdc(state.net[0])}</strong>
          <span className="s">
            started at {usdc(cost.units)}
            {readers > 1 ? `, down ${Number(((cost.units - state.net[0]) * 1000n) / cost.units) / 10}%` : ""}
          </span>
        </div>
        <div className="readout">
          <span className="k">All {readers} together</span>
          <strong>{usdc(state.totalNet)}</strong>
          <span className="s">
            {readers > 1
              ? `one prefill plus ${state.dust} unit${state.dust === 1n ? "" : "s"} of dust, not ${usdc(solo)} (${saved}% saved)`
              : "the first reader pays the full prefill"}
          </span>
        </div>
      </div>
      <p className="curve-note">
        This is the contract&apos;s own arithmetic, checked against the same test vectors as the vault. Test USDC.
      </p>
    </div>
  );
}
