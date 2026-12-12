// QA round 6, layout, at 375×812, 812×375, 1280×800 and 1440×900:
//   R6-05  Help tickets: the row checkboxes sit in their 44 px column, show, and take the tap;
//   R6-06  pop-up menus (Overview Create, Ideas Sort, Reports window, Workload weeks) stay on screen;
//   R6-07  on a phone, tapping a deal (Pipeline) or a lead (Leads) brings its panel into view;
//   R6-08  labels, headers and amounts wrap between words only ("Complete sprint", "$540.00", "Name", "40.0");
//   R6-15  phone tap targets are at least 40 px;
//   R6-16  the Reports burndown keeps readable labels on a phone, scrolling inside its card.
//
// Set E2E_SHOTS to a folder to keep a screenshot of each state (the PR's before and after pictures).

import { mkdirSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { LANDSCAPE, PHONE, open, signIn } from "./helpers";

const SIZES = [
  ["375x812", PHONE, true],
  ["812x375", LANDSCAPE, true],
  ["1280x800", { viewport: { width: 1280, height: 800 } }, false],
  ["1440x900", { viewport: { width: 1440, height: 900 } }, false],
] as const;

const SHOTS = process.env.E2E_SHOTS;
/** Boxes that hold Desk's own words and figures (what people type may still break anywhere, so it never widens a page). */
const LABELS = "button:is(.primary, .secondary, .ghost, .danger, .small-btn)";
async function shot(page: Page, name: string, size: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}-${size}.png` });
}

/** The words of `els`' text that are drawn across two lines (broken mid-word). */
async function brokenWords(els: Locator): Promise<string[]> {
  return els.evaluateAll((nodes) => {
    const out: string[] = [];
    for (const el of nodes) {
      if (!(el instanceof HTMLElement) || el.offsetParent === null) continue;
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const text = n.textContent ?? "";
        // A break after a hyphen ("Business-/hours") is between words; only a break inside a run of letters, digits or punctuation counts.
        for (const m of text.matchAll(/[^\s\-‐]+/g)) {
          const r = document.createRange();
          r.setStart(n, m.index!); r.setEnd(n, m.index! + m[0].length);
          const tops = new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top)));
          if (tops.size > 1) out.push(m[0]);
        }
      }
    }
    return out;
  });
}

/** The tappable box of a control: the label around a checkbox, else the control itself. */
async function tapBox(el: Locator): Promise<{ w: number; h: number }> {
  return el.evaluate((e) => {
    const box = (e instanceof HTMLInputElement && e.closest("label")) || e;
    const r = box.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  });
}
async function expectTappable(els: Locator, what: string): Promise<void> {
  await expect(els.first(), `${what}: shown`).toBeVisible();
  const n = await els.count();
  expect(n, `${what}: found on the page`).toBeGreaterThan(0);
  for (let i = 0; i < n; i++) {
    const b = await tapBox(els.nth(i));
    expect(b.h, `${what} #${i + 1} height`).toBeGreaterThanOrEqual(40);
    expect(b.w, `${what} #${i + 1} width`).toBeGreaterThanOrEqual(40);
  }
}

/** Whether the element's top is on screen, below the sticky top bar. */
const topOnScreen = (el: Locator) => el.evaluate((e) => {
  const r = e.getBoundingClientRect();
  return r.top >= 0 && r.top < window.innerHeight - 40;
});

