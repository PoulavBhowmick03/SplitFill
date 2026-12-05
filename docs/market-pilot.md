# SplitFill market pilot

The market serves multiple public documents from one vLLM instance. The gateway keeps a separate ledger for each pool and epoch. The registry on-chain identifies the active epoch. Operators supply public documents from local files.

## Start the services

Follow the [Base Sepolia runbook](base-sepolia.md) for addresses, signer files, and the settlement bridge. Keep the operator credentials on the host.

Set the following variables in addition to the runbook settings.

| Variable | Purpose |
|---|---|
| `SPLITFILL_MARKET_CATALOG` | Directory that stores the catalog and the pool ledgers. Back up the entire directory. |
| `SPLITFILL_MARKET_ADMIN_TOKEN` | Secret credential with at least 32 bytes for catalog changes. |
| `SPLITFILL_REGISTRY` | Registry address used by the configured vault. |
| `SPLITFILL_RENT_INITIAL_BALANCE` | Initial rent credits for each epoch. Rent requires `VLLM_KV_EVENTS`. |
| `SPLITFILL_BIND` | Private gateway bind address. The supplied proxy uses `127.0.0.1:18101`. |
| `SPLITFILL_OPERATOR_GATEWAY` | Private gateway URL for operator commands. |
| `SPLITFILL_PUBLIC_URL` | HTTPS origin for the dashboard and gateway. Buyers verify this URL in each quote. |

Use a separate settlement journal for the market. Unset `SPLITFILL_POOL_ID` in the bridge environment so it can serve the registered pools on the configured vault. Keep the bridge and gateway bind addresses private.

Run `pnpm --dir dashboard install --frozen-lockfile`. Then run `pnpm --dir dashboard build`. From the repository root, start Caddy with `caddy run --config serving/Caddyfile.market --adapter caddyfile`. The configuration serves the dashboard and selected public API routes. It blocks the internal operator route.

For a temporary HTTPS pilot, run `cloudflared tunnel --url http://127.0.0.1:18100`. Set `SPLITFILL_PUBLIC_URL` to the resulting HTTPS URL before starting the gateway. The temporary URL lasts only while the tunnel runs. [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)

## Publish and buy

Run the operator command for a public UTF-8 document. It registers the canonical file bytes and publishes the pool to the local gateway.

```sh
uv run --project sdk/python --locked python -m serving.market_operator \
  splitfill-a fixtures/docs/eip-3009.txt
```

The real public samples are `eip-3009.txt`, `arxiv-2502.07776.txt`, `gettysburg-address.txt` and `bls-employment-situation-2026-11.txt` in `fixtures/docs/`. Their sources and licences are in [fixtures/docs/README.md](../fixtures/docs/README.md). `just market-local` publishes all four on a disposable Anvil chain with this same command. On Base Sepolia only the owner publishes, because each pool costs a `register` and a `startEpoch` transaction from the operator key.

An independent buyer can find the pool by hash and model. Open the dashboard to compare the next pooled prefix charge with the standalone charge reference. Use the buyer command to buy a pooled read.

```sh
uv run --project sdk/python --locked python -m agents.market_buy \
  --gateway "$SPLITFILL_PUBLIC_URL" --model splitfill-a \
  --document fixtures/docs/eip-3009.txt \
  --question "Why does ERC-3009 use random nonces?" --max-amount 10000 \
  --operation /private/path/read-1.signed --wait 1800
```

Set `SPLITFILL_BUYER_KEYSTORE` and `SPLITFILL_BUYER_PASSWORD_FILE` to the buyer's testnet files. Set the buyer's chain, token, and recipient policy with `SPLITFILL_CHAIN_ID`, `SPLITFILL_USDC`, and `SPLITFILL_PAY_TO`. Give each purchase its own operation file. If confirmation times out, repeat the same command with the same file. The command retains the original authorization for reconciliation.

The paid receipt includes the inference request time measured by the gateway. The buyer report also includes quote-to-answer time. Safe confirmation of the transfer and vault record can add minutes on Base Sepolia.

