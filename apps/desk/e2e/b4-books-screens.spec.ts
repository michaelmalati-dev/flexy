// B4 slice 7: Invoices, Bills (with the phone approval layout, decision 43),
// Expenses, Collections and Suppliers as the canvas draws them, at 1280 px and
// 375 px. These look and open; they approve, pay and send nothing, so the seed
// stays as other specs expect it. Adding a supplier uses a qa_test_ name.
import { expect, test } from "@playwright/test";
import { PHONE, open, overflow, qa, signIn } from "./helpers";

const DESKTOP = { viewport: { width: 1280, height: 900 } };

test.describe("Books screens at 1280 px", () => {
  test.use(DESKTOP);

  test("Invoices: owed and late, the filters, Taper expects payment, a button per row, and the customer filter", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Invoices");
    await expect(page.locator(".page-sub")).toHaveText(/^\$[\d,.]+ owed, \$[\d,.]+ of it late$/);
    await expect(page.getByRole("button", { name: "New invoice" })).toBeVisible();
    for (const t of ["All", "Draft", "Owed", "Paid"]) await expect(page.getByRole("tab", { name: t, exact: true })).toBeVisible();
    await expect(page.getByText(/^Average days to get paid: (\d+|–)$/)).toBeVisible();
    for (const col of ["Invoice", "Customer", "Issued", "Due", "Amount", "Status", "Taper expects payment"]) await expect(page.getByRole("columnheader", { name: col, exact: true })).toBeVisible();
    // The seed's Globex has paid three invoices late: its open one carries "N days late".
    await expect(page.locator(".invoices-table tr", { hasText: "Globex" }).filter({ hasText: /Part paid|Sent/ }).first()).toContainText(/\d+ days late/);
    await expect(page.locator(".invoices-table").getByRole("button", { name: /^Review / }).first()).toBeVisible();
    // The customer filter, and See their invoices from a customer's page lands on it.
    await page.getByLabel("Customer").selectOption({ label: "Globex" });
    for (const r of await page.locator(".invoices-table tbody tr").all()) await expect(r).toContainText("Globex");
    expect(await overflow(page)).toBe(0);
    await open(page, "Customers");
    await page.getByRole("button", { name: "Acme Corp", exact: true }).first().click();
    await page.getByRole("button", { name: "See their invoices" }).click();
    await expect(page.getByLabel("Customer")).toHaveValue(/.+/);
    const rows = page.locator(".invoices-table tbody tr");
    await expect(rows.first()).toContainText("Acme Corp"); // waits for the list to load (it raced in CI on PR #207)
    expect(await rows.count()).toBeGreaterThan(0);
    for (const r of await rows.all()) await expect(r).toContainText("Acme Corp");
  });

  test("Bills: the inbox cards beside the open bill with its invoice, checks and buttons; no Approve bills menu item", async ({ page }) => {
    await signIn(page, "priya@taper.example");
    await expect(page.locator("nav").getByRole("button", { name: "Approve bills", exact: true })).toHaveCount(0);
    await open(page, "Bills");
    await expect(page.locator(".page-sub")).toHaveText(/^\d+ in the inbox, \$[\d,.]+ in total\./);
    const inbox = page.getByRole("region", { name: "Inbox" });
    await expect(inbox).toContainText(/\d+ bills?/);
    const cards = inbox.locator(".bill-cards li");
    expect(await cards.count()).toBeGreaterThan(0);
    await expect(cards.first().locator(".pill").first()).toBeVisible();
    // The first bill is open on the right, as drawn.
    const bill = page.getByRole("region", { name: "Bill" });
    await expect(bill.getByRole("heading", { level: 2 })).toHaveText(/ bill/);
    await expect(bill).toContainText("Total due");
    await expect(bill.getByRole("heading", { name: "Checks" })).toBeVisible();
    await expect(bill).toContainText(/so an owner or partner must approve|so any member can approve/);
    const ib = await inbox.boundingBox(), bb = await bill.boundingBox();
    expect(ib!.x + ib!.width).toBeLessThanOrEqual(bb!.x);
    // The duplicate is approved only on purpose.
    await cards.filter({ hasText: "Possible duplicate" }).first().getByRole("button").click();
    await expect(bill.getByRole("button", { name: /^Approve \$[\d,]+ anyway$/ })).toBeVisible();
    await expect(bill.getByText(/^Possible duplicate of/)).toBeVisible();
    expect(await overflow(page)).toBe(0);
  });

  test("Expenses: three cards, the list, the card under the list and Rules in the side column", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Expenses");
    await expect(page.locator(".page-sub")).toHaveText(/^\d+ this month\. /);
    for (const label of ["Waiting to approve", "To pay back to people", "Card charges without a receipt"]) await expect(page.locator(".stat-label", { hasText: label })).toBeVisible();
    for (const col of ["Who", "What", "Amount", "Paid with", "Status"]) await expect(page.getByRole("columnheader", { name: col, exact: true })).toBeVisible();
    await expect(page.locator(".expenses-table .pill", { hasText: "Receipt missing" }).first()).toBeVisible();
    const table = await page.locator(".expenses-table").boundingBox();
    const card = await page.getByRole("region", { name: "Suggestion" }).first().boundingBox();
    expect(card!.y).toBeGreaterThan(table!.y + table!.height - 1);
    const rules = page.getByRole("region", { name: "Rules" });
    await expect(rules).toContainText("Nobody approves their own expense");
    expect((await rules.boundingBox())!.x).toBeGreaterThan(table!.x + table!.width);
    expect(await overflow(page)).toBe(0);
  });

  test("Collections: who owes us as bars, a button per row, and the card and reminder schedule in the side column", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Collections");
    await expect(page.locator(".page-sub")).toHaveText(/is late\./);
    await expect(page.getByRole("button", { name: "Send all due reminders" })).toBeVisible();
    const owes = page.getByRole("region", { name: "Who owes us" });
    await expect(owes).toContainText(/in total, matches receivables in the books/);
    await expect(owes.getByRole("progressbar")).toHaveCount(5);
    await expect(page.locator(".collections-table").getByRole("button", { name: /^(Send|Open|Plan call)/ }).first()).toBeVisible();
    const schedule = page.getByRole("region", { name: "Reminder schedule" });
    for (const w of ["3 days before", "1 day after", "14 days after", "30 days after", "60 days after"]) await expect(schedule.getByText(w, { exact: true })).toBeVisible();
    const side = await page.locator(".split-side-aside").boundingBox(), main = await page.locator(".split-side-main").boundingBox();
    expect(side!.x).toBeGreaterThan(main!.x + main!.width - 1);
    expect(await page.locator(".split-side-aside .suggestion").count()).toBeGreaterThan(0);
    expect(await overflow(page)).toBe(0);
  });

  test("Suppliers: Type, Paid this year, Owed now and Status, and a type set on adding", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Suppliers");
    await expect(page.locator(".page-sub")).toHaveText("Who we pay. A supplier can be archived only when nothing is owed to it.");
    for (const col of ["Supplier", "Type", "Paid this year", "Owed now", "Status"]) await expect(page.getByRole("columnheader", { name: col, exact: true })).toBeVisible();
    await expect(page.locator(".suppliers-table tr", { hasText: "Developer 2 contracting" })).toContainText("Contractor");
    const name = qa("supplier_type");
    if (!(await page.getByText(name).count())) {
      await page.getByRole("button", { name: "Add supplier" }).click();
      await page.getByLabel("Name").fill(name);
      await page.getByLabel("Type").fill("Printing");
      await page.getByRole("button", { name: "Add supplier" }).last().click();
    }
    const row = page.locator(".suppliers-table tr", { hasText: name });
    await expect(row).toContainText("Printing");
    await expect(row.locator(".pill")).toHaveText("Can be archived");
    await expect(row.getByRole("button", { name: `Archive ${name}` })).toBeVisible();
    await expect(page.getByText(/^Changes are recorded in the ledger under the name of the person who made them\./)).toBeVisible();
    expect(await overflow(page)).toBe(0);
  });
});

