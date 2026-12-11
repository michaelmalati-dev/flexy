// B4 slice 6: Overview, Books and Statements as the canvas draws them, at
// 1280 px and 375 px: the number cards with sparklines, Books' cash chart
// (known money only, decision 24) and what customers owe by age, the Expenses
// ring, Overview's Create menu and "Today, in the order I would do it", and
// Statements' last six months and "Balance sheet, today".
import { expect, test } from "@playwright/test";
import { PHONE, open, overflow, signIn } from "./helpers";

const DESKTOP = { viewport: { width: 1280, height: 900 } };

test.describe("Overview, Books and Statements at 1280 px", () => {
  test.use(DESKTOP);

  test("Overview: the day, Create, four cards with sparklines, and Today beside the suggestion cards", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Overview");
    await expect(page.getByRole("heading", { level: 1, name: "Here is where things stand" })).toBeVisible();
    await expect(page.locator(".page-sub")).toHaveText(/^\w+day, \w{3} \d+$/);
    for (const label of ["Cash in the books", "Open tickets"]) await expect(page.locator(".stat-label", { hasText: label })).toBeVisible();
    await expect(page.locator(".stat-label", { hasText: /points done$/ })).toBeVisible();
    await expect(page.locator(".stat-label", { hasText: / forecast$/ })).toBeVisible();
    await expect(page.locator(".stat-card .sparkline")).toHaveCount(4);
    await expect(page.getByText(/^First replies on time: \d+%$/)).toBeVisible();
    const today = page.getByRole("region", { name: "Today, in the order I would do it" });
    await expect(today).toContainText("Ranked by deadline, money at stake and who is waiting");
    await expect(today.getByRole("listitem").first()).toContainText(/\S/);
    // Today sits left of the suggestion cards, once they have loaded (the column only appears with them).
    await expect(page.locator(".overview-split > .suggestions .suggestion").first()).toBeVisible();
    const t = await today.boundingBox(), s = await page.locator(".overview-split > .suggestions").boundingBox();
    expect(t!.x + t!.width).toBeLessThanOrEqual(s!.x + 1);
    // Create offers what + New offers, and opens the screen with its form.
    await page.getByRole("button", { name: "Create" }).click();
    const menu = page.getByRole("menu", { name: "Create" });
    await expect(menu.getByRole("menuitem", { name: "New ticket" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    // A card opens the screen behind its number.
    await page.locator(".stat-card", { hasText: "Cash in the books" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Books for Taper" })).toBeVisible();
    expect(await overflow(page)).toBe(0);
  });

  test("Books: cards with sparklines and pills, the cash chart beside what customers owe, the cards row and Expenses", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Books");
    await expect(page.locator(".page-sub")).toHaveText(/^\w+ so far\. /);
    await expect(page.getByRole("button", { name: "Enter a bill" })).toBeVisible();
    await expect(page.getByRole("button", { name: "New invoice" })).toBeVisible();
    for (const label of ["Cash in the books", "Customers owe us", "We owe", "Profit this month"]) {
      const card = page.locator(".stat-card", { has: page.locator(".stat-label", { hasText: new RegExp(`^${label}$`) }) });
      await expect(card.locator(".sparkline")).toBeVisible();
      await expect(card.locator(".pill")).toBeVisible();
      // Whole dollars, on one line.
      const v = card.locator(".stat-value");
      await expect(v).toHaveText(/^-?\$[\d,]+(\.\d\d)?$/);
      const box = await v.boundingBox();
      expect(box!.height).toBeLessThan(45);
    }
    const cash = page.getByRole("region", { name: "Cash ahead" });
    await expect(cash).toContainText(/from money already known/);
    await expect(cash.getByRole("img", { name: /^Cash at the end of each of the next 13 weeks/ })).toBeVisible();
    await expect(cash.locator(".cash-low")).toContainText(/^Low -?\$[\d.]+k$/);
    await expect(cash).toContainText(/The low point is the week of \w{3} \d+\./);
    // No range band or guessed figures (decision 24).
    await expect(cash).not.toContainText("range Taper expects");
    const owe = page.getByRole("region", { name: "What customers owe" });
    await expect(owe).toContainText(/in total/);
    for (const b of ["Not due", "1 to 30", "31 to 60", "Over 60"]) await expect(owe.getByText(b, { exact: true })).toBeVisible();
    const cb = await cash.boundingBox(), ob = await owe.boundingBox();
    expect(Math.abs(cb!.y - ob!.y)).toBeLessThan(2);
    const exp = page.getByRole("region", { name: "Expenses" });
    await expect(exp.getByRole("img", { name: /expenses this month are waiting for approval/ })).toBeVisible();
    await expect(exp.locator(".ring text")).toHaveText(/^\d+ of \d+$/);
    // The build's list stays below (decision 46).
    await expect(page.getByRole("heading", { name: "Needs someone" })).toBeVisible();
    expect(await overflow(page)).toBe(0);
    await exp.getByRole("button", { name: "Review expenses" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Expenses" })).toBeVisible();
  });

  test("Statements: title, Export CSV, the canvas's columns with last six months, and Balance sheet, today", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Statements");
    await expect(page.getByRole("heading", { level: 1, name: "Statements for Taper" })).toBeVisible();
    await expect(page.locator(".page-sub")).toHaveText(/^\w+ so far\. /);
    await expect(page.getByRole("button", { name: "Export CSV" })).toBeVisible();
    for (const col of ["Account", "Actual", "Last month", "Difference", "Last 6 months"]) await expect(page.getByRole("columnheader", { name: col, exact: true })).toBeVisible();
    await expect(page.locator(".pl-table .sparkline").first()).toBeVisible();
    for (const total of ["Revenue", "Spending", "Profit"]) await expect(page.locator(".pl-table tr.total", { hasText: total })).toBeVisible();
    const bs = page.getByRole("region", { name: "Balance sheet, today" });
    await expect(bs).toContainText("Total assets");
    await expect(bs).toContainText("Owner's equity");
    await expect(bs).toContainText("Liabilities and equity");
    await expect(bs.locator(".pill")).toHaveText("Balanced");
    await expect(page.getByText("Every number opens the journals behind it. Posted journals can only be reversed, never changed.")).toBeVisible();
    // The period picker stays (decision 46), and Last month says Period before for a year.
    await page.getByLabel("Period").selectOption("year");
    await expect(page.getByRole("columnheader", { name: "Period before", exact: true })).toBeVisible();
    await expect(page.locator(".page-sub")).toHaveText(/^\d{4} so far\. /);
    // An account still opens its journal lines.
    await page.locator(".pl-table tbody button.link").first().click();
    await expect(page.getByText("Closing balance")).toBeVisible();
    expect(await overflow(page)).toBe(0);
  });
});

test.describe("Overview, Books and Statements on a 375 px phone", () => {
  test.use(PHONE);

  test("each screen fits; the cash chart and the statement scroll inside their cards", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    for (const screen of ["Overview", "Books", "Statements"]) {
      await open(page, screen);
      await expect(page.locator(".stat-card, .pl-table").first()).toBeVisible();
      expect(await overflow(page), screen).toBe(0);
    }
    await open(page, "Books");
    const scroll = page.locator(".cash-ahead");
    expect(await scroll.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true);
    // Every number card's figure stays on one line.
    for (const v of await page.locator(".stat-value").all()) expect((await v.boundingBox())!.height).toBeLessThan(45);
    await open(page, "Overview");
    await expect(page.getByRole("button", { name: "Create" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Today, in the order I would do it" })).toBeVisible();
  });
});
