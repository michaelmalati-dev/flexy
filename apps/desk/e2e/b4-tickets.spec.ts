// B4 slice 3: Help tickets and the ticket page, as the team sees them.
import { expect, test, type Page } from "@playwright/test";
import { PHONE, api, open, overflow, qa, signIn } from "./helpers";

/** A ticket of this run's own, so the checks change nothing the seed's other tests read. */
async function ownTicket(page: Page, what: string): Promise<{ id: string; number: number; subject: string }> {
  const base = new URL(page.url()).origin;
  const companies = (await (await page.request.get(`${base}/api/customers`)).json()) as { customers: { id: string; name: string }[] };
  const acme = companies.customers.find((c) => c.name === "Acme Corp")!;
  const subject = qa(what);
  const r = await api<{ ticket: { id: string; number: number } }>(page, "/api/tickets", { id: crypto.randomUUID(), partyId: acme.id, subject, body: "From the e2e run", priority: "medium" });
  return { ...r.ticket, subject };
}

test.describe("Help tickets at 1280 px", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("the list follows the canvas: counts, tabs, chart, HELP-n keys and the columns", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Tickets");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Help tickets");
    await expect(page.locator(".page-sub")).toHaveText(/^\d+ open, \d+ late$/);
    for (const tab of ["All open", "Mine", "Late", "Waiting", "Escalated"]) await expect(page.getByRole("tab", { name: new RegExp(`^${tab} \\d+$`) })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Tickets per day" })).toBeVisible();
    for (const col of ["Key", "Subject", "Priority", "Clock", "Owner", "Status", "Updated"]) await expect(page.getByRole("columnheader", { name: col, exact: true })).toBeVisible();
    await expect(page.locator(".help-table td.key").first()).toHaveText(/^HELP-\d+$/);
    // Views holds the build's resolved and all-tickets lists.
    await page.getByLabel("Views").selectOption({ label: "Resolved" });
    await expect(page.getByRole("tab", { name: /^Resolved \d+$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "Can't sign in after password change" })).toBeVisible();
  });

  test("picking tickets shows the bulk bar; Set priority changes each one", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const a = await ownTicket(page, "bulk_a");
    const b = await ownTicket(page, "bulk_b");
    await open(page, "Tickets");
    await page.getByRole("checkbox", { name: `Select HELP-${a.number}` }).check();
    await page.getByRole("checkbox", { name: `Select HELP-${b.number}` }).check();
    const bar = page.getByRole("group", { name: "Selected tickets" });
    await expect(bar).toContainText("2 selected");
    await bar.getByLabel("Set priority").selectOption("low");
    await expect(page.getByRole("status")).toHaveText("Set the priority of 2 tickets.");
    for (const t of [a, b]) await expect(page.locator("tr", { hasText: t.subject }).locator(".prio-cell")).toHaveText("Low");
    await expect(bar).toHaveCount(0);
  });

  test("the ticket page: key line, Escalate to dev and its Undo, Resolve and Reopen", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const t = await ownTicket(page, "escalate");
    await open(page, "Tickets");
    await page.getByRole("button", { name: t.subject }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.subject);
    await expect(page.locator(".page-sub")).toHaveText(new RegExp(`^HELP-${t.number} from Acme Corp, their #\\d+\\. Opened `));
    await expect(page.getByRole("button", { name: "Help tickets" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Details" })).toBeVisible();
    const dev = page.locator(".kit-card", { has: page.getByRole("heading", { name: "Dev work" }) });
    await expect(dev).toContainText("Nothing linked yet.");
    await dev.getByRole("button", { name: "Escalate to dev" }).click();
    await expect(dev).toContainText(/TD-\d+/);
    await expect(dev).toContainText(`Bug: ${t.subject}. To do and linked to this ticket.`);
    // The list names it Escalated.
    await page.getByRole("button", { name: "Help tickets" }).click();
    await expect(page.locator("tr", { hasText: t.subject })).toContainText("Escalated");
    await page.getByRole("button", { name: t.subject }).click();
    await dev.getByRole("button", { name: "Undo" }).click();
    await expect(page.getByRole("status")).toContainText("stays in the backlog");
    await expect(dev).toContainText("Nothing linked yet.");
    await page.getByRole("button", { name: "Resolve" }).click();
    await expect(page.getByRole("button", { name: "Reopen" })).toBeVisible();
    await page.getByRole("button", { name: "Reopen" }).click();
    await expect(page.getByRole("button", { name: "Resolve" })).toBeVisible();
  });

  test("the composer names who sees the message", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    const t = await ownTicket(page, "composer");
    await open(page, "Tickets");
    await page.getByRole("button", { name: t.subject }).click();
    await expect(page.getByPlaceholder("Write to Acme Corp")).toBeVisible();
    await expect(page.getByRole("button", { name: "Send to Acme Corp" })).toBeVisible();
    await page.getByRole("tab", { name: "Internal note" }).click();
    await expect(page.getByPlaceholder("Write a note for the team")).toBeVisible();
    await expect(page.getByText("Only your team sees notes. Nothing is emailed.")).toBeVisible();
    await page.getByPlaceholder("Write a note for the team").fill("Checked the rate table.");
    await page.getByRole("button", { name: "Save note for the team" }).click();
    const note = page.locator(".msg-card.internal", { hasText: "Checked the rate table." });
    await expect(note).toContainText("Sam Member, internal note");
    await expect(note).toContainText("Only your team sees this");
  });

  test("a viewer reads tickets but gets no bulk bar, Assign, Resolve or Escalate", async ({ page }) => {
    await signIn(page, "val@taper.example");
    await open(page, "Tickets");
    await expect(page.getByRole("checkbox")).toHaveCount(0);
    await page.locator(".help-table .subject .link").first().click();
    await expect(page.getByRole("heading", { name: "Dev work" })).toBeVisible();
    for (const name of ["Resolve", "Escalate to dev"]) await expect(page.getByRole("button", { name })).toHaveCount(0);
    await expect(page.getByLabel("Assign")).toHaveCount(0);
  });

  test("a client still sees its own numbers, never HELP-n", async ({ page }) => {
    await signIn(page, "jo@acme.example");
    await open(page, "Your requests");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Your requests");
    await expect(page.locator("main, .main")).not.toContainText("HELP-");
  });
});

test.describe("Help tickets at 375 px", () => {
  test.use(PHONE);

  test("the list and the ticket page fit a phone", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Tickets");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Help tickets");
    expect(await overflow(page)).toBe(0);
    await page.locator(".help-table .subject .link").first().click();
    await expect(page.getByRole("heading", { name: "Dev work" })).toBeVisible();
    expect(await overflow(page)).toBe(0);
  });
});
