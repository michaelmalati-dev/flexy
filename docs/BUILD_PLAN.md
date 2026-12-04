# GL ERP (Flexy): build plan

Dec 3, 2026 · Michael Malati

This is the starting point for the build session. The product decisions live in the claude.ai Project "GL ERP"; read them there before writing code:

- `claude/gl-erp-requirements.md`: 217 requirements (44 Foundation, 152 Release 1, 21 Later).
- `claude/gl-erp-timeline.md`: dated checkpoints for wave 1. Live doc: https://claude.ai/artifact/QzMwk7d5JrC4q2TEjr2XCk
- `claude/gl-erp-data-model-posting-engine.md`: the ledger data model and the posting engine. **This is the spec for milestone 1.**
- `claude/gl-erp-documents-payments-design.md`: documents, payments and settlement.
- `claude/gl-erp-onboarding-decisions.md`: onboarding chat, pack families, branding.
- `claude/gl-erp-coverage-review.md`: what the three independent reviews changed.
- Mockups (32 screens): https://claude.ai/artifact/1LTaGWoVSqAnBmEBNXYuxp

## Decisions already made

| Topic | Decision |
| --- | --- |
| Database | Postgres. Netlify Database (managed Postgres on Neon) for the demo; move to Supabase later. Plain Postgres and SQL migrations only, so the move is a dump and restore. |
| Hosting | Netlify for the web app and API functions during the demo. |
| Code | This repository, `michaelmalati-dev/flexy`. |
| Account codes | Every account has a unique, permanent code (LED-13). |
| Pack families | All 16 families and 3 add-ons ship at launch. |
| Release 1 | Two waves. Wave 1, "run the books": foundation, daily screens, onboarding, migration and every family's preset. Wave 2: each family's deeper features. |
| Inventory | Simple perpetual inventory in the core (CLS-17); lots, serials, bins, landed cost and assemblies in the manufacturing and wholesale pack. |
| CRM | A friend's CRM joins later as a module in the same app; its stack is still unknown. Keep customer and vendor records (parties) in the core so the CRM can share them. |

| Mobile | A capture-and-approve installable web app in wave 1; native apps in wave 2 (DOC-9). |
| AI agents | Payables, receivables, reconciliation and close agents do the work (AI-9 to AI-13) and post on their own inside policies once they have earned it. A person releases every payment and approves vendor and bank changes, write-offs and judgment entries (AI-4). Agents start propose-only. |

