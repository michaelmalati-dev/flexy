// QA round 3 on phones:
//   H-2  a long work item title on My tasks wraps, and Start and Done stay on screen;
//   M-5  table cells keep ordinary words, ids, emails and amounts whole: only a
//        word wider than its cell may break (L-9: amounts never do).

import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { LANDSCAPE, PHONE, api, open, overflow, qa, signIn, tappable } from "./helpers";

const TITLE = `${qa("my_task")}_${"t".repeat(200)}`.slice(0, 200);

test.beforeAll(async ({ browser }) => {
  const mike = await (await browser.newContext()).newPage();
  await signIn(mike, "mike@taper.example");
  const users = (await (await mike.request.get(`${new URL(mike.url()).origin}/api/access/users`)).json() as { users: { id: string; email: string }[] }).users;
  await api(mike, "/api/work/items", { id: randomUUID(), title: TITLE, assigneeId: users.find((u) => u.email === "sam@taper.example")!.id });
});

/**
 * Words (runs of up to 20 characters without a space or hyphen) in table cells that the
 * browser split across two lines, and amounts split at all, as "word (screen)".
 */
async function brokenWords(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    for (const td of document.querySelectorAll("td")) {
      const amount = getComputedStyle(td).textAlign === "right";
      const walk = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const text = n.textContent ?? "";
        // A hyphen is a normal place to wrap ("INV-" / "000004"); a break anywhere else is mid-word.
        for (const m of text.matchAll(/[^\s-]+-?/g)) {
          if (!amount && m[0].length > 20) continue; // a word wider than any cell may break
          const r = document.createRange();
          r.setStart(n, m.index!);
          r.setEnd(n, m.index! + m[0].length);
          const lines = new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top)));
          if (lines.size > 1) out.push(m[0]);
        }
      }
    }
    return out;
  });
}

/** Cells whose text runs outside the cell (drawn over its neighbours), as "text (screen)". A select's options aren't drawn in the cell. */
async function spilled(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    for (const td of document.querySelectorAll("td")) {
      const cell = td.getBoundingClientRect();
      const walk = document.createTreeWalker(td, NodeFilter.SHOW_TEXT, { acceptNode: (n) => {
        const el = n.parentElement;
        // A select's options aren't drawn in the cell, and a visually hidden label isn't drawn at all.
        return !el || el.closest("select, .sr") || el.getBoundingClientRect().width <= 1 ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      } });
      outer: for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const r = document.createRange();
        r.selectNodeContents(n);
        for (const x of r.getClientRects()) {
          if (x.width && (x.left < cell.left - 1 || x.right > cell.right + 1)) { out.push((n.textContent ?? "").slice(0, 40)); break outer; }
        }
      }
    }
    return out;
  });
}

for (const [name, size] of [["375x812", PHONE], ["812x375", LANDSCAPE], ["568x320", { ...LANDSCAPE, viewport: { width: 568, height: 320 } }]] as const) {
  test.describe(`My tasks at ${name}`, () => {
    test.use(size);
    test("keeps the checkbox and a long title on screen (H-2, B4 slice 8)", async ({ page }) => {
      await signIn(page, "sam@taper.example");
      await open(page, "My tasks");
      // Up to 600 px the phone cards show; a landscape phone is wide enough for the table.
      const card = page.locator(".ptask, .my-task", { hasText: qa("my_task") }).first();
      await expect(card).toBeVisible();
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      const check = (await card.getByRole("checkbox").count()) ? card.getByRole("checkbox") : card.getByRole("button").first();
      await check.scrollIntoViewIfNeeded();
      const box = (await check.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(size.viewport.width);
      await expect.poll(() => tappable(page, check)).toBe(true);
      const title = (await card.getByRole("button").first().boundingBox())!;
      expect(title.x + title.width).toBeLessThanOrEqual(size.viewport.width);
    });
  });
}

test.describe("phone tables keep words whole (M-5, L-9)", () => {
  test.use(PHONE);
  test("team screens at 375x812", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const broken: string[] = [];
    for (const screen of ["Backlog", "Schedule", "Invoices", "Tickets", "Bills", "Statements"]) {
      await open(page, screen);
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      await page.waitForLoadState("networkidle");
      broken.push(...(await brokenWords(page)).map((w) => `${w} (${screen})`));
      broken.push(...(await spilled(page)).map((w) => `spilled: ${w} (${screen})`));
      expect(await overflow(page), screen).toBeLessThanOrEqual(0);
    }
    expect(broken).toEqual([]);
  });
});

test.describe("a client admin's People at 812x375 (M-5)", () => {
  test.use(LANDSCAPE);
  test("keeps emails whole", async ({ page }) => {
    await signIn(page, "jo@acme.example");
    await open(page, "People");
    await page.waitForLoadState("networkidle");
    expect(await brokenWords(page)).toEqual([]);
    expect(await spilled(page)).toEqual([]);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
});
