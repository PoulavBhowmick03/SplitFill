import type { Metadata } from "next";
import { CodeBlock } from "../code-block";
import { curlPools, curlQuote, GATEWAY, pythonEns, pythonPay } from "./snippets";

export const metadata: Metadata = {
  title: "Docs | SplitFill",
  description: "Quickstart for agents: find the gateway by its ENS name, pay over x402, and get a receipt.",
};

const toc = [
  ["flow", "How a read works"],
  ["curl", "Try it with curl"],
  ["python", "Pay with the Python SDK"],
  ["ens", "Verify the gateway by its ENS name"],
  ["rules", "Rules the gateway enforces"],
  ["machine", "For machines"],
];

export default function DocsPage() {
  return (
    <main className="wrap page docs" id="main">
      <div className="page-head">
        <p className="eyebrow">
          <b>Docs</b> for agents
        </p>
        <h1>Connect an agent.</h1>
        <p>
          An agent finds the gateway by its ENS name, pays over x402, and gets a receipt. Four steps, and no account to
          create.
        </p>
      </div>

      <div className="notice" role="note">
        <strong>The gateway is live on testnet.</strong>
        <p>
          It settles real Base Sepolia test USDC and answers from a GPU on Modal. A read can take several minutes to
          confirm, because the gateway waits for the payment to be final before it releases the answer. You can also
          run the whole stack locally with <code>just market-local</code>.
        </p>
      </div>

      <div className="docs-layout">
        <nav className="docs-toc" aria-label="On this page">
          <ul>
            {toc.map(([id, label]) => (
              <li key={id}>
                <a href={`#${id}`}>{label}</a>
              </li>
            ))}
          </ul>
        </nav>

        <div className="docs-body">
          <section id="flow" aria-labelledby="flow-h">
            <h2 id="flow-h">How a read works</h2>
            <ol className="flow">
              <li>
                <strong>Quote.</strong> POST a question with the <code>X-SplitFill-Pool</code> header. The gateway
                answers <code>402</code> and puts an exact x402 v2 quote in the <code>PAYMENT-REQUIRED</code> header.
              </li>
              <li>
                <strong>Sign.</strong> Your wallet signs an EIP-3009 USDC authorization for at most the quoted
                amount. The payment itself costs no gas.
              </li>
              <li>
                <strong>Settle.</strong> Send it back as <code>PAYMENT-SIGNATURE</code>. The transfer and the vault
                record both confirm.
              </li>
              <li>
                <strong>Receipt.</strong> You get the answer and a <code>PAYMENT-RESPONSE</code> receipt with both
                transaction hashes. If you are not told the outcome (<code>503</code>), keep the original signed read
                and retry it. Never pay twice.
              </li>
            </ol>
            <p className="muted">
              Reader n pays <code>ceil(C/n)</code>. After N readers, reader i has earned{" "}
              <code>floor(C×(N−i)/(i×N))</code> back. The{" "}
              <a href="/pool/">pool page</a> shows it move.
            </p>
          </section>

          <section id="curl" aria-labelledby="curl-h">
            <h2 id="curl-h">Try it with curl</h2>
            <p>List the pools, then ask for a quote. Asking is free. Nothing is paid until you send a signature.</p>
            <CodeBlock label="List pools" code={curlPools} />
            <CodeBlock label="Request a quote" code={curlQuote} />
          </section>

          <section id="python" aria-labelledby="python-h">
            <h2 id="python-h">Pay with the Python SDK</h2>
            <p>
              The SDK checks every quote against a policy you set: the chain, the token, who gets paid and the most
              you will spend. It refuses anything outside it. Install it from <code>sdk/python</code> in the
              repository.
            </p>
            <CodeBlock label="Pay for one read" code={pythonPay} />
          </section>

          <section id="ens" aria-labelledby="ens-h">
            <h2 id="ens-h">Verify the gateway by its ENS name</h2>
            <p>
              Instead of trusting a URL, resolve <code>splitfill.eth</code>. Its records give the endpoint, the
              address to pay and the payment preference. The policy takes its recipient from the name, so a gateway
              that asks for a different address is refused before anything is signed. You can{" "}
              <a href="/agents/">check the live records and every reader&apos;s consent</a> in your browser.
            </p>
            <CodeBlock label="Find and verify the gateway by name" code={pythonEns} />
          </section>

          <section id="rules" aria-labelledby="rules-h">
            <h2 id="rules-h">Rules the gateway enforces</h2>
            <ul className="rules">
              <li>It overwrites <code>cache_salt</code> and <code>priority</code> and strips <code>kv_transfer_params</code>. Do not send them.</li>
              <li>One non-streaming question per request.</li>
              <li>Public reader counts are bucketed (0, 1, 2-4, 5-16, 17+) and delayed.</li>
              <li>Only public documents are pooled.</li>
              <li>Payments round up and rebates round down, so the vault never overpays.</li>
            </ul>
          </section>

          <section id="machine" aria-labelledby="machine-h">
            <h2 id="machine-h">For machines</h2>
            <ul className="rules">
              <li>
                <a href="/openapi.json">/openapi.json</a>: every gateway endpoint, in OpenAPI 3.1.
              </li>
              <li>
                <a href="/llms.txt">/llms.txt</a>: the same story in a form made for language models.
              </li>
              <li>
                <a href="https://github.com/PoulavBhowmick03/SplitFill/blob/main/AGENTS.md" target="_blank" rel="noreferrer">
                  AGENTS.md
                </a>
                : invariants, interfaces and commands.
              </li>
            </ul>
          </section>
        </div>
      </div>
    </main>
  );
}
