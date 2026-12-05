"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import {
  createEnsClient,
  ENS_NAME,
  readAgentLink,
  readFleet,
  readProfile,
  readReader,
  readRegistration,
  readResolver,
  sepoliaScan,
  type AgentLink,
  type Profile,
  type ReaderStatus,
  type Registration,
} from "./ens";
import { useToast } from "./toast";

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const day = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

type Fleet = { reader: ReaderStatus; registration: Registration | null }[];
type Directory =
  | { phase: "loading" }
  | { phase: "error" }
  | { phase: "missing"; name: string }
  | { phase: "ready"; profile: Profile; resolver: string | null; link: AgentLink; fleet: Fleet };

function ownership(reader: ReaderStatus, registration: Registration | null) {
  if (!registration) return { ok: false, text: "not in subregistry" };
  if (registration.status !== 2) return { ok: false, text: "unregistered" };
  return same(registration.owner, reader.account)
    ? { ok: true, text: "owned by its own wallet" }
    : { ok: false, text: `owned by ${short(registration.owner)}` };
}

function DirectoryView() {
  const router = useRouter();
  const [lookup, setLookup] = useState("");
  const [filter, setFilter] = useState<"all" | "verified">("all");
  const [state, setState] = useState<Directory>({ phase: "loading" });

  const load = useCallback(async () => {
    setState({ phase: "loading" });
    try {
      const client = createEnsClient();
      const profile = await readProfile(client, ENS_NAME);
      if (!profile) {
        setState({ phase: "missing", name: ENS_NAME });
        return;
      }
      const [link, readers, resolver] = await Promise.all([
        readAgentLink(client, profile),
        readFleet(client, profile.name),
        readResolver(client, profile.name),
      ]);
      const fleet = await Promise.all(
        readers.map(async (reader) => ({
          reader,
          registration: await readRegistration(client, profile.name, reader.name),
        })),
      );
      setState({ phase: "ready", profile, resolver, link, fleet });
    } catch {
      setState({ phase: "error" });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const verifiedCount = state.phase === "ready" ? state.fleet.filter((item) => item.reader.verified).length : 0;
  const visibleFleet =
    state.phase === "ready"
      ? state.fleet.filter((item) => filter === "all" || item.reader.verified)
      : [];

  return (
    <div className="sf-agents-shell">
      <div className="sf-agents-topbar">
        <div>
          <h1 className="sf-agents-title">Agents Directory</h1>
          <p className="sf-agents-sub">
            Live ENS subnames and ENSIP-28 consents verified straight from Ethereum Sepolia in your browser.
          </p>
        </div>

        <form
          className="sf-lookup-form"
          onSubmit={(event) => {
            event.preventDefault();
            const target = lookup.trim().toLowerCase();
            if (target) router.push(`/agents/?name=${encodeURIComponent(target)}`);
          }}
        >
          <label htmlFor="agent-lookup" className="sr-only">
            Look up an agent by ENS name
          </label>
          <input
            id="agent-lookup"
            className="sf-lookup-input"
            value={lookup}
            onChange={(event) => setLookup(event.target.value)}
            placeholder="reader-1.splitfill.eth"
            spellCheck={false}
            autoComplete="off"
          />
          <button type="submit" className="btn">
            Inspect
          </button>
          <Link href="/claim/" className="btn btn-primary">
            Claim name
          </Link>
        </form>
      </div>

      {state.phase === "loading" && (
        <div className="skeleton-grid" role="status" aria-busy="true" aria-label="Loading agents from Sepolia">
          {[0, 1, 2].map((i) => (
            <div key={i} className="skeleton-card">
              <div className="skeleton" />
              <div className="skeleton short" />
            </div>
          ))}
        </div>
      )}

      {state.phase === "error" && (
        <div className="notice" role="status">
          <strong>Could not reach Sepolia Universal Resolver.</strong>
          <p>Check your network connection, then retry reading the onchain ENS records.</p>
          <div className="notice-actions">
            <button type="button" className="btn" onClick={() => void load()}>
              Try again
            </button>
          </div>
        </div>
      )}

      {state.phase === "missing" && (
        <div className="notice" role="status">
          <strong>{state.name} has no address record on Sepolia.</strong>
          <p>Run `just ens-provision` or check your Sepolia RPC configuration.</p>
        </div>
      )}

      {state.phase === "ready" && (
        <>
          <section className="sf-gateway-card" aria-labelledby="gateway-title">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
              <h2 id="gateway-title" style={{ fontSize: "16px", fontWeight: 600 }}>
                Gateway Identity:{" "}
                <a
                  href={sepoliaScan.ensApp(state.profile.name)}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: "var(--accent)", fontFamily: "var(--font-mono)" }}
                >
                  {state.profile.name} ↗
                </a>
              </h2>
              <span className="sf-pill sf-pill-accent">Sepolia Universal Resolver</span>
            </div>

            <dl className="sf-gateway-grid">
              <div className="sf-gateway-item">
                <dt>Pay-To Address</dt>
                <dd>
                  <a href={sepoliaScan.address(state.profile.address)} target="_blank" rel="noreferrer">
                    {short(state.profile.address)} ↗
                  </a>
                </dd>
              </div>
              <div className="sf-gateway-item">
                <dt>Endpoint</dt>
                <dd>{state.profile.endpoint ?? "not published"}</dd>
              </div>
              <div className="sf-gateway-item">
                <dt>Payment Preference</dt>
                <dd>{state.profile.hasPaymentPreference ? "Published (ENSIP-31)" : "Not published"}</dd>
              </div>
              <div className="sf-gateway-item">
                <dt>Agent Registry</dt>
                <dd>
                  {state.link.linked
                    ? `ERC-8004 #${state.link.agentId} (ENSIP-25)`
                    : state.link.reason}
                </dd>
              </div>
              <div className="sf-gateway-item">
                <dt>Resolver</dt>
                <dd>
                  {state.resolver ? (
                    <a href={sepoliaScan.address(state.resolver)} target="_blank" rel="noreferrer">
                      {short(state.resolver)} ↗
                    </a>
                  ) : (
                    "unknown"
                  )}
                </dd>
              </div>
            </dl>
          </section>

          <section style={{ display: "flex", flexDirection: "column", gap: "16px" }} aria-labelledby="fleet-title">
            <div className="sf-fleet-head">
              <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                <h2 id="fleet-title" style={{ fontSize: "18px", fontWeight: 600 }}>
                  Reader Fleet
                </h2>
                <span className="sf-pill sf-pill-accent">
                  {verifiedCount} / {state.fleet.length} verified consents
                </span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                <div className="sf-seg-toggle" role="group" aria-label="Filter agents">
                  <button
                    type="button"
                    className={`sf-seg-btn${filter === "all" ? " active" : ""}`}
                    onClick={() => setFilter("all")}
                  >
                    All ({state.fleet.length})
                  </button>
                  <button
                    type="button"
                    className={`sf-seg-btn${filter === "verified" ? " active" : ""}`}
                    onClick={() => setFilter("verified")}
                  >
                    Verified ({verifiedCount})
                  </button>
                </div>
                <button type="button" className="sf-copy-btn" onClick={() => void load()}>
                  Refresh
                </button>
              </div>
            </div>

            {visibleFleet.length === 0 ? (
              <div className="notice" role="status">
                <strong>No matching readers under {state.profile.name}.</strong>
                <p>Claim a subname or switch filters to inspect all registered readers.</p>
                <div className="notice-actions">
                  <Link href="/claim/" className="btn btn-primary">
                    Claim an agent name
                  </Link>
                </div>
              </div>
            ) : (
              <div className="sf-agents-grid">
                {visibleFleet.map(({ reader, registration }) => {
                  const own = ownership(reader, registration);
                  return (
                    <Link
                      key={reader.name}
                      href={`/agents/?name=${encodeURIComponent(reader.name)}`}
                      className="sf-agent-card"
                    >
                      <div className="sf-agent-top">
                        <h3 className="sf-agent-name">{reader.name}</h3>
                        <div className="sf-agent-addr-row">
                          <span className="sf-mono-sm" style={{ color: "var(--muted)" }}>
                            {short(reader.account)}
                          </span>
                          <span className={`sf-pill ${reader.verified ? "sf-pill-accent" : "sf-pill-warn"}`}>
                            {reader.verified ? "Consent valid" : reader.reason}
                          </span>
                        </div>

                        <div className="sf-agent-eip712">
                          <span style={{ color: "var(--subtle)" }}>Ownership</span>
                          <span style={{ color: own.ok ? "var(--accent)" : "var(--warning)" }}>{own.text}</span>
                        </div>
                      </div>

                      <footer className="sf-agent-footer">
                        <span style={{ color: "var(--muted)" }}>
                          {reader.verified ? `Expires ${day(reader.expiresAt)}` : "Unverified"}
                        </span>
                        <span style={{ color: "var(--accent)" }}>Inspect →</span>
                      </footer>
                    </Link>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

type Detail =
  | { phase: "loading" }
  | { phase: "error" }
  | { phase: "missing" }
  | { phase: "ready"; reader: ReaderStatus; registration: Registration | null; resolver: string | null };

function ProfileView({ name }: { name: string }) {
  const toast = useToast();
  const [state, setState] = useState<Detail>({ phase: "loading" });

  const load = useCallback(async () => {
    setState({ phase: "loading" });
    try {
      const client = createEnsClient();
      const reader = await readReader(client, name);
      if (!reader) {
        setState({ phase: "missing" });
        return;
      }
      const [registration, resolver] = await Promise.all([
        readRegistration(client, ENS_NAME, name),
        readResolver(client, name),
      ]);
      setState({ phase: "ready", reader, registration, resolver });
    } catch {
      setState({ phase: "error" });
    }
  }, [name]);

  useEffect(() => {
    void load();
  }, [load]);

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast({ tone: "success", title: "Copied", body: text });
    } catch {
      toast({ tone: "error", title: "Could not copy", body: text });
    }
  }

  return (
    <div className="sf-agents-shell">
      <div className="sf-agents-topbar">
        <Link href="/agents/" className="sf-mono-sm" style={{ color: "var(--muted)" }}>
          ← All agents
        </Link>
      </div>

      {state.phase === "loading" && (
        <div className="skeleton-grid" role="status" aria-busy="true" aria-label="Loading agent">
          <div className="skeleton-card">
            <div className="skeleton" />
            <div className="skeleton short" />
          </div>
        </div>
      )}

      {state.phase === "error" && (
        <div className="notice" role="status">
          <strong>Could not reach Sepolia.</strong>
          <p>Check your connection, then try again.</p>
          <div className="notice-actions">
            <button type="button" className="btn" onClick={() => void load()}>
              Try again
            </button>
          </div>
        </div>
      )}

      {state.phase === "missing" && (
        <div className="notice" role="status">
          <strong>No agent record for {name}.</strong>
          <p>A reader requires an address record and an ENSIP-28 consent on Sepolia.</p>
          <div className="notice-actions">
            <Link className="btn" href="/agents/">
              See all agents
            </Link>
          </div>
        </div>
      )}

      {state.phase === "ready" && (
        <section className="sf-agent-profile" aria-labelledby="profile-title">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
            <h1 id="profile-title" className="sf-agents-title">
              {state.reader.name}
            </h1>
            <span className={`sf-pill ${state.reader.verified ? "sf-pill-accent" : "sf-pill-warn"}`}>
              {state.reader.verified ? "Consent verified" : "Not verified"}
            </span>
          </div>

          <dl className="sf-facts-dl">
            <div>
              <dt>Account</dt>
              <dd style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <a href={sepoliaScan.address(state.reader.account)} target="_blank" rel="noreferrer">
                  {state.reader.account}
                </a>
                <button type="button" className="sf-copy-btn" onClick={() => void copy(state.reader.account)}>
                  Copy
                </button>
              </dd>
            </div>
            <div>
              <dt>Consent</dt>
              <dd>
                {state.reader.verified
                  ? `Valid until ${day(state.reader.expiresAt)}. Signature verified in this browser (ENSIP-28).`
                  : `Not verified: ${state.reader.reason}.`}
              </dd>
            </div>
            <div>
              <dt>Name owner</dt>
              <dd>
                {(() => {
                  const own = ownership(state.reader, state.registration);
                  return (
                    <>
                      <span className={`sf-pill ${own.ok ? "sf-pill-accent" : "sf-pill-warn"}`}>{own.text}</span>
                      {state.registration && (
                        <>
                          {" "}
                          in subregistry{" "}
                          <a href={sepoliaScan.address(state.registration.registry)} target="_blank" rel="noreferrer">
                            {short(state.registration.registry)}
                          </a>
                          {state.registration.expiresAt > 0 && <>, expires {day(state.registration.expiresAt)}</>}
                        </>
                      )}
                    </>
                  );
                })()}
              </dd>
            </div>
            {state.resolver && (
              <div>
                <dt>Resolver</dt>
                <dd>
                  <a href={sepoliaScan.address(state.resolver)} target="_blank" rel="noreferrer">
                    {short(state.resolver)}
                  </a>
                </dd>
              </div>
            )}
            {state.reader.verified && (
              <div>
                <dt>Records</dt>
                <dd>
                  <code>{state.reader.listingKey}</code>
                  <br />
                  <code>{state.reader.proofKey}</code>
                </dd>
              </div>
            )}
          </dl>

          <p className="sf-mono-sm" style={{ color: "var(--muted)" }}>
            Read from Sepolia via the ENS Universal Resolver.{" "}
            <a href={sepoliaScan.ensApp(state.reader.name)} target="_blank" rel="noreferrer" style={{ color: "var(--accent)" }}>
              Open in ENS app ↗
            </a>
          </p>
        </section>
      )}
    </div>
  );
}

export function AgentsView() {
  const params = useSearchParams();
  const name = params.get("name")?.trim().toLowerCase();
  return name ? <ProfileView name={name} /> : <DirectoryView />;
}
