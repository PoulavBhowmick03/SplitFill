"use client";

import { useCallback, useEffect, useState } from "react";
import {
  createEnsClient,
  ENS_NAME,
  readAgentLink,
  readFleet,
  readProfile,
  type AgentLink,
  type Profile,
  type ReaderStatus,
} from "./ens";

type State =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "missing"; name: string }
  | { phase: "ready"; profile: Profile; link: AgentLink; fleet: ReaderStatus[] };

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const when = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);

export function EnsPanel() {
  const [input, setInput] = useState(ENS_NAME);
  const [state, setState] = useState<State>({ phase: "loading" });

  const load = useCallback(async (name: string) => {
    setState({ phase: "loading" });
    try {
      const client = createEnsClient();
      const profile = await readProfile(client, name.trim().toLowerCase());
      if (!profile) {
        setState({ phase: "missing", name });
        return;
      }
      const [link, fleet] = await Promise.all([
        readAgentLink(client, profile),
        readFleet(client, profile.name),
      ]);
      setState({ phase: "ready", profile, link, fleet });
    } catch {
      setState({ phase: "error", message: "The ENS lookup failed. Check the RPC and try again." });
    }
  }, []);

  useEffect(() => {
    void load(ENS_NAME);
  }, [load]);

  const verified = state.phase === "ready" ? state.fleet.filter((r) => r.verified).length : 0;

  return (
    <section className="card ens-card" id="ens" aria-labelledby="ens-title">
      <div className="section-head">
        <div>
          <h2 id="ens-title">ENS identity</h2>
          <p>Read live from Sepolia. Nothing on this card is stored in the page.</p>
        </div>
        <form
          className="ens-form"
          onSubmit={(event) => {
            event.preventDefault();
            void load(input);
          }}
        >
          <label htmlFor="ens-name" className="sr-only">
            ENS name
          </label>
          <input
            id="ens-name"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
          <button type="submit" disabled={state.phase === "loading"}>
            {state.phase === "loading" ? "Resolving…" : "Resolve"}
          </button>
        </form>
      </div>

      {state.phase === "loading" && <p role="status">Resolving on Sepolia…</p>}
      {state.phase === "error" && <p role="status">{state.message}</p>}
      {state.phase === "missing" && (
        <p role="status">{state.name} has no address record on Sepolia.</p>
      )}

      {state.phase === "ready" && (
        <>
          <dl className="ens-checks">
            <div>
              <dt>Pay to</dt>
              <dd>
                <code title={state.profile.address}>{short(state.profile.address)}</code>
                <span className="ens-badge">from {state.profile.name}</span>
              </dd>
            </div>
            <div>
              <dt>Gateway endpoint</dt>
              <dd>{state.profile.endpoint ?? "not published"}</dd>
            </div>
            <div>
              <dt>Payment preference</dt>
              <dd>{state.profile.hasPaymentPreference ? "published (ENSIP-31)" : "not published"}</dd>
            </div>
            <div>
              <dt>Agent registry link</dt>
              <dd>
                {state.link.linked ? (
                  <>
                    <span className="ens-badge">linked</span> ERC-8004 agent #{state.link.agentId} names this
                    ENS name (ENSIP-25)
                  </>
                ) : (
                  <>not linked: {state.link.reason}</>
                )}
              </dd>
            </div>
            <div>
              <dt>Readers</dt>
              <dd>
                {state.fleet.length === 0
                  ? "none found under this name"
                  : `${verified} of ${state.fleet.length} verified by their own signed consent (ENSIP-28)`}
              </dd>
            </div>
          </dl>

          {state.fleet.length > 0 && (
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Reader agents">
              <table>
                <thead>
                  <tr>
                    <th>Reader</th>
                    <th>Account</th>
                    <th>Consent</th>
                  </tr>
                </thead>
                <tbody>
                  {state.fleet.map((reader) => (
                    <tr key={reader.name}>
                      <td>
                        <a
                          href={`https://sepolia.app.ens.domains/${reader.name}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {reader.name}
                        </a>
                      </td>
                      <td>
                        <code title={reader.account}>{short(reader.account)}</code>
                      </td>
                      <td>
                        {reader.verified ? (
                          <span className="ens-badge">verified · until {when(reader.expiresAt)}</span>
                        ) : (
                          <span className="ens-warn">not verified: {reader.reason}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
