"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { namehash } from "viem";
import { ENS_NAME, sepoliaScan } from "./ens";
import { useToast } from "./toast";
import { address, getWallet, walletErrorCode } from "./wallet";

const CLAIM_API = "/claim-api";
const SEPOLIA_HEX = "0xaa36a7";
const SEPOLIA_ID = 11155111;
const PAY_CHAIN_ID = 84532;
const VALID_SECONDS = 365 * 24 * 3600;
const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

type Service = "checking" | "live" | "offline";
type Availability = "idle" | "checking" | "available" | "taken" | "invalid" | "error";
type Done = { name: string; account: string; transactions: string[] };

const short = (value: string) => `${value.slice(0, 8)}…${value.slice(-6)}`;

function labelProblem(label: string): string {
  if (label.length < 3 || label.length > 32) return "Use 3 to 32 characters.";
  if (!LABEL.test(label)) return "Use a-z, 0-9 and hyphens, not at the ends.";
  return "";
}

/** The ENSIP-28 consent the wallet signs. Its domain chain is where the records live. */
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
  const check = useRef(0);

  const refreshWallet = useCallback(async () => {
    const wallet = getWallet();
    setInstalled(!!wallet);
    if (!wallet) return;
    try {
      const accounts = await wallet.request({ method: "eth_accounts" });
      const first = Array.isArray(accounts) ? accounts[0] : undefined;
      setAccount(typeof first === "string" && address.test(first) ? first : undefined);
      const id = await wallet.request({ method: "eth_chainId" });
      setChain(typeof id === "string" ? id : undefined);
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
    return () => {
      wallet?.removeListener?.("accountsChanged", update);
      wallet?.removeListener?.("chainChanged", update);
    };
  }, [refreshWallet]);

  useEffect(() => {
    let active = true;
    fetch(`${CLAIM_API}/claim/status?label=probe-claims`, { cache: "no-store" })
      .then((response) => active && setService(response.ok ? "live" : "offline"))
      .catch(() => active && setService("offline"));
    return () => {
      active = false;
    };
  }, []);

  // Look up availability after the person stops typing.
  useEffect(() => {
    const value = label.trim().toLowerCase();
    if (!value) return setAvailability("idle");
    if (labelProblem(value)) return setAvailability("invalid");
    if (service !== "live") return setAvailability("idle");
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
    }, 350);
    return () => clearTimeout(timer);
  }, [label, service]);

  async function connect() {
    const wallet = getWallet();
    if (!wallet) return;
    setBusy("wallet");
    setMessage("");
    try {
      await wallet.request({ method: "eth_requestAccounts" });
      await refreshWallet();
    } catch {
      setMessage("The wallet did not connect. You can try again.");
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

  const hint =
    availability === "invalid"
      ? { tone: "bad", text: labelProblem(value) }
      : availability === "checking"
        ? { tone: "", text: "Checking…" }
        : availability === "available"
          ? { tone: "ok", text: `${value}.${ENS_NAME} is available.` }
          : availability === "taken"
            ? { tone: "bad", text: `${value}.${ENS_NAME} is taken.` }
            : availability === "error"
              ? { tone: "bad", text: "Could not check availability. Try again." }
              : { tone: "", text: "" };

  if (done) {
    return (
      <section className="panel claim-done" aria-labelledby="claim-done-title">
        <div className="row-head">
          <div>
            <h2 id="claim-done-title">You own {done.name}</h2>
            <p className="muted">Registered on Ethereum Sepolia with your signed consent.</p>
          </div>
          <span className="badge ok">Claimed</span>
        </div>
        <dl>
          <dt>Name</dt>
          <dd>{done.name}</dd>
          <dt>Owner</dt>
          <dd>{short(done.account)}</dd>
          <dt>Consent</dt>
          <dd>accounts[{PAY_CHAIN_ID}] lists this wallet</dd>
        </dl>
        <div className="claim-row">
          <Link className="btn btn-primary" href={`/market?name=${encodeURIComponent(done.name)}`}>
            Buy a read with this name
          </Link>
          <a className="btn" href={sepoliaScan.ensApp(done.name)} target="_blank" rel="noreferrer">
            Open in the ENS app
          </a>
          <a
            className="btn"
            href={`https://sepolia.etherscan.io/tx/${done.transactions[0]}`}
            target="_blank"
            rel="noreferrer"
          >
            Registration transaction
          </a>
        </div>
      </section>
    );
  }

  return (
    <section className="panel claim-grid" aria-labelledby="claim-title">
      <div className="row-head">
        <div>
          <h2 id="claim-title">Claim a subname</h2>
          <p className="muted">
            You sign one consent. The registrar pays the gas and registers the name to your wallet.
          </p>
        </div>
        <span className={`badge ${service === "live" ? "ok" : "warn"}`}>
          {service === "live" ? "Open" : service === "checking" ? "Checking…" : "Not live yet"}
        </span>
      </div>

      {service === "offline" && (
        <p className="field-hint" role="status">
          Self-service claims are not switched on for this deployment yet. The registrar service
          needs one owner grant first, so nothing here can be submitted. You can still read the{" "}
          <Link href="/agents">existing agent names</Link>.
        </p>
      )}

      <div className="market-field">
        <span className="field-label">1. Wallet</span>
        {installed === false ? (
          <p className="field-hint" role="status">
            No browser wallet detected. Open this page in a browser with an Ethereum wallet.
          </p>
        ) : !account ? (
          <div className="claim-row">
            <button className="btn btn-primary" type="button" disabled={busy === "wallet" || installed === undefined} onClick={() => void connect()}>
              {busy === "wallet" ? "Connecting…" : "Connect wallet"}
            </button>
            <span className="muted">Wallet not connected</span>
          </div>
        ) : (
          <div className="claim-row">
            <span className="badge ok">{short(account)}</span>
            {onSepolia ? (
              <span className="badge ok">Sepolia</span>
            ) : (
              <button className="btn btn-primary" type="button" disabled={busy === "wallet"} onClick={() => void switchToSepolia()}>
                {busy === "wallet" ? "Switching…" : "Switch to Sepolia"}
              </button>
            )}
          </div>
        )}
        <p className="field-hint">
          The wallet must be on Ethereum Sepolia while it signs. Wallets refuse to sign for a chain
          they are not on. Your payments stay on Base Sepolia.
        </p>
      </div>

      <div className="market-field">
        <label htmlFor="claim-label">2. Pick a name</label>
        <div className="claim-input">
          <input
            id="claim-label"
            type="text"
            inputMode="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={32}
            placeholder="my-agent"
            value={label}
            disabled={!!busy}
            aria-describedby="claim-hint"
            aria-invalid={availability === "invalid" || availability === "taken"}
            onChange={(event) => setLabel(event.target.value)}
          />
          <span className="claim-suffix">.{ENS_NAME}</span>
        </div>
        <p id="claim-hint" className="claim-status" data-tone={hint.tone} aria-live="polite">
          {hint.text}
        </p>
      </div>

      <div className="claim-row">
        <button className="btn btn-primary" type="button" disabled={!ready} onClick={() => void claim()}>
          {busy === "sign" ? "Waiting for signature…" : busy === "register" ? "Registering…" : "Sign and claim"}
        </button>
        {!ready && !busy && (
          <span className="muted">
            {service !== "live"
              ? "Claims are not open."
              : !account
                ? "Connect a wallet."
                : !onSepolia
                  ? "Switch to Sepolia."
                  : availability !== "available"
                    ? "Pick an available name."
                    : ""}
          </span>
        )}
      </div>
      {message && (
        <p className="claim-status" data-tone="bad" role="alert">
          {message}
        </p>
      )}
      <p className="field-hint">
        What you sign: the name&apos;s node, your account, the chain your payments use ({PAY_CHAIN_ID}),
        and an expiry one year out. It lets the gateway confirm the name is yours. It moves no funds.
      </p>
    </section>
  );
}
