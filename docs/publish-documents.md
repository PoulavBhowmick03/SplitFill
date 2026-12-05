# Publishing a public document

Status: built and tested on a local Anvil chain (`bench/publish_demo.py`, part of `just check`). Off by default. It is not turned on for the live gateway: that is the owner's decision (see [What the owner must decide](#what-the-owner-must-decide)).

## The idea

Publishing is a by-product of the first paid read, not a separate admin feature. Agents are the buyers. An agent that wants to ask about a public document does this:

1. Canonicalize the text (`splitfill.canonical_document`), hash it, and look for a pool with `GET /v1/pools?content_hash=<hash>`.
2. If the pool exists, buy as reader n and pay `ceil(C/n)`. This path is unchanged.
3. If there is no pool, publish it with `POST /v1/pools`, then read as reader 1 and pay the full prefill price C. The founder gets its own answer anyway, and earns rebates if others read later.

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

## Clients

The server stays simple. Clients compose the steps.

- **Python SDK.** `Client.find_pool(document)` looks the text up and spends nothing. `Client.read_or_create(document, model, question, policy, key)` looks up, publishes if needed, then reads. It refuses a quote that names another document, builds the attestation from the text itself instead of trusting the gateway's template, and pays at most `policy.max_amount` for the fee and the read together. `bench/publish_demo.py` uses it for the second agent: one call that finds an existing pool and reads at C/2, and one call that publishes a new document and reads at C.
- **MCP.** `find_pool` is a read-only tool, so it is on the public `/mcp`. `read_or_create` exists only in the local mode that can buy, with the same ENS-only gateway, required `max_amount` and session cap as `buy`. The public server gains no tool that spends money.
- **Dashboard.** `/publish` takes pasted text, shows the byte count, the hash computed in the browser, the fee and the unreviewed label, then signs the attestation and the fee in the wallet and opens `/market/?pool=<id>`. It handles no wallet, wrong network, too large, already exists (with a link to buy), too little USDC for the fee, still confirming, and refusals from the gateway. It was checked on the local Anvil market at 1440 and 390 pixels in both themes, with a test wallet that signed a real publish through the local bridge.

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

Each of these needs the owner, Fly access or funds, so none is done:

1. **Turn it on in production.** Set `SPLITFILL_PUBLISH_ENABLED=true` in `deploy/fly/fly.toml` (both children read it), choose a blocklist path on the volume, and `fly deploy`. Until then the live gateway answers 403.
2. **The fee.** 10000 is the requested default. Lower it toward the measured gas once the operator has a few real registrations on Base Sepolia.
3. **The x402.org facilitator and fee terms.** The local run uses a stand-in facilitator. The live one already settles reads that carry `extra.splitfill`, and the fee terms use the same shape, but no publish fee has been settled on Base Sepolia yet. Test one with a funded wallet before announcing the feature.
4. **The pool cap.** 50 is the requested default. Measure how many documents the Modal L4 keeps warm before raising it.
5. **Takedowns.** Decide who handles a takedown request and where people send one. The unpublish endpoint is the tool, but there is no public contact yet.
6. **One operator key in two places.** The bridge and `serving/market_operator.py` both sign with the operator key. Do not run the operator tool while the bridge is registering a pool, or the two can pick the same nonce. This was already true for vault anchors.

Earlier design options (operator-reviewed requests, open on-chain registration) are in this file's git history.

## Upload and link import on /publish

The page can fill the text from an uploaded file or from a link, as well as from paste. Both run in the visitor's browser (`dashboard/app/import-text.ts`). The gateway still never fetches a URL, so a link cannot make it reach anywhere. A file is read as text up to 1 MB, and a binary file such as a PDF is refused. A link must be https (plain http only for localhost), and it works only if the site allows browsers to read it. A web page is reduced to its readable text. If the text is over 16 KB the page offers to keep the first 16 KB, and it says so, so nothing is cut silently. The link or file name goes into the source field, and it is still unchecked.

