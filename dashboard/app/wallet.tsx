"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useToast } from "./toast";

export const address = /^0x[0-9a-fA-F]{40}$/;
export const hash = /^0x[0-9a-fA-F]{64}$/;
const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;
const DISCONNECTED_KEY = "splitfill.wallet.disconnected";
const WALLET_EVENT = "splitfill:wallet";

export function isWalletDisconnected() {
  try {
    return typeof window !== "undefined" && localStorage.getItem(DISCONNECTED_KEY) === "1";
  } catch {
    return false;
  }
}

function setWalletDisconnected(disconnected: boolean) {
  try {
    if (disconnected) localStorage.setItem(DISCONNECTED_KEY, "1");
    else localStorage.removeItem(DISCONNECTED_KEY);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(WALLET_EVENT));
  }
}

export function onWalletChange(listener: () => void) {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key === DISCONNECTED_KEY) listener();
  };
  window.addEventListener(WALLET_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(WALLET_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

export async function requestAccounts(wallet: Wallet, forcePrompt = false) {
  if (forcePrompt) {
    try {
      await wallet.request({
        method: "wallet_requestPermissions",
        params: [{ eth_accounts: {} }],
      });
    } catch (error) {
      const code = walletErrorCode(error);
      if (code === 4001) throw error;
      await wallet.request({ method: "eth_requestAccounts" });
    }
  } else {
    await wallet.request({ method: "eth_requestAccounts" });
  }
  setWalletDisconnected(false);
}

export async function revokeWalletSession(wallet?: Wallet) {
  setWalletDisconnected(true);
  if (!wallet) return;
  try {
    await wallet.request({
      method: "wallet_revokePermissions",
      params: [{ eth_accounts: {} }],
    });
  } catch {
    // Wallets without EIP-2255 wallet_revokePermissions still stay disconnected in app state.
  }
}

export type Network = {
  network: string;
  asset: string;
  name: string;
  chainId: number;
  label: string;
  recipient?: string;
  rpc?: string;
};

export type Wallet = {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, listener: () => void): void;
  removeListener?(event: string, listener: () => void): void;
};

export type WalletState = {
  installed: boolean;
  account?: string;
  chain?: string;
  balance?: bigint;
};

export const money = (units: string) =>
  units.padStart(7, "0").replace(/(\d{6})$/, ".$1");

export function getWallet(): Wallet | undefined {
  return (window as Window & { ethereum?: Wallet }).ethereum;
}

export function chainId(network: Network) {
  return `0x${network.chainId.toString(16)}`;
}

export function walletErrorCode(error: unknown) {
  return (error as { code?: number } | null)?.code;
}

export async function walletAccount(wallet: Wallet, network: Network) {
  if (isWalletDisconnected())
    throw new Error("Connect your Ethereum wallet first.");
  const accounts = await wallet.request({ method: "eth_accounts" });
  const account = Array.isArray(accounts) ? accounts[0] : undefined;
  if (typeof account !== "string" || !address.test(account))
    throw new Error("Connect your Ethereum wallet first.");
  if ((await wallet.request({ method: "eth_chainId" })) !== chainId(network))
    throw new Error(`Switch your wallet to ${network.label}.`);
  return account;
}

export async function tokenBalance(
  wallet: Wallet,
  network: Network,
  account: string,
) {
  return readUint(wallet, network.asset, "0x70a08231" + addressWord(account));
}

export function addressWord(account: string) {
  if (!address.test(account)) throw new Error("Invalid Ethereum address.");
  return account.slice(2).padStart(64, "0");
}

export async function readUint(wallet: Wallet, to: string, data: string) {
  const raw = await wallet.request({
    method: "eth_call",
    params: [{ to, data }, "latest"],
  });
  if (typeof raw !== "string" || !hash.test(raw))
    throw new Error("The wallet did not return a contract balance.");
  return BigInt(raw);
}

export function useWallet(network: Network) {
  const [state, setState] = useState<WalletState>({ installed: false });
  const [notice, setNotice] = useState("");
  const [working, setWorking] = useState(false);
  const check = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++check.current;
    const wallet = getWallet();
    if (!wallet) {
      setState({ installed: false });
      return;
    }
    const next: WalletState = { installed: true };
    try {
      const rawChain = await wallet.request({ method: "eth_chainId" });
      if (typeof rawChain === "string") next.chain = rawChain;
      if (!isWalletDisconnected()) {
        const accounts = await wallet.request({ method: "eth_accounts" });
        if (
          Array.isArray(accounts) &&
          typeof accounts[0] === "string" &&
          address.test(accounts[0])
        ) {
          next.account = accounts[0];
          if (next.chain === chainId(network))
            next.balance = await tokenBalance(wallet, network, next.account);
        }
      }
    } catch {
      if (version === check.current)
        setNotice("The wallet balance could not be checked.");
    }
    if (version === check.current) setState(next);
  }, [network]);

  useEffect(() => {
    const wallet = getWallet();
    const update = () => {
      void refresh();
    };
    update();
    wallet?.on?.("accountsChanged", update);
    wallet?.on?.("chainChanged", update);
    const stop = onWalletChange(update);
    return () => {
      ++check.current;
      wallet?.removeListener?.("accountsChanged", update);
      wallet?.removeListener?.("chainChanged", update);
      stop();
    };
  }, [refresh]);

  async function connect(action: "connect" | "switch" | "reconnect" = "connect") {
    const wallet = getWallet();
    if (!wallet) return;
    setWorking(true);
    setNotice("");
    try {
      if (action === "reconnect") {
        await requestAccounts(wallet, true);
      } else if (action === "connect") {
        await requestAccounts(wallet, false);
      } else {
        const target = { chainId: chainId(network) };
        try {
          await wallet.request({
            method: "wallet_switchEthereumChain",
            params: [target],
          });
        } catch (error) {
          if (walletErrorCode(error) !== 4902) throw error;
          await wallet.request({
            method: "wallet_addEthereumChain",
            params: [
              {
                ...target,
                chainName: network.label,
                nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
                rpcUrls: [network.rpc ?? "https://sepolia.base.org"],
              },
            ],
          });
          await wallet.request({
            method: "wallet_switchEthereumChain",
            params: [target],
          });
        }
      }
      await refresh();
      return true;
    } catch {
      setNotice("Wallet action did not complete. You can try again.");
    } finally {
      setWorking(false);
    }
  }

  async function disconnect() {
    const wallet = getWallet();
    setWorking(true);
    setNotice("");
    try {
      await revokeWalletSession(wallet);
      await refresh();
    } finally {
      setWorking(false);
    }
  }

  return { state, notice, working, refresh, connect, disconnect };
}

