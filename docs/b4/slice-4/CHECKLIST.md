# B4 slice 4: Customers and a customer's page

Checked against the canvas artboards `Customers` and `Customer` and their spec lines at 1280 px and 375 px on Dec 11, 2026, signed in as the owner with the seed data. `sheet-customers.png` and `sheet-customer.png` put the canvas beside the build at both widths. `overflow.txt` gives the extra page width at each: all 0 px.

Marks: [x] on the running screen; [~] there, but worded or drawn differently, with the reason; [-] left out, with the reason.

## Customers

- [x] "Customers", with "N customers, N open tickets. Only partners and owners add, edit or archive customers." under it
- [x] Export (a CSV of the list) and Add customer (+), the second for partners and owners (decision 11)
- [x] Number card Customers: the count, a sparkline (customers at the end of each of the last six months, from the ledger's record of each party being created) and "N added this quarter"
- [x] Number card Monthly subscriptions: the plans in force a month (decision 41), a sparkline of the last six months, and "Matches Books" when last month's posted Subscriptions revenue (account 4000) equals it
- [~] When they differ the note reads "Books: $750 in November", so the card never says "Matches Books" when it doesn't
- [x] Number card Need attention: the count and the companies not in Good health
- [-] Number card Satisfaction "4.6 of 5": no satisfaction data (decision 40)
- [x] The suggestion card in the canvas's place (slice 2's "<company> opened N tickets this week")
- [x] Health filters All, Good, Watch, At risk
- [x] Columns Customer (with a line under the name), Plan, Hourly rate (B1, bold or "$120 default" in grey), Since ("Mar 2026"), Open, Health (pill), Last 5 weeks (sparkline of tickets opened each week), Last contact, and an Open button per row
- [x] The line under the name: why it isn't Good ("3 tickets this week, invoice 12 days late"), else the latest ticket ("Last asked: …")
- [~] Footer: "Health combines ticket volume, replies past their target and how late they pay. A customer without its own hourly rate uses the default of $120." Desk has no tone and no product usage, so health is built from what it has (below)
- [x] Kept from the build (decision 46): the search box, on the filters' row
- [x] B1 on a phone: the Plan column moves under the company name, so the hourly rate stays on screen beside the company

## Customer

- [x] "Customers" crumb back to the list; the company as the heading; "New ticket for them" (+), which opens the ticket form for this company and then the new ticket
- [x] Header card: avatar, name, "Customer since March" (the month the ledger recorded the party being created)
- [~] The canvas's "Health, money and ticket history: Later" tag is now the health pill and the plan ("Growth plan, $750 a month"), with the reasons under them
- [x] Open tickets, Last 90 days ("9 tickets"), Avg first reply ("38 min")
- [-] Satisfaction: no data (decision 40)
- [-] "Likely to renew and add users" (B3 card 9): needs usage, satisfaction and a language model (decision 38)
- [x] Tickets card, "Newest first": HELP-n (decision 45), subject (opens the ticket), pill: the clock while it waits on the team ("Reply due in 38 min"), Escalated, In dev, Waiting, Fixed, Closed
- [x] Hourly rate card (B1) in the right column, top, as the canvas draws it: "$140" left and "an hour" right, Our cost, Difference and Set by as ruled rows with right-aligned values, "Change rate" as a full-width outlined button
- [x] Change rate open: "Amount per hour" filled with today's rate (the canvas shows 140 in the box), the note, Save rate and Cancel as buttons side by side. Escape still cancels (QA R5-L-2)
- [x] Money card: Invoices owed ("$2,775, all late" or "$X, $Y late" or "Nothing owed"), Pays on average (the last six paid invoices), Support hours this year, See their invoices
- [~] Support hours this year shows only to partners and owners: members see only their own time (decision 9)
- [~] See their invoices opens Invoices; a filter by customer comes with Invoices in slice 7
- [x] Portal logins card: "Each person signs in with their own email"; each person with role and last sign-in ("Client admin · Today, 8:12 am", "Never signed in") and a status pill; Invite someone (+); "They see only Acme Corp tickets. Ending a login takes effect right away."
- [x] Role, Disable and Set password sit behind each person's Manage button (difference table)
- [~] Invite someone makes the login with a starting password shown once: there are no invite links (decision 40), so "Lee gets an email with a link…" is not shown. "and invoices" is left out of the note: clients can't see invoices
- [~] Role names are the build's (Client admin, Client user, Client viewer), not Owner, Bookkeeper, Staff (decision 39)
- [x] Kept from the build, below the canvas's cards (decision 46): Details with Edit and Archive, the terms line, the Plan card (decision 41: Change plan for partners and owners), Contacts and Addresses

## Ticket page (slice 3's open line)

- [x] The customer card now shows the plan ("Growth plan, $750 a month") and Customer since

## Who sees what

- [x] Members and viewers read Customers and the page; only partners and owners see Add customer, Change rate, Change plan, Edit and Archive
- [x] Portal logins stay with those who manage access (owners)
- [x] Clients never see a plan: the board and plan answers refuse them (403) and the database's restrictive staff scope hides `desk_customer_plan` from a client session

## Decisions taken in this slice (reversible)

- **Plan (decision 41):** a name and a monthly amount, kept in Desk as a dated, append-only history (migration 0075), like hourly rates. Partners and owners set it from the customer's page or the customer form; an empty name takes the plan away. It isn't in the ledger: the party has no plan field, and what plans bring in is what the books post to Subscriptions.
- **Health:** at risk when an invoice is more than 30 days late, or 3 or more tickets came in during the last 7 days while an invoice is late; watch for any late invoice, 3 or more tickets in 7 days, or a reply past its target; good otherwise.
- **Customer since:** the day the ledger's audit log recorded the customer being created.
- **Last contact:** the latest message either side wrote on the customer's tickets that the client can see.
