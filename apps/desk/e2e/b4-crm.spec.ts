// B4 slice 9: Pipeline and Leads as the canvas draws them, at 1280 px and 375 px,
// with decision 18 (fixed odds per stage, quiet after 7 days, loss needs a reason,
// won and lost final) and decision 28 (Mark won, closed deals under Pipeline) kept.

import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { PHONE, api, open, overflow, qa, signIn } from "./helpers";

test.describe("at 1280 px", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("Pipeline: Add deal and Forecast, four number cards with two sparklines, stage columns, odds footer", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Pipeline");
    await expect(page.getByRole("heading", { level: 1, name: "Pipeline" })).toBeVisible();
    await expect(page.getByText("New customers for Taper.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add deal" })).toBeVisible();
    for (const label of ["Open deals", "Expected new revenue", "Win rate", "Average time to close"]) await expect(page.locator(".stat-label", { hasText: label })).toBeVisible();
    await expect(page.getByText("Weighted by odds, per month")).toBeVisible();
    await expect(page.getByRole("img", { name: "Open deals, last eight weeks" })).toBeVisible();
    await expect(page.getByRole("img", { name: "Expected revenue, last eight weeks" })).toBeVisible();
    for (const stage of ["Lead", "Demo", "Trial", "Proposal", "Won"]) await expect(page.getByRole("region", { name: stage, exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Lead", exact: true }).locator(".deal-card").first()).toContainText(/\/mo/);
    await expect(page.getByRole("region", { name: "Lead", exact: true }).locator(".deal-card").first()).toContainText("20% likely");
    await expect(page.getByText("Odds are fixed estimates for each stage, not promises.").last()).toBeVisible();
    // Forecast opens the by-stage card with the fixed odds (decision 18) and closes again.
    await page.getByRole("button", { name: "Forecast" }).click();
    const card = page.getByRole("region", { name: "Forecast" });
    await expect(card).toBeVisible();
    for (const odds of ["20%", "40%", "50%", "70%"]) await expect(card.getByRole("cell", { name: odds, exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Forecast" }).click();
    await expect(card).toBeHidden();
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test("Pipeline: a deal added here shows in its Lead column and a loss still needs a reason", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    const company = qa("b9_deal");
    await api(page, "/api/deals", { id: randomUUID(), company, monthlyCents: 30000, plan: "Starter", users: 3, source: "Referral" });
    await open(page, "Pipeline");
    const lead = page.getByRole("region", { name: "Lead", exact: true });
    const cardEl = lead.locator(".deal-card", { hasText: company });
    await expect(cardEl).toContainText("$300/mo");
    await expect(cardEl).toContainText("Starter plan · 3 users · Referral");
    await cardEl.getByRole("button", { name: company }).click();
    await page.getByRole("button", { name: "Mark lost" }).click();
    await expect(page.getByRole("alert")).toContainText(/reason|note/i);
  });

  test("Leads: Import and Add lead, tabs with counts, score bars, Contact opens the deal, odds footer", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Leads");
    await expect(page.getByRole("heading", { level: 1, name: "Leads" })).toBeVisible();
    await expect(page.getByText(/\d+ new this week\./)).toBeVisible();
    await expect(page.getByRole("button", { name: "Add lead" })).toBeVisible();
    await page.getByRole("button", { name: "Import", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Import leads" })).toBeVisible();
    await page.getByRole("button", { name: "Import", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Import leads" })).toBeHidden();
    for (const tab of [/^All \d+$/, /^New \d+$/, /^Hot \d+$/, /^Unanswered \d+$/]) await expect(page.getByRole("tab", { name: tab })).toBeVisible();
    const heads = await page.locator("thead th").allInnerTexts();
    expect(heads.slice(0, 7)).toEqual(["Company", "Contact", "Source", "Industry", "Score", "Last activity", "Why this score"]);
    await expect(page.locator(".score-bar").first()).toBeVisible();
    await expect(page.getByText(/Odds follow the stage: lead 20%, demo 40%, trial 50%, proposal 70%/)).toBeVisible();
    // The call-this-lead card (B3 7) stays out.
    await expect(page.getByText(/Call .* today/)).toHaveCount(0);
    await page.getByRole("button", { name: /^Contact / }).first().click();
    await expect(page.getByRole("button", { name: "Log contact" })).toBeVisible();
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
});

test.describe("at 375 px", () => {
  test.use(PHONE);
  test("Pipeline and Leads fit with no sideways page scroll", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    for (const screen of ["Pipeline", "Leads"]) {
      await open(page, screen);
      await expect(page.getByRole("heading", { level: 1, name: screen })).toBeVisible();
      expect(await overflow(page), screen).toBeLessThanOrEqual(0);
    }
  });
});
