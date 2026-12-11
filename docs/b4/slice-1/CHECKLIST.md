# B4 slice 1: Time, Time entry, Timesheet approvals, Time report, phone timer

Checked against the canvas artboards `Time`, `TimeEntry`, `TimeApprove`, `TimeReport` and `PhoneTimer` at 1280 px and 375 px on Dec 11, 2026. Screenshots in this folder; `overflow.txt` lists the page's extra width at each (all 0 px). Example data in the canvas (Acme Supply, Developer 1) is the seed's own data here.

Mark: [x] on the running screen; [~] there, worded or drawn differently for the reason given; [-] left alone or out, with the reason.

## Time

- [x] "Time", "Week of …" (phone: "Today, …"); Report, Approvals (partners and owners), Add a row
- [x] Logged this week + sparkline "Hours per day" + "N h left to log"
- [~] On product work + sparkline "Product share": the note is "N of M h". The canvas's "Target 60%" names a target the build doesn't have; a target would be a new setting (decision 3)
- [x] Cost of this week + "N h at $90 loaded"
- [x] Missing timesheets + "<names>, last week" (partners and owners: members see only their own time, decision 9)
- [x] "Week of …", "Hours by task. Click a cell to edit it.", the person's name
- [x] Grid: Task, the days, Total; the task, its key line ("TD-28 · Documents and payments", "HELP-2 · …", "MTG · Meetings", "ADM · Admin"), Product or Internal tag; cell tiles; the totals row
- [~] Days: Monday to Sunday. The canvas draws Monday to Friday; Saturday and Sunday stay (decision 9). Future days' cells can't be opened
- [x] Click a cell: one entry opens it, none opens a new entry for that task and day, several list them
- [x] Timer: 0:00:00, Nothing running, "Start on TD-…", running time in indigo, "Running on …", Stop and save (Discard kept from the build)
- [x] Submit this week: Logged "N of 40 hours" (the person's weekly hours from Workload), Product work, Support, Meetings and admin; "A partner approves timesheets. Nobody approves their own."; Submit for approval
- [~] "Submitted. Waiting on a partner or owner, who approves your hours. The week is locked until then." The canvas names Developer 1; only partners and owners approve (decision 9)
- [-] Recall: a submitted week is locked (decision 9)
- [x] Where the hours went: bars for product work, support, client work, meetings, admin, other
- [x] The rules line under the screen, word for word
- [-] "Taper drafted 6.5 hours from your activity" (B3 card 5): needs commit and calendar tracking (Michael, Dec 11, decision 1)

## Time entry

- [x] "Time entry", "Back to the week"; "2.5 hours on TD-31"; "<task> · <project> · <day>"; status pill
- [x] Note, Length; Day kept (the build's)
- [x] Counts as: Client work "Counts toward <project> and any client it is for", Internal "Counted as team cost only"
- [x] Which client, with "$140 an hour" beside it (B1)
- [x] Save, Delete; work item and ticket kept from the build; "What it was" (Meetings, Admin, Other) for internal time (decision 4, migration 0073)
- [x] This entry: Cost "$225.00 (2.5 h at $90 loaded)", Counts as, Value at client rate (B1)
- [x] Week, Approver, Status "Locked until reviewed"
- [~] Approver: "A partner or owner" (decision 9)
- [-] Start, End, Split the entry, History: new features, kept out (decision 3)
- [-] "Where this entry came from": card 5 (decision 1)

## Timesheet approvals

- [x] "Timesheet approvals", "Week of …. You cannot approve your own hours."
- [x] Approve all clean ones (submitted, someone else's, within their weekly hours)
- [x] Person (avatar), Hours, Note ("31 product, 9 other", "1.5 h over 40, …"), Review; "Not submitted"
- [x] Kept from the build: the week arrows, the review panel with Approve and Send back with a reason, and "Also waiting" for other weeks
- [-] Remind, "overtime needs a reason": a new email and a new rule (decision 3)
- [ ] "Developer 2 logged 1.5 hours over 40" card: slice 2 (extra data-ready cards). Its line "adds $45 to payables" is left alone: time is never posted

## Time report

- [x] "Time" crumb, "Time report", "From and to dates, grouped by customer, project or person.", Export (CSV), Time
- [x] Hours logged + sparkline + "Up/Down N% on the days before"
- [x] On product work + sparkline; Cost of hours + "$90 an hour, loaded"; Capacity used + "N of M hours"
- [x] Card 6 "<project> has used N% of its hours", "At this pace …", Because "N of M hours used with P% of the tasks done.", See the project, Raise the budget, Dismiss
- [x] Tabs By customer, By project, By person (By work item kept from the build); Customer, Time, Approved, Cost, Entries
- [x] Person, Logged, Product, Other, On product work (bar), Flag ("N h over weekly hours", "Timesheet missing")
- [x] Client hours at their rates (B1): rows "12 h at $140", Value, the cost sentence
- [~] "Up 7% on last month": the comparison is with the same number of days before the range, which is what the range picker allows

## Phone timer (375 px)

- [x] "Today, …", the big timer, the task, Stop and save (or Start on …)
- [x] Today so far: each entry's hours and the Total
- [ ] "You usually log Fridays" card: slice 2 (extra data-ready cards)

## Shared

- [x] Table headings in sentence case, as on every canvas screen
