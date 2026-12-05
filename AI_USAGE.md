# AI usage

Most of the code and docs here were written with AI coding agents, mainly Claude Code. Earlier sessions also used Codex. The humans set direction, chose scope, ran the real transactions with their own wallets and keys, and review the results.

## What the record can and cannot say

- Every commit is authored by the human owner's git account. Agents wrote the changes and a human committed and pushed them. Git history therefore does not show which agent wrote what.
- The team did not keep a per-directory log of which agent wrote which file in the earlier sessions, so this file does not guess. Where the table says "Claude Code" it means Claude Code wrote or heavily assisted most of that area. Codex was used in some earlier sessions across the repo.
- The newer work was done in Claude Code sessions that the team can describe exactly, and the table names it.

## Who did what

| Area | AI-written or AI-assisted | Human decisions behind it |
|---|---|---|
| `gateway/` | Claude Code. Codex in earlier sessions. In a later session Claude Code added the identity seam and the bearer key for a hosted inference host. | Residency fallback after D1 failed under eviction; the ledger is the source of truth; which client fields are stripped |
| `contracts/` | Claude Code. Codex in earlier sessions. A later session redeployed the contracts with a new operator. | The ten invariants in `AGENTS.md`; payments round up, rebates round down; the operator replaced because a keystore password was lost |
| `fixtures/` | Claude Code. Codex in earlier sessions. | The vector set, and the rule that Rust and Solidity change together |
| `sdk/python/`, `agents/`, `serving/`, `bench/`, `auditor/` | Claude Code. Codex in earlier sessions. A later session added the ENS resolver and consent signing, the Modal app, and the offline checks. | Public documents only; a TTFT audit as the check on provider honesty; Modal chosen to host inference because the team has credits |
| `ens/`, ENS code in `sdk/python/` | Claude Code, in a later session, checked against the ENSIP texts and the ENSv2 contract docs. | Chose the ENS prize; the three load-bearing uses (payTo check, verified payer names, fleet subnames); ENS stays off the core path. A human registered `splitfill.eth` and ran the live provisioning with the owner key. |
| `dashboard/` | Claude Code. The visual redesign, every page, the pricing mirror and its tests, and the accessibility fixes came from a later session. | A Vercel-style look; the human reader as the demo hero; what the dashboard shows and what is delayed or bucketed for privacy |
| `docs/`, `PLAN.md`, `AGENTS.md`, this file | Claude Code. Codex in earlier sessions. | Scope, the cut list, and which sponsor prizes to skip (Hedera, Uniswap, Tachi, Bloxchain) |

## What humans did without an agent

- Registered `splitfill.eth` on Sepolia, funded the wallets, and ran the real ENS provisioning with their own key.
- Deployed the dashboard on Vercel and bought the domain.
- Chose the inference host and supplied the credits.
- Reviewed every direction change, such as taking the ENS track and skipping the other sponsor prizes.

## How it is checked

- `just check` runs Rust, Foundry, Python, the ENS service, the dashboard tests and build, and the local Anvil flows.
- Pricing vectors in `fixtures/pricing/*.json` are shared by Rust, Foundry and the dashboard's display math.
- `just ens-check` verifies the live ENS state read-only. `just ens-rehearse` runs the whole ENS flow on a fork.
- Testnet only. No mainnet deploys without a human saying so.
- Prompts and specs are in the repo: `AGENTS.md`, `CLAUDE.md`, `PLAN.md`, `docs/`.
- Commits are small and incremental. History is not squashed.
