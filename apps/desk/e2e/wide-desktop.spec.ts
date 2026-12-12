// Desktop (QA round 3, H-1 and H-2): one long unbroken string must not widen
// the page at 1280 or 1440 px. The data here is the worst case QA used: 200
// characters with no break in a ticket subject, a work item title, a customer,
// a lead, a project and a time entry, and 100-character names on logins. Every
// screen keeps the page at the screen's width, Sign out on screen, and key
// columns (Status) visible without scrolling the page.

import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { PASSWORD, api, open, overflow, qa, signIn, tappable, accountButton } from "./helpers";

const UNBROKEN = (what: string) => `${qa(what)}_${"x".repeat(200)}`.slice(0, 200);
const URL_SUBJECT = `https://portal.acme.example/${"a1b2c3d4".repeat(22)}`.slice(0, 200);
const NAME_100 = (what: string) => `${qa(what)}${"N".repeat(100)}`.slice(0, 100);
const longClient = `${qa("desk_long").toLowerCase()}@acme.example`;
const longTeam = `${qa("desk_long").toLowerCase()}@taper.example`;

test.beforeAll(async ({ browser }) => {
  const mike = await (await browser.newContext()).newPage();
  await signIn(mike, "mike@taper.example");
  const users = (await (await mike.request.get(`${new URL(mike.url()).origin}/api/access/users`)).json() as { users: { id: string; email: string }[] }).users;
  const sam = users.find((u) => u.email === "sam@taper.example");
  await api(mike, "/api/projects", { id: randomUUID(), name: UNBROKEN("project").slice(0, 100), status: "active" });
  await api(mike, "/api/work/items", { id: randomUUID(), title: UNBROKEN("work_item"), ...(sam ? { assigneeId: sam.id } : {}) });
  await api(mike, "/api/customers", { id: randomUUID(), name: UNBROKEN("customer") });
  await api(mike, "/api/deals", { id: randomUUID(), company: UNBROKEN("lead"), contactEmail: `${"l".repeat(60)}@example.com` });
  await api(mike, "/api/time/entries", { id: randomUUID(), workDate: new Date().toISOString().slice(0, 10), minutes: 30, description: UNBROKEN("time") }, [400]);
  await api(mike, "/api/access/users", { email: longTeam, name: NAME_100("team"), role: "viewer", password: PASSWORD }, [409]);
  const jo = await (await browser.newContext()).newPage();
  await signIn(jo, "jo@acme.example");
  await api(jo, "/api/tickets", { id: randomUUID(), subject: URL_SUBJECT, body: `qa_test_ ${"b".repeat(200)}` });
  await api(jo, "/api/access/users", { email: longClient, name: NAME_100("client"), role: "client_admin", password: PASSWORD }, [409]);
});

/** Fails with what is too wide: the page's extra width and where the account menu (Password, Sign out) sits. */
async function fits(page: Page, width: number, what: string) {
  await page.waitForLoadState("networkidle");
  expect(await overflow(page), `${what}: page wider than ${width}`).toBeLessThanOrEqual(0);
  // A client has Sign out in the portal header; the team has the account button.
  const account = (await accountButton(page).count()) ? accountButton(page) : page.getByRole("button", { name: "Sign out" });
  const out = (await account.boundingBox())!;
  expect(out.x + out.width, `${what}: account menu`).toBeLessThanOrEqual(width);
}

for (const width of [1280, 1440]) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } });

    test("team screens with long data fit", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      for (const screen of ["Overview", "Tickets", "Outbox", "Leads", "Customers", "Client access", "Access", "Workload", "Schedule", "Time", "Backlog", "Board", "Settings"]) {
        await open(page, screen);
        await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
        await fits(page, width, screen);
      }
      // The Tickets Status column stays on screen.
      await open(page, "Tickets");
      const status = (await page.getByRole("columnheader", { name: "Status" }).boundingBox())!;
      expect(status.x + status.width).toBeLessThanOrEqual(width);
      // The ticket page with the URL subject.
      await page.getByRole("button", { name: /^https:\/\/portal\.acme/ }).first().click();
      await expect(page.getByRole("heading", { level: 1 })).toContainText("portal.acme");
      await fits(page, width, "ticket page");
    });

    test("My tasks keeps a long title and its row on screen (H-2, B4 slice 8)", async ({ page }) => {
      await signIn(page, "sam@taper.example");
      await open(page, "My tasks");
      await fits(page, width, "My tasks");
      const row = page.locator(".my-task", { hasText: qa("work_item") }).first();
      await expect(row).toBeVisible();
      const title = row.getByRole("button").first();
      await title.scrollIntoViewIfNeeded();
      await expect.poll(() => tappable(page, title)).toBe(true);
      const box = (await title.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    });

    test("a client with a long name: Your requests, the ticket page and People fit", async ({ page }) => {
      await signIn(page, longClient);
      for (const screen of ["Your requests", "People"]) {
        await open(page, screen);
        await fits(page, width, screen);
      }
      await open(page, "Your requests");
      await page.getByRole("button", { name: /^https:\/\/portal\.acme/ }).first().click();
      await fits(page, width, "client ticket page");
    });
  });
}

test.describe("at 1440 px", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("the Schedule project picker stays a sensible width on a wide screen", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Schedule");
    const box = (await page.getByLabel("Project").boundingBox())!;
    expect(box.width).toBeGreaterThan(150);
    expect(box.width).toBeLessThanOrEqual(28 * 16 + 1);
  });

  test("the work item dialog sits on top and its Close button works", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    await open(page, "Board");
    await page.locator(".board button.title").first().click();
    const dialog = page.getByRole("dialog");
    const close = dialog.getByRole("button", { name: "Close" });
    await expect.poll(() => tappable(page, close)).toBe(true);
    await close.click();
    await expect(dialog).toBeHidden();
  });
});
