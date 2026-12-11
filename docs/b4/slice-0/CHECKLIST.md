# B4 slice 0: shared shell and graphics kit

Checked against the canvas "Taper Desk: complete mockup" (`Main`, `PhoneTimer`, `Login` artboards) at 1280 px and 375 px on Dec 11, 2026. Screenshots in this folder; `overflow.txt` lists the page's extra width at each (all 0 px).

## Shell, every desktop screen (sidebar menu line of the screen spec)

- [x] Workspace header: logo 7 tile, "Taper Desk", "Internal · N people" (N = active team logins)
- [x] Overview on its own, no group heading
- [x] Groups Work, CRM, Support, Plan, Product, Books, More, in the canvas order
- [x] More: Reports, Access, Settings, Outbox (was Reports, Settings, Outbox, Access)
- [x] An icon on every item, the canvas's own stroke icons
- [x] Counts beside Leads, Tickets, Ideas, Bills, Expenses, from the same services as the screens
- [x] Footer: avatar, name, role ("Michael M. / Owner" on the canvas; the build's role names, decision 2)
- [x] Top bar: the screen's name on the left
- [x] Top bar: "+ New ▾", opening each screen's own create form
- [x] Colours, type and corners: indigo #4F46E5, ink #0F172A, muted #5B6576, white cards with a #E5E7EB border, Inter
- [ ] "Client view" item: slice 11 (approved as a read-only preview)
- [ ] Drop "Approve bills": slice 7, with the phone approval layout on Bills (decision 6)

## Phone (375 px)

- [x] White Menu button with the ☰ icon, "Taper Desk" in indigo in the middle, the avatar on the right (canvas phone screens)
- [x] Account menu opens from the avatar; every tap target at least 40 px
- [x] The drawer holds the workspace header, icons and counts

## Left out, by decision (Michael, Dec 11)

- Search ("Search or jump to… ⌘K") and the notification bell: new features, kept out of B4 (decision 3)
- The workspace header's arrow: a site holds one organization, so it would switch nothing (no dead controls, decision 3)
- "+ New" on a phone: the canvas's phone screens don't draw it

## Kept from the build (decision 9)

- Password and Sign out, in the account menu under the person's name (the canvas leaves them out)

## Graphics kit (for the slices that follow)

Pill (5 canvas tones, with or without a dot), Avatar (canvas palette, one colour per person), Sparkline (the canvas's 96 × 30 geometry), StatCard, ProgressBar, Ring (a share done, never a percent sure), BarChart, Stepper, Card, PageHead, SuggestionCard (title, body, "Because" line, buttons, Dismiss). The maths is tested against the canvas's own numbers (`apps/desk/test/kit.test.ts`).

## Dismissing suggestion cards (B3 rule 4)

Migration 0072 `desk_card_dismissal`: per person and card, with a fingerprint of the data behind it. Team only (row-level security), per organization. Tests: `packages/desk/test/cards-menu.test.ts`.
