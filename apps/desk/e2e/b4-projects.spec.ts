// B4 slice 5: Projects, a project's page, the Schedule and Projects on a
// phone, as the canvas draws them, at 1280 px and 375 px.
import { expect, test } from "@playwright/test";
import { PHONE, open, overflow, signIn } from "./helpers";

const DESKTOP = { viewport: { width: 1280, height: 900 } };
const PROJECT = "Documents and payments";

test.describe("Projects at 1280 px", () => {
  test.use(DESKTOP);

  test("the list: counts in words and on the tabs, and the canvas's columns", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Projects");
    await expect(page.locator(".page-sub")).toHaveText(/^\w+ active(, \w+ planned)?$/);
    await expect(page.getByRole("tab", { name: /^Active \d+$/ })).toBeVisible();
    for (const col of ["Project", "Owner", "Health", "Progress", "Forecast", "Hours used", "Trend", "Team"]) await expect(page.getByRole("columnheader", { name: col, exact: true })).toBeVisible();
    const row = page.getByRole("row").filter({ has: page.getByRole("button", { name: PROJECT, exact: true }) });
    await expect(row).toContainText("M2");
    await expect(row).toContainText(/of 200 hours/);
    await expect(row.getByRole("img", { name: /Hours logged each week/ })).toBeVisible();
    await expect(page.locator(".proj-cards")).toBeHidden();
    expect(await overflow(page)).toBe(0);
  });

  test("the project page: subtitle, tabs, Tasks by milestone, Forecast ring, Risks, Hours, Milestones, Details", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Projects");
    await page.getByRole("button", { name: PROJECT, exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: PROJECT })).toBeVisible();
    await expect(page.locator(".page-sub")).toHaveText(/^M2, owned by .+\. \d+ of \d+ tasks? done \(\d+%\)$/);
    await expect(page.getByRole("button", { name: "Share update" })).toBeVisible();
    for (const t of ["Tasks", "Schedule", "Money", "Activity"]) await expect(page.getByRole("tab", { name: t, exact: true })).toBeVisible();
    const tasks = page.getByRole("region", { name: "Tasks" });
    await expect(tasks.locator(".task-group-head").first()).toContainText(/Due \w+ \d+/);
    await expect(tasks.getByRole("button", { name: "Add task" })).toBeVisible();
    await expect(page.getByRole("img", { name: /% done$/ }).first()).toBeVisible(); // the ring shows progress
    for (const h of ["Forecast", "Risks", "Hours"]) await expect(page.getByRole("heading", { name: h, exact: true })).toBeVisible();
    await expect(page.getByText(/of 200 hours used/)).toBeVisible();
    await expect(page.locator(".milestones-card")).toContainText("Named, dated goals inside this project");
    await expect(page.getByRole("region", { name: "Details" })).toContainText("M2");
    expect(await overflow(page)).toBe(0);
    await page.getByRole("tab", { name: "Money", exact: true }).click();
    await expect(page.getByText("Cost of those hours")).toBeVisible();
    await page.getByRole("tab", { name: "Activity", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Activity" })).toBeVisible();
    await page.getByRole("tab", { name: "Schedule", exact: true }).click();
    await expect(page.getByRole("img", { name: "Schedule chart" })).toBeVisible();
  });

  test("a member sees no money on the Money tab", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    await open(page, "Projects");
    await page.getByRole("button", { name: PROJECT, exact: true }).click();
    await page.getByRole("tab", { name: "Money", exact: true }).click();
    await expect(page.getByText(/Partners and owners see what this project's hours cost/)).toBeVisible();
  });

  test("the Schedule: title, tabs, the chart with the release, and the one-click what-if and its Undo", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Schedule");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^Schedule for /);
    await expect(page.locator(".page-sub")).toHaveText("Orange tasks decide the finish date");
    await expect(page.getByRole("tab", { name: "Schedule", exact: true })).toHaveAttribute("aria-selected", "true");
    const chart = page.getByRole("img", { name: "Schedule chart" });
    await expect(chart).toContainText("Today");
    await expect(chart).toContainText("Ready to release");
    await expect(chart).toContainText(/Release \w+ \d+/);
    await page.getByRole("button", { name: /^What if .+ slips 3 days\?$/ }).click();
    const card = page.getByRole("region", { name: "What-if" });
    await expect(card).toContainText(/3-day slip/);
    await card.getByRole("button", { name: "Undo the what-if" }).click();
    await expect(card).toBeHidden();
    // The build's estimates table stays below (decision 46).
    await expect(page.getByRole("heading", { name: "Estimates and what waits for what" })).toBeVisible();
    expect(await overflow(page)).toBe(0);
    // The Tasks tab opens the project's page.
    await page.getByRole("tab", { name: "Tasks", exact: true }).click();
    await expect(page.getByRole("region", { name: "Tasks" })).toBeVisible();
  });
});

test.describe("Projects on a 375 px phone", () => {
  test.use(PHONE);

  test("cards with health, a progress bar and the forecast, then the page and Schedule fit", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Projects");
    const card = page.getByRole("button", { name: PROJECT, exact: true });
    await expect(card).toBeVisible();
    await expect(card).toContainText(/Forecast \w+ \d+|overdue|passed/);
    await expect(card.getByRole("progressbar")).toBeVisible();
    await expect(page.getByText("Dates are forecasts from the Schedule's estimates.")).toBeVisible();
    expect(await overflow(page)).toBe(0);
    await card.click();
    await expect(page.getByRole("heading", { level: 1, name: PROJECT })).toBeVisible();
    expect(await overflow(page)).toBe(0);
    await open(page, "Schedule");
    await expect(page.getByRole("img", { name: "Schedule chart" })).toBeVisible();
    expect(await overflow(page)).toBe(0);
  });
});