## Roll an exhausted epoch

Run the same operator command with `--rollover 1 --watch` to monitor epoch 1. The operator waits until the rent balance reaches zero and pending payments clear. It then records the checkpoint, starts the next epoch, and publishes it.

The new epoch derives a different cache salt. Old receipts remain replayable and old rebates remain claimable. The engine reclaims the old cache blocks through its own eviction policy.

## Tests

- `just market-smoke` checks discovery, two payments, exhausted rent, restart, and a rebate claim on Anvil.
- `just market-metal "$VLLM_URL" "$VLLM_KV_EVENTS"` repeats the scenario against real vLLM.
- `just market-eviction "$VLLM_URL" "$VLLM_KV_EVENTS"` also forces cache eviction. Use a dedicated engine for this test.

The Metal eviction run used vLLM 0.32.0. The second paid read reused 48 prompt tokens. Cache pressure moved the old prefix from resident to cold. The stale quote returned HTTP 410. Both original receipts survived restart, and the first reader claimed 0.05 test USDC on Anvil.

## Live Base Sepolia results

Two separate testnet wallets bought reads through the public HTTPS gateway on real vLLM Metal 0.32.0. Both receipts replayed successfully. The second read reused 48 prompt tokens.

| Read | Test USDC paid | Quote to usable answer | Transfer | Vault record |
|---|---:|---:|---|---|
| 1 | 0.010 | 267 s | [Receipt](https://sepolia.basescan.org/tx/0xfcd0f30984ffef7c363b6aacc0172826ed8d57b891a73be0f2036816dd14c9db) | [Receipt](https://sepolia.basescan.org/tx/0xb3f0796501425b03b952c7feb6740b6d7a1d70e93440f29b024ea0d003de85a2) |
| 2 | 0.005 | 451 s | [Receipt](https://sepolia.basescan.org/tx/0x4047b92cd0e1cb5bcb4221d20161c0184b93eb84ac89238b3b9322174c6e009d) | [Receipt](https://sepolia.basescan.org/tx/0x967640a1f61c5d50f4788c2895f365739799a0c3a8118d83f9ccb50c6132d921) |

The second inference request took 295 ms. The first live read preceded the inference timer. Quote-to-answer time includes polling and waiting for safe confirmation of the transfer and the vault record.

The first reader claimed 0.005 test USDC. Its balance increased by that amount and its claimable balance returned to zero. [Claim transaction](https://sepolia.basescan.org/tx/0xb5f56f19ee05d55bccb1bd90d61178ad9302f0b8654ed4a62457b63a6ac72c26)

## Browser and SDK wallet pilot

The Vale pool pilot used the loopback dashboard with real vLLM Metal and live Base Sepolia settlement. MetaMask flagged the temporary HTTPS origin as unsafe, so the public wallet check remains open.

The MetaMask buyer closed its tab while confirmation was pending. A new tab recovered the answer after 271 seconds with one 0.010 test USDC transfer. A separate SDK wallet paid 0.005 test USDC, reused 32 prompt tokens, and got its answer after 424 seconds. Each purchase has one vault record. [Browser transfer](https://sepolia.basescan.org/tx/0x374412b6efe5b4293c5313629e9b431d425958d9b9b7d82ce21dffa809080c94) · [SDK transfer](https://sepolia.basescan.org/tx/0x6afba47231584c3d5322972cae063c80f6c597f580c4e9184d52b7cc0a61c7fb)

The first buyer claimed 0.005 test USDC in the dashboard. MetaMask sponsored the claim and activated delegation on the disposable test wallet. We revoked the delegation and verified that the rebate remained paid and the claimable amount returned to zero. [Claim](https://sepolia.basescan.org/tx/0x1e529b0d0bce45951a809bfee6080d7eb38675ff4e7b797ef4a43836694e510c) · [Revocation](https://sepolia.basescan.org/tx/0xcd81a4afbc5f2a4e89d04d818fcf7baf1fa404d5a9f85a8d432a8035d7f5fca4)
