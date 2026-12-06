"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { ImportDocument } from "./import-document";
import { byteLength, splitSections, trimToBytes } from "./import-text";
import { concat, keccak256, stringToBytes, toHex, type Hex } from "viem";
import { FOUNDER_ANSWER } from "./read-purchase";
import { useToast } from "./toast";
import {
  address,
  chainId,
  getWallet,

  money,
  tokenBalance,
  useWallet,
  walletAccount,
  walletErrorCode,
  WalletOnboarding,
  type Network,
} from "./wallet";

const PATH = "/v1/pools";
const CHAT = "/v1/chat/completions";
const MAX_TOKENS = 128;
const MAX_BYTES = 16384;
const TEMPLATE = "splitfill-text-v1";
const STATEMENT = "I confirm this document is public and I may publish it";
const ATTESTATION_SECONDS = 30 * 24 * 3600;
const POLL_MS = 4000;
const POLL_LIMIT = 30;
// Rust str::trim and splitfill.canonical_document trim exactly these characters.
const WHITE_SPACE =
  "\t\n\v\f\r \u0085        " +
  "         　";
const baseNetwork: Network = {
  network: "eip155:84532",
  asset: "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
  name: "USDC",
  chainId: 84532,
  label: "Base Sepolia",
};

type Terms = {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: {
    name: string;
    version: string;
    assetTransferMethod: string;
    splitfill: {
      kind: string;
      poolId: string;
      contentHash: string;
      model: string;
      noncePrefix: string;
      quoteExpiresAt: number;
      // One payment for the fee and the first read (kind "publish_read").
      index?: string;
      cost?: string;
      fee?: string;
      vault?: string;
    };
  };
};
type Challenge = { x402Version: number; resource: { url: string }; accepts: Terms[] };
type Offer = {
  challenge: Challenge;
  terms: Terms;
  // "single": one payment of C + fee publishes and reads. "fee": the fee alone (stage 1).
  mode: "single" | "fee";
  fee: string;
  firstRead: string;
  limits?: { published_pools: number; max_published_pools: number };
};
type Exists = { pool_id: string; next_reader: number; prefix_price: string };
type Shelf = {
  library: { id: string; title: string };
  sections: { pool_id: string; section: string; source: string }[];
};
type Stage =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "exists"; pool: Exists }
  | { kind: "library"; shelf: Shelf }
  | { kind: "quoted"; offer: Offer }
  | { kind: "signing"; offer: Offer; step: "attestation" | "fee" }
  | { kind: "pending"; offer: Offer; tries: number }
  | { kind: "refused"; message: string };

const fields = (entries: [string, string][]) => entries.map(([name, type]) => ({ name, type }));

function canonical(text: string) {
  let start = 0;
  let end = text.length;
  while (start < end && WHITE_SPACE.includes(text[start])) start++;
  while (end > start && WHITE_SPACE.includes(text[end - 1])) end--;
  return text.slice(start, end);
}

function frame(value: string) {
  const bytes = stringToBytes(value);
  return concat([toHex(BigInt(bytes.length), { size: 8 }), toHex(bytes)]);
}

/** Same pool ID as the gateway, the SDK and serving/market_operator.py. */
function poolIdFor(model: string, contentHash: Hex) {
  return keccak256(concat([frame(model), frame(TEMPLATE), contentHash]));
}

const digits = /^[1-9][0-9]{0,76}$/;

