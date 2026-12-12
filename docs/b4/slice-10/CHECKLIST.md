# B4 slice 10: Targets, Client access, Client roles and security, Outbox

Checked on Dec 11, 2026 against the canvas artboards `Targets`, `ClientAccess`, `ClientSecurity` and `Outbox` and their spec lines at 1280 px and 375 px, with the seed data, signed in as the owner.

- `sheet-*-1280.png` put the canvas beside the build. `*-375.png` are the build on a phone (the canvas draws none of these at 375 px).
- `overflow.txt` gives the extra page width at each: all 0 px.

Marks: [x] on the running screen, [~] there but worded or drawn differently (reason), [-] left out (reason).

Rules kept: out of B4 per decision 40 (2-step sign-in, company sign-on, invite and sign-in links, editable targets, clients seeing invoices); build-only sections sit below the mock's content (decision 46); the build's own role names (decision 39); email goes through the outbox and carries no password (decision 35); business-hours targets (decision 34).

## Targets

- [x] "Support targets" with Export (downloads the table as CSV)
- [x] First replies on time and Fixes on time (last 30 days, a ticket still unanswered past its due time counts as missed); Average first reply with "Down N min" / "Up N min" against the 30 days before
- [x] Quiet-targets suggestion card (B3), unchanged
- [x] Table per priority: reply and fix limits in business hours, on-time meters, ticket count
- [x] "Replies on time by week" bars (weeks with nothing counted are left out, not drawn as 0)
- [~] Extra card "Late right now" (build-only, decision 46); the open/overdue table sits below the mock's content
- [-] Edit targets (decision 40), Satisfaction (no survey data), "Target 100%" notes, "Clocks pause while a ticket waits" (not true in the build)

## Client access

- [x] "Client access" / "N people at M of K companies."; Roles and security button
- [x] Client logins ("N invited, not yet in"), Active in 30 days with an eight-week sparkline, Failed sign-ins with the company of the latest failure
- [x] Suggestion card, tabs All / Invited / Inactive with counts
- [x] Table: person with email, Company, Role, Status pill (Active, Invited date, Inactive, Disabled), Last sign-in, Manage
- [x] "Invite to the portal" card and "Recent sign-ins" feed (sign-ins, grouped failed attempts, new logins)
- [x] Footer: "Clients never see this screen…"
- [~] Invite form asks for Name and a starting password (Generate), shown once after Create login; the mock's invite link does not exist (decision 40)
- [~] Manage opens role, Disable/Enable and Set password in the row (the build's own controls, decision 46)
- [-] Invite many, Resend, "Using the second step" (2-step sign-in, decision 40)

## Client roles and security

- [x] Crumb "Client access", "Roles and security" / "Applies to every client login.", Back to logins
- [x] "What each client role can do": See their tickets, Open tickets, Reply to tickets, Manage their company's logins for Client admin / Client user / Client viewer, read from the real role actions
- [~] Security rules are the build's real settings (shortest password, wrong passwords before lockout, lockout length, team and client session hours) with Save rules; "End a login immediately" shown as always on
- [-] Invoice, project-status and hours rows (a client cannot see them), second step, allowed domains, company sign-on, Portal look (none exist, decision 40), "Preview the client view" (arrives with slice 11)

## Outbox

- [x] "Outbox" / "Every email Taper sends is written here first, then sent every five minutes. Partners and owners only."
- [x] Sent this week, Retrying ("Up to 5 tries"), Waiting
- [x] Table When / Email (subject, kind) / To / Status pill ("Tried 2 of 5, next try in 5 min", "Waiting, no sending key yet"); a row opens to show the text and the last error
- [x] Footer: clients cannot see the outbox, plain text, replies not read
- [x] Below the mock (decision 46): the "email isn't set up" notice, Send now, the stopped notice, and Waiting / Failed / Sent views with Try again
