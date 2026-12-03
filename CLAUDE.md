# Flexy (GL ERP)

Multi-entity, industry-agnostic general ledger for businesses between QuickBooks/Xero and NetSuite. Owner: Michael Malati.

Start with `docs/BUILD_PLAN.md`. The product spec lives in the claude.ai Project "GL ERP" (requirements, ledger design, documents design, onboarding decisions); read the relevant doc there before building a feature, and cite requirement IDs (for example LED-2) in pull requests.

Non-negotiable ledger rules:
- Every write goes through the posting engine in `packages/ledger`.
- Posted journals are append-only: corrections are reversals plus new journals.
- Money is integer minor units with currency, never floats.
- One posting is one database transaction on one connection.
- Every posting path takes an idempotency key.
- Plain Postgres only (no host-specific features), so the database can move from Netlify Database to Supabase.

Work on branches; Michael approves merges to `main`.
