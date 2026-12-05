import type { Metadata } from "next";
import { Market } from "../market";

export const metadata: Metadata = { title: "Market | SplitFill" };

export default function MarketPage() {
  return (
    <main className="sf-main" id="main">
      <Market />
    </main>
  );
}
