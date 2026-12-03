# Flexy

GL ERP: an industry-agnostic general ledger, modeled on Xero, built for every kind of business.

Start with [docs/BUILD_PLAN.md](docs/BUILD_PLAN.md). Product decisions and designs live in the claude.ai Project "GL ERP".

## Layout

| Path | What it is |
| --- | --- |
| `packages/ledger` | The ledger kernel: posting engine, invariants, hash chain. Plain TypeScript, no database calls inside rules. |
| `packages/db` | SQL migrations, the Postgres store the engine posts through, and database tests. Plain Postgres, so Netlify Database and Supabase both work. |
| `apps/` | Web app and API (from the first screens onward). |
| `docs/` | Build plan and specs that the code follows. |

## Commands

```sh
pnpm install
pnpm typecheck
pnpm lint
DATABASE_URL=postgres://... pnpm test       # engine tests, plus Postgres store tests when DATABASE_URL is set
DATABASE_URL=postgres://... pnpm db:test    # migrations + database invariants on a scratch database
DATABASE_URL=postgres://... pnpm db:migrate # apply migrations
```
