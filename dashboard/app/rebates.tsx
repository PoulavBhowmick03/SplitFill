"use client";

import { useEffect, useState } from "react";
import { useToast } from "./toast";
import {
  address,
  addressWord,
  getWallet,
  hash,
  money,
  readUint,
  walletAccount,
  walletErrorCode,
  type Network,
  type WalletState,
} from "./wallet";

const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;

export type RebateRead = {
  pool: string;
  epoch: number;
  payer: string;
  vault: string;
  paid: string;
};
type Entry = RebateRead & { transaction?: string; awaitingHash?: boolean };

const storage = (key: string) => `${key}.rebates`;
const id = (row: RebateRead) =>
  `${row.pool}/${row.epoch}/${row.payer.toLowerCase()}/${row.vault.toLowerCase()}`;

function records(key: string): Entry[] {
  const list: unknown = JSON.parse(localStorage.getItem(storage(key)) ?? "[]");
  if (!Array.isArray(list)) return [];
  return list.filter((row): row is Entry =>
    Boolean(
      row &&
      hash.test(row.pool) &&
      Number.isSafeInteger(row.epoch) &&
      row.epoch > 0 &&
      address.test(row.payer) &&
      address.test(row.vault) &&
      /^[1-9][0-9]*$/.test(row.paid) &&
      (!row.transaction || hash.test(row.transaction)),
    ),
  );
}

export function rememberRebate(key: string, read: RebateRead) {
  const list = records(key);
  if (!list.some((row) => id(row) === id(read))) {
    localStorage.setItem(storage(key), JSON.stringify([...list, read]));
    window.dispatchEvent(new Event("splitfill:rebates"));
  }
}

