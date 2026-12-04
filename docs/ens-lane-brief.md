# ENS lane brief

For the person and agent who own the ENS work. Read `PLAN.md` (ENS lane, E-01 to E-09), `docs/ens-identity.md`, and `AGENTS.md` first.

## Goal
Make ENS load-bearing in three places: the SDK finds the gateway by name and refuses to pay if `payTo` differs from the resolved address; the gateway shows verified payer names (ENSIP-28); the orchestrator spawns the reader fleet as subnames. Prize rules: names registered and resolving on Sepolia or mainnet, no hard-coded values, a live demo link. A video alone does not qualify.

## What already exists
- `sdk/python`: `EnsResolver` (ENSIP-26, 24, 31), `policy_for`, claim signing. Tested against a stub provider only.
- `ens/`: verifier service and calldata provisioner. Tested offline.
- `gateway`: `AgentIdentity`, `HttpIdentity`, `NoIdentity`.

## Your order
1. E-02: register the parent on Sepolia at https://manager.ens.dev/. Check it has a resolver before any write.
2. E-03: write the gateway records. Setters take DNS-encoded names. Send data records with viem, not ens-cli.
3. E-09 is done in code. Your job is to publish real consents: each agent signs with `sign_consent`, then you write its two records with `ens/src/provision.ts agent` (see `docs/ens-identity.md`, section 3).
4. E-06: owned subnames through the ens-cli subregistry commands, 20 or more.
5. E-07, if time: pool names on a separate resolver with a setter role scoped to one text key. Show one allowed and one rejected write.

## Rules
- Core path stays independent of ENS. Rust never links ENS code.
- ens-cli is experimental, prints unsigned calldata, and is not on npm. Our script signs and broadcasts.
- ENSIP-24 is a draft. Beta contracts may have defects. Library floors: viem 2.35.0, web3.py 7.16.0.
- Context for your agent: https://docs.ens.domains/llms-full.txt.
- Own worktree and branch. Small commits. `just check` green before you push.

## Kill rule
Name registered and resolving from the SDK by the integration gate in PLAN.md, or the ENS work stops and names show on the dashboard only.
