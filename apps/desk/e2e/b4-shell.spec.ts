// B4 slice 0: the shell as the canvas draws it, at 1280 px and on a 375 px phone.

import { expect, test, type Page } from "@playwright/test";
import { PHONE, accountButton, accountMenu, open, overflow, signIn } from "./helpers";

const STAFF_SCREENS = ["Overview", "My tasks", "Board", "Backlog", "Pipeline", "Leads", "Customers", "Tickets", "Targets", "Client access", "Client view",
  "Projects", "Schedule", "Workload", "Time", "Timesheets", "Time report", "Updates", "Ideas", "Roadmap", "Books", "Invoices",
  "Collections", "Bills", "Suppliers", "Expenses", "Statements", "Reports", "Access", "Settings", "Outbox"];

async function menuLabels(page: Page): Promise<string[]> {
  return page.locator("nav[aria-label=Main] .item .item-label").allInnerTexts();
}

test.describe("at 1280 px", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("the sidebar has the workspace header, the canvas order and an icon on every item", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const nav = page.locator("nav[aria-label=Main]");
    await expect(nav.locator(".workspace-name")).toHaveText("Taper Desk");
    // The seed has four team logins.
    await expect(nav.locator(".workspace-line")).toHaveText("Internal · 4 people");
    const labels = await menuLabels(page);
    expect(labels.slice(-4)).toEqual(["Reports", "Access", "Settings", "Outbox"]);
    expect(await nav.locator(".item").count()).toBe(STAFF_SCREENS.length);
    expect(await nav.locator(".item svg.icon").count()).toBe(STAFF_SCREENS.length);
    // Overview stands alone, with no group heading of its own.
    await expect(nav.getByRole("heading", { name: "Overview" })).toHaveCount(0);
    await expect(page.locator(".logo-mark svg").first()).toBeVisible();
  });

  test("the menu counts agree with the screens they stand for", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const base = new URL(page.url()).origin;
    const open_ = (await (await page.request.get(`${base}/api/tickets?view=open`)).json()) as { tickets: unknown[] };
    const tickets = page.locator("nav[aria-label=Main] .item", { hasText: "Tickets" });
    if (open_.tickets.length > 0) {
      await expect(tickets.locator(".nav-count")).toHaveText(String(open_.tickets.length));
      await expect(tickets).toHaveAccessibleDescription(`${open_.tickets.length} open`);
    } else {
      await expect(tickets.locator(".nav-count")).toHaveCount(0);
    }
    const bills = (await (await page.request.get(`${base}/api/bills`)).json()) as { needsApprovalCount: number };
    const billItem = page.locator("nav[aria-label=Main] .item", { hasText: /^Bills/ });
    await expect(billItem.locator(".nav-count")).toHaveText(String(bills.needsApprovalCount));
    // A count never changes an item's name, so the menu is still found by its words.
    await open(page, "Tickets");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Help tickets");
  });

  test("the top bar names the screen, and + New opens a screen's own create form", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Books");
    await expect(page.locator(".topbar-title")).toHaveText("Books");
    await page.getByRole("button", { name: "New", exact: true }).click();
    const items = await page.getByRole("menuitem").allInnerTexts();
    expect(items).toEqual(["New ticket", "New work item", "New project", "Add lead", "New customer", "Add idea", "New invoice", "Enter a bill", "Add an expense"]);
    await page.getByRole("menuitem", { name: "New ticket" }).click();
    await expect(page.locator(".topbar-title")).toHaveText("Tickets");
    await expect(page.getByLabel("Subject")).toBeVisible();
    // Chosen again from the same screen, it opens the form afresh.
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.getByRole("menuitem", { name: "New ticket" }).click();
    await expect(page.getByLabel("Subject")).toBeVisible();
    // Escape closes the menu and puts focus back on its button.
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "New", exact: true })).toBeFocused();
  });

  test("a viewer gets no + New, since they can create nothing", async ({ page }) => {
    await signIn(page, "val@taper.example");
    await expect(page.getByRole("button", { name: "New", exact: true })).toHaveCount(0);
  });

  test("the account menu at the foot holds Password and Sign out", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await expect(accountButton(page)).toHaveAccessibleName("Account: Mike Owner, Owner");
    await accountButton(page).click();
    await expect(page.getByRole("menuitem", { name: "Password" })).toBeFocused();
    await page.mouse.click(700, 400); // a click outside closes it
    await expect(page.getByRole("menu")).toHaveCount(0);
    await accountMenu(page, "Sign out");
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  });

  test("a client sees the support portal: no team menu, counts or + New", async ({ page }) => {
    await signIn(page, "jo@acme.example");
    await expect(page.locator("nav[aria-label=Main]")).toHaveCount(0);
    await expect(page.locator(".nav-count")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "New", exact: true })).toHaveCount(0);
    const links = await page.locator("nav[aria-label=Portal] button").allInnerTexts();
    expect(links).toEqual(["Your requests", "People"]);
  });

  test("no screen is wider than the window", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const wide: string[] = [];
    for (const s of STAFF_SCREENS) {
      await open(page, s);
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      const extra = await overflow(page);
      if (extra > 0) wide.push(`${s}: ${extra}px`);
    }
    expect(wide).toEqual([]);
  });
});

test.describe("on a 375 px phone", () => {
  test.use(PHONE);

  test("the top bar holds Menu, the app's name and the account avatar, as the canvas's phone screens do", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Time");
    await expect(page.locator(".topbar-brand")).toHaveText("Taper Desk");
    await expect(page.locator(".topbar-brand")).toBeVisible();
    // The canvas's phone screens have no + New; the screen's own heading names the screen.
    await expect(page.getByRole("button", { name: "New", exact: true })).toBeHidden();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Time");
    for (const b of [page.getByRole("button", { name: "Menu" }), accountButton(page)]) {
      const box = (await b.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(375);
      expect(box.height).toBeGreaterThanOrEqual(32);
    }
    await accountButton(page).click();
    const signOut = (await page.getByRole("menuitem", { name: "Sign out" }).boundingBox())!;
    expect(signOut.x).toBeGreaterThanOrEqual(0);
    expect(signOut.x + signOut.width).toBeLessThanOrEqual(375);
  });

  test("the menu drawer shows the workspace header and the icons", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await page.getByRole("button", { name: "Menu" }).click();
    await expect(page.locator("nav .workspace-line")).toHaveText("Internal · 4 people");
    await expect(page.locator("nav .item svg.icon").first()).toBeVisible();
    await page.getByRole("button", { name: "Close menu" }).click();
  });

  test("no screen is wider than the phone", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const wide: string[] = [];
    for (const s of STAFF_SCREENS) {
      await open(page, s);
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      const extra = await overflow(page);
      if (extra > 0) wide.push(`${s}: ${extra}px`);
    }
    expect(wide).toEqual([]);
  });
});
