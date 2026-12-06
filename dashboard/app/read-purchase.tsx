"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useToast } from "./toast";
import { X402Steps } from "./x402-steps";
import { namehash } from "viem";
import { Rebates, rememberRebate } from "./rebates";
import { classifyFailure } from "./reconcile-status";
import {
  address,
  chainId,
  getWallet,
  hash,
  money,
  tokenBalance,
  useWallet,
  walletAccount,
  walletErrorCode,
  WalletOnboarding,
  type Network,
} from "./wallet";

const PATH = "/v1/chat/completions";
const STORAGE = "splitfill.pending-read.v1";
/** /publish leaves the founder's answer here after one payment published and read. */
export const FOUNDER_ANSWER = "splitfill.founder-answer.v1";
const CHAIN = "eip155:84532";
const USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const localChain = "eip155:31337";
const pollInterval = 4000;
const maxRetryDelay = 30000;
const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;
const baseNetwork: Network = {
  network: CHAIN,
  asset: USDC,
  name: "USDC",
  chainId: 84532,
  label: "Base Sepolia",
};

type Pool = { pool_id: string; model: string; epoch: number };
type Requirement = {
  network: string;
  scheme: string;
  asset: string;
  amount: string;
  payTo: string;
  extra: {
    name: string;
    version: string;
    assetTransferMethod: string;
    splitfill: {
      poolId: string;
      epoch: number;
      noncePrefix: string;
      vault?: string;
      quoteExpiresAt: number;
    };
  };
};
type WireQuote = {
  x402Version: number;
  resource: { url: string };
  accepts: Requirement[];
};
type RequestBody = {
  model: string;
  messages: { role: "user"; content: string }[];
};
type Purchase = {
  body: RequestBody;
  pool: string;
  epoch: number;
  payer: string;
  amount: string;
  proof: string;
  name?: string;
  statusUrl?: string;
  network?: string;
  vault?: string;
};
type Result = {
  answer: string;
  transaction: string;
  vault?: string;
  amount: string;
  verifiedName?: string;
};
type Offer = {
  terms: Requirement;
  resource: WireQuote["resource"];
  body: RequestBody;
};

const fields = (entries: [string, string][]) =>
  entries.map(([name, type]) => ({ name, type }));
function receipt(response: Response): unknown {
  const header = response.headers.get("PAYMENT-RESPONSE");
  if (!header)
    throw new Error("The response did not include a payment receipt.");
  return JSON.parse(atob(header));
}

function checkLocation(purchase: Purchase, path: string): boolean {
  const prefix = `/v1/pools/${purchase.pool}/operations/${purchase.epoch}/`;
  return (
    path.startsWith(prefix) && /^[a-f0-9]{64}$/.test(path.slice(prefix.length))
  );
}

function savedPurchase(key: string): Purchase | undefined {
  const saved = localStorage.getItem(key);
  return saved ? JSON.parse(saved) : undefined;
}

class RetryStatusError extends Error {}

