// QA round 3, Lows in the app:
//   L-8   the invoice form says what is wrong with an amount and won't save it, instead of previewing -$5.00
//         or a 27-digit total;
//   L-10  selects, inputs and checkboxes are at least 40 px to tap on a phone;
//   L-11  the phone menu works as a modal: focus moves in, Tab stays in, Escape closes it, focus returns to Menu;
//   L-12  Escape closes the Password dialog;
//   L-13  a phone table's rows span the whole table;
//   L-14  a long company name in Pipeline wraps inside its column.

import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { LANDSCAPE, PHONE, api, open, overflow, qa, signIn } from "./helpers";

const SMALLEST = 39.5;
const COMPANY = `${qa("pipeline")}_${"c".repeat(198)}`.slice(0, 198);

test.beforeAll(async ({ browser }) => {
  const mike = await (await browser.newContext()).newPage();
  await signIn(mike, "mike@taper.example");
  await api(mike, "/api/deals", { id: randomUUID(), company: COMPANY });
});

/** Visible form controls under 40 px tall, as "kind WxH (screen)"; a checkbox counts its label. */
async function smallControls(page: Page, screen: string): Promise<string[]> {
  return page.evaluate(([min, screen]) => {
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(".main input, .main select, .main textarea")) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || (el as HTMLInputElement).type === "hidden" || el.closest(".sr")) continue;
      const box = (el as HTMLInputElement).type === "checkbox" || (el as HTMLInputElement).type === "radio" ? (el.closest("label") ?? el).getBoundingClientRect() : r;
      if (box.height < (min as number)) out.push(`${el.tagName.toLowerCase()}${(el as HTMLInputElement).type ? `[${(el as HTMLInputElement).type}]` : ""} ${Math.round(box.width)}x${Math.round(box.height)} (${screen})`);
    }
    return out;
  }, [SMALLEST, screen] as const);
}

test.describe("on a 375 px phone", () => {
  test.use(PHONE);

  test("L-10: form controls are at least 40 px tall", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const small: string[] = [];
    for (const screen of ["Board", "Backlog", "Access", "Reports", "Statements", "Tickets", "Schedule"]) {
      await open(page, screen);
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      await page.waitForLoadState("networkidle");
      small.push(...(await smallControls(page, screen)));
    }
    expect(small).toEqual([]);
  });

  test("L-11: the menu takes focus, keeps Tab inside, closes on Escape and gives focus back to Menu", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const menu = page.getByRole("button", { name: "Menu" });
    await menu.click();
    await expect(page.getByRole("button", { name: "Close menu" })).toBeFocused();
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => !!document.activeElement?.closest("nav")), `Tab ${i + 1} left the menu`).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Close menu" })).toBeHidden();
    await expect(page.getByRole("button", { name: "Menu" })).toBeFocused();
    // Closing with its own Close button gives focus back too.
    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("button", { name: "Close menu" }).click();
    await expect(page.getByRole("button", { name: "Menu" })).toBeFocused();
  });

  test("L-12: Escape closes the Password dialog", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    await page.getByRole("button", { name: "Password" }).click();
    await expect(page.getByRole("dialog", { name: "Change password" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Change password" })).toBeHidden();
  });

  test("L-8: the invoice form names a bad amount and won't save it", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Invoices");
    await page.getByRole("button", { name: "New invoice" }).click();
    const save = page.getByRole("button", { name: "Save draft" });
    await page.getByLabel("Line 1 quantity").fill("-1");
    await page.getByLabel("Line 1 price").fill("5");
    await expect(page.getByRole("alert")).toContainText("must be above zero");
    await expect(save).toBeDisabled();
    await expect(page.getByText("-$5.00")).toHaveCount(0);
    await page.getByLabel("Line 1 quantity").fill("999999999999");
    await page.getByLabel("Line 1 price").fill("999999999999");
    await expect(page.getByRole("alert")).toContainText("more than $100,000,000.00");
    await expect(save).toBeDisabled();
    await page.getByLabel("Line 1 quantity").fill("1");
    await page.getByLabel("Line 1 price").fill("1,000");
    await expect(page.getByRole("alert")).toContainText("without commas");
    await page.getByLabel("Line 1 price").fill("1000");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(save).toBeEnabled();
  });

  test("L-14: a long company name wraps inside its Pipeline column", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Pipeline");
    await checkPipeline(page);
  });
});

test.describe("at 812x375", () => {
  test.use(LANDSCAPE);
  test("L-13: table rows span the whole table", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const short: string[] = [];
    for (const screen of ["Time", "Tickets", "Invoices"]) {
      await open(page, screen);
      await page.waitForLoadState("networkidle");
      short.push(...await page.evaluate((s) => [...document.querySelectorAll(".main table")].flatMap((t) => {
        const box = (t.parentElement ?? t).getBoundingClientRect();
        const row = t.querySelector("tr")?.getBoundingClientRect();
        return row && row.width + 2 < box.width ? [`${s}: row ${Math.round(row.width)} of ${Math.round(box.width)}`] : [];
      }), screen));
    }
    expect(short).toEqual([]);
  });
});

test.describe("at 1280 px", () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  test("L-14: a long company name wraps inside its Pipeline column", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Pipeline");
    await checkPipeline(page);
  });
});

async function checkPipeline(page: Page) {
  const title = page.getByRole("button", { name: new RegExp(`^${qa("pipeline")}`) }).first();
  await expect(title).toBeVisible();
  const [button, column] = await title.evaluate((b) => [b.getBoundingClientRect().toJSON(), b.closest(".panel")!.getBoundingClientRect().toJSON()]);
  expect(button.right).toBeLessThanOrEqual(column.right + 1);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
}
