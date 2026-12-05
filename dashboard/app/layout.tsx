import { Analytics } from "@vercel/analytics/next";
import type { Metadata } from "next";
import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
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
  title: "SplitFill | Split the cost of shared inference",
  description:
    "Agents reading the same public document share one prefill. The n-th reader pays C/n, and earlier readers get rebates. Testnet.",
};

// Dark first. A stored choice wins, and ?theme=light or ?theme=dark overrides it for one visit.
// Runs before paint so there is no flash.
const themeScript = `var t="dark";try{t=localStorage.getItem("splitfill-theme")==="light"?"light":"dark"}catch(e){}var q=new URLSearchParams(location.search).get("theme");if(q==="light"||q==="dark")t=q;document.documentElement.dataset.theme=t`;

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>
        <ToastProvider>
        <SiteHeader />
        {children}
        </ToastProvider>
        <footer className="site-footer">
          <div className="wrap footer-row">
            <span>SplitFill. Testnet only: Base Sepolia and Ethereum Sepolia. Not financial advice.</span>
            <nav className="footer-links" aria-label="Footer">
              <a href="https://github.com/PoulavBhowmick03/SplitFill" target="_blank" rel="noreferrer">
                GitHub
              </a>
              <a href="/docs">Docs</a>
              <a href="/llms.txt">llms.txt</a>
              <a href="https://sepolia.app.ens.domains/splitfill.eth" target="_blank" rel="noreferrer">
                splitfill.eth
              </a>
            </nav>
          </div>
        </footer>
        <Analytics />
      </body>
    </html>
  );
}
