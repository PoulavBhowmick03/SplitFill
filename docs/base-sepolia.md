# Base Sepolia settlement

SplitFill uses EIP-3009 exact payments with the public x402.org testnet facilitator. The facilitator transfers Circle USDC to the operator. The settlement bridge then submits a second transaction that records the read and funds any rebate due to the vault.

The bridge waits for the token transfer to be visible at the RPC's safe head. It checks the sender, recipient, amount, and authorization nonce. Before it broadcasts the vault transaction, it saves the signed transaction in a local SQLite journal. The gateway checks the vault receipt before it releases a completion.

## Inputs

| Setting | Value |
|---|---|
| `SPLITFILL_CHAIN_ID` | `84532` |
| `SPLITFILL_RPC_URL` | `https://sepolia.base.org`, or a Base Sepolia HTTPS RPC |
| `SPLITFILL_USDC` | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |
| `SPLITFILL_OPERATOR_ADDRESS`, `SPLITFILL_PAY_TO` | The same funded testnet operator address |
| `SPLITFILL_OPERATOR_KEYSTORE`, `SPLITFILL_OPERATOR_PASSWORD_FILE` | Private files for the bridge signer |
| `SPLITFILL_SETTLEMENT_JOURNAL`, `SPLITFILL_DATABASE` | Durable local paths for the bridge and gateway |
| `SPLITFILL_VAULT`, `SPLITFILL_REGISTRY` | Addresses from the completed deployment |
| `SPLITFILL_MODEL`, `SPLITFILL_POOL_ID`, `SPLITFILL_CONTENT_HASH`, `SPLITFILL_PUBLIC_DOCUMENT_URI` | The gateway model and its bundled public document metadata |
| `SPLITFILL_VAULT_ALLOWANCE` | Bounded initial rebate deposit allowance in atomic units. The default is 20 USDC. |
| `SPLITFILL_PREFIX_COST` | Positive amount in atomic USDC units, shared by the gateway and bridge |
| `SPLITFILL_FACILITATOR_URL` | `http://127.0.0.1:8081` |
| `SPLITFILL_PUBLIC_URL`, `SPLITFILL_SALT_SECRET`, `VLLM_URL` | The gateway URL, secret salt key, and upstream inference endpoint |

