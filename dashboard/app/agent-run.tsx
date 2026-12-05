"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { usdc } from "./pricing";

type Step = {
  step: string;
  pool?: string;
  title?: string;
  price?: number;
  standalone?: number;
  saving?: string;
  action?: string;
  rule?: string;
  reason?: string;
  paid?: number;
  reader?: number;
  verified_name?: string;
  tx?: string;
  name?: string;
  pay_to?: string;
};
type Run = {
  summary: { spent: number; saved_vs_standalone: number; reads: number };
  rules: { budget: number; max_price: number; min_saving_pct: number; allow_founder: boolean; max_reads: number };
  trace: Step[];
  note: string;
  command: string;
};

/** A recorded run of agents/autonomous_reader.py. The file is real output, never edited by hand. */
export function AgentRun() {
  const params = useSearchParams();
  const [run, setRun] = useState<Run | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    fetch("/agent-run.json")
      .then((response) => (response.ok ? response.json() : Promise.reject()))
      .then(setRun)
      .catch(() => setFailed(true));
  }, []);

  if (params.get("name")) return null;
  if (failed) return null;
  if (!run) return <div className="skeleton" style={{ height: 160 }} aria-label="Loading the recorded agent run" />;

  const decisions = run.trace.filter((event) => event.step === "decide");
  const buys = new Map(run.trace.filter((event) => event.step === "buy" && event.paid).map((e) => [e.pool, e]));
  const resolved = run.trace.find((event) => event.step === "resolve");
  const claimed = run.trace.find((event) => event.step === "claim");

  return (
    <section className="sf-run" aria-labelledby="run-h">
      <div className="sf-run-head">
        <div>
          <span className="sf-pill sf-pill-warn">Recorded run</span>
          <h2 id="run-h" className="sf-run-title">
            An autonomous reader, and why it bought what it did
          </h2>
          <p className="sf-run-sub">
            The agent got a gateway name and a budget. It resolved the payTo from ENS, checked each document against its
            hash, compared every quote with the standalone price, and applied its rules. Its wallet signed its own name.
          </p>
        </div>
        <dl className="sf-run-rules">
          <div><dt>Budget</dt><dd>{usdc(BigInt(run.rules.budget))}</dd></div>
          <div><dt>Ceiling per read</dt><dd>{usdc(BigInt(run.rules.max_price))}</dd></div>
          <div><dt>Minimum saving</dt><dd>{run.rules.min_saving_pct}%</dd></div>
          <div><dt>First reader</dt><dd>{run.rules.allow_founder ? "allowed" : "never"}</dd></div>
        </dl>
      </div>

      <ol className="sf-run-list">
        {resolved && (
          <li className="sf-run-row">
            <span className="sf-pill">resolve</span>
            <span>
              <strong>{resolved.name}</strong> resolved to <code>{resolved.pay_to?.slice(0, 10)}…</code>. It pays only this
              address.
            </span>
          </li>
        )}
        {claimed && (
          <li className="sf-run-row">
            <span className="sf-pill">identity</span>
            <span>
              Reads as <strong>{claimed.name}</strong>. The gateway verifies it on every receipt.
            </span>
          </li>
        )}
        {decisions.map((decision) => {
          const bought = buys.get(decision.pool);
          return (
            <li key={decision.pool} className="sf-run-row" data-action={decision.action}>
              <span className={`sf-pill ${decision.action === "buy" ? "sf-pill-accent" : ""}`}>{decision.action}</span>
              <span>
                <strong>{decision.title}</strong>
                <br />
                <span className="sf-run-detail">
                  {usdc(BigInt(decision.price ?? 0))} against {usdc(BigInt(decision.standalone ?? 0))} alone ({decision.saving}).
                  {decision.action === "skip" && ` ${decision.reason}.`}
                </span>
                {bought?.tx && (
                  <>
                    <br />
                    <span className="sf-run-detail">
                      Paid {usdc(BigInt(bought.paid ?? 0))} as reader {bought.reader}, shown as{" "}
                      <strong>{bought.verified_name}</strong>.{" "}
                      <a href={`https://sepolia.basescan.org/tx/${bought.tx}`} target="_blank" rel="noreferrer">
                        payment ↗
                      </a>
                    </span>
                  </>
                )}
              </span>
            </li>
          );
        })}
      </ol>

      <p className="sf-run-total">
        Spent {usdc(BigInt(run.summary.spent))} USDC on {run.summary.reads} reads. Reading alone would have cost{" "}
        {usdc(BigInt(run.summary.spent + run.summary.saved_vs_standalone))}.
      </p>
      <p className="sf-run-note">{run.note}</p>
      <pre className="sf-run-cmd">{run.command}</pre>
    </section>
  );
}
