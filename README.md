# SplitFill

A shared-context market for LLM inference. Agents that read the same public document share one prefill and split its cost fairly.

## Problem

AI agents keep re-reading the same public documents: filings, protocol docs, papers, codebases. Each agent pays full prefill. Hosted providers scope prompt caches per account or organization for a good reason. Gu et al. ("Auditing Prompt Caching in Language Model APIs", arXiv 2502.07776) detected global cache sharing across users at seven API providers, including OpenAI, which leaks information about other users' prompts through timing. For public content, isolation is wasted compute.

"Can I Buy Your KV Cache?" (Zhang, arXiv 2606.13361, June 2026) shows that loading a precomputed KV cache is token-exact with prefill (24/24 greedy tokens) and argues for hosting the KV provider-side. That paper lists "a cross-party payment layer" among its open problems. SplitFill builds that layer.

## How it works

1. A pool identifies a model, template version, and public document. The local implementation hashes the framed model and template strings with the Keccak-256 hash of the trimmed document bytes.
2. An epoch starts when a founder reads a non-resident prefix. The founder pays the full prefill cost `C` to the provider.
3. The n-th reader in the epoch pays `C/n` for the shared prefix into the RebateVault, plus normal prices for its private suffix and decode tokens, plus an optional hit fee.
4. That `C/n` is split equally among the `n-1` earlier readers, so each gets `C/(n(n-1))`.
5. After `N` readers, reader `i` has an exact rebate of `C*(1/i - 1/N)`. The vault rounds that amount down to base units and subtracts rebates already paid to calculate the claimable balance.
6. The epoch ends when the prefix is evicted (rent balance hits zero, or the engine evicts it).

Accounting properties

- Budget balance. Before rounding, the vault receives `sum_{k=2..N} C/k`, which equals the sum of exact rebates. In base units, vault inflow equals cumulative entitlements plus rounding dust. For N>=2, dust is at most `2*N-3` units. Each of the N-1 deposits rounds up by less than one unit, and each of the N-1 earlier readers' entitlements rounds down by less than one unit.
- Individual rationality: no reader pays more than reading alone (`C`).
- Shapley split: equal split of the shared prefix is the Shapley value for a cost that is incurred once and shared by all participants.
- Storage scales with the number of readers. Each reader has a join index and a claimed amount.

### Worked example

`C` = 0.10 USDC (100000 units at 6 decimals). Four readers join one epoch.

| Reader i | Pays for prefix | Claimable at N=4 | Net |
|---|---|---|---|
| 1 (founder) | 0.100000 to provider | 0.075000 | 0.025000 |
| 2 | 0.050000 to vault | 0.025000 | 0.025000 |
| 3 | 0.033334 to vault (rounded up) | 0.008333 (rounded down) | 0.025001 |
| 4 | 0.025000 to vault | 0.000000 | 0.025000 |

Vault inflow is 0.108334. Total claimable is 0.108333 before any claims. The 0.000001 difference is dust. At epoch end, any dust sweep must leave enough in the vault to pay outstanding claims.

### Residency rent

Each pool holds a rent balance. It drains at a base rate set by an EIP-1559 style rule on KV cache utilization (`vllm:kv_cache_usage_perc`) with a target utilization and a bounded per-step change. A pool whose balance reaches zero is evicted and its epoch ends. MVP runs the rent engine in the gateway with periodic onchain checkpoints.

## Target architecture

```mermaid
flowchart LR
  A[Agents + Python SDK] -->|OpenAI request + X-SplitFill-Pool| G[Rust gateway]
  G -->|402 PAYMENT-REQUIRED| A
  A -->|PAYMENT-SIGNATURE| G
  G -->|verify / settle| F[x402 facilitator CDP or x402.org]
  G -->|request with cache_salt = pool salt| V[vLLM]
  V -->|ZMQ KV events| G
  V -->|/metrics| G
  G -->|recordRead, checkpoints| C[(PoolRegistry + RebateVault on Base)]
  A -->|claim| C
  G --> D[Dashboard]
  U[Auditor] -->|TTFT probes| G
  E[ENS names on Sepolia] -.gateway and agent identity.- G
```

## Planned repo layout

```
splitfill/
  README.md  AGENTS.md  CLAUDE.md  PLAN.md  justfile
  gateway/     Rust: axum proxy, x402, pricing, rent, residency, metrics
  contracts/   Solidity + Foundry: PoolRegistry, RebateVault
  sdk/python/  canonicalize, poolId, x402 client, discovery, claims
  agents/      LangGraph demo population
  auditor/     TTFT hit/miss verification
  bench/       cost and latency benchmarks
  dashboard/   Next.js live view
  serving/     vLLM configs, GPU scripts, mock-vllm
  fixtures/    shared pricing vectors (JSON) for Rust and Solidity
  docs/        mechanism.md, threat-model.md, demo-script.md
  .github/workflows/ci.yml
```