Use a testnet operator with Base Sepolia ETH. Readers need Base Sepolia USDC. A reader who claims a rebate also needs test ETH. [Base faucet list](https://docs.base.org/get-started/get-funds) · [Circle USDC addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses)

## Deploy and register

Run `just e2e-facilitated` from the repository root to rehearse the flow against disposable Anvil. This runs the same deployment and pool registration scripts with a local test token.

Run the deployment simulation from `contracts/` with the Base Sepolia RPC and operator address.

```sh
forge script script/Deploy.s.sol:DeploySplitFill \
  --rpc-url "$SPLITFILL_RPC_URL" --sender "$SPLITFILL_OPERATOR_ADDRESS"
```

For an authorized testnet deployment, use the funded operator's Foundry keystore account and the explorer key in the environment.

```sh
forge script script/Deploy.s.sol:DeploySplitFill \
  --rpc-url "$SPLITFILL_RPC_URL" --sender "$SPLITFILL_OPERATOR_ADDRESS" \
  --account "$SPLITFILL_FOUNDRY_ACCOUNT" --broadcast --verify --verifier etherscan
```

Read both deployed addresses and receipts from `contracts/broadcast/Deploy.s.sol/84532/run-latest.json` relative to the repository root. Check both contracts on [Base Sepolia Basescan](https://sepolia.basescan.org/). If explorer verification fails after deployment, verify the existing addresses with `forge verify-contract --watch`. [Foundry verification options](https://getfoundry.sh/reference/common/verifier-options)

Set the pool metadata for the bundled fixture in `fixtures/docs/filing.txt`. Compute the content hash from the trimmed UTF-8 document. Compute the pool ID with the [Python SDK](../sdk/python/README.md). Use a public URI for those same bytes.

```sh
forge script script/RegisterPool.s.sol:RegisterSplitFillPool \
  --rpc-url "$SPLITFILL_RPC_URL" --sender "$SPLITFILL_OPERATOR_ADDRESS" \
  --account "$SPLITFILL_FOUNDRY_ACCOUNT" --broadcast
```

## Run the split settlement path

From the repository root, start the bridge in one terminal and the gateway in another.

```sh
uv run --project sdk/python --locked python -m serving.facilitated_settlement
```

```sh
cargo run --locked -p splitfill-gateway
```

Use the SDK to sign and send one read per funded wallet. If the gateway reports an unknown outcome, keep both journal files and the original signed read. Replay that read after the RPC advances. The bridge reconciles the existing transfer and vault transaction.

A successful receipt supplies `transaction` for the USDC transfer and `vaultTransaction` for the vault record. Check both transactions on the same chain. Check that the second read funds the vault, then submit a claim from the first reader and check the balance change.

The Anvil rehearsal covers a mined transfer whose response is lost, restart reconciliation, and an expired authorization with no transfer.

## Current deployment (new operator)

The first operator's keystore password was lost, so a new operator `0x3B661D4F06c11CA4319576B58161016F99DfcAe7` redeployed both contracts on chain `84532` on 2026-12-05. Sourcify reports `exact_match` for both. The operator approved up to 5 test USDC for rebate funding. No pool is registered on these contracts yet. The market operator registers it at deploy time, once the model alias of the inference host is known.

| Contract | Address | Verified source |
|---|---|---|
| PoolRegistry | `0x4345d1AcE45D2597A1ABF34ADe9cDE5633bA19B0` | [Sourcify](https://repo.sourcify.dev/84532/0x4345d1AcE45D2597A1ABF34ADe9cDE5633bA19B0) |
| RebateVault | `0xA30d72E7752ff6374788Ab6ebf1247591F811a71` | [Sourcify](https://repo.sourcify.dev/84532/0xA30d72E7752ff6374788Ab6ebf1247591F811a71) |

Deployment transactions: [PoolRegistry](https://sepolia.basescan.org/tx/0xe3444243cff2836bd8ada5baaf6f1e5ee95f3577938d505c6ba152a9a8e4a59f), [RebateVault](https://sepolia.basescan.org/tx/0x8ce486303fbc6cbceb7906a06dcd00df0f872cd86f8ae3239e790b174eacaae7), [USDC approval](https://sepolia.basescan.org/tx/0x1e0f7271332fb067206387e36c92d3c70ffbf64b07d6e8a82df8d803d3c6f2d9).

## Live purchase evidence (2026-12-05)

Two real paid reads went through `https://www.splitfill.xyz` on the pool `0xc7a8444ea43e74c2b9fb386df78cc1c101ac4da19a25fbf25f922423186c5e52`, answered by a vLLM 0.32.0 engine on a Modal L4. Both buyers are team-controlled test wallets, not independent agents.

| Step | Result |
|---|---|
| Read 1 | paid 0.10 USDC, reader index 1, vault tx [0x466d3433…a9b0](https://sepolia.basescan.org/tx/0x466d3433a88a8696869e012ab4cfd7105380be6466e8fbc6e4216429fb72a9b0) |
| Read 2 | paid 0.05 USDC, reader index 2, `cached_tokens` 128, inference 1023 ms, vault tx [0x3db11467…e2f1](https://sepolia.basescan.org/tx/0x3db1146730d314aeebb86de05ac94dd1d3669f02df835293c5db62b637afe2f1) |
| Reader 1 rebate | claimable 50000 units before the claim, 0 after |
| Claim | [0x30d4db82…8400](https://sepolia.basescan.org/tx/0x30d4db82202c73386bdadfb9f1fb87be389eda94546e3fa9b9bf68a48f8d8400), reader 1 USDC 400000 to 450000 |

Read 3 went through the by-name SDK path (`agents/market_buy.py --gateway-name splitfill.eth --agent-name reader-3.splitfill.eth`). The SDK resolved the gateway and its `payTo` from Sepolia, then the gateway's ENS verifier confirmed the claimed name from the on-chain consent. The receipt reports `verified_name: reader-3.splitfill.eth`, reader index 3, price 33334 units, `cached_tokens` 128, [payment tx 0xd0d3051f…cbc5](https://sepolia.basescan.org/tx/0xd0d3051f6cc3100182334b8f4977d7450d4e770d9cfd651362f2946b4027cbc5) and [vault tx 0x0250c92d…c7df](https://sepolia.basescan.org/tx/0x0250c92d357c2fe67f265038c6b2c9466efb536634d5c70e40d86cc2b1d5c7df). The answer took about 7.5 minutes after the quote, because the bridge waits for Base Sepolia's `safe` block before it writes the vault record.

After the gateway switched to `SPLITFILL_CONFIRMED_TAG=latest` (see docs/deploy.md), reader 4 repeated the by-name path: `verified_name: reader-4.splitfill.eth`, reader index 4, price 25000 units, `cached_tokens` 128, quote to answer **22 seconds** (was about 7.5 minutes), [payment tx 0x7d79361d…469b](https://sepolia.basescan.org/tx/0x7d79361da215519e31a82a8d5dd1bdec551a2a07b0fb3f7723dec6a3f8a3469b), [vault tx 0x2f83a57a…7d85](https://sepolia.basescan.org/tx/0x2f83a57add72ab5de46b066a9d418d155525a06e86a4b27441afd6c245907d85). The faster tag trades reorg safety for speed.

A browser read through `https://www.splitfill.xyz/market` used a mocked injected wallet that signs with a local testnet key (the signing and RPC calls are real, only the wallet is simulated). The page showed the wrong-network guard, switched networks, quoted, signed and settled in 12 seconds with a payment receipt and a vault record link: [payment tx 0x56e2adb8…6e13](https://sepolia.basescan.org/tx/0x56e2adb850efdf40673a395ddddf6796ed427a9c0c2b3fb934da2e00eab56e13), [vault tx 0x9f142e65…466f](https://sepolia.basescan.org/tx/0x9f142e65a22a80620f3b109a96e1e7ce299042e8993ee72f1e30338a3ac8466f). A real browser wallet was not used.

A second browser session (mocked wallet again) claimed `web-two.splitfill.eth` at `/claim` on real Ethereum Sepolia, then bought from `/market` with that name: the receipt shows "Verified ENS identity: web-two.splitfill.eth", paid 14286 units, 13 seconds. A repeat purchase from a wallet that already joined the epoch gets HTTP 409 "reader already joined this epoch", and the page now says so and clears the saved authorization instead of retrying.

Four public sample documents (`fixtures/docs/`, sources and licences in the README there) were registered on this registry and published to the live gateway on 2026-12-05, so `/market` lists five pools. Pool ids: EIP-3009 `0xd1107b2d…da8a`, arXiv 2502.07776 abstract `0xaa06942d…9e2c`, Gettysburg Address `0x5b3b8d06…14f0`, BLS employment release `0x03500bac…ff9b`. A first read of the Gettysburg pool through the SDK settled in 12 seconds: reader index 1, 100000 units, [payment tx 0x95cb8247…f5b0](https://sepolia.basescan.org/tx/0x95cb82470af53fb1ba5dba01799cb44b1808c7871e1011b5f968d2221ca8f5b0), [vault tx 0xef346ec1…dc31](https://sepolia.basescan.org/tx/0xef346ec1a7c1dd636c776227d4d48c8173e37d4129cc19710e45d0026441dc31). One earlier browser attempt on the same pool never settled: the gateway's bridge made its single settle call to the public x402.org facilitator, nothing moved, and the authorization expired unpaid. The identical wallet and pool succeeded minutes later. The cause was not identified.

The vLLM engine now runs behind a bearer-key middleware (`serving/vllm_auth.py`, from Ishita's fix): every route except `/health` returns 401 without the key, checked against `/v1/models`, `/invocations`, `/tokenize` and `/metrics`.

Reader 1 paid 0.10 and got 0.05 back once reader 2 joined, so both ended at C/2. The simulator was not involved. KV events are not available over Modal, so rent is off.

## Earlier Base Sepolia pilot (previous operator)

Everything below is the earlier pilot. It ran on the first deployment, whose operator key is no longer usable, so those contracts are read-only evidence.

The registry and vault deployed on chain `84532`. Sourcify reports exact matches for the creation and runtime bytecode. The operator approved up to 1 test USDC for rebate funding.

| Contract | Address | Verified source |
|---|---|---|
| PoolRegistry | `0x6e010C246eDba540A66B78A7D5625F148c447Dd4` | [Sourcify](https://repo.sourcify.dev/84532/0x6e010C246eDba540A66B78A7D5625F148c447Dd4) |
| RebateVault | `0xBD64da85Df5cAC321d954E26670DB216b6754DF8` | [Sourcify](https://repo.sourcify.dev/84532/0xBD64da85Df5cAC321d954E26670DB216b6754DF8) |

The registry opened epoch 1 for the local inference simulator. The registered URI embeds the canonical public fixture bytes. [Register pool](https://sepolia.basescan.org/tx/0xcea694641f1af09c5bb1c021267bf2d73905260b6ac7fc1198e0cbeeda47555f) · [Start epoch](https://sepolia.basescan.org/tx/0x564623460a9fcda20de4d6c304a630d471cc24423d9f65e8e2501e5435ed9d2e)

The live smoke test used the Rust gateway, the Python SDK, and the public x402.org facilitator. The bridge used its journal to recover the first transfer after a restart. The gateway released each receipt after the vault transaction reached the safe head. Replays returned the original receipts.

| Read | Test USDC paid | Transfer | Vault record |
|---|---:|---|---|
| 1 | 0.10 | [Receipt](https://sepolia.basescan.org/tx/0xc875c0603cea0e10759e6eab38fedb9418306fde9c11791013327e8b9a676e04) | [Receipt](https://sepolia.basescan.org/tx/0xdc7de4741175063fb5d5ce3716a796cac21fc8106e8f458b5b1b1baa414f303f) |
| 2 | 0.05 | [Receipt](https://sepolia.basescan.org/tx/0x03ede3e2d4416686d9b1963cbb20d6ba1583424a918645895ce23465ef2d97d3) | [Receipt](https://sepolia.basescan.org/tx/0x0a7c6fd187e2569070bd7e3f6e0ba28b5eff90bc81b3fb5629f28b7243d042c7) |

The first reader claimed 0.05 test USDC. The reader's balance increased by that amount. The vault balance and the reader's claimable rebate both returned to zero. [Claim receipt](https://sepolia.basescan.org/tx/0xd861fe2bfa54636a24865d441f57b0b7d3958881e60e299ab8f2131f2c57cfa7)

## Live publish (2026-12-06)

Publishing is on in production (`SPLITFILL_PUBLISH_ENABLED=true`, fee 10000 units, cap 20). One real run through `https://www.splitfill.xyz`, using the SDK `read_or_create`:

- A fresh wallet `0xf66c…8baD61` published a public-domain text (the US Constitution preamble) and read first. 49 seconds from request to answer. It spent 110000 units: the 10000 fee and the 100000 full prefix price (reader 1).
- Fee payment: [`0xa175…c437`](https://sepolia.basescan.org/tx/0xa175b6e3e39593e93f9b020f47b54789bc7255e286ac9c9a117361f85b2ec437). Registration: [`0xea33…f888`](https://sepolia.basescan.org/tx/0xea33aa5c28c1b6506a370e066c2d2b0d77a68a2dba26ef70777cd8a2f669f888). Epoch start: [`0x9aca…ef56`](https://sepolia.basescan.org/tx/0x9acafdb23e05dfe3d600aec5bee10f3937403ca0e0222281421a07c537feef56). First read: [`0x80a1…b83f`](https://sepolia.basescan.org/tx/0x80a1405ee1d77119f3d39de60df7274515b2a0b06e126e65c4d1caa483feb83f), vault record [`0x5d16…b9d9`](https://sepolia.basescan.org/tx/0x5d16b88c1fe3bc6ca1f5a8e86ff2406f303a8edd26c80a46a5d64af1363bb9d9).
- `GET /v1/pools` then listed the pool with `published_by` and the label "unreviewed".
- A second wallet `0xf4a0…21ee` found the same text, paid no fee, and read as reader 2 for 50000 units (C/2) in 13 seconds: [`0x9381…75d3`](https://sepolia.basescan.org/tx/0x938117c90567e6ddeb666e2b3378f6cd825da88adc6c7b81887ce2f325b475d3).

### The public facilitator can run out of gas

The first publish attempt failed. `x402.org/facilitator/verify` returned valid, but `/settle` returned `invalid_exact_evm_transaction_failed`: the facilitator's only EVM signer `0xd407…f1bf` held about 0.0000005 ETH on Base Sepolia. Every read and publish fails while that is true, and nothing on our side can tell. I sent it 0.01 test ETH (`0xab7b…dfa9`) and the retry passed. Check `cast balance 0xd407e409E34E0b9afb99EcCeb609bDbcD5e7f1bf --rpc-url https://sepolia.base.org` before recording the demo or opening judging. A self-hosted facilitator that submits `transferWithAuthorization` with the operator key would remove this dependency. That is not built.

## Autonomous reader run (2026-12-05)

`agents/autonomous_reader.py` got the gateway name `splitfill.eth` and a budget of 120000 units. It resolved the payTo from ENS, checked each of the six documents against its hash, compared every free quote with the standalone price, and applied its rules (ceiling 100000 per read, at least 30% saving, never the first reader, at most 3 reads). The wallet `0x807e…b25E` had claimed `scout-1.splitfill.eth` with its own ENSIP-28 signature through `/claim-api/claim`.

- Bought 3 reads for 93334 units in total. Reading alone would have cost 300000.
- Every receipt shows `verified_name: scout-1.splitfill.eth`.
- Payments: [Northwind, reader 10](https://sepolia.basescan.org/tx/0x0dec1f7b2b0ea760752dc7147d2bee852aef4bbe25d8e841b95b9c06d428dde1), [publish test, reader 3](https://sepolia.basescan.org/tx/0xe6c95a375201ab9583a5f4cf25ec37fe974782a93c7093020ed3c910e7ef8e40), [Gettysburg, reader 2](https://sepolia.basescan.org/tx/0x2b46df9b0ed1fb87f5988166ba35e048b4adaeda1150d0411017a676dd3cc47b).
- It skipped three pools where it would have been the first reader, and stopped at its read limit.
- `cached_tokens` was 0 on all three. The GPU had scaled to zero and just restarted, so the prefix cache was cold. The price each reader paid followed the vault's split, but the first answers did not come from a warm cache. Keep the engine warm while judging.
- The first attempt failed with "inference unavailable": the engine was cold. The gateway verified the payment and then declined to charge, and the buyer kept all 400000 units.

The dashboard shows this run on the Agents page as a recorded run (`dashboard/public/agent-run.json` is the agent's own output).

## Publish and read in one payment (2026-12-05)

The one-payment flow from `ishita/publish-and-read` is deployed. One run through `https://www.splitfill.xyz`, using the SDK `read_or_create` against the live x402.org facilitator:

- A fresh wallet `0xa564…899f` published a public-domain text (the opening of the Declaration of Independence) and read it first. It signed one authorization of 110000 units: the 100000 prefix price plus the 10000 fee. Its balance fell from 300000 to 190000.
- The receipt reports `amount 110000`, `publishFee 10000` and `readCost 100000`, and the SDK reports `single_payment: true`.
- The vault recorded reader 1 at `paid` 100000, so the 10000 fee stayed with the operator and never entered the vault. `ReadRecorded` for pool `0x5251…23d4` shows `index 1`, `paid 100000`.
- Payment: [`0x5981…839d`](https://sepolia.basescan.org/tx/0x59812c940f6f187365e6a8528ba1a90797fb2f06b2811642c8b9b2b56cab839d). Registration: [`0x1012…904d`](https://sepolia.basescan.org/tx/0x1012ee64e90efc6cf7ac97230fdec4fc5fbe22ed8c83aef533dab31e31c1904d). Epoch start: [`0x77a1…03ec`](https://sepolia.basescan.org/tx/0x77a1b6c26e606d3f079508627316a16a9d09a468538a3b42a6ed9f36740403ec). Vault record: [`0x26db…d35b`](https://sepolia.basescan.org/tx/0x26db79ba00f58d468116383705e9c5f4e57c8c69b160963eb8a667f88153d35b).
- A second wallet then called `read_or_create` with the same text. It found the pool, paid no fee, and read as reader 2 for 50000 (C/2) in 14 seconds. The SDK reported `published: false`.
- Preflight passed all eight checks before the run, with the GPU warm.

Not tested: the browser `/publish` page against the live gateway with a real wallet extension, and the path where inference fails after payment. One gap Ishita flagged stays open: if another wallet becomes reader 1 between registration and the founder's vault record, the founder paid for no read, and there is no refund path. Only an operator hand-listing the same document in that window can cause it.

