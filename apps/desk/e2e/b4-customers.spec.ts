// B4 slice 4: Customers and a customer's page, as the canvas draws them, at
// 1280 px and 375 px: the number cards, health filters and columns; the
// customer's header, Tickets, Hourly rate, Money and Portal logins cards; the
// plan (decision 41); "New ticket for them"; and the build's own sections kept
// below (decision 46).
import { expect, test, type Page } from "@playwright/test";
import { PHONE, api, open, overflow, qa, signIn } from "./helpers";

const DESKTOP = { viewport: { width: 1280, height: 900 } };

async function ownCustomer(page: Page, what: string): Promise<{ id: string; name: string }> {
  const base = new URL(page.url()).origin;
  const name = qa(what);
  const list = (await (await page.request.get(`${base}/api/customers`)).json()) as { customers: { id: string; name: string }[] };
  const have = list.customers.find((c) => c.name === name);
  if (have) return have;
  const r = await api<{ customer: { id: string } }>(page, "/api/customers", { id: crypto.randomUUID(), name });
  return { id: r.customer.id, name };
}

async function customerPage(page: Page, name: string) {
  await open(page, "Customers");
  await page.getByRole("searchbox", { name: "Search customers" }).fill(name);
  await page.getByRole("button", { name, exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
}

for (const [label, size] of [["1280 px", DESKTOP], ["375 px", PHONE]] as const) {
  test.describe(`Customers at ${label}`, () => {
    test.use(size);

    test("the list follows the canvas: subtitle, number cards, health filters and columns", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Customers");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Customers");
      await expect(page.locator(".page-sub")).toHaveText(/^\d+ customers?, \d+ open tickets?\. Only partners and owners add, edit or archive customers\.$/);
      await expect(page.getByRole("button", { name: "Export" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Add customer" })).toBeVisible();
      for (const card of ["Customers", "Monthly subscriptions", "Need attention"]) await expect(page.locator(".stat-label", { hasText: new RegExp(`^${card}$`) })).toBeVisible();
      await expect(page.locator(".stat-card").first()).toContainText(/\d+ added this quarter/);
      for (const tab of ["All", "Good", "Watch", "At risk"]) await expect(page.getByRole("tab", { name: tab, exact: true })).toBeVisible();
      for (const col of ["Customer", "Hourly rate", "Since", "Open", "Health", "Last 5 weeks", "Last contact"]) await expect(page.getByRole("columnheader", { name: col, exact: true })).toBeAttached();
      const acme = page.getByRole("row").filter({ has: page.getByRole("button", { name: "Acme Corp", exact: true }) });
      await expect(acme).toContainText("Growth, $750 a month");
      await expect(acme.locator(".pill")).toHaveText(/Good|Watch|At risk/);
      await expect(acme.getByRole("img", { name: /Tickets opened each week/ })).toBeAttached();
      await expect(page.getByText(/^Health combines ticket volume/)).toBeVisible();
      expect(await overflow(page)).toBe(0);
      // The filters show only that health.
      await page.getByRole("tab", { name: "Good", exact: true }).click();
      const pills = await page.locator(".cust-table tbody .pill").allTextContents();
      expect(pills.every((p) => p.trim() === "Good")).toBe(true);
    });

    test("a customer's page: header, Tickets, Hourly rate, Money, Portal logins, then Details", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await customerPage(page, "Acme Corp");
      await expect(page.locator(".crumb").getByRole("button", { name: "Customers", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "New ticket for them" })).toBeVisible();
      const hero = page.locator(".cust-hero");
      await expect(hero).toContainText(/Customer since \w+/);
      await expect(hero).toContainText("Growth plan, $750 a month");
      for (const stat of ["Open tickets", "Last 90 days", "Avg first reply"]) await expect(hero.getByText(stat, { exact: true })).toBeVisible();
      const tickets = page.locator("section.kit-card", { has: page.getByRole("heading", { name: "Tickets" }) });
      await expect(tickets).toContainText("Newest first");
      await expect(tickets.locator(".key").first()).toHaveText(/^HELP-\d+$/);
      await expect(page.getByRole("region", { name: "Hourly rate" })).toBeVisible();
      const money = page.locator("section.kit-card", { has: page.getByRole("heading", { name: "Money" }) });
      for (const row of ["Invoices owed", "Pays on average", "Support hours this year"]) await expect(money.getByText(row, { exact: true })).toBeVisible();
      await expect(money.getByRole("button", { name: "See their invoices" })).toBeVisible();
      const logins = page.getByRole("region", { name: "Portal logins" });
      await expect(logins).toContainText("Each person signs in with their own email");
      await expect(logins.getByRole("button", { name: "Invite someone" })).toBeVisible();
      await logins.getByRole("button", { name: "Manage Jo Park" }).click();
      await expect(logins.getByRole("button", { name: "Set password" })).toBeVisible();
      // The build's own sections stay, below the canvas's cards (decision 46).
      const details = page.getByRole("region", { name: "Details" });
      for (const h of ["Plan", "Contacts", "Addresses"]) await expect(details.getByRole("heading", { name: h, exact: true })).toBeVisible();
      await expect(details.getByRole("button", { name: "Edit" })).toBeVisible();
      expect(await overflow(page)).toBe(0);
      // A ticket row opens the ticket.
      await tickets.locator(".cust-tickets .link").first().click();
      await expect(page.locator(".page-sub")).toContainText("from Acme Corp");
    });

    test("a partner sets a plan; it shows on the page and adds to monthly subscriptions", async ({ page }) => {
      await signIn(page, "priya@taper.example");
      const c = await ownCustomer(page, `plan_${label.replace(/\W/g, "")}`);
      await customerPage(page, c.name);
      const plan = page.getByRole("region", { name: "Plan", exact: true });
      await plan.getByRole("button", { name: "Change plan" }).click();
      await plan.getByLabel("A month").fill("abc");
      await plan.getByLabel("Plan").fill("Scale");
      await plan.getByRole("button", { name: "Save plan" }).click();
      await expect(plan.getByRole("alert")).toContainText("dollars a month");
      await plan.getByLabel("A month").fill("1,200");
      expect(await overflow(page)).toBe(0);
      await plan.getByRole("button", { name: "Save plan" }).click();
      await expect(plan).toContainText("Scale, $1,200 a month. Set by Priya Partner");
      await expect(page.locator(".cust-hero")).toContainText("Scale plan, $1,200 a month");
      await page.locator(".crumb").getByRole("button", { name: "Customers", exact: true }).click();
      await page.getByRole("searchbox", { name: "Search customers" }).fill(c.name);
      await expect(page.getByRole("row").filter({ hasText: c.name })).toContainText("Scale, $1,200 a month");
    });

    test("New ticket for them opens a ticket for this company and shows it", async ({ page }) => {
      await signIn(page, "sam@taper.example");
      await customerPage(page, "Globex");
      await page.getByRole("button", { name: "New ticket for them" }).click();
      await expect(page.getByRole("combobox", { name: "Customer", exact: true })).toHaveCount(0); // the company is this one
      const subject = qa(`for_them_${label.replace(/\W/g, "")}`);
      await page.getByLabel("Subject").fill(subject);
      await page.getByLabel("First message (the customer sees it)").fill("Opened from the customer page");
      await page.getByRole("button", { name: "Open ticket" }).click();
      await expect(page.getByRole("heading", { level: 1, name: subject })).toBeVisible();
      await expect(page.locator(".page-sub")).toContainText("from Globex");
    });

    test("a member reads the page without plan or login controls, and sees no one else's hours", async ({ page }) => {
      await signIn(page, "sam@taper.example");
      await customerPage(page, "Acme Corp");
      await expect(page.getByRole("button", { name: "Change plan" })).toHaveCount(0);
      await expect(page.getByRole("region", { name: "Portal logins" })).toHaveCount(0);
      await expect(page.getByText("Support hours this year")).toHaveCount(0);
      await expect(page.getByText("Invoices owed")).toBeVisible();
    });
  });
}