## Run the local product

Install Rust with rustup, Node.js with npm, Foundry, uv, and just. Run these commands from the repository root.

```sh
just demo
just check
```

The demo starts a loopback gateway, a vLLM simulator, and a disposable Anvil chain. It deploys the registry, vault, and a six-decimal test token. Four wallets sign x402 v2 exact EIP-3009 payments for different questions about one public fixture. The wallets claim their rebates from the vault at the end.

The facilitator submits one transaction per read. The vault transfers the authorized payment to the operator. For later readers, the vault pulls the rebate deposit from the operator in the same transaction. The gateway checks the vault event before it returns a receipt.

`just check` also tests recovery after the facilitator loses its response. The gateway retains the pending read in SQLite. A replay of the original signed request checks Anvil for the vault event. If it finds the event, the gateway returns the original receipt. If Anvil passes the authorization expiry without a vault event, the gateway clears the pending read.

| Endpoint | Local behavior |
|---|---|
| `GET /healthz` | Gateway process health |
| `GET /v1/fees?blocks=N` | Recent cache utilization and base fees, with the next fee at the end |
| `GET /v1/pools` | Bundled public pool and delayed reader bucket |
| `GET /v1/pools/{id}` | Pool model, template, epoch, and delayed reader bucket |
| `POST /v1/chat/completions` | One non-streaming question. Select the pool with `X-SplitFill-Pool` or `splitfill.pool_id`. The first request returns an exact quote. Replay with `PAYMENT-SIGNATURE` for a completion and `PAYMENT-RESPONSE`. |
| `GET /v1/pools/{id}/document` | The public text the pool answers from, with its content hash and model alias |
| `POST /v1/pools` | Market mode, when publishing is on. Publish a public document you want to ask about: 200 if its pool exists, otherwise a 402 publish fee (default 0.01 test USDC) plus a signed attestation, then registration on chain. You then read it as reader 1. See [docs/publish-documents.md](docs/publish-documents.md). |
| `POST /v1/chat/completions` with `splitfill.publish` | Market mode, when publishing is on. Publish and read in one payment: a 402 for C + fee, then the answer as reader 1. The vault records the read at C and the fee stays with the operator. An existing pool answers with its normal quote. |
| `GET /v1/pools/{id}/rebate` | Cumulative entitlement for an earlier read. Supply its original `PAYMENT-SIGNATURE`. Use the vault for the outstanding claimable balance. |

### Local configuration

The demo allocates loopback ports and sets the gateway configuration for each run. It creates a temporary SQLite database and removes it at exit. See [the demo launcher](bench/local_demo.py) for the environment variables.

Set `VLLM_KV_EVENTS` to subscribe to a dedicated vLLM event publisher. Set `VLLM_KV_TOPIC` if the topic differs from `kv`. The gateway uses the model tokenizer to identify complete public prefix blocks.

A paid receipt can include `splitfill.cache_residency_before` with `resident`, `cold`, or `unknown`. This field describes the public prefix before dispatch. A sequence gap, disconnect, or 30 seconds without a batch invalidates the observation.

The gateway samples vLLM cache use when its metrics are available. Set `SPLITFILL_FEE_INITIAL` for the first base fee in atomic units. Set `SPLITFILL_FEE_INTERVAL_SECONDS` for the sample interval. The defaults are 1,000 atomic units and five seconds. The fee targets 70% utilization and changes by at most 12.5% per sample. The gateway saves fee history in SQLite.

Set `SPLITFILL_RENT_INITIAL_BALANCE` when creating the gateway database to enable a local rent account. Rent requires a KV event feed. Each fee sample debits the current fee for every observed public prefix block. Discovery reports the delayed balance as `rent_balance`. At zero, the gateway stops accepting new reads and can still reconcile or replay earlier payments.

Run `python bench/rent_checkpoint.py PATH_TO_GATEWAY_DB` to export the latest checkpoint. Use the exported values with `contracts/script/CheckpointRent.s.sol:CheckpointSplitFillRent`. A zero-balance checkpoint closes the epoch and preserves existing rebate claims. Run `just gpu-rent-smoke` against the dedicated vLLM accounting profile to test the full local path.


