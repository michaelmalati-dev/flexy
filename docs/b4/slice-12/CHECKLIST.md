# B4 slice 12: Workload, Weekly update, Ideas, Make a decision, Roadmap

Checked on Dec 11, 2026 against the canvas artboards `Workload`, `Update`, `Ideas`, `Decision` and `Roadmap` and their spec lines at 1280 px and 375 px, with the seed data, signed in as the owner (and as the member for `update-member-1280.png`).

- `sheet-*-1280.png` put the canvas (left) beside the build (right). The other `*-1280.png` and `*-375.png` are the build alone; the canvas draws none of these screens at 375 px.
- `overflow.txt` gives the extra page width at each: all 0 px. On a phone the Workload grid and the Roadmap chart scroll inside their card, with a "Swipe sideways" line.

Marks: [x] on the running screen, [~] there but worded or drawn differently (reason), [-] left out (reason).

Rules kept: decision 14 (the load is worked out on read; Move it is the board's own reassignment under the person's login), decision 15 (drafted on read, saved when edited, one per week, partners and owners publish and it is final), decision 16 (only partners and owners decide, never their own idea or one they changed; a decline needs a reason; approved and declined are final), decision 17 and 37 (each project's own target and its milestones), decision 35 (a published update is emailed to the team once, through the outbox), decision 39 (the build's role names), decision 40 (no scheduled sends), decision 46 (build-only sections below the mock's content).

New: person skills (decision 41), migration `0079_desk_person_skills.sql`: up to six short skills per team login, set by partners and owners, read by the whole team, team-only in the database like points capacity (0078).

## Workload

- [x] "Workload" / "Hours of assigned work against hours available, by week"
- [x] "Dec to Jan" button with the calendar icon: the months the four weeks run across; it opens Four weeks earlier, From this week, Four weeks later (the build's paging)
- [x] "+ Add time off" (opens the build's time off form)
- [x] Legend with the canvas swatches: Under 70%, 70 to 89%, 90 to 100%, Over capacity (orange)
- [x] "Week of …" columns; a row per person with avatar, name and the line under it: skills ("Banking, ledger"), or the role when none are set ("Owner", "Viewer")
- [x] Cells in the canvas colours with the percent in bold and "N of Mh"; "Off" in grey when there are no hours; a cell opens that person's week (the build's "Give to" list)
- [x] "Holiday time off is already taken out of capacity."
- [x] Side column "Ways to fix Dec 14": "Move <item> to <person>" with "N hours. <person> has N free and lists ledger in their skills." and Move it; "Give N hours to <person>" with "<person> is at N% but doesn't list ledger in their skills." and See details (opens the over-capacity week); after Move it, "Moved. TD-n is with <person> now. … for the week of …" and Undo, which gives the work back
- [~] The option sentences say what Desk knows: skills listed, free hours and the percent. "did 3 of the last 4 ledger tasks" and "Banking improves from Mar 17 to Mar 10" are not worked out (no history of who did which kind of task; the what-if forecast stays out, Dec 10). The card keeps its "Because" line and Dismiss (B3 rules 2 and 4), which the canvas leaves off this card.
- [~] Four weeks fit at 1280 px (the canvas's own grid scrolls at that width); on a phone the grid scrolls inside its card
- [x] Below the mock (decision 46): "Hours and skills", hours a week and skills per person, which partners and owners change and everyone on the team reads

## Weekly update

- [x] "Weekly update" / "Written for partners from live data. Edit anything before it goes."
- [x] "Update for the week of Dec 7" / "Drafted by Taper from N tasks, N tickets and the schedule" while nobody has saved this week's update (decision 15); a saved one says who drafted or published it and when
- [x] Health pill (On track, At risk, Late) on the right
- [x] Summary, then Done this week, Next week, Risks (with "Fix on Workload." after the first) and Decisions we need (each with "Decide."), as lists with the canvas's chevrons
- [x] Decisions we need is now drafted from ideas waiting for a decision, best score first: "Approve bills from a phone: 3 tickets from 2 clients, 2 weeks of work."
- [x] "Send this update": To, When, "Send now" (partners and owners; it saves this week's draft if needed and publishes it). A member sees "A partner or owner sends it. Until then it is a draft."
- [~] To reads "The team, 4 people": a published update is emailed to everyone active on the team (decision 35), not only partners
- [~] When reads "Within 5 minutes of sending": the outbox sends every five minutes. "Friday, 4:00 pm" is a scheduled send (decision 40)
- [-] Tone ("Plain and short", needs a language model), "Undo send" (publishing is final, decision 15), "Replies come back to this page" (replies to an email are not read, decision 35)
- [~] "Preview" shows while editing and switches between the form and the update as it will read (there is nothing to preview otherwise)
- [x] Numbers card: Tasks finished, New tickets, the latest forecast finish (here "Documents and payments forecast"), Hours logged
- [~] It is titled "Since Monday" for this week (a week runs Monday to Sunday, decision 9) and "In the week of …" for an earlier one; the forecast is one date, not the canvas's "Jul 2 to Jul 9" range (no percent-sure ranges, Dec 10)
- [x] Below the mock (decision 46): "All updates", every week's update, with this week's unsaved draft first
- [x] Fixed on the way: the old screen said "Nothing is emailed" next to Publish; publishing has emailed the team since #171

## Ideas

- [x] "Ideas" / "Score is reach × impact × how sure we are, divided by weeks of work"
- [x] "Sort: score" with the filter icon (Score, highest first; Newest first) and "+ Add idea"
- [x] Tabs Needs a decision, Approved, Parked, Declined with counts
- [x] Table: Idea with "who, date" under it, Demand from tickets as a pill (indigo when two or more clients ask), Reach, Impact, Sure, Weeks, Score in bold, Status pill, and Decide for a partner or owner who may decide it
- [~] Each tab lists its own ideas; the canvas lists parked ideas under "Needs a decision" too
- [-] The suggestion card "Demand now comes from tickets" (matching ticket text by meaning needs a language model; tickets are linked by hand, decision 16)

## Make a decision (the idea page)

- [x] "Ideas" crumb, the idea's title, "Idea submitted by <name> on <date>", "Waiting on you" pill for a partner or owner who may decide it (otherwise the idea's status)
- [x] The problem, What we would build, It is done when, What clients said (one grey box per linked ticket: "<company> asked: “<subject>” HELP-n")
- [x] "Your decision": Approve and add to backlog, Not now (only while it needs a decision), Decline; "<name> did not submit this idea, so you can approve it. One owner or partner approval is needed."
- [~] Decline asks "Why not?" before it goes through, because a decline needs a reason (decision 16). Once decided, the card says who decided, when and why, and "This is final" for approved and declined; there is no Undo (approved and declined are final). A parked idea can be decided again.
- [x] "Score": Reach, Impact and Sure bars out of 5, "5 reach × 4 impact × 4 sure ÷ 2 weeks" and the score
- [-] "Ask a question" (no question thread on ideas, decision 40), "If you approve" (the idea what-if, Dec 10) and "Taper tells those clients it is not planned" (not an email in decision 35)
- [x] Below the mock (decision 46): "Linked tickets" with Remove and Link ticket, and Edit idea in the header, for those who may edit

## Roadmap

- [x] "Roadmap" / "Forecast from the schedule, shown against the <date> target": the last target among the projects shown
- [x] "Share" with the mail icon (opens Updates, as the project page's Share does, decision 15)
- [x] Month labels with lines down the chart; a row per project, "M2 Documents and payments" (the project code, decision 41); bars from start to the forecast finish in indigo, orange when forecast past the target, pale for planned
- [x] "Target <date>" as a dashed line and "Forecast <date>" as a solid line across every row (orange when the last forecast is past the last target)
- [~] Each project also keeps its own target as a small dark tick and its milestone dots (decisions 17 and 37), and a dotted line marks today; a legend under the chart says so
- [x] The target-missed suggestion card (B3 card 12) under the chart, when a project is forecast late
- [x] Below the mock (decision 46): the build's one-line summary and "Milestones ahead"
- [-] The "Approve bills from a phone" idea row, "Forecast Jul 17" and "Adding the idea moves Wave 1 to Jul 17" (the idea what-if, Dec 10)
