# Publishing a public document

Status:

- Stage 1 (a publish fee, then a separate read) is live on Base Sepolia since 2026-12-06. See docs/base-sepolia.md.
- Stage 2 ([one payment for the fee and the first read](#one-payment-for-the-fee-and-the-first-read)) is live on Base Sepolia since 2026-12-05. One transfer of 110000 units settled through the live x402.org facilitator, the vault recorded reader 1 at 100000, and a second wallet joined at C/2 with no fee. See docs/base-sepolia.md. It is also covered on a local Anvil chain (`bench/publish_demo.py`, part of `just check`).

The code default is off (`SPLITFILL_PUBLISH_ENABLED`). Production turns it on in `deploy/fly/fly.toml` with a fee of 10000 units and a cap of 20 pools.

## The idea

Publishing is a by-product of the first paid read, not a separate admin feature. Agents are the buyers. An agent that wants to ask about a public document does this:

1. Canonicalize the text (`splitfill.canonical_document`), hash it, and look for a pool with `GET /v1/pools?content_hash=<hash>`.
2. If the pool exists, buy as reader n and pay `ceil(C/n)`. This path is unchanged.
3. If there is no pool, publish it and read it as reader 1 at the full prefill price C. With stage 2 this is one payment of C + fee to `POST /v1/chat/completions`. With stage 1 it is `POST /v1/pools` for the fee, then a normal read. The founder gets its own answer anyway, and earns rebates if others read later.

Spam is limited by economics. Every new pool costs its creator the publish fee and, in practice, the first read at C.

## The protocol

`POST /v1/pools` with the body `{document, model, source?}`.

- `document` is pasted text, at most 16384 bytes after trimming outer whitespace. The gateway never fetches a URL, so it cannot be turned against internal services.
- `model` must be on the allowlist (`SPLITFILL_PUBLISH_MODELS`, default `splitfill-a,splitfill-b`).
- `source` is an optional single-line label of at most 200 bytes. It is shown as given and never checked.

The gateway computes the pool ID with the same function as `serving/market_operator.py` and the SDK. Then:

| Situation | Answer |
|---|---|
| The pool exists | 200 with `status: exists`, the next reader index and its price. No fee. |
| No pool, no payment | 402. `PAYMENT-REQUIRED` carries an exact x402 fee to the operator's `payTo`. The body carries the attestation to sign, the limits and a notice that nothing checks the text is public. |
| Payment and attestation | The bridge checks the attestation signature, settles the fee, sends `register` and `startEpoch`, and the gateway lists the pool. 201 with `PAYMENT-RESPONSE`, the pool and the three transaction hashes. |
| Still confirming | 202 with `status: confirming`. The gateway keeps the paid job and finishes it on its own, every few seconds and again after a restart. The client can wait and check `GET /v1/pools/{id}`, or send the same signed request again: once the pool is open, that returns the original 201 and receipt. It must not sign a new fee. |
| Bridge unreachable | 503. Retry with the same `PAYMENT-SIGNATURE`. The bridge resumes from its journal and never charges twice. |

The publisher then buys its own read through `POST /v1/chat/completions` as reader 1.

## One payment for the fee and the first read

Stage 2. A founder publishes and reads in one signed x402 authorization of C + fee. The fee stays with the operator. The vault records the read for exactly C, as reader 1. The rebate math, the contracts and `fixtures/pricing/*.json` do not change, and stage 1 keeps working.

`POST /v1/chat/completions` with `splitfill.publish` in place of a pool ID:

```json
{"model": "splitfill-a", "max_tokens": 128,
 "messages": [{"role": "user", "content": "Who is speaking?"}],
 "splitfill": {"publish": {"document": "…", "model": "splitfill-a", "source": "…",
                           "attestation": {"publisher": "0x…", "contentHash": "0x…",
                                           "expiresAt": 1796480000, "signature": "0x…"}}}}
```

`model` must equal `splitfill.publish.model`. The attestation is the same EIP-712 message as stage 1. It goes in the body, or in `X-SplitFill-Attestation`. Do not send `X-SplitFill-Pool` or `splitfill.pool_id` with it.

| Situation | Answer |
|---|---|
| The pool exists | The normal 402 quote for reader n. No fee. Paying that quote with the same body is a normal read. |
| No pool, no payment | 402. One exact option for C + fee. `extra.splitfill` carries `kind: "publish_read"`, `poolId`, `contentHash`, `model`, `index: "1"`, `cost` (C), `fee` and `vault` as separate fields, so a client can check both parts. The body repeats them (`prefix_price`, `publish_fee`, `max_amount`) with the attestation template, the limits and the notice. |
| Payment and attestation | 200 with the answer. `PAYMENT-RESPONSE` carries the transfer of C + fee and the vault transaction. `splitfill.published` has the pool, the fee and the payment, register, epoch and vault transactions. |
| Still confirming | 202 with `status: confirming`. The gateway finishes the publish and prepares the answer on its own, also after a restart. Send the same signed request again for the answer. Never sign a new payment. |
| Someone published the text after the quote | The normal 402 quote for the existing pool. The gateway checks this before it calls the bridge, so nothing was charged. |
| The answer failed after payment | 502. The read is paid and recorded as reader 1. Send the same signed request again for the answer. It is not charged again. |

Every stage 1 guard applies: the attestation is checked before any gas, 16 KB, the context-length check, model allowlist, blocklist, one publish per wallet per interval, the pool cap, and the unreviewed label. Both kinds count against the same cap and wallet limit.

### Order of operations

1. The bridge (`POST /publish` on loopback, kind `publish_read`) checks the terms: C equals `SPLITFILL_PREFIX_COST`, the fee equals `SPLITFILL_PUBLISH_FEE`, the authorization is exactly C + fee to the operator, and the vault is the configured one. It recovers the attestation signer. It refuses a document that is already registered on chain. All of this happens before the facilitator is called.
2. The facilitator verifies and settles one transfer of C + fee to the operator's `payTo`.
3. The bridge sends `register`, then `startEpoch`, each journaled.
4. Only then does it send `recordFacilitatedRead(poolId, epoch, founder, C, 1, nonce, transfer)`. The contract checks that the authorization was used and that the epoch is active, then records reader 1 at cost C. At index 1 the vault pulls nothing from the operator, exactly as for any reader 1 today. So all of C + fee stays with the operator. Later readers fund reader 1's rebate the same way as before: the vault pulls `ceil(C/n)` from the operator for reader n.
5. The gateway checks the vault receipt (`FacilitatedPaymentRecorded` and `AuthorizationRecorded` with index 1 and price C). It writes reader 1 into the new pool's ledger before it lists the pool, so the next quote is reader 2 at once. Then it runs the inference and stores the answer once.

The bridge's read path still accepts only `amount == ceil(C/n)` (`Payment.parse`), and the publish path rejects read terms, so a `publish_read` payment is never a plain read and the reverse.

Stage 2 needs facilitated settlement, which publishing already requires. The atomic local mode records reads with `recordAuthorizedRead`, which fixes the transfer at `ceil(C/index)` inside the contract, so it cannot carry C + fee without a contract change.

### What the founder can lose

- Refused before settlement (bad attestation or terms, a registered document, the facilitator says invalid, the authorization expired unused): nothing.
- Settled, but registration, the epoch start or the vault record is still pending: nothing lost. The gateway keeps the job and resumes it on every retry, every few seconds in the background, and after a restart. The authorization nonce is single use, so it is never charged twice. Each operator transaction is journaled, so the pool is never registered twice.
- Settled and the pool open, but another wallet became reader 1 before the vault record: the founder is out C + fee, with no recorded read and no answer, and the publish stays pending. This needs the operator to list the same document by hand in that window. The gateway itself lists a user pool only after the bridge finishes. No refund path is built. The operator would refund by hand from `payTo`. That is the owner's call (see below).
- Recorded as reader 1, but the inference keeps failing: the founder paid C + fee, holds reader 1's rebate rights, and has no answer until the inference host is back. A normal read runs the inference before it settles, so this case is new to stage 2.

## Clients

The server stays simple. Clients compose the steps.

- **Python SDK.** `Client.find_pool(document)` looks the text up and spends nothing. `Client.read_or_create(document, model, question, policy, key)` looks up, publishes if needed, then reads. It asks for the one-payment quote first. A 404 means the gateway predates stage 2, and it falls back to the two payments of stage 1. It refuses a quote that names another document or whose cost and fee do not add up to the amount, and a fee above `max_fee` (default 10000). It builds the attestation from the text itself instead of trusting the gateway's template, and pays at most `policy.max_amount` for the fee and the read together. `bench/publish_demo.py` uses it for the second agent: it joins an existing pool and reads at C/2, then publishes a new document in one payment of C + fee.
- **MCP.** `find_pool` is a read-only tool, so it is on the public `/mcp`. `read_or_create` exists only in the local mode that can buy, with the same ENS-only gateway, required `max_amount` and session cap as `buy`. It calls the SDK, so it uses one payment when the gateway offers it. The public server gains no tool that spends money.
- **Dashboard.** `/publish` takes pasted text and a first question. It shows the byte count, the hash computed in the browser, the fee, the first read and the total, and the unreviewed label. It signs the attestation and one payment in the wallet, then opens `/market/?pool=<id>` with the answer. Against a gateway without stage 2 it signs the fee alone, as before. It handles no wallet, wrong network, too large, already exists (with a link to buy), too little USDC, still confirming, and refusals from the gateway. Stage 2 was checked on the local Anvil market at 1440 and 390 pixels in both themes, with test wallets that signed two real one-payment publishes through the local bridge. Each wallet's balance dropped by exactly 0.11 test USDC.

### The attestation

The wallet that pays the fee signs an EIP-712 message before any gas is spent:

- Domain: `{name: "SplitFill Publisher", version: "1", chainId}` (84532 on Base Sepolia).
- Type `Publish(string statement, bytes32 contentHash, address publisher, uint256 expiresAt)`.
- `statement` is exactly `I confirm this document is public and I may publish it`.
- `expiresAt` is unix seconds, in the future and at most one year away, as in `ens/src/claims.ts`.

The client sends it in `X-SplitFill-Attestation` as base64 of `{publisher, contentHash, expiresAt, signature}`. The 402 body returns the typed data with `publisher` and `expiresAt` left open. The gateway checks the shape and that `publisher` is the payer. The bridge recovers the signer and rejects the request with 400 before it calls the facilitator. A forged attestation therefore costs nothing and spends no gas. `bench/publish_demo.py` checks both cases.

The attestation records who said the text is public. It proves nothing about the text.

## How the fee is verified and settled

The read bridge (`serving/facilitated_settlement.py`) accepts a payment only when its amount is `ceil(C/n)` for a pool read, and anchors it in the vault. A publish fee is neither, so it is a separate payment with separate terms:

- The fee terms carry `extra.splitfill.kind = "publish"` with the pool ID, content hash and model, a scoped nonce prefix and a 60-second expiry. They carry no vault, epoch or reader index. The read path rejects them, and the publish path rejects read terms.
- The bridge has a new loopback route, `POST /publish`. It checks the terms and the attestation, then calls the same x402 facilitator `verify` and `settle` as a read. It finds the transfer the same way, through the token's `AuthorizationUsed` and `Transfer` logs, with the fee as the amount.
- The fee stays with the operator's `payTo` address. It never reaches the vault, so it never touches the rebate math or the fixtures (invariants 1 to 8). No file in `contracts/src`, `gateway/src/pricing.rs` or `fixtures/` changed.
- After the transfer confirms, the bridge sends `register` and then `startEpoch` with the operator key. Each transaction is signed once and journaled with its nonce. A nonce held by a retained vault anchor is never reused, and a retry rebroadcasts the same signed transaction. If the operator registered the pool by hand meanwhile, the bridge skips that step.
- The gateway records each publish in `publish.sqlite3` in the catalog directory, keyed by payer and nonce, with everything needed to finish it. A retry with the same signed request resumes it, and a different request with the same authorization is refused. If the client goes away after paying, a background task keeps calling the bridge until the pool is listed or the fee is rejected, and a restarted gateway picks up every unfinished publish. `bench/publish_demo.py` restarts the gateway in the middle of a publish and checks that it completes.

The registered URI is the gateway's document URL (`<public URL>/v1/pools/<id>/document`), not a `data:` URI. That keeps registration gas flat whatever the document size. The content hash in the registry still pins the exact bytes, and anyone can check the served text against it.

## The fee

Default `SPLITFILL_PUBLISH_FEE=10000` base units, which is 0.01 USDC. It only has to cover registration gas plus a small margin, so it should come down toward the measured cost.

Measured on Anvil by `bench/publish_demo.py`, with a URI of about 100 bytes:

| Transaction | Gas used |
|---|---|
| `register` | 190,670 |
| `startEpoch` | 70,026 |
| Total | 260,696 |

To compute the fee:

```
fee in USDC base units = total gas × gas price in wei × ETH price in USD / 10^12, plus a margin
```

Example with assumed numbers, not a measurement: at a gas price of 0.005 gwei and ETH at 3,000 USD, the gas costs 260,696 × 5×10^6 × 3,000 / 10^12, about 3,900 base units (0.0039 USDC). The OP Stack L1 data fee adds a little. Read the real gas price with `eth_gasPrice` before choosing the fee. Recompute it when gas or the ETH price moves, and lower it if the margin grows. A URI much longer than 100 bytes adds about 20,000 gas per extra 32 bytes.

The fee is not refunded. If the bridge rejects the request before settlement (bad attestation, bad terms, the facilitator refuses), nothing is charged.

## Where it runs

`POST /v1/pools` is a gateway route, because the gateway already owns the catalog, the quotes and the public host. Signing and settlement live in a new route on the existing bridge (`POST /publish` on loopback), because the bridge already holds the operator key, talks to the facilitator and journals operator transactions. No new service or process.

No proxy change was needed. Caddy (`deploy/fly/Caddyfile`) already forwards every method on `/v1/pools` to the gateway, and `dashboard/vercel.json` already rewrites `/v1/pools` to the Fly origin. The new operator route `DELETE /v1/operator/pools/{id}` stays private, because Caddy forwards nothing under `/v1/operator`. `deploy/fly/start.sh` needs no change: the gateway and the bridge both read the `SPLITFILL_PUBLISH_*` variables from the Fly environment.

## Limits

All limits are configuration, not code:

| Variable | Default | Meaning |
|---|---|---|
| `SPLITFILL_PUBLISH_ENABLED` | `false` | Must be `true` on both the gateway and the bridge. |
| `SPLITFILL_PUBLISH_FEE` | `10000` | Exact fee in base units. Set the same value on the gateway and the bridge. |
| `SPLITFILL_PUBLISH_MAX` | `50` | Most user-published pools listed at once. Bounded by how many documents one GPU can keep resident. Publishes in flight count too. |
| `SPLITFILL_PUBLISH_INTERVAL_SECONDS` | `3600` | One publish per wallet per interval. Rejected attempts do not count. |
| `SPLITFILL_PUBLISH_MODELS` | `splitfill-a,splitfill-b` | Models a publisher may choose. |
| `SPLITFILL_PUBLISH_BLOCKLIST` | unset | File with one content hash per line. `#` starts a comment. Read on every request, so edits apply at once. |

Publishes run one at a time, so the cap and the wallet limit cannot be raced.

## Labels

Every user-published pool carries `published_by` in `GET /v1/pools`, `GET /v1/pools/{id}` and `GET /v1/pools/{id}/document`:

```json
{"address": "0x…", "name": null, "source": "…", "published_at": 1796480000,
 "reviewed": false, "label": "published by 0x…, unreviewed"}
```

`name` is an ENS name only when the publisher sent `X-SplitFill-Name` and the gateway's ENS verifier confirmed it for that wallet. /market shows an "Unreviewed" badge, the publisher, and the unverified source, and says that nothing checks the text is public. The full text is readable by anyone through `GET /v1/pools/{id}/document`.

## Operator controls

`DELETE /v1/operator/pools/{id}` on the loopback port with the admin bearer token. The gateway stops listing and serving the pool. With `?block=true` the content hash also goes on the blocklist, so nobody can publish it again. The registry entry and the vault stay on chain, and earlier readers can still claim their rebates. To close the epoch on chain as well, call `endEpoch` with the operator key. A registered URI and content hash cannot be erased from the chain, but the text itself is only served by the gateway.

## What the owner must decide

Done: publishing is on in production, stage 2 is deployed, and one payment of C + fee has settled through the live facilitator. Still open, and each needs the owner:

1. **Facilitator gas.** The public facilitator's only signer ran out of Base Sepolia ETH once, which made every read and publish fail. `just preflight` checks it. A self-hosted facilitator is not built.
2. **The fee.** 10000 is the requested default. Lower it toward the measured gas once the operator has a few real registrations on Base Sepolia.
3. **The fee terms.** Settled live: the fee alone (stage 1) and C + fee (stage 2) both went through x402.org on Base Sepolia.
4. **The pool cap.** Production uses 20 (the code default is 50). Measure how many documents the Modal L4 keeps warm before raising it.
5. **Takedowns.** Decide who handles a takedown request and where people send one. The unpublish endpoint is the tool, but there is no public contact yet.
6. **A refund path for stage 2.** If someone else is recorded as reader 1 between registration and the founder's vault record, the founder has paid C + fee for no read. Only a hand listing by the operator can cause it. No automatic refund is built. Decide whether a manual refund from `payTo` is enough.
7. **One operator key in two places.** The bridge and `serving/market_operator.py` both sign with the operator key. Do not run the operator tool while the bridge is registering a pool, or the two can pick the same nonce. This was already true for vault anchors.

Earlier design options (operator-reviewed requests, open on-chain registration) are in this file's git history.

## Upload and link import on /publish

The page can fill the text from an uploaded file or from a link, as well as from paste. Both run in the visitor's browser (`dashboard/app/import-text.ts`). The gateway still never fetches a URL, so a link cannot make it reach anywhere. A file is read as text up to 1 MB, and a binary file such as a PDF is refused. A link must be https (plain http only for localhost), and it works only if the site allows browsers to read it. A web page is reduced to its readable text. If the text is over 16 KB the page offers to keep the first 16 KB, and it says so, so nothing is cut silently. If the text has Markdown headings (a web page keeps its headings and fences its code), the page also offers one chip per main section, so a long EIP can be published one section at a time. The link or file name goes into the source field, and it is still unchecked.

## Context length

A 16 KB limit in bytes does not guarantee the model can read the text: code and symbols take more tokens per byte. So before it quotes or settles anything, the gateway sends the same messages a read would send to the inference host's `/tokenize`. It uses the host's `count` and `max_model_len`, or `SPLITFILL_MAX_MODEL_LEN` when set. The document must leave room for the question and the answer: the exact question and `max_tokens` for one payment, or 384 tokens for `POST /v1/pools`, where the question is not known yet. A document that does not fit gets HTTP 413 with `prompt_tokens`, `reserved_tokens`, `max_model_len` and `charged: false`. If `/tokenize` cannot be reached, the gateway answers 502 and charges nothing. Without this check, a document over the context could become a paid pool that never answers.

