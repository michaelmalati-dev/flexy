# Taper Desk (app)

The team's internal app and the client support portal. React and Vite on the front, and the API from `packages/desk` (`createApi`) behind a thin Node server. Sign-in is our own, in Postgres (migration 0044).

Built so far:

- Sign-in page, and a signed-in shell with the menu from the mockups. Each login sees only what its role allows (a client sees only their own tickets).
- **Client access** (team): client logins per company, add a login, change a role, disable or re-enable, set a new password, and the **Roles and security** tab (lockout, password length and session rules, and what each role may do).
- **Access** (team): the same for team logins. **People** (client admin): the own company's logins only.
- **Customers** (team, read-only): a searchable list of the companies, and a page for each with contacts, billing and shipping addresses and that company's portal logins (shown to those who may manage access). Creating or editing a customer will go through the ledger's party commands, not this screen.
- A "Password" link in the top bar changes your own password and ends your other sessions.

Nobody can change their own role or disable themselves here, nobody can change a login above their own role, and the last active owner can't be demoted or disabled. A new login's starting password is shown once for you to pass on; there is no email sender yet. Every other screen says it is not built yet.

## Run it locally

```sh
# 1. A database with the migrations applied, and an API login that owns nothing (docs/database-roles.md)
DATABASE_URL=<owner url> pnpm db:migrate

# 2. Example data: 12 customer companies (each with a contact and a billing address), 4 team logins, 8 client logins
#    (every password is "example-password-123"; development databases only)
DATABASE_URL=<owner url> pnpm --filter @flexy/desk-app exec tsx server/seed.ts   # prints DESK_ORG_ID

# 3. The API (port 8787) and the page (port 5173)
DATABASE_URL=<flexy_api url> DESK_ORG_ID=<printed id> pnpm --filter @flexy/desk-app api
pnpm --filter @flexy/desk-app dev
```

Try `mike@taper.example` (owner) and `jo@acme.example` (client admin at Acme Corp).

## Rules

- The organization comes from `DESK_ORG_ID` in the server's configuration, never from a request.
- The session token lives only in an HttpOnly cookie. Posts must be JSON from the same site; `DESK_ALLOWED_ORIGINS` lists extra origins for development only.
- Books screens, when they arrive, write only through the posting engine in `packages/ledger`.
