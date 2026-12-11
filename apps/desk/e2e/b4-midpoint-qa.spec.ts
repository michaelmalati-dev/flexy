// B4 midpoint QA: the Schedule timeline on a 375 px phone opened on empty grid
// (Medium), and at 1280 px its last date label ran past the card with an 11 px
// scrollbar (Low). Checked on the Schedule screen and the project page's tab.
import { expect, test, type Page } from "@playwright/test";
import { PHONE, open, overflow, signIn } from "./helpers";

const PROJECT = "Documents and payments";

async function openSchedule(page: Page, where: "screen" | "tab"): Promise<void> {
  if (where === "screen") {
    await open(page, "Schedule");
  } else {
    await open(page, "Projects");
    await page.getByRole("button", { name: PROJECT, exact: true }).first().click();
    await page.getByRole("tab", { name: "Schedule", exact: true }).click();
  }
  await expect(page.getByRole("img", { name: "Schedule chart" })).toBeVisible();
}

/** Boxes, in page pixels, of the chart's scroll area and what should show in it. */
async function boxes(page: Page) {
  return page.evaluate(() => {
    const sc = document.querySelector<HTMLElement>(".gantt-scroll")!;
    const r = sc.getBoundingClientRect();
    const box = (e: Element | null) => { if (!e) return null; const b = e.getBoundingClientRect(); return { left: b.left, right: b.right, mid: (b.left + b.right) / 2 }; };
    const firstOpen = [...document.querySelectorAll(".pg-bar.open, .pg-bar.critical")][0] ?? null;
    return {
      view: { left: r.left, right: r.left + sc.clientWidth }, scrollWidth: sc.scrollWidth, clientWidth: sc.clientWidth, scrollLeft: sc.scrollLeft,
      names: box(document.querySelector(".pg-row .pg-label")), today: box(document.querySelector(".pg-todayline")),
      bar: box(firstOpen), diamond: box(document.querySelector(".pg-diamond:not(.was)")),
      axis: [...document.querySelectorAll(".pg-axis > span")].map((e) => ({ text: e.textContent, ...box(e)! })),
    };
  });
}

test.describe("the Schedule timeline on a 375 px phone", () => {
  test.use(PHONE);
  for (const where of ["screen", "tab"] as const) {
    test(`${where === "screen" ? "Schedule" : "the project's Schedule tab"} opens on Today with the first bar and the release in view, names pinned, and a hint that it scrolls`, async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await openSchedule(page, where);
      await expect(page.getByTestId("gantt-hint")).toHaveText(/Swipe sideways to see the whole timeline/);
      await expect.poll(async () => (await boxes(page)).scrollLeft).toBeGreaterThan(0);
      const b = await boxes(page);
      expect(b.scrollWidth).toBeGreaterThan(b.clientWidth);
      // The names stay at the left, and are no wider than about a third of the chart.
      expect(b.names!.left).toBeGreaterThanOrEqual(b.view.left - 1);
      expect(b.names!.right - b.names!.left).toBeLessThan(b.clientWidth * 0.4);
      const shows = (x: { left: number; right: number; mid: number } | null) => x !== null && x.mid > b.names!.right && x.mid < b.view.right;
      expect(shows(b.today), "Today").toBe(true);
      expect(shows(b.bar), "the first unfinished bar").toBe(true);
      expect(shows(b.diamond), "the release").toBe(true);
      expect(await overflow(page)).toBe(0);
    });
  }
});

test.describe("the Schedule timeline at 1280×800", () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  for (const where of ["screen", "tab"] as const) {
    test(`${where === "screen" ? "Schedule" : "the project's Schedule tab"}: every date label inside the card, no sideways scrollbar, no hint`, async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await openSchedule(page, where);
      const b = await boxes(page);
      expect(b.scrollWidth, "the chart's scroll width").toBeLessThanOrEqual(b.clientWidth);
      for (const a of b.axis) expect(a.right, `"${a.text}"`).toBeLessThanOrEqual(b.view.right);
      await expect(page.getByTestId("gantt-hint")).toHaveCount(0);
      expect(await overflow(page)).toBe(0);
    });
  }
});
