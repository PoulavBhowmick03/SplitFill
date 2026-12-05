# MCP server

`agents/splitfill_mcp.py` lets any MCP host find a SplitFill gateway by ENS name, list its pools, quote a read, and buy one. It is plain JSON-RPC 2.0 with no extra dependency.

## Tools

| Tool | Needs a key | What it does |
|---|---|---|
| `find_gateway(name)` | no | Reads `agent-endpoint`, the address record, `payment-preference` and `agent-context` from the name. |
| `list_pools(gateway, model?)` | no | Lists pools. Reader counts are bucketed. |
| `quote(gateway, pool_id, model, question)` | no | Returns the n-th reader price. Nothing is signed. |
| `buy(gateway, pool_id, model, question, max_amount, agent_name?)` | yes | Pays one read. Absent unless buying is configured. |

`buy` accepts only an ENS name. The SDK then pays only an option whose `payTo` equals the address the name resolves to, so a gateway that quotes another address is refused before anything is signed. `max_amount` is required on every call, and `SPLITFILL_MCP_SESSION_CAP` bounds the total.

## Run it

Local, over stdio (this is the mode that can buy):

```
SPLITFILL_ENS_RPC_URL=<Sepolia RPC> \
SPLITFILL_BUYER_KEYSTORE=<keystore> SPLITFILL_BUYER_PASSWORD_FILE=<file> \
SPLITFILL_MCP_SESSION_CAP=100000 \
python agents/splitfill_mcp.py
```

Public, read only: `https://www.splitfill.xyz/mcp` (POST JSON-RPC). It sets no keystore, so it has no `buy` tool. `SPLITFILL_MCP_ALLOWED_GATEWAYS` limits the hosts it will contact, so it cannot be used as a proxy to loopback or other hosts.

## Publish it in ENS

The owner adds the endpoint to the name's `agent-context` record. The script reads the current record and merges, so the ERC-8004 link stays:

```
just ens-set-mcp https://www.splitfill.xyz           # dry run
SPLITFILL_SMOKE_KEY=0x<owner key> just ens-set-mcp https://www.splitfill.xyz --send
```
