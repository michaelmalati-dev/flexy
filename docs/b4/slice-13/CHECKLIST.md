# B4 slice 13: Reports, Settings, Access

Checked on Dec 11, 2026 against the canvas artboards `Reports`, `Settings` and `Access` and their spec lines at 1280 px and 375 px, with the seed data, signed in as the owner (and as the member for `*-member-1280.png`).

- `sheet-*-1280.png` put the canvas (left) beside the build (right). The other `*-1280.png` and `*-375.png` are the build alone; the canvas draws none of these screens at 375 px.
- `overflow.txt` gives the extra page width at each: all 0 px.

Marks: [x] on the running screen, [~] there but worded or drawn differently (reason), [-] left out (reason).

Rules kept: decision 25 (7, 30 or 90 days against the days before; Money for partners and owners), decision 29 (everyone on the team reads Settings; partners and owners change them), decision 5 and B1 (a rate change applies to time logged from then on), decision 32 (a mileage rate in force never changes; a new one is added from a later date), decision 34 (business-hours targets), decision 39 (the build's role names), decision 40 (no second step, no company sign-on), decision 46 (build-only sections below the mock's content).

New: migration `0080_desk_access_changes.sql`, an append-only list of changes to team logins (made, role changed, turned off, turned back on, a new password set by someone else), written in the same transaction as the change. It feeds "Recent changes". Team only in the database; clients' logins are not listed (they have the sign-in feed on Client access).

## Reports

- [x] "Reports" / "Last 7, 30 or 90 days, compared with the days before. Money is for partners and owners."
- [x] "Last 30 days" with the calendar icon (Last 7 days, Last 30 days, Last 90 days) and "Export" with the download icon (the tab in view as CSV)
- [x] Tabs Delivery, Support, Money (Money only for partners and owners)
- [x] "<Sprint> burndown" / "Points left each day, with Taper's forecast": axis 0 to the sprint's points, points left each day, the even pace dashed, "Today", and Taper's forecast as an orange dashed line to the last day
- [~] The forecast is the Board's plain pace (points done so far carried over the days left, as slice 8 built it); the canvas's shaded range is a percent-sure band and is left out (Dec 10). Before day 3 the subtitle says the forecast shows from day 3
- [x] "Points finished per sprint" / "<Sprint> is the forecast": a bar per sprint, the running sprint in orange at Taper's forecast
- [x] Number cards with eight-week sparklines: Median cycle time ("N% slower" or "faster"), Cards waiting in review ("Up from 0.8"), Tickets solved per week ("Up 2")
- [x] The review-slow suggestion card (B3 extra), when review is slow
- [x] "Support targets met" / "By priority, last 30 days": Priority, Tickets, Reply target, Reply met (bar and percent), Fix target, Fix met
- [~] Targets read "1 business hour", "72 business hours": targets count business hours (decision 34), not the canvas's "1 hour" and "3 days"
- [x] Support tab (decision 25): opened and solved cards, solved each week, and the same targets table; Money tab: revenue, time cost, revenue less time cost and the table by customer
- [x] Below the mock (decision 46): the window's dates, work finished, and how cycle time is measured

## Settings

- [x] "Settings" / "Everyone on the team can read these. Partners and owners change them."
- [x] "Cost and rates" / "Partners and owners can change these. A change applies to time logged from then on."
- [x] "Cost of an hour, everyone" / "Loaded cost, used for forecasts and the time report" with its box ($90)
- [x] "Default client rate per hour" / "Used for a customer with no rate of its own" with its box ($120), and who set it
- [x] "Mileage rate per mile" / "Dated rate from Jan 1, 2026. A rate in force never changes; add a new one instead." with the rate in force ($0.70)
- [~] A box shows Save once its figure changes (partners and owners); a member sees the figures only. The mileage rate is a dated rate, so it is changed by "Add a mileage rate" (a rate and a From date), not by typing over it; every rate is under "Every mileage rate"
- [x] "Closed months" / "Nothing dated in a closed month can be added, changed, paid, voided or undone"; "Close the books through" / "Months close in order. Whoever closed a month can reopen it." with "Choose a month…" and Close; Reopen once a month is closed
- [x] "Company day" / "One time zone for everyone"; "Time zone" / "Set by the site. “Today” and response targets follow it." with America/Chicago; "Response targets count 8 am to 5 pm, Monday to Friday, skipping company holidays. This is set by the site, not here."
- [x] "Company holidays" / "Schedule skips these days and Workload takes them out of everyone’s hours": "Thu, Nov 26 Thanksgiving" and the rest, and "+ Add a holiday" (a day and a name); Remove for a coming one
- [x] The seed now has the canvas's four holidays (Thanksgiving, the day after, Christmas Day, New Year's Day)

## Access ("Who can do what")

- [x] "Who can do what" / "Roles, approval rules and a check on who can approve their own work"; "+ Invite someone" (opens the add-login form under Team logins)
- [x] "Roles": Permission against Owner, Partner, Member, Viewer and Client, ticks in green and "None" in grey, for the canvas's ten permissions
- [~] Columns are the build's roles (decision 39), not Partner, Team, Contractor and Client; every cell is read from what each role can really do. So Partners may also lock a month (partners and owners close months) and nobody but an owner invites or removes people
- [x] "Recent changes": When, Who (avatar), What ("Changed Sam from member to partner", "Added Lee as viewer", …), from migration 0080; a login made at setup shows "Setup"
- [x] "Approval rules", each with an "On" pill: Ideas, Bills over $500, Expenses over $500, Timesheets, Posted journals, Month locks
- [~] Month locks reads "Partners and owners close months, in order. Whoever closed a month can reopen it." (the rule), not "Only an owner can lock or reopen a month"; Expenses over $500 and Timesheets are rules the build has
- [-] "Bills over $5,000: two approvals, one of them an owner" (decision 21: over $500 needs one partner or owner)
- [x] "Checks Taper ran today" / "Separation of duties and access": nobody approved their own bill, expense or timesheet, and nobody decided their own idea, in the last 90 days, read from the ledger and Desk; a check that finds something shows a warning icon and Open
- [-] "Two people can enter and approve ideas. Remove approve from Team." (decision 16 already stops it), "4 of 5 people with money access use two-step sign-in" (no second step, decision 40), "Contractor access ends with each contract date" (no contractor role, decision 39)
- [x] Below the mock (decision 46): "Team logins", the build's table with role, status, last sign-in, Disable and Set password
