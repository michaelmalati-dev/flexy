# B4 slice 14: the full 45-screen comparison, again

Run on Dec 12, 2026 on `main` after #205 (slice 13), with the seed data, against all 45 artboards of the canvas "Taper Desk: complete mockup" and `claude/taper-desk-mock-screen-spec.md`. Every screen was opened at 1280 px and 375 px (the five phone artboards at 375 px only) as the role the canvas draws: the owner, the member for My tasks, Time and Time entry, and the client admin (Jo, Acme Corp) for the client screens.

**What is in this folder**
- `screens/<Screen>-1280.jpg` and `screens/<Screen>-375.jpg`: every screen at both widths (90 pictures).
- `overview-1280-*.png` and `overview-375-*.png`: all of them side by side, to look over at once.
- `sheet-my-tasks-1280.png`: the canvas beside the build for the one screen fixed in this slice.
- The canvas beside the build for every other screen is in its own slice's folder (`docs/b4/slice-0` to `slice-13`), with that slice's ticked checklist.

**How it was checked**
1. Each screen's text was read from the running page and matched, line by line, against the canvas's own text (`Lines on screen` below). The canvas's text includes its example data (Acme Supply, Developer 2, $2,400, Dec 22), which the seed does not have, so a screen never reaches every line; the gap is example data, a state the seed doesn't reach (an open panel, a suggestion card whose data isn't there), or a line left alone. Every line not found was looked at and put in one of those three groups.
2. Every picture was looked at against the canvas.
3. The page's sideways scroll was measured: **0 px on all 85 screen widths**.

**Found and fixed in this slice**
- **My tasks (desktop):** the table's rows had kept an old list style (from before slice 8), so each item's six cells were stacked in a grid instead of side by side. The rows are plain table rows now. The line under the heading now reads the canvas's "Your open work, in the order the board uses." (the "N open, M due this week" line stays on the phone, as the canvas's phone screen draws it). A regression test checks both (`b4-work.spec.ts`).

**Verdicts.** *Matching*: every line of the spec is on the running screen, or worded or drawn differently for a reason the screen's checklist gives ([~]). *Matching, with lines left alone*: as matching, except the lines listed, which a decision or a missing feature keeps out. *Left alone*: the screen is not built to the mock.

