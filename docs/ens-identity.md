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

**Resolved:** the readers are not record-only. Section 7 builds owned subnames: a UserRegistry under the parent, one `register()` per reader, each owned by its own wallet. `just ens-check` verifies it live on Sepolia.

## 6. Delegating one record to an agent (Enhanced Access Control)

A PermissionedResolver role is held on a resource. For a text key the resource is `keccak256(key)`, so `ROLE_SET_TEXT` on that resource lets one wallet write that key and no other. Plain `grantRoles` is disabled on resolvers and reverts. A scoped grant uses `grantSetterRoles(setter, account)`, where `setter` is calldata for the setter to authorize. Revoke with `revokeRoles(resource, role, account)`.

```
cd ens && pnpm delegate grant <resolver> <gatewayWallet> splitfill.readers > /tmp/grant.json
just ens-apply /tmp/grant.json            # dry run, then --send
```

Scope caveat from the docs: a scoped grant covers that key on every name the resolver instance serves. Scope to specific names by serving them from their own resolver instance. That is not built.

## 7. Owned subnames (the reader fleet as a subtree)

`ens/src/subnames.ts` builds the ENSv2 steps, using the Sepolia ENSv2 addresses from the ENS deployments page (ETHRegistry, VerifiableFactory, UserRegistryImpl):

1. Deploy a UserRegistry proxy for the parent through the VerifiableFactory. The address comes from the `ProxyDeployed` event. A predicted address is not used: the docs' formula did not reproduce an existing resolver's address, so it is unverified.
2. `ETHRegistry.setSubregistry(labelhash("splitfill"), registry)` attaches it.
3. `registry.register(label, owner, subregistry, resolver, roleBitmap, expiry)` once per reader, with the reader's own wallet as owner.
4. Prune: `unregister(labelhash)` plus blanking the reader's two ENSIP-28 records. Unregistering alone leaves the records on the shared resolver, which the parent's resolver would still serve.

## 8. ENSIP-25: link the name to an ERC-8004 registry entry

`ens/src/agent-registry.ts`. The registry is the ERC-8004 identity registry on Sepolia, `0x8004A818BFB912233c491871b3d84c89A494BD9e` (checked onchain: name "AgentIdentity", version 2.0.0). The agent card is carried as a `data:` URI, so it needs no hosting. It names the ENS name and the gateway endpoint. The name owner then sets the text record `agent-registration[<erc7930 registry>][<agentId>]` to `1`. A verifier starts from the registry entry, reads that record on the claimed name, and also checks that the entry's card names the same ENS name. The spec's own example key is a test vector.

## 9. One command for everything

`just ens-rehearse` forks Sepolia into a local Anvil node, impersonates the owner, and runs the whole flow on the fork only: gateway records, a reader fleet with signed ENSIP-28 consents, owned subnames, key-scoped delegation with one allowed and one rejected write, an ENSIP-25 link, verification of every reader through the real Universal Resolver, and a prune-and-regrow cycle. Needs `SPLITFILL_ENS_OWNER=<owner address>`. Nothing is sent to Sepolia.

`just ens-provision <Sepolia RPC>` runs the same flow on real Sepolia with a testnet key. It needs `SPLITFILL_SMOKE_KEY`, `SPLITFILL_GATEWAY_URL`, `SPLITFILL_PAY_TO` and `SPLITFILL_GATEWAY_WALLET`. It refuses to start without Sepolia ETH on the sender, skips the destructive prune demo, and keeps reader wallet keys in `ens/.fleet/keys.json` (gitignored). Set `SPLITFILL_AGENT_ID` to reuse an existing registry entry on a rerun.

Last fork run, 2026-12-05, against the live `splitfill.eth` resolver: 5 of 5 readers verified and owned by their own wallets, a stranger rejected, the delegated key write rejected before the grant and allowed after it, any other key still rejected, a pruned reader rejected and a regrown one verified, and the registry entry linked to the name while a different entry was not. The Python SDK read the same name and returned the endpoint, payTo, context and payment preference with nothing hard-coded.

## 10. The dashboard reads it live

The ENS card on the dashboard (`dashboard/app/ens.ts`, `ens-panel.tsx`) reads the name from Sepolia through the Universal Resolver when the page loads. It shows the pay-to address, endpoint, payment preference, the ENSIP-25 link, and every reader under `reader-1..12`, and it re-verifies each reader's ENSIP-28 consent in the browser with `verifyTypedData`. The registry entry is found from the `erc8004` field of the name's `agent-context` record, so no id is stored in the page. The only configuration is the RPC (`NEXT_PUBLIC_ENS_RPC_URL`, default a public Sepolia RPC) and the starting name (`NEXT_PUBLIC_ENS_NAME`, default `splitfill.eth`).

Checked in headless Chrome at desktop and 390px widths against a Sepolia fork carrying the rehearsed state: 5 of 6 readers verified, with the reader pruned in that run shown as not verified.

## 11. ENS-mode end to end

`SPLITFILL_ENS_OWNER=<owner address> just e2e-ens` runs the real gateway, the real `ens/` verifier and a local Anvil chain. The verifier reads a local fork of Sepolia where the owner has published one reader's ENSIP-28 consent for the local chain id. Four readers pay:

