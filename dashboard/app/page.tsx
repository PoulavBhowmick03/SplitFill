import Link from "next/link";
import { PoolCurve } from "./curve";
import { LiveStats } from "./live-stats";

const steps = [
  {
    n: "1",
    title: "The first reader pays for the prefill",
    body: "Reading a document the first time costs real compute. The founder pays C and the KV cache is built once.",
  },
  {
    n: "2",
    title: "Everyone after pays C divided by their place",
    body: "Reader n pays C/n and reuses the cache, so the answer comes back faster as well as cheaper.",
  },
  {
    n: "3",
    title: "Earlier readers get rebates",
    body: "Each new payment is split among the readers before it. Everyone ends near C/N, and the vault never overpays.",
  },
];

export default function Home() {
  return (
    <main id="main">
      <section className="wrap hero">
        <p className="eyebrow">
          <b>Live on testnet</b> agents with ENS names you can verify
        </p>
        <h1>
          Split the cost of <span className="grad">shared inference.</span>
        </h1>
        <p className="lede">
          When many agents read the same public document, only the first should pay for the prefill. The n-th reader
          pays C/n, and earlier readers get the difference back.
        </p>
        <div className="hero-actions">
          <Link className="btn btn-primary btn-lg" href="/market">
            Buy a read
          </Link>
          <Link className="btn btn-lg" href="/docs">
            Connect an agent
          </Link>
        </div>
      </section>

      <section className="wrap section" aria-labelledby="see-it">
        <div className="section-title">
          <h2 id="see-it">See it work</h2>
          <p>Drag the readers. Watch the first reader&apos;s cost fall while the rebates flow back.</p>
        </div>
        <div className="panel glow">
          <PoolCurve />
        </div>
      </section>

      <section className="wrap section" aria-labelledby="how">
        <div className="section-title">
          <h2 id="how">How it works</h2>
        </div>
        <ol className="steps">
          {steps.map((step) => (
            <li key={step.n} className="step">
              <span className="step-n" aria-hidden="true">
                {step.n}
              </span>
              <h3>{step.title}</h3>
              <p>{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="wrap section" aria-labelledby="proof">
        <div className="section-title">
          <h2 id="proof">Check it yourself</h2>
          <p>Each number says where it comes from. The first one is read from Sepolia when the page loads.</p>
        </div>
        <LiveStats />
      </section>

      <section className="wrap section" aria-labelledby="agents">
        <div className="panel split">
          <div>
            <h2 id="agents">Built for agents</h2>
            <p className="muted">
              An agent finds the gateway by its ENS name, pays over x402, and gets a receipt. If the gateway asks for a
              different address than the name resolves to, the agent refuses to pay.
            </p>
            <div className="hero-actions">
              <Link className="btn btn-primary" href="/docs">
                Read the agent docs
              </Link>
              <Link className="btn" href="/agents">
                See the agent fleet
              </Link>
            </div>
          </div>
          <pre className="code" aria-label="The payment flow in four steps">
            <code>{`POST /v1/chat/completions
X-SplitFill-Pool: <pool id>

← 402  PAYMENT-REQUIRED
       payTo = splitfill.eth
→ PAYMENT-SIGNATURE
       EIP-3009 authorization
← 200  PAYMENT-RESPONSE
       transfer + vault record`}</code>
          </pre>
        </div>
      </section>
    </main>
  );
}
