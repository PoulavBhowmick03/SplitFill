@AGENTS.md

# Claude Code notes

The shared guide above is canonical. Edit AGENTS.md, not this file, for anything both tools need.

## Claude-specific

- Start each task by reading the PLAN.md entry for its task ID.
- Use plan mode for any change touching `contracts/src/RebateVault.sol` or `gateway/src/pricing/`.
- Before finishing, run `just check` and paste the summary.
- If a fact in AGENTS.md is marked UNVERIFIED, verify it and update AGENTS.md in the same change.
- Keep commit messages short and human-written. Do not mention task tags or IDs like `C-02` or `G-04` in commit messages.

## Suggested project settings

Create `.claude/settings.json` with a deny rule for reading `.env` and a PostToolUse hook that runs the package formatter after edits. Exact schema: UNVERIFIED, check https://code.claude.com/docs before committing it.
