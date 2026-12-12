# B4 slice 11: Client sign in, Client view, Client ticket chat, Phone client, staff Client view

Checked on Dec 11, 2026 against the canvas artboards `Login`, `Portal`, `ClientTicket` and `PhoneClient` and their spec lines at 1280 px and 375 px, with the seed data, signed in as the client admin (Jo Park, Acme Corp) and as the owner for the team's Client view.

- `sheet-login-1280.png`, `sheet-portal-1280.png`, `sheet-request-1280.png` and `sheet-phone-375.png` put the canvas beside the build. The other `*-1280.png` and `*-375.png` are the build alone.
- `overflow.txt` gives the extra page width at each: all 0 px.

Marks: [x] on the running screen, [~] there but worded or drawn differently (reason), [-] left out (reason).

Rules kept: decision 33 and 45 (a client sees its company's own #n, never HELP-n, the team's number or an internal note); decision 40 (no files, no help articles, no sign-in links, no second step); decision 42 (the team's Client view is read only, a preview of one company, nothing is sent from it); decision 46 (the client People screen stays, below the mock's content, in the header menu).

## Client sign in

- [x] "TAPER Support" logo, "Sign in", "Use the email your company gave us.", Email and Password, Sign in, the line "You will only see your own company's tickets."
- [~] "Taper staff sign in here" reads "Taper staff sign in here too." because there is one sign-in for staff and clients
- [-] "Email me a sign-in link instead" and "Forgot password" (decision 40, no sign-in links; no reset flow yet), "A second step … is required for owners" (no second step)

## Client view (the portal)

- [x] Dark header: logo, person's name and company, Sign out; Password added beside them (the build's own); Your requests and People links when the login may manage people
- [x] "Ask for help": What do you need?, Tell us more, How urgent is it? (It can wait a few days, This week, Today if possible, It is stopping our work, stored as the four priorities), Send request; then "Sent. Your request number is #n. We will reply here and by email."
- [x] "Your requests": a card per request with the subject, "#n · Updated 12 minutes ago", a status pill (Received, We are on it, Fix in progress, Done, Waiting on you) and the four-step line
- [~] The steps use the kit's indigo dots, not the canvas's green ticks. "Fix in progress" turns on while linked work is in progress or review: the client gets one yes or no and nothing else about the work.
- [~] Sent note says "by email" without "within 2 hours": the build holds no promise of a reply time for clients
- [x] Footer "You only see your own company's requests. Our team's private notes stay private."
- [-] "These may already answer it" help articles (none exist)
- [x] Below the mock (decision 46): People for a client admin (add, role, disable, password), unchanged

## Client ticket chat

- [x] "Your requests / #n" breadcrumb, title, status pill, four-step card
- [x] Message bubbles with avatars, the client's in indigo and the team's in white, name, and time ("Just now", "9:04 am", "Dec 10")
- [x] Reply box with Send reply and "Sent. We will reply here and by email."; a closed request shows "This request is done…" instead
- [x] Details: Opened, Urgency, Status, Opened by
- [x] Footer "Only people at {company} and Taper support can see this conversation. Our team's private notes are never shown here."
- [-] Attach a file and the attachment chip (no uploads, decision 40), "This may help" (no articles), "Handled by", "Next reply", "Also on this request" (the team's names and targets stay private), "Today" date divider, "Write another"

## Phone client (375 px)

- [x] Header with logo and "Jo, Acme Corp"; Your requests list with the title, a status pill and one plain line; "+ Ask for help" opens the form below the list; the footer line
- [~] Header also carries Your requests, People, Password and Sign out on a second row, since a phone has no menu here
- [-] The canvas's status sentences for each request ("We need the ship-to address…", "Expected in the release on Dec 18"): the team writes none, so the card shows a generic line only for Received and Waiting on you

## Staff "Client view" (decision 42)

- [x] Menu item "Client view" under Support (globe icon), for anyone who can see all tickets
- [x] A company picker and a preview of that company's portal: same header, list and request page, with the company's own numbers; internal notes, HELP-n and the team's numbers never show
- [x] Read only: no Ask for help, no reply box, no Sign out or Password
- [x] "Preview the client view" on Roles and security opens it
