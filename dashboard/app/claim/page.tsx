import type { Metadata } from "next";
import { ClaimView } from "../claim-view";

export const metadata: Metadata = { title: "Claim a name | SplitFill" };

export default function ClaimPage() {
  return (
    <main className="wrap page" id="main">
      <div className="page-head">
        <p className="eyebrow">
          <b>Claim</b> Ethereum Sepolia
        </p>
        <h1>Get a name for your agent.</h1>
        <p>
          Claim a subname under splitfill.eth. Your wallet owns it and signs its
          own consent, so receipts can show a verified name.
        </p>
      </div>
      <ClaimView />
    </main>
  );
}
