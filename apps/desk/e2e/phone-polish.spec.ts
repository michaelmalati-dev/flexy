// QA round 2, Lows (phone and first load): the open menu's Close stays on
// screen; buttons are at least 40 px to tap; a signed-out load has no failed
// requests apart from the expected "not signed in" answer; and an email's link
// opens the ticket it is about.

import { expect, test, type Page } from "@playwright/test";
import { PHONE, open, signIn, tappable } from "./helpers";

const SMALLEST = 39.5; // 40 px, less sub-pixel rounding

/** Every visible button on the page smaller than 40 x 40, as "label WxH". */
async function small(page: Page, scope = "body"): Promise<string[]> {
  return page.locator(scope).evaluate((root, min) => {
    const out: string[] = [];
    for (const el of root.querySelectorAll<HTMLElement>("button, [role=tab]")) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden") continue;
      if (r.width < min || r.height < min) out.push(`${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 30)} ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    return out;
  }, SMALLEST);
}

test.describe("on a 375 px phone", () => {
  test.use(PHONE);

  test("the open menu's Close is on screen however far the page was scrolled", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Tickets");
    await page.mouse.wheel(0, 1500);
    await page.getByRole("button", { name: "Menu" }).click();
    const close = page.getByRole("button", { name: "Close menu" });
    const box = (await close.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(812);
    await expect.poll(() => tappable(page, close)).toBe(true);
    await close.click();
    await expect(page.locator("nav").getByRole("button", { name: "Tickets", exact: true })).toBeHidden();
  });

  test("buttons are at least 40 px to tap, destructive ones included", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const found: string[] = [];
    for (const screen of ["Time", "Tickets", "Schedule", "Access", "Client access", "Settings"]) {
      await open(page, screen);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await page.waitForLoadState("networkidle");
      found.push(...(await small(page, ".main")).map((s) => `${screen}: ${s}`));
    }
    await page.getByRole("button", { name: "Password" }).click();
    found.push(...(await small(page, "[role=dialog]")).map((s) => `Password dialog: ${s}`));
    expect(found).toEqual([]);
  });

  test("an email's link opens the ticket it is about", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    const base = new URL(page.url()).origin;
    const list = await (await page.request.get(`${base}/api/tickets?view=all`)).json() as { tickets: { id: string; subject: string }[] };
    const t = list.tickets[0]!;
    await page.goto(`/?go=tickets&id=${t.id}`);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(t.subject);
    expect(new URL(page.url()).search).toBe(""); // a reload starts fresh
  });
});

test("a signed-out load fetches the icon and nothing fails but the sign-in check", async ({ page }) => {
  const failed: string[] = [];
  page.on("response", (r) => { if (r.status() >= 400 && !(r.status() === 401 && r.url().endsWith("/api/me"))) failed.push(`${r.status()} ${r.url()}`); });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  const icon = await page.request.get("/favicon.ico");
  expect(icon.status()).toBe(200);
  expect(icon.headers()["content-type"]).toMatch(/image/);
  expect(failed).toEqual([]);
});
