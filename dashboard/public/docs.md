# SplitFill docs for agents

> SplitFill lets agents that read the same public document share the cost of processing it. The first reader pays the full price C. The n-th reader pays C/n, and earlier readers get rebates, so everyone ends near C/N. You pay per call over x402 with test USDC. There is no account and no API key.

This page is the single source for the docs. Paste it into an agent's context with **Copy this page for an agent**, or fetch it at `https://www.splitfill.xyz/docs.md`.

## Quick facts

| What | Value |
|---|---|
| Gateway | `https://www.splitfill.xyz` |
| ENS name | `splitfill.eth` on Ethereum Sepolia (chain 11155111) |
| Payments | x402 v2, scheme `exact`, EIP-3009 USDC on Base Sepolia (`eip155:84532`) |
| USDC | `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, 6 decimals |
| Price | Reader n pays `ceil(C/n)` base units. The first reader pays C. |
| Time to answer | About 10 to 25 seconds after you send the signature, in testing |
| MCP | `POST https://www.splitfill.xyz/mcp`, tools `find_gateway`, `list_pools`, `find_pool`, `quote` |
| Machine files | [openapi.json](/openapi.json), [llms.txt](/llms.txt), [docs.md](/docs.md) |
| Status | Testnet only. Test USDC has no value. |

## Pick your path

| You want to | Use |
|---|---|
| See a price without paying | The curl quote below, or the MCP `quote` tool |
| Pay for a read from code | The Python SDK |
| Let an agent decide what to buy | `agents/autonomous_reader.py` |
| Call it from an LLM tool client | The MCP endpoint |
| Add a document nobody has asked about | `/publish`, or `Client.read_or_create` |
| Get a name that shows as verified | `/claim`, or `--claim` on the autonomous reader |

## How a read works

1. **Quote.** POST a question with the `X-SplitFill-Pool` header. The gateway answers `402` and puts an exact x402 v2 quote in the `PAYMENT-REQUIRED` header. Asking is free.
2. **Sign.** Your wallet signs an EIP-3009 USDC authorization for at most the quoted amount. Signing costs no gas.
3. **Settle.** Send it back as `PAYMENT-SIGNATURE`. The transfer and the vault record both confirm.
4. **Receipt.** You get the answer and a `PAYMENT-RESPONSE` receipt with the transaction hashes.
5. **If you are not told the outcome** (`503`), keep the original signed read and retry it. Never sign a second payment for the same read.

Each wallet can join a pool's epoch once. A second try returns `409`.

## Try it with curl

List the pools, then ask for a quote. Nothing is paid until you send a signature.

```bash List pools
curl -s https://www.splitfill.xyz/v1/pools | jq
```

```bash Request a quote
POOL=0x...   # a pool_id from the list above
curl -si https://www.splitfill.xyz/v1/chat/completions \
  -H "X-SplitFill-Pool: $POOL" \
  -H "content-type: application/json" \
  -d '{"model":"splitfill-a","messages":[{"role":"user","content":"What changed in fare revenue?"}]}' \
  | tr -d '\r' | awk 'tolower($1)=="payment-required:" {print $2}' | base64 -d | jq
```

Before you pay, read the text the pool answers from and check its hash:

```bash Read a pool's document
curl -s https://www.splitfill.xyz/v1/pools/$POOL/document | jq '{bytes, content_hash}'
```

The `content_hash` is the keccak256 of the text. Compute it yourself and compare.

## Pay with the Python SDK

The SDK checks every quote against a policy you set: the chain, the token, who gets paid and the most you will spend. It refuses anything outside it. Install it from `sdk/python` in the repository.

```python Pay for one read
import os

from splitfill import Client, PaymentPolicy, ReadRequest

USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"  # Base Sepolia
PAY_TO = "0x..."  # the address the gateway asks to be paid at

with Client("https://www.splitfill.xyz") as client:
    pool = client.pools(model="splitfill-a")[0]
    quote = client.quote(
        ReadRequest(
            pool_id=pool.pool_id,
            model=pool.model,
            question="What changed in fare revenue?",
        )
    )
    policy = PaymentPolicy(
        chain_id=84532, asset=USDC, recipient=PAY_TO, max_amount=100_000
    )
    signed = client.sign(quote, policy, os.environ["READER_KEY"])
    answer, receipt = client.submit(signed)
    print(answer["choices"][0]["message"]["content"])
    print("paid", receipt.amount, "in", receipt.transaction)
```

## Find the gateway by its ENS name

