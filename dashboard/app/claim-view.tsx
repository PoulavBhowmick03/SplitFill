"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { namehash } from "viem";
import { createEnsClient, ENS_NAME, readFleet, sepoliaScan, type ReaderStatus } from "./ens";
import { useToast } from "./toast";
import {
  address,
  getWallet,
  isWalletDisconnected,
  onWalletChange,
  requestAccounts,
  revokeWalletSession,
  walletErrorCode,
} from "./wallet";

const CLAIM_API = "/claim-api";
const SEPOLIA_HEX = "0xaa36a7";
const SEPOLIA_ID = 11155111;
const PAY_CHAIN_ID = 84532;
const VALID_SECONDS = 365 * 24 * 3600;
const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

type Service = "checking" | "live" | "offline";
type Availability = "idle" | "checking" | "available" | "taken" | "invalid" | "error";
type Done = { name: string; account: string; transactions: string[] };

const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;
const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

function labelProblem(label: string): string {
  if (label.length < 3 || label.length > 32) return "Use 3 to 32 characters.";
  if (!LABEL.test(label)) return "Use a-z, 0-9 and hyphens, not at the ends.";
  return "";
}

function consentTyped(name: string, account: string, expiresAt: number) {
  return {
    domain: { name: "ENS Name Owned Accounts", version: "1", chainId: SEPOLIA_ID },
    primaryType: "Consent",
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
      ],
      Consent: [
        { name: "node", type: "bytes32" },
        { name: "accountChainId", type: "uint256" },
        { name: "account", type: "address" },
        { name: "expiresAt", type: "uint256" },
      ],
    },
    message: {
      node: namehash(name),
      accountChainId: String(PAY_CHAIN_ID),
      account,
      expiresAt: String(expiresAt),
    },
  };
}

