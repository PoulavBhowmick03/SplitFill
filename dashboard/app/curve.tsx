"use client";

import { useMemo, useState } from "react";
import { payment, poolState, usdc } from "./pricing";

const SLOTS = 30;
const COSTS = [
  { label: "0.05", units: 50_000n },
  { label: "0.10", units: 100_000n },
  { label: "0.50", units: 500_000n },
];

const W = 640;
const H = 284;
const PAD = { left: 46, right: 16, top: 24, bottom: 30 };

export function PoolCurve() {
  const [cost, setCost] = useState(COSTS[1]);
  const [readers, setReaders] = useState(12);
  const [hovered, setHovered] = useState<number | null>(null);

  const state = useMemo(() => poolState(cost.units, readers), [cost, readers]);
  const c = Number(cost.units);
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const slot = plotW / SLOTS;
  const barW = Math.max(slot - 4, 6);
  const bottomY = PAD.top + plotH;
  const y = (amount: number) => PAD.top + plotH * (1 - amount / c);

  const fair = Number(cost.units) / readers;
  const fairY = y(fair);
  const solo = cost.units * BigInt(readers);
  const saved = readers > 1 ? Number(((solo - state.totalNet) * 1000n) / solo) / 10 : 0;
  const firstNet = state.net[0];
  const sliderPct = ((readers - 1) / (SLOTS - 1)) * 100;

  // Curve envelope connecting join prices C/n across all 30 slots
  const curvePath = useMemo(() => {
    return Array.from({ length: SLOTS }, (_, k) => {
      const i = k + 1;
      const cx = PAD.left + k * slot + slot / 2;
      const cy = PAD.top + plotH * (1 - Number(payment(cost.units, i)) / c);
      return `${k === 0 ? "M" : "L"}${cx.toFixed(1)} ${cy.toFixed(1)}`;
    }).join(" ");
  }, [cost.units, c, plotH, slot]);

  // Clamp C/N pill y-coordinate so it never collides with top/bottom borders or axes
  const badgeY = Math.min(Math.max(fairY - 12, PAD.top + 4), bottomY - 22);
  const badgeWidth = readers >= 10 ? 48 : 42;

  // Live hover summary for legend strip
  const inspectedIdx = hovered ?? null;
  const inspectedJoin = inspectedIdx ? payment(cost.units, inspectedIdx) : null;
  const inspectedNet =
    inspectedIdx && inspectedIdx <= readers ? state.net[inspectedIdx - 1] : inspectedJoin;

  return (
    <article className="sf-instrument" aria-label="Interactive rebate curve">
      <header className="sf-metrics-row" aria-live="polite">
        <div className="sf-metric">
          <span className="sf-metric-label">Solo prefill (C)</span>
          <span className="sf-metric-val amber">{usdc(cost.units)} USDC</span>
        </div>
        <div className="sf-metric">
          <span className="sf-metric-label">Net cost at {readers} readers</span>
          <span className="sf-metric-val accent">{usdc(firstNet)} USDC</span>
        </div>
        <div className="sf-metric sf-metric-end">
          <span className="sf-metric-label">Vs a solo read</span>
          <span className="sf-metric-val accent">
            {readers === 1 ? "no savings yet" : `${saved.toFixed(1)}% cheaper`}
          </span>
        </div>
      </header>

      <div className="sf-chart-wrap">
        <div className="sf-chart-frame">
          <svg
            className="sf-chart-svg"
            viewBox={`0 0 ${W} ${H}`}
            role="img"
            aria-label={`With ${readers} readers sharing a ${cost.label} USDC prefill, net cost per reader drops to ${usdc(
              firstNet,
            )} USDC.`}
          >
            {/* Horizontal gridlines + Y-axis labels in dedicated left gutter */}
            {[0, 0.5, 1].map((tick) => {
              const tickY = y(c * tick);
              return (
                <g key={tick}>
                  <line
                    x1={PAD.left}
                    x2={W - PAD.right}
                    y1={tickY}
                    y2={tickY}
                    stroke={tick === 0 ? "#272D3D" : "#1E2330"}
                    strokeWidth="1"
                    strokeDasharray={tick === 0 ? undefined : "3 4"}
                  />
                  <text
                    x={PAD.left - 8}
                    y={tickY}
                    textAnchor="end"
                    dominantBaseline="middle"
                    fill="#7F8796"
                    fontFamily="var(--font-mono)"
                    fontSize="10.5"
                  >
                    {usdc(BigInt(Math.round(c * tick)), 2)}
                  </text>
                </g>
              );
            })}

            {/* Soft shaded pooled zone across joined readers */}
            {readers > 1 && (
              <rect
                x={PAD.left + 2}
                y={fairY}
                width={Math.max(readers * slot - 4, 0)}
                height={Math.max(bottomY - fairY, 0)}
                rx="3"
                fill="rgba(18, 216, 144, 0.06)"
              />
            )}

            {/* Smooth 1/n join price envelope */}
            <path
              d={curvePath}
              fill="none"
              stroke="rgba(245, 158, 11, 0.28)"
              strokeWidth="1.5"
              strokeDasharray="3 3"
              pointerEvents="none"
            />

            {/* Reader bars */}
            {Array.from({ length: SLOTS }, (_, k) => {
              const i = k + 1;
              const x = PAD.left + k * slot + (slot - barW) / 2;
              const joined = i <= readers;
              const isHovered = hovered === i;
              const paidNow = Number(joined ? state.payments[k] : payment(cost.units, i));
              const netNow = joined ? Number(state.net[k]) : paidNow;

              return (
                <g
                  key={i}
                  className={`sf-bar-group${joined ? "" : " ghost"}`}
                  onClick={() => setReaders(i)}
                  onMouseEnter={() => setHovered(i)}
                  onMouseLeave={() => setHovered((cur) => (cur === i ? null : cur))}
                >
                  {/* Transparent hit target across column height for effortless clicking/hovering */}
                  <rect x={PAD.left + k * slot} y={PAD.top} width={slot} height={plotH} fill="transparent" />
                  <rect
                    x={x}
                    width={barW}
                    y={y(paidNow)}
                    height={Math.max(bottomY - y(paidNow), 0)}
                    rx="2"
                    fill={joined ? (isHovered ? "rgba(245, 158, 11, 0.34)" : "rgba(245, 158, 11, 0.18)") : "none"}
                    stroke={joined ? "rgba(245, 158, 11, 0.58)" : "#272D3D"}
                    strokeWidth={isHovered ? "1.4" : "1"}
                  />
                  {joined && (
                    <rect
                      x={x}
                      width={barW}
                      y={y(netNow)}
                      height={Math.max(bottomY - y(netNow), 0)}
                      rx="2"
                      fill={isHovered ? "#3FF2AE" : "#12D890"}
                    />
                  )}
                </g>
              );
            })}

            {/* X-axis reader indices */}
            {[1, 5, 10, 15, 20, 25, 30].map((tick) => (
              <text
                key={tick}
                x={PAD.left + (tick - 1) * slot + slot / 2}
                y={H - 8}
                textAnchor="middle"
                fill="#7F8796"
                fontFamily="var(--font-mono)"
                fontSize="10.5"
              >
                {tick}
              </text>
            ))}

            {/* Equal share target dashed line + pill label */}
            <line
              x1={PAD.left}
              x2={W - PAD.right}
              y1={fairY}
              y2={fairY}
              stroke="#12D890"
              strokeOpacity="0.65"
              strokeWidth="1"
              strokeDasharray="4 4"
              pointerEvents="none"
            />
            <g pointerEvents="none">
              <rect
                x={W - PAD.right - badgeWidth}
                y={badgeY}
                width={badgeWidth}
                height="18"
                rx="4"
                fill="#0B0C0F"
                stroke="rgba(18, 216, 144, 0.45)"
                strokeWidth="1"
              />
              <text
                x={W - PAD.right - badgeWidth / 2}
                y={badgeY + 9.5}
                textAnchor="middle"
                dominantBaseline="middle"
                fill="#12D890"
                fontFamily="var(--font-mono)"
                fontSize="10.5"
                fontWeight="600"
              >
                C/{readers}
              </text>
            </g>
          </svg>
        </div>

        <div className="sf-chart-legend">
          <div className="sf-legend-items">
            <span className="sf-legend-item">
              <i className="sf-swatch amber" aria-hidden="true" />
              <span>Join cost (C/n)</span>
            </span>
            <span className="sf-legend-item">
              <i className="sf-swatch emerald" aria-hidden="true" />
              <span>Final net (C/N)</span>
            </span>
          </div>
          <span className="sf-mono-sm sf-legend-readout">
            {inspectedIdx && inspectedJoin && inspectedNet ? (
              <>
                Reader #{inspectedIdx}: pays {usdc(inspectedJoin)}
                {inspectedIdx <= readers ? ` · nets ${usdc(inspectedNet)}` : " (projected)"}
              </>
            ) : (
              "Hover or click any bar"
            )}
          </span>
        </div>
      </div>

      <footer className="sf-slider-footer">
        <div className="sf-slider-top">
          <label htmlFor="curve-readers" className="sf-slider-title">
            Readers sharing pool
          </label>
          <div className="sf-slider-right">
            <div className="sf-preset-group" role="group" aria-label="Prefill cost preset">
              {COSTS.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  className={`sf-preset-btn${cost.label === item.label ? " active" : ""}`}
                  onClick={() => setCost(item)}
                >
                  ${item.label}
                </button>
              ))}
            </div>
            <span className="sf-slider-val">{readers} / 30</span>
          </div>
        </div>

        <input
          id="curve-readers"
          type="range"
          min={1}
          max={SLOTS}
          value={readers}
          className="splitfill-slider"
          style={{
            background: `linear-gradient(to right, var(--accent) ${sliderPct}%, var(--surface-high) ${sliderPct}%)`,
          }}
          onChange={(event) => setReaders(Number(event.target.value))}
        />

        <div className="sf-slider-ticks" aria-hidden="true">
          <span>1 reader (pays C)</span>
          <span>15 readers</span>
          <span>30 readers (pays C/30)</span>
        </div>
      </footer>
    </article>
  );
}
