# B4 slice 5: Projects, a project's page, Schedule and Projects on a phone

Checked against the canvas artboards `Projects`, `Project tasks`, `Schedule` and `Projects on a phone` and their spec lines at 1280 px and 375 px on Dec 11, 2026, signed in as the owner with the seed data. `sheet-projects.png`, `sheet-project.png`, `sheet-schedule.png` and `sheet-phone-projects.png` put the canvas beside the build. `overflow.txt` gives the extra page width at each: all 0 px. The Money and Activity tabs are in `build-project-money-1280.png` and `build-project-activity-1280.png`.

Marks: [x] on the running screen; [~] there, but worded or drawn differently, with the reason; [-] left out, with the reason.

## Projects

- [x] "Projects", with the counts in words under it ("Four active, one planned"); New project (+)
- [x] Tabs Active N, Planned N, Done N
- [x] The suggestion card in the canvas's place (slice 2's B3 card 12, "<project> is forecast for …")
- [x] Columns Project (with the code, decision 41, under the name), Owner (avatar), Health (pill), Progress (bar and percent, coloured by health), Forecast (the Schedule's date and On time / N days late), Hours used (bar and "148 of 200 hours"), Trend (sparkline of hours logged each week for six weeks), Team (avatars of everyone with work in it)
- [~] Forecast for a planned project reads its Schedule date or "Not started"; "Starts after Banking" needs links between projects, which don't exist (decision 13 links work inside one project)

## Project page

- [x] "Projects" crumb, the name as the heading, the health pill and Share update
- [~] Subtitle "M2, owned by Sam Member. 1 of 4 tasks done (18%)": the canvas says "Milestone M2", but in the build a milestone is a goal inside a project (decision 37), so the code is shown on its own
- [~] Share update opens Updates: updates are weekly and company-wide (decision 15), so there is no per-project update to send
- [x] Tabs Tasks, Schedule, Money, Activity
- [x] Tasks card: "N of M done", work grouped by milestone with "Due Dec 19", each task with a checkbox (members and above mark it done or reopen it), its estimate ("12h"), the assignee's avatar and its date (the Schedule's finish, or the day it was done); done work struck through; Add task (+), which offers the work not yet in a project
- [x] Work in no milestone is listed under "Other work"; Remove stays on each row for members and above (decision 46)
- [x] Forecast card with the ring
- [~] The ring shows progress done, never a percent sure, and the text is the Schedule's forecast and the target ("82% chance of Feb 2" and "Likely range" stay out, Dec 10)
- [x] Risks card: "No slack" with the first task on the orange path and who has it, and Open workload; "Watch" for milestones forecast late or missed and work with no estimate; "Nothing at risk right now." otherwise
- [~] "who is over capacity the week of Dec 20" is not claimed: the Workload link is there to check it
- [x] Hours card: "148 of 200 hours used", the bar, and the pace sentence ("At this pace the project finishes with about 12 hours spare")
- [x] Milestones card as drawn: "Named, dated goals inside this project", Milestone, Date, State (pill), Work, Edit; Add milestone (+) full width; the note under it. Mark reached and Remove stay beside Edit (decision 37)
- [x] Schedule tab: the project's timeline and Open in Schedule
- [x] Money tab (decided in this slice): hours logged, their cost, their value at the client's rate (B1), above cost, and the budget at today's cost. Only partners and owners see it, as only they see everyone's time (decision 9); others get a sentence saying so
- [x] Activity tab (decided in this slice): changes to the project's work, newest first, from the work history
- [x] Kept from the build, below (decision 46): Details with the code, owner, customer, dates, forecast reason and budget, and Edit (the form now has Code)

## Schedule

- [x] "Projects" crumb; "Schedule for <project>"; "Orange tasks decide the finish date"
- [x] "What if <first orange task> slips 3 days?" (one click) and, while it shows, "Undo the what-if"; Share (opens Updates, as above)
- [x] Tabs Tasks, Schedule (on), Money, Activity; the others open the project's page at that tab
- [x] The timeline: a row per task with the assignee's avatar, a week axis from Sunday, the Today line and label, pale "Done" bars, orange bars on the path that decides the finish and indigo ones off it, each with its hours ("24 hours"), and a "Ready to release" row with the release diamond and "Release Feb 2"
- [x] During a what-if the earlier release shows as a hollow diamond with its date, as the canvas's "Release Feb 2" beside "Release Feb 5"
- [x] The "No slack on the orange path" card (slice 2) and the what-if card: "A 3-day slip moves the release to Feb 5", "Only the orange tasks and the release move…"
- [-] "with 82% confidence", "Confidence drops from 82% to 61%": percent-sure figures stay out (Dec 10)
- [-] "Move work to Developer 1" on the what-if card: Workload's "Move it" (slice 12) is the place to reassign
- [x] Kept from the build (decision 46): the project picker, the what-if form for any task and length, and the estimates and "waits for" table, the only place to change them

## Projects on a phone

- [x] "Projects" and the counts; a card per project with the name, health pill, a progress bar in the health's colour, and "Forecast Jun 30", "Forecast Mar 17, target Mar 3" when late, or "2 tasks overdue, owner Michael" for a late project (open work in a milestone past its date)
- [~] Footer "Dates are forecasts from the Schedule's estimates.": forecasts come from estimates, not hours logged (decision 13)
- [x] The tabs stay on a phone so planned and done projects can still be reached

## Data and rules

- Migration 0076: `desk_project.code`, optional, up to 12 letters, digits or dashes, unique in the organization whatever the case (decision 41). **Run `pnpm db:migrate` by hand with this deploy (decision 36).**
- Viewers read everything here; members and above edit projects, codes, tasks and milestones; the Money tab is partners' and owners'.
