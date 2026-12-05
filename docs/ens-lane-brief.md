# ENS lane brief

For the person and agent who own the ENS work. Read `PLAN.md` (ENS lane, E-01 to E-10) and `docs/ens-identity.md` first.

## Goal
Make ENS load-bearing: the SDK finds the gateway by name and refuses to pay if `payTo` differs from the resolved address; the gateway and dashboard show a payer's name as verified from its own signed ENSIP-28 consent; the reader fleet is a subtree of owned subnames; one text key is delegated to the gateway wallet; the name links to an ERC-8004 registry entry (ENSIP-25). Prize rules: names registered and resolving on Sepolia or mainnet, no hard-coded values, a live demo link. A video alone does not qualify.

## State
`splitfill.eth` is registered and fully provisioned on Sepolia (see `docs/ens-identity.md` section 12). `just ens-check` verifies it read-only. What is left: the live gateway behind the endpoint record, and the video.

## Your order
1. `SPLITFILL_ENS_OWNER=<owner address> just ens-rehearse`. No key, no real transaction. It must print PASSED.
2. Fund the owner wallet with Sepolia ETH from a faucet.
3. Set `SPLITFILL_SMOKE_KEY` (a testnet key), `SPLITFILL_GATEWAY_URL`, `SPLITFILL_PAY_TO` and `SPLITFILL_GATEWAY_WALLET`, then `just ens-provision <Sepolia RPC>`. This sends real transactions.
4. Open the dashboard ENS card and check it reads the same state live.

## Rules
- Testnet keys only. Reader wallet keys land in `ens/.fleet/keys.json`, which is gitignored. Never commit it.
- Core path stays independent of ENS. Rust never links ENS code.
- ENSIP-24, 25 and 28 are drafts or new. Beta contracts may have defects.
- Own worktree and branch. Small commits. `just check` green before you push.

## Kill rule
Names resolving from the SDK on real Sepolia by the integration gate in PLAN.md, or the ENS work stops and names show on the dashboard only.
