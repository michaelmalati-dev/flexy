// B4 slice 12: Workload (with each person's skills, decision 41), Weekly update,
// Ideas, Make a decision and Roadmap as the canvas draws them, at 1280 px and
// 375 px. The rules stay: Move it is the board's own reassignment and Undo sends
// it back (decision 14); sending an update publishes it once (decisions 15, 35);
// only partners and owners decide ideas, never their own, and a decline needs a
// reason (decision 16); the Roadmap keeps milestones (decision 37).

import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { PHONE, api, open, overflow, qa, signIn } from "./helpers";

async function workload(page: Page) {
  await open(page, "Workload");
  await expect(page.getByRole("heading", { level: 1, name: "Workload" })).toBeVisible();
  await expect(page.getByText("Hours of assigned work against hours available, by week")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Weeks shown: / })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add time off" })).toBeVisible();
  for (const band of ["Under 70%", "70 to 89%", "90 to 100%", "Over capacity"]) await expect(page.locator(".load-legend", { hasText: band })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: /^Week of / })).toHaveCount(4);
  // Skills under the name (seeded), or the role when none are set.
  await expect(page.getByRole("rowheader", { name: /Sam Member.*Banking, ledger/ })).toBeVisible();
  await expect(page.getByRole("rowheader", { name: /Val Viewer.*Viewer/ })).toBeVisible();
  await expect(page.getByText("Holiday time off is already taken out of capacity.")).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Ways to fix / })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Hours and skills" })).toBeVisible();
}

async function weeklyUpdate(page: Page) {
  await open(page, "Updates");
  await expect(page.getByRole("heading", { level: 1, name: "Weekly update" })).toBeVisible();
  await expect(page.getByText("Written for partners from live data. Edit anything before it goes.")).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: /^Update for the week of / })).toBeVisible();
  await expect(page.getByText(/^Drafted by Taper from \d+ tasks?, \d+ tickets? and the schedule$/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Decisions we need" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Decide" }).first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "Send this update" })).toBeVisible();
  await expect(page.getByText(/^The team, \d+ people$/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Since Monday" })).toBeVisible();
  for (const row of ["Tasks finished", "New tickets", "Hours logged"]) await expect(page.locator(".facts dt", { hasText: row })).toBeVisible();
  await expect(page.getByRole("heading", { name: "All updates" })).toBeVisible();
  for (const gone of ["Undo send", "Plain and short", "Friday, 4:00 pm"]) await expect(page.getByText(gone)).toHaveCount(0);
}

async function ideasList(page: Page) {
  await open(page, "Ideas");
  await expect(page.getByRole("heading", { level: 1, name: "Ideas" })).toBeVisible();
  await expect(page.getByText("Score is reach × impact × how sure we are, divided by weeks of work")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Sort: score/ })).toBeVisible();
  for (const tab of [/^Needs a decision \d+$/, /^Approved \d+$/, /^Parked \d+$/, /^Declined \d+$/]) await expect(page.getByRole("tab", { name: tab })).toBeVisible();
  for (const col of ["Idea", "Demand from tickets", "Reach", "Impact", "Sure", "Weeks", "Score", "Status"]) await expect(page.getByRole("columnheader", { name: col, exact: true })).toBeVisible();
  const row = page.getByRole("row", { name: /Approve bills from a phone/ });
  await expect(row.getByText("3 tickets, 2 clients")).toBeVisible();
  await expect(row.getByText("Needs a decision")).toBeVisible();
}

