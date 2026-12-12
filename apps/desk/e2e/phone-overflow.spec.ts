// QA round 2, High: on a phone one long unbroken string widened the page, so
// the browser zoomed out, the Menu button scrolled away and dialogs opened
// off-screen. Every screen here must fit 375 px with that data in place.

import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { PASSWORD, PHONE, api, open, overflow, qa, signIn } from "./helpers";

test.use(PHONE);

const LONG = "Supercalifragilisticexpialidocious".repeat(4); // 136 characters, no break
const URL_SUBJECT = `https://portal.acme.example/billing/invoices/2026/12/${"a1b2c3d4".repeat(8)}?view=full`;
const clientEmail = `${qa("client").toLowerCase()}@acme.example`;

test.beforeAll(async ({ browser }) => {
  // The long strings, made through the API as the people who would make them.
  const team = await (await browser.newContext(PHONE)).newPage();
  await signIn(team, "mike@taper.example");
  await api(team, "/api/projects", { id: randomUUID(), name: qa("Customer portal redesign and billing migration for the Acme Corp rollout"), status: "active" });
  await api(team, "/api/work/items", { id: randomUUID(), title: qa(LONG) });
  const jo = await (await browser.newContext(PHONE)).newPage();
  await signIn(jo, "jo@acme.example");
  await api(jo, "/api/tickets", { id: randomUUID(), subject: URL_SUBJECT, body: "qa_test_ the link in the subject is broken" });
  // Names are at most 100 characters (QA round 2, Medium 4): about 97, with no break.
  await api(jo, "/api/access/users", { email: clientEmail, name: qa(LONG.slice(0, 80)), role: "client_admin", password: PASSWORD }, [409]);
});

test("Backlog wraps a long unbroken title on screen instead of cutting it off", async ({ page }) => {
  await signIn(page, "mike@taper.example");
  await open(page, "Backlog");
  const title = page.getByRole("button", { name: /^qa_test_Supercali/ }).first();
  await expect(title).toBeVisible();
  const box = (await title.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(375);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
});

for (const screen of ["Schedule", "Overview", "Backlog", "Settings"]) {
  test(`${screen} fits a 375 px phone`, async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, screen);
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
}

test("the Menu button stays on screen after scrolling down Overview", async ({ page }) => {
  await signIn(page, "mike@taper.example");
  await page.waitForLoadState("networkidle");
  await page.mouse.wheel(0, 3000);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  // In the visual viewport: what the person actually sees after scrolling.
  const seen = await page.getByRole("button", { name: "Menu" }).evaluate((el) => {
    const r = el.getBoundingClientRect(), v = window.visualViewport!;
    return r.top >= v.offsetTop - 1 && r.bottom <= v.offsetTop + v.height + 1 && r.right <= v.offsetLeft + v.width + 1;
  });
  expect(seen).toBe(true);
});

for (const screen of ["Your requests", "People"]) {
  test(`a client with a long name: ${screen} fits a 375 px phone`, async ({ page }) => {
    await signIn(page, clientEmail);
    await open(page, screen);
    await page.waitForLoadState("networkidle");
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    const who = await page.locator(".portal-who-phone").boundingBox();
    expect(who!.x + who!.width).toBeLessThanOrEqual(375);
  });
}