export function Rebates({
  storageKey,
  network,
  wallet,
  refreshBalance,
  onUnauthorized,
}: {
  storageKey: string;
  network: Network;
  wallet: WalletState;
  refreshBalance: () => Promise<void>;
  onUnauthorized: () => void;
}) {
  const toast = useToast();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [selection, setSelection] = useState("");
  const [available, setAvailable] = useState<{ id: string; amount: bigint }>();
  const [claimedTx, setClaimedTx] = useState<{ id: string; tx: string }>();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const load = () => {
      try {
        setEntries(records(storageKey));
      } catch {
        setNotice("Saved rebate records could not be read.");
      }
    };
    load();
    window.addEventListener("splitfill:rebates", load);
    window.addEventListener("storage", load);
    return () => {
      window.removeEventListener("splitfill:rebates", load);
      window.removeEventListener("storage", load);
    };
  }, [storageKey]);

  const owned = entries.filter(
    (entry) => entry.payer.toLowerCase() === wallet.account?.toLowerCase(),
  );
  const entry = owned.find((row) => id(row) === selection) ?? owned[0];

  function persist(row: Entry) {
    const rows = records(storageKey).map((prior) =>
      id(prior) === id(row) ? row : prior,
    );
    localStorage.setItem(storage(storageKey), JSON.stringify(rows));
    setEntries(rows);
  }

  async function inspect(claim: boolean) {
    if (!entry) return;
    setBusy(true);
    setNotice("");
    try {
      const provider = getWallet();
      if (!provider)
        throw new Error("Connect the wallet that bought this read.");
      const account = await walletAccount(provider, network);
      if (account.toLowerCase() !== entry.payer.toLowerCase())
        throw new Error("Connect the wallet that bought this read.");
      const record = records(storageKey).find((row) => id(row) === id(entry));
      if (!record) throw new Error("This rebate record is unavailable.");
      const words =
        record.pool.slice(2) +
        BigInt(record.epoch).toString(16).padStart(64, "0");
      const amount = () =>
        readUint(
          provider,
          record.vault,
          "0xea96e270" + words + addressWord(account),
        );

      if (record.transaction) {
        const receipt = (await provider.request({
          method: "eth_getTransactionReceipt",
          params: [record.transaction],
        })) as { status?: string } | null;
        if (!receipt) {
          setNotice("The rebate transaction is confirming.");
          return;
        }
        if (receipt.status !== "0x1" && receipt.status !== "0x0") {
          setNotice(
            "The rebate transaction status is unavailable. Check again.",
          );
          return;
        }
        persist({ ...record, transaction: undefined });
        if (receipt.status === "0x1") {
          setClaimedTx({ id: id(entry), tx: record.transaction });
          setNotice("Rebate claimed.");
          toast({
            tone: "success",
            title: "Rebate claimed",
            body: `Pool ${record.pool.slice(0, 10)}… · Epoch ${record.epoch}`,
            ...(network.chainId !== 31337
              ? {
                  links: [
                    {
                      label: "Claim transaction",
                      href: `https://sepolia.basescan.org/tx/${record.transaction}`,
                    },
                  ],
                }
              : {}),
          });
        } else {
          setNotice(
            "The claim reverted. Check the available amount before retrying.",
          );
        }
        setAvailable({ id: id(entry), amount: await amount() });
        await refreshBalance();
        return;
      }

      const balance = await amount();
      setAvailable({ id: id(entry), amount: balance });
      if (record.awaitingHash) {
        if (balance === 0n) {
          persist({ ...record, awaitingHash: undefined });
          setNotice("There is no remaining claimable rebate.");
          await refreshBalance();
        } else {
          setNotice(
            "The wallet did not return a transaction hash. Check your wallet activity before sending another claim.",
          );
        }
        return;
      }
      if (!claim || balance === 0n) return;
      const gas = await provider.request({
        method: "eth_getBalance",
        params: [account, "latest"],
      });
      if (typeof gas === "string" && BigInt(gas) === 0n)
        throw new Error(
          "This wallet needs test ETH for the rebate claim transaction.",
        );
      persist({ ...record, awaitingHash: true });
      let transaction: unknown;
      try {
        transaction = await provider.request({
          method: "eth_sendTransaction",
          params: [
            {
              from: account,
              to: record.vault,
              data: "0x63f44968" + words,
              value: "0x0",
            },
          ],
        });
      } catch (error) {
        const code = walletErrorCode(error);
        if (code === 4001 || code === 4100) {
          persist({ ...record, awaitingHash: undefined });
        }
        if (code === 4100) {
          onUnauthorized();
          setNotice(
            "Reconnect your wallet on this network, then try the claim again.",
          );
          return;
        }
        throw error;
      }
      if (typeof transaction !== "string" || !hash.test(transaction))
        throw new Error(
          "The wallet did not return a transaction hash. Check your wallet activity before trying again.",
        );
      persist({ ...record, transaction, awaitingHash: undefined });
      setNotice("Claim sent. Check its status after confirmation.");
    } catch (error) {
      setNotice(
        error instanceof Error ? error.message : "Could not check the rebate.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function claim() {
    if (!entry) return;
    if (!navigator.locks) {
      setNotice("This browser cannot safely save the claim before sending it.");
      return;
    }
    await navigator.locks.request(`${storageKey}.claim.${id(entry)}`, () =>
      inspect(true),
    );
  }

  if (!entries.length) return null;
  const current =
    entry && available?.id === id(entry) ? available.amount : undefined;
  const savedPayers = Array.from(
    new Set(entries.map((row) => short(row.payer))),
  ).join(", ");
  const activeClaimTx =
    entry && claimedTx?.id === id(entry) ? claimedTx.tx : undefined;

  return (
    <div className="wallet-box" aria-labelledby="rebates-title">
      <div className="wallet-top">
        <div className="wallet-meta">
          <h3 id="rebates-title">My rebates</h3>
          {current !== undefined && current > 0n && (
            <span className="badge ok">Claimable</span>
          )}
        </div>
        <span className="muted">
          {owned.length} {owned.length === 1 ? "read" : "reads"} in this wallet
        </span>
      </div>
      {!entry ? (
        <p className="wallet-note">
          Connect the wallet that bought the read ({savedPayers}) to inspect and
          claim its rebates.
        </p>
      ) : (
        <>
          <div className="market-field">
            <label htmlFor="rebate-read">Paid read</label>
            <select
              id="rebate-read"
              className="rebate-select"
              value={id(entry)}
              disabled={busy}
              onChange={(event) => {
                setSelection(event.target.value);
                setAvailable(undefined);
                setClaimedTx(undefined);
                setNotice("");
              }}
            >
              {owned.map((row) => (
                <option key={id(row)} value={id(row)}>
                  {row.pool.slice(0, 10)}… · Epoch {row.epoch}
                </option>
              ))}
            </select>
          </div>
          <dl className="market-facts">
            <div>
              <dt>Paid</dt>
              <dd>{money(entry.paid)} test USDC</dd>
            </div>
            <div>
              <dt>Claimable</dt>
              <dd>
                {current === undefined
                  ? "Check onchain"
                  : `${money(current.toString())} test USDC`}
              </dd>
            </div>
            {activeClaimTx && (
              <div>
                <dt>Claim receipt</dt>
                <dd>
                  {network.chainId === 31337 ? (
                    <code>{activeClaimTx}</code>
                  ) : (
                    <a
                      href={`https://sepolia.basescan.org/tx/${activeClaimTx}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {short(activeClaimTx)} ↗
                    </a>
                  )}
                </dd>
              </div>
            )}
          </dl>
          <div className="wallet-actions">
            <button
              className="btn"
              type="button"
              disabled={busy}
              onClick={() => void inspect(false)}
            >
              {entry.transaction ? "Check claim status" : "Check rebate"}
            </button>
            {current !== undefined &&
              current > 0n &&
              !entry.transaction &&
              !entry.awaitingHash && (
                <button
                  className="btn btn-primary"
                  type="button"
                  disabled={busy}
                  onClick={() => void claim()}
                >
                  {busy ? "Sending…" : "Claim rebate"}
                </button>
              )}
          </div>
        </>
      )}
      {notice && (
        <p className="purchase-status" role="status">
          {notice}
        </p>
      )}
    </div>
  );
}
