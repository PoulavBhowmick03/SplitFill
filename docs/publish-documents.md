# Design: letting users publish their own public documents

Status: design only. Nothing here is implemented. `POST /v1/pools` stays listed as planned in AGENTS.md. The owner must answer the questions in [Decisions the owner must make first](#decisions-the-owner-must-make-first) before anyone builds it.

## How publishing works today

Only the operator publishes. Publishing one document takes three steps, all run by `serving/market_operator.py`.

1. The tool canonicalizes the text, then computes the content hash (keccak256 of the trimmed UTF-8 bytes) and the pool ID (model, template version and content hash).
2. It sends `PoolRegistry.register(poolId, contentHash, uri, modelId)` and `startEpoch(poolId)` from the operator key. The registry has one immutable `OPERATOR` address, and both functions revert for anyone else.
3. It calls `POST /v1/operator/pools` on the gateway's loopback port with the admin token. The gateway checks that the registry entry matches the document, the model and an active epoch. Then it adds the pool to `catalog.json` and serves it.

Facts that shape every option:

- **Gas grows with the document.** The tool registers the whole document as a base64 `data:` URI, and the registry stores that string in contract storage. Storage costs about 20,000 gas per 32 bytes, and base64 adds a third. A 2 KB sample is cheap on Base Sepolia. The gateway's 256 KiB limit would cost far more.
- **Every pool costs the server.** Each pool gets its own SQLite ledger and fee sampler in the gateway. It also competes for the GPU's KV cache. More pools mean fewer documents stay warm, and a cold document makes the next reader pay full price again. Rent would evict idle pools, but it needs KV events, and those are off on Modal.
- **Text is now redistributed.** `GET /v1/pools/{id}/document` serves the full text to anyone. A publisher therefore needs the right to redistribute the text, not only to read it.
- **The price is one number for all pools.** The gateway charges `SPLITFILL_PREFIX_COST` for every pool, whatever its length. The vault fixes the cost per epoch at the first read, so a price per document needs no change to the rebate math or the fixtures (invariant 8). The gateway would only pass a different `cost` per pool.
- **The registry holds no title, source or licence.** The dashboard labels a pool by its first line. A publish flow needs this metadata, and it can live in the gateway catalog without a contract change.

## Options

### A. Requests reviewed by the operator

A user submits a request: the source URL, the exact text, the licence, and a title. A human operator reviews it. If it passes, the operator runs `market_operator.py` as today.

- **Mechanism:** a form or a GitHub issue template. There is no new gateway endpoint. The operator records the source and licence beside the document, as `fixtures/docs/README.md` does.
- **Gas:** the operator pays. The cost is two transactions per document.
- **Abuse:** human review, so spam costs the attacker nothing but is never published.
- **Private content:** the reviewer checks the source and the licence by hand.
- **Cost to build:** a template and a written review checklist. Days, not weeks.
- **Weakness:** it does not scale, and nothing is self-service.

### B. Gateway endpoint with a publish fee

Add `POST /v1/pools`. The publisher sends the text, the source URL, the licence and a title, and pays a publish fee through x402. The gateway checks the request, then the operator key registers it.

- **Mechanism:**
  1. The gateway validates the request: UTF-8, size cap, licence from an allow list, and a title.
  2. It fetches the source URL with no cookies and no credentials, and it follows no redirect to another host. It rejects 401, 402 and 403 responses. The canonical text must appear in the fetched page, after the same canonicalization.
  3. The publisher pays an x402 `exact` fee in test USDC to the operator. The fee covers the two transactions.
  4. The request waits in a queue. The operator approves it, or the gateway approves it at once when the source host is on an allow list (for example `eips.ethereum.org`, `arxiv.org` abstracts, `.gov` sites).
  5. The operator key sends `register` and `startEpoch`. The gateway then publishes the pool through the existing internal path, and stores the source, licence and title in its catalog.
- **Gas:** the operator pays and recovers it from the fee. The fee needs a gas estimate that grows with size, or a much smaller size cap.
- **Abuse:** the fee, a per-wallet rate limit, a size cap, a cap on live pools, and removal with `endEpoch`.
- **Private content:** the fetch check proves that the text was reachable without logging in, from the gateway's network, at that moment. It does not prove a licence. The licence allow list and the takedown process cover the rest.
- **Cost to build:** a new endpoint with tests, a queue table, a fee quote, a fetch sandbox (time limit, size limit, and no private IP ranges, so it cannot be turned against internal services), catalog metadata, and dashboard pages. Weeks.
- **Weakness:** the operator key signs content that someone else chose. A bad approval is the operator's mistake.

### C. Open on-chain registration

Change `PoolRegistry` so that anyone can call `register`, or add a `PUBLISHER` role. The publisher pays gas. The gateway watches `PoolRegistered` events and decides for itself what to serve.

- **Mechanism:** a contract change and a redeploy. The vault stores its registry as an immutable, so both contracts must be redeployed. Pools and rebates on the current contracts stay where they are. The gateway's listing policy (fetch check, licence allow list, review queue) applies before it serves a pool.
- **Gas:** the publisher pays.
- **Abuse:** spam costs the spammer gas. A registry entry does not oblige the gateway to serve it, so the listing policy still filters everything.
- **Private content:** the same checks as B, but at listing time. The text is public on-chain the moment someone registers it, whatever the gateway does. The project cannot remove it.
- **Cost to build:** a Solidity change with Foundry tests, a redeploy and Sourcify verification on Base Sepolia, an event watcher in the gateway, and everything in B except the fee. The longest option.
- **Weakness:** anyone can put private or infringing text on-chain under the SplitFill registry, permanently.

## Recommendation

Start with A. It answers the three questions with a person, it needs no new code, and it fits a testnet demo. If demand grows, build B with operator approval for every request, then relax that for allow-listed sources. Avoid C unless the owner wants publishers to own their pools, because on-chain text cannot be taken down.

For B and C, stop registering the full text as a `data:` URI. Register an HTTPS or IPFS URI for the source, and keep the text in the gateway catalog. The content hash in the registry still pins the exact bytes.

## Decisions the owner must make first

1. **Who pays gas for registering a pool?** The operator (A, or B with a fee), or the publisher (C)? If there is a fee, how is it set, and is it refunded when a request is rejected?
2. **How are abuse and spam limited?** Choose from: human review, a publish fee, a per-wallet rate limit, a size cap, and a cap on live pools. What happens when the cap is reached? Who can remove a pool, and how fast?
3. **How are private and paywalled documents kept out?** AGENTS.md forbids pooling them. Which licences are allowed? Is a public fetch check enough, or must a person review every document? Who handles takedown requests, and where does someone send one?

Further questions:

4. Does a publisher earn anything, such as a share of reads? That would be new pricing logic. It would need a fixture vector used by both the Rust and Foundry tests (invariant 8).
5. Should the price scale with the document's token count, instead of one `SPLITFILL_PREFIX_COST` for every pool?
6. Which model alias may publishers choose? Today the live gateway serves `splitfill-a` only.
7. How many pools can the GPU keep warm, and should idle pools be evicted while rent is off on Modal?
8. Should the gateway store the title, source and licence, and should the dashboard show them? A licence that requires attribution, such as CC BY, makes this necessary.
