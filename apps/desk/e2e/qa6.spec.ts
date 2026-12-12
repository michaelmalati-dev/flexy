// QA round 6, in the app:
//   Open question 2  Settings asks before closing a month, as it asks before reopening one.
//                    Cancelling closes nothing.

import { expect, test } from "@playwright/test";
import { open, signIn } from "./helpers";

for (const [label, viewport] of [["1440×900", { width: 1440, height: 900 }], ["375×812", { width: 375, height: 812 }]] as const) {
  test(`at ${label}: closing a month asks first, and cancelling closes nothing`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await signIn(page, "mike@taper.example");
    const base = new URL(page.url()).origin;
    const before = (await (await page.request.get(`${base}/api/settings`)).json() as { closedThrough: string | null }).closedThrough;
    await open(page, "Settings");
    const pick = page.locator("#close-through");
    await expect(pick.locator("option").nth(1)).toBeAttached(); // the months load with Settings
    const month = await pick.locator("option").evaluateAll((os) => (os as HTMLOptionElement[]).map((o) => o.value).find((v) => v !== ""));
    expect(month, "a month that can be closed").toBeTruthy();
    await pick.selectOption(month!);

    let asked = "";
    const closes: string[] = [];
    page.on("request", (r) => { if (r.method() === "POST" && r.url().endsWith("/api/settings/close")) closes.push(r.url()); });
    page.once("dialog", (d) => { asked = d.message(); void d.dismiss(); });
    await page.getByRole("button", { name: "Close", exact: true }).click();

    await expect.poll(() => asked).toMatch(/^Close the books through .+\? Nothing dated on or before it can be added/);
    expect(closes).toEqual([]);
    const after = (await (await page.request.get(`${base}/api/settings`)).json() as { closedThrough: string | null }).closedThrough;
    expect(after).toBe(before);
    await expect(pick).toHaveValue(month!); // the choice stays, ready to confirm
  });
}
