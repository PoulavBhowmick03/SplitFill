# AGENTS.md

This is the single source of truth for coding agents. Codex reads it directly. Claude Code loads it through `@AGENTS.md` in CLAUDE.md. Keep this file under 24 KiB so the Codex 32 KiB default cap leaves room for nested files.

## Purpose

SplitFill is a payment layer for shared KV caches. Agents reading the same public document share one prefill. The n-th reader pays C/n, split among earlier readers, so everyone ends at C/N. A Rust gateway proxies vLLM, charges via x402 USDC on Base, and records reads in a RebateVault contract.

## Repo map

- `gateway/` Rust (axum, tokio, alloy, tracing). Proxy, x402, pricing, rent, residency.
- `contracts/` Solidity, Foundry. PoolRegistry, RebateVault.
- `sdk/python/` canonicalization, poolId, x402 client, claims.
- `agents/` demo agents. `autonomous_reader.py` decides what to buy under a budget and writes a decision trace. `splitfill_mcp.py` is the MCP server.
- `auditor/` TTFT verifier. `bench/` benchmarks. `dashboard/` Next.js.
- `serving/` vLLM configs, `mock-vllm`, the operator tools (`market_operator.py`, `eip_library.py`). `fixtures/` shared pricing vectors. `docs/` specs.

## Commands

Run `just demo` for the four-reader Anvil demo. Run `just check` for Rust, Foundry, Python, and the local recovery test. Run `just mock-up` for the simulator alone.

| Package | Build | Test | Lint and format |
|---|---|---|---|
| gateway | `cargo build --workspace --locked` | `cargo test --workspace --locked` | `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo fmt --all --check` |
| contracts | `npm ci --ignore-scripts && forge build` | `forge test` | `forge fmt --check` |
| serving/mock-vllm | `uv sync --locked` | `uv run --locked pytest` | `uv run --locked ruff check .` |
| sdk/python | `uv sync --locked` | `uv run --locked pytest` | `just check` |

Run the Rust commands from the repository root. Run the other commands from the package directory. The root [CI workflow](.github/workflows/ci.yml) records the tool versions.

## Local stack against mock-vLLM

`just demo` starts Anvil, the simulator, the facilitator, and the gateway on loopback ports. It deploys a local test token, PoolRegistry, and RebateVault. It funds four disposable wallets and submits one signed read per wallet.

The simulator uses 16-token cache blocks, salt scoping, and synthetic KV events. Its counters and delay only describe the simulator.

## Environment

Never commit secrets. `.env` is gitignored. Only testnet keys in development. Variables: `SPLITFILL_CHAIN_ID`, `SPLITFILL_RPC_URL`, `SPLITFILL_USDC`, `SPLITFILL_FACILITATOR_URL`, `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET`, `SPLITFILL_OPERATOR_KEY`, `SPLITFILL_PAY_TO`, `SPLITFILL_VAULT`, `SPLITFILL_REGISTRY`, `VLLM_URL`, `VLLM_API_KEY`, `VLLM_KV_EVENTS`, `SPLITFILL_SALT_SECRET`. Publishing (gateway and bridge, off by default): `SPLITFILL_PUBLISH_ENABLED`, `SPLITFILL_PUBLISH_FEE`, `SPLITFILL_PUBLISH_MAX`, `SPLITFILL_PUBLISH_INTERVAL_SECONDS`, `SPLITFILL_PUBLISH_MODELS`, `SPLITFILL_PUBLISH_BLOCKLIST`, `SPLITFILL_MAX_MODEL_LEN` (only for a host that does not report its context length).

Verified constants:
- Base Sepolia chain 84532, USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, RPC `https://sepolia.base.org`.
- Base chain 8453, USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, RPC `https://mainnet.base.org`.
- x402 networks are CAIP-2: `eip155:84532`, `eip155:8453`.

## Invariants (never break)

