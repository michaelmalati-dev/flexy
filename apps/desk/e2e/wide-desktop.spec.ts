// Runs after the phone files (files run in name order), so the long data they
// make is in place. The phone fixes (QA round 2) must leave the desktop layout as it was: the
// same screens fit 1440 x 900 with the same long data, and dialogs sit on top.

import { expect, test } from "@playwright/test";
import { open, overflow, signIn, tappable } from "./helpers";

test.use({ viewport: { width: 1440, height: 900 } });

for (const screen of ["Schedule", "Overview", "Backlog", "Board", "Settings"]) {
  test(`${screen} fits 1440 px`, async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, screen);
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
}

test("the Schedule project picker stays a sensible width on a wide screen", async ({ page }) => {
  await signIn(page, "mike@taper.example");
  await open(page, "Schedule");
  const box = (await page.getByLabel("Project").boundingBox())!;
  expect(box.width).toBeGreaterThan(150);
  expect(box.width).toBeLessThanOrEqual(28 * 16 + 1);
});

test("the work item dialog sits on top and its Close button works", async ({ page }) => {
  await signIn(page, "sam@taper.example");
  await open(page, "Board");
  await page.locator(".board button.title").first().click();
  const dialog = page.getByRole("dialog");
  const close = dialog.getByRole("button", { name: "Close" });
  await expect.poll(() => tappable(page, close)).toBe(true);
  await close.click();
  await expect(dialog).toBeHidden();
});