| # | Screen | Slice, PR | Lines on screen (1280 + 375) | Verdict | Lines left alone, with the reason |
|---|---|---|---|---|---|
| 1 | Time | 1, #191 | 34 of 91 | Matching, with lines left alone | Recall (a submitted week is locked, decision 9); "Taper drafted 6.5 hours from your activity" (B3 card 5, needs commit and calendar tracking, decision 38); "Waiting on Developer 1, who approves" names partners and owners instead (decision 9); "Target 60%" (no such setting); Sat and Sun columns kept (decision 9) |
| 2 | Time entry | 1, #191 | 19 of 45 | Matching, with lines left alone | Start, End, Split the entry, History (new features, decision 40); "Where this entry came from" (B3 card 5); Approver named as partners and owners (decision 9) |
| 3 | Timesheet approvals | 1, #191 | 9 of 26 | Matching, with lines left alone | Remind and "overtime needs a reason" (a new email and a new rule, decision 40); "adds $45 to payables" (time is never posted) |
| 4 | Time report | 1, #191 | 27 of 86 | Matching, with lines left alone | "Target 60%" (no such setting); "Overtime reason needed" (no such rule) |
| 5 | Phone timer | 1, #191 | 8 of 21 | Matching | "Stop and save" shows while the timer runs; "You usually log Fridays" shows when the data is there |
| 6 | Ticket | 3, #193; 4, #194 | 17 of 55 | Matching, with lines left alone | Category, Tone and "Account health" (no such data; tone needs a language model); Suggested reply and "likely match" (B3 card 10, a language model) |
| 7 | Help tickets | 3, #193 | 36 of 85 | Matching, with lines left alone | Merge (decision 40); category and tone tags; the "what Taper expects tomorrow" bar (a forecast) |
| 8 | Customer | 4, #194 | 31 of 71 | Matching, with lines left alone | Satisfaction (no data); "Likely to renew" (B3 card 9); invite links and "and invoices" in the logins note (decision 40); the mock's role names (decision 39) |
| 9 | Customers | 4, #194 | 32 of 64 | Matching, with lines left alone | Satisfaction (no data); tone in the health note (no tone data) |
| 10 | Project | 5, #195 | 39 of 70 | Matching, with lines left alone | "82% chance" and "Likely range" (percent sure, Dec 10); the ring shows progress done |
| 11 | Projects | 5, #195 | 19 of 54 | Matching, with lines left alone | "Starts after Banking" (no links between projects); Rebalance workload opens Workload |
| 12 | Phone projects | 5, #195 | 6 of 17 | Matching | "Dates are forecasts from the Schedule's estimates" in place of "from hours logged so far" (decision 13) |
| 13 | Schedule | 5, #195; #196 | 23 of 48 | Matching, with lines left alone | "82% confidence" and "Confidence drops from 82% to 61%" (percent sure, Dec 10); "Move work to Developer 1" (Workload's Move it is the place to reassign, slice 12) |
| 14 | Workload | 12, #204 | 20 of 70 | Matching, with lines left alone | "did 3 of the last 4 ledger tasks" and "Banking improves from Mar 17 to Mar 10" (no history of who did which kind of task; the what-if stays out) |
| 15 | Overview | 6, #197 | 18 of 52 | Matching, with lines left alone | Minutes per task (Desk records no task lengths); "A suggested reply is ready" (a language model); "Match 3 bank lines … 94% to 99% sure" (no bank screen, percent sure) |
| 16 | Books | 6, #197 | 18 of 53 | Matching, with lines left alone | "with the range Taper expects" and the "Low $44.9k" band (Cash ahead counts only money already known, decision 24) |
| 17 | Statements | 6, #197 | 27 of 70 | Matching | Balance sheet lines use the chart's account names; the period picker stays (decision 24) |
| 18 | Invoices | 7, #198 | 31 of 66 | Matching, with lines left alone | "Paid, at the bank" (no bank screen); "Turn on automatic reminders" and "Preview the reminder" (decision 23); the example "Posted to the ledger" card (each invoice shows its own) |
| 19 | New invoice | — | 10 of 42 | **Left alone** | The whole screen is change request B2 ("pick the work to bill"), which Michael hasn't decided; the build's line form stays |
| 20 | Collections | 7, #198 | 30 of 59 | Matching | "Open ticket" on an on-hold row opens the row |
| 21 | Bills | 7, #198 | 19 of 59 | Matching, with lines left alone | "Forward a bill by email" and "Read from an email attachment" (emails into Desk aren't read, decision 35); "Taper read these fields" and its percentages; "Vendor bank details are unchanged" (no supplier bank details); "Ask about the duplicate"; "Payment is scheduled for Dec 22" (bills are paid in runs, decision 21); Reject is the build's Send back |
| 22 | Phone approve | 7, #198 | 11 of 21 | Matching, with lines left alone | "Budget this month" (no budgets, decision 24); "Ask about the duplicate" |
| 23 | Expenses | 7, #198 | 33 of 54 | Matching, with lines left alone | "Add a receipt": forward by email (decision 35), photo and file drop (decision 40); "Receipts are attached" (a receipt is a typed note); "Ask Michael" and "Mark as personal" |
| 24 | Suppliers | 7, #198 | 14 of 29 | Matching, with lines left alone | "Bank details changes ask for a second person to confirm" (no supplier bank details) |
| 25 | Board | 8, #200 | 25 of 72 | Matching, with lines left alone | The "3 of 5" subtask bar (no subtasks, decision 40); "Reuse the fix from TD-19" (decision 38); "Doing" stays "In progress" (decision 8) |
| 26 | Backlog | 8, #200 | 26 of 69 | Matching, with lines left alone | The auto-plan card (decision 38) |
| 27 | My tasks | 8, #200; **14** | 18 of 26 | Matching | Fixed in this slice (above) |
| 28 | Phone tasks | 8, #200 | 7 of 22 | Matching | "Start with …" shows when the critical path gives one |
| 29 | Pipeline | 9, #201 | 40 of 60 | Matching, with lines left alone | "Odds come from how similar deals … ended up" reads that odds are fixed per stage (decision 18); "Close 40% less often" (no stage history is kept) |
| 30 | Leads | 9, #201 | 41 of 59 | Matching, with lines left alone | "Call Redline Auto Wraps today" (B3 card 7, needs demo usage data) |
| 31 | Targets | 10, #202 | 24 of 56 | Matching, with lines left alone | Edit targets (decision 40); Satisfaction (no survey data); "Target 100%" notes; "Clocks pause while a ticket waits" (not a rule here) |
| 32 | Client access | 10, #202 | 30 of 91 | Matching, with lines left alone | Invite many, Resend, invite links, "Using the second step" (decision 40) |
| 33 | Client roles and security | 10, #202 | 18 of 40 | Matching, with lines left alone | Invoice, project-status and hours rows (a client can't see them); second step, allowed domains, company sign-on, Portal look (decision 40) |
| 34 | Client view (portal) | 11, #203 | 13 of 34 | Matching, with lines left alone | "These may already answer it" help articles (none exist); the reply-time promise (targets stay private) |
| 35 | Client ticket chat | 11, #203 | 12 of 48 | Matching, with lines left alone | Attach a file (decision 40); "This may help"; Handled by, Next reply, Also on this request (the team's names and targets stay private) |
| 36 | Phone client | 11, #203 | 2 of 14 | Matching, with lines left alone | The per-request status sentences ("We need the ship-to address…"): the team writes none. The header (logo, name) sits outside the page text read here, so few lines count |
| 37 | Client sign in | 11, #203 | 7 of 9 | Matching, with lines left alone | "Email me a sign-in link instead", "Forgot password" and the second-step sentence (decision 40) |
| 38 | Access (Who can do what) | 13, #205 | 37 of 52 | Matching, with lines left alone | The Contractor column and "ends Jan 31" (decision 39); "Bills over $5,000: two approvals" (decision 21); "Only an owner can lock or reopen a month" (partners and owners close); "Remove approve from Team" (decision 16 stops it already); "use two-step sign-in" (decision 40) |
| 39 | Ideas | 12, #204 | 26 of 50 | Matching, with lines left alone | "Demand now comes from tickets" (matching ticket text by meaning needs a language model) |
| 40 | Make a decision | 12, #204 | 22 of 37 | Matching, with lines left alone | "Ask a question" (decision 40); "If you approve" (the idea what-if, Dec 10); Undo (approved and declined are final, decision 16) |
| 41 | Roadmap | 12, #204 | 8 of 33 | Matching, with lines left alone | The idea row, "Forecast Jul 17" and "Adding the idea moves Wave 1" (the idea what-if, Dec 10). Month labels and bars are drawn, not read as text |
| 42 | Weekly update | 12, #204 | 12 of 39 | Matching, with lines left alone | Tone, "Friday, 4:00 pm" and Undo send (decisions 15, 40); "Replies come back to this page" (decision 35); "To: 4 partners" reads "The team, N people" (decision 35) |
| 43 | Reports | 13, #205 | 32 of 72 | Matching, with lines left alone | The burndown's shaded range (percent sure, Dec 10); targets in plain hours read as business hours (decision 34) |
| 44 | Settings | 13, #205 | 35 of 36 | Matching | — |
| 45 | Outbox | 10, #202 | 18 of 37 | Matching | — |

**The shell (every desktop screen, slice 0, #190):** matching, with the search box, the bell and the workspace switch left alone (decision 40), and Password and Sign out kept in the account menu.

**Totals:** 44 screens matching (8 with every line built, 36 with lines left alone for the reasons above), 1 screen left alone (New invoice, change request B2).