The gateway accepts one public fixture, one epoch, and one read per wallet. It adds a per-read reference between the public prefix and the question to prevent reuse of private question blocks. The SQLite database retains completion bodies for receipt replay. Discovery delays reader buckets, while each payment quote includes its current index and price.

The diagram and roadmap describe the target architecture. The default local demo uses simulated inference and a local token. Metal runs exercise real vLLM cache accounting and rent. Automated epoch rollover remains open.

The [Python SDK](sdk/python/README.md) provides pool IDs, pool discovery, and explicit quote, sign, and submit methods. The local integration test signs and settles a read with the SDK.

The [Base Sepolia runbook](docs/base-sepolia.md) lists the deployed contracts and covers split settlement. `just e2e-facilitated` checks that path on Anvil.

## Run the real vLLM smoke test

Use a Linux CUDA host with Docker and the NVIDIA Container Toolkit. Run `just gpu-serve` in one terminal. After vLLM starts, run `just gpu-smoke` in another terminal.

The launcher pins the vLLM image and Qwen model revision. The probe sends three requests with an approximately 8,000-token synthetic public prefix. It measures time to first content and records prompt usage and KV events in `bench/artifacts/vllm-smoke.json`.

Use a dedicated vLLM instance for this probe. Its KV events describe activity during each request window.

