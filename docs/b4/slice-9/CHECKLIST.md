# B4 slice 9: Pipeline and Leads

Checked on Dec 11, 2026 against the canvas artboards `Pipeline` and `Leads` and their spec lines at 1280 px and 375 px, with the seed data, signed in as the owner.

- `sheet-pipeline-1280.png` and `sheet-leads-1280.png` put the canvas beside the build. `pipeline-forecast-1280.png` has the Forecast card open. `pipeline-375.png` and `leads-375.png` are the build on a phone (the canvas draws neither at 375 px).
- `overflow.txt` gives the extra page width at each: all 0 px.

Marks: [x] on the running screen, [~] there but worded or drawn differently (reason), [-] left out (reason).

Rules kept: odds fixed per stage, quiet after 7 days, a loss needs a reason, won and lost are final (decision 18); Mark won links or adds the customer and closed deals stay listed under Pipeline (decision 28); lead import rules unchanged (decision 31).

## Pipeline

- [x] "Pipeline" / "New customers for Taper."; Add deal and Forecast buttons
- [x] Forecast opens a card with each open stage's deals, monthly value, fixed odds and expected value, and the total (matches "Expected new revenue"); pressing it again closes it
- [x] Open deals (count, "$X a month") with a sparkline; Expected new revenue (weighted by odds, per month) with a sparkline. Both sparklines are eight weekly points rebuilt from each deal's added, stage and closed dates; prices are today's, since prices keep no history.
- [x] Win rate (last 90 days) and Average time to close, with "Down N days" / "Up N days" against the 90 days before once both periods have a won deal
- [x] Quiet-deal suggestion card (B3 card 8), unchanged
- [x] Stage columns with a coloured dot, "count · $amount", deal cards with the amount top right, "Plan plan · N users · Source", "Last contact Dec 8", an odds pill and an amber "Quiet N days" pill; Won shows "Nothing here yet"
- [x] Owner avatar on a card when the deal has an owner
- [~] A quiet deal keeps its odds pill beside the Quiet pill (the mock shows only Quiet); both are facts (decision 18)
- [~] The footer keeps the build's wording, "Odds are fixed estimates for each stage, not promises", because the mock's "come from how similar deals ended up" would not be true of fixed odds
- [~] "Add deal" opens the same form as Leads' "Add lead" (a new deal starts as a lead)
- [x] Closed deals list and the deal panel (log contact, move, mark won with customer choice, mark lost with a reason) are unchanged and sit below the board (decision 46)

## Leads

- [x] "Leads" / "N new this week."; Import and Add lead buttons. Import opens the CSV panel (the build's former link).
- [x] Tabs All, New, Hot, Unanswered with counts
- [x] Columns Company (with "N users"), Contact, Source, Industry, Score with a bar (green 70 or more, amber 40 to 69, grey below) and number, Last activity, Why this score
- [~] Company also shows the deal's stage ("Demo · 3 users"), which the mock leaves out
- [x] A Contact button per row opens the deal, where Log contact is
- [x] Footer "Scores are typed in by the team. Odds follow the stage: lead 20%, demo 40%, trial 50%, proposal 70%. A deal with no contact for 7 days shows as quiet."
- [-] "Call Redline Auto Wraps today" card (B3 card 7): it needs demo-usage data the build does not have (stays out)

## Checks

Typecheck, lint, `pnpm test` (162 files, 1,720 tests), `pnpm db:test` and `pnpm desk:e2e` (197 tests) all pass.
