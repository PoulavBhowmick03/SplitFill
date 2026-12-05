# SplitFill Research Landscape and Paper Notes

Notes recorded on 2026-12-05 evaluating the novelty of SplitFill across academic literature and Web2/Web3 platforms, along with framing for a post-hackathon research paper. (Verified via web search across arXiv, GitHub, and product documentation; interactive Chrome browser inspection was unavailable locally.)

## Summary

Individual building blocks exist across 2024–2026 literature and infrastructure, **but no existing academic system or Web2/Web3 platform combines them into an online, cross-party cost-splitting market for shared KV caches.** SplitFill is publishable after the hackathon if framed around systems and mechanism design rather than as a Web3 wrapper around inference.

---

## 1. Existing Research and Industry Landscape

| Prior work / platform | What it already does | What is missing (where SplitFill is new) |
|---|---|---|
| **Can I Buy Your KV Cache?** ([arXiv:2606.13361](https://arxiv.org/abs/2606.13361), Luoyuan Zhang, June 2026) | Proposes a "prefill CDN" where a publisher precomputes a document's KV cache and agents pay to reuse it. Proves token-exactness, 9x–50x compute savings on Qwen3-4B, and shows KV caches are nearly incompressible so they must stay provider-side. | Explicitly leaves **"a cross-party payment / licensing layer"** as an open problem. No online `C/n` rebate mechanism, escrow vault, or eviction-coupled epochs. |
| **Do Large Language Models Need a Content Delivery Network?** ([arXiv:2409.13761](https://arxiv.org/abs/2409.13761), Cheng et al.) / **LMCache** | Knowledge Delivery Network (KDN) for distributed KV cache sharing, P2P offloading, namespace scoping, and `IsolatedLRU` quotas across vLLM nodes. | Pure serving infrastructure. No cross-organization payment clearing, fairness guarantees, or early-mover rebates. |
| **Scaling Shapley Energy Attribution to Large LLM Batches** ([arXiv:2611.13802](https://arxiv.org/abs/2611.13802), Luo et al., Nov 2026) | Proposes **StepSplit**, deriving closed-form Shapley equal splits of shared step energy (e.g., weight reading) for concurrent inference batches. | Handles *batch* energy attribution, not *asynchronous sequential arrivals* over time where early readers are reimbursed later via escrow without knowing total readers `N` upfront. |
| **CoKV** ([arXiv:2502.17501](https://arxiv.org/abs/2502.17501), Sun et al., Feb 2025) | Uses Shapley values across attention heads inside a model to allocate KV cache memory budgets. | Internal model optimization, not multi-tenant economic cost splitting. |
| **MORTIS** ([arXiv:2611.08638](https://arxiv.org/abs/2611.08638), Ma et al., Nov 2026) | Compiler-guided prompt reordering and KV-cache management for LLM agent programs. | Single-program cache optimization, not cross-party markets or rebates. |
| **Prompt Caching Security:** [arXiv:2502.07776](https://arxiv.org/abs/2502.07776) (Gu et al., ICML 2025), **PROMPTPEEK** (NDSS), **CachePrune** ([arXiv:2605.23640](https://arxiv.org/abs/2605.23640)), **KVGov** ([arXiv:2608.09225](https://arxiv.org/abs/2608.09225)) | Exposed cross-user timing leaks across 7 of 8 caching providers (including OpenAI), introduced TTFT statistical hit/miss auditing, and proposed HMAC-keyed `cache_salt` isolation (`KVGov` + `ORIGAMI` audit scheduler). | Used defensively to *isolate* tenants, not to safely monetize *intentionally public* multi-tenant pools. |
| **Web2 LLM APIs** (OpenAI, Anthropic, Gemini, DeepSeek) | Automatic or explicit prompt caching (up to ~90% input discount). | Strictly **single-account / single-org** after privacy hardening. Zero cross-party pooling or early-mover rebates. |
| **Web3 / x402 Gateways** (`tx402.ai`, `thirdweb-example/x402-ai-inference`, DePIN networks) | Pay-per-request or pay-per-token USDC inference over HTTP 402 without API keys. | Charge each caller independently (or pass static provider discounts). No cross-buyer prefix pooling, Shapley rebate vaults, or cache residency rent. |

---

## 2. What Is Genuinely Novel in SplitFill

1. **Online, budget-balanced retroactive cost sharing (`C/n` to `C/N`):** In standard shared caching, Reader 1 pays full prefill `C` and subsidizes everyone after them. SplitFill converts this into an online Shapley mechanism where Reader 1 pays `C`, each reader `n >= 2` pays `ceil(C/n)`, and [RebateVault.sol](contracts/src/RebateVault.sol) distributes cumulative entitlement `floor(C * (N - i) / (i * N))` back to earlier readers with bounded rounding dust (`<= 2N - 3`), without knowing `N` in advance or trusting a pool custodian.
2. **VRAM congestion pricing tied to engine KV events:** Sampling `vllm:kv_cache_usage_perc` to compute an EIP-1559 style residency rent ([gateway/src/fees.rs](gateway/src/fees.rs)) and watching vLLM ZMQ `BlockStored`/`BlockRemoved` events ([gateway/src/residency.rs](gateway/src/residency.rs)) to trigger epoch rollovers while leaving prior rebates claimable.
3. **Adversarial hardening of a multi-party public cache market:** Combining deterministic `cache_salt` + per-read suffix isolation (`document_with_reference` in [gateway/src/lib.rs](gateway/src/lib.rs)), stripping client `kv_transfer_params` (mitigating vLLM Issue #58728), per-payer x402 settlement serialization (addressing concurrent `upto` overdraw flaws in [arXiv:2605.30998](https://arxiv.org/abs/2605.30998)), bucketed and delayed reader counts, and TTFT statistical auditing ([auditor/src/splitfill_auditor/probe.py](auditor/src/splitfill_auditor/probe.py)).

---

## 3. Framing a Post-Hackathon Research Paper

### What to avoid
Do not frame the paper as "we put LLM caching on x402 + ENS + smart contracts." Systems reviewers will reject Web3 wrapper framing and immediately cite *Can I Buy Your KV Cache?* ([arXiv:2606.13361](https://arxiv.org/abs/2606.13361)) and *KVGov* ([arXiv:2608.09225](https://arxiv.org/abs/2608.09225)).

### Core contributions to emphasize
1. **Solve the open cross-party payment problem from `arXiv:2606.13361`:** Formalize the online cooperative cost-sharing mechanism (budget balance, individual rationality, monotonicity, bounded integer dust, and incentives vs. waiting/free-riding).
2. **Bridge stochastic GPU eviction with deterministic financial accounting:** Highlight the finding already observed in [PLAN.md](PLAN.md) (Decision D1 / S-07): in the 100-read Metal accounting run, deterministic gateway ledger state disagreed with physical GPU KV residency on **6 of 100 reads** due to LRU cache eviction, while ZMQ KV-event observation matched `cached_tokens` on **99 of 100 reads** (with 1 initially unknown). Solving this accounting-vs-eviction gap (e.g., via residency rent or LMCache pinning) is a strong systems result.
3. **Complete the empirical evaluation:** Per [README.md](README.md), add multi-tenant **CUDA** GPU concurrency benchmarks, `vllm:prefix_cache_hits_total` hit rates under realistic eviction pressure, auditor false-hit and false-miss ROC curves, and baselines against isolated per-tenant serving.

### Target venues
* **Systems and Cloud / ML Infra:** MLSys, EuroSys, NSDI, SIGMETRICS, or MLSys/NeurIPS/DeFi+AI workshops (fastest initial path).
* **Mechanism Design and Agent Economics:** ACM EC, AAMAS, WWW (Web & Society / Economics track), or IEEE ICBC.

---

## 4. Key References to Cite

* **arXiv:2606.13361**: Luoyuan Zhang, *"Can I Buy Your KV Cache?"* (June 2026), https://arxiv.org/abs/2606.13361
* **arXiv:2409.13761**: Yihua Cheng, Kuntai Du, Jiayi Yao, Junchen Jiang, *"Do Large Language Models Need a Content Delivery Network?"* (LMCache / KDN), https://arxiv.org/abs/2409.13761
* **arXiv:2611.13802**: Qi Luo, Ziwen Wang, Kunlin Li, Changxi Liu, Yun Chen, *"Scaling Shapley Energy Attribution to Large LLM Batches"* (StepSplit, Nov 2026), https://arxiv.org/abs/2611.13802
* **arXiv:2502.17501**: Qiheng Sun et al., *"CoKV: Optimizing KV Cache Allocation via Cooperative Game"* (Feb 2025), https://arxiv.org/abs/2502.17501
* **arXiv:2611.08638**: Xiaoyu Ma et al., *"MORTIS"* (Nov 2026), https://arxiv.org/abs/2611.08638
* **arXiv:2502.07776**: Chenchen Gu et al., *"Auditing Prompt Caching in Language Model APIs"* (ICML 2025), https://arxiv.org/abs/2502.07776
* **arXiv:2605.23640**: Guanlong Wu et al., *"CachePrune: Privacy-Aware and Fine-Grained KV Cache Sharing for Efficient LLM Inference"* (May 2026), https://arxiv.org/abs/2605.23640
* **arXiv:2608.09225**: *"Governing the KV Cache: Preventing Timing Side-Channel Leakage in Multi-Tenant LLM Inference"* (KVGov / ORIGAMI), https://arxiv.org/abs/2608.09225
* **arXiv:2605.30998**: Shengchen Ling et al., *"Free-Riding the Agentic Web: A Systematic Security Analysis of x402 Payments"* (2026), https://arxiv.org/abs/2605.30998
* **PROMPTPEEK**: *"I Know What You Asked: Prompt Leakage via KV-Cache Sharing in Multi-Tenant LLM Serving"* (NDSS)
* **vLLM Issue #58728**: Client-supplied `kv_transfer_params.remote_prefill_cached_tokens` spoofing `prompt_tokens_details.cached_tokens`
