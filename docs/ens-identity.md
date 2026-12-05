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

The payer sends only the `X-SplitFill-Name` header. The consent proof is not sent. It lives onchain, as [ENSIP-28](https://docs.ens.domains/ensip/28) defines it. The gateway takes the account from the verified x402 payment and the account chain from its configured network.

- `NoIdentity`: always `Ok(None)`.
- `HttpIdentity` calls the `ens/` TypeScript service when `SPLITFILL_ENS_VERIFIER_URL` is configured:

```
POST /verify
{ "name": "reader-1.splitfill.eth", "account": "0x...", "accountChainId": 84532 }
200 { "verified": true, "name": "reader-1.splitfill.eth" }
200 { "verified": false, "reason": "expired | bad_signature | not_owned | unresolved" }
400 malformed request
```

The service reads from the name's resolver:

1. `data(node, "accounts[<accountChainId>]")`: consecutive 32-byte address words. The account must be listed. Otherwise `not_owned`.
2. `data(node, "accounts[<accountChainId>][<lowercase 0x account>]")` = `abi.encode(uint256 expiresAt, bytes signature)`. Absent is `not_owned`. Zero expiry or empty signature is `bad_signature`. At or past expiry is `expired`. More than two years out is `bad_signature`.
3. The EIP-712 signature over `Consent(bytes32 node, uint256 accountChainId, address account, uint256 expiresAt)`, domain `{name: "ENS Name Owned Accounts", version: "1", chainId: <chain the name lives on>}`, no `verifyingContract`. An account with code is checked with ERC-1271, any other with ecrecover. Contract accounts need `SPLITFILL_ACCOUNT_RPC_URL_<chainId>` set. Without it only externally owned accounts verify.

A name resolving to the account is not consent, and does not verify. Failed checks return HTTP 200 with `verified: false`. HTTP 5xx or timeout maps to `IdentityError::Unavailable`, and the gateway proceeds without a verified name.

## 3. Publish a consent (name owner)

The listed account signs once with `splitfill.identity.sign_consent(name, key, ens_chain_id=..., account_chain_id=..., expires_at=...)`. The name owner writes the two records with `ens/src/provision.ts agent`, which prints calldata for `setData`. It overwrites `accounts[<chainId>]`, so a name with several accounts on one chain needs a combined listing.

`fixtures/ens/consent.json` holds a consent signed by the SDK. The TypeScript verifier accepts it and the SDK tests recover its signer, so the two stay in step. The spec's own type hash and Sepolia and mainnet domain separators are checked in `ens/test/verify.test.ts`.

## 4. Reads and writes

**Reads** go through the Universal Resolver, `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe` on mainnet and testnets, with `resolve(bytes dnsName, bytes profileCall) returns (bytes result, address resolver)`. It serves ENSv2 and legacy resolvers alike. The SDK (`EnsResolver`) and the `ens/` verifier use it and never read the old registry. Override with `SPLITFILL_ENS_UNIVERSAL_RESOLVER`. A name with no resolver is `unresolved`.

**Writes** go to the name's own resolver. Per the ENSv2 docs, a PermissionedResolver has no standalone getters and its setters take a DNS-encoded name (`setData(bytes,string,bytes)` is `0xeb4b73bb`, `setAddress(bytes,uint256,bytes)` is `0xb4436dde`). `ens/src/provision.ts` defaults to that style. Set `SPLITFILL_RESOLVER_STYLE=legacy` for a legacy resolver.

**Checked live on Sepolia (read-only):** `splitfill.eth` is not in the old registry. The Universal Resolver finds resolver `0x565115931c575e3146002a2D0f7d2e1c77C85F09`, which reports support for the name-based setters and ENSIP-10, and none of the legacy getters. Reads of its `addr` return the owner wallet. No gateway records are written yet.

`just ens-smoke` writes and reads back one record on a real Sepolia name. It needs `SPLITFILL_SMOKE_KEY`, `SPLITFILL_SMOKE_NAME` and `SPLITFILL_ENS_RPC_URL`, sends a transaction, and refuses any chain except Sepolia.

## 5. Provisioning runbook (Sepolia)

Each step simulates first. Nothing is sent unless you add `--send`, and that needs a testnet key in `SPLITFILL_SMOKE_KEY`.

```
export SPLITFILL_ENS_RPC_URL=<Sepolia RPC>
export SPLITFILL_ENS_OWNER=<address that owns the name>

# Gateway records (endpoint, payTo, payment preference, context)
cd ens && node --experimental-strip-types src/provision.ts gateway \
  <name> <resolver> <payTo> <endpoint> 84532 <usdc> "<context>" > /tmp/gateway-calls.json
just ens-apply /tmp/gateway-calls.json            # dry run
just ens-apply /tmp/gateway-calls.json --send     # real

# Reader fleet: reader-1..N as record-only subnames, each with its own consent
cd ens && pnpm fleet <name> <N> <resolver> 84532 .fleet/keys.json 30 > /tmp/fleet-calls.json
just ens-apply /tmp/fleet-calls.json
```

`<resolver>` is the contract the Universal Resolver reports for the name. `findResolver` in `ens/src/verify.ts` returns it. Reader wallet keys are written to `ens/.fleet/keys.json`, which is gitignored. They are testnet-only.

**Checked on Sepolia by simulation (nothing sent):** the owner wallet can write the gateway records, and can write records for subnames such as `reader-1.splitfill.eth` on the parent's resolver. The Universal Resolver already routes those subnames to that resolver. So record-only subnames resolve without registering them.

**Open question:** whether the ENS prize counts record-only subnames as "registered". Owned subnames (a subregistry attached to the parent, one `register()` per reader) would settle that. They are not built.

## 6. Delegating one record to an agent (Enhanced Access Control)

A PermissionedResolver role is held on a resource. For a text key the resource is `keccak256(key)`, so `ROLE_SET_TEXT` on that resource lets one wallet write that key and no other. Plain `grantRoles` is disabled on resolvers and reverts. A scoped grant uses `grantSetterRoles(setter, account)`, where `setter` is calldata for the setter to authorize. Revoke with `revokeRoles(resource, role, account)`.

```
cd ens && pnpm delegate grant <resolver> <gatewayWallet> splitfill.readers > /tmp/grant.json
just ens-apply /tmp/grant.json            # dry run, then --send
```

Scope caveat from the docs: a scoped grant covers that key on every name the resolver instance serves. Scope to specific names by serving them from their own resolver instance. That is not built.

## 7. Rehearsal on a fork

`SPLITFILL_ENS_OWNER=<owner address> just ens-rehearse` forks Sepolia into a local Anvil node, impersonates the owner, and runs the whole flow on the fork only: gateway records, a fleet of readers with signed ENSIP-28 consents, the key-scoped delegation with one allowed and one rejected write, and verification of every reader through the real Universal Resolver. Nothing is sent to Sepolia.

Result on 2026-12-05 against the live `splitfill.eth` resolver: 5 of 5 readers verified, the delegated write was rejected before the grant and allowed after it, any other key stayed rejected, and a stranger's claim was rejected. The Python SDK read the same state and returned the endpoint, payTo, context and payment preference with nothing hard-coded.

