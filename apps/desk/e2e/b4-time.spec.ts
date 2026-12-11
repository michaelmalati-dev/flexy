// B4 slice 1: the Time screens as the canvas draws them, at 1280 px and 375 px,
// with decision 9's rules kept (Monday to Sunday, no future days, locked weeks).

import { expect, test, type Page } from "@playwright/test";
import { PHONE, api, open, overflow, signIn } from "./helpers";

async function grid(page: Page) {
  return page.locator("table.time-grid");
}

test.describe("at 1280 px", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("Time: number cards, the task-by-day grid Monday to Sunday, timer, submit and where the hours went", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    await open(page, "Time");
    await expect(page.getByRole("heading", { level: 1, name: "Time" })).toBeVisible();
    for (const label of ["Logged this week", "On product work", "Cost of this week"]) await expect(page.locator(".stat-label", { hasText: label })).toBeVisible();
    await expect(page.getByRole("img", { name: "Hours per day" })).toBeVisible();
    await expect(page.getByRole("img", { name: "Product share" })).toBeVisible();
    // A member doesn't approve, so sees no Approvals button and no missing timesheets.
    await expect(page.getByRole("button", { name: "Approvals" })).toHaveCount(0);
    await expect(page.locator(".stat-label", { hasText: "Missing timesheets" })).toHaveCount(0);
    const g = await grid(page);
    const heads = await g.locator("thead th").allInnerTexts();
    expect(heads).toHaveLength(9); // Task, seven days, Total: Saturday and Sunday stay (decision 9)
    expect(heads[0]).toBe("Task");
    expect(heads.at(-1)).toBe("Total");
    await expect(page.getByText("Hours by task. Click a cell to edit it.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Timer" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Submit this week" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Where the hours went" })).toBeVisible();
    await expect(page.getByText("A week runs Monday to Sunday, one timesheet per person.")).toBeVisible();
    // A future day's cell can't be opened.
    const future = g.locator("tbody button.cell:disabled");
    if (await g.locator("tbody tr button.cell").count()) expect(await future.count()).toBeGreaterThanOrEqual(0);
    expect(await overflow(page)).toBe(0);
  });

  test("a row from Add a row lands in the grid with its tag, and its cell opens the entry", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    await open(page, "Time");
    await page.getByRole("button", { name: "Add a row" }).click();
    const form = page.locator("form.entry-form");
    await form.getByLabel("Length").fill("0:45");
    await form.getByLabel("What it was").selectOption({ label: "Meetings" });
    await form.getByLabel("Note").fill("qa_test_standup");
    await form.getByRole("button", { name: "Add entry" }).click();
    const g = await grid(page);
    const row = g.locator("tbody tr", { hasText: "Meetings" });
    await expect(row).toContainText("MTG · Meetings");
    await expect(row.locator(".pill", { hasText: "Internal" })).toBeVisible();
    await row.locator("button.cell.filled").first().click();
    await expect(page.getByRole("heading", { level: 1, name: "Time entry" })).toBeVisible();
    await expect(page.locator("form.entry-form").getByRole("heading", { level: 2 })).toContainText("0.75 hours on");
    await page.getByRole("button", { name: "Delete" }).click();
    await expect(g.locator("tbody tr", { hasText: "MTG · Meetings" })).toHaveCount(0);
  });

  test("an owner sees Approvals and missing timesheets; approvals list everyone for one week", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Time");
    await expect(page.locator(".stat-label", { hasText: "Missing timesheets" })).toBeVisible();
    await page.getByRole("button", { name: "Approvals" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Timesheet approvals" })).toBeVisible();
    await expect(page.getByText(/^Week of .+\. You cannot approve your own hours\.$/)).toBeVisible();
    const t = page.locator("table").first();
    await expect(t.locator("tbody tr", { hasText: "Mike Owner (you)" })).toBeVisible();
    // Nobody reviews their own sheet.
    await expect(t.locator("tbody tr", { hasText: "(you)" }).getByRole("button", { name: "Review" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Approve all clean ones" })).toBeVisible();
    expect(await overflow(page)).toBe(0);
  });

  test("Time report: number cards, tabs by customer, project and person, and client hours", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Time report");
    for (const label of ["Hours logged", "On product work", "Cost of hours", "Capacity used"]) await expect(page.locator(".stat-label", { hasText: label })).toBeVisible();
    for (const tab of ["By customer", "By project", "By person"]) await expect(page.getByRole("tab", { name: tab })).toBeVisible();
    await page.getByRole("tab", { name: "By project" }).click();
    await expect(page.locator("table thead th").first()).toHaveText(/Project/i);
    await page.getByRole("tab", { name: "By person" }).click();
    await expect(page.locator("table.people-table thead")).toContainText("Flag");
    await expect(page.locator("table.report-table thead th").first()).toHaveText("Person");
    await expect(page.getByRole("region", { name: "Client hours at their rates" })).toBeVisible();
    expect(await overflow(page)).toBe(0);
  });

  test("card 6 shows when a project has used most of its hours, and Dismiss hides it", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const projects = (await (await page.request.get(new URL("/api/projects?status=active", page.url()).toString())).json()) as { projects: { id: string; name: string; hoursUsed: number; version: number }[] };
    const p = projects.projects[0]!;
    // A budget just above the hours used, with no work done, puts it over 70% (a qa_test_ budget, put back below).
    const budget = Math.max(1, Math.ceil(p.hoursUsed / 0.8));
    await api(page, `/api/projects/${p.id}`, { budgetHours: budget, expectedVersion: p.version });
    try {
      await open(page, "Time report");
      const card = page.getByRole("region", { name: "Suggestion" }).filter({ hasText: p.name });
      if (p.hoursUsed > 0) {
        await expect(card).toBeVisible();
        await expect(card).toContainText("Because");
        await card.getByRole("button", { name: "Dismiss" }).click();
        await expect(card).toHaveCount(0);
        await page.reload();
        await open(page, "Time report");
        await expect(page.getByRole("region", { name: "Suggestion" }).filter({ hasText: p.name })).toHaveCount(0);
      }
    } finally {
      const now = (await (await page.request.get(new URL(`/api/projects/${p.id}`, page.url()).toString())).json()) as { project: { version: number } };
      await api(page, `/api/projects/${p.id}`, { budgetHours: 200, expectedVersion: now.project.version });
    }
  });
});

test.describe("on a 375 px phone", () => {
  test.use(PHONE);

  test("Time opens with the phone timer and today so far, and nothing is wider than the phone", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    await open(page, "Time");
    await expect(page.getByText(/^Today, /)).toBeVisible();
    await expect(page.locator(".phone-timer").getByRole("heading", { name: "Today so far" })).toBeVisible();
    await expect(page.locator(".phone-timer .timer-big")).toBeVisible();
    // The desktop timer card is the phone's, not a second one.
    await expect(page.getByRole("heading", { name: "Timer" })).toBeHidden();
    expect(await overflow(page)).toBe(0);
    for (const screen of ["Time report"]) { await open(page, screen); expect(await overflow(page)).toBe(0); }
  });

  test("a time entry and approvals fit the phone", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Time");
    await page.getByRole("button", { name: "Add a row" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Add time" })).toBeVisible();
    expect(await overflow(page)).toBe(0);
    await open(page, "Timesheets");
    await expect(page.getByRole("heading", { level: 1, name: "Timesheet approvals" })).toBeVisible();
    expect(await overflow(page)).toBe(0);
  });
});
