// QA round 1, P3 (ported from qa-fixes-dec10): a phone held sideways (844 x 390)
// gets the phone layout, so no screen is wider than the screen and Password and
// Sign out stay on it.

import { expect, test } from "@playwright/test";
import { LANDSCAPE, open, overflow, signIn, accountButton } from "./helpers";

test.use({ ...LANDSCAPE, viewport: { width: 844, height: 390 } });

test("no screen overflows a landscape phone", async ({ page }) => {
  await signIn(page, "mike@taper.example");
  const wide: string[] = [];
  for (const screen of ["Backlog", "Tickets", "Client access", "Schedule", "Workload", "Roadmap", "Access"]) {
    await open(page, screen);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    const extra = await overflow(page);
    if (extra > 0) wide.push(`${screen}: ${extra}px`);
  }
  const account = (await accountButton(page).boundingBox())!;
  expect(account.x + account.width).toBeLessThanOrEqual(844);
  await accountButton(page).click();
  const signOut = (await page.getByRole("menuitem", { name: "Sign out" }).boundingBox())!;
  expect(signOut.x + signOut.width).toBeLessThanOrEqual(844);
  expect(wide).toEqual([]);
});
