# Taper Desk (app)

The team's internal app and the client support portal. React and Vite on the front, and the API from `packages/desk` (`createApi`) behind a thin Node server. Sign-in is our own, in Postgres (migration 0044).

Built so far:

- Sign-in page, and a signed-in shell with the menu from the mockups. Each login sees only what its role allows (a client sees only their own tickets).
- **Client access** (team): client logins per company, add a login, change a role, disable or re-enable, set a new password, and the **Roles and security** view, with number cards and recent sign-ins (lockout, password length and session rules, and what each role may do).
- **Access** (team): the same for team logins. **People** (client admin): the own company's logins only.
- **Customers** (team): a searchable list of the companies, and a page for each with contacts, billing and shipping addresses and that company's portal logins (shown to those who may manage access). Partners and owners can add a customer, edit it (company, terms, contacts, billing address) and archive it once its portal logins are disabled. Every change is a ledger `party.create` or `party.update` run as the person who made it: each team login gets a ledger person with the same ID the first time they write, so the ledger's audit chain names who changed what. Two people editing the same customer can't overwrite each other (the second sees "changed since you opened it"). Shipping addresses are kept as they are. Desk needs a "Taper Desk" ledger principal once per organization: `seed.ts` and `create-owner.ts` make it, and `server/link-ledger.ts` does it for an organization that already exists.
- **Tickets** (team) and the client portal (**Your requests**, B4 slice 11: Ask for help, a four-step line per request, and the chat; the team's read-only **Client view** previews it for one company): the list (open, resolved, all; search; assigned to me), a new ticket, and the ticket page with the chat. The team writes either a reply to the customer or an internal note (shown in yellow) that clients never see; the side panel changes status, priority and assignee, shows the reply and fix targets, and keeps the change history. A client sees only their own company's tickets, writes to the team, and a reply reopens a ticket that was waiting on them or resolved. The page refreshes every 15 seconds.
- **Board** and **Backlog** (team; viewers read only): work items (task, bug or story, with priority, points, assignee and an optional link to the help ticket they came from) grouped into sprints. The Board shows the active sprint in four columns (To do, In progress, Review, Done); drag a card, or use the select on it. The Backlog lists the sprints and the unscheduled queue, creates items and sprints, starts a sprint (one at a time) and completes it (unfinished items go to the next planned sprint, or back to the backlog). A ticket page has a "Create work item" button. Clients get nothing here, in the code or in the database (migration 0046).
- **Time**, **Timesheets** and **Time report** (team; viewers and clients get nothing): log time by day against a customer, a work item or a ticket (a ticket brings its company along), or run a timer and log it rounded up to the minute. Each entry keeps its cost (minutes at the loaded $90 an hour, in integer cents). A week is one timesheet per person: submit it, and a partner or owner approves it or sends it back with a reason. Nobody decides their own sheet, a submitted or approved week takes no changes (the database refuses them too), and a sent-back week can be fixed and sent again. Members see only their own time; partners and owners see everyone's and run the report by customer, person or work item, with approved time shown apart. Migration 0047.
- **Targets** (team): response targets by priority (Highest 1 hour to reply and 8 to fix, High 4 and 24, Medium 8 and 72, Low 24 and 168) and the open tickets against them.
- A "Password" link in the top bar changes your own password and ends your other sessions.

Nobody can change their own role or disable themselves here, nobody can change a login above their own role, and the last active owner can't be demoted or disabled. A new login's starting password is shown once for you to pass on; there is no email sender yet. The database keeps clients inside their own company too (migration 0045: a second row-level policy on the ticket tables). Every other screen says it is not built yet.

## Run it locally

```sh
# 1. A database with the migrations applied, and an API login that owns nothing (docs/database-roles.md)
DATABASE_URL=<owner url> pnpm db:migrate

# 2. Example data: 12 customer companies (each with a contact and a billing address), 4 team logins, 8 client logins, 4 example tickets, 2 sprints and 9 work items
#    (every password is "example-password-123"; development databases only)
DATABASE_URL=<owner url> pnpm --filter @flexy/desk-app exec tsx server/seed.ts   # prints DESK_ORG_ID

# 3. The API (port 8787) and the page (port 5173)
DATABASE_URL=<flexy_api url> DESK_ORG_ID=<printed id> pnpm --filter @flexy/desk-app api
pnpm --filter @flexy/desk-app dev
```

Try `mike@taper.example` (owner) and `jo@acme.example` (client admin at Acme Corp).

## Host it on Netlify

The site publishes the app and serves the API as one Netlify Function (`netlify/functions/desk-api.ts`, path `/api/*`), so the page and the API share one origin and the same-site rule holds. `netlify.toml` has the build, the single-page fallback and security headers. Until the two variables below are set, the function answers 503 and sign-in says Desk isn't set up.

```sh
# 1. Create the API login once, as the owner (docs/database-roles.md), then apply the migrations
DATABASE_URL=<owner url> pnpm db:migrate

# 2. First owner (no example data). Prints DESK_ORG_ID and a starting password, once.
DATABASE_URL=<owner url> DESK_OWNER_EMAIL=you@taper.example DESK_OWNER_NAME="Your Name" \
  pnpm --filter @flexy/desk-app exec tsx server/create-owner.ts
#    Add DESK_ORG_ID=<id> to put the owner in an organization that already exists.
#    It also links Desk to the ledger (needed to add or edit customers). For an organization that
#    already has Desk users, run once: DATABASE_URL=<owner url> DESK_ORG_ID=<id> pnpm --filter @flexy/desk-app exec tsx server/link-ledger.ts

# 3. In the Netlify site's environment variables:
#    DESK_DATABASE_URL = the flexy_api login's URL (never the owner's, and not NETLIFY_DATABASE_URL)
#    DESK_ORG_ID       = the id printed in step 2
#    DESK_TIME_ZONE    = optional; the company's time zone for "today" (default America/Chicago)
#    DESK_RESEND_API_KEY, DESK_MAIL_FROM = optional; email through Resend, such as
#                        DESK_MAIL_FROM="Taper Desk <desk@your-domain>" (a domain verified in Resend).
#                        Without them, emails wait in the Outbox screen. The scheduled function
#                        desk-mail sends the outbox every five minutes.
#    DESK_SITE_URL     = optional; the site's address (https://...), for the link in each email
```

Migrations are still applied by hand (step 1), not on deploy. Add team and client logins from Access and Client access.

## Rules

- The organization comes from `DESK_ORG_ID` in the server's configuration, never from a request.
- The session token lives only in an HttpOnly cookie. Posts must be JSON from the same site; `DESK_ALLOWED_ORIGINS` lists extra origins for development only.
- Books screens write only through the posting engine in `packages/ledger`.
- Email goes through the outbox (`desk_outbox`): an event's own transaction queues the email, and the sender sends it later, so nothing is emailed for something that didn't happen. No email carries a password. Clients can add to the outbox but never read it.
- "Today" is the day in `DESK_TIME_ZONE` (default America/Chicago), not UTC's, and every Desk transaction runs with Postgres's `TimeZone` set to it. A name Desk doesn't know stops the server at start.
