// QA round 4, Lows in the app:
//   L-12  row actions (Access, Client access, the project's milestones) stay inside their cell on phones;
//   L-13  pay-run checkboxes on Bills and Expenses are 40 px targets on phones;
//   L-14  Escape cancels the B1 "Change rate" form;
//   L-15  a 100-character login name is cut short: Password and Sign out keep their words, and the top bar stays small;
//   L-16  <summary> toggles are 40 px tall on phones.

import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { LANDSCAPE, PASSWORD, PHONE, api, open, qa, signIn, accountButton } from "./helpers";

const PROJECT = qa("l12_project");
const LONG_LOGIN = `${qa("l15").toLowerCase()}@taper.example`;
const LONG_NAME = `${qa("l15")}${"W".repeat(100)}`.slice(0, 100);
const ITEM = qa("l16_item");

test.beforeAll(async ({ browser }) => {
  const mike = await (await browser.newContext()).newPage();
  await signIn(mike, "mike@taper.example");
  const base = new URL(mike.url()).origin;
  const projects = (await (await mike.request.get(`${base}/api/projects`)).json() as { projects: { name: string }[] }).projects;
  if (!projects.some((p) => p.name === PROJECT)) {
    const p = (await api<{ project: { id: string } }>(mike, "/api/projects", { id: randomUUID(), name: PROJECT, status: "active" })).project;
    await api(mike, `/api/projects/${p.id}/milestones`, { id: randomUUID(), name: "qa_test_ Beta", dueOn: "2027-02-01", itemIds: [] });
  }
  await api(mike, "/api/access/users", { email: LONG_LOGIN, name: LONG_NAME, role: "viewer", password: PASSWORD }, [409]);
  // A work item with a change (its priority), so its dialog has a History toggle.
  const items = (await (await mike.request.get(`${base}/api/work/items`)).json() as { items: { title: string }[] }).items;
  if (!items.some((i) => i.title === ITEM)) await api(mike, "/api/work/items", { id: randomUUID(), title: ITEM });
});

/** Every button in the cell ends inside the cell. Returns the ones that don't. */
async function spilled(page: Page, cells: string): Promise<string[]> {
  return page.locator(cells).evaluateAll((tds) => tds.flatMap((td) => {
    const right = td.getBoundingClientRect().right;
    return [...td.querySelectorAll("button")].filter((b) => b.getBoundingClientRect().right > right + 0.5).map((b) => b.textContent ?? "");
  }));
}

for (const [label, size] of [["375×812", PHONE], ["812×375", LANDSCAPE]] as const) {
  test.describe(`at ${label}`, () => {
    test.use(size);

    test("L-12: row actions stay inside their cells", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      for (const screen of ["Access", "Client access"]) {
        await open(page, screen);
        await expect(page.locator("td.actions").first()).toBeVisible();
        expect(await spilled(page, "td.actions"), screen).toEqual([]);
      }
      await open(page, "Projects");
      await page.getByRole("button", { name: PROJECT, exact: true }).click();
      await expect(page.getByRole("button", { name: "Remove" }).first()).toBeVisible();
      expect(await spilled(page, "td.actions"), "milestones").toEqual([]);
    });

    test("L-13: pay-run checkboxes are 40 px to tap", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      for (const [screen, tab] of [["Bills", "To pay"], ["Expenses", "On the card"]] as const) {
        await open(page, screen);
        await page.getByRole("tab", { name: tab }).click();
        const boxes = page.getByRole("checkbox", { name: /^Pay / });
        await expect(boxes.first()).toBeVisible();
        const sizes = await boxes.evaluateAll((els) => els.map((el) => {
          const target = el.closest("label") ?? el;
          const r = target.getBoundingClientRect();
          return [Math.round(r.width), Math.round(r.height)];
        }));
        for (const [w, h] of sizes) {
          expect(w, `${screen} width`).toBeGreaterThanOrEqual(40);
          expect(h, `${screen} height`).toBeGreaterThanOrEqual(40);
        }
        // A tap on the target's edge ticks the box. Suggestion cards load after the list and push it down,
        // so wait until the page is still before aiming (B4 slice 2).
        await page.waitForLoadState("networkidle");
        const first = boxes.first();
        const target = page.locator("label.tap").first();
        await target.scrollIntoViewIfNeeded();
        const box = (await target.boundingBox())!;
        await page.mouse.click(box.x + 3, box.y + 3);
        await expect(first).toBeChecked();
      }
    });

    test("L-16: details toggles are 40 px tall", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Leads");
      await page.getByRole("button", { name: "Import leads from a CSV" }).click();
      const paste = page.locator("summary", { hasText: "Or paste the rows" });
      expect((await paste.boundingBox())!.height).toBeGreaterThanOrEqual(40);
      await open(page, "Backlog");
      await page.getByRole("button", { name: ITEM, exact: true }).first().click();
      const dialog = page.getByRole("dialog");
      const priority = dialog.getByLabel("Priority");
      await priority.selectOption((await priority.inputValue()) === "high" ? "low" : "high");
      const history = dialog.locator("summary", { hasText: "History" });
      await expect(history).toBeVisible();
      expect((await history.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    });
  });
}

for (const [label, size] of [["375×812", PHONE], ["1280×800", { viewport: { width: 1280, height: 800 } }]] as const) {
  test.describe(`at ${label}`, () => {
    test.use(size);

    test("L-14: Escape cancels Change rate", async ({ page }) => {
      await signIn(page, "mike@taper.example");
      await open(page, "Customers");
      await page.getByRole("button", { name: "Acme Corp", exact: true }).click();
      const card = page.getByRole("region", { name: "Hourly rate" });
      await card.getByRole("button", { name: "Change rate" }).click();
      const box = card.getByLabel("Amount per hour");
      await expect(box).toBeFocused();
      await box.fill("999");
      await page.keyboard.press("Escape");
      await expect(box).toBeHidden();
      await expect(card.getByRole("button", { name: "Change rate" })).toBeVisible();
      await expect(card.locator(".rate-big strong")).toHaveText("$140");
    });
  });
}

for (const [label, size, maxBar] of [
  ["1280×800", { viewport: { width: 1280, height: 800 } }, 80],
  ["1440×900", { viewport: { width: 1440, height: 900 } }, 80],
  ["812×375", LANDSCAPE, 62], // one row, as for a short name (QA round 5, R5-L-1)
  ["375×812", PHONE, 130],
] as const) {
  test.describe(`at ${label}`, () => {
    test.use(size);

    test("L-15: a 100-character login name is cut short and the top bar stays small", async ({ page }) => {
      await signIn(page, LONG_LOGIN);
      const bar = page.locator("header.topbar, .topbar").first();
      expect((await bar.boundingBox())!.height, "top bar height").toBeLessThanOrEqual(maxBar);
      // Password and Sign out are in the account menu (B4 slice 0).
      await accountButton(page).click();
      for (const name of ["Password", "Sign out"]) {
        const lines = await page.getByRole("menuitem", { name, exact: true }).evaluate((b) => {
          // The words only: the icon beside them sits at its own height and is no second line.
          const tops = new Set<number>();
          for (const n of b.childNodes) {
            if (n.nodeType !== Node.TEXT_NODE) continue;
            const range = document.createRange();
            range.selectNodeContents(n);
            for (const r of range.getClientRects()) tops.add(Math.round(r.top));
          }
          return tops.size;
        });
        expect(lines, `${name} on one line`).toBe(1);
      }
      await expect(page.locator(".who-name")).toHaveAttribute("title", LONG_NAME);
    });
  });
}
