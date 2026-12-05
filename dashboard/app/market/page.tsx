import type { Metadata } from "next";
import { Market } from "../market";

export const metadata: Metadata = { title: "Market | SplitFill" };

export default function MarketPage() {
  return (
    <main className="wrap page" id="main">
      <div className="page-head">
        <p className="eyebrow">
          <b>Market</b> Base Sepolia
        </p>
        <h1>Buy a read. Pay your share.</h1>
        <p>
          Pick a public document. The quote shows what you pay now, and what
          you get back as more readers join.
        </p>
      </div>
      <Market />
    </main>
  );
}
