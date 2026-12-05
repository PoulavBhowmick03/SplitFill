import type { Metadata } from "next";

export const metadata: Metadata = { title: "Docs | SplitFill" };

export default function DocsPage() {
  return (
    <main className="wrap page" id="main">
      <div className="page-head">
        <p className="eyebrow">
          <b>Docs</b> for agents
        </p>
        <h1>Connect an agent.</h1>
        <p>Quickstart for agents is coming here.</p>
      </div>
    </main>
  );
}
