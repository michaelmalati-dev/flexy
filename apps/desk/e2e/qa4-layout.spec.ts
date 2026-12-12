// QA round 4, layout Mediums:
//   M-11  on Backlog, a 100-character project chip wraps inside its Title cell
//         instead of drawing over Priority, Points, Assignee, Status and Sprint;
//   M-12  the Password and work item dialogs take focus and keep Tab inside;
//   M-13  on a phone, the Books "Cash ahead" week labels and amounts are whole.

import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { LANDSCAPE, PHONE, api, open, overflow, qa, signIn, accountButton } from "./helpers";

const PROJECT = `${qa("m11")}${"W".repeat(100)}`.slice(0, 100);
const ITEM = qa("m11_item");

test.beforeAll(async ({ browser }) => {
  const mike = await (await browser.newContext()).newPage();
  await signIn(mike, "mike@taper.example");
  const base = new URL(mike.url()).origin;
  const projects = (await (await mike.request.get(`${base}/api/projects`)).json() as { projects: { id: string; name: string }[] }).projects;
  if (projects.some((p) => p.name === PROJECT)) return;
  const p = (await api<{ project: { id: string } }>(mike, "/api/projects", { id: randomUUID(), name: PROJECT, status: "active" })).project;
  const item = (await api<{ item: { id: string } }>(mike, "/api/work/items", { id: randomUUID(), title: ITEM, priority: "high" })).item;
  await api(mike, `/api/projects/${p.id}/items`, { workItemId: item.id });
});

const SIZES = [
  ["375×812", PHONE], ["812×375", LANDSCAPE],
  ["1280×800", { viewport: { width: 1280, height: 800 } }], ["1440×900", { viewport: { width: 1440, height: 900 } }],
] as const;

/** Presses Tab `n` times and says whether focus ever left the dialog. */
async function tabsStayIn(page: Page, dialog: ReturnType<Page["getByRole"]>, n: number, shift = false): Promise<boolean> {
  for (let i = 0; i < n; i++) {
    await page.keyboard.press(shift ? "Shift+Tab" : "Tab");
    if (!(await dialog.evaluate((d) => d.contains(document.activeElement)))) return false;
  }
  return true;
}

for (const [label, size] of SIZES) {
  test.describe(`at ${label}`, () => {
    test.use(size);

    test("M-11: a long project name stays inside its Epic cell on Backlog", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Backlog");
      const row = page.getByRole("row").filter({ hasText: ITEM }).first();
      await expect(row).toBeVisible();
      const chip = row.locator(".epic-tag", { hasText: qa("m11") });
      await chip.scrollIntoViewIfNeeded();
      const m = await chip.evaluate((el) => {
        const cell = el.closest("td")!, next = cell.nextElementSibling as HTMLElement;
        const c = el.getBoundingClientRect(), b = cell.getBoundingClientRect(), n = next.getBoundingClientRect();
        // What a tap at the left of the next cell, on the chip's first line, finds.
        const hit = document.elementFromPoint(n.left + 4, c.top + 6);
        return { chipRight: c.right, cellRight: b.right, nextReachable: !!hit && (hit === next || next.contains(hit)) };
      });
      expect(m.chipRight, "chip's right edge").toBeLessThanOrEqual(m.cellRight + 0.5);
      expect(m.nextReachable, "the next cell is reachable").toBe(true);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });

    test("M-12: the Password dialog takes focus and keeps Tab inside it", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      // Password is in the account menu (B4 slice 0): open it from the keyboard, then choose Password.
      const opener = accountButton(page);
      await opener.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("menuitem", { name: "Password" })).toBeFocused();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Change password" });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByLabel("Current password")).toBeFocused();
      expect(await tabsStayIn(page, dialog, 12)).toBe(true);
      expect(await tabsStayIn(page, dialog, 12, true)).toBe(true);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(opener).toBeFocused();
    });

    test("M-12: the work item dialog takes focus and keeps Tab inside it", async ({ page }) => {
      await signIn(page, "sam@taper.example");
      await open(page, "Board");
      const card = page.locator(".board button.title").first();
      await card.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByLabel("Title")).toBeVisible();
      expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
      expect(await tabsStayIn(page, dialog, 25)).toBe(true);
      expect(await tabsStayIn(page, dialog, 25, true)).toBe(true);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(card).toBeFocused();
    });
  });
}

test.describe("M-13 on a 375×812 phone", () => {
  test.use(PHONE);

  test("Cash ahead shows whole week labels and amounts", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Books");
    // Since B4 slice 6 the chart is the canvas's: an SVG that keeps at least 440 px and scrolls inside its card.
    const chart = page.getByRole("group", { name: "Cash at the end of each week" });
    await expect(chart).toBeVisible();
    const svg = chart.locator("svg.cash-chart");
    expect((await svg.boundingBox())!.width).toBeGreaterThanOrEqual(440);
    expect(await chart.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true);
    const dates = chart.locator("svg text").filter({ hasText: /^[A-Z][a-z]{2} \d{1,2}$/ });
    expect(await dates.count()).toBeGreaterThanOrEqual(3);
    // Each label is drawn at least 9 px tall, so it reads as "Dec 14", not "Dec Dec Dec".
    for (const t of await dates.all()) expect((await t.boundingBox())!.height).toBeGreaterThanOrEqual(9);
    const amounts = chart.locator("svg text").filter({ hasText: /^-?\$[\d.]+k$/ });
    expect(await amounts.count()).toBeGreaterThanOrEqual(3);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
});
