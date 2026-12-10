// QA round 2, Medium: on a phone one long value (a URL subject, a long name)
// made its table cell hundreds of pixels wide, pushing Status, Assignee and
// other key columns thousands of pixels off-screen. Every cell must stay
// within 16rem at 375 px, so the table scrolls a little at most.

import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { PASSWORD, PHONE, api, open, overflow, qa, signIn } from "./helpers";

test.use(PHONE);

const LONG = "Supercalifragilisticexpialidocious".repeat(4); // 136 characters, no break
const clientEmail = `${qa("tables").toLowerCase()}@acme.example`;
const MAX_CELL = 16 * 16 + 1; // 16rem

test.beforeAll(async ({ browser }) => {
  const jo = await (await browser.newContext(PHONE)).newPage();
  await signIn(jo, "jo@acme.example");
  await api(jo, "/api/tickets", { id: randomUUID(), subject: `https://portal.acme.example/billing/${"x9y8z7".repeat(12)}`, body: "qa_test_ long link" });
  await api(jo, "/api/access/users", { email: clientEmail, name: qa(LONG.slice(0, 80)), role: "client_admin", password: PASSWORD }, [409]);
  const mike = await (await browser.newContext(PHONE)).newPage();
  await signIn(mike, "mike@taper.example");
  await api(mike, "/api/deals", { id: randomUUID(), company: qa(LONG) });
  await api(mike, "/api/customers", { id: randomUUID(), name: qa(LONG) });
});

/** The widest table cell on the page, and the page's own overflow. */
async function widest(page: Page): Promise<{ cell: number; text: string }> {
  return page.evaluate(() => {
    let cell = 0, text = "";
    for (const td of document.querySelectorAll("td, th")) {
      const w = td.getBoundingClientRect().width;
      if (w > cell) { cell = w; text = (td.textContent ?? "").slice(0, 60); }
    }
    return { cell: Math.round(cell), text };
  });
}

for (const [who, screen] of [
  ["mike@taper.example", "Tickets"], ["mike@taper.example", "Outbox"], ["mike@taper.example", "Client access"],
  ["mike@taper.example", "Leads"], ["mike@taper.example", "Customers"], [clientEmail, "People"],
] as const) {
  test(`${screen}: no table cell wider than 16rem at 375 px`, async ({ page }) => {
    await signIn(page, who);
    await open(page, screen);
    await expect(page.locator("table").first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    const w = await widest(page);
    expect(w.cell, `widest cell: "${w.text}"`).toBeLessThanOrEqual(MAX_CELL);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
}
