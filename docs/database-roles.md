# Database roles

Flexy uses plain Postgres roles so the same setup works on Netlify Database (Neon) and Supabase.

| Role | Logs in | Owns | Used for |
|---|---|---|---|
| Owner (the role that runs the migrations) | Only for deploys | Every table | Migrations and repair scripts |
| `flexy_app` | No | Nothing | The grants and row-level security every store transaction runs under |
| API login, e.g. `flexy_api` (created at deploy time, not by a migration) | Yes | Nothing | The API's `DATABASE_URL`. A member of `flexy_app` only, with INHERIT; no CREATEROLE |

Every store transaction begins `begin; set local role flexy_app; select set_config('app.org_id', …, true)` (`packages/db/src/app-role.ts`). Migration 0016 grants `flexy_app` to the migrating role so the owner connection can do the same.

What this protects against, and what it doesn't:

- **It does protect against** a mistake in the stores' fixed, parameterised SQL. A query missing `where org_id` sees only one organization, posted rows can't be changed, and no trigger can be disabled.
- **It doesn't protect against** hostile SQL on the same connection. `RESET ROLE` returns to the login role, and `app.org_id` can be set again. Logging the API in as `flexy_api`, which owns nothing, means `RESET ROLE` lands on a role with no extra rights. The org ID passed to `PgLedgerStore` and `PgDocumentStore` must come from the authenticated session, never from request data.

Creating the API login (run once per database, as the owner, with a generated password):

```sql
create role flexy_api login password '…' noinherit;
grant flexy_app to flexy_api with inherit true;
```

`pg_dump` doesn't carry roles. Before a restore, create `flexy_app` and the API login first, or use `pg_dumpall --roles-only` (#23 L4).