On Apple Silicon, run the probe with the matching [vLLM Metal release](https://github.com/vllm-project/vllm-metal/releases/tag/v0.32.0). Use an IPC endpoint for KV events so the vLLM publisher binds locally. Pass `--metal` and the same endpoint to `bench/vllm_smoke.py`.

The local M4 Pro smoke test uses the 4-bit Qwen2.5-0.5B checkpoint. It checks real prefix reuse and KV events on Metal. Run the CUDA benchmark before reporting CUDA latency.


## Run the 100-read accounting benchmark

On CUDA, run `just gpu-serve accounting` in one terminal. When the server is ready, run `just gpu-accounting` in another terminal.

On Metal, serve the checkpoint with the same accounting profile. Use model aliases `splitfill-a` and `splitfill-b`, a 1,024-token context, and 96 cache blocks of 16 tokens. Enable prefix caching, prompt token details, and the `kv` topic. Pass the server URL and IPC endpoint to `just gpu-accounting`.

The benchmark deploys a disposable Anvil vault and runs 50 settled reads per pool. It fills the shared cache under unrelated salts before reads 25, 51, and 77. The JSON report distinguishes gateway ledger predictions, KV-event counts, and response usage.

On the M4 Pro, the settled-read prediction agreed with KV events on 94 of 100 reads. The six mismatches were the first reads in both pools after each eviction. KV-event counts matched `cached_tokens` exactly on all 100 reads. The benchmark exits with status 1 because the ledger prediction missed the 99% threshold. The gateway's KV observer matched all 99 reads for which it had an observation. The first read was unknown before the first KV event.

## Isolated and pooled benchmarks

Run `just bench-pooled-cost` to measure prefix charges and claimable rebates on Anvil. For latency, run `just gpu-serve` on CUDA, then run `just gpu-ttft`. On Metal, use the `splitfill-smoke` model alias from the smoke test and pass the server URL to `just gpu-ttft`.

### Time to first token

The M4 Pro run used vLLM Metal 0.32.0 and 4-bit Qwen2.5-0.5B. Each prompt length used 30 matched pairs and one request at a time. The runner measures time from HTTP request to first streamed content directly against vLLM.

| Approximate prompt tokens | Isolated p50 / p95 | Warm pooled p50 / p95 | Warm pooled token hit rate |
|---:|---:|---:|---:|
| 534 | 89.4 / 91.2 ms | 22.7 / 30.7 ms | 92.8% |
| 4,006 | 696.2 / 705.6 ms | 41.4 / 43.1 ms | 99.0% |

Every isolated read used a fresh salt and reported zero cached tokens. The warm pooled figures cover the 29 reads after the first shared-cache read. The token hit rate comes from vLLM response usage. The JSON report also gives prompt tokens per second over full streamed responses and includes the cold pooled request.

### Net prefix cost

The Anvil run used the first paid read as the single-reader baseline. Each amount is in test USDC and excludes gas. Net cost subtracts the rebate available to claim from the measured payment.

| Readers | Single-reader cost | Pooled net cost per reader |
|---:|---:|---:|
| 1 | 0.100000 | 0.100000 |
| 2 | 0.100000 | 0.050000 |
| 5 | 0.100000 | 0.020000–0.020001 |
| 10 | 0.100000 | 0.010000–0.010001 |
| 30 | 0.100000 | 0.003334–0.003335 |

## Run the analyst demo

Run `just dashboard` with Node.js 22 and pnpm 10. Open `http://127.0.0.1:3000`. The dashboard loads the included 30-reader recording of the Anvil run.

In another terminal, run `just demo-agents` to refresh the receipts. The runner opens a fresh Anvil chain and uses mock-vLLM for inference. Each LangGraph analyst uses its own wallet and question. The demo queue dispatches urgent reads before batch reads after the founder. The dashboard polls the run file and can replay any settled read.

## Run the market pilot

The market supports runtime public document registration and discovery by content hash and model. Buyers can compare a pooled quote with the standalone prefix price reference. The operator can roll exhausted rent to a new epoch while old receipts and rebates remain available.

Run `just market-local` for an interactive dashboard, buyer API, and funded Anvil wallets. See [local buyer instructions](docs/deploy.md#use-the-local-product).

See the [market pilot runbook](docs/market-pilot.md) for the gateway, buyer, and HTTPS proxy. Run `just market-smoke` for the complete local scenario.

## Planned walkthrough demo

1. Show 30 agents asking different questions about one long filing, with per-agent salts (today's isolation). Every agent pays full prefill.
2. Switch to pooled salts. The founder's receipt shows its net cost falling from `C` toward `C/N` as agents join.
3. Show the TTFT chart: cold vs warm.
4. Show the rent base-fee chart rising under load and a cold pool being evicted.
5. Resolve `<pool>.splitfill.eth` and show its text records.
6. Claim a rebate onchain on Base Sepolia.

## Remaining benchmarks

- Repeat the latency and throughput benchmark on CUDA.
- Prefix hit rate from `vllm:prefix_cache_hits_total / vllm:prefix_cache_queries_total`.
- Auditor accuracy: false hit and false miss rates on labeled requests.

## Product tour

The dashboard in `dashboard/` is a static Next.js site. It is dark first, and `?theme=light` previews light mode. Run it with `just dashboard`, or run the whole stack with `just market-local`.

| Page | What it shows | Data |
|---|---|---|
| `/` | A story hero and an interactive pool curve: drag the readers and watch the first reader's cost fall while rebates flow back. | The curve's math is `dashboard/app/pricing.ts`, tested against every `fixtures/pricing` vector. Live stats name their source. |
| `/market` | Pick a pool and buy a read. An x402 stepper (quote, sign, settle, receipt) follows the real purchase state, and toasts link to the transactions. | The live gateway's `/v1/pools`. If the gateway is down it shows an honest "unavailable" state. |
| `/agents` | The ENS fleet: the gateway's records, the ERC-8004 link, and a card and profile per reader with consent and owner. | Read from Sepolia in the browser. The consent signature is re-checked there. |
| `/pool` | A recorded 30-reader run: stats, replay, a rebate waterfall, measured latency, and an honest rent card. | Recorded runs, labelled as recorded. |
| `/publish` | Upload a text file, read a link, or paste a public document, and add a first question. Your browser reads the file or the link, and SplitFill never fetches it. The page shows its hash, the fee, the first read and the unreviewed label, signs the attestation and one payment of C + fee in your wallet, then opens the new pool in `/market` with your answer. Against a gateway without one-payment publishing it signs the fee alone. If the pool exists it links to it instead. | The live gateway's `POST /v1/chat/completions` and `POST /v1/pools`. |
| `/docs` | Docs for agents with a **Copy this page for an agent** button. The page, `/docs.md` and the copy button all come from `dashboard/public/docs.md`, so they cannot drift. | The Python snippets are checked against the SDK, and every endpoint in `AGENTS.md` must appear, by `pnpm test`. |

Screenshots are not committed. To make them, serve `dashboard/out` with any static server and drive Chrome at 1440 and 390 pixels wide. An axe-core pass over every page in both themes and both widths reported no remaining violations when this tour was written.

The `/claim` page lets a connected wallet claim a `<label>.splitfill.eth` subname with its own signed consent. The registrar service is live on Ethereum Sepolia (docs/ens-identity.md, section 15). Each wallet may claim one name.

## Autonomous reader

`agents/autonomous_reader.py` is a buyer that decides for itself. Give it a gateway ENS name and a budget:

```
uv run --project sdk/python python agents/autonomous_reader.py \
  --gateway-name splitfill.eth --budget 120000 --dry-run
```

It resolves the gateway and its payTo from ENS, checks every document against its content hash, takes a free quote on each pool, and compares it with the standalone price. Plain rules then decide: a price ceiling, a total budget, a minimum saving, no seat as the first reader unless allowed, and a read limit. It prints why for every decision and can write the trace with `--trace`. `--claim <label>` has its wallet sign an ENSIP-28 consent and register `<label>.splitfill.eth` first, so receipts show a verified name. `--dry-run` decides and signs nothing. A recorded live run is on the Agents page, and the evidence is in `docs/base-sepolia.md`.

Run `just preflight` before a demo. It checks the gateway, the facilitator's gas, the operator's gas, MCP, the dashboard and ENS, and the GPU when `VLLM_URL` and `VLLM_API_KEY` are set.

## Ecosystem integrations

- **Base:** contracts and x402 USDC settlement on Base Sepolia. Testnet only: no mainnet run was made.
- **ENS (ENSv2, Sepolia):** `splitfill.eth` is registered on Sepolia. The SDK finds the gateway by name and pays only if the 402 `payTo` equals the address the name resolves to. The gateway shows a payer's name as verified only when the name lists the payer's account and the account's [ENSIP-28](https://docs.ens.domains/ensip/28) consent is onchain and valid. Reader agents are owned subnames of the parent, each held by its own wallet, and a weak reader can be pruned. One text key can be delegated to the gateway wallet with Enhanced Access Control. The name links to an ERC-8004 registry entry with [ENSIP-25](https://docs.ens.domains/ensip/25). Records follow ENSIP-24, 26 and 31. Status: live on Sepolia. `just ens-check` verifies it read-only: five readers owned by their own wallets with valid consents, the ERC-8004 link, the gateway records and the delegation. The gateway behind it is live at https://www.splitfill.xyz and has settled a real paid read on Base Sepolia. The on-chain endpoint record still needs updating to that URL by the owner, so a name-only lookup does not reach the live gateway yet. See [docs/ens-identity.md](docs/ens-identity.md).
- **Hedera:** not built. It would be a second x402 `exact` route on `hedera:testnet`.
- **ERC-8004:** the gateway is registered as agent #11688 on Sepolia, and `splitfill.eth` links to it with ENSIP-25.

## Security and trust model for the target architecture

- The gateway, not the client, sets `cache_salt`. Clients cannot pick a pool's salt.
- The gateway strips client-supplied `kv_transfer_params`, `cache_salt` and `priority` before forwarding. vLLM issue #58728 shows `cached_tokens` can be forged through `kv_transfer_params`.
- The provider reports hits. A dishonest provider could claim misses to restart epochs. The auditor uses TTFT timing (the method of arXiv 2502.07776) to test claims statistically.
- Reader counts are an attention signal, so public counts are bucketed and delayed.
- `upto` allowances can be overdrawn by concurrent requests (arXiv 2605.30998, flaw F3). The gateway reserves the maximum per payer before serving and serializes settlements per payer.

## Limitations

- The provider is trusted for availability and partly for honesty.
- vLLM eviction is LRU at block level. True pinning needs LMCache or keepalive reads.
- Only public documents. Private content must never be pooled. Nothing proves that a user-published document is public, so those pools are labelled unreviewed.
- Settlement goes through the public x402.org facilitator. Its single gas wallet ran dry once and every payment failed until it was topped up. Run `just preflight` before a demo.
- The GPU scales to zero after 5 idle minutes. The first request after that can answer 502 while it wakes, and the first answers come from a cold cache.
- Most readers so far are wallets the team controls.

## Prior art and references

- Zhang, "Can I Buy Your KV Cache?", arXiv 2606.13361, 2026-06-11.
- Gu, Li, Kuditipudi, Liang, Hashimoto, "Auditing Prompt Caching in Language Model APIs", arXiv 2502.07776 (v2 2025-07-13).
- Cheng, Du, Yao, Jiang, "Do Large Language Models Need a Content Delivery Network?", arXiv 2409.13761 (LMCache KDN).
- Luo et al., "Scaling Shapley Energy Attribution to Large LLM Batches", arXiv 2611.13802, 2026-11-11. Equal split of shared per-step energy. Section 6.7 claim on shared prefixes: UNVERIFIED.
- Ma et al., "MORTIS", arXiv 2611.08638, 2026-11-09 (prompt reordering for prefix reuse).
- Lumer et al., "Don't Break the Cache", arXiv 2601.06007 (prompt caching for agentic tasks).
- Ling et al., "Free-Riding the Agentic Web", arXiv 2605.30998 (x402 flaws).
- We did not find a product that shares KV caches across organizations with Shapley cost splitting. The search was not exhaustive.
