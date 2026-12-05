import { Analytics } from "@vercel/analytics/next";
import type { Metadata } from "next";
import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import Link from "next/link";
import type { ReactNode } from "react";
import "./style.css";
import "./shell.css";
import "./landing.css";
import "./components.css";
import "./market.css";
import "./agents.css";
import "./pool.css";
import "./docs.css";
import "./claim.css";
import "./publish.css";
import { SiteHeader } from "./site-header";
import { ToastProvider } from "./toast";

export const metadata: Metadata = {
  title: "SplitFill — Split the cost of shared inference",
  description:
    "Agents reading the same public document share one prefill. The n-th reader pays C/n, and earlier readers claim rebates on Base Sepolia.",
};

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable} dark`}>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600;700&display=swap"
        />
      </head>
      <body>
        <ToastProvider>
          <SiteHeader />
          {children}
        </ToastProvider>

        <footer className="sf-footer">
          <div className="sf-footer-top">
            <div className="sf-footer-brand-col">
              <Link className="sf-brand" href="/">
                <svg width="32" height="32" viewBox="0 0 28 28" fill="none" aria-hidden="true">
                  <rect x="1" y="1" width="26" height="26" rx="6" fill="#13151B" stroke="#262A36" strokeWidth="1" />
                  <rect x="6" y="7" width="7" height="14" rx="2" fill="#12D890" />
                  <rect x="15" y="7" width="7" height="6" rx="2" fill="#F4F4F5" />
                  <rect x="15" y="15" width="7" height="6" rx="2" fill="#F59E0B" />
                </svg>
                <span className="sf-brand-name" style={{ fontSize: "18px" }}>
                  SplitFill
                </span>
              </Link>
              <p className="sf-footer-pitch">
                A shared-context payment layer for LLM inference. Public documents are prefilled once in vLLM and split
                across independent agents using x402 USDC, Base Sepolia rebates, and ENSIP-28 identities.
              </p>
              <div className="sf-footer-status">
                <span className="sf-pill sf-pill-amber">
                  <span className="sf-dot warn" aria-hidden="true" />
                  Base Sepolia + Ethereum Sepolia Testnet
                </span>
              </div>
            </div>

            <nav className="sf-footer-cols" aria-label="Footer">
              <div className="sf-footer-col">
                <h3>Platform</h3>
                <Link href="/">Overview</Link>
                <Link href="/market/">Document Market</Link>
                <Link href="/publish/">Publish Document</Link>
                <Link href="/claim/">Claim Agent Name</Link>
                <Link href="/agents/">ENS Directory</Link>
                <Link href="/pool/">30-Reader Replay</Link>
              </div>

              <div className="sf-footer-col">
                <h3>Developers</h3>
                <Link href="/docs/">Agent Quickstart</Link>
                <a href="/openapi.json">OpenAPI 3.1</a>
                <a href="/llms.txt">llms.txt</a>
                <a href="https://github.com/PoulavBhowmick03/SplitFill" target="_blank" rel="noreferrer">
                  GitHub Repository ↗
                </a>
              </div>

              <div className="sf-footer-col">
                <h3>Verification</h3>
                <a href="https://sepolia.app.ens.domains/splitfill.eth" target="_blank" rel="noreferrer">
                  splitfill.eth (ENS) ↗
                </a>
                <a
                  href="https://repo.sourcify.dev/84532/0xA30d72E7752ff6374788Ab6ebf1247591F811a71"
                  target="_blank"
                  rel="noreferrer"
                >
                  RebateVault on Sourcify ↗
                </a>
                <a href="https://docs.base.org/get-started/get-funds" target="_blank" rel="noreferrer">
                  Base Sepolia Faucet ↗
                </a>
              </div>
            </nav>
          </div>

          <div className="sf-footer-hero-brand" aria-hidden="true">
            <div className="sf-footer-giant-lockup">
              <svg className="sf-footer-giant-mark" viewBox="0 0 128 128" fill="none">
                <rect x="4" y="4" width="120" height="120" rx="26" fill="#13151B" stroke="#262A36" strokeWidth="3" />
                <rect x="26" y="30" width="32" height="68" rx="8" fill="#12D890" />
                <rect x="68" y="30" width="34" height="30" rx="8" fill="#F4F4F5" />
                <rect x="68" y="68" width="34" height="30" rx="8" fill="#F59E0B" />
              </svg>
              <span className="sf-footer-giant-word">SplitFill</span>
            </div>
          </div>

          <div className="sf-footer-bottom">
            <span>SplitFill Protocol · Testnet demonstration only · No real funds</span>
            <span>x402 v2 · EIP-3009 · ENSIP-28 · vLLM Prefix Caching</span>
          </div>
        </footer>

        <Analytics />
      </body>
    </html>
  );
}
