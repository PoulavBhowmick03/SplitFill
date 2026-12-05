# SplitFill deployment and recovery

The [Vercel dashboard](https://www.splitfill.xyz) (`splitfill.xyz` redirects to `www`; the old `splitfill-market.vercel.app` name returns 404 and is not ours; `split-fill.vercel.app` redirects here) forwards the public market API to the `splitfill-market-api` Fly app. The Fly app and its volume exist. With `VLLM_URL` unset the machine runs the simulator, so payments are real and answers are simulated. The dashboard shows the recorded demo while the gateway is unavailable.

## Start the Fly backend

Run `fly deploy --config deploy/fly/fly.toml --ha=false --remote-only` from the repository root. The Dockerfile path in the config is relative to the config file, and the build context is the repository root. Keep one gateway and bridge on the same machine. Both services use SQLite on the mounted volume. Caddy accepts public HTTPS traffic through Fly Proxy and keeps operator endpoints on loopback.

Supply a real vLLM URL that the Fly machine can reach. For cache observation and rent, also supply the private vLLM KV event endpoint. Ishita owns the choice of inference host. Measure reachability and cache events from the Fly machine before enabling rent.

| Setting | Value or source |
|---|---|
| `SPLITFILL_PUBLIC_URL` | `https://www.splitfill.xyz`. It must equal the host clients call, because every quote carries it as the resource URL and the SDK and dashboard refuse a different one. |
| `SPLITFILL_RPC_URL`, `SPLITFILL_REGISTRY`, `SPLITFILL_VAULT`, `SPLITFILL_PAY_TO` | Base Sepolia deployment and operator |
| `SPLITFILL_OPERATOR_KEYSTORE_BASE64`, `SPLITFILL_OPERATOR_PASSWORD` | Fly secrets for the encrypted testnet signer and its password |
| `SPLITFILL_SALT_SECRET`, `SPLITFILL_MARKET_ADMIN_TOKEN` | Separate random values with at least 32 bytes each |
| `VLLM_URL`, `VLLM_API_KEY`, `VLLM_KV_EVENTS` | Inference URL, the optional bearer key for a hosted endpoint, and the optional private event endpoint |
| `SPLITFILL_PREFIX_COST` | Exact prefix price in test USDC base units |

Preserve the salt secret across releases. It identifies the cache namespace and is part of the ledger fingerprint. Keep the keystore and the gateway and bridge journals on restricted storage. Treat a queued authorization as sensitive until the operation settles or expires.

When provisioning is authorized, create a volume named `splitfill_data` in the machine region. Deploy one machine with `fly deploy --config deploy/fly/fly.toml --ha=false`. Check the Fly origin, then check `/v1/pools` on Vercel. Publish only public documents with the [operator workflow](market-pilot.md).

## Inference on Modal

Modal runs the same vLLM engine as `serving/vllm-gpu.sh`: the pinned image, Qwen2.5 1.5B at a fixed revision, prefix caching and prompt token details on. The gateway needs one replica that stays warm, because the prefix cache lives in that replica. `serving/modal_vllm.py` pins `min_containers=1` and `max_containers=1` for that reason, so a GPU runs until you stop the app.

Hosted endpoints need a key, so the gateway sends `Authorization: Bearer $VLLM_API_KEY` to the inference host only. A separate client carries it, so it never reaches the facilitator or the RPC, and a test checks that. A key that cannot be a header value stops the gateway at startup.

1. `uvx modal setup`, then `uvx modal secret create splitfill-vllm VLLM_API_KEY="$(cat ~/.splitfill/vllm-api-key)"`.
2. `uvx modal deploy serving/modal_vllm.py`. Modal prints the endpoint URL.
3. `fly secrets set -a splitfill-market-api VLLM_URL=<that URL>`. The matching `VLLM_API_KEY` is already staged.
4. Check the endpoint with `VLLM_API_KEY=$(cat ~/.splitfill/vllm-api-key) uv run --no-project python bench/hosted_probe.py --url <URL>`. It needs no KV event stream, so it works where `just gpu-smoke` cannot. Then run the market operator workflow with `--model splitfill-a`. The full handoff for whoever deploys it is in [handoff-modal.md](handoff-modal.md).
5. When the demo is over, `uvx modal app stop splitfill-vllm`.

KV cache events are not exposed on Modal, so leave `VLLM_KV_EVENTS` unset. The ledger stays the source of truth for cache hits, and rent needs the events, so keep rent off. vLLM's `--api-key` leaves some routes open, so `serving/vllm_auth.py` requires the key on every route except `/health` and `/ping`. The app was deployed with Modal 1.7.0 on 2026-12-05 and passed the probe. The Fly app is not connected to it yet.

## Resume a paid read

For the Python SDK, call `Client.start(signed_read)` to request asynchronous settlement. If the response is lost, retry with the same `SignedRead`. Keep the returned `PendingOperation` as well as the original authorization. Call `Client.resume(signed_read, operation)` to check the result. The gateway returns 202 while confirming and 200 with the answer and original receipt after settlement. A definitive 409 expiry means the transfer did not settle.

For the browser, get a quote, review the amount and recipient, and approve it with a Base Sepolia wallet. The dashboard checks confirmation automatically. If you close the tab, return in the same browser and at the same origin. The dashboard resumes with the saved authorization and shows the answer and receipt when settlement completes.

If MetaMask rejects signing after you add Base Sepolia, select **Reconnect wallet**. Approve the connection and review a new quote.

## Monitor and recover

Use external uptime checks on the dashboard and Fly `/healthz`. Monitor the authenticated loopback `GET /v1/operator/status` endpoint for the pending count and oldest pending age. Alert if the age exceeds the measured settlement window. Review the bridge journal and chain receipts before taking recovery action.

Run `sdk/python/.venv/bin/python -m serving.market_alert --threshold-seconds 600` on the gateway host. Set `SPLITFILL_OPERATOR_GATEWAY` to the loopback origin and use the existing `SPLITFILL_MARKET_ADMIN_TOKEN`. The command reports `ok` with exit code 0, `firing` with exit code 1, and `unavailable` with exit code 2. Schedule the check with your monitoring service for notification delivery.

For a consistent snapshot, stop gateway and bridge writers first. Run `python -m serving.market_snapshot snapshot <catalog-dir> <bridge-db> <new-snapshot-dir>`. Then run `python -m serving.market_snapshot verify <snapshot-dir>`. Back up secret configuration separately.

To rehearse a restore, copy the verified snapshot into a fresh volume or test directory. Restart with the same pool configuration and salt secret. Resume a retained operation and check that the receipt and on-chain transaction count agree. Before any restore from an older production snapshot, compare its operations with the chain and the current bridge journal.

## Release gates

- Deploy and verify the Fly machine, volume, and real inference endpoint.
- Run a Base Sepolia purchase from a clean browser with an independent wallet.
- Interrupt a purchase, restart the service, and verify one token transfer and one vault record.
- Rehearse restore and verify the pending-payment alert against the deployed stack.
- Review contract, signer, pricing, and recovery controls before accepting real funds.

## Use the local product

Run `just market-local` to start a disposable Anvil market and the dashboard at `http://127.0.0.1:18420`. The command prints the local RPC and a private directory with two funded test wallets. It publishes four real public documents (see `fixtures/docs/README.md`) with `serving/market_operator.py`, the same tool the owner uses on testnet. Add `--check` to the underlying `bench/local_market.py` to publish, confirm that every pool serves its text with a matching hash, and exit. Publishing by users is on in this local market: any wallet can publish a public document with `POST /v1/pools` for a 0.01 test USDC fee (see [publish-documents.md](publish-documents.md)). On Fly it stays off until `SPLITFILL_PUBLISH_ENABLED=true` is set for both the gateway and the bridge. The default inference backend is the simulator. For a running local vLLM engine, pass its URL and model alias to `just market-local`.

For a browser purchase, open the dashboard with a funded disposable account. Select **Connect wallet**, then **Switch to local Anvil** to add or switch networks. Check the test USDC balance before approving a quote. Reopen the page in the same browser to resume a pending read. The dashboard shows the answer and both Anvil transaction hashes.

For an agent purchase, use the second buyer keystore. Load the chain, asset, recipient, and model from the run's `local-market.json` and follow the [buyer command](market-pilot.md#publish-and-buy). After another reader joins, the first reader can select **My rebates**, check the available amount, and approve the claim in its wallet. Use **Check claim status** to confirm the transaction. These wallets and tokens belong to that local run.

## Settlement confirmation tag

The bridge writes the vault record only after the payment transfer is in a block of a chosen tag. The default on Base Sepolia is `safe`, which trails the head by several minutes (a measured read took about 7.5 minutes). `SPLITFILL_CONFIRMED_TAG=latest` waits for the latest block instead, so answers return in seconds. The mechanism: a payment seen in a `latest` block can disappear if that block is reorganized, while the bridge may already have recorded the read. On testnet the demo deploy sets `latest`. The default is unchanged. Whether that is acceptable for a production deployment is a judgment the owner makes.

## Keeping the GPU cost low

`serving/modal_vllm.py` scales to zero by default (`SPLITFILL_MODAL_MIN=0`) with a 5 minute idle window (`SPLITFILL_MODAL_SCALEDOWN=300`). The first read after idle waits for a cold start of about 4 minutes, so an authorization signed during the start can expire. Run `just modal-warm` before a demo or recording, or deploy with `SPLITFILL_MODAL_MIN=1` for the judging window and back to 0 afterwards. The prefix cache is lost whenever the container stops. The gateway's fee sampler polls the engine's `/metrics`, which would keep the GPU awake, so the Fly config sets `SPLITFILL_FEE_INTERVAL_SECONDS=86400`. A gateway restart still wakes the engine once.

## Preflight

Run `just preflight` before recording the demo or opening judging. It reads public state and asks for one free quote, and it signs and spends nothing. It checks that the gateway lists pools and quotes a price, that the x402.org facilitator's gas wallet and the operator both hold Base Sepolia ETH, that the MCP endpoint answers, that the dashboard loads, and that the ENS records pass `just ens-check`. With `VLLM_URL` and `VLLM_API_KEY` set it also checks that the GPU is awake. It exits 1 if anything fails, and each failure names the fix.

