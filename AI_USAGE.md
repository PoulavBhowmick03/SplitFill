# AI usage

Most code and docs here were written with AI coding agents: Claude Code and Codex, run in separate worktrees. The humans set direction, chose scope, and review and run the results.

## Who did what

| Area | AI-written or AI-assisted | Human decisions behind it |
|---|---|---|
| `gateway/` | Claude Code, Codex (fill in per directory) | Residency fallback after D1 failed under eviction; ledger is truth; field stripping rules |
| `contracts/` | Claude Code, Codex (fill in) | The ten invariants in AGENTS.md; payments round up, rebates round down |
| `fixtures/` | Claude Code, Codex (fill in) | Vector set and the rule that Rust and Solidity change together |
| `sdk/python/`, `agents/`, `serving/`, `bench/`, `auditor/` | Claude Code, Codex (fill in) | Public documents only; TTFT audit as the check on provider honesty |
| `ens/`, ENS code in `sdk/python/` | Claude Code, Codex (fill in) | Chose the ENS prize; three load-bearing uses (payTo check, verified payer names, fleet subnames); ENS stays off the core path |
| `dashboard/` | Claude Code, Codex (fill in) | What the dashboard shows and what is delayed or bucketed for privacy |
| `docs/`, `PLAN.md`, `AGENTS.md` | Claude Code, Codex (fill in) | Scope, cut list, and which sponsor prizes to skip (Hedera, Uniswap, Tachi, Bloxchain) |

The "fill in" cells are for the team to complete. This file does not guess which agent wrote which directory.

## How it is checked

- `just check` runs Rust, Foundry, Python, ENS service, dashboard build, and the local Anvil flows.
- Pricing vectors in `fixtures/pricing/*.json` are shared by Rust and Foundry tests.
- Testnet only. No mainnet deploys without a human saying so.
- Prompts and specs are in the repo: `AGENTS.md`, `CLAUDE.md`, `PLAN.md`, `docs/`.
- Commits are small and incremental. History is not squashed.
