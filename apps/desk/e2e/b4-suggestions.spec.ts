// B4 slice 2: suggestion cards on the running screens, from the seed data.
// Who sees them, what a button opens, Dismiss across a reload, and the phone.
import { expect, test } from "@playwright/test";
import { PHONE, open, overflow, signIn } from "./helpers";

const card = (page: import("@playwright/test").Page, title: string | RegExp) =>
  page.getByRole("region", { name: "Suggestion" }).filter({ hasText: title });

test.describe("suggestion cards at 1280 px", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("the owner sees each seeded card on its screen, with its Because line", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const seen: [string, string | RegExp][] = [
      ["Overview", "Possible duplicate bill"], ["Overview", /Clients keep asking for/], ["Overview", "Globex will probably pay late"],
      ["Collections", "Call Initech before sending the 30-day notice"], ["Bills", "Possible duplicate bill"], ["Books", "Globex will likely pay late"],
      ["Invoices", "Globex will likely pay late"], ["Expenses", "One card charge has no receipt"], ["Pipeline", "Pioneer Oilfield Services has gone quiet"],
      ["Customers", "Acme Corp opened 3 tickets this week"], ["Tickets", "Acme Corp opened 3 tickets this week"], ["Schedule", "No slack on the orange path"],
    ];
    for (const [screen, title] of seen) {
      await open(page, screen);
      const c = card(page, title);
      await expect(c, `${screen}: ${String(title)}`).toBeVisible();
      await expect(c.locator(".suggestion-because")).toContainText("Because");
      await expect(c).not.toContainText("% sure");
    }
  });

  test("a card's button opens the thing it is about", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Overview");
    await card(page, "Possible duplicate bill").getByRole("button", { name: "Compare the two" }).click();
    await expect(page.locator(".topbar-title")).toHaveText("Bills");
    await expect(page.locator(".content").getByRole("button", { name: /^Approve/ }).first()).toBeVisible();
    await open(page, "Pipeline");
    await card(page, "Pioneer Oilfield Services has gone quiet").getByRole("button", { name: "Log contact" }).click();
    await expect(page.getByRole("heading", { name: "Pioneer Oilfield Services" })).toBeVisible();
  });

  test("Dismiss hides a card for that person across a reload, and not for anyone else", async ({ page, browser }) => {
    await signIn(page, "sam@taper.example");
    await open(page, "Expenses");
    const c = card(page, "One card charge has no receipt");
    await expect(c).toBeVisible();
    await c.getByRole("button", { name: "Dismiss" }).click();
    await expect(c).toHaveCount(0);
    await page.reload();
    await open(page, "Expenses");
    await expect(page.getByRole("heading", { name: "Expenses" })).toBeVisible();
    await page.waitForTimeout(800);
    await expect(card(page, "One card charge has no receipt")).toHaveCount(0);

    const other = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await signIn(other, "priya@taper.example");
    await open(other, "Expenses");
    await expect(card(other, "One card charge has no receipt")).toBeVisible();
    await other.close();
  });

  test("a viewer sees no cards it cannot act on", async ({ page }) => {
    await signIn(page, "val@taper.example");
    for (const screen of ["Bills", "Expenses", "Pipeline", "Collections"]) {
      await open(page, screen);
      await page.waitForTimeout(600);
      await expect(page.getByRole("region", { name: "Suggestion" }), screen).toHaveCount(0);
    }
  });

  test("My tasks' 'Start with' card is a phone card only", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    await open(page, "My tasks");
    await page.waitForTimeout(800);
    await expect(card(page, /^Start with/)).toBeHidden();
  });
});

test.describe("suggestion cards at 375 px", () => {
  test.use(PHONE);

  test("cards fit a phone, and the phone-only card shows on My tasks", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    await open(page, "My tasks");
    await expect(card(page, "Start with Fix blank invoice PDFs for long invoices")).toBeVisible();
    await expect(card(page, /^Start with/)).toContainText("is on the critical path.");
    for (const screen of ["Overview", "Collections", "Bills", "Books", "Invoices", "Pipeline", "Customers", "Schedule"]) {
      await open(page, screen);
      await expect(page.getByRole("region", { name: "Suggestion" }).first(), screen).toBeVisible();
      expect(await overflow(page), screen).toBe(0);
    }
  });
});
