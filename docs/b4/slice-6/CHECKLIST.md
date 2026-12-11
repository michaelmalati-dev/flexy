# B4 slice 6: Overview, Books and Statements

Checked on Dec 11, 2026, signed in as the owner with the seed data, against the canvas artboards `Overview` (Main), `Books` and `Statements` and their spec lines at 1280 px and 375 px. The canvas was rendered from its artboard files in the canvas viewer.

- `sheet-overview.png`, `sheet-books.png` and `sheet-statements.png` put the canvas beside the build at both widths.
- `overflow.txt` gives the extra page width at each: all 0 px.

Marks:
- [x] on the running screen
- [~] there, but worded or drawn differently, with the reason
- [-] left out, with the reason

## Overview

- [x] "Here is where things stand", with the day under it ("Friday, Dec 11")
- [x] Create (+). It opens the same choices as the top bar's "+ New", and each opens its screen with the form open.
- [x] Number cards, each with a sparkline, and each opening the screen behind it:
  - Cash in the books: cash at the end of each of the last eight weeks. "Down $2,560 this week" is an amber pill, green when up.
  - Open tickets: tickets opened each of the last 7 days. "First replies on time: 94%" is a plain line, as drawn.
  - "Sprint N points done", "24 of 42": points done by each day of the sprint. "3 points ahead of pace" is a green pill, amber when behind.
  - "<project> forecast", "Jul 9": hours logged on the project each of the last six weeks. "9 days after the Jun 30 target" is an amber pill, green when on time.
- [~] The forecast card's sparkline is hours logged, not past forecasts: the Schedule keeps no forecast history (decision 13).
- [x] Card "Today, in the order I would do it", "Ranked by deadline, money at stake and who is waiting". Each row has a numbered circle (the first one dark), the task, the line under it and Open.
- [x] The suggestion cards (slice 2) in the right column, beside Today.
- [~] A Late pill shows on rows past their target. The canvas shows none, but the build ranks by it (decision 26).
- [-] Minutes per row ("5 min", "2 min"): Desk records nothing about how long a task takes, so any figure would be an invented guess.
- [-] "A suggested reply is ready." needs a language model (B3 card 10). "Match 3 bank lines … 94% to 99% sure": there are no bank screens and no percent-sure figures (Dec 10).
- [x] Kept from the build, below (decision 46): "Worth a look", for projects forecast late and people over capacity.
- [~] On a phone the suggestion cards come before Today, as they did before this slice.

## Books

- [x] "Books for Taper". The subtitle is "December so far. Every number comes from the ledger when you open this page." The canvas's "Example numbers" doesn't apply to real data.
- [x] Enter a bill (bill icon) and New invoice (+), for members and above
- [x] Number cards with sparklines and pills. Each sparkline is the last eight weekly balances, except Profit's, which is the last six months.
  - Cash in the books: "Down $X this week", amber, or green when up.
  - Customers owe us: "$X is late", red.
  - We owe: "N bills need approval", amber.
  - Profit this month: "$X below last month" (or above), gray, against the same days of last month (decision 24).
- [x] The four amounts are whole dollars, with cents only when there are some, on one line beside the sparkline at both widths.
- [x] Cash chart: next 13 weeks, a $k axis, week dates, and the low point marked with a dashed amber line and "Low $2.5k". Below it: "Cash stays above $X through <date>. The low point is the week of <date>."
- [~] It's titled "Cash ahead", subtitled "Next 13 weeks, in thousands, from money already known", and drawn as bars. The canvas's "Cash forecast … with the range Taper expects", its line and its band are left out, because Cash ahead counts only money already known (decision 24). Late invoices are named apart, as before.
- [x] "What customers owe", "$X in total": bars for Not due (pale), 1 to 30, 31 to 60 and Over 60 (red when owed), and "See the N invoices"
- [x] The suggestion cards in a row (slice 2: possible duplicate, will likely pay late; "spending is up" when the data shows it)
- [x] Expenses card: a ring "3 of 5" (expenses waiting, of this month's), "3 expenses are waiting for approval, $545.80 in total. One card charge has no receipt.", and Review expenses across the card
- [x] Kept from the build, below (decision 46): "Needs someone", for bills to approve, possible duplicates and collection steps. The expense lines moved into the Expenses card.
- [x] On a phone the chart keeps its size and scrolls sideways inside its card (QA round 4, M-13).

## Statements

- [x] "Statements for Taper", with "December so far." (or "November.", "2026 so far.") at the start of the subtitle
- [x] Export CSV with the download icon. It exports the open tab, as before.
- [x] Tabs Profit and loss, Balance sheet, Cash flow
- [x] The suggestion card above the table (slice 2's B3 card 4, when spending is up)
- [x] Columns Account, Actual, Last month, Difference, Last 6 months
- [x] Each account's sparkline is its last six months, the last one up to the range's end. It is green when the change is good news and orange when not. The difference is green or red the same way.
- [x] Revenue, Spending and Profit rows in bold
- [x] "Balance sheet, today" card beside the table:
  - each asset, then Total assets;
  - each liability, then Owner's equity (equity with profit not yet closed);
  - Liabilities and equity;
  - a Balanced pill, or a red "Out of balance by …".
- [~] The card's lines are the chart of accounts' names ("Operating account", "Accounts receivable"), not the canvas's plain words ("Cash", "Customers owe us"). The ledger names the accounts.
- [x] Footer "Every number opens the journals behind it. Posted journals can only be reversed, never changed."
- [x] Kept from the build (decision 46):
  - The period picker. For a year or picked dates, the column reads "Period before".
  - The Balance sheet and Cash flow tabs.
  - The journal lines behind each account.
- [~] Account names stay links to their journal lines, drawn in the text colour.

## Data and rules

No migration. Everything is worked out on read from posted journal lines (decision 24). The server now also gives:

- the Books overview's weekly balances, profit by month, what customers owe by age, and the count for the Expenses ring;
- each profit and loss line's last six months;
- Overview's sparkline series.

Ledger rules, closed months and CSV exports are unchanged.
