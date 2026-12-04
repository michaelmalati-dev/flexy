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

## Create the roles before a restore

`pg_dump` carries tables, grants and policies, but not roles: roles belong to the whole server, not to one database. The dump's `GRANT … TO flexy_app` and `CREATE POLICY … TO flexy_app` statements fail on a server that has no `flexy_app`, and a restore that skips them leaves tables with no grants and no row-level security policy (#23 L4). So, on the new server (for example when moving from Netlify Database to Supabase), **before** restoring:

1. Connect as the role that will own the tables (the one the restore runs as).
2. Create the roles. `flexy_app` is created by migration 0001 on a fresh database, but a restore doesn't run migrations, so create it by hand:

   ```sql
   create role flexy_app nologin;
   grant flexy_app to current_user;            -- what migration 0016 does: lets the owner SET ROLE flexy_app
   create role flexy_api login password '…' noinherit;
   grant flexy_app to flexy_api with inherit true;
   ```

   `pg_dumpall --roles-only --no-role-passwords` against the old server writes the `create role` and membership statements for you, if its login may read the role catalog. On a hosted server where it may not, the four lines above are the way.
3. Restore with the owner mapped to the new owner role: `pg_restore --no-owner --role=<owner> …` (or `psql -f` for a plain dump taken with `--no-owner`). Don't pass `--no-privileges`: the grants are the point.
4. Check it: `select count(*) from pg_policies where policyname = 'org_isolation';` should match the old server, and `set role flexy_app; select count(*) from journal;` should return 0 while no organization is set, not an error about permissions.

The restored `schema_migrations` table already lists every migration, so `pnpm db:migrate` then applies only what is new.

## Tests use the same split

The TypeScript integration tests (`packages/db/test/support.ts`) run migrations as the owner and give the stores a pool that logs in as `flexy_test_api`, created exactly like `flexy_api` above. A missing grant or a row-level security gap fails a test instead of hiding behind the owner's rights. Tests that check rows directly use a separate owner pool.
