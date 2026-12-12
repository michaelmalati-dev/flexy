# B4 slice 8: Board with card detail panel, Backlog, My tasks and Phone tasks

Checked on Dec 11, 2026 against the canvas artboards `Board`, `Backlog`, `My tasks` and `Phone tasks` and their spec lines, at 1280 px and 375 px. The build ran with the seed data plus a few extra items, capacities and time off (Priya off on the sprint's last day), signed in as the owner (Board and Backlog) or as a member (My tasks).

- `sheet-*.png` puts the canvas beside the build: Board (panel open), Backlog and My tasks at 1280 px, Phone tasks at 375 px. The canvas draws no Board or Backlog at 375 px, so `board-375.png`, `board-panel-375.png` and `backlog-375.png` show the build alone.
- `overflow.txt` gives the extra page width at each: all 0 px.

Marks: [x] on the running screen, [~] there but worded or drawn differently (reason), [-] left out (reason).

Rules kept: Board keeps four fixed columns, cards by priority then number, no manual order, one active sprint (decision 8). Epic is a project (decision 44). Points capacity is its own table, migration 0078 (decision 41). No percent-sure figure anywhere.

## Board

- [x] Sprint name as the heading with "Dec 5 to Dec 18, day 7 of 14"; Complete sprint and Create buttons
- [x] Progress card: "N of P points done", bar with the pace marker, "Pace line: X"
- [x] "Taper expects X of P points to finish. TD-n is the one likely to carry over." Plain pace carried over the days left, shown from day 3; before that "Taper forecasts the finish from day 3". Carry-over candidates are not-started cards from the lowest rank up until their points cover the shortfall.
- [x] Burndown sparkline (points left each day, from the day items were finished)
- [x] Chips Everyone, Mine, Bugs, From tickets, Blocked; Group by epic; "Sorted by priority, then number"
- [x] Cards: epic tag (project; "Bug" for a bug in no project), TD-n, title, points, avatar, "Blocks N tasks", "Waiting N days" (in review), "Likely to carry over", "From ticket HELP-n", due day from the project schedule, "Done Dec 12" on done cards
- [~] "Doing" column stays "In progress" (decision 8)
- [-] "3 of 5" subtask bar: the build has no subtasks (decision 40)
- [-] "Reuse the fix from TD-19" card in the panel (decision 38)
- [~] Panel: a right-hand panel named TD-n with Status, Assignee, Priority, Points, Linked ticket first, as the mock. Linked ticket shows HELP-n without the company. The build's own fields (Kind, Sprint, Project, Description, History) sit below under "More on this item" (decision 46). The one-line activity sentence is the latest change.
- [~] Each card keeps a Move select so a card can move without dragging (keyboard and phone)
- [~] The mock's search box and bell are not part of this slice

## Backlog

- [x] "Backlog and sprints" / "Plan the next sprint from approved work"; Create
- [x] Epics card: each project with "N% done, M tasks left", plus a Bug epic
- [x] Capacity card for the next planned sprint (else the active one): points assigned against points each person can take, orange when over; "not set" when none. Owners and partners get a Set button per person (member sees none).
- [x] Sprint heading "Sprint N, dates" with "X of Y points" (Y is the team's total capacity once set); Start sprint / Complete sprint
- [x] Columns drag handle, Key, Title, Epic, Priority, Points, Assignee, Ready (Ready, Needs estimate, "Away Dec 18" or "Away Dec 24 to 27" from time off inside the sprint)
- [x] Drag a row to another sprint or the backlog; the panel's Sprint select does the same by keyboard
- [x] "Backlog / Approved work, in rank order"
- [-] The auto-plan card (decision 38)
- [~] New sprint, the project filter and completed sprints stay below the mock's content (decision 46)

## My tasks (desktop)

- [x] Table Item, What, Project, Status, Priority, Points ("3 pts", "1 pt"), sorted priority then number
- [x] New work item button (assigned to me); row title opens the panel, where status changes
- [x] Footer "Only work assigned to you. Done items are not shown."
- [~] The Start and Done buttons are gone; status moves in the panel

## Phone tasks (375 px)

- [x] "N open, M due this week" (overdue counts as due)
- [x] "Start with" suggestion card kept from slice 2
- [x] Sections "Due this week" and "Later"; cards with a checkbox (marks the task done), title, "Project, N hours left" (estimate less time logged), a date pill (red overdue, indigo this week, grey later)
- [~] A task in no project reads "No project"

## Checks

See the pull request for typecheck, lint, unit, database and `pnpm desk:e2e` results.
