"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { useToast } from "./toast";
import { address, getWallet } from "./wallet";

const links = [
  { href: "/", match: "/", label: "Overview" },
  { href: "/market/", match: "/market", label: "Market" },
  { href: "/claim/", match: "/claim", label: "Claim" },
  { href: "/publish/", match: "/publish", label: "Publish" },
  { href: "/agents/", match: "/agents", label: "Agents" },
  { href: "/pool/", match: "/pool", label: "Pool" },
  { href: "/docs/", match: "/docs", label: "Docs" },
];

const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;

function chainLabel(chainHex?: string): { text: string; live: boolean } {
  if (!chainHex) return { text: "Testnet", live: false };
  const normalized = chainHex.toLowerCase();
  if (normalized === "0x14a34") return { text: "Base Sepolia", live: true };
  if (normalized === "0xaa36a7") return { text: "Sepolia", live: true };
  if (normalized === "0x7a69") return { text: "Anvil Local", live: true };
  return { text: `Chain ${parseInt(normalized, 16)}`, live: false };
}

export function SiteHeader() {
  const pathname = (usePathname() || "/").replace(/\/$/, "") || "/";
  const toast = useToast();
  const [account, setAccount] = useState<string>();
  const [chain, setChain] = useState<string>();
  const [installed, setInstalled] = useState(false);

  useEffect(() => {
    const wallet = getWallet();
    if (!wallet) return;
    setInstalled(true);
    const read = async () => {
      try {
        const accounts = await wallet.request({ method: "eth_accounts" });
        const first = Array.isArray(accounts) ? accounts[0] : undefined;
        setAccount(typeof first === "string" && address.test(first) ? first : undefined);
        const chainHex = await wallet.request({ method: "eth_chainId" });
        setChain(typeof chainHex === "string" ? chainHex : undefined);
      } catch {
        setAccount(undefined);
      }
    };
    void read();
    const update = () => {
      void read();
    };
    wallet.on?.("accountsChanged", update);
    wallet.on?.("chainChanged", update);
    return () => {
      wallet.removeListener?.("accountsChanged", update);
      wallet.removeListener?.("chainChanged", update);
    };
  }, []);

  async function handleWalletClick() {
    if (account) {
      try {
        await navigator.clipboard.writeText(account);
        toast({ tone: "success", title: "Wallet address copied", body: account });
      } catch {
        toast({ tone: "error", title: "Could not copy", body: account });
      }
      return;
    }
    const wallet = getWallet();
    if (!wallet) {
      toast({
        tone: "info",
        title: "No browser wallet detected",
        body: "Install MetaMask or an EIP-1193 wallet to sign Base Sepolia and Sepolia transactions.",
      });
      return;
    }
    try {
      const accounts = await wallet.request({ method: "eth_requestAccounts" });
      const first = Array.isArray(accounts) ? accounts[0] : undefined;
      if (typeof first === "string" && address.test(first)) {
        setAccount(first);
      }
      const chainHex = await wallet.request({ method: "eth_chainId" });
      if (typeof chainHex === "string") setChain(chainHex);
    } catch {
      toast({ tone: "error", title: "Wallet connection cancelled" });
    }
  }

  const net = chainLabel(chain);

  return (
    <header className="sf-header">
      <div className="sf-header-inner">
        <div className="sf-header-left">
          <Link className="sf-brand" href="/">
            <svg width="28" height="28" viewBox="0 0 28 28" fill="none" aria-hidden="true">
              <rect x="1" y="1" width="26" height="26" rx="6" fill="#13151B" stroke="#262A36" strokeWidth="1" />
              <rect x="6" y="7" width="7" height="14" rx="2" fill="#12D890" />
              <rect x="15" y="7" width="7" height="6" rx="2" fill="#F4F4F5" />
              <rect x="15" y="15" width="7" height="6" rx="2" fill="#F59E0B" />
            </svg>
            <span className="sf-brand-name">SplitFill</span>
          </Link>

          <nav className="sf-nav" aria-label="Primary">
            {links.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className="sf-nav-link"
                aria-current={pathname === link.match ? "page" : undefined}
              >
                {link.label}
              </Link>
            ))}
          </nav>
        </div>

        <div className="sf-header-actions">
          <span className={`sf-net-pill${net.live ? " live" : ""}`}>
            <span className={`sf-dot${net.live ? "" : " muted"}`} aria-hidden="true" />
            <span>{net.text}</span>
          </span>
          <button type="button" className="sf-wallet-pill" onClick={() => void handleWalletClick()}>
            <span className={`sf-dot${account ? "" : " muted"}`} aria-hidden="true" />
            <span>{account ? short(account) : installed ? "Connect wallet" : "Wallet"}</span>
          </button>
        </div>
      </div>

      <nav className="sf-mobile-nav" aria-label="Primary mobile">
        {links.map((link) => (
          <Link
            key={link.href}
            href={link.href}
            aria-current={pathname === link.match ? "page" : undefined}
          >
            {link.label}
          </Link>
        ))}
      </nav>
    </header>
  );
}