export function WalletOnboarding({
  network,
  wallet,
  needed,
  onReconnect,
}: {
  network: Network;
  wallet: ReturnType<typeof useWallet>;
  needed?: string;
  onReconnect?: () => void;
}) {
  const toast = useToast();
  const { state, notice, working, connect, disconnect, refresh } = wallet;
  const correct = state.chain === chainId(network);
  const insufficient =
    state.balance !== undefined &&
    (state.balance === 0n || (needed && state.balance < BigInt(needed)));

  async function copyAddress(account: string) {
    try {
      await navigator.clipboard.writeText(account);
      toast({ tone: "success", title: "Wallet address copied", body: account });
    } catch {
      toast({
        tone: "error",
        title: "Could not copy",
        body: "Select the wallet address and copy it by hand.",
      });
    }
  }

  return (
    <div className="wallet-box" aria-label="Buyer wallet">
      <div className="wallet-top">
        <div className="wallet-meta">
          <span className={`badge${correct ? " ok" : ""}`}>{network.label}</span>
          {!state.installed ? (
            <span>No browser wallet detected</span>
          ) : !state.account ? (
            <span className="muted">Wallet not connected</span>
          ) : (
            <>
              <code title={state.account}>{short(state.account)}</code>
              <button
                className="mini"
                type="button"
                onClick={() => void copyAddress(state.account!)}
              >
                Copy
              </button>
            </>
          )}
        </div>
        {state.account && correct && (
          <span className="wallet-balance">
            {state.balance === undefined
              ? "Balance unavailable"
              : `${money(state.balance.toString())} test USDC`}
          </span>
        )}
      </div>

      {!state.installed ? (
        <p className="wallet-note">
          Open this page in a browser with an Ethereum wallet to sign payments.
        </p>
      ) : (
        <div className="wallet-actions">
          {!state.account && (
            <button
              className="btn btn-primary"
              type="button"
              disabled={working}
              onClick={() => void connect()}
            >
              {working ? "Connecting…" : "Connect wallet"}
            </button>
          )}
          {state.account && !correct && (
            <button
              className="btn btn-primary"
              type="button"
              disabled={working}
              onClick={() => void connect("switch")}
            >
              {working ? "Switching…" : `Switch to ${network.label}`}
            </button>
          )}
          {state.account && correct && (
            <button
              className="btn"
              type="button"
              disabled={working}
              onClick={() => void refresh()}
            >
              Refresh balance
            </button>
          )}
          {state.account && (
            <>
              <button
                className="btn"
                type="button"
                disabled={working}
                onClick={async () => {
                  if (await connect("reconnect")) onReconnect?.();
                }}
              >
                {working ? "Reconnecting…" : "Reconnect wallet"}
              </button>
              <button
                className="btn"
                type="button"
                disabled={working}
                onClick={() => void disconnect()}
              >
                Disconnect
              </button>
            </>
          )}
        </div>
      )}

      {correct &&
        insufficient &&
        (network.chainId === 31337 ? (
          <p className="wallet-note">
            <span className="badge warn">Low balance</span> Use a funded
            disposable wallet from the local launcher.
          </p>
        ) : (
          <p className="wallet-note">
            <span className="badge warn">Low balance</span>{" "}
            <a
              href="https://faucet.circle.com/"
              target="_blank"
              rel="noreferrer"
            >
              Get Base Sepolia test USDC ↗
            </a>
            , then refresh your balance.
          </p>
        ))}
      {notice && (
        <p className="purchase-status warn" role="status">
          {notice}
        </p>
      )}
    </div>
  );
}
