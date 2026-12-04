# ENS identity interface

ENS is optional. Dev mode uses static values from env. Demo mode uses ENS.
Rust never links ENS code. Both modes sit behind two functions.

## 1. Resolve a gateway (SDK, Python)

`splitfill.identity.Resolver.resolve_gateway(name) -> GatewayRecord(name, endpoint, pay_to, context, payment_preferences)`

- `StaticResolver`: from `SPLITFILL_GATEWAY_URL` and `SPLITFILL_PAY_TO`.
- `EnsResolver`: reads ENSIP-26 (`agent-endpoint[http]`, `agent-endpoint`, `agent-context`), `addr(node)`, and ENSIP-24 `data(node, "payment-preference")` (ENSIP-31 ERC-7930 v1 entries) via `web3.py`.
- `policy_for(record, ...)` sets `PaymentPolicy.recipient` to the resolved address.
- `Client.sign` pays only a 402 option whose `payTo` equals that recipient. A different `payTo` raises `ProtocolError`.

## 2. Verify a payer's name (gateway, Rust)

`gateway::identity::AgentIdentity::verify(&NameClaim) -> Result<Option<String>, IdentityError>`

- `NoIdentity`: always `Ok(None)`.
- `HttpIdentity` calls the `ens/` TypeScript service when `SPLITFILL_ENS_VERIFIER_URL` is configured:

```
POST /verify
{ "name": "reader-1.splitfill.eth", "account": "0x...", "proof": "<JSON or ABI-encoded ENSIP-28 consent>" }
200 { "verified": true, "name": "reader-1.splitfill.eth" }
200 { "verified": false, "reason": "expired | bad_signature | not_owned | unresolved" }
```

The `ens/` service verifies the EIP-712 `ENSIP28Consent(bytes32 node,address account,uint256 chainId,uint64 expiresAt)` signature under domain `("SplitFill ENS Consent", "1", chainId)` and checks that the ENS name resolves to `account` or lists it under ENSIP-24 owned-account keys (`accounts[<erc7930Chain>][<account>]` / `account[<erc7930Chain>][0]`). Failed checks return HTTP 200 with `verified: false`. HTTP 5xx or timeout maps to `IdentityError::Unavailable`, and the gateway proceeds without a verified name.