/** The publish terms this page accepts, for either kind. */
function checkTerms(
  challenge: Challenge,
  resource: string,
  kind: "publish" | "publish_read",
  network: Network,
  model: string,
  contentHash: Hex,
) {
  const terms = challenge.accepts.find(
    (item) =>
      item.scheme === "exact" &&
      item.network === network.network &&
      item.extra?.splitfill?.kind === kind,
  );
  const scope = terms?.extra?.splitfill;
  const ok =
    challenge.x402Version === 2 &&
    challenge.resource?.url === location.origin + resource &&
    !!terms &&
    !!scope &&
    scope.contentHash === contentHash &&
    scope.poolId === poolIdFor(model, contentHash) &&
    scope.model === model &&
    /^0x[0-9a-f]{32}$/.test(scope.noncePrefix) &&
    terms.asset.toLowerCase() === network.asset &&
    address.test(terms.payTo) &&
    (!network.recipient || terms.payTo.toLowerCase() === network.recipient) &&
    digits.test(terms.amount) &&
    terms.extra.name === network.name &&
    terms.extra.version === "2" &&
    terms.extra.assetTransferMethod === "eip3009";
  return ok ? terms : undefined;
}

function problem(status: number, data: { error?: string; detail?: string } | null) {
  const said = data?.detail || data?.error;
  if (status === 403)
    return said?.includes("blocked")
      ? "This document is blocked on this gateway."
      : "Publishing is turned off on this gateway.";
  if (status === 409) return said ?? "This gateway holds its maximum of user-published pools.";
  if (status === 429) return "This wallet published recently. Try again in an hour.";
  if (status === 400 || status === 422) return said ?? "The gateway refused this document.";
  return said ?? `The gateway answered HTTP ${status}.`;
}

