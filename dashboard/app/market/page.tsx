import type { Metadata } from "next";
import { Market } from "../market";

export const metadata: Metadata = { title: "Market | SplitFill" };

export default function MarketPage() {
  return (
    <main className="wrap page" id="main">
      <div className="page-head">
        <p className="eyebrow">
          <b>Market</b> Base Sepolia testnet
        </p>
        <h1>Ask about a public document. Share the cost.</h1>
        <p>
          Reading a long document is the expensive part of an AI answer. Here,
          people who ask about the same document split that cost.
        </p>
      </div>
      <ol className="market-explainer" aria-label="How a read works">
        <li>
          <strong>A read is one question.</strong>
          <span>
            Pick a document and ask one question. The model reads the document,
            then answers.
          </span>
        </li>
        <li>
          <strong>The price falls as people join.</strong>
          <span>
            The first reader pays the full cost. The second pays half, the third
            a third. Earlier readers get part of each later payment back, so
            once they claim, everyone has paid the same share.
          </span>
        </li>
        <li>
          <strong>You get an answer and a receipt.</strong>
          <span>
            You see the answer and links to your payment on Base Sepolia. If
            others read after you, come back and claim part of your payment.
          </span>
        </li>
      </ol>
      <p className="market-testnet" role="note">
        This is a testnet demo. You pay with test USDC, which has no value.{" "}
        <a
          href="https://docs.base.org/get-started/get-funds"
          target="_blank"
          rel="noreferrer"
        >
          Get test funds ↗
        </a>
      </p>
      <Market />
    </main>
  );
}
