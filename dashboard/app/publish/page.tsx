import type { Metadata } from "next";
import { PublishView } from "../publish-view";

export const metadata: Metadata = { title: "Publish a document | SplitFill" };

export default function PublishPage() {
  return (
    <main className="wrap page" id="main">
      <div className="page-head">
        <p className="eyebrow">
          <b>Publish</b> Base Sepolia testnet
        </p>
        <h1>Bring a public document to the market.</h1>
        <p>
          If nobody has asked about a document yet, you can open its pool. You
          pay a small fee and read first. Everyone who reads after you shares
          the cost, and part of it comes back to you.
        </p>
      </div>
      <PublishView />
    </main>
  );
}