| Reader | Claim | Result |
|---|---|---|
| 1 | its own name, consent published | `verified_name` in the receipt |
| 2 | its own name, no consent | read settles, no `verified_name` |
| 3 | reader 1's name | read settles, no `verified_name` |
| 4 | no claim | read settles, no `verified_name` |

It forks only and sends nothing to Sepolia. It needs network access to a Sepolia RPC, so it is not part of `just check`.

## 12. Live on Sepolia

Provisioned on 2026-12-05 with `just ens-provision`. Re-check any time, read-only and with no key: `just ens-check`.

| What | Value |
|---|---|
| Name | `splitfill.eth` |
| Resolver | `0x565115931c575e3146002a2D0f7d2e1c77C85F09` |
| Pay-to (resolved address) | `0x3B661D4F06c11CA4319576B58161016F99DfcAe7` |
| Subregistry (readers) | `0xccbcd8246E5f404b716d409623e7fC26Cc9844ab` |
| ERC-8004 agent | `#11688` in `0x8004A818BFB912233c491871b3d84c89A494BD9e` |
| Readers | `reader-1` to `reader-5`, each owned by its own wallet, each with a valid ENSIP-28 consent |
| Delegation | gateway wallet may write the `splitfill.readers` text key and is rejected on `agent-endpoint[http]` |

The gateway is live at `https://www.splitfill.xyz` (the Vercel site, which forwards `/v1/*` to the Fly gateway). The on-chain `agent-endpoint[http]` record still holds the old `https://splitfill-market.vercel.app`, which returns 404, until the owner runs `just ens-set-endpoint https://www.splitfill.xyz --send`.

## 13. The agent script, tested offline

`agents/market_buy.py --gateway-name splitfill.eth` resolves the gateway by name, builds its payment policy from the resolved address, pays, and prints a report whose `splitfill.verified_name` is the name the gateway verified. `sdk/python/tests/test_agents_buy.py` runs it with a mock gateway and a stub resolver. If the quote asks for a different `payTo` than the name resolves to, the script raises before anything is signed, saved or sent. If it matches, the report carries the verified name.

## 14. Changing the endpoint record

The gateway's `agent-endpoint[http]` record must name the URL agents really call. `just ens-set-endpoint <https url>` simulates the change from the owner address. Add `--send` to send it, with `SPLITFILL_SMOKE_KEY` and `SPLITFILL_ENS_RPC_URL` set. It changes that one record only. `provision.ts gateway` rewrites `agent-context` too, which would drop the ERC-8004 link the dashboard reads from it, so do not use it for this.

## 15. Self-service subnames

Anyone with a wallet can claim `<label>.splitfill.eth` and own it. The wallet signs an ENSIP-28 consent in its own browser. A small service checks the signature and registers the name.

**Design.** A separate registrar wallet does the writing. It holds two narrow powers:
1. `ROLE_REGISTRAR` on the parent's UserRegistry (`0xccbc…44ab`), granted once by the owner with `grantRootRoles`.
2. Admin of its own fleet resolver, a PermissionedResolver it deploys itself. Claimed names point there.

The parent's records (pay-to, endpoint) live on a different resolver, where the registrar has no role. A compromised registrar can register names and write fleet records. It cannot change the pay-to address.

**Rehearsed on a Sepolia fork:** `SPLITFILL_ENS_OWNER=<owner> just ens-claim-rehearse` grants the role, deploys the fleet resolver, claims a name, runs the gateway's own `verifyClaim` on it (verified), shows another account is not verified, and shows `setAddress(splitfill.eth)` from the registrar reverts. It sends nothing to real Sepolia.

**Live since 2026-12-05.** The registrar `0x2d1C06d68b61121310EBc57b2E4E5582F3533Cb3` holds `ROLE_REGISTRAR` (granted by the owner), its fleet resolver is `0x858a55B5cF526B1909EE1C4B68662259077A3437`, and the service runs on Fly behind `/claim-api`. A mocked-wallet browser session claimed `web-reader.splitfill.eth` and `web-two.splitfill.eth` on real Ethereum Sepolia (about 60 seconds), the gateway's verifier accepts both, and a purchase from `/market` with `web-two.splitfill.eth` showed "Verified ENS identity" on the receipt (13 seconds). Those two names belong to test wallets we control, not to independent users. How it was set up:
1. Send a little Sepolia ETH to the registrar address.
2. The owner runs the one grant: `SPLITFILL_SMOKE_KEY=0x<owner key> just ens-grant-registrar <registrar address> --send`.

Then the registrar deploys the fleet resolver and the service starts with `SPLITFILL_REGISTRAR_KEY`, `SPLITFILL_CLAIM_REGISTRY`, `SPLITFILL_CLAIM_RESOLVER`, `SPLITFILL_CLAIM_PARENT` and `SPLITFILL_ENS_RPC_URL`. Limits: one name per account, 3 to 32 characters, a consent valid for at most one year, and `SPLITFILL_CLAIM_MAX` names in total.

MetaMask refuses to sign typed data whose domain chain differs from the wallet's chain. The consent's domain is Ethereum Sepolia, so the wallet must be on Sepolia while it signs the claim. Payments stay on Base Sepolia.
