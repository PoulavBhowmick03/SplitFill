import type { Metadata } from "next";
import { ClaimView } from "../claim-view";

export const metadata: Metadata = { title: "Claim a name | SplitFill" };

export default function ClaimPage() {
  return (
    <main className="sf-main" id="main">
      <ClaimView />
    </main>
  );
}
