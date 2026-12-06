# MCP server

`agents/splitfill_mcp.py` lets any MCP host find a SplitFill gateway by ENS name, list its pools, look up a document, quote a read, and buy one. It is plain JSON-RPC 2.0 with no extra dependency.

## Tools

| Tool | Needs a key | What it does |
|---|---|---|
| `find_gateway(name)` | no | Reads `agent-endpoint`, the address record, `payment-preference` and `agent-context` from the name. |
| `list_pools(gateway, model?)` | no | Lists pools. Reader counts are bucketed. |
| `find_pool(gateway, document, model?)` | no | Hashes the text locally and returns its pool, or null. Nothing is signed. |
| `find_pool(gateway, eip, section?, model?)` | no | Finds library pools of an EIP or ERC by number. A section matches an exact slug first, else any section whose name or slug contains it. With no match it returns every section to pick from. |
| `list_sections(gateway, eip, model?)` | no | Lists the library pools of one EIP or ERC in reading order, with pool IDs, status and source. See [eip-library.md](eip-library.md). |
| `quote(gateway, pool_id, model, question)` | no | Returns the n-th reader price. Nothing is signed. |
| `buy(gateway, pool_id, model, question, max_amount, agent_name?, cite?)` | yes | Pays one read. With `cite: true` the model quotes the lines it relied on, and the answer's `splitfill.quotes` says which of them the gateway found in the document. Absent unless buying is configured. |
| `read_or_create(gateway, document, model, question, max_amount, source?)` | yes | Looks the text up. If it has no pool, signs that the text is public and reads first at the full price C. When the gateway offers it, the fee and the read are one payment of C + fee, otherwise two. The fee is at most 10000 base units. Absent unless buying is configured. |

`buy` accepts only an ENS name. The SDK then pays only an option whose `payTo` equals the address the name resolves to, so a gateway that quotes another address is refused before anything is signed. `max_amount` is required on every call, and `SPLITFILL_MCP_SESSION_CAP` bounds the total. `read_or_create` follows the same rules, and its `max_amount` covers the fee and the read together. If the fee is paid but the read is then refused, the tool reports the published pool and counts the fee against the cap.

## Run it

Local, over stdio (this is the mode that can buy):

```
SPLITFILL_ENS_RPC_URL=<Sepolia RPC> \
SPLITFILL_BUYER_KEYSTORE=<keystore> SPLITFILL_BUYER_PASSWORD_FILE=<file> \
SPLITFILL_MCP_SESSION_CAP=100000 \
python agents/splitfill_mcp.py
```

Public, read only: `https://www.splitfill.xyz/mcp` (POST JSON-RPC). It sets no keystore, so it has no `buy` or `read_or_create` tool. No public tool spends money. `SPLITFILL_MCP_ALLOWED_GATEWAYS` limits the hosts it will contact, so it cannot be used as a proxy to loopback or other hosts.

## Publish it in ENS

The owner adds the endpoint to the name's `agent-context` record. The script reads the current record and merges, so the ERC-8004 link stays:

```
just ens-set-mcp https://www.splitfill.xyz           # dry run
SPLITFILL_SMOKE_KEY=0x<owner key> just ens-set-mcp https://www.splitfill.xyz --send
```

## Verified live (2026-12-05)

- `https://www.splitfill.xyz/mcp` answered `tools/list`, `find_gateway("splitfill.eth")`, `list_pools` and `quote` against the live gateway. A loopback gateway URL was refused by the host allowlist, and `buy` was absent.
- A local stdio server with a keystore and a 30000-unit session cap bought one read through `buy`: 20000 units paid, `verified_name: reader-5.splitfill.eth`, reader index 5, [payment tx 0xe5317050…666f](https://sepolia.basescan.org/tx/0xe5317050319a8679e1deb155c00a09b7a80c71198fcb4f4a3b857f376e48666f), [vault tx 0xe3b7d82c…65fa](https://sepolia.basescan.org/tx/0xe3b7d82ce201ac93c9d9de87701af10ff065a36a19508f584252bf9a1e6d65fa). A second `buy` for 20000 was refused: `max_amount 20000 exceeds the session cap (10000 left)`.
- The owner ran `just ens-set-mcp`. The name's `agent-context` record now carries `mcp: {url: https://www.splitfill.xyz/mcp, transport: http}` beside the ERC-8004 link, and `find_gateway("splitfill.eth")` returns it.
