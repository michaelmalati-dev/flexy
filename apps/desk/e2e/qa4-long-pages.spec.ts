// QA round 4, H-2: one long unbroken value must not widen the eight non-table
// pages QA found (the customer page with Change rate, Edit customer, the
// project page with Add and Edit milestone, Pipeline "Mark won", Updates,
// Books, the invoice page with Record payment, and Bills), at phone,
// landscape phone, laptop and wide desktop sizes. Each page keeps its width,
// and the things QA found off-screen (Books' buttons, the invoice total, the
// amount being approved, Add milestone) stay on screen and tappable.

import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { LANDSCAPE, PHONE, api, open, overflow, qa, signIn, tappable } from "./helpers";

const long = (what: string, n = 200) => `${qa(what)}_${"X".repeat(n)}`.slice(0, n);
const CUSTOMER = long("h2_customer");
const SUPPLIER = long("h2_supplier");
const PROJECT = long("h2_project", 100);
const DEAL = long("h2_deal");
const MEMO = long("h2_memo");
const EMAIL = `${"e".repeat(60)}@${"d".repeat(63)}.example`;
const UPDATE_WEEK = "2020-01-06"; // a Monday no other test writes
const today = () => new Date(Date.now() - 6 * 3_600_000).toISOString().slice(0, 10); // Tulsa's day, near enough for dates in the past

test.beforeAll(async ({ browser }) => {
  const mike = await (await browser.newContext()).newPage();
  await signIn(mike, "mike@taper.example");
  const base = new URL(mike.url()).origin;
  const get = async <T>(path: string) => (await (await mike.request.get(`${base}${path}`)).json()) as T;
  // A retry runs this again in a new worker: make each record once.
  const customers = (await get<{ customers: { id: string; name: string }[] }>("/api/customers")).customers;
  let customerId = customers.find((c) => c.name === CUSTOMER)?.id;
  if (!customerId) customerId = (await api<{ customer: { id: string } }>(mike, "/api/customers", { id: randomUUID(), name: CUSTOMER, email: EMAIL })).customer.id;
  const projects = (await get<{ projects: { name: string }[] }>("/api/projects")).projects;
  if (!projects.some((p) => p.name === PROJECT)) await api(mike, "/api/projects", { id: randomUUID(), name: PROJECT, partyId: customerId, status: "active" });
  const deals = await get<{ deals?: { company: string }[]; stages?: { deals: { company: string }[] }[] }>("/api/deals");
  if (!JSON.stringify(deals).includes(DEAL)) await api(mike, "/api/deals", { id: randomUUID(), company: DEAL });
  const accounts = await get<{ revenue: { id: string }[]; expense: { id: string }[] }>("/api/books/accounts");
  const invoices = await get<unknown>("/api/invoices");
  if (!JSON.stringify(invoices).includes(MEMO)) {
    const inv = (await api<{ invoice: { id: string; version: number } }>(mike, "/api/invoices", {
      id: randomUUID(), customerId, issuedOn: today(), dueOn: today(), memo: MEMO,
      lines: [{ accountId: accounts.revenue[0]!.id, description: MEMO, quantity: "1", unitPrice: "99999999.99" }],
    })).invoice;
    await api(mike, `/api/invoices/${inv.id}/create`, { expectedVersion: inv.version });
  }
  const suppliers = (await get<{ suppliers: { id: string; name: string }[] }>("/api/suppliers")).suppliers;
  let supplierId = suppliers.find((s) => s.name === SUPPLIER)?.id;
  if (!supplierId) {
    supplierId = (await api<{ supplier: { id: string } }>(mike, "/api/suppliers", { id: randomUUID(), name: SUPPLIER })).supplier.id;
    for (let i = 0; i < 2; i++) {
      await api(mike, "/api/bills", { id: randomUUID(), supplierId, reference: "qa_test_h2", billDate: today(), dueOn: today(), memo: MEMO,
        lines: [{ accountId: accounts.expense[0]!.id, description: MEMO, quantity: "1", unitPrice: "1234.56" }] });
    }
  }
  await api(mike, "/api/updates", { id: randomUUID(), weekStart: UPDATE_WEEK, health: "on_track", summary: "U".repeat(2000) }, [409]);
});

const SIZES = [
  ["375×812 phone", PHONE],
  ["812×375 landscape phone", LANDSCAPE],
  ["1280×800 laptop", { viewport: { width: 1280, height: 800 } }],
  ["1440×900 desktop", { viewport: { width: 1440, height: 900 } }],
] as const;

/** The page is no wider than the screen. */
async function fits(page: Page, what: string) {
  await page.waitForLoadState("networkidle");
  expect(await overflow(page), `${what}: page wider than the screen`).toBeLessThanOrEqual(0);
}

