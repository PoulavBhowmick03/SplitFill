# SplitFill demo recording

The local screen track is `bench/artifacts/splitfill-demo.mp4`. It has no audio. Use these cues for human narration.

| Time | Screen | Points to cover |
|---|---|---|
| 0:00–0:14 | First read | One fictional transit filing and 30 analyst questions. The first reader pays 0.10 test USDC for the prefix. |
| 0:14–0:32 | Replay and pause | Later readers reuse the same prefix. Each read funds rebates for earlier readers. |
| 0:32–0:46 | Finish replay | The founder has 0.096666 test USDC available to claim. The net cost after that rebate is 0.003334 test USDC. |
| 0:46–1:08 | Urgent and batch filters | Five urgent reads move ahead in the demo queue. This queue runs in the demo client. |
| 1:08–1:35 | Latency chart and controls | The 4,006-token Metal run measured 696.2 ms isolated and 41.4 ms warm pooled at p50. Show the option for p95 and the smaller prompt. |
| 1:35–1:57 | Base Sepolia settlement | The public facilitator settled two transfers. The first reader claimed 0.05 test USDC. The dashboard links to the live claim. |
| 1:57–2:10 | Overview | The 30-reader demo runs on Anvil with mock inference. Metal latency and Base Sepolia settlement come from separate runs. |

## ENS segment

The records are live on Ethereum Sepolia (`just ens-provision` was run, and `just ens-check` verifies them read-only). It is safe to narrate this as live. Run `just preflight` first.

| Screen | Points to cover |
|---|---|
| SDK run, name only | The agent is given `splitfill.eth`, not a URL. It resolves the endpoint and `payTo` from ENS. |
| SDK run, wrong `payTo` | A gateway whose 402 names a different `payTo` is refused. This is what breaks without the name. |
| Dashboard ENS card | Live from Sepolia: pay-to, endpoint, payment preference, the ERC-8004 link, and each reader verified by its own signed consent, re-checked in the browser. |
| Explorer | The reader subnames are owned by their own wallets in a UserRegistry under the parent. |
| Delegation | One allowed write and one rejected write by the gateway wallet, scoped to a single text key. |
| Prune and regrow | A weak reader is unregistered and its consent revoked, so it no longer verifies. A new reader takes its place. |

## Submission video, 90 seconds, all live

Everything below runs against `https://www.splitfill.xyz` on testnet. Nothing is a recording of a recording. Say "testnet, test USDC" once, near the start.

### Before you press record (10 minutes)

1. `just preflight` with `VLLM_URL` and `VLLM_API_KEY` set. Every line must say PASS. Fix what it names.
2. `just modal-warm`. The GPU scales to zero, and the first request after idle can answer 502.
3. Rehearse with throwaway wallets, then record with fresh ones. A wallet can read a pool's epoch once, so a rehearsed wallet cannot repeat the same read.
4. Have a short public text file ready, under 16 KB, that no pool has yet. The pool for a text you rehearsed already exists, and publishing it again returns "already has a pool".
5. Put a wallet extension on Base Sepolia with about 0.3 test USDC. The `/publish` page was tested with a mocked wallet and through the SDK, not with a real extension, so do one dry run of the signing steps first.
6. Open these in tabs: the landing page, `/publish`, `/agents`, a terminal, and Basescan.

### Shot list

| Time | On screen | Say |
|---|---|---|
| 0:00 to 0:10 | Landing page, drag the readers slider to 12 | "When agents read the same public document, each one pays to process it from scratch. SplitFill lets them share one prefill. The first reader pays full price, the nth pays C over n, and earlier readers get paid back. At 12 readers it is 91 percent cheaper." |
| 0:10 to 0:25 | Terminal: `agents/autonomous_reader.py --gateway-name splitfill.eth --budget 120000 --dry-run` | "This agent is given a name, not a URL. It resolves the gateway and the address to pay from ENS, checks each document against its hash, and compares every quote with the standalone price. It will not pay any address except the one the name resolves to." |
| 0:25 to 0:35 | The same output scrolling to the decisions: buy, skip, "I would be the first reader" | "Its rules are plain code. It skips pools where it would pay full price, and it buys where the price has fallen." |
| 0:35 to 1:00 | `/publish`: upload the file, show the hash, press publish, sign once, land on `/market` with the answer | "Nobody asked about this document yet. I upload it, sign one payment, and the pool opens. I read first at the full price. One payment covers the publish fee and the read." |
| 1:00 to 1:12 | Basescan: the payment of 110000, then the vault record at 100000 | "The vault recorded my read at the full price. The fee stayed with the operator, so the rebate math is untouched." |
| 1:12 to 1:25 | Second terminal: the autonomous reader buys the new pool, receipt shows `verified_name` and reader 2 at half price | "A second agent joins and pays half. Its receipt shows its ENS name as verified, because its own wallet signed the consent. Reader one can now claim a rebate." |
| 1:25 to 1:30 | Landing page, the "Recent reads" feed | "Those rows are read straight from the vault's events on Base Sepolia. Testnet only." |

### Cuts if you run long

Drop the second terminal and show the recorded run on `/agents` instead. Keep the publish and the Basescan shots: they are the proof.

### Do not say

Do not call the 16.8 times speedup a measurement on this GPU. It came from an Apple M4 Pro. Do not call the receipts "live" if you show the recorded run. Do not claim the readers are independent unless an outside team has used the MCP endpoint.