test.describe("Books screens on a 375 px phone", () => {
  test.use(PHONE);

  test("Bills opens on Approve a bill: the amount, coding, who entered it, and full-width buttons", async ({ page }) => {
    await signIn(page, "priya@taper.example");
    await open(page, "Bills");
    await expect(page.getByRole("heading", { level: 1, name: "Approve a bill" })).toBeVisible();
    await expect(page.locator(".page-sub")).toHaveText(/^Waiting on you/);
    const card = page.locator(".phone-bill .kit-card");
    await expect(card.locator(".phone-bill-amount")).toHaveText(/^\$[\d,]+(\.\d\d)?$/);
    await expect(card).toContainText("Coding");
    await expect(card).toContainText("Entered by");
    const approve = page.locator(".phone-actions").getByRole("button", { name: /^Approve / });
    await expect(approve).toBeVisible();
    const w = (await approve.boundingBox())!.width;
    expect(w).toBeGreaterThan(300);
    // The list stays below.
    await expect(page.getByRole("heading", { name: "All bills" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Inbox" })).toBeVisible();
    expect(await overflow(page)).toBe(0);
  });

  test("Invoices, Expenses, Collections and Suppliers fit", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    for (const screen of ["Invoices", "Expenses", "Collections", "Suppliers", "Bills"]) {
      await open(page, screen);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await page.waitForLoadState("networkidle");
      expect(await overflow(page), screen).toBe(0);
    }
  });
});
