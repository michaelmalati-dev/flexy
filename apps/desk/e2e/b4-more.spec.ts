// B4 slice 13: Reports, Settings and Access ("Who can do what") as the canvas
// draws them, at 1280 px and 375 px. The rules stay: Money is for partners and
// owners (decision 25); everyone on the team reads Settings and partners and
// owners change it (decision 29); the role table is read from each role's real
// actions with the build's role names (decision 39); a team login change is
// listed under Recent changes (migration 0080).

import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { PHONE, open, overflow, qa, signIn } from "./helpers";

async function reports(page: Page) {
  await open(page, "Reports");
  await expect(page.getByRole("heading", { level: 1, name: "Reports" })).toBeVisible();
  await expect(page.getByText("Last 7, 30 or 90 days, compared with the days before. Money is for partners and owners.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Window: Last 30 days/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Export" })).toBeVisible();
  for (const t of ["Delivery", "Support", "Money"]) await expect(page.getByRole("tab", { name: t })).toBeVisible();
  await expect(page.getByRole("heading", { name: /burndown$/ })).toBeVisible();
  await expect(page.getByText("Points left each day, with Taper's forecast")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Points finished per sprint" })).toBeVisible();
  for (const label of ["Median cycle time", "Cards waiting in review", "Tickets solved per week"]) await expect(page.locator(".stat-label", { hasText: label })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Support targets met" })).toBeVisible();
  for (const col of ["Priority", "Tickets", "Reply target", "Reply met", "Fix target", "Fix met"]) await expect(page.locator(".met-table th", { hasText: new RegExp(`^${col}$`) }).first()).toBeVisible();
}

async function settings(page: Page) {
  await open(page, "Settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(page.getByText("Everyone on the team can read these. Partners and owners change them.")).toBeVisible();
  for (const h of ["Cost and rates", "Closed months", "Company day", "Company holidays"]) await expect(page.getByRole("heading", { name: h, exact: true })).toBeVisible();
  for (const row of ["Cost of an hour, everyone", "Default client rate per hour", "Mileage rate per mile", "Close the books through", "Time zone"]) await expect(page.locator(".set-label", { hasText: row })).toBeVisible();
  await expect(page.getByText("Response targets count 8 am to 5 pm, Monday to Friday, skipping company holidays. This is set by the site, not here.")).toBeVisible();
  await expect(page.locator(".holiday-list li", { hasText: "Christmas Day" })).toBeVisible();
}

async function access(page: Page) {
  await open(page, "Access");
  await expect(page.getByRole("heading", { level: 1, name: "Who can do what" })).toBeVisible();
  await expect(page.getByText("Roles, approval rules and a check on who can approve their own work")).toBeVisible();
  await expect(page.getByRole("button", { name: "Invite someone" })).toBeVisible();
  for (const col of ["Permission", "Owner", "Partner", "Member", "Viewer", "Client"]) await expect(page.locator(".team-matrix th", { hasText: new RegExp(`^${col}$`) })).toBeVisible();
  await expect(page.getByRole("row", { name: /Invite or remove people/ }).getByRole("img", { name: "Owner: yes" })).toBeVisible();
  await expect(page.getByRole("row", { name: /Invite or remove people/ }).getByRole("img", { name: "Partner: yes" })).toHaveCount(0);
  await expect(page.getByRole("row", { name: /See their own tickets only/ }).getByRole("img", { name: "Client: yes" })).toBeVisible();
  for (const h of ["Roles", "Recent changes", "Approval rules", "Checks Taper ran today", "Team logins"]) await expect(page.getByRole("heading", { name: h, exact: true })).toBeVisible();
  await expect(page.getByText("Nobody approved their own bill in the last 90 days")).toBeVisible();
  for (const gone of ["Contractor", "Bills over $5,000", "two-step sign-in"]) await expect(page.getByText(gone)).toHaveCount(0);
}

test.describe("at 1280 px", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("Reports, Settings, Access", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await reports(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await page.getByRole("tab", { name: "Support" }).click();
    await expect(page.getByRole("heading", { name: "Solved each week" })).toBeVisible();
    await page.getByRole("tab", { name: "Money" }).click();
    await expect(page.locator(".stat-label", { hasText: "Revenue less time cost" })).toBeVisible();
    await page.getByRole("button", { name: /^Window: / }).click();
    await page.getByRole("menuitem", { name: "Last 7 days" }).click();
    await expect(page.getByRole("button", { name: /^Window: Last 7 days/ })).toBeVisible();
    await settings(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await access(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test("a member reads Reports without Money and Settings without boxes to change", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    await open(page, "Reports");
    await expect(page.getByRole("tab", { name: "Money" })).toHaveCount(0);
    await open(page, "Settings");
    await expect(page.locator(".set-value", { hasText: "$90" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add a holiday" })).toHaveCount(0);
    await expect(page.getByLabel("Cost of an hour, dollars")).toHaveCount(0);
  });

  test("Settings: a holiday is added and removed; a changed rate shows Save", async ({ page }) => {
    await signIn(page, "priya@taper.example");
    await open(page, "Settings");
    const box = page.getByLabel("Default client rate, dollars an hour");
    await expect(page.locator(".money-box").nth(1).getByRole("button", { name: "Save" })).toHaveCount(0);
    await box.fill("121");
    await expect(page.locator(".money-box").nth(1).getByRole("button", { name: "Save" })).toBeVisible();
    await box.fill("120");
    await page.getByRole("button", { name: "Add a holiday" }).click();
    await page.getByLabel("Day", { exact: true }).fill("2031-07-04");
    const name = qa("holiday").slice(0, 60);
    await page.getByLabel("Name", { exact: true }).fill(name);
    await page.getByRole("button", { name: "Add holiday" }).click();
    await expect(page.getByRole("status")).toContainText(`${name} added.`);
    await page.getByRole("button", { name: `Remove ${name}` }).click();
    await expect(page.getByRole("status")).toContainText(`${name} removed.`);
  });

  test("Access: Invite someone opens the form, and the new login is listed under Recent changes", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Access");
    await page.getByRole("button", { name: "Invite someone" }).click();
    const name = qa("b13_login");
    const form = page.locator("#team-logins");
    await form.getByLabel("Name", { exact: true }).fill(name);
    await form.getByLabel("Email").fill(`${randomUUID()}@taper.example`);
    await form.getByRole("combobox", { name: "Role", exact: true }).selectOption("viewer");
    await form.getByRole("button", { name: "Generate" }).click();
    await form.getByRole("button", { name: "Create login" }).click();
    await expect(page.getByRole("status")).toContainText(`Login for ${name} created.`);
    await expect(page.locator(".changes-table").getByText(new RegExp(`Added ${name} as `))).toBeVisible();
    await page.getByLabel(`Role for ${name}`).selectOption("member");
    await expect(page.locator(".changes-table").getByText(`Changed ${name} from viewer to member`)).toBeVisible();
    // Turned off again, so the team's head count other tests read stays as seeded.
    await page.getByRole("row", { name: new RegExp(name) }).getByRole("button", { name: "Disable" }).click();
    await expect(page.locator(".changes-table").getByText(`Turned off ${name}'s login`)).toBeVisible();
  });
});

test.describe("at 375 px", () => {
  test.use(PHONE);

  test("Reports, Settings, Access", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await reports(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await settings(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await access(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
});
