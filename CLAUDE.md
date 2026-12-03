# Working in this repo

Read docs/BUILD_PLAN.md first. The ledger spec is `claude/gl-erp-data-model-posting-engine.md` in the claude.ai Project "GL ERP".

Rules that protect the ledger. Don't break them, even in tests or scripts:

1. Every write goes through `PostingEngine` (LED-1). Nothing inserts journal rows directly.
2. Posted journals never change. Corrections post a reversal and a replacement (LED-2).
3. Money is `bigint` minor units with a scale. No `number` for amounts and no float columns (LED-9).
4. One posting is one database transaction (LED-14).
5. Every posting path takes a request key (LED-12).
6. AI agents are propose-only until AI posting autonomy (AI-1) is decided.

Working agreements: work on a branch, open a pull request naming the requirement IDs it covers, and never push to `main`. Michael approves merges. If a requirement is unclear, ask rather than guess.

Checks before a pull request: `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm db:test` when migrations change.