for (const [size, use, phone] of SIZES) {
  test.describe(`at ${size}`, () => {
    test.use(use);

    test("R6-05: Help tickets' row checkboxes show in their column and take the tap", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Tickets");
      const box = page.locator('input[aria-label^="Select HELP-"]').first();
      await expect(box).toBeVisible();
      await box.scrollIntoViewIfNeeded();
      await shot(page, "r6-05-tickets", size);
      const fit = await box.evaluate((input) => {
        const cell = input.closest("td")!;
        const c = cell.getBoundingClientRect(), b = input.getBoundingClientRect();
        const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        return {
          inside: b.left >= c.left - 1 && b.right <= c.right + 1,
          ownScroll: cell.scrollWidth > cell.clientWidth + 1,
          hits: hit === input || (hit instanceof HTMLElement && hit.contains(input)),
        };
      });
      expect(fit).toEqual({ inside: true, ownScroll: false, hits: true });
      await box.click();
      await expect(box).toBeChecked();
      const all = page.getByRole("checkbox", { name: "Select every ticket shown" });
      await expect(all).toBeVisible();
      await all.click();
      await expect(page.locator('input[aria-label^="Select HELP-"]:not(:checked)')).toHaveCount(0);
    });

    test("R6-06: pop-up menus open inside the screen", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      const menus: [string, string | RegExp][] = [["Overview", "Create"], ["Ideas", /^Sort:/], ["Reports", /^Window:/], ["Workload", /^Weeks shown:/]];
      for (const [screen, label] of menus) {
        await open(page, screen);
        const button = page.locator(".content").getByRole("button", { name: label });
        await button.click();
        const menu = page.getByRole("menu");
        await expect(menu).toBeVisible();
        await shot(page, `r6-06-${screen.toLowerCase()}-menu`, size);
        const r = await menu.evaluate((m) => { const b = m.getBoundingClientRect(); return { left: Math.round(b.left), right: Math.round(b.right), vw: document.documentElement.clientWidth }; });
        expect(r.left, `${screen} menu left edge`).toBeGreaterThanOrEqual(0);
        expect(r.right, `${screen} menu right edge`).toBeLessThanOrEqual(r.vw);
        // Every item reads in full.
        for (const item of await menu.getByRole("menuitem").all()) {
          const fits = await item.evaluate((e) => { const b = e.getBoundingClientRect(); return b.left >= 0 && b.right <= document.documentElement.clientWidth; });
          expect(fits, `${screen}: ${await item.textContent()}`).toBe(true);
        }
        await page.keyboard.press("Escape");
        await expect(menu).toBeHidden();
      }
    });

    test("R6-07: tapping a deal or a lead brings its panel into view", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      for (const [screen, company] of [["Pipeline", "Cimarron Plumbing"], ["Leads", "Redline Auto Wraps"]] as const) {
        await open(page, screen);
        await page.locator(".content").getByRole("button", { name: company, exact: true }).first().click();
        const heading = page.getByRole("heading", { level: 2, name: company, exact: true });
        await expect(heading).toBeVisible();
        await page.waitForTimeout(600); // let a smooth scroll finish, for the picture only
        await shot(page, `r6-07-${screen.toLowerCase()}-panel`, size);
        await expect.poll(() => topOnScreen(heading), { message: `${screen}: the ${company} panel's top is on screen` }).toBe(true);
      }
    });

    test("R6-08: buttons, headers and amounts wrap only between words", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Backlog");
      const complete = page.getByRole("button", { name: "Complete sprint" });
      await expect(complete).toBeVisible();
      await shot(page, "r6-08-backlog", size);
      expect(await brokenWords(complete)).toEqual([]);
      expect(await brokenWords(page.locator(`.content :is(${LABELS}, th)`))).toEqual([]);

      await open(page, "Timesheets");
      const review = page.getByRole("row", { name: /Priya/ }).getByRole("button", { name: "Review" });
      await review.click();
      await expect(page.locator(".content dd").filter({ hasText: /\$\d/ }).first()).toBeVisible();
      await shot(page, "r6-08-timesheet-review", size);
      expect(await brokenWords(page.locator(`.content :is(${LABELS}, th, dd.strong)`))).toEqual([]);

      await open(page, "Ideas");
      await page.getByRole("row", { name: /Approve bills from a phone/ }).getByRole("button", { name: "Decide" }).click();
      await expect(page.locator(".score-sum")).toBeVisible();
      await page.locator(".score-sum").scrollIntoViewIfNeeded();
      await shot(page, "r6-08-decide", size);
      expect(await brokenWords(page.locator(`.content :is(${LABELS}, th, .score-sum)`))).toEqual([]);
    });

    test("R6-08: the client's People table headers wrap only between words", async ({ page }) => {
      await signIn(page, "jo@acme.example");
      await page.getByRole("navigation", { name: "Portal" }).getByRole("button", { name: "People" }).click();
      await expect(page.getByRole("columnheader", { name: "Name" }).first()).toBeVisible();
      await shot(page, "r6-08-portal-people", size);
      expect(await brokenWords(page.locator(".portal th"))).toEqual([]);
    });

    test("R6-16: the Reports burndown keeps readable labels", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Reports");
      const chart = page.locator("svg.burndown");
      await expect(chart).toBeVisible();
      await chart.scrollIntoViewIfNeeded();
      await shot(page, "r6-16-burndown", size);
      const px = await chart.evaluate((svg) => {
        const s = svg as SVGSVGElement;
        const scale = s.getBoundingClientRect().width / s.viewBox.baseVal.width;
        return Math.min(...[...s.querySelectorAll("text")].map((t) => Number(t.getAttribute("font-size") ?? 11) * scale));
      });
      expect(px, "the smallest label, in px").toBeGreaterThanOrEqual(9);
      // Nothing scrolls the page sideways: the chart scrolls inside its card.
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    });

    if (phone) {
      test("R6-15: phone tap targets are at least 40 px", async ({ page }) => {
        await signIn(page, "mike@taper.example");
        await open(page, "Customers");
        await shot(page, "r6-15-customers", size);
        await expectTappable(page.locator(".content .chip-tab"), "Customers filter chip");
        await page.locator(".content").getByRole("button", { name: "Acme Corp", exact: true }).first().click();
        await page.getByRole("button", { name: /^Manage / }).first().scrollIntoViewIfNeeded();
        await shot(page, "r6-15-customer", size);
        await expectTappable(page.getByRole("button", { name: /^Manage / }), "Portal logins Manage");

        await open(page, "Invoices");
        await expectTappable(page.locator(".content .chip-tab"), "Invoices filter chip");
        await expectTappable(page.getByLabel("Customer"), "Invoices Customer select");
        await shot(page, "r6-15-invoices", size);

        await open(page, "Projects");
        await page.locator(".content :is(button.proj-card, td.proj-name button):visible", { hasText: "Documents and payments" }).first().click();
        await expectTappable(page.getByRole("checkbox", { name: /^(Mark done|Reopen): TD-/ }), "Project task checkbox");
        await shot(page, "r6-15-project", size);


        await open(page, "Tickets");
        await expectTappable(page.locator(".content").getByRole("button", { name: "Dismiss" }), "Suggestion card Dismiss");

        await open(page, "Settings");
        await expectTappable(page.locator("#close-through"), "Settings close-through select");
      });

      test("R6-15: the Time grid and the timer's Discard are at least 40 px", async ({ page }) => {
        await signIn(page, "sam@taper.example");
        await open(page, "Time");
        await expectTappable(page.locator("button.cell:not(:disabled)"), "Time grid cell");
        await page.getByRole("button", { name: /^Start (timer|on )/ }).first().click();
        const discard = page.getByRole("button", { name: "Discard" });
        await shot(page, "r6-15-time", size);
        await expectTappable(discard, "Timer Discard");
        await discard.click();
      });

      test("R6-15: My tasks checkboxes are at least 40 px", async ({ page }) => {
        test.skip(size !== "375x812", "812×375 shows the My tasks table, which has no checkboxes");
        await signIn(page, "sam@taper.example");
        await open(page, "My tasks");
        const boxes = page.getByRole("checkbox", { name: /^Mark TD-\d+ done$/ });
        await expect(boxes.first()).toBeVisible();
        await shot(page, "r6-15-my-tasks", size);
        await expectTappable(boxes, "My tasks checkbox");
      });

      test("R6-15: the client portal header buttons are at least 40 px tall", async ({ page }) => {
        await signIn(page, "jo@acme.example");
        const head = page.locator(".portal-head");
        await shot(page, "r6-15-portal-head", size);
        await expectTappable(head.getByRole("button", { name: /^(Your requests|People|Password|Sign out)$/ }), "Portal header button");
      });
    }
  });
}
