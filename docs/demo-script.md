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

## ENS segment (not recorded yet)

Record this only after `just ens-provision` has written the records to real Sepolia. Until then it is rehearsed on a fork, not live, so do not narrate it as live.

| Screen | Points to cover |
|---|---|
| SDK run, name only | The agent is given `splitfill.eth`, not a URL. It resolves the endpoint and `payTo` from ENS. |
| SDK run, wrong `payTo` | A gateway whose 402 names a different `payTo` is refused. This is what breaks without the name. |
| Dashboard ENS card | Live from Sepolia: pay-to, endpoint, payment preference, the ERC-8004 link, and each reader verified by its own signed consent, re-checked in the browser. |
| Explorer | The reader subnames are owned by their own wallets in a UserRegistry under the parent. |
| Delegation | One allowed write and one rejected write by the gateway wallet, scoped to a single text key. |
| Prune and regrow | A weak reader is unregistered and its consent revoked, so it no longer verifies. A new reader takes its place. |