export function ReadPurchase({
  pool,
  verifiedPayTo,
}: {
  pool: Pool;
  verifiedPayTo?: string;
}) {
  const [question, setQuestion] = useState("");
  const [ensName, setEnsName] = useState("");
  // /claim links here with ?name=<claimed name>.
  useEffect(() => {
    const fromLink = new URLSearchParams(location.search).get("name");
    if (fromLink && /^[a-z0-9.-]{3,253}$/i.test(fromLink)) setEnsName(fromLink.toLowerCase());
  }, []);
  const [network, selectNetwork] = useState<Network>(baseNetwork);
  const walletState = useWallet(network);
  const refreshWallet = walletState.refresh;
  const [networkReady, setNetworkReady] = useState(false);
  const [offer, setOffer] = useState<Offer>();
  const [purchase, setPurchase] = useState<Purchase>();
  const [result, setResult] = useState<Result>();
  const [status, setStatus] = useState("");
  const toast = useToast();
  const toasted = useRef("");
  const [busy, setBusy] = useState(false);
  const [reconnectWallet, setReconnectWallet] = useState(false);
  const [nowSeconds, setNowSeconds] = useState(0);

  useEffect(() => {
    if (!offer || purchase) return;
    const tick = () => setNowSeconds(Math.floor(Date.now() / 1000));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [offer, purchase]);

  const storageKey =
    network.chainId === 31337 ? `${STORAGE}.${network.asset}` : STORAGE;

  useEffect(() => {
    if (
      location.hostname === "127.0.0.1" ||
      location.hostname === "localhost"
    ) {
      fetch("/local-market.json", { cache: "no-store" })
        .then((response) => (response.ok ? response.json() : null))
        .then((config) => {
          if (
            config?.network === localChain &&
            config.dashboard === location.origin &&
            address.test(config.asset) &&
            address.test(config.recipient)
          ) {
            selectNetwork({
              network: localChain,
              asset: config.asset.toLowerCase(),
              name: "SplitFill Test USDC",
              chainId: 31337,
              label: "local Anvil",
              recipient: config.recipient.toLowerCase(),
              rpc: config.rpc,
            });
          }
        })
        .catch(() => {})
        .finally(() => setNetworkReady(true));
    } else {
      setNetworkReady(true);
    }
  }, []);

  useEffect(() => {
    if (!networkReady) return;
    try {
      setPurchase(savedPurchase(storageKey));
    } catch {
      setStatus("Saved payment state could not be loaded.");
    }
  }, [networkReady, storageKey]);

  // A founder who published and read in one payment lands here with its answer.
  useEffect(() => {
    if (!networkReady) return;
    try {
      const saved = JSON.parse(sessionStorage.getItem(FOUNDER_ANSWER) ?? "null");
      if (saved?.pool !== pool.pool_id) return;
      sessionStorage.removeItem(FOUNDER_ANSWER);
      if (
        typeof saved.answer !== "string" ||
        !hash.test(saved.transaction) ||
        !/^[1-9][0-9]*$/.test(saved.amount)
      )
        return;
      setResult({
        answer: saved.answer,
        transaction: saved.transaction,
        vault: hash.test(saved.vaultTransaction ?? "") ? saved.vaultTransaction : undefined,
        amount: saved.amount,
      });
      if (
        address.test(saved.vault ?? "") &&
        address.test(saved.payer ?? "") &&
        Number.isSafeInteger(saved.epoch) &&
        /^[1-9][0-9]*$/.test(saved.paid ?? "")
      )
        rememberRebate(storageKey, {
          pool: saved.pool,
          epoch: saved.epoch,
          payer: saved.payer,
          paid: saved.paid,
          vault: saved.vault,
        });
    } catch {
      sessionStorage.removeItem(FOUNDER_ANSWER);
    }
  }, [networkReady, pool.pool_id, storageKey]);

  function remember(next: Purchase) {
    localStorage.setItem(storageKey, JSON.stringify(next));
    setPurchase(next);
  }

  async function quote() {
    if (!question.trim() || purchase) return;
    setOffer(undefined);
    setStatus("");
    setBusy(true);
    try {
      const body: RequestBody = {
        model: pool.model,
        messages: [{ role: "user", content: question.trim() }],
      };
      const response = await fetch(PATH, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-SplitFill-Pool": pool.pool_id,
        },
        body: JSON.stringify(body),
      });
      const challenge = response.headers.get("PAYMENT-REQUIRED");
      if (response.status !== 402 || !challenge)
        throw new Error("This pool cannot quote a read right now.");
      const wire: WireQuote = JSON.parse(atob(challenge));
      const terms = wire.accepts.find(
        (item) => item.scheme === "exact" && item.network === network.network,
      );
      if (
        wire.x402Version !== 2 ||
        wire.resource.url !== location.origin + PATH ||
        !terms ||
        terms.asset.toLowerCase() !== network.asset ||
        !address.test(terms.payTo) ||
        (network.recipient &&
          terms.payTo.toLowerCase() !== network.recipient) ||
        (verifiedPayTo &&
          terms.payTo.toLowerCase() !== verifiedPayTo.toLowerCase()) ||
        !/^[1-9][0-9]{0,76}$/.test(terms.amount) ||
        terms.extra.name !== network.name ||
        terms.extra.version !== "2" ||
        terms.extra.assetTransferMethod !== "eip3009" ||
        terms.extra.splitfill.poolId !== pool.pool_id ||
        terms.extra.splitfill.epoch !== pool.epoch ||
        !/^0x[0-9a-f]{32}$/.test(terms.extra.splitfill.noncePrefix)
      )
        throw new Error("The gateway returned an unsupported payment quote.");
      setOffer({ terms, body, resource: wire.resource });
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : "Could not get a quote.",
      );
    } finally {
      setBusy(false);
    }
  }

  const reconcile = useCallback(
    async (current: Purchase, signal: AbortSignal) => {
      if (current.statusUrl && !checkLocation(current, current.statusUrl)) {
        throw new Error("The saved operation link could not be verified.");
      }
      const payment: Record<string, string> = {
        "PAYMENT-SIGNATURE": current.proof,
      };
      if (current.name) {
        payment["X-SplitFill-Name"] = current.name;
      }
      const response = current.statusUrl
        ? await fetch(current.statusUrl, {
            headers: payment,
            cache: "no-store",
            redirect: "error",
            signal,
          })
        : await fetch(PATH, {
            method: "POST",
            headers: {
              ...payment,
              "X-SplitFill-Pool": current.pool,
              "Content-Type": "application/json",
              Prefer: "respond-async",
            },
            body: JSON.stringify(current.body),
            redirect: "error",
            signal,
          });
      const isCurrent = () =>
        !signal.aborted && savedPurchase(storageKey)?.proof === current.proof;

      if (response.status === 202) {
        const { status_url } = await response.json();
        if (typeof status_url !== "string" || !checkLocation(current, status_url))
          throw new Error(
            "The operation link could not be verified. Your original authorization is saved.",
          );
        if (!isCurrent()) return;
        if (current.statusUrl !== status_url) {
          localStorage.setItem(
            storageKey,
            JSON.stringify({ ...current, statusUrl: status_url }),
          );
        }
        setStatus(
          "Payment is confirming. This page checks automatically. You can return later.",
        );
        const seconds = Number(response.headers.get("Retry-After"));
        return Number.isFinite(seconds) && seconds > 0
          ? Math.min(60000, Math.max(pollInterval, seconds * 1000))
          : pollInterval;
      }

      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: string;
          detail?: string;
        } | null;
        const outcome = classifyFailure(
          response.status,
          body?.error || body?.detail,
          Boolean(current.statusUrl),
        );
        if (outcome.kind === "clear") {
          if (!isCurrent()) return;
          localStorage.removeItem(storageKey);
          setPurchase(undefined);
          setOffer(undefined);
          setStatus(outcome.status);
          return;
        }
        throw new RetryStatusError(outcome.status);
      }

      const confirmation = receipt(response) as {
        success?: boolean;
        transaction?: string;
        vaultTransaction?: string;
        amount?: string;
        network?: string;
        payer?: string;
      };
      if (
        confirmation.success !== true ||
        confirmation.network !== (current.network ?? CHAIN) ||
        confirmation.payer?.toLowerCase() !== current.payer.toLowerCase() ||
        confirmation.amount !== current.amount ||
        !confirmation.transaction ||
        !hash.test(confirmation.transaction) ||
        (confirmation.vaultTransaction &&
          !hash.test(confirmation.vaultTransaction))
      )
        throw new Error(
          "The receipt could not be verified. Your original authorization is saved.",
        );
      const output: {
        choices?: { message?: { content?: string } }[];
        splitfill?: { verified_name?: string };
      } = await response.json();
      if (!isCurrent()) return;
      setResult({
        answer: output.choices?.[0]?.message?.content ?? "",
        transaction: confirmation.transaction,
        vault: confirmation.vaultTransaction,
        amount: current.amount,
        verifiedName: output.splitfill?.verified_name,
      });
      if (current.vault && address.test(current.vault)) {
        try {
          rememberRebate(storageKey, {
            pool: current.pool,
            epoch: current.epoch,
            payer: current.payer,
            paid: current.amount,
            vault: current.vault,
          });
        } catch {
          setStatus(
            "Payment confirmed. The rebate record could not be saved on this device.",
          );
          return;
        }
      }
      void refreshWallet();
      setStatus("Payment confirmed.");
      setOffer(undefined);
    },
    [refreshWallet, storageKey],
  );

  useEffect(() => {
    if (!purchase || result || !networkReady) return;
    let stopped = false;
    let nextCheck: number | undefined;
    let request: AbortController | undefined;
    let retryDelay = pollInterval;

    async function poll(proof: string) {
      const controller = new AbortController();
      request = controller;
      const deadline = window.setTimeout(() => controller.abort(), 15000);
      const check = async () => {
        const current = savedPurchase(storageKey);
        if (current?.proof !== proof) {
          if (!stopped) {
            setPurchase(current);
            setStatus("");
          }
          return;
        }
        return reconcile(current, controller.signal);
      };
      let delay: number | undefined;
      try {
        delay = navigator.locks
          ? await navigator.locks.request(
              storageKey,
              { signal: controller.signal },
              check,
            )
          : await check();
        retryDelay = pollInterval;
      } catch (error) {
        if (stopped) return;
        setStatus(
          error instanceof RetryStatusError
            ? error.message
            : "Could not reach the gateway to check payment status. This page will retry using your saved authorization.",
        );
        delay = retryDelay;
        retryDelay = Math.min(maxRetryDelay, retryDelay * 2);
      } finally {
        window.clearTimeout(deadline);
      }
      if (!stopped && delay !== undefined) {
        nextCheck = window.setTimeout(() => void poll(proof), delay);
      }
    }

    setStatus("Checking your saved payment…");
    void poll(purchase.proof);
    return () => {
      stopped = true;
      window.clearTimeout(nextCheck);
      request?.abort();
    };
  }, [networkReady, purchase, reconcile, result, storageKey]);

  async function authorize() {
    if (!offer || purchase) return;
    setBusy(true);
    setStatus("");
    try {
      if (localStorage.getItem(storageKey))
        throw new Error(
          "A saved purchase already exists. Reload the page to resume it.",
        );
      const wallet = getWallet();
      if (!wallet)
        throw new Error("Open this page in a browser with an Ethereum wallet.");
      const account = await walletAccount(wallet, network);
      if (
        (await tokenBalance(wallet, network, account)) <
        BigInt(offer.terms.amount)
      )
        throw new Error(
          "This wallet has insufficient test USDC for the quote.",
        );

      const { terms, resource, body } = offer;
      const { quoteExpiresAt, noncePrefix, epoch, vault } = terms.extra.splitfill;
      const now = Math.floor(Date.now() / 1000);
      if (
        !Number.isSafeInteger(quoteExpiresAt) ||
        quoteExpiresAt <= now ||
        quoteExpiresAt > now + 65
      )
        throw new Error(
          "This quote expired. Request a new one before signing.",
        );
      const random = Array.from(
        crypto.getRandomValues(new Uint8Array(16)),
        (value) => value.toString(16).padStart(2, "0"),
      ).join("");
      const authorization = {
        from: account,
        to: terms.payTo,
        value: terms.amount,
        validAfter: String(now - 5),
        validBefore: String(quoteExpiresAt),
        nonce: noncePrefix + random,
      };
      const typed = {
        domain: {
          name: network.name,
          version: "2",
          chainId: network.chainId,
          verifyingContract: terms.asset,
        },
        primaryType: "TransferWithAuthorization",
        types: {
          EIP712Domain: fields([
            ["name", "string"],
            ["version", "string"],
            ["chainId", "uint256"],
            ["verifyingContract", "address"],
          ]),
          TransferWithAuthorization: fields([
            ["from", "address"],
            ["to", "address"],
            ["value", "uint256"],
            ["validAfter", "uint256"],
            ["validBefore", "uint256"],
            ["nonce", "bytes32"],
          ]),
        },
        message: authorization,
      };
      const signature = await wallet.request({
        method: "eth_signTypedData_v4",
        params: [account, JSON.stringify(typed)],
      });
      if (
        typeof signature !== "string" ||
        !/^0x[0-9a-fA-F]{130}$/.test(signature)
      )
        throw new Error("The wallet did not return a supported signature.");

      let claimedName: string | undefined;
      const trimmedName = ensName.trim().toLowerCase();
      if (trimmedName) {
        if (!trimmedName.includes(".")) {
          throw new Error("Enter a full ENS name such as reader.splitfill.eth.");
        }
        claimedName = trimmedName;
      }

      setReconnectWallet(false);
      const proof = btoa(
        JSON.stringify({
          x402Version: 2,
          resource,
          accepted: terms,
          payload: { authorization, signature },
        }),
      );
      const next: Purchase = {
        pool: pool.pool_id,
        epoch,
        body,
        payer: account,
        amount: terms.amount,
        network: network.network,
        vault,
        proof,
        name: claimedName,
      };
      if (!navigator.locks)
        throw new Error("This browser cannot safely save payment state.");
      await navigator.locks.request(storageKey, () => {
        if (localStorage.getItem(storageKey)) {
          throw new Error(
            "Another tab already saved a purchase. Reload to resume it.",
          );
        }
        remember(next);
      });
    } catch (error) {
      if (walletErrorCode(error) === 4100) {
        setReconnectWallet(true);
        setStatus(
          "Reconnect your wallet on this network, then review a new quote.",
        );
      } else {
        setStatus(
          error instanceof Error ? error.message : "Wallet authorization failed.",
        );
      }
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!result) return;
    const key = `ok:${result.transaction}`;
    if (toasted.current === key) return;
    toasted.current = key;
    toast({
      tone: "success",
      title: "Payment confirmed",
      body: result.verifiedName ? `Paid as ${result.verifiedName}.` : "Your answer is ready.",
      links: [
        { label: "Transfer", href: `https://sepolia.basescan.org/tx/${result.transaction}` },
        ...(result.vault ? [{ label: "Vault record", href: `https://sepolia.basescan.org/tx/${result.vault}` }] : []),
      ],
    });
  }, [result, toast]);

  useEffect(() => {
    if (
      !status ||
      !/could not|expired|rejected|failed|unavailable|no payment|insufficient|already joined|waking up|changed before|refused/i.test(
        status,
      )
    )
      return;
    if (toasted.current === `err:${status}`) return;
    toasted.current = `err:${status}`;
    toast({ tone: "error", title: "Something needs your attention", body: status });
  }, [status, toast]);

  function clearCompleted() {
    if (purchase && savedPurchase(storageKey)?.proof === purchase.proof) {
      localStorage.removeItem(storageKey);
    }
    setResult(undefined);
    setPurchase(undefined);
    setStatus("");
  }

  function discardPending() {
    if (purchase && savedPurchase(storageKey)?.proof === purchase.proof) {
      localStorage.removeItem(storageKey);
    } else if (!purchase) {
      localStorage.removeItem(storageKey);
    }
    setOffer(undefined);
    setPurchase(undefined);
    setStatus("");
  }

  async function copyText(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast({ tone: "success", title: `${label} copied`, body: value });
    } catch {
      toast({
        tone: "error",
        title: "Could not copy",
        body: "Select the value and copy it by hand.",
      });
    }
  }

  const activeOffer =
    offer &&
    offer.terms.extra.splitfill.poolId === pool.pool_id &&
    !purchase
      ? offer
      : undefined;
  const quoteRemaining =
    activeOffer && nowSeconds > 0
      ? activeOffer.terms.extra.splitfill.quoteExpiresAt - nowSeconds
      : undefined;
  const quoteExpired = quoteRemaining !== undefined && quoteRemaining <= 0;
  const neededAmount = activeOffer ? BigInt(activeOffer.terms.amount) : 0n;
  const guardReason = !activeOffer
    ? ""
    : !walletState.state.installed
      ? "Open this page in a browser with an Ethereum wallet to authorize."
      : !walletState.state.account
        ? "Connect your wallet above before signing."
        : walletState.state.chain !== chainId(network)
          ? `Switch your wallet to ${network.label} above.`
          : walletState.state.balance === undefined
            ? "Checking your test USDC balance…"
            : walletState.state.balance < neededAmount
              ? `Insufficient test USDC: wallet holds ${money(walletState.state.balance.toString())}, quote needs ${money(activeOffer.terms.amount)}.`
              : quoteExpired
                ? "This quote expired. Request a fresh price before signing."
                : "";
  const isErrorStatus = Boolean(
    status &&
      /could not|expired|rejected|failed|unavailable|no payment|insufficient|already joined|waking up|changed before|refused/i.test(
        status,
      ),
  );

  return (
    <div className="purchase-section" aria-labelledby="purchase-title">
      <div className="purchase-section-head">
        <h3 id="purchase-title">Buy a read</h3>
        <p>
          Use a funded wallet on {network.label}. Your browser saves the signed
          authorization so you can refresh or come back without paying twice.
        </p>
      </div>
      <X402Steps
        offer={!!offer}
        purchase={!!purchase}
        result={!!result}
        busy={busy}
        network={network.label}
      />
      {network.rpc && (
        <p className="field-hint">
          Local RPC <code>{network.rpc}</code> · Chain ID {network.chainId}
        </p>
      )}
      <WalletOnboarding
        network={network}
        wallet={walletState}
        needed={activeOffer?.terms.amount}
        onReconnect={
          reconnectWallet
            ? () => {
                setReconnectWallet(false);
                if (offer) {
                  setOffer(undefined);
                  setStatus("Wallet reconnected. Review a new quote.");
                }
              }
            : undefined
        }
      />
      {networkReady && !purchase && (
        <form
          className="purchase-form"
          onSubmit={(event) => {
            event.preventDefault();
            void quote();
          }}
        >
          <div className="market-field">
            <label htmlFor="paid-ens-name">ENS name (optional)</label>
            <input
              id="paid-ens-name"
              type="text"
              placeholder="reader-1.splitfill.eth"
              value={ensName}
              maxLength={253}
              disabled={busy}
              onChange={(event) => setEnsName(event.target.value)}
            />
            <p className="field-hint">
              Your name shows as verified on the receipt when it lists this
              wallet with a signed consent. <a href="/claim">Claim one</a>.
            </p>
          </div>
          <div className="market-field">
            <label htmlFor="paid-question">Question about this document</label>
            <textarea
              id="paid-question"
              placeholder="What changed in the latest period?"
              value={question}
              maxLength={2000}
              required
              disabled={busy}
              onChange={(event) => {
                setQuestion(event.target.value);
                setOffer(undefined);
              }}
            />
          </div>
          <div className="purchase-form-actions">
            <button
              className={`btn${activeOffer ? "" : " btn-primary"}`}
              disabled={busy || !question.trim()}
              type="submit"
            >
              {busy && !activeOffer
                ? "Requesting price…"
                : activeOffer
                  ? "Refresh price"
                  : "Review price"}
            </button>
            {!busy && !question.trim() && (
              <span className="field-hint">Type a question to review the price.</span>
            )}
          </div>
        </form>
      )}
      {activeOffer && (
        <div className="purchase-review" aria-live="polite">
          <div className="purchase-review-head">
            <div>
              <span className="field-hint">Quoted x402 payment</span>
              <div>
                <strong>{money(activeOffer.terms.amount)} test USDC</strong>
              </div>
            </div>
            {quoteRemaining !== undefined && (
              <span
                className={`badge${quoteExpired ? " warn" : quoteRemaining <= 15 ? " warn" : " ok"}`}
              >
                {quoteExpired
                  ? "Quote expired"
                  : `Expires in ${quoteRemaining}s`}
              </span>
            )}
          </div>
          <dl className="market-facts">
            <div>
              <dt>Recipient (payTo)</dt>
              <dd>
                <code title={activeOffer.terms.payTo}>
                  {short(activeOffer.terms.payTo)}
                </code>{" "}
                {verifiedPayTo && (
                  <span className="badge ok">matches ENS</span>
                )}
              </dd>
            </div>
            <div>
              <dt>Pool &amp; epoch</dt>
              <dd>
                <code>{short(pool.pool_id)}</code> · Epoch {pool.epoch}
              </dd>
            </div>
          </dl>
          <div className="purchase-form-actions">
            <button
              className="btn btn-primary"
              disabled={busy || Boolean(guardReason)}
              type="button"
              onClick={() => void authorize()}
            >
              {busy ? "Signing…" : "Authorize payment"}
            </button>
            {quoteExpired && (
              <button
                className="btn"
                disabled={busy}
                type="button"
                onClick={() => void quote()}
              >
                Request fresh price
              </button>
            )}
          </div>
          {guardReason && <p className="purchase-guard">{guardReason}</p>}
        </div>
      )}
      {purchase && !result && (
        <div className="purchase-pending" aria-live="polite">
          <div className="purchase-review-head">
            <div className="wallet-meta">
              <span className="live-dot" aria-hidden="true" />
              <h4>Settlement confirming</h4>
            </div>
            <span className="badge">{network.label}</span>
          </div>
          <dl className="market-facts">
            <div>
              <dt>Pool</dt>
              <dd>
                <code>{short(purchase.pool)}</code>
                {purchase.pool !== pool.pool_id ? " (other pool)" : ""}
              </dd>
            </div>
            <div>
              <dt>Wallet</dt>
              <dd>
                <code>{short(purchase.payer)}</code>
                {walletState.state.account &&
                purchase.payer.toLowerCase() !== walletState.state.account.toLowerCase()
                  ? " (other wallet)"
                  : ""}
              </dd>
            </div>
            <div>
              <dt>Question</dt>
              <dd>{purchase.body.messages[0]?.content}</dd>
            </div>
            <div>
              <dt>Authorized amount</dt>
              <dd>{money(purchase.amount)} test USDC</dd>
            </div>
            {purchase.name && (
              <div>
                <dt>Claimed ENS name</dt>
                <dd>{purchase.name}</dd>
              </div>
            )}
          </dl>
          <p className="wallet-note">
            {purchase.statusUrl
              ? "Your signed EIP-3009 authorization is confirming on the gateway. You can close or reload this tab, or dismiss this check to start another read."
              : "No settlement operation is queued on the gateway yet. Cancelling clears this saved request so you can request a fresh quote."}
          </p>
          <div className="purchase-form-actions">
            <button className="btn" type="button" onClick={discardPending}>
              {purchase.statusUrl ? "Dismiss pending check" : "Cancel & clear saved request"}
            </button>
          </div>
        </div>
      )}
      {status && (
        <p
          className={`purchase-status${isErrorStatus ? " warn" : ""}`}
          role="status"
        >
          {status}
        </p>
      )}
      {result && (
        <div className="purchase-result">
          <div className="purchase-result-head">
            <h4>Answer</h4>
            <span className="badge ok">
              Paid {money(result.amount)} test USDC
            </span>
          </div>
          <p className="purchase-result-answer">
            {result.answer || "The provider returned an empty answer."}
          </p>
          {result.verifiedName && (
            <p className="wallet-meta">
              <span className="field-hint">Verified ENS identity</span>
              <span className="ens-badge">{result.verifiedName}</span>
            </p>
          )}
          {(purchase?.network ?? network.network) === localChain ? (
            <dl className="market-facts">
              <div>
                <dt>Payment transaction</dt>
                <dd>
                  <code title={result.transaction}>
                    {short(result.transaction)}
                  </code>{" "}
                  <button
                    className="mini"
                    type="button"
                    onClick={() =>
                      void copyText("Payment transaction", result.transaction)
                    }
                  >
                    Copy
                  </button>
                </dd>
              </div>
              {result.vault && (
                <div>
                  <dt>Vault record</dt>
                  <dd>
                    <code title={result.vault}>{short(result.vault)}</code>{" "}
                    <button
                      className="mini"
                      type="button"
                      onClick={() => void copyText("Vault record", result.vault!)}
                    >
                      Copy
                    </button>
                  </dd>
                </div>
              )}
            </dl>
          ) : (
            <div className="purchase-links">
              <a
                href={`https://sepolia.basescan.org/tx/${result.transaction}`}
                target="_blank"
                rel="noreferrer"
              >
                Payment receipt ↗
              </a>
              {result.vault && (
                <a
                  href={`https://sepolia.basescan.org/tx/${result.vault}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Vault record ↗
                </a>
              )}
            </div>
          )}
          <div className="purchase-form-actions">
            <button className="btn" type="button" onClick={clearCompleted}>
              Ask another question
            </button>
          </div>
        </div>
      )}
      <Rebates
        storageKey={storageKey}
        network={network}
        wallet={walletState.state}
        refreshBalance={walletState.refresh}
        onUnauthorized={() => setReconnectWallet(true)}
      />
    </div>
  );
}
