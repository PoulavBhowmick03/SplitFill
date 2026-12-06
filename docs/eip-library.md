# EIP library

The operator publishes EIPs and ERCs itself, as a library of section pools. Readers then meet on one canonical copy of each section instead of each publishing a slightly different extraction. Both repositories are CC0, so the full text can be served.

## How a spec becomes pools

`serving/eip_library.py` reads local checkouts of https://github.com/ethereum/EIPs and https://github.com/ethereum/ERCs. It never fetches anything.

1. It parses the front matter (number, title, status) and skips the `Moved` stubs the EIPs repository keeps for ERCs.
2. It splits the body at its main headings, the shallowest level that appears at least twice. Fenced code is skipped, so a `#` comment is not a heading. This is the same rule as the section picker on `/publish`.
3. A section over the byte budget (default 16 KiB, the same as user publishing) splits at its next heading level. Small neighbours are then packed back together, so a long section becomes a few full pools, not many tiny ones. Text with no headings left splits by paragraphs, never inside a code block.
4. The `Copyright` section is the same CC0 waiver in every spec, so it gets no pool.
5. Each pool's document starts with a short header, then the section text:

```
EIP-7702: Set Code for EOAs
Section: Specification
Source: https://eips.ethereum.org/EIPS/eip-7702

## Specification
...
```

The pool ID comes from the exact text, as for every pool. An edited spec therefore gets new pools only for the sections that changed. The status is metadata, not part of the text, so a status change alone does not move a pool.

For EIP-7702, EIP-8141, ERC-20 and ERC-4337 this gives 36 pools, the largest 16,197 bytes.

## Running it

Plan only, with nothing sent:

```
uv run --project sdk/python --locked python -m serving.eip_library \
  --eips ../EIPs --ercs ../ERCs --numbers 7702,20 --manifest library.json
```

Publish (Anvil or Base Sepolia, operator keystore, loopback gateway, the same environment as `serving/market_operator.py`):

```
uv run --project sdk/python --locked python -m serving.eip_library \
  --eips ../EIPs --numbers 7702 --model splitfill-a --publish
```

`--publish` needs `--numbers`, so a whole repository is never registered by accident, and it refuses more than `--max-pools` (default 50) pools. Each pool costs one `register` and one `startEpoch` transaction. A repeat run is safe: a registered pool is not registered again, and the gateway returns the existing listing.

## What readers see

Every view of a library pool (`GET /v1/pools`, `GET /v1/pools/{id}`, `GET /v1/pools/{id}/document`) carries:

```json
"library": {
  "collection": "EIP", "number": 7702, "id": "EIP-7702",
  "title": "Set Code for EOAs", "section": "Specification", "slug": "specification",
  "source": "https://eips.ethereum.org/EIPS/eip-7702",
  "status": "Final", "version": "<commit>",
  "reviewed": true,
  "label": "EIP-7702 Set Code for EOAs, Specification, published by the operator"
}
```

The entry survives a gateway restart and an epoch rollover. `bench/market_demo.py` covers publish, labels and restart on Anvil.

## User publishes of a library spec

A user who publishes their own copy of a library spec would split its readers across pools. So before any quote or fee, `POST /v1/pools` and the one-payment `POST /v1/chat/completions` check whether the text names a library spec:

- the `source` is `https://eips.ethereum.org/EIPS/eip-N`, `https://ercs.ethereum.org/ERCS/erc-N`, a GitHub or raw link to `EIPS/eip-N.md` or `ERCS/erc-N.md` in the ethereum repositories, or a bare `EIP-N` or `ERC-N`, or
- the text starts with front matter that has `eip: N`.

If the gateway has library pools for N on the same model, it answers HTTP 409:

```json
{"status": "in_library", "library": {"id": "EIP-7702", "title": "...", "number": 7702},
 "sections": [{"pool_id": "0x...", "model": "splitfill-a", "section": "Specification",
               "slug": "specification", "source": "https://eips.ethereum.org/EIPS/eip-7702"}],
 "charged": false}
```

The exact library text itself is not redirected: it already is the pool. A publish that is already paid for is never redirected, so a retry still completes. The SDK raises `InLibrary` with `.sections`, the MCP `read_or_create` tool returns the sections with `spent: 0`, and `/publish` lists them as links into the market. `bench/publish_demo.py` covers both endpoints, front matter, the SDK, and a number with no library pools.

## Cited answers

Every paid answer carries `splitfill.citation`:

```json
"citation": {
  "pool_id": "0x...", "epoch": 1, "content_hash": "0x...",
  "document": "/v1/pools/0x.../document",
  "library": "EIP-7702", "title": "Set Code for EOAs", "section": "Specification",
  "source": "https://eips.ethereum.org/EIPS/eip-7702", "reviewed": true
}
```

A user pool cites its publisher's source label with `source_checked: false` and `reviewed: false`. An operator pool outside the library cites only the pool, epoch, hash and document path.

With `splitfill.cite: true` in the request (`ReadRequest(cite=True)` in the SDK), the gateway adds one sentence after the question asking the model to quote the lines it relied on as `> ` lines. The sentence comes after the document, so the cached prefix does not change.

The gateway then checks every quote in the answer, asked for or not: each `> ` line and each span in double quotes of 12 to 500 characters, at most 8. A quote is `found` when its words appear in the document in the same order, ignoring case, spacing, Markdown emphasis and code marks. The answer reports them as `splitfill.quotes: [{text, found}]` and `quotes_verified` (true only if all were found). A found quote proves the words are in the pool's document, not that the answer uses them correctly. The citation and the check are stored with the answer, so a replayed receipt returns them unchanged. A rollover keeps the library entry, so the next epoch cites the same source.

