// B4 slice 8: Board with its item panel, Backlog, My tasks and Phone tasks as the
// canvas draws them, at 1280 px and 375 px, with decision 8 (four fixed columns,
// priority then number, one active sprint), decision 41 (points capacity) and
// decision 44 (epic = project) kept. Test data is prefixed qa_test_.

import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { PHONE, api, open, overflow, qa, signIn } from "./helpers";

const base = (page: Page) => new URL(page.url()).origin;
async function activeSprint(page: Page): Promise<string> {
  const res = await page.request.get(`${base(page)}/api/work/sprints`);
  const { sprints } = (await res.json()) as { sprints: { id: string; status: string }[] };
  const s = sprints.find((x) => x.status === "active");
  if (!s) throw new Error("the seed has no active sprint");
  return s.id;
}
async function me(page: Page): Promise<string> {
  const { user } = (await (await page.request.get(`${base(page)}/api/me`)).json()) as { user: { id: string } };
  return user.id;
}

test.describe("at 1280 px", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("Board: pace card, chips, four columns in priority order, group by epic", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const sprint = await activeSprint(page);
    const high = qa("b8_high"), low = qa("b8_low");
    await api(page, "/api/work/items", { id: randomUUID(), title: low, priority: "low", points: 2, sprintId: sprint, kind: "bug" });
    await api(page, "/api/work/items", { id: randomUUID(), title: high, priority: "highest", points: 3, sprintId: sprint });
    await open(page, "Board");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Sprint");
    await expect(page.getByText(/of \d+ points done/)).toBeVisible();
    await expect(page.getByText(/Pace line: \d+ of \d+ points/)).toBeVisible();
    for (const chip of ["Everyone", "Mine", "Bugs", "From tickets", "Blocked"]) await expect(page.getByRole("button", { name: chip, exact: true })).toBeVisible();
    await expect(page.getByText("Sorted by priority, then number")).toBeVisible();
    for (const col of ["To do", "In progress", "Review", "Done"]) await expect(page.getByRole("region", { name: col, exact: true })).toBeVisible();
    // Priority first, so the highest card sits above the low one in the same column (decision 8).
    const todo = page.getByRole("region", { name: "To do", exact: true });
    const titles = await todo.locator(".wcard .title").allInnerTexts();
    expect(titles.indexOf(high)).toBeGreaterThanOrEqual(0);
    expect(titles.indexOf(high)).toBeLessThan(titles.indexOf(low));
    // The bug has no project, so its epic tag reads Bug; Bugs keeps only bugs.
    await expect(todo.locator(".wcard", { hasText: low }).locator(".epic-tag")).toHaveText("Bug");
    await page.getByRole("button", { name: "Bugs", exact: true }).click();
    await expect(page.locator(".wcard", { hasText: high })).toHaveCount(0);
    await expect(page.locator(".wcard", { hasText: low })).toHaveCount(1);
    await page.getByRole("button", { name: "Everyone", exact: true }).click();
    await page.getByLabel("Group by epic").check();
    await expect(page.getByRole("region", { name: "Epic Bug" })).toBeVisible();
    await page.getByLabel("Group by epic").uncheck();
    // No percent-sure figure anywhere on the screen.
    expect(await page.locator("main, .content").first().innerText()).not.toMatch(/\d+\s?% (sure|likely|confident)/i);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test("Board: the card opens a side panel with the mock's rows first, and a move keeps the four columns", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const sprint = await activeSprint(page);
    const title = qa("b8_panel");
    await api(page, "/api/work/items", { id: randomUUID(), title, points: 5, sprintId: sprint, assigneeId: await me(page) });
    await open(page, "Board");
    await page.locator(".wcard", { hasText: title }).getByRole("button", { name: title }).click();
    const panel = page.getByRole("dialog", { name: /^TD-\d+$/ });
    await expect(panel).toBeVisible();
    const labels = await panel.locator(".panel-rows").first().locator("label > span:first-child, .panel-row > span:first-child").allInnerTexts();
    expect(labels).toEqual(["Status", "Assignee", "Priority", "Points", "Linked ticket"]);
    await expect(panel.getByText("More on this item")).toBeVisible();
    await panel.getByLabel("Status").selectOption("review");
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(page.getByRole("region", { name: "Review", exact: true }).locator(".wcard", { hasText: title })).toBeVisible();
    await expect(page.getByRole("region", { name: "Review", exact: true }).locator(".wcard", { hasText: title })).toContainText(/Waiting \d+ days?/);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test("Backlog: epics, capacity, ready pills and the panel's Sprint select", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const sprint = await activeSprint(page);
    const noEstimate = qa("b8_noest");
    await api(page, "/api/work/items", { id: randomUUID(), title: noEstimate, sprintId: sprint });
    await open(page, "Backlog");
    await expect(page.getByRole("heading", { level: 1, name: "Backlog and sprints" })).toBeVisible();
    await expect(page.getByText("Plan the next sprint from approved work")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Epics" })).toBeVisible();
    await expect(page.getByRole("heading", { name: /^Capacity for / })).toBeVisible();
    await expect(page.getByText("Points assigned against points each person can take")).toBeVisible();
    await expect(page.getByText("Approved work, in rank order")).toBeVisible();
    for (const h of ["Key", "Title", "Epic", "Priority", "Points", "Assignee", "Ready"]) await expect(page.getByRole("columnheader", { name: h }).first()).toBeVisible();
    await expect(page.getByRole("row", { name: new RegExp(noEstimate) }).getByText("Needs estimate")).toBeVisible();
    // The auto-plan card is left out (decision 38).
    await expect(page.getByText(/auto-plan/i)).toHaveCount(0);
    // The panel's Sprint select moves it to the backlog and back.
    await page.getByRole("button", { name: noEstimate }).click();
    const panel = page.getByRole("dialog");
    await panel.getByLabel("Sprint").selectOption("");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("region", { name: "Backlog" }).getByText(noEstimate)).toBeVisible();
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test("Backlog: an owner sets points a person can take (decision 41) and the card shows them", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Backlog");
    await page.getByRole("button", { name: /^Set points for Sam/ }).first().click();
    await page.getByLabel(/Points Sam .* can take/).fill("21");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.locator(".cap-list li", { hasText: "Sam" })).toContainText(/of 21/);
    await expect(page.getByRole("status")).toContainText("saved");
  });

  test("a member sees no way to set points", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    await open(page, "Backlog");
    await expect(page.getByRole("heading", { name: /^Capacity for / })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Set points for/ })).toHaveCount(0);
  });

  test("My tasks: the mock's table, a new item assigned to me, and the footer line", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    await open(page, "My tasks");
    await expect(page.getByRole("heading", { level: 1, name: "My tasks" })).toBeVisible();
    const heads = await page.locator("thead th").allInnerTexts();
    expect(heads).toEqual(["Item", "What", "Project", "Status", "Priority", "Points"]);
    await expect(page.getByText("Your open work, in the order the board uses.")).toBeVisible();
    await expect(page.getByText("Only work assigned to you. Done items are not shown.")).toBeVisible();
    const title = qa("b8_mine");
    await page.getByRole("button", { name: "New work item" }).click();
    const dialog = page.getByRole("dialog", { name: "New work item" });
    await dialog.getByLabel("Title").fill(title);
    await dialog.getByLabel("Points").fill("3");
    await dialog.getByRole("button", { name: "Create" }).click();
    const row = page.locator(".my-task", { hasText: title });
    await expect(row).toBeVisible();
    await expect(row).toContainText("3 pts");
    // Each item is one table row, its six cells side by side (B4 slice 14: an old list style stacked them).
    const tops = await row.locator("td").evaluateAll((tds) => tds.map((td) => Math.round(td.getBoundingClientRect().top)));
    expect(tops).toHaveLength(6);
    expect(new Set(tops).size).toBe(1);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
});

