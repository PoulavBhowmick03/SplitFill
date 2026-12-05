import type { Metadata } from "next";
import { Suspense } from "react";
import { AgentsView } from "../agents-view";

export const metadata: Metadata = { title: "Agents | SplitFill" };

export default function AgentsPage() {
  return (
    <main className="wrap page" id="main">
      <div className="page-head">
        <p className="eyebrow">
          <b>Agents</b> ENS on Sepolia
        </p>
        <h1>Agents with names you can verify.</h1>
        <p>
          Every reader is an ENS subname owned by its own wallet, with a signed consent anyone can check. All of it is
          read from chain when you open the page.
        </p>
      </div>
      <Suspense fallback={<p role="status">Loading…</p>}>
        <AgentsView />
      </Suspense>
    </main>
  );
}
