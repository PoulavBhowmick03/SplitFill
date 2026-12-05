import Link from "next/link";

export default function Home() {
  return (
    <main className="wrap page" id="main">
      <div className="page-head">
        <p className="eyebrow">
          <b>New</b> ENS-verified agents, live on Sepolia
        </p>
        <h1>Split the cost of shared inference.</h1>
        <p>
          Agents reading the same public document share one prefill. The n-th
          reader pays C/n, and earlier readers get rebates.
        </p>
        <p style={{ marginTop: 24, display: "flex", gap: 12, flexWrap: "wrap" }}>
          <Link className="btn btn-primary btn-lg" href="/market">
            Buy a read
          </Link>
          <Link className="btn btn-lg" href="/docs">
            Connect an agent
          </Link>
        </p>
      </div>
    </main>
  );
}