export function ClaimView() {
  const toast = useToast();
  const [installed, setInstalled] = useState<boolean | undefined>();
  const [account, setAccount] = useState<string | undefined>();
  const [chain, setChain] = useState<string | undefined>();
  const [service, setService] = useState<Service>("checking");
  const [label, setLabel] = useState("");
  const [availability, setAvailability] = useState<Availability>("idle");
  const [busy, setBusy] = useState<"" | "sign" | "register" | "wallet">("");
  const [message, setMessage] = useState("");
  const [done, setDone] = useState<Done | undefined>();
  const [fleet, setFleet] = useState<ReaderStatus[]>([]);
  const [fleetState, setFleetState] = useState<"loading" | "ready" | "error">("loading");
  const check = useRef(0);

  const refreshWallet = useCallback(async () => {
    const wallet = getWallet();
    setInstalled(!!wallet);
    if (!wallet) {
      setAccount(undefined);
      setChain(undefined);
      return;
    }
    try {
      const id = await wallet.request({ method: "eth_chainId" });
      setChain(typeof id === "string" ? id : undefined);
      if (isWalletDisconnected()) {
        setAccount(undefined);
        return;
      }
      const accounts = await wallet.request({ method: "eth_accounts" });
      const first = Array.isArray(accounts) ? accounts[0] : undefined;
      setAccount(typeof first === "string" && address.test(first) ? first : undefined);
    } catch {
      setMessage("The wallet could not be read. Reload and try again.");
    }
  }, []);

  useEffect(() => {
    void refreshWallet();
    const wallet = getWallet();
    const update = () => void refreshWallet();
    wallet?.on?.("accountsChanged", update);
    wallet?.on?.("chainChanged", update);
    const stop = onWalletChange(update);
    return () => {
      wallet?.removeListener?.("accountsChanged", update);
      wallet?.removeListener?.("chainChanged", update);
      stop();
    };
  }, [refreshWallet]);

  useEffect(() => {
    let active = true;
    fetch(`${CLAIM_API}/claim/status?label=probe-claims`, { cache: "no-store" })
      .then((response) => active && setService(response.ok ? "live" : "offline"))
      .catch(() => active && setService("offline"));
    readFleet(createEnsClient(), ENS_NAME)
      .then((readers) => {
        if (!active) return;
        setFleet(readers);
        setFleetState("ready");
      })
      .catch(() => active && setFleetState("error"));
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const value = label.trim().toLowerCase();
    if (!value) {
      setAvailability("idle");
      return;
    }
    if (labelProblem(value)) {
      setAvailability("invalid");
      return;
    }
    if (service !== "live") {
      const taken = fleet.some((r) => r.name.toLowerCase() === `${value}.${ENS_NAME}`);
      setAvailability(taken ? "taken" : "idle");
      return;
    }
    setAvailability("checking");
    const run = ++check.current;
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(
          `${CLAIM_API}/claim/status?label=${encodeURIComponent(value)}`,
          { cache: "no-store" },
        );
        const data = (await response.json()) as { available?: boolean };
        if (run !== check.current) return;
        setAvailability(response.ok ? (data.available ? "available" : "taken") : "error");
      } catch {
        if (run === check.current) setAvailability("error");
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [label, service, fleet]);

  async function connect(forcePrompt = false) {
    const wallet = getWallet();
    if (!wallet) return;
    setBusy("wallet");
    setMessage("");
    try {
      await requestAccounts(wallet, forcePrompt);
      await refreshWallet();
    } catch {
      setMessage("The wallet did not connect. You can try again.");
    } finally {
      setBusy("");
    }
  }

  async function disconnect() {
    setBusy("wallet");
    setMessage("");
    try {
      await revokeWalletSession(getWallet());
      setAccount(undefined);
    } finally {
      setBusy("");
    }
  }

  async function switchToSepolia() {
    const wallet = getWallet();
    if (!wallet) return;
    setBusy("wallet");
    setMessage("");
    try {
      try {
        await wallet.request({
          method: "wallet_switchEthereumChain",
          params: [{ chainId: SEPOLIA_HEX }],
        });
      } catch (error) {
        if (walletErrorCode(error) !== 4902) throw error;
        await wallet.request({
          method: "wallet_addEthereumChain",
          params: [
            {
              chainId: SEPOLIA_HEX,
              chainName: "Sepolia",
              nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
              rpcUrls: ["https://ethereum-sepolia-rpc.publicnode.com"],
            },
          ],
        });
      }
      await refreshWallet();
    } catch {
      setMessage("The network switch did not complete. You can try again.");
    } finally {
      setBusy("");
    }
  }

  async function claim() {
    const wallet = getWallet();
    const value = label.trim().toLowerCase();
    if (!wallet || !account || labelProblem(value)) return;
    const name = `${value}.${ENS_NAME}`;
    setMessage("");
    setBusy("sign");
    try {
      const expiresAt = Math.floor(Date.now() / 1000) + VALID_SECONDS;
      const signature = await wallet.request({
        method: "eth_signTypedData_v4",
        params: [account, JSON.stringify(consentTyped(name, account, expiresAt))],
      });
      if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
        throw new Error("The wallet did not return a supported signature.");
      }
      setBusy("register");
      const response = await fetch(`${CLAIM_API}/claim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          label: value,
          account,
          accountChainId: PAY_CHAIN_ID,
          expiresAt: String(expiresAt),
          signature,
        }),
      });
      const data = (await response.json()) as Partial<Done> & { message?: string };
      if (!response.ok || !data.name || !data.transactions) {
        throw new Error(data.message ?? "The registration did not complete.");
      }
      setDone({ name: data.name, account, transactions: data.transactions });
      toast({
        title: "Name claimed",
        body: data.name,
        tone: "success",
        links: [{ label: "ENS app", href: sepoliaScan.ensApp(data.name) }],
      });
    } catch (error) {
      const text =
        walletErrorCode(error) === 4001
          ? "You declined the signature. Nothing was registered."
          : error instanceof Error
            ? error.message
            : "The claim did not complete.";
      setMessage(text);
      toast({ title: "Claim failed", body: text, tone: "error" });
    } finally {
      setBusy("");
    }
  }

  const value = label.trim().toLowerCase();
  const onSepolia = chain === SEPOLIA_HEX;
  const ready = service === "live" && !!account && onSepolia && availability === "available" && !busy;

  return (
    <div className="sf-claim-shell">
      <div className="sf-claim-topbar">
        <div>
          <h1 className="sf-claim-title">Claim an agent name</h1>
          <p className="sf-claim-sub">
            Claim a subname under <code style={{ color: "var(--ink)" }}>{ENS_NAME}</code> on Ethereum Sepolia. Your
            wallet owns the subname and signs its ENSIP-28 consent.
          </p>
        </div>
        <span className={`sf-pill ${service === "live" ? "sf-pill-accent" : "sf-pill-warn"}`}>
          <span className={`sf-dot${service === "live" ? "" : " warn"}`} aria-hidden="true" />
          <span>{service === "live" ? "Registrar live" : service === "checking" ? "Checking…" : "Registrar offline"}</span>
        </span>
      </div>

      <section className="sf-claim-grid">
        {/* Left Column: Registration Form */}
        {done ? (
          <article className="sf-claim-card" aria-labelledby="claim-done-title">
            <div className="sf-claim-section">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px" }}>
                <h2 id="claim-done-title" style={{ fontSize: "20px", fontWeight: 600 }}>
                  You own {done.name}
                </h2>
                <span className="sf-pill sf-pill-accent">Claimed</span>
              </div>
              <p className="sf-hint">Registered on Ethereum Sepolia with your signed consent.</p>
              <dl className="sf-consent-preview">
                <div>
                  <dt>Name</dt>
                  <dd>{done.name}</dd>
                </div>
                <div>
                  <dt>Owner</dt>
                  <dd>{short(done.account)}</dd>
                </div>
                <div>
                  <dt>Consent</dt>
                  <dd>accounts[{PAY_CHAIN_ID}] lists this wallet</dd>
                </div>
              </dl>
              <div className="sf-inline-row">
                <Link className="sf-btn sf-btn-primary" href={`/market/?name=${encodeURIComponent(done.name)}`}>
                  Buy a read with this name
                </Link>
                <a className="sf-btn" href={sepoliaScan.ensApp(done.name)} target="_blank" rel="noreferrer">
                  ENS app ↗
                </a>
                {done.transactions[0] && (
                  <a
                    className="sf-btn"
                    href={`https://sepolia.etherscan.io/tx/${done.transactions[0]}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Etherscan ↗
                  </a>
                )}
              </div>
            </div>
          </article>
        ) : (
          <article className="sf-claim-card">
            <div className="sf-claim-section">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px" }}>
                <span className="sf-label-sm">1. Signing wallet</span>
                {account && (
                  <span className={`sf-pill ${onSepolia ? "sf-pill-accent" : "sf-pill-warn"}`}>
                    {short(account)} · {onSepolia ? "Sepolia" : "Wrong network"}
                  </span>
                )}
              </div>

              {installed === false ? (
                <p className="sf-hint">
                  No browser wallet detected. Open this page in a browser with an Ethereum wallet to sign ENSIP-28
                  consent.
                </p>
              ) : !account ? (
                <div className="sf-inline-row">
                  <button
                    type="button"
                    className="sf-btn sf-btn-sm"
                    disabled={busy === "wallet" || installed === undefined}
                    onClick={() => void connect(false)}
                  >
                    {busy === "wallet" ? "Connecting…" : "Connect wallet"}
                  </button>
                  <span className="sf-hint">Required to own the subname and sign consent.</span>
                </div>
              ) : (
                <>
                  {!onSepolia ? (
                    <div className="sf-inline-row">
                      <button
                        type="button"
                        className="sf-btn sf-btn-sm"
                        disabled={busy === "wallet"}
                        onClick={() => void switchToSepolia()}
                      >
                        {busy === "wallet" ? "Switching…" : "Switch to Sepolia"}
                      </button>
                      <span className="sf-hint">Signatures require Ethereum Sepolia; payments stay on Base Sepolia.</span>
                    </div>
                  ) : (
                    <p className="sf-hint">Ready on Ethereum Sepolia. The registrar pays registration gas.</p>
                  )}
                  <div className="sf-inline-row">
                    <button
                      type="button"
                      className="sf-btn sf-btn-sm"
                      disabled={busy === "wallet"}
                      onClick={() => void connect(true)}
                    >
                      {busy === "wallet" ? "Reconnecting…" : "Reconnect wallet"}
                    </button>
                    <button
                      type="button"
                      className="sf-btn sf-btn-sm"
                      disabled={busy === "wallet"}
                      onClick={() => void disconnect()}
                    >
                      Disconnect
                    </button>
                  </div>
                </>
              )}
            </div>

            <div className="sf-claim-section">
              <label htmlFor="claim-label" className="sf-label-sm">
                2. Choose subdomain
              </label>

              <div className="sf-claim-input-wrap">
                <input
                  id="claim-label"
                  type="text"
                  inputMode="text"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={32}
                  placeholder="agent-name"
                  value={label}
                  disabled={!!busy}
                  onChange={(event) => {
                    setLabel(event.target.value);
                    setMessage("");
                  }}
                  className="sf-claim-input"
                />
                <span className="sf-claim-suffix">.{ENS_NAME}</span>
                <span
                  className={`sf-claim-badge${
                    availability === "available"
                      ? " available"
                      : availability === "taken" || availability === "invalid" || availability === "error"
                        ? " taken"
                        : ""
                  }`}
                >
                  {availability === "idle"
                    ? "Enter name"
                    : availability === "checking"
                      ? "Checking…"
                      : availability === "available"
                        ? "Available"
                        : availability === "taken"
                          ? "Taken"
                          : availability === "invalid"
                            ? "Invalid"
                            : "Error"}
                </span>
              </div>

              <div className="sf-claim-helper">
                <span className="tabular-nums">
                  {availability === "invalid" ? labelProblem(value) : `${value.length} / 32 characters`}
                </span>
                <span>0.0000 ETH (gas sponsored)</span>
              </div>

              <div className="sf-claim-examples">
                <button type="button" className="sf-example-pill" onClick={() => setLabel("scout-09")}>
                  <span className="sf-mono-sm truncate" style={{ color: "var(--ink)" }}>
                    scout-09.{ENS_NAME}
                  </span>
                  <span className="sf-mono-sm" style={{ color: "var(--accent)", flexShrink: 0 }}>
                    Try
                  </span>
                </button>
                <button type="button" className="sf-example-pill" onClick={() => setLabel("reader-1")}>
                  <span className="sf-mono-sm truncate" style={{ color: "var(--ink)" }}>
                    reader-1.{ENS_NAME}
                  </span>
                  <span className="sf-mono-sm" style={{ color: "var(--muted)", flexShrink: 0 }}>
                    Check
                  </span>
                </button>
              </div>
            </div>

            <div className="sf-claim-section">
              <span className="sf-label-sm">3. ENSIP-28 consent typed data</span>
              <dl className="sf-consent-preview">
                <div>
                  <dt>Subname node</dt>
                  <dd>{value ? `${value}.${ENS_NAME}` : `—.${ENS_NAME}`}</dd>
                </div>
                <div>
                  <dt>Payment chain</dt>
                  <dd>Base Sepolia ({PAY_CHAIN_ID})</dd>
                </div>
                <div>
                  <dt>Signer / owner</dt>
                  <dd>{account ? short(account) : "Connect wallet"}</dd>
                </div>
              </dl>

              <button
                type="button"
                disabled={!ready}
                onClick={() => void claim()}
                className="sf-btn sf-btn-primary sf-claim-cta"
              >
                {busy === "sign"
                  ? "Waiting for wallet signature…"
                  : busy === "register"
                    ? "Registering on Sepolia…"
                    : "Sign and claim"}
              </button>

              {!ready && !busy && (
                <p className="sf-hint">
                  {service !== "live"
                    ? "Self-service claims are disabled in this deployment (registrar service offline)."
                    : !account
                      ? "Connect your wallet above."
                      : !onSepolia
                        ? "Switch your wallet to Ethereum Sepolia."
                        : availability !== "available"
                          ? "Pick an available 3–32 character subname."
                          : ""}
                </p>
              )}

              {message && (
                <p className="sf-claim-warn" role="alert">
                  {message}
                </p>
              )}
              <p className="sf-claim-warn">Sepolia testnet only. Does not reserve mainnet ENS.</p>
            </div>
          </article>
        )}

        {/* Right Column: Live Sepolia Subregistry & Registered Fleet */}
        <article className="sf-claim-card">
          <div className="sf-panel-head">
            <span className="sf-label-sm">Live subnames under {ENS_NAME} (Sepolia)</span>
            <Link href="/agents/" className="sf-mono-sm" style={{ color: "var(--accent)" }}>
              Open full directory ↗
            </Link>
          </div>

          <div className="sf-claim-table-wrap">
            {fleetState === "loading" ? (
              <div className="sf-claim-section">
                <div className="skeleton" />
                <div className="skeleton short" />
              </div>
            ) : fleetState === "error" ? (
              <div className="sf-claim-section">
                <p className="sf-hint">Could not reach Sepolia Universal Resolver right now.</p>
              </div>
            ) : fleet.length === 0 ? (
              <div className="sf-claim-section">
                <p className="sf-hint">No subnames resolved yet.</p>
              </div>
            ) : (
              <table className="sf-claim-table">
                <thead>
                  <tr>
                    <th>Subname</th>
                    <th>Owner account</th>
                    <th>ENSIP-28</th>
                    <th>Inspect</th>
                  </tr>
                </thead>
                <tbody>
                  {fleet.map((reader) => (
                    <tr key={reader.name}>
                      <td>{reader.name}</td>
                      <td>
                        <a href={sepoliaScan.address(reader.account)} target="_blank" rel="noreferrer">
                          {short(reader.account)}
                        </a>
                      </td>
                      <td>
                        <span className={`sf-pill ${reader.verified ? "sf-pill-accent" : "sf-pill-warn"}`}>
                          {reader.verified ? `Valid until ${day(reader.expiresAt)}` : reader.reason}
                        </span>
                      </td>
                      <td>
                        <Link href={`/agents/?name=${encodeURIComponent(reader.name)}`}>Profile →</Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="sf-claim-section">
            <span className="sf-label-sm">How verification works</span>
            <p className="sf-hint">
              Signing grants consent for <code style={{ color: "var(--ink)" }}>accounts[{PAY_CHAIN_ID}]</code> without
              moving funds. When your agent pays an x402 quote and attaches its ENS name, the gateway verifies the
              signature and displays the verified subname on the completion receipt.
            </p>
          </div>
        </article>
      </section>
    </div>
  );
}
