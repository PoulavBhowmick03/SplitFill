# PLAN.md

Owners: P = Poulav (Rust gateway, x402, Solidity). I = Ishita (Python SDK, canonicalization, agents, vLLM; evenings). T = third teammate if they join (dashboard, bench).

## Initial spikes

| ID | Owner | Task | Acceptance |
|---|---|---|---|
| X-01 | P | Finalize architecture notes, video length, and deployment checks | Scope, video cues, and deploy rules recorded |
| S-01 | I | Throwaway: vLLM 0.32.0 with `--enable-prompt-tokens-details`; send same 8k prefix twice with same salt, then different salt | Notes: cached_tokens 0 then > 0; 0 with different salt |
| S-02 | I | Throwaway: subscribe to KV events; confirm `BlockStored` on first read and block hashes stable across repeats | Notes with sample decoded batch |
| S-03 | P | Reviewed. Use `exact` for milestone G-03. The live testnet facilitator advertises `exact` and `upto` on Base Sepolia. G-06 remains conditional on usage-based pricing and its reservation tests. | [Facilitator capabilities](https://x402.org/facilitator/supported), [CDP network support](https://docs.cdp.coinbase.com/x402/seller/facilitator), [x402-axum docs](https://docs.rs/crate/x402-axum/latest) |
| S-04 | P | Fresh testnet-only wallets funded on Base Sepolia. The public facilitator serves the testnet route. | Completed for the public testnet path |
| S-05 | I | Choose model and GPU; price a 48 to 80 GB rental for 3 days | Model card link, cost estimate |
| S-06 | P | Check ENSv2 specs (ENSIP-25/26/28/31) and Durin flow on durin.dev | Notes |

## Implementation

- X-02 P: create repo, commit docs, CI skeleton, `justfile`. Accept: CI green on empty packages.
- C-01 P: fixtures format `fixtures/pricing/*.json` (`C`, sequence of joins, expected payments, claimables, dust). Accept: 20 vectors including N=1, N=2, N=30, C=1 unit, C=1e12, and C=37 with N=8 (9 units of dust).
- V-01 I: mock-vllm with salt scoping, 16-token blocks, cached_tokens, TTFT model, ZMQ events. Accept: pytest suite green.
- S-07 I+P: completed on vLLM Metal 0.32.0. Ran 100 paid reads through two Rust gateway pools and a local Anvil vault. CUDA remains unverified.

**Decision D1:** is per-request accounting reliable? Pass if gateway ledger and KV events agree on 99% of requests and cached_tokens agrees within one block. If only the ledger works, continue with ledger as truth. If nothing is consistent, start the fallback in parallel.

**S-07 result:** the warm prediction from prior settled reads agreed with KV residency on 94 of 100 reads. After each forced eviction, the first read in each pool missed. The KV-event cache count matched `cached_tokens` exactly on all 100 reads.

The current ledger-based residency assumption fails D1 under eviction. Keep settlement accounting in the ledger. Treat KV events as a candidate residency signal for G-04. Test concurrent reads and event gaps before using that signal to set prices.


- C-02 P: PoolRegistry + RebateVault with fuzz and invariant tests for invariants 1 to 7. Depends C-01.
- G-01 P: axum proxy to vLLM with salt derivation and field stripping. Depends V-01.
- P-01 I: complete. Python and Rust pass the same pool-ID golden vectors. The SDK keeps the public document first and the question last.

**Decision D2:** if D1 failed, pivot to the mempool variant: EIP-1559 base fees per resource (prefill, decode, KV memory) and tips mapped to vLLM `priority`. Keep x402 and contracts.

- G-02 P: pricing engine mirroring fixtures (Rust property tests). Depends C-01.
- G-03 P: verified on Base Sepolia. The HTTPS pilot ran two x402 purchases with real vLLM Metal, replayed both receipts, and paid a 0.005 test USDC rebate. [Live market evidence](docs/market-pilot.md#live-base-sepolia-results).
- P-02 I: complete for exact payments. The Python SDK signs and submits approved quotes and checks receipts. Local tests cover discovery, lost responses, and replay. G-03 verified the payment and replay flow on Base Sepolia.

- C-03 P: deployed and registered the demo pool on Base Sepolia. Sourcify reports exact source matches for both contracts. [Deployment and runbook](docs/base-sepolia.md#base-sepolia-deployment).
- G-04 P: the observer matched 99 of 100 reads on Metal, with one initially unknown. Market mode supports runtime public pool discovery and epoch-bound quotes. The Anvil and Metal run rejected a stale quote, replayed old receipts after restart, and claimed the old rebate after a cold renewal. [Market pilot runbook](docs/market-pilot.md).
- A-01 I: 30 LangGraph analysts settled on Anvil with mock inference. The demo queue dispatched five urgent reads ahead of queued batch reads.

- G-05 P: fee sampling and rent passed locally. The operator rollover command waits for exhausted rent, checkpoints the old epoch, and publishes the new one. The dedicated Metal run forced cache eviction and checked the old receipt after restart.
- B-01 I/T: complete for Anvil and Metal. Anvil measured paid and claimable amounts at 1, 2, 5, 10, and 30 readers. Metal measured isolated and pooled latency at two prompt lengths. See [benchmark results](README.md#isolated-and-pooled-benchmarks). CUDA remains unverified.
- UI overhaul (human reader is the demo hero): DONE so far, dark-first design system with light mode, Geist fonts, shared header and footer, routes /market /agents /pool /docs, legacy styles re-themed. Landing page DONE: interactive pool curve (math in `dashboard/app/pricing.ts`, tested against every `fixtures/pricing/*.json` by `pnpm test`, part of `just check`), three steps, live stats with sources, agents section. `?theme=light` previews light mode. /market x402 stepper and toasts DONE and checked visually against a real local market (`just market-local`). Accessibility audit with axe-core over every page, both themes, both widths: fixed light-theme contrast, a keyboard-unreachable scroll area, a colour-only link and two ARIA misuses. The agent script `agents/market_buy.py --gateway-name` is tested offline (`sdk/python/tests/test_agents_buy.py`): a mismatched payTo is refused before anything is signed or saved. /docs DONE: agent quickstart with real Python and curl snippets (the Python is parsed and its imports checked against the SDK by `pnpm test`), `public/openapi.json` (every implemented endpoint in AGENTS.md, checked by test, planned ones left out) and `public/llms.txt`. /pool DONE: recorded-run ledger with stats, replay, a rebate waterfall (where read k went, computed with the tested pricing math), measured TTFT, an honest rent card (off without KV events), and the earlier pilot labelled as the previous deployment. /agents DONE: live directory and per-reader profile (`?name=`), read from Sepolia, ownership from the registry, consent re-verified in the browser. TODO: per-reader profiles on /agents, live ledger on /pool, agent docs with llms.txt and OpenAPI, toasts, skeleton states.
- Market documents (I): /market shows the pool's public text from the new `GET /v1/pools/{id}/document`, with its content hash checked in the browser, the pool ID and the model alias. Checked on the local Anvil market in both themes at 1440 and 390. Production shows it once the owner deploys the gateway.
- Market samples (I): four real public documents in `fixtures/docs/` (ERC-3009 excerpt, an arXiv abstract, the Gettysburg Address, a BLS release), sources and licences in its README. `bench/local_market.py --check` publishes them on Anvil with `serving/market_operator.py` and checks each served text. NOT published on Base Sepolia: the owner runs the operator command there.
- Market copy (I): /market now says what a read is, why the price falls as readers join, what you get back, and that payments use valueless test USDC. Quote labels drop "prefill" for plain words. Checked in both themes at 1440 and 390 on the local market.
- Publishing by users (I): stage 1 LIVE on Base Sepolia (2026-12-06, docs/base-sepolia.md). Stage 2, one payment of C + fee for the publish and the founder's read, LIVE on Base Sepolia (2026-12-05, docs/base-sepolia.md: one transfer of 110000, vault record at 100000, a second wallet joined at C/2 with no fee): `POST /v1/chat/completions` with `splitfill.publish`, kind `publish_read`, vault records reader 1 at C, the fee stays with the operator, no contract or fixture change. `bench/publish_demo.py` covers it with a gateway restart in the middle. Stage 1 notes follow. `POST /v1/pools` takes pasted text (16 KB, no URL fetch). A new pool costs an exact x402 publish fee (default 10000 base units to `payTo`, outside the vault and rebate math) plus a payer-signed EIP-712 attestation that the text is public. The bridge's new `/publish` route checks the signature before any fee or gas, settles the fee, then sends `register` and `startEpoch` with the operator key, journaled. The founder then reads as reader 1 at C. Limits: user-pool cap, one publish per wallet per hour, model allowlist, hash blocklist; operator unpublish on loopback. User pools are labelled `published by <address or ENS>, unreviewed` in the API and on /market. `bench/publish_demo.py` (in `just check`) covers quote, forged attestation (no fee, no gas), a publish that is still confirming when the gateway restarts (it finishes on its own), idempotent retry, founder read, reader 2 rebate, a direct publish, cap, rate limit, unpublish and blocklist on Anvil. The SDK adds `Client.find_pool` and `Client.read_or_create`, MCP adds a read-only `find_pool` and a buy-mode-only `read_or_create`, and the dashboard adds `/publish`. Measured registration gas 190,670 + 70,026. Stage 2 needs a deploy and one live payment of C + fee through the x402.org facilitator. Open items in docs/publish-documents.md.
- D-01 T or I: Next.js dashboard with receipt replay, cohort filters, measured Metal TTFT, and a live market quote preview. Chrome checked the HTTPS pilot.

### ENS lane (ENSv2 agent identity)

Goal: ENS is load-bearing in three places, so "what breaks without ENS" has a real answer. (1) The SDK finds the gateway by name and refuses to pay if the 402 `payTo` differs from the name's resolved address. (2) The gateway verifies each paying agent's claimed name with an ENSIP-28 consent proof. (3) The orchestrator spawns the 20 to 30 reader agents as subnames at runtime.

Requirements: names registered and resolving on Sepolia or mainnet, no hard-coded values, and a live hosted demo link.

Keep the core path independent of ENS. Both sides sit behind a two-function identity interface: static values from env in dev, ENS values in demo mode. The SDK resolves with web3.py (floor 7.16.0). The ENSIP-28 check lives in one small TypeScript service under `ens/` (viem floor 2.35.0) that the gateway calls over HTTP. Rust never links ENS code.

| ID | Owner | Task | Acceptance |
|---|---|---|---|
| E-01 | P | DONE. Identity interface: Python `Resolver`/`StaticResolver`/`EnsResolver`, Rust `AgentIdentity`/`NoIdentity`/`HttpIdentity`, HTTP contract in `docs/ens-identity.md`. Env-backed in dev. | CI green; no lane blocked |
| E-02 | ENS owner | DONE: `splitfill.eth` registered on Sepolia, 2026-12-05. Register parent name on Sepolia via https://manager.ens.dev/. Confirm it has a resolver before writing records (ens-cli errors otherwise). | Name resolves on Sepolia |
| E-03 | ENS owner | DONE LIVE on Sepolia 2026-12-05 via `just ens-provision`; verified by `just ens-check`. Write gateway records: ENSIP-26 `agent-context`, `agent-endpoint`; ENSIP-31 payment preference. Record-only subnames on one Permissioned Resolver. ENSIP-24 data records and ENSIP-28 records go through viem, not ens-cli (its README sets them as text). Setters take DNS-encoded names. | SDK resolves endpoint and payTo with no hard-coded value |
| E-04 | I + ENS owner | Code DONE in `sdk/python`: `EnsResolver` (ENSIP-26/24/31) and `policy_for`, with a stub-provider test and a wrong-payTo test. NOT yet run against a live Sepolia name (needs E-02, E-03). SDK: resolve gateway by name, then refuse to pay if 402 `payTo` != resolved address. Negative test with a wrong payTo. | pytest green, no network in unit tests |
| E-05 | ENS owner + P | Service and gateway client DONE and spec-aligned (E-09). `ens/` service verifies ENSIP-28 EIP-712 consent (name node, chain, account, expiry). Gateway calls it over HTTP; ledger and dashboard show verified names. | Receipt carries verified name; bad signature rejected |
| E-06 | ENS owner + I | DONE LIVE on Sepolia: five owned subnames in a UserRegistry under the parent, each owned by its own wallet (`ens/src/subnames.ts`). Prune and regrow rehearsed on a fork only. Original: owned subnames via ens-cli subregistry commands (deploy, attach, create each), so subnames are formally registered rather than record-only. Orchestrator spawns the agent fleet under the parent at runtime. | 20+ subnames resolve on Sepolia |
| E-07 | ENS owner | DONE LIVE on Sepolia: the gateway wallet is allowed to write `splitfill.readers` and rejected on `agent-endpoint[http]`, checked onchain. Scoped to a text key on the shared resolver; a separate resolver instance is not built. Original: pool names on a separate resolver, gateway wallet granted a setter role scoped to one text key (roles apply per resolver instance). Show one allowed and one rejected write in the video. | Both writes on video |
| E-10 | ENS owner | DONE LIVE on Sepolia: ENSIP-25 link to ERC-8004 agent #11688 (`ens/src/agent-registry.ts`). | `agent-registration[...]` record present and the registry entry names the ENS name |
| E-11 | P + ENS owner | DONE locally: `just e2e-ens` runs the real gateway and verifier against a Sepolia fork; verified names reach receipts and bad claims never block a read. | Receipt carries `verified_name` only for a valid consent |
| E-12 | P | DONE offline and staged: `agents/splitfill_mcp.py` (stdio and `POST /mcp`), tests in `sdk/python/tests/test_mcp.py`, `just ens-set-mcp` prepares the agent-context update for the owner to send. See docs/mcp.md. | `just check`; live `tools/list` at https://www.splitfill.xyz/mcp |
| E-13 | P + ENS owner | LIVE (2026-12-05): self-service subnames. Registrar granted `ROLE_REGISTRAR`, fleet resolver `0x858a55B5cF526B1909EE1C4B68662259077A3437`, service on Fly. `web-reader` and `web-two` claimed in a browser session and verified on receipts. Earlier text: self-service subnames. `ens/src/claims.ts`, `ens/src/claim-server.ts`, `just ens-claim-rehearse` passes on a Sepolia fork. Live needs the owner's one `grantRootRoles` and a funded registrar wallet. See docs/ens-identity.md section 15. | `just ens-claim-rehearse` PASSED; live claim then verifies in `just ens-check` |
| E-14 | Ishita + P | LIVE (2026-12-05): `/market` shows the document a pool answers from (`GET /v1/pools/{id}/document`), four public sample documents are published beside the synthetic one, the page explains a read, and the Modal engine requires the key on every route. Publishing a user's own document (`POST /v1/pools`) is built and passes on Anvil, but is off on the live gateway until the owner turns it on (docs/publish-documents.md). | `/market` lists 5 pools; a read of the Gettysburg pool settled |
| E-08 | P | LIVE AND VERIFIED (2026-12-05): two paid reads and one rebate claim ran on Base Sepolia through https://www.splitfill.xyz against a Modal L4 (reader 2 saw `cached_tokens: 128`; claim tx `0x30d4db82202c73386bdadfb9f1fb87be389eda94546e3fa9b9bf68a48f8d8400`). The on-chain ENS endpoint record now points at https://www.splitfill.xyz (owner tx `0x54753afb77f29cf75c4e3faaf191af27fd130065a49da0ffa4bc2db95c65cedd`), and the ENS verifier runs inside the Fly machine on loopback and a live receipt now carries `verified_name: reader-3.splitfill.eth` (see docs/base-sepolia.md). Setup notes: Fly app `splitfill-market-api`, a 1 GB volume in `sin`, and generated secrets plus public settings are staged. The old operator's keystore password is lost, so a new operator `0x3B661D4F06c11CA4319576B58161016F99DfcAe7` was generated (keystore and password kept outside the repo in `~/.splitfill/operator/`, keystore staged on Fly). The registry and vault were REDEPLOYED with the new operator on 2026-12-05 (PoolRegistry `0x4345d1AcE45D2597A1ABF34ADe9cDE5633bA19B0`, RebateVault `0xA30d72E7752ff6374788Ab6ebf1247591F811a71`, both exact_match on Sourcify; see docs/base-sepolia.md). No pool is registered yet: the market operator does that at deploy time. Inference will run on Modal (`serving/modal_vllm.py`, credits available), model alias `splitfill-a`; the gateway now supports `VLLM_API_KEY` for hosted endpoints (key staged on Fly). Handoff for Ishita: `docs/handoff-modal.md` (probe: `bench/hosted_probe.py`). Still needed before `fly deploy`: the user runs `uvx modal setup`, creates the `splitfill-vllm` secret and deploys the app (needs their Modal login), then sets `VLLM_URL`. Hosted live demo link (Base Sepolia gateway, dashboard, ENS mode). Today's `just demo` is local Anvil only. | Public URL works without our laptops |
| E-09 | ENS owner + I | DONE. Consent now matches ENSIP-28 across `ens/`, `sdk/python`, and the gateway wire; the header proof is gone and a shared fixture ties Python signing to TypeScript verification. Reads go through the Universal Resolver and writes use ENSv2 name-based setters. Verified live on Sepolia. Original deltas: make consent match ENSIP-28 (checked against https://docs.ens.domains/ensip/28). Deltas: (a) EIP-712 domain is `{name: "ENS Name Owned Accounts", version: "1", chainId: <chain the name's records are on>}`, not "SplitFill ENS Consent"; (b) struct is `Consent(bytes32 node, uint256 accountChainId, address account, uint256 expiresAt)`, not `ENSIP28Consent` with a uint64 expiry; (c) the listing is data record `accounts[<chainId>]` (consecutive 32-byte address words) and the proof is `accounts[<chainId>][<lowercase 0x account>]` = `abi.encode(uint256 expiresAt, bytes signature)`, with decimal chain ids, not ERC-7930 keys or `account[...][0]`; (d) reject expiry at or past now, or more than two years out; (e) validate via ERC-1271 if the account has code, else ecrecover; (f) the spec says an owned account is not a payment address, so "name resolves to account" must not count as consent. Touches `ens/src/verify.ts`, `ens/src/provision.ts`, `sdk/python/.../identity.py` (`sign_name_claim`), and their tests. Open design point: the proof now lives onchain, so the header proof becomes optional. | Verifier accepts a proof built per the spec's own example and rejects the old format |

**ENS is live on Sepolia (2026-12-05).** `just ens-provision` was run with the owner key. `just ens-check` re-verifies it read-only: gateway records, five readers with valid consents owned by their own wallets, the ERC-8004 link, and the key-scoped delegation. Still open for the prize: the live demo link (E-08) and the video.

**ENS integration gate:** one full run in ENS mode with the payTo check passing against names live on Sepolia. A miss means names on the dashboard only, and E-04 to E-07 are dropped. ENS owner kill rule: name registered and resolving from the SDK by the same gate, or ENS work stops.

Notes: ens-cli is experimental, prints unsigned calldata, and is not on npm, so our script signs and broadcasts. ENSIP-24 is a draft. Beta contracts may be defective. Context for the ENS agent: https://docs.ens.domains/llms-full.txt or the Context7 MCP. Verify ENSIP numbers against the docs before relying on them.
- U-01 I: TTFT auditor with labeled hit/miss test set.
- G-06 P: `upto` support if S-03 said yes, with per-payer reservation (arXiv 2605.30998 F3).

- H-01 P: optional Hedera `exact` route on `hedera:testnet`.
- X-03 all: benchmark numbers and recorded demo screen track prepared. Human narration and live walkthrough footage remain open.

- X-04 all: final release packaging and deployment check.

## Test plan

- Foundry fuzz and invariant tests for invariants 1 to 7, using `fixtures/`.
- Rust `proptest` for the same invariants, using the same fixtures.
- Python golden tests for canonicalization and poolId.
- e2e on mock-vllm in CI; e2e on Base Sepolia manually.

## Cut list (cut first to last)

1. ENS stretch items (E-07, then E-06 beyond 20 names). E-01 to E-05 and E-08 are core now.
2. Onchain rent
3. Hedera settlement
4. Statistical auditor
5. Dashboard polish

## Risk register

| Risk | Mitigation |
|---|---|
| cached_tokens null or wrong | Gateway ledger is truth; KV events for residency; pin 0.32.0 |
| cached_tokens forged via kv_transfer_params | Strip field at gateway |
| LRU eviction kills pools mid-demo | Keepalive reads per paid pool; LMCache `/pin` as stretch (controller is unauthenticated; bind to localhost) |
| upto overdraft | Per-payer reservation, low max, serialized settlement, or exact only |
| Provider dishonesty | TTFT auditor; publish ledger |
| Reader-count leakage | Bucket and delay |
| GPU cost | mock-vllm for dev; rent GPU only for final benchmarks |
| Ishita evenings only | Ishita tasks have no same-day blockers on Poulav |

## Demo video outline

1. Problem in 20 seconds. 2. Isolated baseline. 3. Pooled run with shrinking founder receipt. 4. TTFT and rent charts. 5. ENS name and onchain claim. 6. Trust model and limits.

## Release checklist

- Public repo with clean commit history and documentation.
- Deployed contract addresses on Base Sepolia, verified.
- Recorded demo video.
- README with benchmark numbers.
- ENS and Hedera integration notes if used.
