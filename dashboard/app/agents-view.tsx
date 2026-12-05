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

function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="agent-grid" role="status" aria-busy="true" aria-label="Loading agents">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="agent-card skeleton-card">
          <div className="skeleton" />
          <div className="skeleton short" />
        </div>
      ))}
    </div>
  );
}

function ownership(reader: ReaderStatus, registration: Registration | null) {
  if (!registration) return { ok: false, text: "not registered in a subregistry" };
  if (registration.status !== 2) return { ok: false, text: "name is not registered" };
  return same(registration.owner, reader.account)
    ? { ok: true, text: "owned by its own wallet" }
    : { ok: false, text: `owned by ${short(registration.owner)}, not the reader` };
}

/* ---------------------------------------------------------------- directory */

function DirectoryView() {
  const router = useRouter();
  const [lookup, setLookup] = useState("");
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

  const verified = state.phase === "ready" ? state.fleet.filter((f) => f.reader.verified).length : 0;

  return (
    <>
      <form
        className="lookup"
        onSubmit={(event) => {
          event.preventDefault();
          const name = lookup.trim().toLowerCase();
          if (name) router.push(`/agents/?name=${encodeURIComponent(name)}`);
        }}
      >
        <label htmlFor="agent-lookup" className="sr-only">
          Look up an agent by ENS name
        </label>
        <input
          id="agent-lookup"
          value={lookup}
          onChange={(event) => setLookup(event.target.value)}
          placeholder="reader-1.splitfill.eth"
          spellCheck={false}
          autoComplete="off"
        />
        <button type="submit" className="btn">
          Look up
        </button>
      </form>

      {state.phase === "loading" && <Skeleton />}

      {state.phase === "error" && (
        <div className="notice" role="status">
          <strong>Could not reach Sepolia.</strong>
          <p>The ENS records are read straight from chain. Check your connection, then try again.</p>
          <button type="button" className="btn" onClick={() => void load()}>
            Try again
          </button>
        </div>
      )}

      {state.phase === "missing" && (
        <div className="notice" role="status">
          <strong>{state.name} has no address record on Sepolia.</strong>
          <p>
            Nothing to show yet. The names are written by <code>just ens-provision</code>.
          </p>
        </div>
      )}

      {state.phase === "ready" && (
        <>
          <section className="panel" aria-labelledby="gateway-title">
            <div className="row-head">
              <h2 id="gateway-title">
                Gateway <a href={sepoliaScan.ensApp(state.profile.name)} target="_blank" rel="noreferrer">{state.profile.name} ↗</a>
              </h2>
            </div>
            <dl className="facts">
              <div>
                <dt>Pays to</dt>
                <dd>
                  <a href={sepoliaScan.address(state.profile.address)} target="_blank" rel="noreferrer">
                    <code>{short(state.profile.address)}</code>
                  </a>{" "}
                  <span className="badge">resolved from the name</span>
                </dd>
              </div>
              <div>
                <dt>Endpoint</dt>
                <dd>{state.profile.endpoint ?? "not published"}</dd>
              </div>
              <div>
                <dt>Payment preference</dt>
                <dd>{state.profile.hasPaymentPreference ? "published (ENSIP-31)" : "not published"}</dd>
              </div>
              <div>
                <dt>Agent registry</dt>
                <dd>
                  {state.link.linked ? (
                    <>
                      <span className="badge ok">linked</span> ERC-8004 agent #{state.link.agentId} names this ENS
                      name (ENSIP-25)
                    </>
                  ) : (
                    <>not linked: {state.link.reason}</>
                  )}
                </dd>
              </div>
              {state.resolver && (
                <div>
                  <dt>Resolver</dt>
                  <dd>
                    <a href={sepoliaScan.address(state.resolver)} target="_blank" rel="noreferrer">
                      <code>{short(state.resolver)}</code>
                    </a>
                  </dd>
                </div>
              )}
            </dl>
          </section>

          <section aria-labelledby="fleet-title" className="fleet">
            <div className="row-head">
              <h2 id="fleet-title">Reader agents</h2>
              <span className="muted">
                {state.fleet.length === 0
                  ? "none found"
                  : `${verified} of ${state.fleet.length} verified by their own signed consent`}
              </span>
            </div>
            {state.fleet.length === 0 ? (
              <div className="notice" role="status">
                <strong>No readers under {state.profile.name} yet.</strong>
                <p>Readers appear here once they are provisioned as reader-1, reader-2 and so on.</p>
              </div>
            ) : (
              <ul className="agent-grid">
                {state.fleet.map(({ reader, registration }) => {
                  const own = ownership(reader, registration);
                  return (
                    <li key={reader.name}>
                      <Link className="agent-card" href={`/agents/?name=${encodeURIComponent(reader.name)}`}>
                        <span className="agent-name">{reader.name}</span>
                        <code>{short(reader.account)}</code>
                        <span className="agent-badges">
                          {reader.verified ? (
                            <span className="badge ok">consent valid until {day(reader.expiresAt)}</span>
                          ) : (
                            <span className="badge warn">{reader.reason}</span>
                          )}
                          <span className={`badge${own.ok ? " ok" : " warn"}`}>{own.text}</span>
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      )}
    </>
  );
}

/* ------------------------------------------------------------------ profile */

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
      toast({ tone: "error", title: "Could not copy", body: "Select the text and copy it by hand." });
    }
  }

  return (
    <>
      <p>
        <Link className="back" href="/agents/">
          ← All agents
        </Link>
      </p>

      {state.phase === "loading" && <Skeleton rows={1} />}

      {state.phase === "error" && (
        <div className="notice" role="status">
          <strong>Could not reach Sepolia.</strong>
          <p>Check your connection, then try again.</p>
          <button type="button" className="btn" onClick={() => void load()}>
            Try again
          </button>
        </div>
      )}

      {state.phase === "missing" && (
        <div className="notice" role="status">
          <strong>No agent record for {name}.</strong>
          <p>A reader has an address record and a listed consent. Names look like reader-1.{ENS_NAME}.</p>
          <Link className="btn" href="/agents/">
            See all agents
          </Link>
        </div>
      )}

      {state.phase === "ready" && (
        <section className="panel" aria-labelledby="profile-title">
          <div className="row-head">
            <h2 id="profile-title">{state.reader.name}</h2>
            {state.reader.verified ? (
              <span className="badge ok">consent verified</span>
            ) : (
              <span className="badge warn">not verified</span>
            )}
          </div>
          <dl className="facts">
            <div>
              <dt>Account</dt>
              <dd>
                <a href={sepoliaScan.address(state.reader.account)} target="_blank" rel="noreferrer">
                  <code>{state.reader.account}</code>
                </a>{" "}
                <button type="button" className="mini" onClick={() => void copy(state.reader.account)}>
                  Copy
                </button>
              </dd>
            </div>
            <div>
              <dt>Consent</dt>
              <dd>
                {state.reader.verified
                  ? `Valid until ${day(state.reader.expiresAt)}. The signature recovers to this account, so this wallet agreed to be listed under the name (ENSIP-28).`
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
                      <span className={`badge${own.ok ? " ok" : " warn"}`}>{own.text}</span>
                      {state.registration && (
                        <>
                          {" "}
                          in subregistry{" "}
                          <a href={sepoliaScan.address(state.registration.registry)} target="_blank" rel="noreferrer">
                            <code>{short(state.registration.registry)}</code>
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
                    <code>{short(state.resolver)}</code>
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
          <p className="muted small">
            Read from Sepolia in your browser through the ENS Universal Resolver. The consent signature is checked
            here, not by our server.{" "}
            <a href={sepoliaScan.ensApp(state.reader.name)} target="_blank" rel="noreferrer">
              Open in the ENS app ↗
            </a>
          </p>
        </section>
      )}
    </>
  );
}

export function AgentsView() {
  const params = useSearchParams();
  const name = params.get("name")?.trim().toLowerCase();
  return name ? <ProfileView name={name} /> : <DirectoryView />;
}
