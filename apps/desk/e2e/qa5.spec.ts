// QA round 5, in the app:
//   R5-M-1  closing a Backlog item's dialog gives focus back to the row's title button;
//   R5-L-1  on a landscape phone a 100-character login name keeps the top bar one row tall;
//   R5-L-2  a backdrop tap on the Board gives focus back to the card; Escape on Change rate gives it to "Change rate";
//   R5-L-3  Escape (or a backdrop tap) in a work item's dialog saves a typed title or description, as Close does.

import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { LANDSCAPE, PASSWORD, PHONE, api, open, qa, signIn } from "./helpers";

const ITEM = qa("r5m1_item");
const SAVED = qa("r5l3_item");
const LONG_LOGIN = `${qa("r5l1").toLowerCase()}@taper.example`;
const LONG_NAME = `${qa("r5l1")}${"W".repeat(100)}`.slice(0, 100);

const SIZES = [
  ["375×812", PHONE],
  ["812×375", LANDSCAPE],
  ["1280×800", { viewport: { width: 1280, height: 800 } }],
  ["1440×900", { viewport: { width: 1440, height: 900 } }],
] as const;

async function itemId(page: Page, title: string): Promise<string> {
  const base = new URL(page.url()).origin;
  const items = (await (await page.request.get(`${base}/api/work/items?sprint=all`)).json() as { items: { id: string; title: string }[] }).items;
  return items.find((i) => i.title === title)!.id;
}

test.beforeAll(async ({ browser }) => {
  const mike = await (await browser.newContext()).newPage();
  await signIn(mike, "mike@taper.example");
  const base = new URL(mike.url()).origin;
  const items = (await (await mike.request.get(`${base}/api/work/items?sprint=all`)).json() as { items: { title: string }[] }).items;
  for (const title of [ITEM, SAVED]) if (!items.some((i) => i.title === title)) await api(mike, "/api/work/items", { id: randomUUID(), title });
  await api(mike, "/api/access/users", { email: LONG_LOGIN, name: LONG_NAME, role: "viewer", password: PASSWORD }, [409]);
});

/** A press on the dimmed backdrop, away from the dialog. */
const backdrop = (page: Page) => page.locator(".overlay").click({ position: { x: 4, y: 4 } });

for (const [label, size] of SIZES) {
  test.describe(`at ${label}`, () => {
    test.use(size);

    test("R5-M-1: closing a Backlog item's dialog gives focus back to its title", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Backlog");
      const title = page.locator("button.wtitle", { hasText: ITEM }).first();
      const close: [string, () => Promise<unknown>][] = [
        ["Escape", () => page.keyboard.press("Escape")],
        ["Close", () => page.getByRole("dialog").getByRole("button", { name: "Close" }).click()],
        ["the backdrop", () => backdrop(page)],
      ];
      for (const [how, shut] of close) {
        await title.click();
        await expect(page.getByRole("dialog")).toBeVisible();
        await shut();
        await expect(page.getByRole("dialog")).toBeHidden();
        await expect(title, `focus after ${how}`).toBeFocused();
      }
    });

    test("R5-L-2: a backdrop tap on the Board gives focus back to the card", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Board");
      const card = page.locator(".board button.title").first();
      await card.click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await backdrop(page);
      await expect(page.getByRole("dialog")).toBeHidden();
      await expect(card).toBeFocused();
    });

    test("R5-L-2: Escape on Change rate gives focus back to Change rate", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Customers");
      await page.getByRole("button", { name: "Acme Corp", exact: true }).click();
      const card = page.getByRole("region", { name: "Hourly rate" });
      await card.getByRole("button", { name: "Change rate" }).click();
      await expect(card.getByLabel("Amount per hour")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(card.getByRole("button", { name: "Change rate" })).toBeFocused();
    });

    test("R5-L-3: Escape and a backdrop tap save a typed description", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      const id = await itemId(page, SAVED);
      const base = new URL(page.url()).origin;
      const description = async () => ((await (await page.request.get(`${base}/api/work/items/${id}`)).json()) as { item: { description: string | null } }).item.description;
      await open(page, "Backlog");
      for (const [how, shut] of [["Escape", () => page.keyboard.press("Escape")], ["backdrop", () => backdrop(page)]] as const) {
        const text = `qa_test_ ${how} ${label} ${randomUUID().slice(0, 8)}`;
        await page.locator("button.wtitle", { hasText: SAVED }).first().click();
        const box = page.getByRole("dialog").getByLabel("Description");
        await expect(box).toBeEnabled();
        await box.fill(text);
        await shut();
        await expect(page.getByRole("dialog")).toBeHidden();
        await expect.poll(description, { message: `saved after ${how}` }).toBe(text);
      }
    });
  });
}

test.describe("at 812×375", () => {
  test.use(LANDSCAPE);
  test("R5-L-1: a 100-character login name keeps the top bar as tall as a short one", async ({ page, browser }) => {
    const mike = await (await browser.newContext(LANDSCAPE)).newPage();
    await signIn(mike, "mike@taper.example");
    const short = (await mike.locator(".topbar").first().boundingBox())!.height;
    await signIn(page, LONG_LOGIN);
    const long = (await page.locator(".topbar").first().boundingBox())!.height;
    expect(long, `bar ${long}px vs ${short}px`).toBeLessThanOrEqual(short + 2);
    await expect(page.locator(".who-name")).toHaveAttribute("title", LONG_NAME);
  });
});
