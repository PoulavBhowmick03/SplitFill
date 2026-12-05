import type { Metadata } from "next";
import { Suspense } from "react";
import { AgentsView } from "../agents-view";

export const metadata: Metadata = { title: "Agents | SplitFill" };

export default function AgentsPage() {
  return (
    <main className="sf-main" id="main">
      <Suspense fallback={<p className="sf-mono-sm muted" role="status">Loading Sepolia ENS records…</p>}>
        <AgentsView />
      </Suspense>
    </main>
  );
}