test.describe("at 375 px", () => {
  test.use(PHONE);

  test("Board, Backlog and My tasks fit with no sideways scroll", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    for (const screen of ["Board", "Backlog", "My tasks"]) {
      await open(page, screen);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      expect(await overflow(page), screen).toBeLessThanOrEqual(0);
    }
  });

  test("Board: the item panel fits and closes with a tap beside it", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const sprint = await activeSprint(page);
    const title = qa("b8_phonepanel");
    await api(page, "/api/work/items", { id: randomUUID(), title, sprintId: sprint, points: 1 });
    await open(page, "Board");
    await page.locator(".wcard", { hasText: title }).getByRole("button", { name: title }).click();
    const panel = page.getByRole("dialog", { name: /^TD-\d+$/ });
    await expect(panel).toBeVisible();
    const box = (await panel.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(375);
    await page.locator(".overlay").click({ position: { x: 3, y: 100 } });
    await expect(panel).toBeHidden();
  });

  test("Phone tasks: a checkbox finishes a task, grouped Due this week and Later", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    const title = qa("b8_phone_done");
    await api(page, "/api/work/items", { id: randomUUID(), title, assigneeId: await me(page) });
    await open(page, "My tasks");
    await expect(page.getByText(/\d+ open, \d+ due this week/)).toBeVisible();
    const card = page.locator(".ptask", { hasText: title });
    await expect(card).toBeVisible();
    await expect(page.getByRole("heading", { name: "Later" })).toBeVisible();
    await card.getByRole("checkbox").check();
    await expect(page.locator(".ptask", { hasText: title })).toHaveCount(0);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
});