export function PublishView() {
  const toast = useToast();
  const router = useRouter();
  const [network, setNetwork] = useState<Network>(baseNetwork);
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [text, setText] = useState("");
  // The whole document when it was too large, so a reader can pick one section and switch later.
  const [full, setFull] = useState("");
  const [source, setSource] = useState("");
  const [question, setQuestion] = useState("What is this document about?");
  const [stage, setStage] = useState<Stage>({ kind: "idle" });
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const wallet = useWallet(network);

  useEffect(() => {
    const local = location.hostname === "127.0.0.1" || location.hostname === "localhost";
    if (local)
      fetch("/local-market.json", { cache: "no-store" })
        .then((response) => (response.ok ? response.json() : null))
        .then((config) => {
          if (
            config?.network === "eip155:31337" &&
            config.dashboard === location.origin &&
            address.test(config.asset) &&
            address.test(config.recipient)
          )
            setNetwork({
              network: "eip155:31337",
              asset: config.asset.toLowerCase(),
              name: "SplitFill Test USDC",
              chainId: 31337,
              label: "local Anvil",
              recipient: config.recipient.toLowerCase(),
              rpc: config.rpc,
            });
        })
        .catch(() => {});
    fetch(PATH, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { pools?: { model: string }[] } | null) => {
        const listed = [...new Set((data?.pools ?? []).map((pool) => pool.model))];
        setModels(listed);
        setModel((current) => current || listed[0] || "");
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);

  const document = useMemo(() => canonical(text), [text]);
  const bytes = useMemo(() => stringToBytes(document).length, [document]);
  const contentHash = useMemo(
    () => (document ? keccak256(stringToBytes(document)) : undefined),
    [document],
  );
  const tooLarge = bytes > MAX_BYTES;
  const sections = useMemo(() => splitSections(full), [full]);
  const busy = stage.kind === "checking" || stage.kind === "signing" || stage.kind === "pending";
  const body = () =>
    JSON.stringify({ document, model, ...(source.trim() ? { source: source.trim() } : {}) });
  // One payment: a chat request that names the document instead of a pool.
  const ask = (attestation?: object) =>
    JSON.stringify({
      model,
      messages: [{ role: "user", content: question.trim() }],
      max_tokens: MAX_TOKENS,
      splitfill: {
        publish: {
          document,
          model,
          ...(source.trim() ? { source: source.trim() } : {}),
          ...(attestation ? { attestation } : {}),
        },
      },
    });

  /** A normal read quote: the pool exists, so there is no fee. */
  function existing(data: { pool_id?: string; n_next?: number; prefix_price?: string } | null) {
    if (!contentHash || data?.pool_id !== poolIdFor(model, contentHash) || !data.n_next)
      throw new Error("The gateway named a different pool for this text.");
    setStage({
      kind: "exists",
      pool: { pool_id: data.pool_id, next_reader: data.n_next, prefix_price: String(data.prefix_price) },
    });
  }

  /** The gateway serves this spec from its own library: send the reader there. */
  function shelved(status: number, data: unknown): boolean {
    const shelf = data as Partial<Shelf> & { status?: string };
    if (
      status !== 409 ||
      shelf?.status !== "in_library" ||
      typeof shelf.library?.id !== "string" ||
      !Array.isArray(shelf.sections)
    )
      return false;
    const sections = shelf.sections.filter(
      (item) =>
        typeof item?.pool_id === "string" &&
        /^0x[0-9a-fA-F]{64}$/.test(item.pool_id) &&
        typeof item.section === "string",
    );
    setStage({ kind: "library", shelf: { library: shelf.library, sections } });
    return true;
  }

  function edit(update: () => void) {
    if (busy) return;
    update();
    setError("");
    setStage({ kind: "idle" });
  }

  async function check() {
    if (!document || tooLarge || !model || !contentHash || !question.trim()) return;
    setError("");
    setStage({ kind: "checking" });
    try {
      // Ask for one payment that publishes and reads. A gateway without it answers 404.
      const single = await fetch(CHAT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: ask(),
      });
      if (single.status !== 404) {
        const data = await single.json().catch(() => null);
        const header = single.headers.get("PAYMENT-REQUIRED");
        if (shelved(single.status, data)) return;
        if (single.status !== 402 || !header) {
          setStage({ kind: "refused", message: problem(single.status, data) });
          return;
        }
        const challenge: Challenge = JSON.parse(atob(header));
        if (data?.kind !== "publish_read") {
          existing(data);
          return;
        }
        const terms = checkTerms(challenge, CHAT, "publish_read", network, model, contentHash);
        const scope = terms?.extra.splitfill;
        if (
          !terms ||
          !scope ||
          scope.index !== "1" ||
          !digits.test(scope.cost ?? "") ||
          !digits.test(scope.fee ?? "") ||
          BigInt(scope.cost!) + BigInt(scope.fee!) !== BigInt(terms.amount) ||
          data.max_amount !== terms.amount ||
          data.publish_fee !== scope.fee
        )
          throw new Error("The gateway returned an unsupported publish quote.");
        setStage({
          kind: "quoted",
          offer: {
            challenge,
            terms,
            mode: "single",
            fee: scope.fee!,
            firstRead: scope.cost!,
            limits: data.limits,
          },
        });
        return;
      }
      const response = await fetch(PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body(),
      });
      const data = await response.json().catch(() => null);
      if (response.status === 200 && data?.status === "exists") {
        if (data.pool_id !== poolIdFor(model, contentHash))
          throw new Error("The gateway named a different pool for this text.");
        setStage({ kind: "exists", pool: data });
        return;
      }
      if (shelved(response.status, data)) return;
      const header = response.headers.get("PAYMENT-REQUIRED");
      if (response.status !== 402 || !header) {
        setStage({ kind: "refused", message: problem(response.status, data) });
        return;
      }
      const challenge: Challenge = JSON.parse(atob(header));
      const terms = checkTerms(challenge, PATH, "publish", network, model, contentHash);
      if (!terms || data?.publish_fee !== terms.amount)
        throw new Error("The gateway returned an unsupported publish quote.");
      setStage({
        kind: "quoted",
        offer: {
          challenge,
          terms,
          mode: "fee",
          fee: terms.amount,
          firstRead: String(data.first_read_price),
          limits: data.limits,
        },
      });
    } catch (failure) {
      setStage({ kind: "idle" });
      setError(
        failure instanceof Error && failure.message.startsWith("The gateway")
          ? failure.message
          : "The gateway could not be reached. Try again.",
      );
    }
  }

  async function publish(offer: Offer) {
    const provider = getWallet();
    if (!provider || !contentHash) return;
    setError("");
    try {
      const account = await walletAccount(provider, network);
      const { terms } = offer;
      if ((await tokenBalance(provider, network, account)) < BigInt(terms.amount))
        throw new Error(
          offer.mode === "single"
            ? "This wallet has too little test USDC for the fee and the first read."
            : "This wallet has too little test USDC for the fee.",
        );
      const start = Math.floor(Date.now() / 1000);
      if (terms.extra.splitfill.quoteExpiresAt <= start + 5)
        throw new Error("The quote expired. Check the document again for a new one.");

      setStage({ kind: "signing", offer, step: "attestation" });
      const expiresAt = start + ATTESTATION_SECONDS;
      const statement = {
        domain: { name: "SplitFill Publisher", version: "1", chainId: network.chainId },
        primaryType: "Publish",
        types: {
          EIP712Domain: fields([
            ["name", "string"],
            ["version", "string"],
            ["chainId", "uint256"],
          ]),
          Publish: fields([
            ["statement", "string"],
            ["contentHash", "bytes32"],
            ["publisher", "address"],
            ["expiresAt", "uint256"],
          ]),
        },
        message: { statement: STATEMENT, contentHash, publisher: account, expiresAt: String(expiresAt) },
      };
      const attested = await provider.request({
        method: "eth_signTypedData_v4",
        params: [account, JSON.stringify(statement)],
      });
      if (typeof attested !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(attested))
        throw new Error("The wallet did not return a supported signature.");

      setStage({ kind: "signing", offer, step: "fee" });
      const signedAt = Math.floor(Date.now() / 1000);
      if (terms.extra.splitfill.quoteExpiresAt <= signedAt + 2)
        throw new Error("The quote expired while you signed. Nothing was paid. Check again.");
      const random = Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) =>
        value.toString(16).padStart(2, "0"),
      ).join("");
      const authorization = {
        from: account,
        to: terms.payTo,
        value: terms.amount,
        validAfter: String(signedAt - 5),
        validBefore: String(terms.extra.splitfill.quoteExpiresAt),
        nonce: terms.extra.splitfill.noncePrefix + random,
      };
      const fee = await provider.request({
        method: "eth_signTypedData_v4",
        params: [
          account,
          JSON.stringify({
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
          }),
        ],
      });
      if (typeof fee !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(fee))
        throw new Error("The wallet did not return a supported signature.");

      const payment = btoa(
        JSON.stringify({
          x402Version: 2,
          resource: offer.challenge.resource,
          accepted: terms,
          payload: { authorization, signature: fee },
        }),
      );
      const attestation = { publisher: account, contentHash, expiresAt, signature: attested };
      const single = offer.mode === "single";
      const headers: Record<string, string> = single
        ? { "Content-Type": "application/json", "PAYMENT-SIGNATURE": payment }
        : {
            "Content-Type": "application/json",
            "PAYMENT-SIGNATURE": payment,
            "X-SplitFill-Attestation": btoa(JSON.stringify(attestation)),
          };
      const id = terms.extra.splitfill.poolId;
      // Resending the same signed request resumes it. It never charges twice.
      for (let tries = 0; tries < POLL_LIMIT; tries++) {
        setStage({ kind: "pending", offer, tries });
        let response: Response | undefined;
        try {
          response = single
            ? await fetch(CHAT, { method: "POST", headers, body: ask(attestation) })
            : await fetch(PATH, { method: "POST", headers, body: body() });
        } catch {
          response = undefined;
        }
        if (single && response?.status === 402) {
          // Someone published this text after the quote. Nothing was charged.
          existing(await response.json().catch(() => null));
          return;
        }
        if (single && response?.status === 200) {
          const output = await response.json();
          const paid = JSON.parse(atob(response.headers.get("PAYMENT-RESPONSE") ?? ""));
          if (
            paid?.success !== true ||
            paid.amount !== terms.amount ||
            paid.payer?.toLowerCase() !== account.toLowerCase() ||
            output?.splitfill?.pool_id !== id
          )
            throw new Error(
              "The receipt could not be verified. Do not sign again: check the market.",
            );
          // /market shows the answer once and records the rebate for this wallet.
          sessionStorage.setItem(
            FOUNDER_ANSWER,
            JSON.stringify({
              pool: id,
              epoch: output.splitfill.epoch,
              answer: output.choices?.[0]?.message?.content ?? "",
              transaction: paid.transaction,
              vaultTransaction: paid.vaultTransaction,
              amount: terms.amount,
              paid: offer.firstRead,
              payer: account,
              vault: terms.extra.splitfill.vault,
            }),
          );
          toast({
            tone: "success",
            title: "Published and read",
            body: "One payment. Opening your answer in the market.",
          });
          router.push(`/market/?pool=${id}`);
          return;
        }
        if (!single && response && (response.status === 201 || response.status === 200)) {
          toast({ tone: "success", title: "Pool published", body: "Opening it in the market." });
          router.push(`/market/?pool=${id}`);
          return;
        }
        const retry = single ? [202, 502, 503] : [202, 503];
        if (response && !retry.includes(response.status)) {
          const data = await response.json().catch(() => null);
          setStage({ kind: "refused", message: problem(response.status, data) });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      setStage({ kind: "quoted", offer });
      setError(
        offer.mode === "single"
          ? "The payment is signed and the gateway is still confirming it. It finishes on its own. Do not sign again: check the market in a few minutes."
          : "The fee is signed and the gateway is still confirming it. It finishes on its own. Do not sign again: check the market in a few minutes.",
      );
    } catch (failure) {
      setStage({ kind: "quoted", offer });
      setError(
        walletErrorCode(failure) === 4001
          ? "You declined the signature. Nothing was paid."
          : failure instanceof Error
            ? failure.message
            : "The publish did not complete.",
      );
    }
  }

  const offer = "offer" in stage ? stage.offer : undefined;
  const correct = wallet.state.chain === chainId(network);
  const short = offer && offer.terms.extra.splitfill.quoteExpiresAt - now;
  const expired = short !== undefined && short <= 5;
  const poor =
    offer && wallet.state.balance !== undefined && wallet.state.balance < BigInt(offer.terms.amount);
  const canSign =
    stage.kind === "quoted" && !!wallet.state.account && correct && !poor && !expired;

  return (
    <section className="panel publish-grid" aria-labelledby="publish-title">
      <div className="row-head">
        <div>
          <h2 id="publish-title">Publish a public document</h2>
          <p className="muted">
            Add text that anyone may read: upload a file, read a link, or paste it. You pay a small
            fee once and read it first at the full price, in one payment. Later readers pay less and
            you get rebates.
          </p>
        </div>
        <span className="badge warn">Unreviewed</span>
      </div>

      <div className="market-field">
        <label htmlFor="publish-text">1. Add the text</label>
        <ImportDocument
          busy={busy}
          onLoad={(loaded) =>
            edit(() => {
              setText(loaded.text);
              setFull(byteLength(loaded.text) > MAX_BYTES ? loaded.text : "");
              setSource(loaded.source.slice(0, 200));
            })
          }
        />
        <textarea
          id="publish-text"
          rows={10}
          spellCheck={false}
          value={text}
          disabled={busy}
          aria-invalid={tooLarge}
          aria-describedby="publish-size"
          placeholder="Public text only. Never private, paywalled or personal content."
          onChange={(event) => {
            const value = event.target.value;
            edit(() => {
              setText(value);
              if (byteLength(value) > MAX_BYTES) setFull(value);
              else if (!value.trim()) setFull("");
            });
          }}
        />
        <p id="publish-size" className="claim-status" data-tone={tooLarge ? "bad" : ""} aria-live="polite">
          {bytes.toLocaleString()} of {MAX_BYTES.toLocaleString()} bytes
          {tooLarge ? ". Too large: shorten the text." : ""}
        </p>
        {sections.length > 1 && (
          <div className="section-picker">
            <p className="field-hint">
              The whole text is {byteLength(full).toLocaleString()} bytes. Publish one section
              instead. Each section becomes its own pool. A section over the limit keeps its first{" "}
              {MAX_BYTES.toLocaleString()} bytes.
            </p>
            <div className="section-chips" role="group" aria-label="Publish one section">
              {sections.map((section, index) => {
                const chosen = text === section.text || text === trimToBytes(section.text, MAX_BYTES);
                const fits = section.bytes <= MAX_BYTES;
                return (
                  <button
                    key={`${index}-${section.title}`}
                    type="button"
                    className={`import-tab${chosen ? " active" : ""}`}
                    aria-pressed={chosen}
                    disabled={busy}
                    title={fits ? undefined : "Over the limit: keeps the first part"}
                    onClick={() => edit(() => setText(trimToBytes(section.text, MAX_BYTES)))}
                  >
                    {section.title.length > 40 ? `${section.title.slice(0, 39)}…` : section.title}{" "}
                    <span className="section-size" data-over={fits ? undefined : ""}>
                      {(section.bytes / 1024).toFixed(1)} KB
                    </span>
                  </button>
                );
              })}
              {text !== full && (
                <button type="button" className="import-tab" disabled={busy} onClick={() => edit(() => setText(full))}>
                  Whole text
                </button>
              )}
            </div>
          </div>
        )}
        {tooLarge && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => edit(() => setText((current) => trimToBytes(current, MAX_BYTES)))}
          >
            Keep only the first {MAX_BYTES.toLocaleString()} bytes
          </button>
        )}
        {contentHash && !tooLarge && (
          <p className="field-hint publish-hash">
            Content hash, computed in this browser: <code>{contentHash}</code>
          </p>
        )}
      </div>

      <div className="publish-row">
        <div className="market-field">
          <label htmlFor="publish-model">2. Model</label>
          {models.length ? (
            <select
              id="publish-model"
              value={model}
              disabled={busy}
              onChange={(event) => edit(() => setModel(event.target.value))}
            >
              {models.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
          ) : (
            <input
              id="publish-model"
              type="text"
              value={model}
              disabled={busy}
              placeholder="splitfill-a"
              onChange={(event) => edit(() => setModel(event.target.value.trim()))}
            />
          )}
        </div>
        <div className="market-field">
          <label htmlFor="publish-source">Source (optional)</label>
          <input
            id="publish-source"
            type="text"
            maxLength={200}
            value={source}
            disabled={busy}
            placeholder="Where the text comes from"
            onChange={(event) => edit(() => setSource(event.target.value))}
          />
        </div>
      </div>

      <div className="market-field">
        <label htmlFor="publish-question">3. Your first question</label>
        <input
          id="publish-question"
          type="text"
          maxLength={2000}
          value={question}
          disabled={busy}
          onChange={(event) => edit(() => setQuestion(event.target.value))}
        />
        <p className="field-hint">You read first, as reader 1. The answer opens in the market.</p>
      </div>

      {stage.kind !== "quoted" && stage.kind !== "signing" && stage.kind !== "pending" && (
        <div className="claim-row">
          <button
            className="btn btn-primary"
            type="button"
            disabled={!document || tooLarge || !model || !question.trim() || busy}
            onClick={() => void check()}
          >
            {stage.kind === "checking" ? "Checking…" : "Check the document"}
          </button>
          <span className="muted">Checking is free. Nothing is signed.</span>
        </div>
      )}

      {error && (
        <p className="claim-status" data-tone="bad" role="alert">
          {error}
        </p>
      )}

      {stage.kind === "refused" && (
        <div className="notice" role="alert">
          <strong>Not published</strong>
          <p>{stage.message}</p>
        </div>
      )}

      {stage.kind === "exists" && (
        <div className="notice" role="status">
          <strong>This document already has a pool.</strong>
          <p>
            No fee. You would be reader {stage.pool.next_reader} and pay{" "}
            {money(stage.pool.prefix_price)} USDC for the document.
          </p>
          <div className="notice-actions">
            <Link className="btn btn-primary" href={`/market/?pool=${stage.pool.pool_id}`}>
              Buy a read
            </Link>
          </div>
        </div>
      )}

      {stage.kind === "library" && (
        <div className="notice" role="status">
          <strong>
            {stage.shelf.library.id} is already in the SplitFill library.
          </strong>
          <p>
            The operator publishes a checked copy, one pool per section, so every reader of this
            spec shares the same pools. Nothing was signed or paid. Pick the section you want to
            ask about.
          </p>
          <ul className="library-sections">
            {stage.shelf.sections.map((item) => (
              <li key={item.pool_id}>
                <Link href={`/market/?pool=${item.pool_id}`}>{item.section}</Link>
              </li>
            ))}
          </ul>
        </div>
      )}

      {offer && (
        <div className="publish-offer">
          <dl>
            <dt>Publish fee</dt>
            <dd>{money(offer.fee)} USDC, paid once, not refunded</dd>
            <dt>Your first read</dt>
            <dd>
              {money(offer.firstRead)} USDC, the full prefill price,{" "}
              {offer.mode === "single" ? "in the same payment" : "bought next"}
            </dd>
            {offer.mode === "single" && (
              <>
                <dt>One payment</dt>
                <dd>{money(offer.terms.amount)} USDC in total</dd>
              </>
            )}
            <dt>Pool</dt>
            <dd>
              <code>{offer.terms.extra.splitfill.poolId}</code>
            </dd>
            <dt>Label</dt>
            <dd>Published by your wallet, unreviewed. Anyone can read the full text.</dd>
            {offer.limits && (
              <>
                <dt>Slots</dt>
                <dd>
                  {offer.limits.published_pools} of {offer.limits.max_published_pools} user pools
                  in use
                </dd>
              </>
            )}
            <dt>Quote</dt>
            <dd>{expired ? "Expired" : `Valid for ${short} s`}</dd>
          </dl>

          <div className="market-field">
            <span className="field-label">4. Wallet</span>
            <WalletOnboarding network={network} wallet={wallet} needed={offer.terms.amount} />
          </div>

          <div className="claim-row">
            {expired && stage.kind === "quoted" ? (
              <button className="btn btn-primary" type="button" onClick={() => void check()}>
                Get a new quote
              </button>
            ) : (
              <button
                className="btn btn-primary"
                type="button"
                disabled={!canSign}
                onClick={() => void publish(offer)}
              >
                {stage.kind === "signing"
                  ? stage.step === "attestation"
                    ? "Sign the statement…"
                    : offer.mode === "single"
                      ? "Sign the payment…"
                      : "Sign the fee…"
                  : stage.kind === "pending"
                    ? "Confirming on chain…"
                    : "Sign and publish"}
              </button>
            )}
            {stage.kind === "quoted" && !canSign && !expired && (
              <span className="muted">
                {!wallet.state.installed
                  ? "No browser wallet found."
                  : !wallet.state.account
                    ? "Connect a wallet."
                    : !correct
                      ? `Switch to ${network.label}.`
                      : poor
                        ? offer.mode === "single"
                          ? "Not enough test USDC for the fee and the first read."
                          : "Not enough test USDC for the fee."
                        : ""}
              </span>
            )}
            {stage.kind === "pending" && (
              <span className="muted" role="status">
                {offer.mode === "single"
                  ? "The payment is signed. Waiting for the pool to open and your answer. Do not sign again."
                  : "The fee is signed. Waiting for the pool to open. Do not sign again."}
              </span>
            )}
          </div>
          <p className="field-hint">
            You sign two things. First a statement: &ldquo;{STATEMENT}&rdquo;, with this
            text&apos;s hash, valid for 30 days. It moves no funds. Nothing checks that it is true,
            and it records that you said so. Then{" "}
            {offer.mode === "single"
              ? "one exact transfer to the operator for the fee and your first read. The vault records your read at the full prefill price."
              : "the fee, an exact transfer to the operator."}
          </p>
        </div>
      )}
    </section>
  );
}