Still open (don't build around a guess): businesses that fit no pack, core documents (sales orders), money movement partners, pricing unit.

## Stack

| Layer | Choice | Why |
| --- | --- | --- |
| Language | TypeScript everywhere (strict mode) | One language for engine, API and UI |
| Monorepo | pnpm workspaces | Engine stays separate from web and API |
| Ledger engine | `packages/ledger`: plain TypeScript, no framework, no database calls inside rules | Testable in isolation; the same engine serves UI, API, imports and AI |
| Database access | `packages/db`: hand-written SQL migrations and a plain-SQL store behind the engine's store interface, using `pg` (no ORM; Drizzle dropped Dec 3) | Portable between Netlify Database and Supabase |
| API | `apps/api`: Netlify Functions at first (HTTP + JSON), moved to a long-running service with Supabase | Long batch jobs (imports, month-end) will outgrow function time limits |
| Web | `apps/web`: React with Vite, styled to match the mockups (Inter, indigo #4F46E5, the sidebar and top bar shown there) | Matches the approved designs |
| Tests | Vitest, plus property tests (fast-check) for the engine | Every journal must balance under random input |
| CI | GitHub Actions: typecheck, lint, test on every pull request | Nothing merges red |

Rules that protect the ledger:

1. **Every write goes through the posting engine** (LED-1). No code inserts journal lines directly.
2. **Journals are append-only** (LED-2). A change posts a reversal and a new journal; no UPDATE or DELETE on posted rows (enforce with database permissions and a trigger).
3. **Money is integers with a scale** (LED-9): `bigint` minor units plus currency, never floating point. Rounding differences post to residual accounts.
4. **One posting = one database transaction** on a single connection. Netlify Database's one-shot `db.sql` does not keep `BEGIN`/`COMMIT` together, so use its `pg.Pool` client for postings.
5. **Idempotency key on every posting path** (LED-12).
6. **Hash chain** over journals and the audit log (LED-2), verified by a report anyone can run.
7. **Entity and dimensions on every line**, stored as a dimension-set ID (ENT-1, DIM-1).

## Wave 1 milestones

| # | Milestone | Main requirements | Done when |
| --- | --- | --- | --- |
| M0 | Repo setup | — | Monorepo, CI green, Netlify preview deploys on each pull request, database migrations applied by one command (`pnpm db:migrate`). Not yet done: migrations run on deploy. That waits for the Netlify Database; until then they are applied by hand (see `netlify.toml`) |
| M1 | Ledger core | LED-1 to LED-5, LED-9 to LED-14, ENT-1, ENT-2, ENT-4, DIM-1, DIM-2, DIM-7, CLS-1, CLS-8, CTL-6, AI-4 | Entities, chart with codes, dimensions, fiscal calendar with adjustment periods, books; the posting engine as specified; manual journals; balance cache; trial balance by entity and dimension; property tests prove every posting balances and nothing posted can change |
| M2 | Parties, items and documents | DOC-1, DOC-3, DOC-4, DOC-13, DOC-14, DOC-19, DOC-25, LED-15, LED-16 | Customers and vendors with contacts and addresses; invoices, bills, credit notes, spend and receive money; tax codes; payments and settlement; receivables and payables tie to control accounts |
| M3 | Approvals, roles and audit | CTL-1 to CTL-5, CTL-7 | Permissions scoped by entity and dimension; approval rules; history on every record |
| M4 | Banking | BNK-1 to BNK-4, BNK-8, BNK-10 | Statement import (CSV, OFX), matching, rules, reconciliation, credit cards; bank feeds through a partner come later in the wave |
| M5 | Close and reporting | CLS-2, CLS-3, CLS-10, CLS-11, REP-1 to REP-3, REP-12, REP-14 | Period close with checklist; statements, aging, general ledger, journal and trial balance reports with drill-down; Excel, CSV and PDF export |
| M6 | Multi-entity and currency | ENT-3, ENT-5 to ENT-9, LED-17 | Intercompany, eliminations, translation, consolidation |
| M6b | AI agents and continuous close | AI-1 to AI-13, CLS-12, CLS-13, CLS-23 | Agent workspace; payables, reconciliation, receivables and close agents, starting propose-only, with measured accuracy; continuous close view |
| M7 | Onboarding, presets and migration | ONB-1 to ONB-5, ONB-7, MIG-1 to MIG-5 | The onboarding chat proposes a setup from an industry preset; the migration agent maps a QuickBooks or Xero file; spreadsheet import of chart, parties and opening balances |
| M7b | CRM link | INT-9 | A won deal in the CRM module becomes a contract, billing schedule and revenue schedule (once the CRM partner's stack is known) |
| M8 | Demo polish | — | The mockup flow works end to end on sample data for the demo to the CRM partner |

A first demo for the friend is realistic after M2 with a basic UI (journals, invoices, bills, trial balance), even before the later milestones.

## First task for the build session

1. Set up the monorepo (M0): pnpm workspaces, TypeScript strict, Vitest, GitHub Actions, a `netlify.toml`.
2. Write the M1 database schema from `claude/gl-erp-data-model-posting-engine.md` as SQL migrations: entities, accounts (with code), account types, dimensions, dimension values, dimension sets, fiscal periods (with adjustment periods and status), books, currencies and rates, journals, journal lines (three amounts per line), audit log with hash chain, idempotency keys, balance cache.
3. Build the posting engine in `packages/ledger` following the design doc's steps, with tests first: balanced entries, closed-period refusal, required dimensions, idempotency, reversal instead of edit, hash-chain verification.
4. Stop and show Michael the schema and a passing test run before building screens.

## Working agreements

- Work on branches and open pull requests; Michael approves merges to `main`.
- Each pull request names the requirement IDs it covers.
- When a requirement is unclear, ask in the GL ERP project chat rather than guess.