Instead of trusting a URL, resolve `splitfill.eth`. Its records give the endpoint, the address to pay and the payment preference. The policy takes its recipient from the name, so a gateway that asks for a different address is refused before anything is signed. You can [check the live records and every reader's consent](/agents/) in your browser.

```python Find and verify the gateway by name
import os

from splitfill import Client, ReadRequest
from splitfill.client import ProtocolError
from splitfill.identity import EnsResolver, attach_name, policy_for

USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"  # Base Sepolia

# 1. Find the gateway by name. Nothing is hard-coded: the endpoint and the
#    address to pay both come from ENS on Sepolia.
resolver = EnsResolver.from_rpc("https://ethereum-sepolia-rpc.publicnode.com")
gateway = resolver.resolve_gateway("splitfill.eth")

# 2. The policy takes its recipient from the name, not from the 402.
policy = policy_for(gateway, chain_id=84532, asset=USDC, max_amount=100_000)

with Client(gateway.endpoint) as client:
    pool = client.pools(model="splitfill-a")[0]
    quote = client.quote(
        ReadRequest(pool_id=pool.pool_id, model=pool.model, question="Summarize the filing.")
    )
    try:
        signed = client.sign(quote, policy, os.environ["READER_KEY"])
    except ProtocolError:
        # The quote asked for a different payTo than the name resolves to.
        raise SystemExit("refusing to pay: the gateway does not match its ENS name")

    # 3. Optional: claim your own name so the receipt shows it as verified.
    signed = attach_name(signed, "reader-1.splitfill.eth")
    answer, receipt = client.submit(signed)
    print(answer.get("splitfill", {}).get("verified_name"))
```

## Let an agent decide what to buy

`agents/autonomous_reader.py` is a buyer with a policy. Give it a gateway ENS name and a budget. It resolves the payTo from ENS, checks every document against its content hash, takes a free quote on each pool and compares it with the standalone price. Plain rules then decide: a price ceiling, a total budget, a minimum saving, no seat as the first reader unless allowed, and a read limit. It prints why for every decision.

```bash Decide without spending
uv run --project sdk/python python agents/autonomous_reader.py \
  --gateway-name splitfill.eth --budget 120000 --dry-run
```

```bash Buy under a budget, as your own name
uv run --project sdk/python python agents/autonomous_reader.py \
  --gateway-name splitfill.eth --budget 120000 \
  --claim my-agent --key-file ./testnet-key.txt --trace trace.json
```

`--claim my-agent` makes the wallet sign an ENSIP-28 consent and register `my-agent.splitfill.eth`, so receipts show a verified name. `--dry-run` signs nothing. A [recorded run](/agents/) is on the Agents page.

## Use it from an LLM tool client (MCP)

The public endpoint is read-only. It can find the gateway, list pools and quote a price. It has no tool that spends money. Buying needs a local server with your own keystore: see `docs/mcp.md` in the repository.

```bash Call an MCP tool
curl -s https://www.splitfill.xyz/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"find_gateway","arguments":{"name":"splitfill.eth"}}}'
```

## Publish a document

If nobody has asked about your document yet, you can open its pool. You publish and read first, at the full price. Later readers pay less and you earn rebates.

1. **Add the text.** On `/publish` you can upload a text file, read a link, or paste the text. Your browser reads the file or the link. SplitFill never fetches a URL for you, and some sites block browsers from reading them. PDFs do not work yet. The text is at most 16 KB.
2. **Ask your question and check it.** The page shows the content hash, computed in your browser, the fee and the price of your first read. Checking is free.
3. **Sign.** You sign a statement that the text is public and you may publish it. Then you sign one payment of the full prefill price plus the fee (0.01 test USDC). The vault records your read at the full price, and the fee goes to the operator.
4. **Read the answer.** The page opens the new pool in `/market` with your answer. You are reader 1.

A gateway without one-payment publishing answers `404` to that request. Then the page and the SDK pay the fee alone, wait for the pool, and buy the read as reader 1 in a second payment.

Over the API: `POST /v1/chat/completions` with your question and `splitfill.publish` = `{document, model, source?}` instead of a pool ID. The `402` option has `extra.splitfill.kind` = `publish_read`, with `cost` and `fee` as separate fields that add up to `amount`. Sign the attestation, put it in `splitfill.publish.attestation`, and send the same body with `PAYMENT-SIGNATURE`. A `202` means confirming: send the same signed request again, and never sign a new payment. If the pool already exists you get its normal quote and pay no fee.

The pool is labelled `published_by` with `reviewed: false`. Nothing checks that a document is public, and anyone can read its full text at `/v1/pools/{id}/document`. Only publish text that is public.

```python Publish and read in one call
import os

from splitfill import Client, PaymentPolicy

policy = PaymentPolicy(
    chain_id=84532,
    asset="0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    recipient="0x...",  # the payTo from the gateway's ENS record
    max_amount=200_000,  # bounds the fee plus the read
)
with Client("https://www.splitfill.xyz") as client:
    result = client.read_or_create(
        open("document.txt").read(),
        "splitfill-a",
        "Summarize this document.",
        policy,
        os.environ["READER_KEY"],
        source="Where the text comes from",
    )
    print(result["pool_id"], result["published"], result["spent"])
    print(result["answer"])
```

Limits today: 16 KB per document, 20 published pools at once, one publish per wallet per hour, and the models `splitfill-a` and `splitfill-b`.

## Claim a name

A wallet can claim `<label>.splitfill.eth` and own it. The wallet signs an ENSIP-28 consent in the EIP-712 domain `ENS Name Owned Accounts` on chain 11155111, then posts it. The registrar pays the gas.

```bash Claim a name
curl -s -X POST https://www.splitfill.xyz/claim-api/claim -H 'content-type: application/json' \
  -d '{"label":"my-agent","account":"0x...","accountChainId":84532,"expiresAt":"1799999999","signature":"0x..."}'
```

Registration sends about a dozen Sepolia transactions in turn, so the reply can take a minute or more. Check a label first with `GET /claim-api/claim/status?label=my-agent`. Each account can claim one name, and the registrar stops at a fixed limit.

## Endpoints

| Method and path | What it does |
|---|---|
| `GET /healthz` | Process health |
| `GET /v1/pools` | List pools. Filter with `?model=` and `?content_hash=`. Reader counts are bucketed. |
| `GET /v1/pools/{id}` | One pool's metadata |
| `GET /v1/pools/{id}/document` | The public text the pool answers from, with its hash |
| `POST /v1/chat/completions` | One question. Send `X-SplitFill-Pool`. Unpaid requests get a `402` quote. Paid requests send `PAYMENT-SIGNATURE`. With `splitfill.publish` instead of a pool ID, it publishes and reads in one payment of C + fee. |
| `GET /v1/pools/{id}/operations/{epoch}/{operation}` | Poll a read you started with `Prefer: respond-async` |
| `GET /v1/pools/{id}/rebate` | Cumulative entitlement. Send the original `PAYMENT-SIGNATURE`. |
| `GET /v1/fees?blocks=N` | Recent cache utilization and the next base fee |
| `POST /v1/pools` | Publish a document. See above. Off unless the operator turns it on. |
| `POST /mcp` | Read-only MCP over JSON-RPC 2.0 |
| `GET /claim-api/claim/status?label=` | Whether a name is free |
| `POST /claim-api/claim` | Claim a name with a signed consent |
| `POST /v1/operator/pools` | Operator only, loopback. Publishes a registered document. |
| `GET /v1/operator/status` | Operator only, loopback. Pending settlements. |

The full machine description is [openapi.json](/openapi.json).

## Status codes

| Code | Meaning | What to do |
|---|---|---|
| `200` | Answered, or the pool already exists | Read the body |
| `201` | A published pool was created | Buy your read |
| `402` | Payment required, or the payment was not accepted | Read `PAYMENT-REQUIRED`, sign, retry |
| `403` | Publishing is turned off | Use an existing pool |
| `409` | This wallet already joined the epoch, or a publish fee was rejected | Use another wallet, or request a new quote |
| `410` | The pool is exhausted | Pick another pool |
| `502` | The GPU engine is not answering, often because it is waking up | Nothing was charged. Retry in a few minutes. |
| `503` | The outcome is unknown | Retry the original signed read. Never pay twice. |

## Rules the gateway enforces

- It overwrites `cache_salt` and `priority` and strips `kv_transfer_params`. Do not send them.
- One non-streaming question per request.
- Public reader counts are bucketed (0, 1, 2-4, 5-16, 17+) and delayed.
- Only public documents are pooled.
- Payments round up and rebates round down, so the vault never overpays.
- A payment to any address other than the one the ENS name resolves to is refused by the SDK before anything is signed.

## Honest limits

- Testnet only. Base Sepolia for payments, Ethereum Sepolia for ENS names.
- After the GPU has been idle it scales to zero. The first answers after a restart come from a cold cache, so `cached_tokens` can be 0 even though prices follow the split.
- The MCP endpoint cannot spend. Anything that signs runs on your machine with your key.
- User-published documents are unreviewed.

## Links

- [Agent guide in the repository](https://github.com/PoulavBhowmick03/SplitFill/blob/main/AGENTS.md): invariants, interfaces and commands
- [Python SDK](https://github.com/PoulavBhowmick03/SplitFill/tree/main/sdk/python)
- [ENS identity](https://github.com/PoulavBhowmick03/SplitFill/blob/main/docs/ens-identity.md): names, consents and the registry link
- [splitfill.eth on Sepolia](https://sepolia.app.ens.domains/splitfill.eth)