/** The element is inside the screen's width and a tap on it lands on it, not on something drawn over it. */
async function onScreen(page: Page, el: Locator, what: string) {
  await el.scrollIntoViewIfNeeded();
  const box = (await el.boundingBox())!;
  expect(box, what).toBeTruthy();
  expect(box.x, `${what}: left edge`).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, `${what}: right edge`).toBeLessThanOrEqual(page.viewportSize()!.width);
  // Playwright's trial tap scrolls the element clear of the sticky top bar and fails if anything else would take the tap.
  await el.click({ trial: true, timeout: 5000 });
  await expect.poll(() => tappable(page, el), `${what}: tappable`).toBe(true);
}

for (const [label, size] of SIZES) {
  test.describe(`at ${label}`, () => {
    test.use(size);

    test("the customer page, Change rate and Edit customer fit", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Customers");
      await page.getByRole("searchbox", { name: "Search customers" }).fill(qa("h2_customer"));
      await page.getByRole("button", { name: CUSTOMER, exact: true }).click();
      const card = page.getByRole("region", { name: "Hourly rate" });
      await expect(card).toBeVisible();
      await fits(page, "customer page");
      await card.getByRole("button", { name: "Change rate" }).click();
      await fits(page, "Change rate");
      await onScreen(page, card.getByRole("button", { name: "Save rate" }), "Save rate");
      await card.getByRole("button", { name: "Cancel" }).click();
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await expect(page.locator(".crumb").getByRole("button", { name: CUSTOMER, exact: true })).toBeVisible();
      await fits(page, "Edit customer");
      await onScreen(page, page.locator(".crumb").getByRole("button", { name: CUSTOMER, exact: true }), "back link");
    });

    test("the project page with Add and Edit milestone fits", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Projects");
      await page.getByRole("button", { name: PROJECT, exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name: PROJECT })).toBeVisible();
      await fits(page, "project page");
      const add = page.getByRole("button", { name: "Add milestone" });
      await onScreen(page, add, "Add milestone");
      await add.click();
      await fits(page, "Add milestone");
      const name = `${label.slice(0, 4)}${"M".repeat(96)}`;
      await page.getByLabel("Milestone").fill(name);
      await page.getByLabel("Date").fill("2027-03-01");
      await page.getByRole("button", { name: "Add milestone" }).click();
      await expect(page.getByText(name)).toBeVisible();
      await fits(page, "project page with a long milestone");
      await page.getByRole("row").filter({ hasText: name }).getByRole("button", { name: "Edit" }).click();
      await expect(page.getByRole("button", { name: "Save milestone" })).toBeVisible();
      await fits(page, "Edit milestone");
      await onScreen(page, page.getByRole("button", { name: "Save milestone" }), "Save milestone");
    });

    test("Pipeline: a long company's deal and Mark won fit", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Pipeline");
      await page.getByRole("button", { name: DEAL }).first().click();
      await expect(page.getByRole("heading", { level: 2, name: DEAL })).toBeVisible();
      await fits(page, "deal");
      await page.getByRole("button", { name: "Mark won" }).click();
      await fits(page, "Mark won");
      await onScreen(page, page.getByRole("button", { name: "Mark won" }), "Mark won");
    });

    test("Updates with a 2,000-character summary fit", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Updates");
      await page.locator(".all-updates").getByRole("button").last().click();
      await expect(page.getByText(/^U{50}/).first()).toBeVisible();
      await fits(page, "Updates");
    });

    test("Books keeps its buttons on screen", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Books");
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await fits(page, "Books");
      for (const name of ["Approve bills", "Compare"]) {
        const b = page.getByRole("button", { name, exact: true }).first();
        if (await b.count()) await onScreen(page, b, `Books: ${name}`);
      }
    });

    test("the invoice page and Record payment keep the total on screen", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Invoices");
      await page.getByRole("row").filter({ hasText: qa("h2_customer") }).first().click();
      const total = page.getByText("$99,999,999.99").first();
      await expect(total).toBeVisible();
      await fits(page, "invoice page");
      await onScreen(page, total, "invoice total");
      await page.getByRole("button", { name: "Record payment" }).click();
      await fits(page, "Record payment");
      await onScreen(page, page.getByRole("button", { name: "Record payment" }), "Record payment");
    });

    // Since B4 slice 7 (decision 43) Bills does the approving: the phone's "Approve a bill" layout, and the bill's own pane.
    test("Bills keeps the long supplier's amount and Approve on screen", async ({ page }) => {
      await signIn(page, "priya@taper.example");
      await open(page, "Bills");
      await fits(page, "Bills");
      await page.locator(".bill-cards button").filter({ hasText: qa("h2_supplier") }).first().click();
      const panel = page.getByRole("region", { name: "Bill" });
      await expect(panel).toContainText(qa("h2_supplier"));
      await fits(page, "the bill");
      await onScreen(page, panel.getByText("$1,234.56").first(), "amount being approved");
      await onScreen(page, panel.getByRole("button", { name: /^Approve/ }).first(), "Approve");
    });
  });
}
