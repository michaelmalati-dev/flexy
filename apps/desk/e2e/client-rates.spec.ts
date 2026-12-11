// Change request B1: hourly rate per client, on the four screens it touches
// (Customers, a customer's page, Time entry, Time report), at 375 px and
// 1280 px. Each must show the rates and keep the page at the screen's width.
// The seed gives Acme Corp $140, Globex $125 and Initech $130; the rest use
// the $120 default.

import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { PHONE, api, open, overflow, qa, signIn } from "./helpers";

// Long unbroken names on purpose: a customer's name must not widen a phone page.
const CUSTOMER = { phone: qa("rate_phone_customer_with_a_long_name"), desktop: qa("rate_desktop_customer_with_a_long_name") };
const DESKTOP = { viewport: { width: 1280, height: 900 } };

test.beforeAll(async ({ browser }) => {
  const mike = await (await browser.newContext()).newPage();
  await signIn(mike, "mike@taper.example");
  // A retry runs this again in a new worker: add each customer only once.
  const have = (await (await mike.request.get(`${new URL(mike.url()).origin}/api/customers`)).json() as { customers: { name: string }[] }).customers.map((c) => c.name);
  for (const name of Object.values(CUSTOMER)) if (!have.includes(name)) await api(mike, "/api/customers", { id: randomUUID(), name });
});

async function customerPage(page: Page, name: string) {
  const back = page.getByRole("button", { name: "← All customers" });
  if (await back.isVisible()) await back.click();
  else await open(page, "Customers");
  await page.getByRole("searchbox", { name: "Search customers" }).fill(name);
  await page.getByRole("button", { name, exact: true }).click();
  await expect(page.getByRole("heading", { name: "Hourly rate" })).toBeVisible();
}

for (const [label, size, mine] of [["375 px phone", PHONE, CUSTOMER.phone], ["1280 px desktop", DESKTOP, CUSTOMER.desktop]] as const) {
  test.describe(`on a ${label}`, () => {
    test.use(size);

    test("Customers lists each customer's rate next to its name, the default in grey", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Customers");
      const headers = page.getByRole("columnheader");
      await expect(headers.nth(1)).toHaveText("Hourly rate");
      const acme = page.getByRole("row").filter({ has: page.getByRole("button", { name: "Acme Corp", exact: true }) });
      await expect(acme.getByRole("cell").nth(1).locator("strong")).toHaveText("$140");
      const hooli = page.getByRole("row").filter({ has: page.getByRole("button", { name: "Hooli", exact: true }) });
      await expect(hooli.getByRole("cell").nth(1)).toHaveText("$120 default");
      await expect(hooli.getByRole("cell").nth(1).locator(".muted")).toBeVisible();
      expect(await overflow(page)).toBe(0);
    });

    test("a customer's page shows the rate against cost, and a partner can change it from today", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await customerPage(page, "Acme Corp");
      const card = page.getByRole("region", { name: "Hourly rate" });
      await expect(card).toContainText("Used to value time spent for this customer");
      await expect(card).toContainText("$140");
      await expect(card).toContainText("$90 an hour, loaded");
      await expect(card).toContainText("$50 an hour (36%)");
      await expect(card).toContainText("Mike");
      expect(await overflow(page)).toBe(0);

      await customerPage(page, mine);
      const own = page.getByRole("region", { name: "Hourly rate" });
      await expect(own).toContainText("company default");
      await own.getByRole("button", { name: "Change rate" }).click();
      await expect(own).toContainText("Applies to time logged from today. Hours already logged keep the rate they had.");
      const box = own.getByLabel("Amount per hour");
      await box.fill("0");
      await own.getByRole("button", { name: "Save rate" }).click();
      await expect(own.getByRole("alert")).toContainText("above $0");
      await own.getByRole("button", { name: "Cancel" }).click();
      await expect(box).toBeHidden();
      await own.getByRole("button", { name: "Change rate" }).click();
      await own.getByLabel("Amount per hour").fill(label.startsWith("375") ? "135" : "150");
      expect(await overflow(page)).toBe(0);
      await own.getByRole("button", { name: "Save rate" }).click();
      await expect(own.locator(".rate-big strong")).toHaveText(label.startsWith("375") ? "$135" : "$150");
      await expect(own).not.toContainText("company default");
    });

    test("a member sees the rate but can't change it", async ({ page }) => {
      await signIn(page, "sam@taper.example");
      await customerPage(page, "Globex");
      const card = page.getByRole("region", { name: "Hourly rate" });
      await expect(card).toContainText("$125");
      await expect(card.getByRole("button", { name: "Change rate" })).toHaveCount(0);
    });

    test("Time entry asks which client for client work and values it at the client's rate", async ({ page }) => {
      await signIn(page, "sam@taper.example");
      await open(page, "Time");
      // B4 slice 1: "Add a row" opens the canvas's Time entry layout; the rate sits beside "Which client".
      await page.getByRole("button", { name: "Add a row" }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Add time" })).toBeVisible();
      const form = page.locator("form.entry-form");
      const value = page.getByTestId("entry-value");
      await form.getByLabel("Length").fill("2.5");
      await expect(value).toHaveText("None, internal");
      await expect(form.getByLabel("Which client")).toHaveCount(0);
      await form.getByRole("radio", { name: "Client work" }).check();
      await form.getByLabel("Which client").selectOption({ label: "Acme Corp" });
      await expect(page.getByTestId("client-rate")).toHaveText("$140 an hour");
      await expect(value).toHaveText("$350.00 (2.5 h at $140)");
      await expect(page.getByRole("complementary", { name: "This entry" })).toContainText("$225.00 (2.5 h at $90 loaded)");
      expect(await overflow(page)).toBe(0);
      // Client work needs a client.
      await form.getByLabel("Which client").selectOption({ label: "Pick a client" });
      await form.getByRole("button", { name: "Add entry" }).click();
      await expect(page.getByRole("alert")).toContainText("Pick which client");
      await form.getByRole("radio", { name: "Internal" }).check();
      await expect(value).toHaveText("None, internal");
    });

    test("Time report values client hours at their rates against cost", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Time report");
      const card = page.getByRole("region", { name: "Client hours at their rates" });
      await expect(card).toBeVisible();
      await expect(card.getByRole("row").filter({ hasText: "Acme Corp" })).toContainText("at $140");
      await expect(card.getByRole("row").filter({ hasText: "Globex" })).toContainText("2 h at $125");
      await expect(card.getByRole("row").filter({ hasText: "Globex" })).toContainText("$250");
      await expect(card.getByRole("row").filter({ hasText: "Other customers" })).toContainText("3 h at $120");
      await expect(card).toContainText(/Our cost for those hours is \$[\d,]+ at \$90 an hour, so they are worth \$[\d,]+ above cost\./);
      expect(await overflow(page)).toBe(0);
    });
  });
}