async function ideaPage(page: Page) {
  await page.getByRole("row", { name: /Approve bills from a phone/ }).getByRole("button", { name: "Decide" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Approve bills from a phone" })).toBeVisible();
  await expect(page.getByText(/^Idea submitted by Sam Member on /)).toBeVisible();
  await expect(page.getByText("Waiting on you")).toBeVisible();
  for (const h of ["The problem", "What we would build", "It is done when", "What clients said", "Your decision", "Score"]) await expect(page.getByRole("heading", { name: h, exact: true })).toBeVisible();
  for (const b of ["Approve and add to backlog", "Not now", "Decline"]) await expect(page.getByRole("button", { name: b, exact: true })).toBeVisible();
  await expect(page.getByText("Sam Member did not submit this idea, so you can approve it.", { exact: false })).toBeVisible();
  await expect(page.getByText("5 reach × 4 impact × 4 sure ÷ 2 weeks")).toBeVisible();
  for (const bar of ["Reach: 5 of 5", "Impact: 4 of 5", "Sure: 4 of 5"]) await expect(page.getByRole("progressbar", { name: bar })).toBeVisible();
  for (const gone of ["If you approve", "Ask a question"]) await expect(page.getByText(gone)).toHaveCount(0);
  await page.locator(".crumb").getByRole("button", { name: "Ideas" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Ideas" })).toBeVisible();
}

async function roadmap(page: Page) {
  await open(page, "Roadmap");
  await expect(page.getByRole("heading", { level: 1, name: "Roadmap" })).toBeVisible();
  await expect(page.getByText(/^Forecast from the schedule, shown against the .+ target$/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Share" })).toBeVisible();
  await expect(page.locator(".rm-label", { hasText: "M2 Documents and payments" })).toBeVisible();
  await expect(page.locator(".rm-label", { hasText: "M4 Banking" })).toBeVisible();
  await expect(page.locator(".rm-target", { hasText: /^Target / })).toHaveCount(1);
  await expect(page.locator(".rm-forecast", { hasText: /^Forecast / })).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "Milestones ahead" })).toBeVisible();
}

test.describe("at 1280 px", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("Workload, Weekly update, Ideas, Make a decision, Roadmap", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await workload(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await weeklyUpdate(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await ideasList(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await ideaPage(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await roadmap(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test("Ways to fix: Move it reassigns the work under the person's login, and Undo sends it back", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Workload");
    const card = page.locator(".ways-to-fix");
    await expect(card.getByRole("heading", { name: /^Ways to fix / })).toBeVisible();
    const title = (await card.locator(".fix-option.first b").textContent()) ?? "";
    const to = /to (.+)$/.exec(title)?.[1] ?? "";
    expect(to).not.toBe("");
    await card.getByRole("button", { name: "Move it" }).click();
    await expect(page.getByRole("status")).toContainText(`is with ${to} now.`);
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page.locator(".ways-to-fix .fix-option.first b")).toHaveText(title);
  });

  test("Hours and skills: a partner sets skills and they show under the name; a member reads them", async ({ page, browser }) => {
    await signIn(page, "priya@taper.example");
    await open(page, "Workload");
    const skills = page.getByLabel("Skills, Val Viewer");
    await skills.fill("Reports, roles");
    await skills.blur();
    await expect(page.getByRole("status")).toContainText("Skills saved for Val Viewer.");
    await expect(page.getByRole("rowheader", { name: /Val Viewer.*Reports, roles/ })).toBeVisible();
    await skills.fill("");
    await skills.blur();
    await expect(page.getByRole("status")).toContainText("Skills taken away for Val Viewer.");
    const member = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await signIn(member, "sam@taper.example");
    await open(member, "Workload");
    await expect(member.getByLabel("Skills, Val Viewer")).toHaveCount(0);
    await expect(member.getByRole("table").filter({ hasText: "Hours a week" }).getByText("Banking, ledger")).toBeVisible();
    await member.close();
  });

  test("Weekly update: a member drafts and saves; only a partner or owner sends it", async ({ page }) => {
    await signIn(page, "sam@taper.example");
    await open(page, "Updates");
    await expect(page.getByText("A partner or owner sends it. Until then it is a draft.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Send now" })).toHaveCount(0);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByRole("button", { name: "Preview" }).click();
    await expect(page.getByRole("heading", { name: "Done this week" }).or(page.getByRole("heading", { name: "Next week" })).first()).toBeVisible();
    await page.getByRole("button", { name: "Back to editing" }).click();
    await expect(page.getByLabel("Summary")).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
  });

  test("Make a decision: declining needs a reason and is final", async ({ page, browser }) => {
    const sam = await browser.newPage();
    await signIn(sam, "sam@taper.example");
    const title = qa("b12_idea");
    await api(sam, "/api/ideas", { id: randomUUID(), title, problem: "A problem.", reach: 2, impact: 2, sure: 2, weeks: 1, ticketNumbers: [] }, [409]);
    await sam.close();
    await signIn(page, "priya@taper.example");
    await open(page, "Ideas");
    await page.getByRole("button", { name: title }).click();
    await page.getByRole("button", { name: "Decline", exact: true }).click();
    await expect(page.getByRole("button", { name: "Decline this idea" })).toBeDisabled();
    await page.getByLabel(/Why not\?/).fill("Not this year.");
    await page.getByRole("button", { name: "Decline this idea" }).click();
    await expect(page.getByRole("status")).toContainText("Declined by Priya Partner");
    await expect(page.getByText("Approved and declined ideas are final.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve and add to backlog" })).toHaveCount(0);
  });
});

test.describe("at 375 px", () => {
  test.use(PHONE);

  test("Workload, Weekly update, Ideas, Make a decision, Roadmap", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await workload(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await weeklyUpdate(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await ideasList(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await ideaPage(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await roadmap(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
});
