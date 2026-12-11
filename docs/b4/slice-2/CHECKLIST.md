# B4 slice 2: suggestion cards, data-ready

B3 cards 1, 2, 3, 4, 8, 11 and 12, and the eleven extra data-ready cards of decision 38, each where the canvas draws it. Card 6 came with slice 1. Checked against the canvas "Taper Desk: complete mockup" and the spec's card lines at 1280 px and 375 px on Dec 11, 2026, with the seed data.

`sheet-<screen>.png` puts the canvas artboard beside the build at 1280 px and at 375 px. `overflow.txt` gives each screen's extra page width at both sizes: all 0 px.

Marks: [x] on the running screen; [~] there, but worded, drawn or placed differently, with the reason; [-] left out on purpose, with the reason. "Tests only" means the seed has no data that brings the card up, so its words, dismissal and who sees it are covered by `packages/desk/test/b4-suggestions.test.ts`.

## Every card

- [x] Sparkle tile, title, body, "Because" line, buttons, Dismiss (slice 0's kit card)
- [x] Worked out when the screen is read, from Desk and ledger data only. Nothing is stored except who dismissed what (B3 rule 1)
- [x] Every card has a "Because" line naming its data (rule 2)
- [x] No "N% sure" anywhere (rule 3). Tests check the no-slack, over-hours and late-payer wording
- [x] Dismiss hides a card for that person until the data behind it changes, through the fingerprint in migration 0072 (rule 4). Tests cover each card: dismissed, still hidden when asked again, back with a new fingerprint when its data changes, still shown to anyone else
- [x] Only roles that can act on a card see it (rule 5, `CARD_NEEDS`). A client is refused. A viewer sees only "Spending is higher", because reading the journals is its action
- [x] A card never changes anything by itself. Its buttons open the screen where the person acts. The one exception is Workload's "Move it", which sends the same reassignment the board sends, as that person
- [~] The canvas puts a "Later" tag on each card. It is left off, because the card is now built
- [~] At most three cards on a screen, the most the canvas draws on any one

## B3 cards

| # | Screen | Card | State |
|---|---|---|---|
| 1 | Collections | "Call Initech before sending the 30-day notice" | [x] [~] Its "Because" names days late, open tickets and the last reminder. There is no usage or failed-payment data (B3 table). The canvas puts the card in a right-hand column, which comes with Collections' layout in slice 7. "Plan the call" and "Send the notice anyway" become "See the invoice" and "Open their tickets", since the steps are logged on this same screen |
| 2 | Bills, Books, Overview, phone approval | "Possible duplicate bill" | [x] "Compare the two" opens the bill. [~] "Not a duplicate" is left out: Dismiss does the same, and approving a possible duplicate stays a choice made on the bill (decision 21) |
| 3 | Expenses | "One card charge has no receipt" | [x] "Open the charge". [-] "Ask Michael" and "Mark as personal" would be a new message type and a new expense state (decision 40) |
| 4 | Statements, Books | "Spending is $N higher than last month" / Books' "<account> is up N%" | [x] Tests only (the seed's spending isn't higher this month). [~] The cause sentence ("grew when Acme added 3 users") can't be worked out from the books, so the card names the line that moved most and how little the rest moved |
| 8 | Pipeline | "Pioneer Oilfield Services has gone quiet" | [x] "Log contact" opens the deal. [-] "Close 40% less often" needs the stage history of past deals, which isn't kept. "Draft a follow-up" and "Offer a call" need a language model or a new email |
| 11 | Workload | "Move <task> to <person>" (canvas: "Ways to fix Dec 20") | [x] Tests only (the seed has nobody over capacity). "Move it" reassigns, then the card shows "Moved. TD-n is with <person> now." [~] It suggests whoever has the most free hours that week: there are no skills tags (decision 41's skills field comes with slice 12). The canvas's side column comes with Workload's layout in slice 12 |
| 12 | Roadmap, Overview, Projects | "<project> lands N days late as things stand" / Projects: "<project> is forecast for <date>, N days after the target" | [x] Tests only (the seed's projects are on time). Its "Because" is the schedule's own reason for the date |

## Extra data-ready cards (decision 38)

| Screen | Card | State |
|---|---|---|
| Bills | "Suggested coding" | [x] Tests only (the seed's bills use their supplier's usual account). [~] It comes from the supplier's usual account, not "the last 6 bills". "Accept coding" becomes "Change the coding", which opens the bill |
| Books, Invoices, Overview | "Globex will likely pay late" / Invoices: "Remind <customer> about <invoice> today" when overdue / Overview: "will probably pay late" | [x] It needs at least 3 paid invoices averaging 7 or more days late. "Send a reminder" opens Collections |
| Client access | "<person> at <company> has not signed in for N days" | [x] Tests only (the seed's logins are new). [-] "the customer health score" has no data (decision 40). "Draft a check-in" needs a language model |
| Customers, Tickets | "Acme Corp opened 3 tickets this week" | [x] [~] It uses ticket volume and payment history. Tone and topics need a language model. The Tickets card moves beside the "Tickets per day" chart in slice 3 |
| Phone tasks (My tasks at 375 px) | "Start with <task>" | [x] Phone only, as the canvas draws it. Its "Because" is "TD-n is on the critical path" |
| Phone timer (Time at 375 px) | "You usually log <weekday>s" | [x] Tests only (the seed has two weeks of time, not six). Shown for a weekday when 4 of the last 6 weeks were logged and at least an hour is missing against the usual |
| Reports | "Cycle time is up because review is slow" | [x] Tests only. [-] "Rebalance reviewers" has no feature behind it, so the card's button opens the board |
| Schedule | "No slack on the orange path" | [x] [-] "Release is Feb 2 with 82% confidence" becomes "Release is Feb 2." (percent-sure stays out). "Try the what-if" becomes "Open Workload", since the what-if is on this same screen |
| Targets | "Most missed replies happen between 12 and 2 pm" | [x] Tests only. [-] "Stagger the lunch break" has no feature behind it, so the button opens the tickets |
| Timesheets | "<person> logged N hours over <weekly hours>" | [x] Tests only (the seed's sheets are within their hours). "Review" opens that person's week on the same screen. [-] "Approving it adds $45 to payables" is left out, because time is never posted (B1 rule 8). "Ask why" would be a new email type (decision 40) |
| Overview | "Clients keep asking for “<idea>”" | [x] It uses tickets linked to the idea by hand, with each client counted once. [-] "matched them on meaning" needs a language model |

## Placement

- [x] Overview: "Today, in order" on the left and the cards in a column on the right, as on the canvas. Below 1100 px the cards come first, in one column
- [x] Books: three across, under the cash chart
- [x] Pipeline, Customers, Statements, Projects, Schedule, Roadmap, Expenses, Invoices, Bills, Targets, Reports: full width, under the screen's number cards, tabs or chart
- [~] Collections, Workload, Tickets, Expenses: the canvas's side columns or chart neighbours come with those screens' own slices (7, 12, 3, 7). Until then each card sits full width in the same part of the page

## Seed (example data, so the cards show)

A third Acme ticket, a 35-day-late Initech invoice with no hold, three Globex invoices paid about 19 days late, and the phone-approval idea linked to a Globex ticket as well.
