// B4 slice 10: Targets, Client access (with Roles and security) and Outbox as the
// canvas draws them, at 1280 px and 375 px; no second step, no invite links
// (decision 40); the build's own sections below the mock's content (decision 46).

import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { PHONE, open, overflow, qa, signIn } from "./helpers";

async function targets(page: import("@playwright/test").Page) {
  await open(page, "Targets");
  await expect(page.getByRole("heading", { level: 1, name: "Support targets" })).toBeVisible();
  for (const label of ["First replies on time", "Fixes on time", "Average first reply"]) await expect(page.locator(".stat-label", { hasText: label })).toBeVisible();
  await expect(page.getByRole("button", { name: /Export/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit targets" })).toHaveCount(0);
}

async function clientAccess(page: import("@playwright/test").Page) {
  await open(page, "Client access");
  await expect(page.getByRole("heading", { level: 1, name: "Client access" })).toBeVisible();
  await expect(page.getByText(/\d+ people? at \d+ of \d+ compan/)).toBeVisible();
  for (const label of ["Client logins", "Active in 30 days", "Failed sign-ins"]) await expect(page.locator(".stat-label", { hasText: label })).toBeVisible();
  for (const tab of [/^All \d+$/, /^Invited \d+$/, /^Inactive \d+$/]) await expect(page.getByRole("tab", { name: tab })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Invite to the portal" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Recent sign-ins" })).toBeVisible();
  for (const gone of ["Invite many", "Resend", "Using the second step"]) await expect(page.getByText(gone)).toHaveCount(0);
  await expect(page.getByText("Clients never see this screen.")).toBeVisible();
}

async function security(page: import("@playwright/test").Page) {
  await page.getByRole("button", { name: "Roles and security" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Roles and security" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "What each client role can do" })).toBeVisible();
  for (const role of ["Client admin", "Client user", "Client viewer"]) await expect(page.getByRole("columnheader", { name: role })).toBeVisible();
  await expect(page.getByRole("cell", { name: "Manage their company's logins" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Security rules" })).toBeVisible();
  await expect(page.getByLabel("Shortest password")).toBeVisible();
  await expect(page.getByRole("button", { name: "Preview the client view" })).toBeVisible();
}

async function outbox(page: import("@playwright/test").Page) {
  await open(page, "Outbox");
  await expect(page.getByRole("heading", { level: 1, name: "Outbox" })).toBeVisible();
  for (const label of ["Sent this week", "Retrying", "Waiting"]) await expect(page.locator(".stat-label", { hasText: label })).toBeVisible();
  for (const col of ["When", "Email", "To", "Status"]) await expect(page.getByRole("columnheader", { name: col }).first()).toBeVisible();
  await expect(page.getByText("Clients cannot see the outbox.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sending" })).toBeVisible();
  await page.getByRole("tab", { name: /^Waiting/ }).click();
  await page.getByRole("tab", { name: "All" }).click();
}

test.describe("at 1280 px", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("Targets, Client access, Roles and security, Outbox", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await targets(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await clientAccess(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await security(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await outbox(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test("Client access: a new login shows its password once, appears under Invited, and Manage disables it", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Client access");
    const name = qa("b10_login");
    await page.getByLabel("Name", { exact: true }).fill(name);
    await page.getByLabel("Email").fill(`${randomUUID()}@acme.example`);
    await page.getByRole("button", { name: "Create login" }).click();
    await expect(page.getByRole("status")).toContainText(`Login for ${name} created. Starting password:`);
    await page.getByRole("tab", { name: /^Invited/ }).click();
    const row = page.getByRole("row", { name: new RegExp(name) });
    await expect(row).toContainText("Invited");
    await row.getByRole("button", { name: `Manage ${name}` }).click();
    await page.getByRole("button", { name: "Disable" }).click();
    await expect(page.getByRole("status")).toContainText(`${name} is disabled.`);
  });
});

test.describe("at 375 px", () => {
  test.use(PHONE);

  test("Targets, Client access, Roles and security, Outbox", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await targets(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await clientAccess(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await security(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await outbox(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
});