1. Rebate math. Reader i of N has cumulative entitlement `floor(C*(N-i)/(i*N))`. Claimable equals entitlement minus the amount already claimed.
2. Budget balance per epoch. Vault inflow equals rebates already paid plus outstanding claimable rebates plus dust. Dust is zero at N=1 and at most `2*N-3` base units for N>=2.
3. Individual rationality. Each reader's net prefix cost after all rebates available at N is at most C.
4. Monotonicity. Cumulative entitlement never decreases as N grows.
5. Epoch isolation. Reads in epoch e never change balances in epoch e' != e.
6. Access. Only the operator calls `recordRead`. Only the reader claims its own rebate.
7. Rounding. Payments round up. Rebates round down. The vault never overpays.
8. Mirroring. Gateway pricing (Rust) and vault math (Solidity) must agree on every vector in `fixtures/pricing/*.json`. Change both together or neither.
9. Salt. The gateway derives a salt from the server secret and pool identity. Epoch 1 preserves the original derivation. Later epochs include the epoch number to start cold. The gateway overwrites any client value. It strips client `kv_transfer_params` (vLLM issue #58728).
10. Privacy. Public reader counts are bucketed (1, 2-4, 5-16, 17+) and delayed.

## Interfaces

Gateway HTTP:
- `GET /healthz` checks process health.
- `POST /v1/chat/completions` accepts one non-streaming question. Set `X-SplitFill-Pool` or `splitfill.pool_id`. Unpaid requests receive an exact x402 v2 quote and a `PAYMENT-REQUIRED` header. Paid requests send `PAYMENT-SIGNATURE` and receive `PAYMENT-RESPONSE`. If `VLLM_KV_EVENTS` is configured, paid receipts include the event observer's pre-dispatch cache status. Every paid answer carries `splitfill.citation` (pool ID, epoch, content hash, document path, and for a library pool the spec, section and source URL; for a user pool the unchecked source label). With `splitfill.cite: true` the question asks the model to quote its supporting lines as `> ` lines. Any quote in an answer, asked for or not, is checked word for word against the document and reported in `splitfill.quotes` with `found`, plus `quotes_verified`.
- `GET /v1/pools` and `GET /v1/pools/{id}` return pool metadata with delayed reader buckets. If rent is enabled, they include the delayed rent balance. An exhausted pool returns HTTP 410 for new reads.
- Market mode adds `GET /v1/pools?model=<model>&content_hash=<hash>` discovery. The authenticated operator uses `POST /v1/operator/pools` on loopback to publish a registered public document and epoch. An operator listing may carry `library` metadata (collection `EIP` or `ERC`, number, title, section, slug, source, status, version). Every view of such a pool then shows `library` with `reviewed: true`. `GET /v1/pools?eip=<number>` lists the library pools of one EIP or ERC (they share one number space). `serving/eip_library.py` builds these from local checkouts of ethereum/EIPs and ethereum/ERCs: one canonical pool per main section, oversized sections split deeper and packed. See docs/eip-library.md. Market quotes include cache status, a standalone prefix price reference, and an expiry.
- Facilitated reads can opt into `Prefer: respond-async`. Poll `GET /v1/pools/{id}/operations/{epoch}/{operation}` with the original `PAYMENT-SIGNATURE`. Market operators can inspect pending counts and age at the authenticated loopback `GET /v1/operator/status`.
- `POST /v1/pools` lets a buyer publish a public document it wants to ask about (market mode, only with `SPLITFILL_PUBLISH_ENABLED=true`). Body `{document, model, source?}`: pasted text of at most 16 KB, never a URL to fetch. An existing pool returns 200 with the next reader's price. A new one returns 402 with an exact x402 publish fee (default 10000 base units to `payTo`, outside the vault and rebate math) and an EIP-712 attestation to sign. With `PAYMENT-SIGNATURE` and `X-SplitFill-Attestation`, the bridge checks the signature, settles the fee, then registers the pool and starts epoch 1 with the operator key. The publisher then buys its own read as reader 1 at C. User pools carry `published_by` with `reviewed: false` in every pool view. Before any quote or fee, the gateway asks vLLM `/tokenize` whether the document, a question and the answer fit the model context. A document that does not fit gets HTTP 413 with `prompt_tokens` and `max_model_len`, and nothing is charged. If the tokenizer is unreachable, the gateway refuses with 502. If the `source` names an EIP or ERC (an eips.ethereum.org, ercs.ethereum.org or ethereum GitHub link, or a bare `EIP-7702`) or the text has `eip:` front matter, and the operator serves that spec from its library, the gateway answers 409 `in_library` with the library section pools, before any quote or fee. The SDK raises `InLibrary`. Limits: a cap on user pools, one publish per wallet per interval, a model allowlist and a content-hash blocklist. The operator removes a pool with `DELETE /v1/operator/pools/{id}` on loopback (`?block=true` also blocklists it). One payment can also publish and read: `POST /v1/chat/completions` with `splitfill.publish` (`{document, model, source?, attestation}`) instead of a pool ID quotes one authorization of C + fee (`kind: "publish_read"`, with `cost` and `fee` as separate fields). The bridge settles it, registers, starts the epoch, then records the read in the vault for C as reader 1. The fee stays with the operator. An existing pool answers with its normal quote. Facilitated settlement only. The SDK composes the steps in `Client.read_or_create` (lookup, one payment if offered, else publish then read), and the dashboard page `/publish` does the same with a browser wallet. See docs/publish-documents.md.
- `GET /v1/pools/{id}/document` returns the public text a pool answers from, with its content hash, model alias and epoch. A reader can hash the text and compare it with `content_hash` before paying.
- `GET /v1/pools/{id}/rebate` returns cumulative entitlement. Send the original `PAYMENT-SIGNATURE` for the read.
- `GET /v1/fees?blocks=N` returns recent utilization and base fees, followed by the next base fee. The sampler targets 70% cache use and caps each fee step at 12.5%.
- `POST /mcp` is a read-only MCP server (find_gateway, list_pools, find_pool, list_sections, quote) served beside the gateway. See docs/mcp.md. The buy and read_or_create tools exist only in a local stdio server with a configured keystore, a required `max_amount` and a session cap.
- `GET /claim-api/claim/status?label=` and `POST /claim-api/claim` let a wallet claim `<label>.splitfill.eth` with a signed ENSIP-28 consent. They exist only when the registrar service is configured. See docs/ens-identity.md section 15.
- Planned endpoints include gateway metrics with `GET /metrics`.

Contracts:
- `PoolRegistry.register(poolId, contentHash, uri, modelId)`, `startEpoch(poolId)`, `endEpoch(poolId)`, role `OPERATOR`.
- `RebateVault.recordRead(poolId, epoch, reader, costC)` pulls `ceil(C/n)` from the operator if n >= 2. The local facilitator calls `recordAuthorizedRead` to transfer the signed payment and record the read in one transaction.
- `RebateVault.claimable(poolId, epoch, reader)` returns the outstanding rebate. `claim(poolId, epoch)` pays that rebate. After epoch end, call `accountDust` in batches before `sweepDust`.
- Events: `PoolRegistered`, `EpochStarted`, `EpochEnded`, `ReadRecorded(poolId, epoch, reader, index, paid)`, `Claimed`.

x402 (v2): headers `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE`. Schemes: `exact` (EIP-3009) first; `upto` (Permit2, max in `permit2Authorization.permitted.amount`, `witness.facilitator` from facilitator `/supported`). `exact` is the SDK and local gateway scheme. The live testnet facilitator advertises both schemes. See the S-03 result in PLAN.md.

vLLM (pin `vllm/vllm-openai:v0.32.0`, minimum 0.30.0): flags `--enable-prefix-caching --enable-prompt-tokens-details --scheduling-policy priority --kv-events-config '<json>'`. Request fields `cache_salt` and `priority` (lower runs earlier). Metrics `vllm:kv_cache_usage_perc`, `vllm:prefix_cache_queries_total`, `vllm:prefix_cache_hits_total`.

## Conventions

- Rust: edition 2021 or newer, `thiserror` for library errors, `anyhow` only in `main`, no `unwrap` outside tests, `tracing` spans per request with `pool_id` and `epoch`, integer USDC units (`u128`), never floats for money.
- Solidity: `^0.8.x`, custom errors, checks-effects-interactions, `SafeERC20`, no floating math, NatSpec on public functions.
- Python: type hints, `ruff`, `pydantic` models for wire types, no network calls in unit tests.
- TypeScript: strict mode, no `any`.
- Prose: short sentences, no em dashes.

## Definition of done

- `just check` passes locally and in CI.
- New pricing logic has a fixture vector used by both Rust and Foundry tests.
- New endpoints are documented in this file and in README.
- No secrets, no mainnet keys, no private documents in the diff.
- The commit message names the PLAN.md task ID, for example `G-04: quote endpoint`.

## Do not

- Do not commit secrets or `.env`.
- Do not change rebate math in one language only.
- Do not trust client-supplied `cache_salt`, `kv_transfer_params`, `priority`, or `cached_tokens`.
- Do not pool private or paywalled content.
- Do not deploy to Base mainnet without a human saying so in the task.
- Do not squash history. Keep clean, incremental commits.
- Do not add dependencies without noting them in the PR description.

## How to verify changes

- Pricing: `cargo test -p splitfill-gateway pricing` and `forge test --match-path test/RebateVault*`.
- Payment flow: `just e2e-local` tests Anvil settlement, lost-response recovery, and withdrawals.
- Accounting: `just e2e-local` compares gateway receipts with on-chain entitlements. Run `just gpu-accounting` against the dedicated vLLM accounting profile for S-07.

## Tasks

See PLAN.md. Task IDs: `S-` spikes, `C-` contracts, `G-` gateway, `P-` Python SDK, `A-` agents, `V-` serving, `B-` bench, `U-` auditor, `D-` dashboard, `E-` ENS, `H-` Hedera, `X-` release.
