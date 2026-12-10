// QA round 2, High: dialogs sat under the sticky top bar (Close was covered),
// their selects ran past the dialog's edge, and a dialog taller than a
// landscape phone couldn't be scrolled to its heading or its Cancel button.

import { expect, test } from "@playwright/test";
import { LANDSCAPE, PHONE, open, signIn, tappable } from "./helpers";

test.describe("work item dialog on a 375 px phone", () => {
  test.use(PHONE);
  test("sits above the top bar, and its fields stay inside it", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    await open(page, "Board");
    await page.locator(".board button.title").first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("Sprint")).toBeVisible();
    await expect.poll(() => tappable(page, dialog.getByRole("button", { name: "Close" }))).toBe(true);
    const edge = (await dialog.boundingBox())!;
    for (const field of await dialog.locator("select, input").all()) {
      const b = (await field.boundingBox())!;
      expect(b.x + b.width, await field.evaluate((e) => e.outerHTML.slice(0, 80))).toBeLessThanOrEqual(edge.x + edge.width + 0.5);
    }
  });
});

// Signed in as a Globex client, whose screens hold none of the other tests' long data.
for (const size of [{ width: 812, height: 375 }, { width: 568, height: 320 }]) {
  test.describe(`password dialog on a landscape phone (${size.width} x ${size.height})`, () => {
    test.use({ ...LANDSCAPE, viewport: size });
    test("scrolls to its heading and its Cancel button when it's taller than the screen", async ({ page }) => {
      await signIn(page, "bob@globex.example");
      await page.getByRole("button", { name: "Password" }).click();
      const dialog = page.getByRole("dialog", { name: "Change password" });
      await dialog.getByLabel("Current password").fill("qa_test_wrong-password");
      await dialog.getByLabel("New password").fill("qa_test_brand-new-password-1");
      await dialog.getByLabel("New password").press("Enter");
      await expect(dialog.getByRole("alert")).toBeVisible();

      // The dialog is taller than the screen here, so the overlay itself must
      // scroll: to the top to show the heading, to the bottom to show Cancel.
      const heading = dialog.getByRole("heading", { name: "Change password" });
      const cancel = dialog.getByRole("button", { name: "Cancel" });
      const card = (await dialog.locator("form").boundingBox())!;
      expect(card.height).toBeGreaterThan(size.height - 32);
      await dialog.evaluate((el) => { el.scrollTop = 0; });
      expect(await heading.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(0);
      await expect.poll(() => tappable(page, heading)).toBe(true);
      await dialog.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      expect(await cancel.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(size.height);
      await expect.poll(() => tappable(page, cancel)).toBe(true);
      await cancel.click();
      await expect(dialog).toBeHidden();
    });
  });
}

// QA round 2, Medium: the My tasks rule `.task { display: grid }` also matched
// the Board's task cards (`<li class="wcard task">`), squeezing their titles
// to 21 to 46 px. Task cards must be as wide as bug and story cards.
for (const size of [{ width: 375, height: 812 }, { width: 1280, height: 800 }]) {
  test(`board task cards are as wide as the others at ${size.width} px`, async ({ browser }) => {
    const page = await (await browser.newContext({ ...PHONE, viewport: size, isMobile: size.width < 720 })).newPage();
    await signIn(page, "sam@taper.example");
    await open(page, "Board");
    const titles = page.locator(".board .wcard .title");
    await expect(titles.first()).toBeVisible();
    const cards = await page.locator(".board .wcard").evaluateAll((els) => els.map((el) => ({
      task: el.classList.contains("task"), title: Math.round(el.querySelector(".title")!.getBoundingClientRect().width), display: getComputedStyle(el).gridTemplateColumns,
    })));
    const tasks = cards.filter((c) => c.task), others = cards.filter((c) => !c.task);
    expect(tasks.length).toBeGreaterThan(0);
    expect(others.length).toBeGreaterThan(0);
    const narrowest = Math.min(...others.map((c) => c.title));
    for (const t of tasks) expect(t.title, JSON.stringify(t)).toBeGreaterThanOrEqual(narrowest - 1);
  });
}
