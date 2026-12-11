# B4 slice 7: Invoices, Bills, phone approval, Expenses, Collections and Suppliers

Checked on Dec 11, 2026 against the canvas artboards and their spec lines at 1280 px and 375 px. The artboards are `Invoices`, `Bills`, `Approve a bill on a phone`, `Expenses`, `Collections` and `Suppliers`, and the canvas was rendered from its artboard files in the canvas viewer. The build ran with the seed data, signed in as the owner, or as a partner for Bills on a phone.

- Each `sheet-*.png` puts the canvas beside the build at both widths. `sheet-phone-approve.png` is the phone approval layout.
- `overflow.txt` gives the extra page width at each: all 0 px.

Marks:
- [x] on the running screen
- [~] there, but worded or drawn differently, with the reason
- [-] left out, with the reason

## Invoices

- [x] "Invoices", subtitle "$7,050 owed, $2,100 of it late"
- [x] Send reminders (mail icon). It shows while something is late and opens Collections, where reminders are emailed and logged (decision 23).
- [x] New invoice (+)
- [x] The suggestion card (slice 2's "will likely pay late")
- [x] Filter pills All, Draft, Owed, Paid, and "Average days to get paid: N" on the right
- [x] Customer filter (slice 4's follow-up). "See their invoices" on a customer's page opens Invoices filtered to that customer.
- [x] Columns Invoice (muted), Customer (bold), Issued, Due, Amount (bold), Status pill, Taper expects payment, and a button per row: Review (draft), Remind (late, opens Collections), Open
- [x] Status pills: Draft, Sent, "12 days late", "Paid Nov 28", and "Part paid, $X owed"
- [x] Taper expects payment:
  - "After you send it" for a draft;
  - the due date moved by how late this customer usually pays ("Jan 8, 19 days late"), never before today;
  - "Paid 13 days late" or "Paid on time" for a paid invoice.
- [~] "Taper expects payment" is a plain average of the customer's last six invoices paid in full, needing three or more. With fewer, it shows the due date, or "Not known yet" once the invoice is late. It's no prediction model and no percent sure.
- [-] "Paid, at the bank": there is no bank screen (outside the books scope).
- [-] "Turn on automatic reminders" and "Preview the reminder": reminders are one schedule, sent with "Email it" (decision 23).
- [~] "Posted to the ledger" stays inside each invoice, where the build shows its own journal, rather than as an example card under the list. The footer says so.
- [x] New invoice stays as built (B2).

## Bills

- [x] "Bills", "N in the inbox, $X in total", Enter a bill (+)
- [x] Left pane: a card titled for the tab ("Inbox", "N bills"). Each bill is a card with "<type>, <supplier>" and the amount, "BILL-n, due Dec 22", and pills Needs approval / Possible duplicate / Approved.
- [x] The tabs (Inbox, To pay, Paid, All) and the payment run stay (decision 21).
- [x] Right pane: the open bill, the first one by default:
  - "<type> bill BILL-n", "Dated …, entered by …" and the status pill;
  - an "Invoice" box with its lines and "Total due";
  - Supplier, Their bill, Due date and Coding.
- [x] Checks:
  - "Possible duplicate of BILL-n, paid", with the reason under it (warning icon), or "No duplicate";
  - "Over $500, so an owner or partner must approve", with "<person> entered it, so <person> cannot approve it." (check icon).
- [x] "Approve $2,400". It reads "Approve $2,400 anyway" for a possible duplicate, approved only on purpose and recorded (decision 21).
- [x] Once approved: "Approved by …", and "Posted: Contract developers $2,400 debit, Accounts payable $2,400 credit", with the journal and Undo approval.
- [x] The suggestion cards (slice 2's suggested coding and possible duplicate) under the open bill
- [~] "Reject" is the build's "Send back", which asks for a reason (decision 21). The bill comes back to whoever entered it.
- [-] "Ask about the duplicate": there's no one to send it to without a new message type (decision 35).
- [-] "Forward a bill by email" and "Read from an email attachment": emails into Desk aren't read (decision 35).
- [-] "Taper read these fields" with 99% / 97% / 91%: reading bills automatically isn't built, and there are no percent-sure figures.
- [-] "Vendor bank details are unchanged": Desk keeps no supplier bank details.
- [-] "Payment is scheduled for Dec 22": bills are paid in runs (decision 21).
- [x] Kept from the build, below (decision 46): Needs approval, We owe (approved) and Overdue.

## Approve a bill on a phone (decision 43)

- [x] The "Approve bills" menu item is gone. On a phone, Bills opens on "Approve a bill", "Waiting on you" ("1 of 2" when more wait).
- [x] The bill card: the amount large, the Needs approval pill, "<supplier>, due Dec 22", then Coding, Entered by and Their bill.
- [x] The "Possible duplicate" card with its Because line
- [x] Full-width buttons: "Approve $2,400" (or "… anyway"), Send back, and Next bill when more wait
- [x] "All bills" (the list) below, and Enter a bill
- [-] "Budget this month": there are no budgets in the books (decision 24).
- [-] "Ask about the duplicate": as above.
- [x] A partner who can approve nothing waiting sees Bills as on a desk, stacked.

## Expenses

- [x] "Expenses", "N this month. A person checks each one and its receipt, and it posts only once approved." and Add an expense (+)
- [~] "Receipts are attached" is not used: a receipt is a typed note in Desk, and there's no file storage (decision 40).
- [x] Number cards:
  - Waiting to approve: N, with "$X in total" as an indigo pill.
  - To pay back to people: $X, with "N people".
  - Card charges without a receipt: N, with "$X" as a red pill.
- [x] Kept from the build: "Owed on the company card" as a fourth card (decision 46).
- [x] Columns Who (bold), What (with account, receipt and date under it), Amount, Paid with, Status pill. Status reads Receipt missing (red), To pay back, On the card, Needs approval and so on.
- [~] Status words are the build's states ("On the card", not "Matched to card"). The card charge is entered in Desk, not matched from a card feed.
- [x] The suggestion card (B3 card 3) under the list
- [x] "Rules" card in the side column, with shield icons
- [-] "Add a receipt": "Forward it to receipts@" is left out (emails into Desk aren't read, decision 35), and "Take a photo" and "Drop a file" are left out (file uploads, decision 40). The receipt note stays on each expense.
- [-] The card's "Ask Michael" and "Mark as personal" need new features. The card opens the charge.
- [x] Kept (decision 46): the tabs Waiting, To pay back, On the card, Mine and All, and the payment runs.

## Collections

- [x] "Collections". The subtitle reads "$X is late. Acme's part is on hold while ticket HELP-n is open." and adds how many steps are due.
- [x] "Send all due reminders" (mail icon). It runs the same "Email it" as each row for every reminder due by email, after a confirm. It skips the 30-day call and anything on hold, and logs each step (decision 23).
- [x] "Who owes us" card:
  - "$X in total, matches receivables in the books";
  - a bar per bucket (Current, 1 to 30, 31 to 60, 61 to 90, Over 90 days) with its amount.
- [x] Columns Customer, Invoice, Owed, Late by, Next step (pill), and a button per row: Send (Email it), Plan call (opens it), Open
- [x] Side column: the suggestion card (B3 card 1) and "Reminder schedule", "The same for every customer, set once", with the five steps
- [~] An on-hold row's button is Open, not "Open ticket": a hold names the ticket's number, and its page shows the hold and Release.
- [x] Kept (decision 46): a row opens its steps, notes, hold, and "I sent it myself" / "Log the call".

## Suppliers

- [x] "Suppliers", "Who we pay. A supplier can be archived only when nothing is owed to it.", Add supplier (+)
- [x] Columns:
  - Supplier, with terms and usual account under it;
  - Type (decision 41, migration 0077);
  - Paid this year;
  - Owed now;
  - Status: Owed, Bill waiting, Active or Can be archived.
- [x] Edit and Archive. Archive shows when no bill is open, and the server refuses it otherwise.
- [x] "Changes are recorded in the ledger under the name of the person who made them."
- [-] "Bank details changes ask for a second person to confirm": Desk keeps no supplier bank details.
- [~] "Bill waiting" is added for a supplier whose bills aren't approved yet. Nothing is owed until approval, but the supplier can't be archived.

## Data and rules

- Migration 0077: `desk_supplier_type`, the dated, append-only history of a supplier's type.
  - Partners and owners set it on adding or editing a supplier. An empty type takes it away, and a retry adds nothing.
  - Team only: a client session sees and writes nothing.
  - **Run `pnpm db:migrate` by hand with this deploy (decision 36).**
- Server, on read:
  - each supplier's paid this year (payments on accounts payable; an undone approval's reversal left out) and its open bills;
  - each customer's usual days late on the invoice list;
  - expenses this month.
- Overview's "Approve bills" item now opens Bills.
- Ledger rules, approval rules, closed months, payment runs and CSV exports are unchanged.
