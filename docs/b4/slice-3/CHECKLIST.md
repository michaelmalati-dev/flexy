# B4 slice 3: Help tickets and the ticket page

Checked against the canvas artboards `Tickets` ("Help tickets") and `Ticket` ("Ticket detail") and their spec lines at 1280 px and 375 px on Dec 11, 2026, signed in as the owner with the seed data. `sheet-tickets.png` and `sheet-ticket.png` put the canvas beside the build at both widths. `overflow.txt` gives the extra page width at each: all 0 px.

Marks: [x] on the running screen; [~] there, but worded or drawn differently, with the reason; [-] left out, with the reason.

## Help tickets

- [x] "Help tickets", with "N open, N late" under it
- [x] Views: a menu holding the build's Resolved and All tickets lists, so the button opens something real (no dead button, decision 40)
- [x] Create ticket (+), which opens the build's form. "+ New ▾" still says "New ticket"
- [x] Tabs All open N, Mine N, Late N, Waiting N, Escalated N, with their counts
- [x] The "<company> opened N tickets this week" card beside the chart (slice 2's card, now in the canvas's place)
- [x] "Tickets per day" bar chart for the last 7 days with each day's count, today in orange
- [~] "Last 7 days, and what Taper expects tomorrow" reads "Last 7 days": a figure for tomorrow would be a forecast (left alone, difference table)
- [x] Checkboxes; "N selected" with Assign, Set priority and Close, for the tickets picked. The bar shows once something is picked
- [-] Merge: a new feature that touches the clients' own numbers (decision 40)
- [x] Columns Key, Subject (with the company under it), Priority (arrow and word), Clock, Owner (avatar, or "None"), Status, Updated ("2h ago")
- [x] Key: HELP-n (decision 45). The client's own number shows when you hover over it
- [x] Clock: "Reply due in 38 min", "Reply 2 hours late", "Fix due in 2 days", "Waiting on client, paused"
- [x] Status pills: New, Open, Waiting, Escalated (linked work not started), In dev (linked work in progress or review), Resolved, Closed
- [-] Category and tone tags (Billing, Frustrated): no such fields; tone needs a language model (decision 40)

## Ticket detail

- [x] "Help tickets" crumb back to the list; the subject as the heading
- [x] "HELP-2 from Acme Supply, their #2. Opened 2 hours ago" (decision 45 key, decision 33 number)
- [x] Clock pill ("Reply due in 38 min"; amber within the hour, red once late, grey while paused)
- [x] Assign (the team, or nobody), and Resolve with a tick. A resolved or closed ticket shows Reopen instead
- [x] Message cards with an avatar, the writer and "2 hours ago". A client's message names the person and their company
- [x] The internal note in yellow with the lock: "<name>, internal note", "Only your team sees this"
- [x] Composer: "Reply to Acme Supply" and "Internal note"; "Write to Acme Supply" and "Write a note for the team"; "Send to Acme Supply" and "Save note for the team"; "Only your team sees notes. Nothing is emailed." (decision 7)
- [x] Customer card: avatar, company, Open tickets, Last 90 days ("9 tickets, 1 escalated")
- [-] "Growth plan, $750 a month" and "Customer since": the plan field comes with Customers in slice 4 (decision 41), and the ledger keeps no date a customer was added. "Account health" has no data (decision 40)
- [x] Details: Priority (it can be changed here), Reply target ("2 hours, 38 minutes left", or met or missed), Fix target (day and time)
- [-] Category and Tone: no such fields, and tone needs a language model
- [x] Dev work: "Nothing linked yet." and "Escalate to dev" (the build's "Create work item", renamed). It adds a bug in the backlog linked to the ticket
- [x] After escalating: "TD-44", "Bug: <title>. To do and linked to this ticket.", Undo. Undo takes the link away, keeps the item in the backlog, and its history records who unlinked which ticket (migration 0074)
- [-] "Taper found TD-35 as a likely match": matching by meaning needs a language model
- [-] Suggested reply (B3 card 10): needs a language model
- [x] Kept from the build (decision 46): the Status choice (open, waiting on client, resolved, closed) in Details, and the change History under it

## Who sees what

- [x] Members and above: bulk bar, Assign, Resolve, priority and status. Only those who can change work (work:edit) get Escalate and Undo
- [x] A viewer reads the list and the page with none of those controls
- [x] Clients: "My tickets" is unchanged until slice 11, still with their own numbers and never HELP-n. The new counts and linked work never reach a client's answer

## HELP-n elsewhere for the team (decision 45)

Overview ("Reply to HELP-5"), board and backlog chips, My tasks, the work item page, Collections holds, linked tickets on an idea (which also accepts "HELP-12" typed in), and the team's emails about tickets. The client's emails keep their own "#n".
